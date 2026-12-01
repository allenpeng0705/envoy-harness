/**
 * Cost tracking (§14 of the design).
 *
 * **What is the cost module?** a small surface for "given a
 * model and a token count, how much does this cost?" plus a
 * `CostTracker` that accumulates usage across a run.
 *
 * **Cache tokens:** when an adapter reports `cacheReadTokens`,
 * they are priced at the model's **input** USD/MTok rate
 * (prompt-cache hits are billed as input at the provider's
 * cache rate; we approximate with the table's input price).
 *
 * **Warn band:** when `warnAtUsd` is set, the first crossing
 * flips `warnFired` so hosts can emit a one-shot `cost_snapshot`
 * with `level: "warn"` without spamming every subsequent call.
 */

// ---------------------------------------------------------------------------
// TokenPrice + DEFAULT_PRICING
// ---------------------------------------------------------------------------

/** USD per million tokens (input + output, separately). */
export interface TokenPrice {
  /** USD per million input tokens. */
  inputUsdPerMTok: number;
  /** USD per million output tokens. */
  outputUsdPerMTok: number;
}

/**
 * A static pricing table for the providers we support in v0.
 * Numbers are USD per million tokens, as of 2026.
 */
export const DEFAULT_PRICING: Record<string, TokenPrice> = {
  // OpenAI
  "gpt-4o": { inputUsdPerMTok: 2.5, outputUsdPerMTok: 10.0 },
  "gpt-4o-mini": { inputUsdPerMTok: 0.15, outputUsdPerMTok: 0.6 },
  "gpt-4.1": { inputUsdPerMTok: 2.0, outputUsdPerMTok: 8.0 },
  "gpt-4.1-mini": { inputUsdPerMTok: 0.4, outputUsdPerMTok: 1.6 },
  "gpt-5": { inputUsdPerMTok: 5.0, outputUsdPerMTok: 20.0 },
  // Anthropic
  "claude-sonnet-4-6": { inputUsdPerMTok: 3.0, outputUsdPerMTok: 15.0 },
  "claude-haiku-4": { inputUsdPerMTok: 1.0, outputUsdPerMTok: 5.0 },
  "claude-opus-4": { inputUsdPerMTok: 15.0, outputUsdPerMTok: 75.0 },
  // DeepSeek
  "deepseek-chat": { inputUsdPerMTok: 0.14, outputUsdPerMTok: 0.28 },
  "deepseek-reasoner": { inputUsdPerMTok: 0.14, outputUsdPerMTok: 0.28 },
  // Local / unknown (treated as $0)
  local: { inputUsdPerMTok: 0, outputUsdPerMTok: 0 },
};

// ---------------------------------------------------------------------------
// computeCost — pure function
// ---------------------------------------------------------------------------

/**
 * Compute the USD cost for a single request. Returns 0 when
 * the model is unknown to the pricing table.
 *
 * Cache-read tokens (optional) are billed at the **input** rate.
 */
export function computeCost(
  model: string,
  inputTokens: number,
  outputTokens: number,
  pricing: Record<string, TokenPrice> = DEFAULT_PRICING,
  cacheReadTokens = 0,
): number {
  const price = pricing[model];
  if (!price) return 0;
  const inputCost =
    ((inputTokens + cacheReadTokens) / 1_000_000) * price.inputUsdPerMTok;
  const outputCost = (outputTokens / 1_000_000) * price.outputUsdPerMTok;
  return Math.round((inputCost + outputCost) * 1e6) / 1e6;
}

/** Default warn threshold as a fraction of the hard ceiling. */
export const DEFAULT_WARN_AT_FRACTION = 0.8;

/**
 * Pre-call admission: true when spent is already at/over the ceiling,
 * or when input-token cost alone would push spend over the ceiling
 * (output tokens unknown — optimistic lower bound).
 */
export function wouldExceedCostCeiling(opts: {
  spentUsd: number;
  ceilingUsd: number;
  model: string;
  estimatedInputTokens: number;
  pricing?: Record<string, TokenPrice>;
}): boolean {
  if (opts.spentUsd >= opts.ceilingUsd) return true;
  const incremental = computeCost(
    opts.model,
    Math.max(0, opts.estimatedInputTokens),
    0,
    opts.pricing ?? DEFAULT_PRICING,
  );
  return opts.spentUsd + incremental > opts.ceilingUsd;
}

// ---------------------------------------------------------------------------
// CostTracker — accumulates usage across a run
// ---------------------------------------------------------------------------

/** A single usage event (what the model adapter reports). */
export interface Usage {
  /** Tokens in the request (prompt). */
  inputTokens: number;
  /** Tokens in the response (completion). */
  outputTokens: number;
  /** Prompt-cache read tokens (OpenAI-style), if reported. */
  cacheReadTokens?: number;
}

/** The accumulated state of a run. */
export interface RunCost {
  inputTokens: number;
  outputTokens: number;
  /** USD cost summed across all addUsage() calls. */
  costUsd: number;
  /** Accumulated cache-read tokens (0 when none reported). */
  cacheReadTokens: number;
}

export interface CostTrackerOptions {
  model: string;
  pricing?: Record<string, TokenPrice>;
  /** Soft warn threshold in USD (does not stop the run). */
  warnAtUsd?: number;
  /** Hard ceiling in USD (loop aborts when exceeded). */
  ceilingUsd?: number;
}

/**
 * Accumulates usage across a run and computes total cost.
 */
export class CostTracker {
  private inputTokens = 0;
  private outputTokens = 0;
  private cacheReadTokens = 0;
  private costUsd = 0;
  private model: string;
  private pricing: Record<string, TokenPrice>;
  private warnAtUsd: number | undefined;
  private ceilingUsd: number | undefined;
  private warnFired = false;

  constructor(options: CostTrackerOptions) {
    this.model = options.model;
    this.pricing = options.pricing ?? DEFAULT_PRICING;
    this.warnAtUsd = options.warnAtUsd;
    this.ceilingUsd = options.ceilingUsd;
  }

  get currentModel(): string {
    return this.model;
  }

  getWarnAtUsd(): number | undefined {
    return this.warnAtUsd;
  }

  getCeilingUsd(): number | undefined {
    return this.ceilingUsd;
  }

  /** Whether the soft warn band has already been signaled. */
  hasWarned(): boolean {
    return this.warnFired;
  }

  /**
   * Configure / update warn + ceiling (e.g. after Agent options resolve).
   * Does not reset the soft-warn latch (`warnFired`).
   */
  setBudget(opts: { warnAtUsd?: number; ceilingUsd?: number }): void {
    if (opts.warnAtUsd !== undefined) this.warnAtUsd = opts.warnAtUsd;
    if (opts.ceilingUsd !== undefined) this.ceilingUsd = opts.ceilingUsd;
  }

  /**
   * Project totals if `usage` were added (no mutation). Used by
   * compact/summarize to refuse billing that would breach the ceiling.
   */
  projectAddUsage(usage: Usage, modelOverride?: string): RunCost {
    const cache = usage.cacheReadTokens ?? 0;
    const billed =
      modelOverride !== undefined && modelOverride.length > 0
        ? modelOverride
        : this.model;
    const delta = computeCost(
      billed,
      usage.inputTokens,
      usage.outputTokens,
      this.pricing,
      cache,
    );
    return {
      inputTokens: this.inputTokens + usage.inputTokens,
      outputTokens: this.outputTokens + usage.outputTokens,
      costUsd: this.costUsd + delta,
      cacheReadTokens: this.cacheReadTokens + cache,
    };
  }

  addUsage(usage: Usage, modelOverride?: string): void {
    const cache = usage.cacheReadTokens ?? 0;
    this.inputTokens += usage.inputTokens;
    this.outputTokens += usage.outputTokens;
    this.cacheReadTokens += cache;
    // Bill this call at the override (or current) model. Only advance
    // currentModel when the override is in the pricing table so unknown
    // response.model values do not zero out later pre-call admission.
    const billed =
      modelOverride !== undefined && modelOverride.length > 0
        ? modelOverride
        : this.model;
    if (
      modelOverride !== undefined &&
      modelOverride.length > 0 &&
      Object.prototype.hasOwnProperty.call(this.pricing, modelOverride)
    ) {
      this.model = modelOverride;
    }
    this.costUsd += computeCost(
      billed,
      usage.inputTokens,
      usage.outputTokens,
      this.pricing,
      cache,
    );
  }

  addSubagentCost(costUsd: number): void {
    this.costUsd += costUsd;
  }

  setModel(model: string): void {
    this.model = model;
  }

  total(): RunCost {
    return {
      inputTokens: this.inputTokens,
      outputTokens: this.outputTokens,
      costUsd: this.costUsd,
      cacheReadTokens: this.cacheReadTokens,
    };
  }

  /**
   * Snapshot level for the next `cost_snapshot` emit.
   * Marks warn as fired on first warn crossing.
   */
  snapshotLevel(): "info" | "warn" | "exceeded" {
    if (
      this.ceilingUsd !== undefined &&
      this.costUsd > this.ceilingUsd
    ) {
      return "exceeded";
    }
    if (
      this.warnAtUsd !== undefined &&
      this.costUsd >= this.warnAtUsd
    ) {
      if (!this.warnFired) {
        this.warnFired = true;
        return "warn";
      }
    }
    return "info";
  }

  reset(): void {
    this.inputTokens = 0;
    this.outputTokens = 0;
    this.cacheReadTokens = 0;
    this.costUsd = 0;
    this.warnFired = false;
  }
}

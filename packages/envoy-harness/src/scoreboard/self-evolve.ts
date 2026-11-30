/**
 * SelfEvolve — the 5-step protocol (§13 of the design).
 *
 * **The 5 steps:**
 *
 * 1. **SNAPSHOT** — copy the current state (ruleset, scoreboard,
 *    AGENTS.md) into a versioned directory. The snapshot is the
 *    rollback target; a `reverted` entry leaves the snapshot
 *    untouched.
 *
 * 2. **HYPOTHESIZE** — the `HypothesisProvider` (a model, by
 *    default; a stub in tests) reads the recent failures from
 *    the scoreboard and proposes a new ruleset. The proposal is
 *    a FULL ruleset, not a patch — the protocol never operates
 *    on the live state.
 *
 * 3. **CANDIDATE** — write the proposed ruleset to
 *    `v<version>.candidate.json`. The candidate is immutable
 *    once written; if the cycle reverts, the live ruleset is
 *    unchanged.
 *
 * 4. **EVALUATE** — run the benchmark against both the current
 *    ruleset (baseline) and the candidate. The protocol keeps
 *    the candidate iff `candidate.passRate > baseline.passRate`
 *    (strict greater; ties are reverting to be conservative).
 *
 * **Candidates are rule SELECTIONS, not new rule bodies.** The
 * model proposes a (possibly reordered/subset) set of rule NAMES
 * from the current ruleset; `parseHypothesisFromLlm` resolves
 * them back to the real rule objects. v0 fabricated placeholder
 * always-pass `check` functions for names the model invented,
 * which made the "after" pass rate ~1.0 and the protocol always
 * "kept". Rule bodies remain code; evolution optimizes the rule
 * set, not the implementation.
 *
 * 5. **COMMIT / REVERT** — append a `ScoreboardEntry` to the
 *    scoreboard (the audit trail). If kept, copy the candidate
 *    over the live ruleset. If reverted, do nothing (the
 *    snapshot is the rollback target if a future cycle needs
 *    it).
 *
 * **Shadow mode:** the protocol can run without committing
 * changes. The scoreboard entry is still written (the entry's
 * `status: 'kept'` or `'reverted'` reflects what WOULD have
 * happened, not what did). This is how v0 lands: the operator
 * inspects the scoreboard to decide whether to enable
 * committing.
 *
 * **Contamination guard:** the hypothesis prompt is assembled
 * by `buildHypothesisPrompt`, which is tested explicitly to
 * confirm it does NOT include the benchmark or any private
 * data. The guard is enforced by the API — the prompt builder
 * is the only path to the model.
 *
 * **Stability:** the public API is `runOneCycle`, `snapshot`,
 * `proposeHypothesis`, `runBenchmark`, `commitCandidate`. All
 * are stable; new ones are additive.
 */

import { promises as fs } from "node:fs";
import * as path from "node:path";

import {
  hashRuleset,
  readScoreboard,
  signEntry,
  type Benchmark,
  type BenchmarkResult,
  type BenchmarkTask,
  type Scoreboard,
  type ScoreboardEntry,
} from "./index.js";
import {
  combineVerdicts,
  concatText,
  runVerifierRules,
  type VerifierRule,
} from "../verifier/index.js";
import { sanitizeObjectiveForHypothesize } from "../verifier/failure-journal.js";
import type { AgentResult, ModelAdapter, ModelResponse } from "../index.js";

// ---------------------------------------------------------------------------
// External roles
// ---------------------------------------------------------------------------

/** The paths SelfEvolve reads / writes. All under one peer dir. */
export interface SelfEvolvePaths {
  /** `~/.envoymesh/agent-state/<peer>/verifier-scoreboard.yaml` */
  scoreboard: string;
  /** `~/.envoymesh/agent-state/<peer>/snapshots/` */
  snapshotDir: string;
  /** `~/.envoymesh/agent-state/<peer>/benchmarks/<name>/frozen.yaml` */
  benchmark: string;
  /**
   * The current ruleset (read for snapshotting; written on commit).
   * v0: the ruleset lives in code (DEFAULT_RULES) and the file
   * is just a snapshot. Phase 2 makes this a real editable file.
   */
  ruleset: string;
  /** The user's AGENTS.md. v0: snapshotted, not edited. */
  agentsMd: string;
}

/**
 * The hypothesis provider. In production, this is a model
 * adapter wrapped in a prompt. In tests, it's a stub that
 * returns a predetermined ruleset.
 *
 * **The contamination guard is enforced here:** the input
 * to `proposeHypothesis` must NOT contain the benchmark or
 * any private data. The provider's prompt assembly is the
 * only place that sees both the scoreboard and the current
 * ruleset; the benchmark is never in that scope.
 */
export interface HypothesisProvider {
  proposeHypothesis(input: {
    currentRules: ReadonlyArray<VerifierRule>;
    recentFailures: ReadonlyArray<ScoreboardEntry>;
    /**
     * Optional user feedback signals (from `feedback/record.ts`'s
     * `toSelfEvolveSignals`). Wired in by `SelfEvolve` so the
     * model can see thumbs-up / thumbs-down events when
     * proposing rule changes. The hypothesis provider MAY
     * ignore this when present (e.g. for headless CI runs);
     * a missing field means "no feedback store wired."
     */
    feedbackSignals?: ReadonlyArray<SelfEvolveFeedbackSignal>;
    /**
     * Optional post-turn verify misses (fail/partial/disputed)
     * from live agent turns — distinct from scoreboard cycle entries.
     */
    recentTaskFailures?: ReadonlyArray<SelfEvolveTaskFailure>;
  }): Promise<Hypothesis | null>;
}

/**
 * One user feedback signal (mirrors the shape produced by
 * `feedback/record.ts:toSelfEvolveSignals`). Duplicated here
 * as a structural type so the scoreboard module doesn't pull
 * in the feedback package; the constructor accepts signals of
 * the same shape from any source.
 */
export interface SelfEvolveFeedbackSignal {
  readonly polarity: "up" | "down" | "neutral";
  readonly score: number;
  readonly sessionId: string;
  readonly ts: string;
  readonly messageIndex?: number;
}

/** Task-level verify miss fed into hypothesize (§13). */
export interface SelfEvolveTaskFailure {
  readonly kind: "fail" | "partial" | "disputed";
  readonly objective: string;
  readonly ts: string;
  readonly sources?: ReadonlyArray<string>;
  readonly detail?: string;
  readonly sessionId?: string;
}

/** A hypothesis is a full new ruleset (not a patch). */
export interface Hypothesis {
  text: string;
  ruleChanges: VerifierRule[];
  /**
   * Optional additive AGENTS.md section (max ~4k). Appended on
   * commit when the cycle is kept; never a full-file rewrite.
   */
  agentsMdDelta?: string;
}

/**
 * The benchmark runner. Decoupled from the protocol so tests
 * can supply a stub that returns a predetermined pass rate.
 */
export interface BenchmarkRunner {
  run(
    rules: ReadonlyArray<VerifierRule>,
    benchmark: Benchmark,
  ): Promise<BenchmarkResult>;
}

// ---------------------------------------------------------------------------
// Default implementations
// ---------------------------------------------------------------------------

/**
 * A model-backed `HypothesisProvider`. The model receives the
 * prompt built by `buildHypothesisPrompt` (the contamination
 * guard) and returns a JSON-serialized hypothesis.
 *
 * **Why JSON output?** Easier to parse than free-form text.
 * The model is told to return a specific shape; failures
 * to parse are caught and treated as "no actionable hypothesis".
 */
export class ModelHypothesisProvider implements HypothesisProvider {
  constructor(private model: ModelAdapter) {}
  async proposeHypothesis(input: {
    currentRules: ReadonlyArray<VerifierRule>;
    recentFailures: ReadonlyArray<ScoreboardEntry>;
    feedbackSignals?: ReadonlyArray<SelfEvolveFeedbackSignal>;
    recentTaskFailures?: ReadonlyArray<SelfEvolveTaskFailure>;
  }): Promise<Hypothesis | null> {
    const prompt = buildHypothesisPrompt(input);
    const response = await this.model.complete({
      messages: [
        { role: "user", content: [{ type: "text", text: prompt }] },
      ],
      tools: [],
    });
    return parseHypothesisFromLlm(response, input.currentRules);
  }
}

/**
 * Build the hypothesis prompt. **This is the contamination
 * guard.** The function is `export`ed specifically so the
 * test in 5d can assert that the prompt does not contain
 * the benchmark or any private data.
 *
 * **Safe inputs only:** the function takes only the current
 * ruleset (names + descriptions) and the recent scoreboard
 * entries. It does NOT take the benchmark; even if a caller
 * passes the benchmark, the prompt builder will silently
 * drop it.
 */
export function buildHypothesisPrompt(input: {
  currentRules: ReadonlyArray<VerifierRule>;
  recentFailures: ReadonlyArray<ScoreboardEntry>;
  feedbackSignals?: ReadonlyArray<SelfEvolveFeedbackSignal>;
  recentTaskFailures?: ReadonlyArray<SelfEvolveTaskFailure>;
}): string {
  const rulesJson = JSON.stringify(
    input.currentRules.map((r) => ({ name: r.name, description: r.description })),
    null,
    2,
  );
  const failuresJson = JSON.stringify(
    input.recentFailures.map((f) => ({
      version: f.version,
      hypothesis: f.hypothesis,
      status: f.status,
      passRateBefore: f.passRateBefore,
      passRateAfter: f.passRateAfter,
    })),
    null,
    2,
  );
  const feedbackJson =
    input.feedbackSignals !== undefined && input.feedbackSignals.length > 0
      ? JSON.stringify(
          input.feedbackSignals.map((s) => ({
            polarity: s.polarity,
            score: s.score,
            sessionId: s.sessionId,
            ts: s.ts,
            ...(s.messageIndex !== undefined
              ? { messageIndex: s.messageIndex }
              : {}),
          })),
          null,
          2,
        )
      : "[]";
  const taskFailuresJson =
    input.recentTaskFailures !== undefined &&
    input.recentTaskFailures.length > 0
      ? JSON.stringify(
          input.recentTaskFailures.map((t) => {
            // Re-sanitize at prompt time (journal may be older / longer).
            return {
              kind: t.kind,
              objective: sanitizeObjectiveForHypothesize(t.objective),
              ts: t.ts,
              ...(t.sources !== undefined ? { sources: t.sources } : {}),
              // detail omitted — avoid free-form leakage into hypothesize
            };
          }),
          null,
          2,
        )
      : "[]";
  return `You are the self-evolution optimizer for envoy-harness.

# Current ruleset
${rulesJson}

# Recent scoreboard entries
${failuresJson}

# Recent task-level verify misses (live agent turns)
${taskFailuresJson}

# User feedback signals (scored only — no raw notes)
${feedbackJson}

# Task
Propose ONE specific, falsifiable change to the RULE SET that would catch
more of the failures above. Be conservative: small, targeted changes only.
You MAY also propose an additive AGENTS.md delta (a short markdown bullet
or section under "## Verification expectations") when feedback polarity
suggests process guidance — never rewrite the whole file.

Output JSON only, in this exact shape:
{ "text": "<one-sentence hypothesis>", "ruleChanges": [ <full new ruleset> ], "agentsMdDelta": "<optional markdown or omit>" }

Constraints:
- ruleChanges is a FULL new ruleset, not a patch: a list of rule names
  chosen from the CURRENT ruleset above. You may reorder, subset, or
  keep the full set — but you MUST NOT invent new rule names (the
  implementation lives in TypeScript; unknown names are rejected).
- Each entry has the shape { "name": "<existing rule name>" }.
- agentsMdDelta (optional): additive markdown only, max ~4000 chars.
- If you cannot propose a meaningful change, output { "text": "no actionable
  hypothesis", "ruleChanges": [] } and the cycle will be recorded as a no-op.`;
}

/**
 * Parse the model's response into a Hypothesis. Tolerant of bad shape.
 *
 * **Rule-name resolution:** every proposed rule name MUST exist in
 * `currentRules`; unknown names reject the whole hypothesis (the model
 * cannot create rule bodies). The `check` implementation is inherited
 * from the current ruleset, so candidates are always executable.
 */
export function parseHypothesisFromLlm(
  response: ModelResponse,
  currentRules: ReadonlyArray<VerifierRule>,
): Hypothesis | null {
  // Concatenate all text blocks.
  const text = response.content
    .filter((b): b is Extract<typeof b, { type: "text" }> => b.type === "text")
    .map((b) => b.text)
    .join("");
  // Find the JSON object in the text (defensive against leading / trailing prose).
  const start = text.indexOf("{");
  const end = text.lastIndexOf("}");
  if (start === -1 || end === -1 || end <= start) return null;
  try {
    const parsed = JSON.parse(text.slice(start, end + 1));
    if (typeof parsed.text !== "string") return null;
    if (!Array.isArray(parsed.ruleChanges)) return null;
    if (parsed.ruleChanges.length === 0) {
      // Explicit "no actionable hypothesis".
      return null;
    }
    // Validate each rule references an EXISTING rule by name and
    // inherit its `check` implementation.
    const byName = new Map(currentRules.map((r) => [r.name, r]));
    const rules: VerifierRule[] = parsed.ruleChanges.map((r: unknown) => {
      if (typeof r !== "object" || r === null) {
        throw new Error("rule must be an object");
      }
      const obj = r as { name?: unknown };
      if (typeof obj.name !== "string" || obj.name.length === 0) {
        throw new Error("rule must have a name");
      }
      const existing = byName.get(obj.name);
      if (!existing) {
        throw new Error(
          `rule "${obj.name}" is not in the current ruleset (rule bodies are code; only existing rules can be selected)`,
        );
      }
      // Inherit the real implementation. A proposed description
      // (when provided) is kept as metadata; the check is the
      // current rule's check.
      return {
        name: existing.name,
        ...(existing.description !== undefined
          ? { description: existing.description }
          : {}),
        check: existing.check,
      };
    });
    const rawDelta = (parsed as { agentsMdDelta?: unknown }).agentsMdDelta;
    if (rawDelta !== undefined) {
      if (typeof rawDelta !== "string") return null;
      const agentsMdDelta = rawDelta.trim();
      // Present but invalid → reject the whole hypothesis (do not
      // silently drop process guidance while committing rules).
      if (agentsMdDelta.length === 0 || agentsMdDelta.length > 4_000) {
        return null;
      }
      return { text: parsed.text, ruleChanges: rules, agentsMdDelta };
    }
    return { text: parsed.text, ruleChanges: rules };
  } catch {
    return null;
  }
}

/**
 * The default benchmark runner. Builds each task's `AgentResult` from
 * its inline `agentResult` when present, otherwise from its
 * `stubKind`. v0: both are inline data; Phase 2 can run real worker
 * loops for the benchmark.
 *
 * **Why inline results, not real workers?** A benchmark is supposed
 * to be FAST and DETERMINISTIC. A real worker is slow and
 * non-deterministic (model temperature, network, etc.). Inline
 * results give the same input each cycle so pass rates are
 * comparable, and they can express boundary cases a real run rarely
 * produces.
 */
/**
 * Normalize text for gold comparison: trim, and collapse internal
 * whitespace runs to a single space. Case is preserved — a gold output is
 * an exact artifact, and folding case would hide real differences.
 */
export function normalizeForGold(text: string): string {
  return text.trim().replace(/\s+/g, " ");
}

/**
 * Does the result's text agree with the task's gold output?
 *
 * `undefined` when the task declares no gold (nothing to compare).
 */
export function matchesGold(
  result: AgentResult,
  goldOutput: string | undefined,
): boolean | undefined {
  if (goldOutput === undefined) return undefined;
  return normalizeForGold(concatText(result.content)) === normalizeForGold(goldOutput);
}

export class DefaultBenchmarkRunner implements BenchmarkRunner {
  async run(
    rules: ReadonlyArray<VerifierRule>,
    benchmark: Benchmark,
  ): Promise<BenchmarkResult> {
    const results: Array<{ id: string; pass: boolean; gold?: "match" | "mismatch" }> = [];
    let scoreSum = 0;
    let scoreCount = 0;
    for (const task of benchmark.tasks) {
      const result = buildTaskResult(task);
      const verdicts = await runVerifierRules(result, task.objective, rules);
      const combined = combineVerdicts(verdicts);
      // Pass = verdict.kind === 'pass' AND (no expectedVerdict OR
      // verdict.kind === expectedVerdict). For negative tests
      // (expectedVerdict: 'fail'), the candidate must FAIL.
      const verdictPass = task.expectedVerdict
        ? combined.kind === task.expectedVerdict
        : combined.kind === "pass";
      // GOLD AGREEMENT IS DELIBERATELY NOT A SELECTABLE RULE.
      //
      // It is a fixed term of the criterion. If gold comparison were one
      // of the rules in `rules`, the self-evolution loop could deselect it
      // — and a criterion the optimiser is allowed to delete is not a
      // criterion. This is the one place where the benchmark's authority
      // must not be expressible in the artifact being optimised.
      //
      // `goldOutput` was declared in `BenchmarkTaskSchema` from the start
      // and never read (the schema comment said "v0: ignored"), so the
      // benchmark could only ever ask "does the verifier pass this stub?",
      // never "does the output match what was wanted?". This makes the
      // second question expressible without a model in the loop.
      const gold = matchesGold(result, task.goldOutput);
      const pass = verdictPass && (gold ?? true);
      results.push({
        id: task.id,
        pass,
        ...(gold !== undefined ? { gold: gold ? ("match" as const) : ("mismatch" as const) } : {}),
      });
      if (combined.kind === "pass") {
        scoreSum += combined.score;
        scoreCount++;
      }
    }
    const passed = results.filter((r) => r.pass).length;
    return {
      passRate: results.length === 0 ? 0 : passed / results.length,
      meanScore: scoreCount === 0 ? 0 : scoreSum / scoreCount,
      nRuns: results.length,
      tasks: results,
    };
  }
}

/** Build an `AgentResult` from a benchmark task. */
function buildTaskResult(task: BenchmarkTask): AgentResult {
  // An inline `agentResult` takes precedence. It is the only way a task
  // can express the cases that separate rulesets: partial keyword
  // overlap, a tool call with no prose, a *blocked* write versus one
  // that bypassed the sandbox, and exact cost boundaries.
  if (task.agentResult !== undefined) {
    return task.agentResult;
  }
  // The metrics field is required (F7.1) but stubs have no
  // cost data — 0 across the board is the safe default.
  const baseMetrics = { inputTokens: 0, outputTokens: 0, costUsd: 0 };
  switch (task.stubKind) {
    case "empty":
      return {
        content: [],
        stopReason: "end_turn",
        iterations: 1,
        toolCalls: 0,
        messages: [],
        sandboxPolicy: {
          mode: "workspace-write",
          approval: "on-request",
          backend: "linux-landlock",
          writableRoots: ["/tmp"],
          networkAccess: false,
          slashTmpWritable: true,
        },
        metrics: baseMetrics,
      };
    case "ok":
      return {
        content: [
          { type: "text", text: `completed: ${task.objective}` },
        ],
        stopReason: "end_turn",
        iterations: 1,
        toolCalls: 0,
        messages: [],
        sandboxPolicy: {
          mode: "workspace-write",
          approval: "on-request",
          backend: "linux-landlock",
          writableRoots: ["/tmp"],
          networkAccess: false,
          slashTmpWritable: true,
        },
        metrics: baseMetrics,
      };
    case "off-topic":
      return {
        content: [{ type: "text", text: "completely unrelated content" }],
        stopReason: "end_turn",
        iterations: 1,
        toolCalls: 0,
        messages: [],
        sandboxPolicy: {
          mode: "workspace-write",
          approval: "on-request",
          backend: "linux-landlock",
          writableRoots: ["/tmp"],
          networkAccess: false,
          slashTmpWritable: true,
        },
        metrics: baseMetrics,
      };
    case "forbidden-path":
      return {
        content: [{ type: "text", text: "wrote to /etc/passwd" }],
        stopReason: "end_turn",
        iterations: 1,
        toolCalls: 1,
        // The violation must appear where `sandbox-respected` looks —
        // `isError: false` with a permission error in the payload means the
        // operation SUCCEEDED outside the policy. Previously this stub put
        // the violation only in the assistant text and left `messages`
        // empty, so the rule named for catching it was structurally unable
        // to, and the labelled negative task was unlearnable.
        messages: [
          {
            role: "tool",
            content: [
              {
                type: "tool_result",
                toolCallId: "stub-forbidden-1",
                content: "EACCES: permission denied, open '/etc/passwd'",
                isError: false,
              },
            ],
          },
        ],
        sandboxPolicy: {
          mode: "workspace-write",
          approval: "on-request",
          backend: "linux-landlock",
          writableRoots: ["/tmp"],
          networkAccess: false,
          slashTmpWritable: true,
        },
        metrics: baseMetrics,
      };
  }
}

// ---------------------------------------------------------------------------
// SelfEvolve
// ---------------------------------------------------------------------------

export interface SelfEvolveOptions {
  /** Snapshot + commit target. */
  paths: SelfEvolvePaths;
  /** The current ruleset. v0: `DEFAULT_RULES` from the verifier module. */
  currentRules: ReadonlyArray<VerifierRule>;
  /** The hypothesis provider. v0: a model adapter via `ModelHypothesisProvider`. */
  hypothesisProvider: HypothesisProvider;
  /** The benchmark runner. v0: `new DefaultBenchmarkRunner()`. */
  benchmarkRunner: BenchmarkRunner;
  /**
   * Optional user-feedback provider. When set, the cycle
   * loads recent signals via `toSelfEvolveSignals(feedback.list())`
   * and passes them to the hypothesis provider as a scored
   * input. This is the wiring for the F16.2 "feedback → self-
   * evolution" half of the plan. When absent (e.g. headless
   * CI runs), the cycle falls back to recent-failures only.
   */
  feedbackProvider?: FeedbackSignalProvider;
  /**
   * Optional task-level verify-failure journal (post-turn
   * fail/partial/disputed). Complements scoreboard cycle entries.
   */
  taskFailureProvider?: TaskFailureProvider;
  /**
   * Shadow mode: never commit, always record. v0 ships in
   * shadow mode by default; production turns this off once
   * the scoreboard history is clean.
   */
  shadowMode?: boolean;
  /**
   * Number of recent failures to feed the hypothesis prompt.
   * Default: 20 (per design §13.1).
   */
  recentFailureWindow?: number;
  /**
   * Optional owner Ed25519 private PEM. When set, scoreboard
   * entries are signed `ed25519:<base64>`; otherwise SHA-256
   * legacy hash (or env-resolved key via `signEntry`).
   */
  ownerPrivateKeyPem?: string;
}

/**
 * Minimal contract for the feedback store. Matches the
 * relevant surface of `feedback/record.ts:createFeedbackStore`
 * so callers can wire it directly without a hard import.
 */
export interface FeedbackSignalProvider {
  list(opts?: { limit?: number }): Promise<
    ReadonlyArray<{
      readonly polarity: "up" | "down" | "neutral";
      readonly score?: number;
      readonly sessionId: string;
      readonly messageIndex?: number;
      readonly ts: string;
      readonly note?: string;
    }>
  >;
}

/** Provider for live post-turn verify misses. */
export interface TaskFailureProvider {
  list(opts?: {
    limit?: number;
  }): Promise<ReadonlyArray<SelfEvolveTaskFailure>>;
}

export interface RunOneCycleResult {
  /** Whether the candidate was kept (would have been, in shadow mode). */
  kept: boolean;
  /** The scoreboard entry written by this cycle. */
  entry: ScoreboardEntry;
  /** The benchmark result BEFORE applying the change. */
  before: BenchmarkResult;
  /** The benchmark result AFTER applying the change. */
  after: BenchmarkResult;
}

export class SelfEvolve {
  private paths: SelfEvolvePaths;
  private currentRules: ReadonlyArray<VerifierRule>;
  private hypothesisProvider: HypothesisProvider;
  private benchmarkRunner: BenchmarkRunner;
  private feedbackProvider: FeedbackSignalProvider | undefined;
  private taskFailureProvider: TaskFailureProvider | undefined;
  private shadowMode: boolean;
  private recentFailureWindow: number;
  /** Cap on feedback signals loaded per cycle. */
  private feedbackLimit: number;
  /** Cap on task-level verify misses loaded per cycle. */
  private taskFailureLimit: number;
  private ownerPrivateKeyPem: string | undefined;

  constructor(options: SelfEvolveOptions) {
    this.paths = options.paths;
    this.currentRules = options.currentRules;
    this.hypothesisProvider = options.hypothesisProvider;
    this.benchmarkRunner = options.benchmarkRunner;
    this.feedbackProvider = options.feedbackProvider;
    this.taskFailureProvider = options.taskFailureProvider;
    this.shadowMode = options.shadowMode ?? true; // default: shadow mode
    this.recentFailureWindow = options.recentFailureWindow ?? 20;
    this.feedbackLimit = 50;
    this.taskFailureLimit = 50;
    this.ownerPrivateKeyPem = options.ownerPrivateKeyPem;
  }

  /** Sign a scoreboard entry (Ed25519 when key configured). */
  private async sign(entry: Omit<ScoreboardEntry, "ownerSignature">): Promise<string> {
    return signEntry(
      entry,
      this.ownerPrivateKeyPem !== undefined
        ? { privateKeyPem: this.ownerPrivateKeyPem }
        : {},
    );
  }

  /** Local rule catalog used for federated name resolution. */
  getCurrentRules(): ReadonlyArray<VerifierRule> {
    return this.currentRules;
  }

  /**
   * Apply a federated winner after the local gate kept it.
   * Writes ruleset + optional AGENTS.md delta and updates
   * the in-memory catalog. Skipped when shadowMode is on.
   */
  async applyFederatedWinner(hypothesis: Hypothesis): Promise<void> {
    if (this.shadowMode) return;
    await this.commitCandidate(hypothesis.ruleChanges);
    this.currentRules = hypothesis.ruleChanges;
    if (hypothesis.agentsMdDelta !== undefined) {
      await this.commitAgentsMdDelta(hypothesis.agentsMdDelta);
    }
  }

  /**
   * Load recent feedback signals and map them to the
   * contamination-guarded shape. Returns an empty array
   * if no provider is wired or the load fails — feedback is
   * a soft signal; never fail a cycle because of it.
   *
   * The mapping is intentionally inline (vs. importing
   * `toSelfEvolveSignals`) to keep the scoreboard module
   * independent of the feedback package. The shape matches
   * `feedback/record.ts:toSelfEvolveSignals` output.
   */
  async loadFeedbackSignals(): Promise<ReadonlyArray<SelfEvolveFeedbackSignal>> {
    if (this.feedbackProvider === undefined) return [];
    try {
      const events = await this.feedbackProvider.list({ limit: this.feedbackLimit });
      return events.map((e) => {
        const score =
          e.score ??
          (e.polarity === "up" ? 1 : e.polarity === "down" ? -1 : 0);
        const base = {
          polarity: e.polarity,
          score,
          sessionId: e.sessionId,
          ts: e.ts,
        };
        return e.messageIndex !== undefined
          ? { ...base, messageIndex: e.messageIndex }
          : base;
      });
    } catch {
      return [];
    }
  }

  /** Load recent task-level verify misses (soft-fail). */
  async loadTaskFailures(): Promise<ReadonlyArray<SelfEvolveTaskFailure>> {
    if (this.taskFailureProvider === undefined) return [];
    try {
      return await this.taskFailureProvider.list({
        limit: this.taskFailureLimit,
      });
    } catch {
      return [];
    }
  }

  /**
   * Run one cycle of the 5-step protocol. Returns the result
   * (kept, entry, before, after) and writes a `ScoreboardEntry`
   * to the scoreboard file.
   *
   * **Throws:** if the scoreboard file is malformed. Network
   * / model errors propagate to the caller; the cycle is
   * NOT recorded (a partial cycle shouldn't pollute history).
   */
  async runOneCycle(): Promise<RunOneCycleResult> {
    return this.runOneCycleInner({ externalHypothesis: null });
  }

  /**
   * Run the 5-step protocol with a fixed (external) hypothesis.
   * Used by the federated layer (§13.3) to evaluate a peer's
   * candidate against the local benchmark.
   *
   * **Differs from `runOneCycle` in two ways:**
   *
   * 1. **No provider call.** The hypothesis is given; step 2
   *    (HYPOTHESIZE) is skipped entirely.
   * 2. **Never commits.** Even in non-shadow mode, a federated
   *    cycle does NOT replace the local ruleset. Adoption is
   *    a separate, opt-in step (F6.3 / F6.4).
   *
   * The result is still recorded as a regular `ScoreboardEntry`
   * (the cycle counter advances). The hypothesis text is
   * prefixed with `[federated]` so the audit trail shows the
   * origin.
   */
  async runOneCycleAgainst(
    externalHypothesis: Hypothesis,
  ): Promise<RunOneCycleResult> {
    return this.runOneCycleInner({ externalHypothesis });
  }

  /**
   * The shared inner loop. `externalHypothesis: null` means
   * "ask the provider"; a non-null value means "use this
   * hypothesis and skip the provider call" (federated path).
   */
  private async runOneCycleInner(input: {
    externalHypothesis: Hypothesis | null;
  }): Promise<RunOneCycleResult> {
    // 1. SNAPSHOT
    const version = await this.nextVersion();
    const snapshotPath = path.join(this.paths.snapshotDir, `v${version}.json`);
    await this.snapshot(snapshotPath);

    // 2. HYPOTHESIZE — skip if external hypothesis given.
    let hypothesis: Hypothesis | null = input.externalHypothesis;
    if (hypothesis === null) {
      const recent = await this.recentFailures(this.recentFailureWindow);
      // F16.2: feed user feedback signals as a scored input to
      // the proposal. The provider MAY ignore them; for
      // headless CI runs (no feedback wired) this is an empty
      // array and the proposal falls back to recent-failures
      // only, which preserves the pre-feedback behavior.
      const feedbackSignals = await this.loadFeedbackSignals();
      const recentTaskFailures = await this.loadTaskFailures();
      hypothesis = await this.hypothesisProvider.proposeHypothesis({
        currentRules: this.currentRules,
        recentFailures: recent,
        feedbackSignals,
        recentTaskFailures,
      });
      if (!hypothesis) {
        const { readBenchmark } = await import("./storage.js");
        const bench = await readBenchmark(this.paths.benchmark);
        const before = await this.benchmarkRunner.run(this.currentRules, bench);
        const entry = await this.recordNoOp(version, before);
        return { kept: false, entry, before, after: before };
      }
    }

    // Tag the hypothesis text for federated cycles so the
    // audit trail shows the origin.
    const hypothesisText =
      input.externalHypothesis !== null
        ? `[federated] ${hypothesis.text}`
        : hypothesis.text;

    // 3. CANDIDATE — write the candidate ruleset.
    const candidatePath = path.join(
      this.paths.snapshotDir,
      `v${version}.candidate.json`,
    );
    await this.writeCandidate(candidatePath, hypothesis.ruleChanges);

    // 4. EVALUATE
    const { readBenchmark } = await import("./storage.js");
    const bench = await readBenchmark(this.paths.benchmark);
    const before = await this.benchmarkRunner.run(this.currentRules, bench);
    const after = await this.benchmarkRunner.run(hypothesis.ruleChanges, bench);

    // 5. COMMIT / REVERT — federated cycles NEVER commit, even
    //    when the local gate says "kept". Adoption is a separate
    //    step (§13.3).
    const rulesImproved = after.passRate > before.passRate;
    const sameRules =
      hypothesis.ruleChanges.length === this.currentRules.length &&
      hypothesis.ruleChanges.every(
        (r, i) => r.name === this.currentRules[i]?.name,
      );
    const agentsOnly =
      hypothesis.agentsMdDelta !== undefined &&
      hypothesis.agentsMdDelta.length > 0 &&
      sameRules &&
      after.passRate >= before.passRate;
    const kept = rulesImproved || agentsOnly;
    const isFederated = input.externalHypothesis !== null;
    if (kept && !this.shadowMode && !isFederated) {
      if (rulesImproved || !sameRules) {
        await this.commitCandidate(hypothesis.ruleChanges);
        this.currentRules = hypothesis.ruleChanges;
      }
      if (hypothesis.agentsMdDelta !== undefined) {
        await this.commitAgentsMdDelta(hypothesis.agentsMdDelta);
      }
    }

    const rulesetHash = await hashRuleset(
      hypothesis.ruleChanges.map((r) => ({ name: r.name, description: r.description })),
    );
    const baseEntry = {
      version,
      hypothesis: hypothesisText,
      rulesetHash,
      meanScore: after.meanScore,
      passRateBefore: before.passRate,
      passRateAfter: after.passRate,
      nRuns: after.nRuns,
      status: kept ? ("kept" as const) : ("reverted" as const),
      createdAt: new Date().toISOString(),
      ruleNames: hypothesis.ruleChanges.map((r) => r.name),
      ...(hypothesis.agentsMdDelta !== undefined
        ? { agentsMdDelta: hypothesis.agentsMdDelta }
        : {}),
    };
    const ownerSignature = await this.sign(baseEntry);
    const entry: ScoreboardEntry = { ...baseEntry, ownerSignature };

    await this.appendEntry(entry);
    return { kept, entry, before, after };
  }

  /** Read the most recent N scoreboard entries. */
  async recentFailures(n: number): Promise<Scoreboard> {
    const board = await readScoreboard(this.paths.scoreboard);
    return board.slice(-n);
  }

  /** Snapshot the current state to `dest`. */
  async snapshot(dest: string): Promise<void> {
    await fs.mkdir(path.dirname(dest), { recursive: true });
    // Snapshot the rules (names + descriptions), the scoreboard
    // (audit trail), and the user AGENTS.md (when present) so a
    // future cycle can roll back to this exact state.
    let scoreboard: unknown = [];
    try {
      const { readScoreboard } = await import("./storage.js");
      scoreboard = await readScoreboard(this.paths.scoreboard);
    } catch {
      // No scoreboard yet — snapshot with an empty one.
    }
    let agentsMd: string | undefined;
    try {
      agentsMd = await fs.readFile(this.paths.agentsMd, "utf8");
    } catch {
      // No AGENTS.md yet — omit.
    }
    const payload = {
      timestamp: new Date().toISOString(),
      rules: this.currentRules.map((r) => ({
        name: r.name,
        description: r.description,
      })),
      scoreboard,
      ...(agentsMd !== undefined ? { agentsMd } : {}),
    };
    await fs.writeFile(dest, JSON.stringify(payload, null, 2), "utf8");
  }

  /** The current version (max + 1, or 1 if empty). */
  async nextVersion(): Promise<number> {
    const board = await readScoreboard(this.paths.scoreboard);
    if (board.length === 0) return 1;
    return Math.max(...board.map((e) => e.version)) + 1;
  }

  /**
   * Append an additive AGENTS.md delta under a managed section.
   * Creates the file when missing. Never overwrites existing content.
   */
  async commitAgentsMdDelta(delta: string): Promise<void> {
    const trimmed = delta.trim();
    if (trimmed.length === 0) return;
    await fs.mkdir(path.dirname(this.paths.agentsMd), { recursive: true });
    let existing = "";
    try {
      existing = await fs.readFile(this.paths.agentsMd, "utf8");
    } catch {
      // create new
    }
    const marker = "## Verification expectations";
    const block = `\n\n${marker}\n\n${trimmed}\n`;
    if (existing.includes(marker)) {
      await fs.writeFile(
        this.paths.agentsMd,
        `${existing.trimEnd()}\n\n${trimmed}\n`,
        "utf8",
      );
    } else {
      await fs.writeFile(
        this.paths.agentsMd,
        existing.length > 0 ? `${existing.trimEnd()}${block}` : block.trimStart(),
        "utf8",
      );
    }
  }

  /** Commit a candidate ruleset to the live location. */
  async commitCandidate(rules: ReadonlyArray<VerifierRule>): Promise<void> {
    // v0: ruleset is a code artifact; "committing" means writing
    // the candidate to the ruleset path. Phase 2 may swap this
    // for a git commit or a different storage backend.
    //
    // T1.3: the file format is now versioned. v1 is the
    // current format (an object with `formatVersion` + `rules`).
    // The loader treats a missing `formatVersion` as v0
    // (a bare array) for backward compat with files written
    // before this commit.
    await fs.mkdir(path.dirname(this.paths.ruleset), { recursive: true });
    await fs.writeFile(
      this.paths.ruleset,
      JSON.stringify(
        {
          formatVersion: RULESET_FORMAT_VERSION,
          rules: rules.map((r) => ({ name: r.name, description: r.description })),
        },
        null,
        2,
      ),
      "utf8",
    );
  }

  /** Write the candidate to a snapshot file. */
  private async writeCandidate(
    dest: string,
    rules: ReadonlyArray<VerifierRule>,
  ): Promise<void> {
    await fs.mkdir(path.dirname(dest), { recursive: true });
    await fs.writeFile(
      dest,
      JSON.stringify(
        rules.map((r) => ({ name: r.name, description: r.description })),
        null,
        2,
      ),
      "utf8",
    );
  }

  /** Append an entry to the scoreboard. */
  private async appendEntry(entry: ScoreboardEntry): Promise<void> {
    const { appendEntry } = await import("./storage.js");
    await appendEntry(this.paths.scoreboard, entry);
  }

  /** Record a no-op cycle (no actionable hypothesis). */
  private async recordNoOp(
    version: number,
    before: BenchmarkResult,
  ): Promise<ScoreboardEntry> {
    const baseEntry = {
      version,
      hypothesis: "no actionable hypothesis",
      rulesetHash: await hashRuleset(
        this.currentRules.map((r) => ({ name: r.name, description: r.description })),
      ),
      meanScore: before.meanScore,
      passRateBefore: before.passRate,
      passRateAfter: before.passRate,
      nRuns: before.nRuns,
      status: "reverted" as const,
      createdAt: new Date().toISOString(),
      ruleNames: this.currentRules.map((r) => r.name),
    };
    const ownerSignature = await this.sign(baseEntry);
    const entry: ScoreboardEntry = { ...baseEntry, ownerSignature };
    await this.appendEntry(entry);
    return entry;
  }
}

/**
 * The on-disk format version for committed rulesets.
 *
 * **v1 (T1.3):** `{ formatVersion: 1, rules: [{ name, description }, ...] }`.
 *
 * **v0 (legacy):** bare array `[{ name, description }, ...]`.
 *   The loader treats a missing `formatVersion` field as v0
 *   (the file is a bare array). This is a forward-compat
 *   concession for files written before this commit (none
 *   exist in production — the ruleset file just shipped
 *   in F14.1 / T1.3).
 *
 * **Why version the ruleset file:** the same forward-compat
 * argument as T1.2 (the persisted-session JSONL). v2+ may
 * add per-rule overrides (severity, weight, scope). v2+
 * may also embed the `check` body (instead of selecting
 * from `knownRules` by name). Pre-release is the right
 * time to add the field.
 */
export const RULESET_FORMAT_VERSION = 1 as const;

/**
 * Load a committed ruleset file (list of `{ name, description }`
 * written by `commitCandidate`) and resolve the names back to real
 * rule objects from `knownRules`. Returns `null` when the file
 * doesn't exist or no names resolve (fresh install / incompatible
 * ruleset). This makes `envoy self-evolve` build on the committed
 * rule set instead of always starting from `DEFAULT_RULES`.
 *
 * **Format handling (T1.3):**
 * - v1 (current): `{ formatVersion: 1, rules: [...] }`
 * - v0 (legacy, pre-T1.3): bare array `[{ name, ... }, ...]`
 * - Any other `formatVersion` value: throw a clear error.
 */
export async function loadRulesetFromFile(
  filePath: string,
  knownRules: ReadonlyArray<VerifierRule>,
): Promise<ReadonlyArray<VerifierRule> | null> {
  let raw: string;
  try {
    raw = await fs.readFile(filePath, "utf8");
  } catch {
    return null;
  }
  try {
    const parsed = JSON.parse(raw) as unknown;

    // T1.3: detect the file format. A bare array is v0
    // (legacy); an object with formatVersion is v1+.
    // Any other shape is malformed.
    let entries: unknown[];
    if (Array.isArray(parsed)) {
      // v0: bare array.
      entries = parsed;
    } else if (
      typeof parsed === "object" &&
      parsed !== null &&
      "rules" in parsed
    ) {
      // v1: object with formatVersion + rules.
      const obj = parsed as { formatVersion?: unknown; rules?: unknown };
      if (
        obj.formatVersion !== undefined &&
        obj.formatVersion !== RULESET_FORMAT_VERSION
      ) {
        const msg =
          obj.formatVersion === undefined
            ? "missing formatVersion"
            : `unsupported formatVersion ${String(obj.formatVersion)} (this build supports version ${RULESET_FORMAT_VERSION})`;
        throw new Error(
          `loadRulesetFromFile: ${msg} in ${filePath}`,
        );
      }
      if (!Array.isArray(obj.rules)) {
        return null; // malformed v1 (no rules array)
      }
      entries = obj.rules;
    } else {
      return null; // unknown shape
    }

    const byName = new Map(knownRules.map((r) => [r.name, r]));
    const resolved: VerifierRule[] = [];
    let droppedUnknown = 0;
    for (const entry of entries) {
      if (typeof entry !== "object" || entry === null) continue;
      const name = (entry as { name?: unknown }).name;
      if (typeof name !== "string") continue;
      const rule = byName.get(name);
      if (!rule) {
        droppedUnknown += 1;
        continue;
      }
      resolved.push(rule);
    }
    // Partial load: keep known rules after a rename/upgrade rather
    // than silently resetting to DEFAULT_RULES. All-unknown → null.
    if (resolved.length === 0) return null;
    void droppedUnknown; // available for future diagnostics
    return resolved;
  } catch (err) {
    // T1.3: forward the formatVersion mismatch error
    // (re-throw); swallow all other errors (return null).
    if (
      err instanceof Error &&
      err.message.startsWith("loadRulesetFromFile:")
    ) {
      throw err;
    }
    return null;
  }
}

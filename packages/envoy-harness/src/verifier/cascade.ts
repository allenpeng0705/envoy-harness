/**
 * 4-source verifier cascade (§12.4).
 *
 * 1. Always run rules → combine
 * 2. pass / fail → done
 * 3. partial / disputed → optional LLM source → recombine
 * 4. still partial / disputed → human escalation hook
 * 5. criticality=high → optional cross source → recombine
 *
 * **Not used by SelfEvolve / DefaultBenchmarkRunner** — those
 * stay rule-only so the frozen benchmark stays deterministic.
 */

import type { AgentResult } from "../agent.js";
import type { ModelAdapter } from "../model.js";
import type { Verdict } from "../types.js";
import { DEFAULT_RULES } from "./rules/index.js";
import { llmSource } from "./source-llm.js";
import {
  combineVerdicts,
  runVerifierRules,
  type VerifierRule,
} from "./types.js";

export type VerifierCascadeSource = "rule" | "llm" | "cross" | "human";

export interface CrossVerifyFn {
  (input: {
    result: AgentResult;
    objective: string;
  }): Promise<ReadonlyArray<Verdict>>;
}

export interface RunVerifierCascadeOptions {
  result: AgentResult;
  objective: string;
  rules?: ReadonlyArray<VerifierRule>;
  /** When set, escalate on partial/disputed. */
  llm?: { model: ModelAdapter; systemPrompt?: string };
  /**
   * Parallel / alternate-model verify. Invoked when
   * `criticality === "high"` (and optionally after LLM).
   */
  cross?: CrossVerifyFn;
  /** Task criticality — high triggers cross. */
  criticality?: "low" | "medium" | "high";
  /**
   * Fired when combined is still partial/disputed after
   * available automated sources. Host may notify the owner.
   */
  onEscalate?: (combined: Verdict, verdicts: ReadonlyArray<Verdict>) => void;
}

export interface VerifierCascadeResult {
  verdicts: Verdict[];
  combined: Verdict;
  sourcesUsed: VerifierCascadeSource[];
  escalated: boolean;
}

function needsEscalation(v: Verdict): boolean {
  return v.kind === "partial" || v.kind === "disputed";
}

/**
 * Run the §12.4 cascade. Always starts with rules.
 */
export async function runVerifierCascade(
  opts: RunVerifierCascadeOptions,
): Promise<VerifierCascadeResult> {
  const rules = opts.rules ?? DEFAULT_RULES;
  const sourcesUsed: VerifierCascadeSource[] = ["rule"];
  const verdicts: Verdict[] = [
    ...(await runVerifierRules(opts.result, opts.objective, rules)),
  ];
  let combined = combineVerdicts(verdicts);

  if (combined.kind === "pass" || combined.kind === "fail") {
    return { verdicts, combined, sourcesUsed, escalated: false };
  }

  if (opts.llm !== undefined && needsEscalation(combined)) {
    sourcesUsed.push("llm");
    const llmVerdict = await llmSource({
      result: opts.result,
      objective: opts.objective,
      model: opts.llm.model,
      ...(opts.llm.systemPrompt !== undefined
        ? { systemPrompt: opts.llm.systemPrompt }
        : {}),
    });
    verdicts.push(llmVerdict);
    combined = combineVerdicts(verdicts);
    if (combined.kind === "pass" || combined.kind === "fail") {
      return { verdicts, combined, sourcesUsed, escalated: false };
    }
  }

  if (opts.cross !== undefined && opts.criticality === "high") {
    sourcesUsed.push("cross");
    const crossVerdicts = await opts.cross({
      result: opts.result,
      objective: opts.objective,
    });
    for (const v of crossVerdicts) verdicts.push(v);
    combined = combineVerdicts(verdicts);
    if (combined.kind === "pass" || combined.kind === "fail") {
      return { verdicts, combined, sourcesUsed, escalated: false };
    }
  }

  let escalated = false;
  if (needsEscalation(combined)) {
    escalated = true;
    sourcesUsed.push("human");
    opts.onEscalate?.(combined, verdicts);
  }

  return { verdicts, combined, sourcesUsed, escalated };
}

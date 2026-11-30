/**
 * Post-turn verification helper for Agent.run.
 *
 * Runs the cascade (rules-first; LLM/cross when configured),
 * respects VerifySessionBudget, and emits diagnostics + trace.
 * Never aborts the turn — verdict is a prediction (§1.4).
 */

import type { AgentResult } from "../agent.js";
import type { ModelAdapter } from "../model.js";
import type { Session } from "../session.js";
import type { Tracer } from "../trace/types.js";
import type { Verdict } from "../types.js";
import type { VerifySessionBudget } from "./budget.js";
import {
  runVerifierCascade,
  type CrossVerifyFn,
  type VerifierCascadeResult,
} from "./cascade.js";
import type { VerifyFailureJournal } from "./failure-journal.js";
import type { VerifierRule } from "./types.js";

export interface PostTurnVerifyOptions {
  result: AgentResult;
  objective: string;
  rules?: ReadonlyArray<VerifierRule>;
  llmModel?: ModelAdapter;
  cross?: CrossVerifyFn;
  criticality?: "low" | "medium" | "high";
  budget?: VerifySessionBudget;
  session?: Session;
  tracer?: Tracer;
  onEscalate?: (combined: Verdict) => void;
  /** When set, append fail/partial/disputed turns for self-evolve. */
  failureJournal?: VerifyFailureJournal;
}

export interface PostTurnVerifyOutcome {
  cascade: VerifierCascadeResult | undefined;
  skipped: boolean;
  skipReason?: string;
}

/**
 * Verify after a turn. Mutates `result.verdict` when a
 * cascade runs. Returns skip info when budget refuses.
 */
export async function verifyAfterTurn(
  opts: PostTurnVerifyOptions,
): Promise<PostTurnVerifyOutcome> {
  if (opts.budget !== undefined) {
    const decision = opts.budget.tryReserve();
    if (!decision.allowed) {
      const skipReason = decision.skip.reason;
      opts.session?.recordDiagnostic?.({
        kind: "verifier_fired",
        at: new Date().toISOString(),
        detail: `skipped:${skipReason}`,
      });
      // Do not emit tracer verifier_fired with combinedKind=disputed —
      // budget skip is not a human-escalation outcome.
      return {
        cascade: undefined,
        skipped: true,
        skipReason,
      };
    }
  }

  let reserved = opts.budget !== undefined;
  try {
    const cascade = await runVerifierCascade({
      result: opts.result,
      objective: opts.objective,
      ...(opts.rules !== undefined ? { rules: opts.rules } : {}),
      ...(opts.llmModel !== undefined
        ? { llm: { model: opts.llmModel } }
        : {}),
      ...(opts.cross !== undefined ? { cross: opts.cross } : {}),
      ...(opts.criticality !== undefined
        ? { criticality: opts.criticality }
        : {}),
      ...(opts.onEscalate !== undefined
        ? {
            onEscalate: (combined: Verdict) => {
              opts.onEscalate?.(combined);
            },
          }
        : {}),
    });

    opts.result.verdict = cascade.combined;

    opts.session?.recordDiagnostic?.({
      kind: "verifier_fired",
      at: new Date().toISOString(),
      detail: `${cascade.combined.kind};sources=${cascade.sourcesUsed.join(",")}${cascade.escalated ? ";escalated" : ""}`,
    });

    opts.tracer?.emit({
      kind: "verifier_fired",
      ts: new Date().toISOString(),
      combinedKind: cascade.combined.kind,
      sources: cascade.sourcesUsed,
      escalated: cascade.escalated,
    });

    if (
      opts.failureJournal !== undefined &&
      (cascade.combined.kind === "fail" ||
        cascade.combined.kind === "partial" ||
        cascade.combined.kind === "disputed")
    ) {
      void opts.failureJournal
        .append({
          kind: cascade.combined.kind,
          objective: opts.objective,
          sources: cascade.sourcesUsed,
          detail: `${cascade.combined.kind};escalated=${cascade.escalated}`,
          ...(opts.session?.id !== undefined
            ? { sessionId: opts.session.id }
            : {}),
        })
        .catch(() => {
          // best-effort journal
        });
    }

    return { cascade, skipped: false };
  } finally {
    // Consume after reserve whether cascade succeeded or threw,
    // so failing verifies still count against the session budget.
    if (reserved) opts.budget?.consume();
  }
}

/** Resolve objective text from a run prompt. */
export function objectiveFromPrompt(
  prompt: string | ReadonlyArray<{ type: string; text?: string }>,
): string {
  if (typeof prompt === "string") return prompt;
  return prompt
    .filter((b) => b.type === "text" && typeof b.text === "string")
    .map((b) => b.text!)
    .join("\n");
}

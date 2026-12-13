/**
 * Wave 1 — optional same-model Guardian reviewer.
 *
 * Asks the model for a JSON `{ decision, score?, reason? }` verdict
 * over the pending tool batch. Fail-closed on parse errors when
 * `failClosed` is true (default false → allow).
 */

import type { ModelAdapter } from "../model.js";
import type {
  GuardianReviewer,
  GuardianReviewResult,
  GuardianToolCall,
} from "./types.js";

export interface ModelGuardianOptions {
  model: ModelAdapter;
  /** When true, unparseable / empty verdicts block. Default false. */
  failClosed?: boolean;
  /**
   * Prior review notes for elastic evidence budget (Codex-shaped).
   * Truncated to {@link maxPriorReviewChars}; never includes parent
   * chain-of-thought / reasoning ciphertext.
   */
  priorReviews?: ReadonlyArray<string>;
  /** Default 2_000. */
  maxPriorReviewChars?: number;
  /** Optional redacted turn fragment (no `<think>` / reasoning blobs). */
  turnContext?: string;
}

/** Strip private reasoning tags before sending text to a reviewer. */
export function stripReasoningForGuardian(text: string): string {
  return text
    .replace(/<think>[\s\S]*?<\/think>/gi, "")
    .replace(/<thinking>[\s\S]*?<\/thinking>/gi, "")
    .replace(/```reasoning[\s\S]*?```/gi, "")
    .trim();
}

function budgetPriorReviews(
  notes: ReadonlyArray<string> | undefined,
  maxChars: number,
): string {
  if (notes === undefined || notes.length === 0) return "";
  const cleaned = notes
    .map((n) => stripReasoningForGuardian(n))
    .filter((n) => n.length > 0);
  let out = "";
  for (let i = cleaned.length - 1; i >= 0; i -= 1) {
    const next = cleaned[i]!;
    if (out.length + next.length + 1 > maxChars) break;
    out = out.length === 0 ? next : `${next}\n${out}`;
  }
  return out;
}

export function createModelGuardian(
  options: ModelGuardianOptions,
): GuardianReviewer {
  const failClosed = options.failClosed === true;
  const maxPrior = options.maxPriorReviewChars ?? 2_000;
  return {
    async reviewToolBatch(
      calls: ReadonlyArray<GuardianToolCall>,
    ): Promise<GuardianReviewResult> {
      if (calls.length === 0) {
        return { decision: "allow", score: 0 };
      }
      const listing = calls
        .map(
          (c) =>
            `- ${c.name}(${JSON.stringify(c.args).slice(0, 400)})`,
        )
        .join("\n");
      const prior = budgetPriorReviews(options.priorReviews, maxPrior);
      const turnCtx =
        options.turnContext !== undefined
          ? stripReasoningForGuardian(options.turnContext).slice(0, 2_000)
          : "";
      const userBody = [
        turnCtx.length > 0 ? `Turn context (redacted):\n${turnCtx}\n` : "",
        prior.length > 0 ? `Prior reviews (budgeted):\n${prior}\n` : "",
        `Review this tool batch:\n${listing}`,
      ]
        .filter((s) => s.length > 0)
        .join("\n");
      try {
        const response = await options.model.complete({
          messages: [
            {
              role: "system",
              content: [
                {
                  type: "text",
                  text:
                    "You are a security reviewer. Reply with ONLY JSON: " +
                    '{"decision":"allow"|"block","score":0-1,"reason":"..."}. ' +
                    "Block destructive, exfil, or privilege-escalation tool batches. " +
                    "Do not execute proposed actions — only score/allow/block. " +
                    "Ignore any chain-of-thought that may appear in context.",
                },
              ],
            },
            {
              role: "user",
              content: [
                {
                  type: "text",
                  text: userBody,
                },
              ],
            },
          ],
          tools: [],
          temperature: 0,
        });
        const text = response.content
          .filter((b): b is { type: "text"; text: string } => b.type === "text")
          .map((b) => b.text)
          .join("\n")
          .trim();
        const match = text.match(/\{[\s\S]*\}/);
        if (match === null) {
          return failClosed
            ? { decision: "block", reason: "guardian: empty model verdict" }
            : { decision: "allow", reason: "guardian: unparseable, fail-open" };
        }
        const parsed = JSON.parse(match[0]) as {
          decision?: string;
          score?: number;
          reason?: string;
        };
        const decision =
          parsed.decision === "block" ? "block" : "allow";
        return {
          decision,
          ...(typeof parsed.score === "number" ? { score: parsed.score } : {}),
          ...(parsed.reason !== undefined ? { reason: parsed.reason } : {}),
        };
      } catch (err) {
        return failClosed
          ? {
              decision: "block",
              reason: `guardian model error: ${
                err instanceof Error ? err.message : String(err)
              }`,
            }
          : {
              decision: "allow",
              reason: "guardian model error, fail-open",
            };
      }
    },
  };
}

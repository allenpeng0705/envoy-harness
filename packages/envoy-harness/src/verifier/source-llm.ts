/**
 * LLM verifier source (§12.3).
 *
 * Escalation path after rule disagreement: a cheaper model
 * judges whether the worker output addresses the objective.
 * Fail-open: parse/model errors become `disputed` so the
 * cascade can escalate to human rather than inventing a pass.
 */

import type { AgentResult } from "../agent.js";
import type { ModelAdapter, ModelResponse } from "../model.js";
import type { Verdict } from "../types.js";
import { concatText } from "./types.js";

export const DEFAULT_LLM_VERIFIER_SYSTEM =
  "You are a strict verifier. Judge only whether the worker output addresses the objective. Respond with JSON only.";

export interface LlmSourceInput {
  result: AgentResult;
  objective: string;
  model: ModelAdapter;
  /** Optional system prompt override. */
  systemPrompt?: string;
}

/**
 * Serialize a worker result for the LLM judge. Caps size so
 * a huge transcript cannot blow the verifier budget.
 */
export function serializeAgentResult(
  result: AgentResult,
  maxChars = 8_000,
): string {
  const text = concatText(result.content);
  const trimmed =
    text.length > maxChars ? `${text.slice(0, maxChars)}\n…[truncated]` : text;
  const tools = result.toolCalls;
  const cost = result.metrics.costUsd;
  return [
    `stopReason=${result.stopReason}`,
    `iterations=${result.iterations}`,
    `toolCalls=${tools}`,
    `costUsd=${cost}`,
    `sandbox=${result.sandboxPolicy.mode}`,
    "",
    "CONTENT:",
    trimmed.length > 0 ? trimmed : "(empty)",
  ].join("\n");
}

/** Parse `{ kind, score?, reason? }` from model text. */
export function parseVerdictFromLlm(response: ModelResponse): Verdict {
  const text = response.content
    .filter((b): b is Extract<typeof b, { type: "text" }> => b.type === "text")
    .map((b) => b.text)
    .join("");
  const start = text.indexOf("{");
  const end = text.lastIndexOf("}");
  if (start === -1 || end === -1 || end <= start) {
    return {
      kind: "disputed",
      needsHuman: true,
      signals: ["llm verifier: no JSON object in response"],
    };
  }
  try {
    const parsed = JSON.parse(text.slice(start, end + 1)) as {
      kind?: unknown;
      score?: unknown;
      reason?: unknown;
    };
    const kind = parsed.kind;
    if (kind === "pass") {
      const score =
        typeof parsed.score === "number" && Number.isFinite(parsed.score)
          ? Math.min(1, Math.max(0, parsed.score))
          : 0.7;
      return { kind: "pass", score, confidence: "medium" };
    }
    if (kind === "fail") {
      return {
        kind: "fail",
        reason:
          typeof parsed.reason === "string" && parsed.reason.length > 0
            ? parsed.reason
            : "llm verifier: fail",
        rollback: false,
      };
    }
    if (kind === "partial") {
      return {
        kind: "partial",
        score:
          typeof parsed.score === "number" && Number.isFinite(parsed.score)
            ? Math.min(1, Math.max(0, parsed.score))
            : 0.5,
        reason:
          typeof parsed.reason === "string" && parsed.reason.length > 0
            ? parsed.reason
            : "llm verifier: partial",
      };
    }
    if (kind === "disputed") {
      return {
        kind: "disputed",
        needsHuman: true,
        signals: [
          typeof parsed.reason === "string" && parsed.reason.length > 0
            ? parsed.reason
            : "llm verifier: disputed",
        ],
      };
    }
    return {
      kind: "disputed",
      needsHuman: true,
      signals: [`llm verifier: unknown kind ${String(kind)}`],
    };
  } catch {
    return {
      kind: "disputed",
      needsHuman: true,
      signals: ["llm verifier: failed to parse JSON"],
    };
  }
}

/** Run the LLM verifier source (§12.3). */
export async function llmSource(input: LlmSourceInput): Promise<Verdict> {
  const system = input.systemPrompt ?? DEFAULT_LLM_VERIFIER_SYSTEM;
  const userPrompt = `You are verifying a worker agent's output.

OBJECTIVE (what the user asked for):
${input.objective}

WORKER OUTPUT:
${serializeAgentResult(input.result)}

Decide:
- pass: the output addresses the objective
- partial: the output partially addresses the objective
- fail: the output does not address the objective
- disputed: you cannot decide and a human should review

Respond with a JSON object: { "kind": "pass"|"partial"|"fail"|"disputed", "score": 0..1, "reason": "..." }.
`;
  try {
    const response = await input.model.complete({
      messages: [
        { role: "system", content: [{ type: "text", text: system }] },
        { role: "user", content: [{ type: "text", text: userPrompt }] },
      ],
      tools: [],
    });
    return parseVerdictFromLlm(response);
  } catch (err) {
    return {
      kind: "disputed",
      needsHuman: true,
      signals: [
        `llm verifier error: ${err instanceof Error ? err.message : String(err)}`,
      ],
    };
  }
}

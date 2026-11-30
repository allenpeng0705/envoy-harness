/**
 * F8.6+ — wire the local verifier rules to the adapter.
 *
 * The adapter's `verify()` was a first-cut deterministic
 * placeholder (non-empty + non-echo). This module wires
 * the real local verifier rules (F1.4d's
 * `runVerifierRules`) so the orchestrator gets the
 * full 6-rule verdict set on every result.
 *
 * **Wire ↔ local round-trip:**
 * - Wire `SignedAgentResult` → local `AgentResult`:
 *   decode content blocks (text + structured tool_call/
 *   result) into the local shape; synthesize a message
 *   list from the content; default the sandbox policy
 *   to a safe `read-only` policy (the wire doesn't carry
 *   it — it's internal audit only).
 * - Local `Verdict[]` → wire `Verdict[]`: a structural
 *   no-op (the two schemas are intentionally aligned).
 *
 * **Why a separate module, not in adapter.ts:** the
 * adapter stays focused on the MAP contract; the
 * verify logic is self-contained and easy to test
 * in isolation. Future chunks can extend the
 * default rule set or add cross-agent verification
 * without touching the adapter.
 *
 * **Why a default `read-only` sandbox policy:** the
 * wire format doesn't carry the worker's effective
 * sandbox (it's internal audit). The verifier's
 * `sandboxRespectedRule` is a no-op when the policy
 * is `read-only` (no paths to check); the rest of the
 * rules run normally. If the orchestrator needs the
 * full audit, the `raw` field on the wire result
 * carries the lossless local result.
 *
 * **Stability:** the public surface is `runLocalVerifier`
 * + the type re-exports. Additive.
 */

import {
  DEFAULT_RULES,
  runVerifierCascade,
  runVerifierRules,
  type AgentResult as LocalAgentResult,
  type ContentBlock as LocalContentBlock,
  type CrossVerifyFn as HarnessCrossVerifyFn,
  type Message as LocalMessage,
  type ModelAdapter,
  type VerifierRule,
  type Verdict as LocalVerdict,
} from "@envoymesh/envoy-harness";
import type {
  Verdict as WireVerdict,
  AgentResult as WireAgentResult,
  ContentBlock as WireContentBlock,
  SignedAgentResult,
} from "@envoymesh/protocol";
import type { VerifyInput } from "@envoymesh/agent-adapter";

import {
  TOOL_CALL_SCHEMA_REF,
  TOOL_RESULT_SCHEMA_REF,
  type ToolCallData,
  type ToolResultData,
} from "./translation.js";

// ---------------------------------------------------------------------------
// wire → local (AgentResult shape for the verifier)
// ---------------------------------------------------------------------------

/**
 * Decode a wire `ContentBlock` back to a local
 * `ContentBlock`. The reverse of `localToWireBlock` —
 * tool calls and tool results are decoded from the
 * stable `schemaRef` to the local shape.
 *
 * Returns `undefined` for unrecognized wire shapes
 * (e.g. file, image, structured with a different
 * schemaRef). The caller drops undefineds.
 */
function wireToLocalBlock(block: WireContentBlock): LocalContentBlock | undefined {
  if (block.kind === "text") {
    return { type: "text", text: block.text };
  }
  if (block.kind === "structured") {
    if (block.schemaRef === TOOL_CALL_SCHEMA_REF) {
      const data = block.data as ToolCallData;
      return {
        type: "tool_call",
        id: data.id,
        name: data.name,
        args: data.args,
      };
    }
    if (block.schemaRef === TOOL_RESULT_SCHEMA_REF) {
      const data = block.data as ToolResultData;
      return {
        type: "tool_result",
        toolCallId: data.toolCallId,
        content: data.content,
        isError: data.isError,
      };
    }
  }
  // file, image, structured-with-other-schemaRef: not
  // representable in the local shape. Drop.
  return undefined;
}

/**
 * Map a wire `AgentResult` to a local `AgentResult`
 * shape, suitable for the local verifier. The wire
 * is the *public contract*; the local shape is
 * *runtime-internal*. The verifier expects the local
 * shape; the orchestrator hands the adapter the
 * wire shape; this function bridges.
 *
 * **What the wire doesn't carry (synthesized here):**
 * - `messages`: synthesized from the content (a
 *   single assistant message with all the content
 *   blocks). The full transcript lives in `raw`.
 * - `sandboxPolicy`: default to `read-only` (safe;
 *   the verifier's sandbox rule is a no-op).
 * - `iterations`, `toolCalls`: 0 (unknown to the wire).
 * - `stopReason`: `"end_turn"` (the wire has no
 *   equivalent — the verifier doesn't care).
 */
function wireToLocalAgentResult(wire: WireAgentResult): LocalAgentResult {
  const content: LocalContentBlock[] = [];
  for (const b of wire.content) {
    const local = wireToLocalBlock(b);
    if (local) content.push(local);
  }
  const messages: LocalMessage[] = [
    { role: "assistant", content },
  ];
  return {
    content,
    messages,
    sandboxPolicy: {
      mode: "read-only",
      approval: "on-request",
      backend: "linux-landlock",
      writableRoots: [],
      networkAccess: false,
      slashTmpWritable: true,
    },
    metrics: {
      inputTokens: wire.metrics.promptTokens ?? 0,
      outputTokens: wire.metrics.completionTokens ?? 0,
      costUsd: wire.metrics.costUsd,
    },
    iterations: 0,
    toolCalls: 0,
    stopReason: "end_turn",
  };
}

// ---------------------------------------------------------------------------
// local → wire (Verdict) — structural no-op but typed
// ---------------------------------------------------------------------------

/**
 * The local and wire `Verdict` schemas are intentionally
 * aligned (per the design §4.3 — Verdict is part of the
 * cross-mesh contract). This function is a typed no-op
 * for forward-compat: if a future chunk adds wire-only
 * verdict variants, the translation lives here.
 */
function localVerdictToWire(v: LocalVerdict): WireVerdict {
  return v as WireVerdict;
}

// ---------------------------------------------------------------------------
// runLocalVerifier
// ---------------------------------------------------------------------------

/**
 * Run the local verifier rules against a wire
 * `SignedAgentResult`. Returns the wire-format verdicts.
 *
 * **Default rules:** `DEFAULT_RULES` (the 6 rules from
 * F1.4d: non-empty-content, output-matches-objective,
 * mesh-task-shape, sandbox-respected, approval-respected,
 * cost-reasonable-for-work). Pass a custom list via
 * the `rules` option.
 *
 * **The objective** comes from `VerifyInput.objective`
 * (the orchestrator's mandate).
 */
/**
 * Prefer the lossless local `raw` AgentResult when present
 * (adapter.execute stores it). Falls back to a wire→local
 * synthesis that defaults sandbox to read-only. Partial raw
 * merges sandboxPolicy + messages + content when present so
 * `sandbox-respected` sees tool transcripts and worker policy.
 */
function resolveLocalAgentResult(
  signed: SignedAgentResult,
): LocalAgentResult {
  const raw = (signed as { raw?: unknown }).raw;
  if (raw !== null && typeof raw === "object") {
    const candidate = raw as Partial<LocalAgentResult>;
    const policy = candidate.sandboxPolicy as
      | { mode?: unknown }
      | undefined;
    const metricsObj =
      candidate.metrics !== undefined && typeof candidate.metrics === "object"
        ? (candidate.metrics as {
            inputTokens?: unknown;
            outputTokens?: unknown;
            costUsd?: unknown;
          })
        : undefined;
    const fullShape =
      Array.isArray(candidate.content) &&
      Array.isArray(candidate.messages) &&
      policy !== undefined &&
      typeof policy === "object" &&
      typeof policy.mode === "string" &&
      typeof candidate.stopReason === "string" &&
      metricsObj !== undefined;
    if (fullShape) {
      const costUsd =
        typeof metricsObj.costUsd === "number" && Number.isFinite(metricsObj.costUsd)
          ? metricsObj.costUsd
          : 0;
      const inputTokens =
        typeof metricsObj.inputTokens === "number" ? metricsObj.inputTokens : 0;
      const outputTokens =
        typeof metricsObj.outputTokens === "number" ? metricsObj.outputTokens : 0;
      return {
        ...(candidate as LocalAgentResult),
        metrics: { inputTokens, outputTokens, costUsd },
      };
    }
    // Partial raw: merge only when sandbox or messages are present
    // (content-alone is forgeable and must not override wire).
    const hasPolicy =
      policy !== undefined &&
      typeof policy === "object" &&
      typeof policy.mode === "string";
    const hasMessages = Array.isArray(candidate.messages);
    const hasContent = Array.isArray(candidate.content);
    if (hasPolicy || hasMessages) {
      const base = wireToLocalAgentResult(signed);
      return {
        ...base,
        ...(hasContent
          ? { content: candidate.content as LocalAgentResult["content"] }
          : {}),
        ...(hasMessages
          ? { messages: candidate.messages as LocalAgentResult["messages"] }
          : {}),
        ...(hasPolicy
          ? {
              sandboxPolicy:
                candidate.sandboxPolicy as LocalAgentResult["sandboxPolicy"],
            }
          : {}),
        ...(typeof candidate.stopReason === "string"
          ? {
              stopReason:
                candidate.stopReason as LocalAgentResult["stopReason"],
            }
          : {}),
      };
    }
  }
  return wireToLocalAgentResult(signed);
}

/** Options for §12.3–12.4 cascade on the mesh verify path. */
export interface RunLocalVerifierCascadeOptions {
  rules?: ReadonlyArray<VerifierRule>;
  /** Cheaper verifier model for LLM escalation. */
  llmModel?: ModelAdapter;
  /** Cross-verify when criticality is high. */
  cross?: HarnessCrossVerifyFn;
  criticality?: "low" | "medium" | "high";
  onEscalate?: (combined: LocalVerdict) => void;
}

/**
 * Run the full §12.4 cascade against a wire result and
 * return wire verdicts (all sources used).
 */
export async function runLocalVerifierCascade(
  input: VerifyInput,
  options: RunLocalVerifierCascadeOptions = {},
): Promise<WireVerdict[]> {
  const local = resolveLocalAgentResult(input.result as SignedAgentResult);
  const cascade = await runVerifierCascade({
    result: local,
    objective: input.objective,
    ...(options.rules !== undefined ? { rules: options.rules } : {}),
    ...(options.llmModel !== undefined
      ? { llm: { model: options.llmModel } }
      : {}),
    ...(options.cross !== undefined ? { cross: options.cross } : {}),
    ...(options.criticality !== undefined
      ? { criticality: options.criticality }
      : {}),
    ...(options.onEscalate !== undefined
      ? { onEscalate: options.onEscalate }
      : {}),
  });
  return cascade.verdicts.map(localVerdictToWire);
}

export async function runLocalVerifier(
  input: VerifyInput,
  options: {
    rules?: ReadonlyArray<VerifierRule>;
  } = {},
): Promise<WireVerdict[]> {
  const local = resolveLocalAgentResult(input.result as SignedAgentResult);
  const localVerdicts = await runVerifierRules(
    local,
    input.objective,
    options.rules ?? DEFAULT_RULES,
  );
  return localVerdicts.map(localVerdictToWire);
}

/**
 * The reverse direction: take a local `AgentResult` and
 * run the local verifier directly. Useful for the
 * adapter's own self-tests and for callers that have
 * a local result (e.g. the adapter's own `execute()`)
 * and want a verdict before signing.
 *
 * (Currently exported for tests; future chunk may
 * surface this in the public API.)
 */
export async function runLocalVerifierOnLocal(
  result: LocalAgentResult,
  objective: string,
  options: {
    rules?: ReadonlyArray<VerifierRule>;
  } = {},
): Promise<LocalVerdict[]> {
  return runVerifierRules(result, objective, options.rules ?? DEFAULT_RULES);
}

// ---------------------------------------------------------------------------
// F9.5: cross-agent verification
// ---------------------------------------------------------------------------

import type { AgentAdapter, ExecuteInput } from "@envoymesh/agent-adapter";

/**
 * F9.5 — a function that produces additional verdicts
 * for a given verify input. The adapter's `verify()`
 * method calls it AFTER the local verifier and
 * concatenates the cross verdicts with the local ones.
 *
 * **Use case:** the orchestrator can compose
 * `crossVerifyWith = defaultCrossVerify(otherAdapter)`
 * to re-run the same skill on a different model
 * (e.g. a cheap local model for cross-checking an
 * expensive GPT-4 result). The cross verifier's
 * verdicts carry the per-source visibility; the
 * orchestrator can collapse them with
 * `combineVerdicts(verdicts)`.
 *
 * **Stability:** additive. New fields on the
 * closure (e.g. a config for the deadline) are
 * additive; the v0 contract is the simple
 * `(input) => Promise<Verdict[]>` shape.
 */
export type CrossVerifyFn = (input: VerifyInput) => Promise<WireVerdict[]>;

/**
 * F9.5 — a default cross-verify closure that re-runs
 * the same skill on a different `AgentAdapter` and
 * returns the local verifier's verdicts for the new
 * result.
 *
 * **Why "re-run on a different model":** the cheapest
 * way to get a second opinion on a worker's output
 * is to ask a different model to do the same work.
 * If both verdicts agree, the result is high-confidence.
 * If they disagree, the orchestrator can flag it as
 * `disputed` and surface to a human (per design §6.2).
 *
 * **v0 limits:**
 * - `inputArtifacts` is NOT re-passed (the cross
 *   adapter may not have access to the same files;
 *   v0 trusts the worker to include any needed
 *   context in the result content).
 * - `costCeilingUsd: 0` (the orchestrator is the
 *   authoritative budget gate; v0 cross-verify runs
 *   for free to keep the cost predictable).
 * - `deadlineMs: 30_000` (tight; cross-verify should
 *   be fast or the orchestrator escalates).
 * - The signal is a fresh `AbortController.signal`
 *   (the orchestrator can wrap it if it needs
 *   shared cancellation).
 *
 * **The cross adapter's error:** if the other adapter
 * throws (model down, etc.), the cross-verify returns
 * a single `disputed` verdict with the error message
 * in the `signals`. The local verdicts are still
 * valid; the cross failure is recorded.
 *
 * **Stability:** additive. v0's contract is a single
 * argument; future chunks may add options (custom
 * deadline, custom rules, etc.).
 */
export function defaultCrossVerify(
  otherAdapter: AgentAdapter,
  opts?: {
    /**
     * v1.16 — per-call model override hint for the cross adapter.
     * Forwarded as `ExecuteInput.verifierModel` so a same-runtime
     * cross-verify (worker on envoy-harness + model X → verifier on
     * envoy-harness + model Y) can honor it.
     */
    providerHint?: string;
  },
): CrossVerifyFn {
  return async (input) => {
    try {
      const newResult = await otherAdapter.execute({
        skillId: input.result.skillId,
        objective: input.objective,
        inputArtifacts: [],
        costCeilingUsd: 0,
        deadlineMs: 30_000,
        correlationId: input.result.correlationId,
        signal: new AbortController().signal,
        ...(opts?.providerHint !== undefined
          ? { verifierModel: opts.providerHint }
          : {}),
      } satisfies ExecuteInput);
      // Run the local verifier on the new result.
      return await runLocalVerifier({
        result: newResult,
        objective: input.objective,
      });
    } catch (err) {
      // The cross adapter failed. Surface as a
      // single `disputed` verdict; the local
      // verdicts are still useful on their own.
      return [
        {
          kind: "disputed",
          needsHuman: true,
          signals: [`cross-verify failed: ${(err as Error).message}`],
        },
      ];
    }
  };
}

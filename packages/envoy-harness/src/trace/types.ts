/**
 * Trace types (§19 of the design — F9.4 Phase 4 feature).
 *
 * **What is this module?** the public type surface for the
 * trace observability layer. The agent emits a stream of
 * `TraceEvent`s at key points; a `Tracer` implementation
 * decides what to do with them (the CLI's `--json` flag
 * wires a `JsonLinesTracer` to stdout).
 *
 * **Why a discriminated union:** each event kind has a
 * different shape (agent_start has sessionId + tools;
 * tool_result has durationMs + result). A union forces
 * the consumer to handle each kind explicitly; the
 * `kind` field is the discriminator.
 *
 * **`ts` field:** every event carries an ISO 8601
 * timestamp. We use `new Date().toISOString()` rather
 * than `process.hrtime` so the trace is human-readable.
 * Sub-millisecond ordering is not part of the contract.
 *
 * **What this is NOT:**
 * - Not a logging system. The `Logger` field on
 *   `StdioLspClient` is for internal diagnostics; the
 *   trace is for user-observable events.
 * - Not a metrics system. Token counts and cost are
 *   included in `agent_end` but not every event.
 *   v0 doesn't ship histograms; that's downstream.
 *
 * **Stability:** additive. New event kinds are added
 * over time. Consumers should switch on `kind` and
 * have a default branch (forward-compat).
 */

import type { ModelResponse } from "../model.js";
import type { Usage } from "../cost.js";
import type { AgentResult } from "../agent.js";
import type { ToolCall, ToolResult } from "../tools/index.js";

/** Common fields on every event. */
interface TraceBase {
  /** ISO 8601 timestamp. */
  ts: string;
  /**
   * F10.6: the parent session id, when this event
   * was emitted by a SUB-agent. The PARENT's own
   * events have no `subagentOf` (the parent is the
   * root; its `sessionId` IS the root).
   *
   * **Why a field, not consumer-side inference:**
   * when multiple sub-agents run in parallel
   * (F10.2 fan-out), their events interleave with
   * the parent's events. A consumer that wants to
   * group events by session has to infer the
   * attribution from event ordering — fragile,
   * breaks when the parent has multiple "bursts"
   * of sub-agent activity. With `subagentOf`, the
   * attribution is in the data: a consumer filters
   * or groups by `subagentOf` without inferring.
   *
   * **What it points to:** the parent's `sessionId`
   * (the `AgentStartEvent.sessionId` of the parent's
   * `agent_start` event). The sub-agent's own
   * `sessionId` is the CHILD's id (the value at
   * `AgentStartEvent.sessionId` when the sub-agent
   * starts); `subagentOf` points UP to the parent.
   *
   * **Self-describing events:** with `subagentOf`,
   * every event carries its full provenance. A
   * Tauri UI showing a session tree, a log analyzer
   * filtering by session, or a replay tool
   * attributing events — all work without consumer-
   * side inference.
   *
   * **Optional:** the parent's own events omit
   * `subagentOf`. Consumers should treat missing as
   * "this is a root event (parent)" and present as
   * such. Existing consumers (F9.4 `JsonLinesTracer`,
   * the CLI's `--json` flag) ignore the field.
   */
  subagentOf?: string;
}

/** Emitted once at the start of `Agent.run()`. */
export interface AgentStartEvent extends TraceBase {
  kind: "agent_start";
  sessionId: string;
  /** The model name (e.g. "gpt-4", "claude-3-5-sonnet"). */
  model: string;
  /** The agent's working directory. */
  cwd: string;
  /** Names of the tools the model can call. */
  tools: ReadonlyArray<string>;
}

/** Emitted after every model response (before tool execution). */
export interface ModelResponseEvent extends TraceBase {
  kind: "model_response";
  /** 1-indexed iteration number. */
  iteration: number;
  stopReason: ModelResponse["stopReason"];
  content: ModelResponse["content"];
  /** Optional usage (when the adapter reports it). */
  usage?: Usage;
}

/** Emitted after a tool call passes the PreToolUse hook
 *  (i.e. right before the tool's `execute` runs). */
export interface ToolCallEvent extends TraceBase {
  kind: "tool_call";
  iteration: number;
  call: ToolCall;
}

/** Emitted after a tool's `execute` returns. */
export interface ToolResultEvent extends TraceBase {
  kind: "tool_result";
  iteration: number;
  /** The tool call id this is a result for. */
  callId: string;
  /** Tool name (mirrors the originating `tool_call`). */
  toolName: string;
  result: ToolResult;
  durationMs: number;
}

/** Emitted once at the end of `Agent.run()` (any reason). */
export interface AgentEndEvent extends TraceBase {
  kind: "agent_end";
  stopReason: AgentResult["stopReason"];
  iterations: number;
  toolCalls: number;
  metrics: AgentResult["metrics"];
  turnHints?: import("../interaction/turn-hints.js").TurnHints;
  /** Hard-brake kind when stopReason is aborted. */
  brakeKind?: import("../agent/brake.js").BrakeKind;
  brakeDetail?: string;
}

/** Emitted when the agent loop catches an error. */
export interface ErrorEvent extends TraceBase {
  kind: "error";
  /** The iteration that errored (or -1 for errors before the loop). */
  iteration: number;
  message: string;
  /**
   * `"hint"` = recoverable loop guidance (empty reply retry, near-budget).
   * `"failure"` = real failure. Omitted → treat as `"failure"` (old emitters).
   */
  severity?: "hint" | "failure";
}

/** Emitted after each CostTracker.addUsage (and on hard exceed). */
export interface CostSnapshotEvent extends TraceBase {
  kind: "cost_snapshot";
  /**
   * Actual tracked spend (`CostTracker.total().costUsd`).
   * Never a projected/hypothetical total.
   */
  spentUsd: number;
  /**
   * When set, a refused add (e.g. compact summarize) would have reached
   * this USD; `spentUsd` remains the pre-bill tracker total.
   */
  projectedUsd?: number;
  ceilingUsd?: number;
  warnAtUsd?: number;
  level: "info" | "warn" | "exceeded";
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens?: number;
}

/** Emitted after budget or summary compaction. */
export interface ContextCompactEvent extends TraceBase {
  kind: "context_compact";
  strategy: "budget" | "summary";
  beforeTokens: number;
  afterTokens: number;
  droppedCount: number;
}

/** Emitted after post-turn verifier cascade (§12.4). */
export interface VerifierFiredEvent extends TraceBase {
  kind: "verifier_fired";
  combinedKind: "pass" | "partial" | "fail" | "disputed";
  sources: ReadonlyArray<"rule" | "llm" | "cross" | "human">;
  escalated: boolean;
}

/** Emitted at orchestration boundaries (sub-agent / team stages). */
export interface OrchestrationEvent extends TraceBase {
  kind: "orchestration";
  phase:
    | "subagent_spawn"
    | "subagent_settle"
    | "team_start"
    | "team_agent_start"
    | "team_agent_finish"
    | "team_finish";
  detail?: string;
  jobId?: string;
  agentId?: string;
  teamName?: string;
  status?: string;
}

/** Wave 11.1 — Objective Energy / quiescence physiology. */
export interface GoalPhysiologyEvent extends TraceBase {
  kind: "goal_physiology";
  phase: "create" | "debit" | "recharge" | "quiesce" | "sponsor";
  goalId: string;
  energy: number;
  detail?: string;
  relevance?: string;
  quiescence?: string;
  quiescenceKind?: string;
  cost?: number;
}

/** The full event union. */
export type TraceEvent =
  | AgentStartEvent
  | ModelResponseEvent
  | ToolCallEvent
  | ToolResultEvent
  | AgentEndEvent
  | ErrorEvent
  | CostSnapshotEvent
  | ContextCompactEvent
  | VerifierFiredEvent
  | OrchestrationEvent
  | GoalPhysiologyEvent;

/**
 * A consumer of trace events. The agent calls
 * `emit(event)` at 5 points; the implementation
 * decides what to do (no-op, write to stdout, ship
 * to a logging service, etc.).
 *
 * **Synchronous contract:** `emit` is sync. The agent
 * does not await. Implementations that need to do
 * async I/O must buffer (or fire-and-forget).
 */
export interface Tracer {
  emit(event: TraceEvent): void;
}

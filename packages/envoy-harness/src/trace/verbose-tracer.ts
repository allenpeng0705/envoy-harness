/**
 * VerboseTracer — human-readable tool-call logging for `--verbose`.
 *
 * The `--verbose` CLI flag prints what the agent is doing as it
 * happens (tool calls + results + model responses) to stderr, so
 * the user can watch a run without parsing JSON Lines. The
 * `JsonLinesTracer` remains the machine-readable path (`--json`).
 */

import type { TraceEvent, Tracer } from "./types.js";

/** The minimum stream surface the tracer needs. */
export interface VerboseStream {
  write(chunk: string): boolean | void;
}

/**
 * A `Tracer` that prints human-readable lines per event.
 */
export class VerboseTracer implements Tracer {
  private readonly stream: VerboseStream;

  constructor(stream: VerboseStream) {
    this.stream = stream;
  }

  emit(event: TraceEvent): void {
    try {
      this.stream.write(formatVerbose(event));
    } catch {
      // Never let logging break the run.
    }
  }
}

/** Format one event as a short human-readable line. */
export function formatVerbose(event: TraceEvent): string {
  switch (event.kind) {
    case "agent_start":
      return `[verbose] session ${event.sessionId} started (model: ${event.model}, tools: ${event.tools.join(", ")})`;
    case "model_response":
      return `[verbose] model response (${event.stopReason})`;
    case "tool_call":
      return `[verbose] tool_call ${event.call.name}(${JSON.stringify(event.call.args)})`;
    case "tool_result":
      return `[verbose] tool_result ${event.callId}${event.result.isError ? " [error]" : ""}`;
    case "agent_end":
      return `[verbose] run ended (${event.stopReason}, ${event.iterations} iterations, ${event.toolCalls} tool calls, $${event.metrics.costUsd.toFixed(4)})`;
    case "error":
      return `[verbose] error: ${event.message}`;
    case "cost_snapshot":
      return `[verbose] cost_snapshot $${event.spentUsd.toFixed(4)} (${event.level})`;
    case "context_compact":
      return `[verbose] context_compact ${event.strategy} dropped=${event.droppedCount} tokens ${event.beforeTokens}→${event.afterTokens}`;
    case "verifier_fired":
      return `[verbose] verifier_fired ${event.combinedKind} [${event.sources.join(",")}]${event.escalated ? " escalated" : ""}`;
    case "orchestration": {
      const bits: string[] = [event.phase];
      if (event.teamName !== undefined) bits.push(event.teamName);
      if (event.agentId !== undefined) bits.push(event.agentId);
      if (event.status !== undefined) bits.push(event.status);
      if (event.detail !== undefined) bits.push(event.detail);
      return `[verbose] orchestration ${bits.join(" ")}`;
    }
    case "goal_physiology": {
      const bits: string[] = [
        event.phase,
        event.goalId,
        `E=${event.energy}`,
      ];
      if (event.cost !== undefined) bits.push(`cost=${event.cost}`);
      if (event.relevance !== undefined) bits.push(event.relevance);
      if (event.quiescence !== undefined) bits.push(event.quiescence);
      if (event.detail !== undefined) bits.push(event.detail);
      return `[verbose] goal_physiology ${bits.join(" ")}`;
    }
  }
}

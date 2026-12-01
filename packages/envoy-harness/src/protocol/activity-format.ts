/**
 * Map agent trace events to protocol activity records for TUI / hosts.
 *
 * Keep summaries short: hosts show these inline during a turn, so dumping
 * tool stdout or model thinking here is pure noise.
 */

import type { ToolCall } from "../tools/index.js";
import type { TraceEvent } from "../trace/types.js";
import type { ProtocolActivityEvent } from "./session-backend.js";
import { stripThinking } from "../util/strip-thinking.js";
import { truncateChars } from "../util/retention.js";
import {
  multimodalToolContentToText,
  normalizeToolResultContent,
} from "../tools/multimodal.js";

function truncate(s: string, max: number): string {
  // Char-based cap for display strings; never splits a surrogate pair.
  return truncateChars(s, max);
}

function summarizeToolCall(call: ToolCall): string {
  const args = call.args as Record<string, unknown>;
  if (call.name === "task") {
    const objective =
      typeof args.objective === "string" ? args.objective : "";
    const runtime =
      typeof args.preferred_runtime === "string"
        ? args.preferred_runtime
        : typeof args.preferredRuntime === "string"
          ? args.preferredRuntime
          : "envoy-harness";
    const peerId =
      typeof args.preferred_peer_id === "string"
        ? args.preferred_peer_id
        : typeof args.preferredPeerId === "string"
          ? args.preferredPeerId
          : undefined;
    const peer = peerId !== undefined ? ` → peer ${peerId}` : "";
    const tag =
      typeof args.capability_tag === "string" && args.capability_tag.length > 0
        ? ` [${args.capability_tag}]`
        : "";
    return `spawn sub-agent (${runtime}${peer}${tag}) — ${truncate(objective, 72)}`;
  }
  if (call.name === "write" || call.name === "edit") {
    const path = typeof args.path === "string" ? args.path : "?";
    return `${call.name} ${path}`;
  }
  if (call.name === "bash") {
    const cmd = typeof args.command === "string" ? args.command : "";
    return `bash — ${truncate(cmd.replace(/\s+/g, " ").trim(), 64)}`;
  }
  if (call.name === "read_file" || call.name === "read") {
    const path = typeof args.path === "string" ? args.path : "?";
    return `read ${path}`;
  }
  try {
    return `${call.name}(${truncate(JSON.stringify(call.args), 56)})`;
  } catch {
    return call.name;
  }
}

/**
 * Prefer status over content dumps. Directory listings and file bodies
 * used to be pasted into the timeline and drowned out the real answer.
 */
function summarizeToolResult(
  toolName: string | undefined,
  content: string,
  isError: boolean,
): string {
  const trimmed = content.trim();
  if (trimmed.length === 0) return isError ? "(error, empty)" : "(ok)";
  if (isError) {
    return `error — ${truncate(trimmed.replace(/\s+/g, " "), 80)}`;
  }

  const lines = trimmed.split(/\r?\n/).filter((line) => line.length > 0);
  const name = toolName ?? "";

  if (name === "write" || name === "edit") return "updated";
  if (name === "read_file" || name === "read") {
    return lines.length <= 1 ? "read" : `read ${lines.length} lines`;
  }
  if (name === "bash" || name === "shell") {
    // Typical `ls` / `find` dumps: many short lines → don't paste them.
    if (
      lines.length >= 6 &&
      lines.every((line) => line.length < 100) &&
      !trimmed.includes("\n\n")
    ) {
      return `listed ${lines.length} entries`;
    }
    if (lines.length === 1 && lines[0]!.length < 80) return lines[0]!;
    return lines.length > 1 ? `ok (${lines.length} lines)` : "ok";
  }
  if (
    lines.length >= 8 &&
    lines.every((line) => line.length < 100) &&
    !trimmed.includes("\n\n")
  ) {
    return `listed ${lines.length} entries`;
  }
  return truncate(trimmed.replace(/\s+/g, " "), 72);
}

/** Convert one trace event to a wire-safe activity record. */
export function traceEventToActivity(event: TraceEvent): ProtocolActivityEvent {
  const base = {
    ts: event.ts,
    ...(event.subagentOf !== undefined ? { subagentOf: event.subagentOf } : {}),
  };
  switch (event.kind) {
    case "agent_start":
      return {
        ...base,
        kind: "agent_start",
        summary: event.subagentOf
          ? `sub-agent started (tools: ${event.tools.slice(0, 6).join(", ")}${event.tools.length > 6 ? "…" : ""})`
          : `agent started (${event.model})`,
        tools: [...event.tools],
      };
    case "model_response": {
      const textBlocks = event.content
        .filter((b) => b.type === "text")
        .map((b) => (b as { text: string }).text)
        .join("");
      const visible = stripThinking(textBlocks).replace(/\s+/g, " ").trim();
      const hasTools = event.content.some((b) => b.type === "tool_call");
      // Never paste thinking into the timeline — hosts already stream the
      // real answer separately when there is one.
      const summary =
        visible.length > 0
          ? `${truncate(visible, 72)} (${event.stopReason})`
          : hasTools
            ? `model responded (tool_use)`
            : `model responded (${event.stopReason})`;
      return {
        ...base,
        kind: "model_response",
        summary,
        stopReason: event.stopReason,
      };
    }
    case "tool_call":
      return {
        ...base,
        kind: "tool_call",
        toolName: event.call.name,
        toolArgs: event.call.args,
        summary: summarizeToolCall(event.call),
      };
    case "tool_result": {
      const isError = event.result.isError === true;
      const normalized = normalizeToolResultContent(event.result.content);
      const text = multimodalToolContentToText(normalized);
      return {
        ...base,
        kind: "tool_result",
        toolName: event.toolName,
        toolCallId: event.callId,
        isError,
        durationMs: event.durationMs,
        // Keep preview short on the wire — hosts that want full output
        // should read the session transcript, not the activity feed.
        resultPreview: truncate(text, 240),
        summary: summarizeToolResult(event.toolName, text, isError),
        ...(normalized.images.length > 0
          ? {
              images: normalized.images.map((img) => ({
                mimeType: img.mimeType,
                data: img.data,
              })),
            }
          : {}),
      };
    }
    case "agent_end": {
      const brakeBit =
        event.brakeKind !== undefined
          ? ` · brake=${event.brakeKind}`
          : "";
      return {
        ...base,
        kind: "agent_end",
        summary: `done — ${event.iterations} model turns, ${event.toolCalls} tool calls, $${event.metrics.costUsd.toFixed(4)}${brakeBit}`,
        iterations: event.iterations,
        toolCalls: event.toolCalls,
        costUsd: event.metrics.costUsd,
        stopReason: event.stopReason,
        ...(event.brakeDetail !== undefined
          ? { message: event.brakeDetail }
          : {}),
      };
    }
    case "error": {
      const sev = event.severity ?? "failure";
      return {
        ...base,
        kind: "error",
        summary:
          sev === "hint"
            ? `hint — ${event.message}`
            : `error — ${event.message}`,
        message: event.message,
      };
    }
    case "cost_snapshot": {
      const ceil =
        event.ceilingUsd !== undefined
          ? ` / $${event.ceilingUsd.toFixed(2)}`
          : "";
      const tag =
        event.level === "warn"
          ? " (warn)"
          : event.level === "exceeded"
            ? " (exceeded)"
            : "";
      const proj =
        event.projectedUsd !== undefined
          ? ` (would $${event.projectedUsd.toFixed(4)})`
          : "";
      return {
        ...base,
        kind: "cost_snapshot",
        summary: `cost $${event.spentUsd.toFixed(4)}${ceil}${tag}${proj}`,
        costUsd: event.spentUsd,
      };
    }
    case "context_compact":
      return {
        ...base,
        kind: "context_compact",
        summary: `compact (${event.strategy}) ${event.beforeTokens}→${event.afterTokens} tok (−${event.droppedCount})`,
      };
    case "verifier_fired":
      return {
        ...base,
        kind: "verifier_fired",
        summary: `verifier ${event.combinedKind} [${event.sources.join(",")}]${event.escalated ? " escalated" : ""}`,
      };
    case "orchestration": {
      const bits: string[] = [event.phase];
      if (event.teamName !== undefined) bits.push(event.teamName);
      if (event.agentId !== undefined) bits.push(event.agentId);
      if (event.jobId !== undefined) bits.push(event.jobId);
      if (event.status !== undefined) bits.push(event.status);
      if (event.detail !== undefined) bits.push(event.detail);
      return {
        ...base,
        kind: "orchestration",
        summary: bits.join(" · "),
      };
    }
    case "goal_physiology": {
      const bits: string[] = [
        event.phase,
        event.goalId,
        `E=${event.energy}`,
      ];
      if (event.quiescence !== undefined) bits.push(event.quiescence);
      if (event.detail !== undefined) bits.push(event.detail);
      return {
        ...base,
        kind: "goal_physiology",
        summary: `goal ${bits.join(" · ")}`,
      };
    }
  }
}

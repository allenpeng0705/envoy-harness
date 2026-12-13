/**
 * Replay token pressure — deterministic context pressure from the
 * transcript (DeepSeek token-meter idea). Pure; no extra model calls.
 */

import type { Message } from "../tools/index.js";
import { estimateMessageTokens, totalTokens } from "./budget.js";

export type ContextPressureLevel = "ok" | "elevated" | "critical";

export interface TokenPressureSnapshot {
  /** Estimated tokens in the full transcript. */
  estimatedTokens: number;
  /** Soft threshold (auto-compact / warn). */
  elevatedAt: number;
  /** Hard threshold (must compact or refuse). */
  criticalAt: number;
  level: ContextPressureLevel;
  /** estimatedTokens / criticalAt (0 when criticalAt is 0). */
  ratio: number;
  /** Per-role rough breakdown. */
  breakdown: {
    system: number;
    user: number;
    assistant: number;
    tool: number;
  };
}

export interface MeasureTokenPressureOptions {
  messages: ReadonlyArray<Message>;
  /** Default: Agent.autoCompactThresholdTokens or 100_000. */
  elevatedAt?: number;
  /** Default: elevatedAt * 1.5. */
  criticalAt?: number;
}

/** Measure context pressure from a message list (replay, no I/O). */
export function measureTokenPressure(
  opts: MeasureTokenPressureOptions,
): TokenPressureSnapshot {
  const elevatedAt = Math.max(1, opts.elevatedAt ?? 100_000);
  const criticalAt = Math.max(elevatedAt, opts.criticalAt ?? elevatedAt * 1.5);
  const estimatedTokens = totalTokens(opts.messages);
  const breakdown = { system: 0, user: 0, assistant: 0, tool: 0 };
  for (const m of opts.messages) {
    const n = estimateMessageTokens(m);
    if (m.role === "system") breakdown.system += n;
    else if (m.role === "user") breakdown.user += n;
    else if (m.role === "assistant") breakdown.assistant += n;
    else if (m.role === "tool") breakdown.tool += n;
  }
  const ratio = criticalAt > 0 ? estimatedTokens / criticalAt : 0;
  const level: ContextPressureLevel =
    estimatedTokens >= criticalAt
      ? "critical"
      : estimatedTokens >= elevatedAt
        ? "elevated"
        : "ok";
  return {
    estimatedTokens,
    elevatedAt,
    criticalAt,
    level,
    ratio,
    breakdown,
  };
}

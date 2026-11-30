/**
 * Compaction helpers — the drop-oldest, LLM-summarize, and
 * token-budget variants behind `Agent.compact` /
 * `Agent.compactWithSummary` /
 * `Agent.compactWithBudget` (wired to the REPL's `/compact`
 * command and available to the host for a manual "compact"
 * button).
 *
 * **Why separate from `agent.ts`:** agent.ts exceeds the 800-line
 * module cap (documented allowlist exception). Compaction is
 * self-contained transcript math with no dependency on the
 * Agent's loop, tools, or hooks — it is the first extraction
 * candidate, so it gets its own module.
 *
 * **Behavior contract (shared by all variants):**
 * - The system message (if present) is always preserved at the
 *   start of the transcript.
 * - The kept messages are the most-recent ones (drop-oldest
 *   semantics — see the individual function docs for the
 *   "kept" rule).
 * - If there is nothing to drop, the transcript is returned
 *   unchanged (no summarizer call, no mutation, no token-count
 *   pass).
 *
 * **`compactMessagesWithSummary`:** drops the oldest messages and
 * inserts a summary of the dropped messages as a USER message
 * (not system — see the function docs for why), before the kept
 * messages. The summarizer is injected by the caller (host
 * policy owns cost/prompting); an empty summary adds no block.
 * The summarizer-throws → drop-oldest fallback (chunk 1.2) keeps
 * the command robust to LLM unavailability.
 *
 * **`compactMessagesBudget`:** drops the oldest messages until
 * the total token estimate fits `budget`. Operates on tokens,
 * not message counts — see [`src/context/budget.ts`](../context/budget.ts)
 * for the math.
 */

import { createHash } from "node:crypto";

import type { Message } from "../tools/index.js";
import {
  selectDroppablePrefix,
  totalTokens,
  type DroppablePrefixResult,
} from "../context/budget.js";

/** Marker for rolling / LLM compaction summary user messages. */
export const ROLLING_SUMMARY_MARKER =
  "The following earlier context was summarized away:";

/** Stable key namespace for hosts that track compaction idempotency. */
export const ROLLING_SUMMARY_KEY = "envoy.rollingSummary";

/**
 * Content-addressed key for a rolling summary body. Re-compacting the
 * same summary text yields the same key so hosts can skip redundant work.
 */
export function rollingSummaryKey(summary: string): string {
  const digest = createHash("sha256")
    .update(summary.trim())
    .digest("hex")
    .slice(0, 16);
  return `${ROLLING_SUMMARY_KEY}:${digest}`;
}

/** True when `m` is a prior compaction summary block. */
export function isRollingSummaryMessage(m: Message): boolean {
  if (m.role !== "user") return false;
  const text = m.content
    .filter((b): b is { type: "text"; text: string } => b.type === "text")
    .map((b) => b.text)
    .join("\n")
    .trimStart();
  return text.startsWith(ROLLING_SUMMARY_MARKER);
}

function rollingSummaryBody(m: Message): string {
  const text = m.content
    .filter((b): b is { type: "text"; text: string } => b.type === "text")
    .map((b) => b.text)
    .join("\n");
  const idx = text.indexOf(ROLLING_SUMMARY_MARKER);
  if (idx < 0) return text.trim();
  return text.slice(idx + ROLLING_SUMMARY_MARKER.length).trim();
}

/**
 * Fold prior rolling summaries into the drop set so re-compact
 * produces a single summary block (no stacked summaries).
 */
function foldRollingSummaries(
  dropped: Message[],
  toKeep: Message[],
): { toSummarize: Message[]; kept: Message[]; priorSummaryCount: number } {
  const priorFromKeep = toKeep.filter(isRollingSummaryMessage);
  const kept = toKeep.filter((m) => !isRollingSummaryMessage(m));
  const priorFromDrop = dropped.filter(isRollingSummaryMessage);
  const droppedRest = dropped.filter((m) => !isRollingSummaryMessage(m));
  const prior = [...priorFromDrop, ...priorFromKeep];
  // Feed prior summary bodies as synthetic user notes so the summarizer
  // can merge them with newly dropped messages.
  const priorAsMessages: Message[] = prior.map((m) => ({
    role: "user" as const,
    content: [
      {
        type: "text" as const,
        text: `[prior rolling summary]\n${rollingSummaryBody(m)}`,
      },
    ],
  }));
  return {
    toSummarize: [...priorAsMessages, ...droppedRest],
    kept,
    priorSummaryCount: prior.length,
  };
}

function makeRollingSummaryMessage(summary: string): Message {
  return {
    role: "user",
    content: [
      {
        type: "text",
        text: `${ROLLING_SUMMARY_MARKER}\n${summary.trim()}`,
      },
    ],
  };
}

/**
 * Drop the oldest messages, keeping the last `keep` non-system
 * messages plus the system message (if present). Returns the new
 * transcript. No-op when the transcript is not longer than
 * `keep` (ignoring the system message).
 */
export function compactMessages(
  messages: ReadonlyArray<Message>,
  keep: number,
): Message[] {
  const parts = splitSystemAndRest(messages);
  if (parts.rest.length <= keep) {
    // Nothing to compact.
    return messages.slice();
  }
  return rebuild(parts.system, parts.rest.slice(-keep));
}

/** The result of a summarized compaction. */
/**
 * Choose the index at which to split `messages` so the KEPT suffix does
 * not begin with a `tool_result` whose `tool_call` was dropped.
 *
 * Returns an index into `messages` (the first kept message). Starts from
 * the naive `length - keep` and walks BACKWARDS while the first kept
 * message is a tool result, which pulls the issuing assistant message
 * into the kept window.
 */
export function alignKeepBoundary(
  messages: ReadonlyArray<Message>,
  keep: number,
): number {
  let boundary = Math.max(0, messages.length - Math.max(0, keep));
  // A kept window that starts on a tool result is orphaned: its call was
  // dropped. Widening keeps the call/result pair together.
  while (
    boundary > 0 &&
    boundary < messages.length &&
    messages[boundary]!.role === "tool"
  ) {
    boundary -= 1;
  }
  return boundary;
}

export interface CompactWithSummaryResult {
  /** The new transcript (same content as the input when no-op). */
  messages: Message[];
  /**
   * How many messages were dropped. `0` means "nothing to drop"
   * — the caller should treat the result as a no-op (the summary
   * insertion can keep the message COUNT unchanged while changing
   * content, so callers must not infer no-op from length).
   */
  droppedCount: number;
  /**
   * Set when the summary could not be produced. **`messages` is then the
   * ORIGINAL transcript and `droppedCount` is 0** — the caller must not
   * swap history.
   *
   * This is the commit-or-discard rule. The previous behavior silently
   * degraded to drop-oldest when the summarizer threw, so a transient
   * LLM error destroyed the oldest part of the conversation with no
   * summary, no error, and no way for the user to tell. Dropping context
   * is acceptable only when it is replaced by something that carries it.
   */
  refusedReason?: string;
}

/**
 * Compact with LLM summarization (Codex compaction parity).
 * Drops the oldest messages (keeping the last `keep` + the
 * system message) and injects a summary of the dropped messages,
 * so the model keeps the gist without the full history.
 *
 * **No-op** when the transcript is shorter than `keep` (nothing
 * to summarize — the summarizer is not called). The summary is
 * inserted BEFORE the kept messages so the model sees it as
 * prior context.
 *
 * **Chunk 1.2 — summarizer-throws → drop-oldest fallback:**
 * when the summarizer throws (e.g. the LLM is unavailable or
 * rate-limited), the function falls through to the
 * `compactMessages` drop-oldest strategy with the same `keep`.
 * The caller still gets a `CompactWithSummaryResult`; the
 * absence of a summary block is the signal that the fallback
 * fired. The thrown error is NOT re-thrown — the REPL's
 * `/compact` command should not crash on a transient LLM error.
 *
 * @param keep The number of most-recent messages to keep.
 * @param summarize Receives the dropped messages and returns
 *   a summary string (may be empty — then no block is added).
 */
/**
 * How many messages would be dropped by {@link compactMessagesWithSummary}
 * before calling the summarizer. Used so Agent can skip PreCompact on no-op.
 */
export function previewCompactWithSummary(
  messages: ReadonlyArray<Message>,
  keep: number,
): { droppedCount: number } {
  const parts = splitSystemAndRest(messages);
  if (parts.rest.length <= keep) return { droppedCount: 0 };
  const boundary = alignKeepBoundary(parts.rest, keep);
  return { droppedCount: boundary };
}

export async function compactMessagesWithSummary(
  messages: ReadonlyArray<Message>,
  keep: number,
  summarize: (dropped: ReadonlyArray<Message>) => Promise<string>,
): Promise<CompactWithSummaryResult> {
  const parts = splitSystemAndRest(messages);
  if (parts.rest.length <= keep) {
    return { messages: messages.slice(), droppedCount: 0 };
  }
  // Keep the boundary off a tool-result: dropping the assistant message
  // that issued a `tool_call` while keeping its `tool_result` produces a
  // transcript the provider rejects outright (every tool result must
  // follow its call). Widen the kept window until it starts on a
  // non-orphaned boundary.
  const boundary = alignKeepBoundary(parts.rest, keep);
  const toKeepRaw = parts.rest.slice(boundary);
  const droppedRaw = parts.rest.slice(0, boundary);
  if (droppedRaw.length === 0) {
    return { messages: messages.slice(), droppedCount: 0 };
  }

  const folded = foldRollingSummaries(droppedRaw, toKeepRaw);
  if (folded.toSummarize.length === 0) {
    return { messages: messages.slice(), droppedCount: 0 };
  }

  let summary: string;
  try {
    summary = await summarize(folded.toSummarize);
  } catch (err) {
    // COMMIT-OR-DISCARD: refuse, leaving history untouched. Never
    // silently fall back to dropping context unreplaced.
    return {
      messages: messages.slice(),
      droppedCount: 0,
      refusedReason: `summarization failed: ${(err as Error).message ?? String(err)}`,
    };
  }
  if (summary.trim().length === 0) {
    return {
      messages: messages.slice(),
      droppedCount: 0,
      refusedReason:
        "summarization produced an empty summary; refusing to drop context " +
        "with nothing to replace it",
    };
  }
  const out: Message[] = [];
  if (parts.system) out.push(parts.system);
  // Single rolling summary block (replaces any prior stacked summaries).
  out.push(makeRollingSummaryMessage(summary));
  for (const m of folded.kept) out.push(m);
  return {
    messages: out,
    droppedCount: droppedRaw.length + folded.priorSummaryCount,
  };
}

/** The result of a budget-based compaction. */
export interface CompactBudgetResult {
  /** The new transcript (system message at index 0 when present). */
  messages: Message[];
  /** How many messages were dropped. `0` means "nothing to drop". */
  droppedCount: number;
  /**
   * The total token estimate across the kept messages. When
   * this is > `budget`, see `overBudget`.
   */
  totalTokensAfter: number;
  /**
   * `true` when even the system message alone exceeds
   * `budget`, or when no non-system message fit. The caller
   * should escalate to a stronger strategy (LLM summarize).
   */
  overBudget: boolean;
}

/**
 * Compact by token budget. Drops the oldest messages until
 * the total token estimate fits `budget`. Thin wrapper over
 * `selectDroppablePrefix` (the math lives there).
 *
 * **No-op** when the transcript already fits. The system
 * message is always preserved. When even the system message
 * exceeds `budget`, the result is `{ messages: [system], droppedCount: <rest>, overBudget: true }`
 * — the caller escalates.
 *
 * @param messages The full transcript.
 * @param budget The total token budget (the kept messages
 *   must sum to ≤ this).
 */
export function compactMessagesBudget(
  messages: ReadonlyArray<Message>,
  budget: number,
): CompactBudgetResult {
  const r: DroppablePrefixResult = selectDroppablePrefix(messages, budget);
  return {
    messages: r.kept,
    droppedCount: r.dropped.length,
    totalTokensAfter: r.totalTokensAfter,
    overBudget: r.overBudget,
  };
}

/**
 * Budget compact that summarizes the dropped prefix (and folds prior
 * rolling summaries) instead of silent drop-only truncation.
 */
export async function compactMessagesBudgetWithSummary(
  messages: ReadonlyArray<Message>,
  budget: number,
  summarize: (dropped: ReadonlyArray<Message>) => Promise<string>,
): Promise<CompactBudgetResult & { refusedReason?: string }> {
  const r: DroppablePrefixResult = selectDroppablePrefix(messages, budget);
  if (r.dropped.length === 0) {
    return {
      messages: r.kept,
      droppedCount: 0,
      totalTokensAfter: r.totalTokensAfter,
      overBudget: r.overBudget,
    };
  }
  const folded = foldRollingSummaries(r.dropped, r.kept);
  let summary: string;
  try {
    summary = await summarize(folded.toSummarize);
  } catch (err) {
    return {
      messages: messages.slice(),
      droppedCount: 0,
      totalTokensAfter: r.totalTokensAfter,
      overBudget: r.overBudget,
      refusedReason: `summarization failed: ${(err as Error).message ?? String(err)}`,
    };
  }
  if (summary.trim().length === 0) {
    return {
      messages: messages.slice(),
      droppedCount: 0,
      totalTokensAfter: r.totalTokensAfter,
      overBudget: r.overBudget,
      refusedReason:
        "summarization produced an empty summary; refusing to drop context " +
        "with nothing to replace it",
    };
  }
  const out: Message[] = [];
  const sys =
    folded.kept[0]?.role === "system" ? folded.kept[0] : undefined;
  const rest = sys !== undefined ? folded.kept.slice(1) : folded.kept;
  if (sys !== undefined) out.push(sys);
  out.push(makeRollingSummaryMessage(summary));
  for (const m of rest) out.push(m);

  return {
    messages: out,
    droppedCount: r.dropped.length + folded.priorSummaryCount,
    totalTokensAfter: totalTokens(out),
    overBudget: r.overBudget,
  };
}

/** Split the leading system message (if any) from the rest. */
function splitSystemAndRest(
  messages: ReadonlyArray<Message>,
): { system: Message | undefined; rest: Message[] } {
  // The system message is always at the start in v0 per
  // agent.run's logic; if present, preserve it.
  const hasSystem = messages.length > 0 && messages[0]?.role === "system";
  return {
    system: hasSystem ? messages[0] : undefined,
    rest: messages.slice(hasSystem ? 1 : 0),
  };
}

/** Rebuild a transcript as plain role + content pairs. */
function rebuild(
  system: Message | undefined,
  rest: Message[],
): Message[] {
  const out: Message[] = [];
  if (system) {
    out.push({ role: system.role, content: system.content });
  }
  for (const m of rest) {
    out.push({ role: m.role, content: m.content });
  }
  return out;
}

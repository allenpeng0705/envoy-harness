/**
 * Compaction quality scoring + durable compaction records.
 *
 * Heuristic Continuity gate: a summary that drops almost all
 * distinctive tokens from the dropped prefix is refused (or
 * scored low for mesh / forensics).
 */

import type { Message } from "../tools/types.js";
import { buildTurnOutlineFromMessages } from "../session/turn-outline.js";

export interface CompactionScore {
  /** 0..1 — higher is better Continuity preservation. */
  score: number;
  /** Distinctive tokens from dropped prefix covered by summary. */
  coveredTokens: number;
  /** Distinctive tokens considered. */
  totalTokens: number;
  /** Turn count in the dropped window. */
  droppedTurns: number;
  /** Whether the score meets the default quality floor. */
  ok: boolean;
}

export interface CompactionRecord {
  at: string;
  strategy: "drop" | "summary" | "budget" | "budget+summary" | "remote";
  beforeMessages: number;
  afterMessages: number;
  droppedCount: number;
  beforeTokens?: number;
  afterTokens?: number;
  score?: number;
  rollingSummaryKey?: string;
  detail?: string;
}

/** Default floor — summaries covering < 15% of distinctive tokens refuse. */
export const DEFAULT_COMPACTION_QUALITY_FLOOR = 0.15;

const STOP = new Set([
  "the",
  "a",
  "an",
  "and",
  "or",
  "to",
  "of",
  "in",
  "on",
  "for",
  "is",
  "are",
  "was",
  "were",
  "be",
  "this",
  "that",
  "with",
  "as",
  "at",
  "by",
  "it",
  "from",
  "we",
  "you",
  "i",
  "not",
  "have",
  "has",
  "had",
  "but",
  "if",
  "then",
  "so",
  "do",
  "did",
  "can",
  "will",
  "just",
  "into",
  "our",
  "their",
  "they",
  "them",
  "he",
  "she",
  "his",
  "her",
]);

function flattenMessageText(m: Message): string {
  const parts: string[] = [];
  for (const b of m.content) {
    if (b.type === "text") parts.push(b.text);
    else if (b.type === "tool_call") {
      parts.push(b.name);
      try {
        parts.push(JSON.stringify(b.args));
      } catch {
        /* ignore */
      }
    } else if (b.type === "tool_result") {
      parts.push(
        typeof b.content === "string" ? b.content : JSON.stringify(b.content),
      );
    }
  }
  return parts.join(" ");
}

/** Extract distinctive lowercase tokens (paths, idents, words ≥ 3). */
export function distinctiveTokens(text: string): Set<string> {
  const out = new Set<string>();
  for (const raw of text.toLowerCase().match(/[a-z0-9_./-]{3,}/g) ?? []) {
    if (STOP.has(raw)) continue;
    out.add(raw);
  }
  return out;
}

/**
 * Score how well `summary` preserves distinctive content from `dropped`.
 */
export function scoreCompactionSummary(
  dropped: ReadonlyArray<Message>,
  summary: string,
  floor: number = DEFAULT_COMPACTION_QUALITY_FLOOR,
): CompactionScore {
  const outline = buildTurnOutlineFromMessages("dropped", dropped);
  const droppedText = dropped.map(flattenMessageText).join("\n");
  const tokens = distinctiveTokens(droppedText);
  const summaryTokens = distinctiveTokens(summary);
  let covered = 0;
  for (const t of tokens) {
    if (summaryTokens.has(t)) covered += 1;
  }
  const total = tokens.size;
  const score = total === 0 ? 1 : covered / total;
  // Tiny drop windows (few distinctive tokens) are not gated —
  // the floor only applies once there is enough signal to judge.
  const ok = total < 8 ? true : score >= floor;
  return {
    score,
    coveredTokens: covered,
    totalTokens: total,
    droppedTurns: outline.turns.length,
    ok,
  };
}

/** Format a short outline block for the summarizer prompt. */
export function formatDroppedOutline(
  dropped: ReadonlyArray<Message>,
  sessionId = "session",
): string {
  const outline = buildTurnOutlineFromMessages(sessionId, dropped);
  if (outline.turns.length === 0) return "";
  const lines = outline.turns.map((t) => {
    const tools =
      t.toolNames.length > 0 ? ` tools=[${t.toolNames.join(",")}]` : "";
    return `- turn ${t.turnIndex}: ${t.userPreview || "(no preview)"}${tools}`;
  });
  return `Turn outline of dropped context (${outline.turns.length} turns):\n${lines.join("\n")}`;
}

export function formatCompactionRecordDetail(r: CompactionRecord): string {
  const parts = [
    `strategy=${r.strategy}`,
    `before=${r.beforeMessages}`,
    `after=${r.afterMessages}`,
    `dropped=${r.droppedCount}`,
  ];
  if (r.beforeTokens !== undefined) parts.push(`beforeTokens=${r.beforeTokens}`);
  if (r.afterTokens !== undefined) parts.push(`afterTokens=${r.afterTokens}`);
  if (r.score !== undefined) parts.push(`score=${r.score.toFixed(3)}`);
  if (r.rollingSummaryKey !== undefined) {
    parts.push(`key=${r.rollingSummaryKey}`);
  }
  if (r.detail !== undefined) parts.push(r.detail);
  return parts.join(":");
}

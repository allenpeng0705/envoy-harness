/**
 * Session-end memory consolidation host helper.
 *
 * Wraps `consolidateMemories` with a default LLM extractor so CLI /
 * ACP / one-shot hosts can call one function at exit without each
 * re-implementing the prompt + JSON parse.
 */

import type { Agent } from "../agent.js";
import type { ContentBlock, Message } from "../tools/types.js";
import { consolidateMemories, type ConsolidateResult } from "./consolidate.js";
import type { Memory } from "./store.js";

const EXTRACT_SYSTEM =
  "You extract durable memories from a coding-agent session. " +
  "Return a JSON array only (no markdown fences). Each item: " +
  '{"name":"kebab-case-id","title":"Short title","body":"1-3 short paragraphs",' +
  '"tags":["optional"]}. Include only facts that will help a FUTURE agent ' +
  "(prefs, landmines, repo conventions, decisions). Return [] if nothing " +
  "is worth remembering.";

function extractText(content: ReadonlyArray<ContentBlock>): string {
  return content
    .filter((b) => b.type === "text")
    .map((b) => b.text)
    .join("\n")
    .trim();
}

function clipTranscript(messages: ReadonlyArray<Message>, maxChars: number): string {
  const parts: string[] = [];
  let used = 0;
  // Prefer recent messages (most likely to hold settled decisions).
  for (let i = messages.length - 1; i >= 0; i--) {
    const m = messages[i]!;
    if (m.role === "system") continue;
    const chunk = `${m.role}: ${JSON.stringify(m.content)}`;
    if (used + chunk.length > maxChars) break;
    parts.push(chunk);
    used += chunk.length;
  }
  return parts.reverse().join("\n");
}

/**
 * Ask the agent's model for memory candidates. Returns [] on empty /
 * unparseable responses (never throws for parse failures).
 */
export async function extractMemoriesWithModel(
  agent: Agent,
  messages: ReadonlyArray<Message>,
): Promise<Memory[]> {
  const text = clipTranscript(messages, 48_000);
  if (text.length === 0) return [];
  const result = await agent.getModel().complete({
    messages: [
      {
        role: "system",
        content: [{ type: "text", text: EXTRACT_SYSTEM }],
      },
      { role: "user", content: [{ type: "text", text }] },
    ],
    tools: [],
  });
  if (result.usage) {
    agent.costTracker.addUsage(
      {
        inputTokens: result.usage.inputTokens,
        outputTokens: result.usage.outputTokens,
        ...(result.usage.cacheReadTokens !== undefined
          ? { cacheReadTokens: result.usage.cacheReadTokens }
          : {}),
      },
      result.model,
    );
  }
  const raw = extractText(result.content);
  return parseMemoryCandidates(raw);
}

/** Parse a model JSON array into Memory candidates (best-effort). */
export function parseMemoryCandidates(raw: string): Memory[] {
  const trimmed = raw.trim();
  if (trimmed.length === 0 || trimmed === "[]") return [];
  let jsonText = trimmed;
  const fence = /^```(?:json)?\s*([\s\S]*?)```$/m.exec(trimmed);
  if (fence?.[1] !== undefined) jsonText = fence[1].trim();
  const start = jsonText.indexOf("[");
  const end = jsonText.lastIndexOf("]");
  if (start < 0 || end <= start) return [];
  let parsed: unknown;
  try {
    parsed = JSON.parse(jsonText.slice(start, end + 1));
  } catch {
    return [];
  }
  if (!Array.isArray(parsed)) return [];
  const created = new Date().toISOString().slice(0, 10);
  const out: Memory[] = [];
  for (const item of parsed) {
    if (item === null || typeof item !== "object") continue;
    const rec = item as Record<string, unknown>;
    const name = typeof rec.name === "string" ? rec.name.trim() : "";
    const title =
      typeof rec.title === "string" && rec.title.trim().length > 0
        ? rec.title.trim()
        : name;
    const body = typeof rec.body === "string" ? rec.body.trim() : "";
    if (name.length === 0 || body.length === 0) continue;
    const tags = Array.isArray(rec.tags)
      ? rec.tags.filter((t): t is string => typeof t === "string")
      : [];
    out.push({ name, title, tags, created, body });
  }
  return out;
}

/**
 * Run session-end consolidation when the agent has a memory store and
 * consolidation is enabled. Idempotent per agent lifetime.
 */
export async function maybeConsolidateSessionMemories(
  agent: Agent,
): Promise<ConsolidateResult | undefined> {
  if (agent.memoryStore === undefined) return undefined;
  if (agent.consolidateMemoriesOnEnd === false) return undefined;
  if (process.env["ENVOY_MEMORY_CONSOLIDATE"] === "0") return undefined;
  if (agent.memoriesConsolidated) return undefined;
  // Consent gate: ENVOY_MEMORY_CONSOLIDATE_ASK=1 skips auto write;
  // the user must run `/memory consolidate` (or ACP session/memory).
  if (process.env["ENVOY_MEMORY_CONSOLIDATE_ASK"] === "1") {
    return undefined;
  }
  // Latch only after success so a transient LLM failure can retry
  // (e.g. manual `/memory consolidate` or a long-lived ACP agent).
  try {
    const result = await consolidateMemories(
      agent.memoryStore,
      agent.session.messages,
      {
        extract: (msgs) =>
          extractMemoriesWithModel(agent, msgs as ReadonlyArray<Message>),
      },
    );
    agent.memoriesConsolidated = true;
    return result;
  } catch {
    // Session end must not fail the host exit path on LLM errors.
    return undefined;
  }
}

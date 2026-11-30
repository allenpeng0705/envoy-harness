/**
 * Resolve memory citations from recent assistant text into
 * bounded fragments for the next model turn.
 */

import type { Message } from "../tools/types.js";
import {
  assembleFragments,
  type ContextualUserFragment,
} from "../context/fragment.js";
import {
  parseCitation,
  slugify,
  type MemoryCitation,
} from "./citations.js";
import { buildMemoryFragment } from "./inject.js";
import type { Memory, MemoryStore } from "./store.js";

export interface ResolveCitedMemoriesOptions {
  store: MemoryStore;
  messages: ReadonlyArray<Message>;
  lookbackAssistants?: number;
  alreadyInjected?: ReadonlySet<string>;
  maxFragments?: number;
  budget?: number;
}

export interface ResolveCitedMemoriesResult {
  fragments: ContextualUserFragment[];
  loaded: string[];
  missing: string[];
}

export function citationKey(c: MemoryCitation): string {
  if (c.lineStart !== undefined) {
    const end = c.lineEnd ?? c.lineStart;
    return `${c.name}#L${c.lineStart}-${end}`;
  }
  if (c.anchor !== undefined && c.anchor.length > 0) {
    return `${c.name}#${c.anchor}`;
  }
  return c.name;
}

function messageText(m: Message): string {
  return m.content
    .filter((b): b is { type: "text"; text: string } => b.type === "text")
    .map((b) => b.text)
    .join("\n");
}

/** Collect citations from the last N assistant messages. */
export function collectRecentCitations(
  messages: ReadonlyArray<Message>,
  lookbackAssistants = 3,
): MemoryCitation[] {
  const out: MemoryCitation[] = [];
  let seenAssistants = 0;
  for (
    let i = messages.length - 1;
    i >= 0 && seenAssistants < lookbackAssistants;
    i--
  ) {
    const m = messages[i]!;
    if (m.role !== "assistant") continue;
    seenAssistants += 1;
    out.push(...parseCitation(messageText(m)));
  }
  return out;
}

function sliceBodyByLines(body: string, start: number, end: number): string {
  const lines = body.split("\n");
  const from = Math.max(1, start) - 1;
  const to = Math.min(lines.length, Math.max(from + 1, end));
  return lines.slice(from, to).join("\n");
}

function sliceBodyByAnchor(body: string, anchor: string): string | undefined {
  const lines = body.split("\n");
  let start = -1;
  let depth = 1;
  for (let i = 0; i < lines.length; i++) {
    const heading = /^(#{1,6})\s+(.+)$/.exec(lines[i]!);
    if (heading === null) continue;
    const title = heading[2]!.trim();
    if (slugify(title) === anchor || title === anchor) {
      start = i;
      depth = heading[1]!.length;
      break;
    }
  }
  if (start < 0) return undefined;
  let end = lines.length;
  for (let i = start + 1; i < lines.length; i++) {
    const h = /^(#{1,6})\s+/.exec(lines[i]!);
    if (h !== null && h[1]!.length <= depth) {
      end = i;
      break;
    }
  }
  return lines.slice(start, end).join("\n");
}

export async function materializeCitation(
  store: MemoryStore,
  c: MemoryCitation,
): Promise<Memory | undefined> {
  const mem = await store.read(c.name);
  if (mem === undefined) return undefined;
  if (c.lineStart !== undefined) {
    const end = c.lineEnd ?? c.lineStart;
    return {
      ...mem,
      body: sliceBodyByLines(mem.body, c.lineStart, end),
      title: `${mem.title} (L${c.lineStart}-${end})`,
    };
  }
  if (c.anchor !== undefined && c.anchor.length > 0) {
    const section = sliceBodyByAnchor(mem.body, c.anchor);
    if (section === undefined) return mem;
    return {
      ...mem,
      body: section,
      title: `${mem.title} (#${c.anchor})`,
    };
  }
  return mem;
}

/**
 * Load cited memories as bounded fragments for turn injection.
 */
export async function resolveCitedMemories(
  options: ResolveCitedMemoriesOptions,
): Promise<ResolveCitedMemoriesResult> {
  const lookback = options.lookbackAssistants ?? 3;
  const maxFragments = options.maxFragments ?? 3;
  const budget = options.budget ?? 6_000;
  const already = options.alreadyInjected ?? new Set<string>();
  const citations = collectRecentCitations(options.messages, lookback);

  const unique: MemoryCitation[] = [];
  const seen = new Set<string>();
  for (const c of citations) {
    const key = citationKey(c);
    if (seen.has(key) || already.has(key)) continue;
    seen.add(key);
    unique.push(c);
  }

  const fragments: ContextualUserFragment[] = [];
  const loaded: string[] = [];
  const missing: string[] = [];

  for (const c of unique) {
    if (fragments.length >= maxFragments) break;
    const key = citationKey(c);
    try {
      const mem = await materializeCitation(options.store, c);
      if (mem === undefined) {
        missing.push(key);
        continue;
      }
      fragments.push(buildMemoryFragment(mem, `cited:${key}`));
      loaded.push(key);
    } catch {
      missing.push(key);
    }
  }

  if (fragments.length === 0) {
    return { fragments: [], loaded, missing };
  }
  const assembled = assembleFragments(fragments, budget);
  const included = new Set(assembled.included);
  const kept = fragments.filter((f) => included.has(f.id));
  const droppedKeys = loaded.filter(
    (k) => !kept.some((f) => f.id === `cited:${k}`),
  );
  return {
    fragments: kept,
    loaded: loaded.filter((k) => !droppedKeys.includes(k)),
    missing: [...missing, ...droppedKeys],
  };
}

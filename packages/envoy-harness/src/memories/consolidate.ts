/**
 * Phase A / Item 2 (chunk 2.2) — session-end memory
 * consolidation.
 *
 * **Reference:** codex `codex-rs/memories/write/` phase-1
 * (single-rollout extraction) + phase-2 (consolidation
 * across rollouts). envoy-harness takes the simpler
 * shape: a session-end pass that asks the LLM for
 * "what's worth remembering", then dedups + writes.
 *
 * **What this does:** at the end of a session, the
 * host calls `consolidateMemories(store, messages, opts)`.
 * The function:
 * 1. Asks the LLM (host-injected) for a list of
 *    `Memory` candidates worth saving.
 * 2. Hashes each candidate's body (normalized
 *    sha-256) and skips any that match an existing
 *    memory's hash.
 * 3. Writes the new memories to the store.
 * 4. Returns the list of added memories.
 *
 * **The LLM call is opt-in:** the host passes a
 * `consolidate` function that returns the
 * candidate list. The store + dedup logic is
 * hermetic; the LLM is the host's responsibility.
 *
 * **Why hash-dedup, not semantic dedup:** the host's
 * LLM is the judge of "is this a new memory?". The
 * store only enforces "we don't store the same body
 * twice". A trivial SHA-256 of the normalized body
 * catches the common case (re-running consolidation
 * on the same session).
 *
 * **No-OP semantics:** if the LLM returns an empty
 * list OR all candidates are duplicates, the
 * function returns `{ added: [] }` — no writes.
 *
 * **Stability:** additive. The LLM contract is a
 * single function; new fields on `Memory` are
 * additive.
 */

import { createHash } from "node:crypto";

import type { Memory, MemoryStore } from "./store.js";
import { withMemoryWriteLease } from "./write-lease.js";

// ---------------------------------------------------------------------------
// Public types
// ---------------------------------------------------------------------------

/** The result of a consolidation pass. */
export interface ConsolidateResult {
  /** The memories that were actually written to the
   *  store (post-dedup). */
  added: ReadonlyArray<Memory>;
  /** The candidates the LLM returned but were
   *  skipped because of hash collision with an
   *  existing memory. */
  duplicates: ReadonlyArray<Memory>;
  /** The candidates the LLM returned but were skipped
   *  for other reasons (e.g. invalid name). */
  rejected: ReadonlyArray<{ memory: Memory; reason: string }>;
}

/** Options for `consolidateMemories`. */
export interface ConsolidateOptions {
  /**
   * The LLM-side memory extractor. Receives the
   * session messages and returns the list of
   * memories the LLM thinks are worth saving. The
   * host injects this — the store is hermetic.
   *
   * The function MAY return `[]` (the "no-op" signal
   * gate — see codex's "Will a future agent plausibly
   * act better because of what I write here?").
   */
  extract: (messages: ReadonlyArray<unknown>) => Promise<ReadonlyArray<Memory>>;
  /** Optional override for the hash file name.
   *  Default: `<memoryRoot>/.envoy-harness-memory-hashes.json`. */
  hashFile?: string;
  /**
   * Jaccard token-overlap threshold for near-duplicate
   * rejection against existing bodies (0..1). Default 0.85.
   * Set 0 to disable near-dup checks (hash-only).
   */
  nearDupThreshold?: number;
  /**
   * When true (default), rewrite `MEMORY.md` handbook
   * index after a successful pass that added memories.
   */
  writeMemoryHandbook?: boolean;
}

// ---------------------------------------------------------------------------
// Hash store
// ---------------------------------------------------------------------------

/**
 * The set of memory body hashes already in the store.
 * Persisted as a sidecar JSON file (`<root>/.hashes.json`)
 * so re-runs of the consolidation can dedup without
 * scanning the full memory directory.
 *
 * **Why a sidecar (not the memory's own frontmatter):**
 * keeping the hash out of the user-visible memory
 * file keeps the file format minimal (frontmatter
 * carries tags + created; the hash is internal). The
 * sidecar is .gitignore-able.
 */
interface HashStoreShape {
  version: 1;
  hashes: Record<string, string>; // memory name → body hash
}

async function loadHashStore(file: string): Promise<HashStoreShape> {
  const fs = await import("node:fs/promises");
  try {
    const raw = await fs.readFile(file, "utf8");
    const parsed = JSON.parse(raw) as Partial<HashStoreShape>;
    if (parsed && parsed.version === 1 && parsed.hashes) {
      return { version: 1, hashes: parsed.hashes };
    }
  } catch {
    // Missing or corrupt → start fresh.
  }
  return { version: 1, hashes: {} };
}

async function saveHashStore(file: string, store: HashStoreShape): Promise<void> {
  const fs = await import("node:fs/promises");
  await fs.writeFile(file, JSON.stringify(store, null, 2), "utf8");
}

// ---------------------------------------------------------------------------
// Hash
// ---------------------------------------------------------------------------

/**
 * Hash a memory's body. Normalizes whitespace
 * (collapses runs of whitespace, trims) so trivial
 * formatting differences don't defeat the dedup.
 */
export function hashMemoryBody(mem: Memory): string {
  const normalized = mem.body.replace(/\s+/g, " ").trim();
  return createHash("sha256").update(normalized).digest("hex");
}

const NEAR_DUP_STOP = new Set([
  "the",
  "a",
  "an",
  "and",
  "or",
  "to",
  "of",
  "in",
  "for",
  "is",
  "are",
  "be",
  "this",
  "that",
  "with",
]);

/** Token set for near-duplicate Jaccard. */
export function memoryBodyTokens(body: string): Set<string> {
  const out = new Set<string>();
  for (const t of body.toLowerCase().match(/[a-z0-9_./-]{3,}/g) ?? []) {
    if (!NEAR_DUP_STOP.has(t)) out.add(t);
  }
  return out;
}

/** Jaccard similarity of two token sets. */
export function jaccardSimilarity(a: Set<string>, b: Set<string>): number {
  if (a.size === 0 && b.size === 0) return 1;
  if (a.size === 0 || b.size === 0) return 0;
  let inter = 0;
  for (const t of a) {
    if (b.has(t)) inter += 1;
  }
  return inter / (a.size + b.size - inter);
}

/** Write / refresh the reserved MEMORY.md handbook index. */
export async function writeMemoryHandbook(
  store: MemoryStore,
): Promise<void> {
  const root =
    typeof store.getMemoryRoot === "function" ? store.getMemoryRoot() : null;
  if (root === null) return;
  const list = await store.list();
  const lines = [
    "---",
    "tags: [handbook]",
    `created: ${new Date().toISOString().slice(0, 10)}`,
    "---",
    "",
    "# MEMORY",
    "",
    "Always-loaded handbook index of durable memories.",
    "Cite with `[memory:<name>]`. Load bodies via `read_file`.",
    "",
  ];
  for (const m of list) {
    const tags = m.tags.length > 0 ? ` (${m.tags.join(", ")})` : "";
    lines.push(`- [memory:${m.name}] ${m.title}${tags}`);
  }
  lines.push("");
  const fs = await import("node:fs/promises");
  const path = await import("node:path");
  await fs.mkdir(root, { recursive: true });
  await fs.writeFile(path.join(root, "MEMORY.md"), lines.join("\n"), "utf8");
}

// ---------------------------------------------------------------------------
// Consolidate
// ---------------------------------------------------------------------------

/**
 * Run a consolidation pass. Returns the added +
 * duplicates + rejected memories. Never throws on
 * per-memory failures (they go in `rejected`); only
 * throws on a fatal error (e.g. the LLM extract
 * function throws).
 */
export async function consolidateMemories(
  store: MemoryStore,
  messages: ReadonlyArray<unknown>,
  opts: ConsolidateOptions,
): Promise<ConsolidateResult> {
  // The hash-file lives in the same directory as the
  // memory store (the host can override). The
  // LocalMemoryStore has a `getMemoryRoot()`; we
  // duck-type here so a non-LocalMemoryStore can be
  // used in tests.
  const root =
    typeof (store as { getMemoryRoot?: () => string }).getMemoryRoot === "function"
      ? (store as { getMemoryRoot: () => string }).getMemoryRoot()
      : null;

  // LLM extract stays OUTSIDE the write lease (can be slow). Dedup +
  // writes + hash sidecar run under the root lease so a second process
  // cannot interleave.
  const candidates = await opts.extract(messages);

  const commit = async (): Promise<ConsolidateResult> => {
    const hashFile =
      opts.hashFile ?? (root ? `${root}/.envoy-harness-memory-hashes.json` : null);

    const hashes: HashStoreShape = hashFile
      ? await loadHashStore(hashFile)
      : { version: 1, hashes: {} };

    try {
      const existing = await store.list();
      for (const m of existing) {
        if (hashes.hashes[m.name] === undefined) {
          const mem = await store.read(m.name);
          if (mem !== undefined) {
            hashes.hashes[m.name] = hashMemoryBody(mem);
          }
        }
      }
    } catch {
      // Skip pre-seeding when store unavailable.
    }

    const nearDupThreshold = opts.nearDupThreshold ?? 0.85;
    const existingBodies: Set<string>[] = [];
    try {
      const existing = await store.list();
      for (const m of existing) {
        const mem = await store.read(m.name);
        if (mem !== undefined) {
          existingBodies.push(memoryBodyTokens(mem.body));
        }
      }
    } catch {
      // ignore
    }

    const added: Memory[] = [];
    const duplicates: Memory[] = [];
    const rejected: { memory: Memory; reason: string }[] = [];

    for (const mem of candidates) {
      if (!mem.name || !mem.title) {
        rejected.push({ memory: mem, reason: "missing name or title" });
        continue;
      }
      const hash = hashMemoryBody(mem);
      if (Object.values(hashes.hashes).includes(hash)) {
        duplicates.push(mem);
        continue;
      }
      if (nearDupThreshold > 0) {
        const tokens = memoryBodyTokens(mem.body);
        let near = false;
        if (tokens.size >= 4) {
          for (const existing of existingBodies) {
            if (
              existing.size >= 4 &&
              jaccardSimilarity(tokens, existing) >= nearDupThreshold
            ) {
              near = true;
              break;
            }
          }
        }
        if (near) {
          duplicates.push(mem);
          continue;
        }
      }
      try {
        await store.write(mem);
        added.push(mem);
        hashes.hashes[mem.name] = hash;
        existingBodies.push(memoryBodyTokens(mem.body));
      } catch (err) {
        rejected.push({
          memory: mem,
          reason: (err as Error).message,
        });
      }
    }

    if (hashFile) {
      await saveHashStore(hashFile, hashes);
    }

    if (added.length > 0 && opts.writeMemoryHandbook !== false) {
      try {
        await writeMemoryHandbook(store);
      } catch {
        // Handbook write is best-effort.
      }
    }

    return { added, duplicates, rejected };
  };

  if (root !== null) {
    return withMemoryWriteLease(root, commit);
  }
  return commit();
}

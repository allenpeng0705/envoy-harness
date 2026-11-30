/**
 * Memory-layer enhancements: citations resolve, quality gate,
 * spill GC, session_query freshness, near-dup, line ranges.
 */

import { promises as fs } from "node:fs";
import { tmpdir } from "node:os";
import * as path from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import {
  DEFAULT_COMPACTION_QUALITY_FLOOR,
  scoreCompactionSummary,
} from "../src/agent/compact-quality.js";
import {
  parseCitation,
  renderCitation,
} from "../src/memories/citations.js";
import {
  jaccardSimilarity,
  memoryBodyTokens,
  writeMemoryHandbook,
} from "../src/memories/consolidate.js";
import { resolveCitedMemories } from "../src/memories/resolve.js";
import { LocalMemoryStore } from "../src/memories/store.js";
import { createSessionQueryService } from "../src/session/query.js";
import { createSpillStore } from "../src/spill/store.js";
import type { Message } from "../src/tools/types.js";

const tempDirs: string[] = [];

async function trackTempDir(): Promise<string> {
  const dir = await fs.mkdtemp(path.join(tmpdir(), "envoy-mem-enh-"));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) await fs.rm(dir, { recursive: true, force: true });
  }
});

function assistant(text: string): Message {
  return { role: "assistant", content: [{ type: "text", text }] };
}
function user(text: string): Message {
  return { role: "user", content: [{ type: "text", text }] };
}

describe("line-range citations", () => {
  it("parses and renders #L10-20", () => {
    const c = parseCitation("see [memory:foo#L10-20]");
    expect(c).toEqual([{ name: "foo", lineStart: 10, lineEnd: 20 }]);
    expect(renderCitation(c[0]!)).toBe("[memory:foo#L10-20]");
  });

  it("parses #L5 single line", () => {
    expect(parseCitation("[memory:bar#L5]")).toEqual([
      { name: "bar", lineStart: 5, lineEnd: 5 },
    ]);
  });
});

describe("resolveCitedMemories", () => {
  it("loads cited bodies as fragments", async () => {
    const dir = await trackTempDir();
    const store = new LocalMemoryStore({ memoryRoot: dir });
    await store.write({
      name: "prefs",
      title: "Prefs",
      tags: [],
      created: "2026-01-01",
      body: "line1\nprefer dark mode\nline3",
    });
    const r = await resolveCitedMemories({
      store,
      messages: [assistant("I used [memory:prefs#L2-2]")],
    });
    expect(r.loaded).toContain("prefs#L2-2");
    expect(r.fragments).toHaveLength(1);
    expect(r.fragments[0]!.render()).toContain("prefer dark mode");
  });
});

describe("compaction quality", () => {
  it("scores high when summary covers distinctive tokens", () => {
    const dropped = [
      user("chose typescript-harness because mesh-bootstrap failed"),
      assistant("ok using typescript-harness and mesh-bootstrap"),
    ];
    const s = scoreCompactionSummary(
      dropped,
      "chose typescript-harness because mesh-bootstrap failed",
    );
    expect(s.ok).toBe(true);
    expect(s.score).toBeGreaterThan(DEFAULT_COMPACTION_QUALITY_FLOOR);
  });

  it("fails quality floor on unrelated summary when enough tokens", () => {
    const dropped: Message[] = [];
    for (let i = 0; i < 12; i++) {
      dropped.push(user(`unique-token-alpha-${i} unique-token-beta-${i}`));
    }
    const s = scoreCompactionSummary(dropped, "hello world nothing related");
    expect(s.totalTokens).toBeGreaterThanOrEqual(8);
    expect(s.ok).toBe(false);
  });
});

describe("spill GC + purgeOwner", () => {
  it("purges session-owned spills and GCs by age", async () => {
    const dir = await trackTempDir();
    const spill = createSpillStore({ root: dir, maxInlineChars: 5 });
    const a = await spill.maybeSpill("ABCDEFGHIJ", {
      ownerSessionId: "s1",
      label: "bash",
    });
    expect(a.spilled).toBe(true);
    const purged = await spill.purgeOwner("s1");
    expect(purged.deleted).toBeGreaterThan(0);

    const b = await spill.maybeSpill("ABCDEFGHIJ", { label: "old" });
    expect(b.path).toBeDefined();
    // Force old mtime
    const past = new Date(Date.now() - 60_000);
    await fs.utimes(b.path!, past, past);
    const gc = await spill.gc({ maxAgeMs: 1_000 });
    expect(gc.deleted).toBeGreaterThan(0);
  });

  it("refuses spill_read paths that escape the spill root", async () => {
    const dir = await trackTempDir();
    const spill = createSpillStore({
      root: path.join(dir, "spill"),
      maxInlineChars: 5,
    });
    await expect(
      spill.read(path.join(dir, "outside.txt")),
    ).rejects.toThrow(/spill_read refused: path escapes spill root/);
    await expect(
      spill.read(`[spilled 3 chars to ${path.join(dir, "outside.txt")}; use read_file]`),
    ).rejects.toThrow(/spill_read refused/);
  });

  it("refuses spill_read of symlinks under the spill root", async () => {
    const dir = await trackTempDir();
    const spillRoot = path.join(dir, "spill");
    const spill = createSpillStore({ root: spillRoot, maxInlineChars: 5 });
    await fs.mkdir(spillRoot, { recursive: true });
    const outside = path.join(dir, "secret.txt");
    await fs.writeFile(outside, "secret", "utf8");
    const link = path.join(spillRoot, "escape.txt");
    await fs.symlink(outside, link);
    await expect(spill.read(link)).rejects.toThrow(/symlink not allowed/);
  });
});

describe("session_query ensureFresh", () => {
  it("reindexes when a session file changes", async () => {
    const dir = await trackTempDir();
    const service = createSessionQueryService({ dir });
    const first = await service.ensureFresh();
    expect(first.reindexed).toBe(true);
    const second = await service.ensureFresh();
    expect(second.reindexed).toBe(false);

    await fs.writeFile(
      path.join(dir, "sess.jsonl"),
      JSON.stringify({
        _kind: "header",
        id: "sess",
        metadata: {
          cwd: dir,
          permissionMode: "read-only",
          startedAt: new Date().toISOString(),
        },
        formatVersion: 2,
        generation: 1,
      }) +
        "\n" +
        JSON.stringify({
          role: "user",
          content: [{ type: "text", text: "hello-freshness" }],
        }) +
        "\n",
      "utf8",
    );
    const third = await service.ensureFresh();
    expect(third.reindexed).toBe(true);
    const hits = service.search({ pattern: "hello-freshness" });
    expect(hits.length).toBeGreaterThan(0);
  });
});

describe("near-dup + MEMORY.md handbook", () => {
  it("detects high Jaccard overlap", () => {
    const a = memoryBodyTokens("prefer workspace-write for local edits");
    const b = memoryBodyTokens("prefer workspace-write for local edits always");
    expect(jaccardSimilarity(a, b)).toBeGreaterThan(0.5);
  });

  it("writes MEMORY.md handbook", async () => {
    const dir = await trackTempDir();
    const store = new LocalMemoryStore({ memoryRoot: dir });
    await store.write({
      name: "alpha",
      title: "Alpha",
      tags: ["t"],
      created: "2026-01-01",
      body: "body",
    });
    await writeMemoryHandbook(store);
    const raw = await fs.readFile(path.join(dir, "MEMORY.md"), "utf8");
    expect(raw).toContain("[memory:alpha]");
  });
});

describe("extensions/ memories", () => {
  it("lists extension memories with extension tag", async () => {
    const dir = await trackTempDir();
    await fs.mkdir(path.join(dir, "extensions"), { recursive: true });
    await fs.writeFile(
      path.join(dir, "extensions", "plugin-note.md"),
      "# Plugin Note\n\nFrom extension.\n",
      "utf8",
    );
    const store = new LocalMemoryStore({ memoryRoot: dir });
    const list = await store.list();
    expect(list.some((m) => m.name === "plugin-note")).toBe(true);
    expect(list.find((m) => m.name === "plugin-note")?.tags).toContain(
      "extension",
    );
    const mem = await store.read("plugin-note");
    expect(mem?.body).toContain("From extension");
  });
});

/**
 * Format v3 — typed compaction forensic records + adjacent migrate.
 */

import { mkdtemp, readFile, writeFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import * as path from "node:path";

import { afterEach, beforeEach, describe, expect, it } from "vitest";

import {
  Agent,
  InMemorySession,
  LocalMemoryStore,
  MemoryStoreBusyError,
  PersistedSession,
  ToolRegistry,
  acquireMemoryWriteLease,
  buildSessionCompactionRecord,
  isSessionCompactionRecord,
  migrateSessionFile,
  migrateSessionFileToLatest,
  newSessionId,
} from "../../src/index.js";
import type { ModelAdapter, ModelRequest, ModelResponse } from "../../src/model.js";

let tmpDir: string;

beforeEach(async () => {
  tmpDir = await mkdtemp(path.join(tmpdir(), "envoy-v3-"));
});

afterEach(async () => {
  await rm(tmpDir, { recursive: true, force: true });
});

function meta() {
  return {
    cwd: tmpDir,
    permissionMode: "read-only" as const,
    startedAt: new Date().toISOString(),
  };
}

describe("SessionCompactionRecord", () => {
  it("round-trips through PersistedSession JSONL", async () => {
    const filePath = path.join(tmpDir, "c.jsonl");
    const session = await PersistedSession.create({
      id: "s-compact",
      metadata: meta(),
      filePath,
    });
    session.appendMessage("user", [{ type: "text", text: "hi" }]);
    session.recordCompaction(
      buildSessionCompactionRecord({
        strategy: "budget+summary",
        beforeMessages: 10,
        afterMessages: 4,
        droppedCount: 6,
        score: 0.42,
        summarized: true,
      }),
    );
    await session.flush();
    await session.close();

    const reopened = await PersistedSession.openReadOnly(filePath);
    expect(reopened.compactions()).toHaveLength(1);
    const c = reopened.compactions()[0]!;
    expect(isSessionCompactionRecord(c)).toBe(true);
    expect(c.strategy).toBe("budget+summary");
    expect(c.score).toBe(0.42);
    expect(c.beforeMessages).toBe(10);
  });

  it("Agent.compact records a typed compaction forensic", async () => {
    const model: ModelAdapter = {
      async complete(_req: ModelRequest): Promise<ModelResponse> {
        return {
          stopReason: "end_turn",
          content: [{ type: "text", text: "ok" }],
        };
      },
    };
    const session = new InMemorySession(newSessionId(), meta());
    for (let i = 0; i < 6; i++) {
      session.appendMessage("user", [{ type: "text", text: `u${i}` }]);
      session.appendMessage("assistant", [{ type: "text", text: `a${i}` }]);
    }
    const agent = new Agent({
      model,
      session,
      cwd: tmpDir,
      tools: new ToolRegistry(),
    });
    await agent.compact(2);
    const comps = session.compactions();
    expect(comps.length).toBeGreaterThan(0);
    expect(comps[comps.length - 1]!.strategy).toBe("drop");
    expect(comps[comps.length - 1]!.droppedCount).toBeGreaterThan(0);
  });
});

describe("migrateSessionFile v2→v3", () => {
  it("migrates one adjacent step", async () => {
    const filePath = path.join(tmpDir, "v2.jsonl");
    const header = {
      _kind: "header",
      id: "mig",
      metadata: meta(),
      formatVersion: 2,
      generation: 1,
    };
    await writeFile(filePath, JSON.stringify(header) + "\n", "utf-8");
    const result = await migrateSessionFile(filePath, { backup: false });
    expect(result.fromVersion).toBe(2);
    expect(result.toVersion).toBe(3);
    const next = JSON.parse(
      (await readFile(filePath, "utf-8")).split("\n")[0]!,
    );
    expect(next.formatVersion).toBe(3);
    expect(next.migratedFrom).toEqual({ formatVersion: 2 });
  });

  it("migrateSessionFileToLatest chains v1→v2→v3", async () => {
    const filePath = path.join(tmpDir, "v1.jsonl");
    const header = {
      _kind: "header",
      id: "chain",
      metadata: meta(),
      formatVersion: 1,
    };
    await writeFile(filePath, JSON.stringify(header) + "\n", "utf-8");
    const steps = await migrateSessionFileToLatest(filePath, {
      backup: false,
    });
    expect(steps.map((s) => `${s.fromVersion}->${s.toVersion}`)).toEqual([
      "1->2",
      "2->3",
    ]);
    const next = JSON.parse(
      (await readFile(filePath, "utf-8")).split("\n")[0]!,
    );
    expect(next.formatVersion).toBe(3);
  });
});

describe("memory write lease", () => {
  it("blocks a second process-style acquire while held", async () => {
    const root = path.join(tmpDir, "memories");
    const lease = await acquireMemoryWriteLease(root);
    // Simulate foreign lock: same process uses refcount, so use a
    // fake provider collision via a second root path's stolen lock file.
    await lease.release();

    const store = new LocalMemoryStore({ memoryRoot: root });
    await store.write({
      name: "a",
      title: "A",
      tags: [],
      created: "2026-01-01",
      body: "hello",
    });

    // Plant a live foreign lock (fake pid that looks alive = our pid).
    const lockPath = path.join(root, ".envoy-harness-memory.lock");
    await writeFile(
      lockPath,
      JSON.stringify({ pid: process.pid, acquiredAt: new Date().toISOString() }),
      "utf-8",
    );
    // Clear same-process hold map by releasing via a fresh acquire that
    // sees EEXIST with live pid — but our pid IS alive and we don't hold
    // the map entry. acquire should throw MemoryStoreBusyError.
    await expect(acquireMemoryWriteLease(root)).rejects.toBeInstanceOf(
      MemoryStoreBusyError,
    );
  });
});

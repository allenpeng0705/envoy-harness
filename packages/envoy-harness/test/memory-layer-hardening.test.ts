/**
 * Memory-layer hardening: rolling summaries, budget+summarize,
 * session_query registration, citations in index, bash spill,
 * session-end consolidate helper.
 */

import { promises as fs } from "node:fs";
import { tmpdir } from "node:os";
import * as path from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import {
  ROLLING_SUMMARY_MARKER,
  compactMessagesBudgetWithSummary,
  compactMessagesWithSummary,
  isRollingSummaryMessage,
  rollingSummaryKey,
} from "../src/agent/compact.js";
import { registerCliBuiltinTools } from "../src/cli/run/register-builtin-tools.js";
import { buildIndexFragment } from "../src/memories/inject.js";
import {
  maybeConsolidateSessionMemories,
  parseMemoryCandidates,
} from "../src/memories/session-end.js";
import { createSpillStore } from "../src/spill/store.js";
import { makeBashTool } from "../src/tools/builtin/bash.js";
import { ToolRegistry } from "../src/tools/registry.js";
import type { Message } from "../src/tools/types.js";

const tempDirs: string[] = [];

async function trackTempDir(): Promise<string> {
  const dir = await fs.mkdtemp(path.join(tmpdir(), "envoy-mem-hard-"));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) await fs.rm(dir, { recursive: true, force: true });
  }
});

function sys(text: string): Message {
  return { role: "system", content: [{ type: "text", text }] };
}
function user(text: string): Message {
  return { role: "user", content: [{ type: "text", text }] };
}
function assistant(text: string): Message {
  return { role: "assistant", content: [{ type: "text", text }] };
}
function summaryMsg(body: string): Message {
  return {
    role: "user",
    content: [
      {
        type: "text",
        text: `${ROLLING_SUMMARY_MARKER}\n${body}`,
      },
    ],
  };
}

describe("rollingSummaryKey + fold", () => {
  it("is stable for the same summary text", () => {
    expect(rollingSummaryKey("hello")).toBe(rollingSummaryKey("hello"));
    expect(rollingSummaryKey("hello")).not.toBe(rollingSummaryKey("other"));
    expect(rollingSummaryKey("hello")).toMatch(/^envoy\.rollingSummary:/);
  });

  it("folds prior rolling summaries into a single block on re-compact", async () => {
    const transcript = [
      sys("S"),
      summaryMsg("old summary A"),
      user("u1"),
      assistant("a1"),
      user("u2"),
      assistant("a2"),
    ];
    const { messages, droppedCount, refusedReason } =
      await compactMessagesWithSummary(transcript, 2, async (dropped) => {
        expect(dropped.some((m) => isRollingSummaryMessage(m))).toBe(false);
        expect(
          dropped.some((m) =>
            m.content.some(
              (b) =>
                b.type === "text" && b.text.includes("[prior rolling summary]"),
            ),
          ),
        ).toBe(true);
        return "merged";
      });
    expect(refusedReason).toBeUndefined();
    expect(droppedCount).toBeGreaterThan(0);
    const summaries = messages.filter(isRollingSummaryMessage);
    expect(summaries).toHaveLength(1);
    expect(summaries[0]!.content[0]).toMatchObject({
      type: "text",
      text: `${ROLLING_SUMMARY_MARKER}\nmerged`,
    });
  });
});

describe("compactMessagesBudgetWithSummary", () => {
  it("inserts a rolling summary for the dropped prefix", async () => {
    const transcript = [
      sys("S"),
      user("a"),
      user("b"),
      user("c"),
      user("d"),
      user("e"),
    ];
    const r = await compactMessagesBudgetWithSummary(
      transcript,
      15,
      async () => "BUDGET-SUM",
    );
    expect(r.refusedReason).toBeUndefined();
    expect(r.droppedCount).toBeGreaterThan(0);
    expect(r.messages.some(isRollingSummaryMessage)).toBe(true);
    expect(r.messages[0]?.role).toBe("system");
  });

  it("refuses and preserves history when summarizer throws", async () => {
    const transcript = [
      sys("S"),
      user("a"),
      user("b"),
      user("c"),
      user("d"),
      user("e"),
    ];
    const r = await compactMessagesBudgetWithSummary(transcript, 15, async () => {
      throw new Error("no llm");
    });
    expect(r.droppedCount).toBe(0);
    expect(r.messages).toEqual(transcript);
    expect(r.refusedReason).toContain("no llm");
  });
});

describe("memory index citations", () => {
  it("renders [memory:name] citations in the index fragment", () => {
    const text = buildIndexFragment([
      {
        name: "prefs",
        path: "/x/prefs.md",
        title: "Prefs",
        tags: [],
        created: "2026-01-01",
        estimatedTokens: 3,
      },
    ]).render();
    expect(text).toContain("[memory:prefs]");
    expect(text).toContain("cite as [memory:<name>]");
  });
});

describe("parseMemoryCandidates", () => {
  it("parses a bare JSON array", () => {
    const out = parseMemoryCandidates(
      '[{"name":"n","title":"T","body":"body text","tags":["a"]}]',
    );
    expect(out).toHaveLength(1);
    expect(out[0]?.name).toBe("n");
    expect(out[0]?.body).toBe("body text");
  });

  it("returns [] for garbage", () => {
    expect(parseMemoryCandidates("not json")).toEqual([]);
  });
});

describe("registerCliBuiltinTools memory surface", () => {
  it("registers session_query and spill-backed bash/glob/grep", async () => {
    const dir = await trackTempDir();
    const tools = new ToolRegistry();
    registerCliBuiltinTools(tools, {
      spillRoot: path.join(dir, "spill"),
      sessionDir: path.join(dir, "sessions"),
    });
    const names = tools.list().map((t) => t.name);
    expect(names).toContain("session_query");
    expect(names).toContain("spill_read");
    expect(names).toContain("bash");
    expect(names).toContain("glob");
    expect(names).toContain("grep");
  });
});

describe("bash spill", () => {
  it("spills oversized bash content via makeBashTool({ spill })", async () => {
    const { InMemorySession, newSessionId } = await import(
      "../src/session.js"
    );
    const dir = await trackTempDir();
    const spill = createSpillStore({
      root: path.join(dir, "spill"),
      maxInlineChars: 20,
    });
    const bash = makeBashTool({ spill, spillMaxInlineChars: 20 });
    const result = await bash.execute(
      { command: `python3 -c "print('X'*80)"` },
      {
        cwd: dir,
        session: new InMemorySession(newSessionId(), {
          cwd: dir,
          permissionMode: "danger-full-access",
          startedAt: new Date().toISOString(),
        }),
        abortSignal: AbortSignal.timeout(15_000),
      },
    );
    expect(result.isError).toBeFalsy();
    expect(String(result.content)).toMatch(/spilled/);
  });
});

describe("maybeConsolidateSessionMemories", () => {
  it("no-ops without a memory store", async () => {
    const agent = {
      memoryStore: undefined,
      consolidateMemoriesOnEnd: true,
      memoriesConsolidated: false,
    };
    expect(await maybeConsolidateSessionMemories(agent as never)).toBeUndefined();
  });

  it("respects consolidateMemoriesOnEnd=false", async () => {
    const agent = {
      memoryStore: { list: async () => [] },
      consolidateMemoriesOnEnd: false,
      memoriesConsolidated: false,
    };
    expect(await maybeConsolidateSessionMemories(agent as never)).toBeUndefined();
  });
});

/**
 * Context-layer hardening: PreCompact add-context, UserPromptSubmit
 * add-context, UI transcript filtering, retained resume snapshot.
 */

import { describe, expect, it } from "vitest";

import {
  Agent,
  HookRegistry,
  InMemorySession,
  ToolRegistry,
  isEphemeralUserMessage,
  messagesToUiTranscript,
  newSessionId,
  renderHookContext,
} from "../src/index.js";
import type { ModelAdapter, ModelResponse } from "../src/index.js";

function session() {
  return new InMemorySession(newSessionId(), {
    cwd: "/tmp",
    permissionMode: "read-only",
    startedAt: new Date().toISOString(),
  });
}

const echo: ModelAdapter = {
  async complete(): Promise<ModelResponse> {
    return {
      content: [{ type: "text", text: "ok" }],
      stopReason: "end_turn",
    };
  },
};

describe("PreCompact add-context", () => {
  it("survives summary compaction in the transcript", async () => {
    const hooks = new HookRegistry();
    hooks.on("PreCompact", async () => ({
      kind: "add-context" as const,
      content: "keep the auth design discussion",
    }));
    const agent = new Agent({
      model: echo,
      tools: new ToolRegistry(),
      session: session(),
      hooks,
      cwd: "/tmp",
    });
    for (let i = 0; i < 6; i++) {
      agent.session.appendMessage("user", [{ type: "text", text: `m${i}` }]);
    }
    await agent.compactWithSummary(2, async () => "summary of older turns");

    const texts = agent.session.messages.flatMap((m) =>
      m.content
        .filter((b) => b.type === "text")
        .map((b) => (b.type === "text" ? b.text : "")),
    );
    expect(texts.some((t) => t.includes("keep the auth design discussion"))).toBe(
      true,
    );
    expect(texts.some((t) => t.includes("[hook-context:PreCompact]"))).toBe(
      true,
    );
  });

  it("fires PreCompact on compactWithBudget", async () => {
    const seen: string[] = [];
    const hooks = new HookRegistry();
    hooks.on("PreCompact", async () => {
      seen.push("PreCompact");
      return { kind: "continue" as const };
    });
    hooks.on("PostCompact", async () => {
      seen.push("PostCompact");
      return { kind: "continue" as const };
    });
    const agent = new Agent({
      model: echo,
      tools: new ToolRegistry(),
      session: session(),
      hooks,
      cwd: "/tmp",
    });
    // Large messages so token budget compact drops something.
    for (let i = 0; i < 20; i++) {
      agent.session.appendMessage("user", [
        { type: "text", text: `blob-${i}-` + "x".repeat(2000) },
      ]);
    }
    const r = await agent.compactWithBudget(500);
    expect(r.droppedCount).toBeGreaterThan(0);
    expect(seen).toEqual(["PreCompact", "PostCompact"]);
  });
});

describe("UserPromptSubmit add-context", () => {
  it("appends durable hook context after the user prompt", async () => {
    const hooks = new HookRegistry();
    hooks.on("UserPromptSubmit", async () => ({
      kind: "add-context" as const,
      content: "remember workspace is read-only today",
    }));
    const seen: string[] = [];
    const model: ModelAdapter = {
      async complete(input) {
        for (const m of input.messages) {
          if (m.role !== "user") continue;
          for (const b of m.content) {
            if (b.type === "text") seen.push(b.text);
          }
        }
        return {
          content: [{ type: "text", text: "ok" }],
          stopReason: "end_turn",
        };
      },
    };
    const agent = new Agent({
      model,
      tools: new ToolRegistry(),
      session: session(),
      hooks,
      cwd: "/tmp",
    });
    await agent.run("hello");
    expect(seen.some((t) => t === "hello")).toBe(true);
    expect(
      seen.some((t) => t.includes("remember workspace is read-only today")),
    ).toBe(true);
  });
});

describe("transcript UI filtering", () => {
  it("hides hook-context, retained, and summary blocks from UI rows", () => {
    const hook = renderHookContext("SessionStart", "project rules");
    const messages = [
      {
        role: "user" as const,
        content: [{ type: "text" as const, text: "human ask" }],
      },
      {
        role: "user" as const,
        content: [{ type: "text" as const, text: hook }],
      },
      {
        role: "user" as const,
        content: [
          {
            type: "text" as const,
            text: "RETAINED CONTEXT (survives compaction):\n- [fact] secret",
          },
        ],
      },
      {
        role: "user" as const,
        content: [
          {
            type: "text" as const,
            text: "The following earlier context was summarized away:\nolder turns",
          },
        ],
      },
    ];
    expect(isEphemeralUserMessage(messages[1]!)).toBe(true);
    expect(isEphemeralUserMessage(messages[3]!)).toBe(true);
    const ui = messagesToUiTranscript(messages);
    expect(ui.map((r) => r.text)).toEqual(["human ask"]);
  });
});

describe("startup hook lifecycle", () => {
  it("re-fires Setup/SessionStart after newSession()", async () => {
    const seen: string[] = [];
    const hooks = new HookRegistry();
    hooks.on("Setup", async () => {
      seen.push("Setup");
      return { kind: "add-context" as const, content: "setup-v" };
    });
    hooks.on("SessionStart", async () => {
      seen.push("SessionStart");
      return { kind: "continue" as const };
    });
    const agent = new Agent({
      model: echo,
      tools: new ToolRegistry(),
      session: session(),
      hooks,
      cwd: "/tmp",
    });
    await agent.run("first");
    expect(seen).toEqual(["Setup", "SessionStart"]);
    agent.newSession();
    await agent.run("second");
    expect(seen).toEqual([
      "Setup",
      "SessionStart",
      "Setup",
      "SessionStart",
    ]);
  });

  it("retries Setup after a block", async () => {
    let setupCalls = 0;
    const hooks = new HookRegistry();
    hooks.on("Setup", async () => {
      setupCalls += 1;
      if (setupCalls === 1) {
        return { kind: "block" as const, reason: "not ready" };
      }
      return { kind: "continue" as const };
    });
    hooks.on("SessionStart", async () => ({ kind: "continue" as const }));
    const agent = new Agent({
      model: echo,
      tools: new ToolRegistry(),
      session: session(),
      hooks,
      cwd: "/tmp",
    });
    const first = await agent.run("a");
    expect(first.stopReason).toBe("aborted");
    expect(setupCalls).toBe(1);
    const second = await agent.run("b");
    expect(second.stopReason).toBe("end_turn");
    expect(setupCalls).toBe(2);
  });

  it("does not fire Setup/SessionStart when resuming a non-empty transcript", async () => {
    const seen: string[] = [];
    const hooks = new HookRegistry();
    hooks.on("Setup", async () => {
      seen.push("Setup");
      return { kind: "continue" as const };
    });
    hooks.on("SessionStart", async () => {
      seen.push("SessionStart");
      return { kind: "continue" as const };
    });
    const s = session();
    s.appendMessage("user", [{ type: "text", text: "prior human" }]);
    const agent = new Agent({
      model: echo,
      tools: new ToolRegistry(),
      session: s,
      hooks,
      cwd: "/tmp",
    });
    await agent.run("follow-up");
    expect(seen).toEqual([]);
  });
});

describe("PreCompact / PostCompact pairing", () => {
  it("skips PreCompact on summary no-op", async () => {
    const seen: string[] = [];
    const hooks = new HookRegistry();
    hooks.on("PreCompact", async () => {
      seen.push("PreCompact");
      return { kind: "continue" as const };
    });
    const agent = new Agent({
      model: echo,
      tools: new ToolRegistry(),
      session: session(),
      hooks,
      cwd: "/tmp",
    });
    agent.session.appendMessage("user", [{ type: "text", text: "only" }]);
    await agent.compactWithSummary(10, async () => "unused");
    expect(seen).toEqual([]);
  });

  it("fires PostCompact when summary is refused after PreCompact", async () => {
    const seen: string[] = [];
    const hooks = new HookRegistry();
    hooks.on("PreCompact", async () => {
      seen.push("PreCompact");
      return { kind: "continue" as const };
    });
    hooks.on("PostCompact", async () => {
      seen.push("PostCompact");
      return { kind: "continue" as const };
    });
    const agent = new Agent({
      model: echo,
      tools: new ToolRegistry(),
      session: session(),
      hooks,
      cwd: "/tmp",
    });
    for (let i = 0; i < 6; i++) {
      agent.session.appendMessage("user", [{ type: "text", text: `m${i}` }]);
    }
    await expect(
      agent.compactWithSummary(2, async () => ""),
    ).rejects.toThrow(/empty summary/);
    expect(seen).toEqual(["PreCompact", "PostCompact"]);
  });

  it("fires PreCompact on compact()", async () => {
    const seen: string[] = [];
    const hooks = new HookRegistry();
    hooks.on("PreCompact", async () => {
      seen.push("PreCompact");
      return { kind: "continue" as const };
    });
    hooks.on("PostCompact", async () => {
      seen.push("PostCompact");
      return { kind: "continue" as const };
    });
    const agent = new Agent({
      model: echo,
      tools: new ToolRegistry(),
      session: session(),
      hooks,
      cwd: "/tmp",
    });
    for (let i = 0; i < 6; i++) {
      agent.session.appendMessage("user", [{ type: "text", text: `m${i}` }]);
    }
    await agent.compact(2);
    expect(seen).toEqual(["PreCompact", "PostCompact"]);
  });
});

describe("retained resume snapshot", () => {
  it("restores retained fragments from session metadata", () => {
    const s = session();
    const agent1 = new Agent({
      model: echo,
      tools: new ToolRegistry(),
      session: s,
      hooks: new HookRegistry(),
      cwd: "/tmp",
    });
    agent1.retainContext({ text: "prefer jose for JWT", kind: "fact" });
    expect(s.metadata.retainedContext?.length).toBe(1);

    const agent2 = new Agent({
      model: echo,
      tools: new ToolRegistry(),
      session: s,
      hooks: new HookRegistry(),
      cwd: "/tmp",
    });
    expect(agent2.listRetainedContext().map((f) => f.text)).toEqual([
      "prefer jose for JWT",
    ]);
  });
});

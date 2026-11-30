/**
 * F9.3.2 tests — `Team.runOnce()` with topological
 * order on `dependsOn`.
 *
 * Covers:
 * 1. Single agent runs.
 * 2. Two agents in a chain (B depends on A).
 * 3. Three agents in a fan-out (B and C depend on A).
 * 4. The topological order preserves the input
 *    order for ties.
 * 5. Upstream agents' final text is included in
 *    the downstream agent's prompt.
 * 6. `${input}` is substituted in each agent's
 *    objective.
 * 7. `TeamResult` carries per-agent results in
 *    execution order.
 * 8. Missing dependency throws.
 * 9. Cycle throws.
 * 10. Per-agent failure → `status: "failed"`,
 *     error message included.
 */

import { describe, expect, it } from "vitest";

import {
  Team,
  type AgentSpec,
  type ModelAdapter,
  type ModelResponse,
  type TeamConfig,
} from "../src/index.js";

// ---------------------------------------------------------------------------
// Test helpers
// ---------------------------------------------------------------------------

/** A scripted model that returns one response per
 *  call (in order). Each call's `input` is captured
 *  for inspection. */
function scriptedModel(responses: ReadonlyArray<string>): {
  model: ModelAdapter;
  captured: Array<{ systemPrompt: string; userText: string }>;
} {
  const captured: Array<{ systemPrompt: string; userText: string }> = [];
  let i = 0;
  return {
    captured,
    model: {
      async complete(input): Promise<ModelResponse> {
        // Capture the system prompt (first message)
        // and the user text (last message).
        const systemMsg = input.messages.find((m) => m.role === "system");
        const sysText = systemMsg?.content[0];
        const systemPrompt =
          sysText && sysText.type === "text" ? sysText.text : "";
        const lastUser = [...input.messages].reverse().find((m) => m.role === "user");
        const userBlock = lastUser?.content[0];
        const userText =
          userBlock && userBlock.type === "text" ? userBlock.text : "";
        captured.push({ systemPrompt, userText });
        const r = responses[i++];
        if (r === undefined) {
          throw new Error(`scriptedModel: exhausted (call #${i})`);
        }
        return {
          content: [{ type: "text", text: r }],
          stopReason: "end_turn",
        };
      },
    },
  };
}

function teamConfig(agents: ReadonlyArray<AgentSpec>, name = "t"): TeamConfig {
  return { name, agents };
}

// ---------------------------------------------------------------------------
// 1. Single agent
// ---------------------------------------------------------------------------

describe("Team.runOnce — single agent", () => {
  it("dispatches peer://-hosted agents through peerExecutor (D4)", async () => {
    const { model } = scriptedModel(["local result"]);
    const calls: Array<{ id: string; host: string | undefined; prompt: string }> = [];
    const team = new Team({
      model,
      config: teamConfig([
        { id: "local", role: "explore", objective: "local task", dependsOn: [] },
        {
          id: "peer",
          role: "worker",
          objective: "peer task",
          dependsOn: [],
          host: "peer://p1",
        },
      ]),
      peerExecutor: async (spec, prompt) => {
        calls.push({ id: spec.id, host: spec.host, prompt });
        return "peer result";
      },
    });
    const result = await team.runOnce();
    expect(result.status).toBe("completed");
    // The peer agent never touched the local model; the local one did.
    expect(calls).toEqual([
      { id: "peer", host: "peer://p1", prompt: "peer task" },
    ]);
    expect(result.agents.find((a) => a.id === "peer")?.finalText).toBe(
      "peer result",
    );
    expect(result.agents.find((a) => a.id === "local")?.finalText).toBe(
      "local result",
    );
  });

  it("fails clearly when a peer host has no peerExecutor (D4)", async () => {
    const { model } = scriptedModel(["unused"]);
    const team = new Team({
      model,
      config: teamConfig([
        {
          id: "a",
          role: "worker",
          objective: "x",
          dependsOn: [],
          host: "peer://p1",
        },
      ]),
    });
    const result = await team.runOnce();
    expect(result.status).toBe("failed");
    expect(result.error).toContain("requires TeamOptions.peerExecutor");
  });

  it("defaults the system prompt to the assembled AGENTS.md + guidance (Phase G)", async () => {
    const { model, captured } = scriptedModel(["ok"]);
    const team = new Team({
      model,
      config: teamConfig([
        { id: "a", role: "explore", objective: "do it", dependsOn: [] },
      ]),
    });
    const result = await team.runOnce();
    expect(result.status).toBe("completed");
    // No spec.systemPrompt → the runner wires the default assembly,
    // which includes the repo's own AGENTS.md (discovery) + terminal
    // guidance.
    expect(captured[0]?.systemPrompt).toContain("AGENTS.md");
    expect(captured[0]?.systemPrompt).toContain("inferred_idle");
  });

  it("runs the agent and returns its final text", async () => {
    const { model, captured } = scriptedModel(["hello world"]);
    const team = new Team({
      config: teamConfig([
        {
          id: "a",
          role: "explore",
          systemPrompt: "sp",
          objective: "say hi",
          dependsOn: [],
        },
      ]),
      model,
    });
    const result = await team.runOnce();
    expect(result.status).toBe("completed");
    expect(result.agents).toHaveLength(1);
    expect(result.agents[0]?.id).toBe("a");
    expect(result.agents[0]?.finalText).toBe("hello world");
    // The agent's system prompt was used.
    expect(captured[0]?.systemPrompt).toBe("sp");
    // The agent's objective was used as the user prompt.
    expect(captured[0]?.userText).toBe("say hi");
  });
});

// ---------------------------------------------------------------------------
// 2. Two agents in a chain
// ---------------------------------------------------------------------------

describe("Team.runOnce — chain", () => {
  it("runs A first, then B with A's text in context", async () => {
    const { model, captured } = scriptedModel(["A result", "B result"]);
    const team = new Team({
      config: teamConfig([
        {
          id: "a",
          role: "explore",
          systemPrompt: "sp-a",
          objective: "do A",
          dependsOn: [],
        },
        {
          id: "b",
          role: "review",
          systemPrompt: "sp-b",
          objective: "do B",
          dependsOn: ["a"],
        },
      ]),
      model,
    });
    const result = await team.runOnce();
    expect(result.status).toBe("completed");
    expect(result.agents.map((a) => a.id)).toEqual(["a", "b"]);
    expect(result.agents[0]?.finalText).toBe("A result");
    expect(result.agents[1]?.finalText).toBe("B result");
    // B's user prompt includes A's final text.
    expect(captured[1]?.userText).toContain("do B");
    expect(captured[1]?.userText).toContain("[a]: A result");
  });
});

// ---------------------------------------------------------------------------
// 3. Three agents in a fan-out
// ---------------------------------------------------------------------------

describe("Team.runOnce — fan-out", () => {
  it("A runs first; B and C run after, in input order", async () => {
    const { model } = scriptedModel(["A", "B", "C"]);
    const team = new Team({
      config: teamConfig([
        { id: "a", role: "r", systemPrompt: "sp", objective: "o", dependsOn: [] },
        { id: "b", role: "r", systemPrompt: "sp", objective: "o", dependsOn: ["a"] },
        { id: "c", role: "r", systemPrompt: "sp", objective: "o", dependsOn: ["a"] },
      ]),
      model,
    });
    const result = await team.runOnce();
    expect(result.agents.map((a) => a.id)).toEqual(["a", "b", "c"]);
  });
});

// ---------------------------------------------------------------------------
// 6. ${input} substitution
// ---------------------------------------------------------------------------

describe("Team.runOnce — ${input} substitution", () => {
  it("substitutes the team-level input in each agent's objective", async () => {
    const { model, captured } = scriptedModel(["done"]);
    const team = new Team({
      config: teamConfig([
        {
          id: "a",
          role: "r",
          systemPrompt: "sp",
          objective: "process ${input}",
          dependsOn: [],
        },
      ]),
      model,
      input: "FILE.txt",
    });
    await team.runOnce();
    expect(captured[0]?.userText).toBe("process FILE.txt");
  });
});

// ---------------------------------------------------------------------------
// 7. TeamResult shape
// ---------------------------------------------------------------------------

describe("TeamResult", () => {
  it("carries per-agent results in execution order with durationMs", async () => {
    const { model } = scriptedModel(["x", "y"]);
    const team = new Team({
      config: teamConfig([
        { id: "a", role: "r", systemPrompt: "sp", objective: "o", dependsOn: [] },
        { id: "b", role: "r", systemPrompt: "sp", objective: "o", dependsOn: ["a"] },
      ]),
      model,
    });
    const result = await team.runOnce();
    expect(result.teamName).toBe("t");
    expect(result.status).toBe("completed");
    expect(result.agents).toHaveLength(2);
    expect(result.agents[0]?.durationMs).toBeGreaterThanOrEqual(0);
    expect(result.agents[1]?.durationMs).toBeGreaterThanOrEqual(0);
  });
});

// ---------------------------------------------------------------------------
// 8. Missing dependency
// ---------------------------------------------------------------------------

describe("Team.runOnce — missing dependency", () => {
  it("throws when an agent references a non-existent ID", async () => {
    const { model } = scriptedModel(["x"]);
    const team = new Team({
      config: teamConfig([
        {
          id: "a",
          role: "r",
          systemPrompt: "sp",
          objective: "o",
          dependsOn: ["nonexistent"],
        },
      ]),
      model,
    });
    await expect(team.runOnce()).rejects.toThrow(
      /depends on nonexistent, but nonexistent is not in the team/,
    );
  });
});

// ---------------------------------------------------------------------------
// 9. Cycle
// ---------------------------------------------------------------------------

describe("Team.runOnce — cycle", () => {
  it("throws on a cycle (A → B → A)", async () => {
    const { model } = scriptedModel(["x", "y"]);
    const team = new Team({
      config: teamConfig([
        { id: "a", role: "r", systemPrompt: "sp", objective: "o", dependsOn: ["b"] },
        { id: "b", role: "r", systemPrompt: "sp", objective: "o", dependsOn: ["a"] },
      ]),
      model,
    });
    await expect(team.runOnce()).rejects.toThrow(/cycle/);
  });
});

// ---------------------------------------------------------------------------
// 10. Per-agent failure
// ---------------------------------------------------------------------------

describe("Team.runOnce — per-agent failure", () => {
  it("returns status='failed' when an agent's run aborts", async () => {
    let i = 0;
    const failingModel: ModelAdapter = {
      async complete(): Promise<ModelResponse> {
        i++;
        if (i === 2) throw new Error("model broke");
        return {
          content: [{ type: "text", text: "ok" }],
          stopReason: "end_turn",
        };
      },
    };
    const team = new Team({
      config: teamConfig([
        { id: "a", role: "r", systemPrompt: "sp", objective: "o", dependsOn: [] },
        { id: "b", role: "r", systemPrompt: "sp", objective: "o", dependsOn: ["a"] },
      ]),
      model: failingModel,
    });
    const result = await team.runOnce();
    expect(result.status).toBe("failed");
    expect(result.error).toMatch(/agent b aborted/);
    // A's result is present, and B's (failed) output is now
    // recorded too — the error text is useful context.
    expect(result.agents.map((a) => a.id)).toEqual(["a", "b"]);
    expect(result.agents[0]?.finalText).toBe("ok");
    expect(result.agents[1]?.stopReason).toBe("aborted");
  });
});

describe("Team.runOnce — R4.8 parallel DAG", () => {
  it("runs diamond mid-tier (B∥C) concurrently", async () => {
    let inFlight = 0;
    let maxInFlight = 0;
    const model: ModelAdapter = {
      async complete(input): Promise<ModelResponse> {
        inFlight++;
        maxInFlight = Math.max(maxInFlight, inFlight);
        await new Promise((r) => setTimeout(r, 40));
        inFlight--;
        const lastUser = [...input.messages]
          .reverse()
          .find((m) => m.role === "user");
        const block = lastUser?.content[0];
        const text =
          block && block.type === "text" ? block.text.slice(0, 20) : "ok";
        return {
          content: [{ type: "text", text }],
          stopReason: "end_turn",
        };
      },
    };
    const team = new Team({
      config: teamConfig([
        {
          id: "a",
          role: "r",
          systemPrompt: "sp",
          objective: "root",
          dependsOn: [],
        },
        {
          id: "b",
          role: "r",
          systemPrompt: "sp",
          objective: "left",
          dependsOn: ["a"],
        },
        {
          id: "c",
          role: "r",
          systemPrompt: "sp",
          objective: "right",
          dependsOn: ["a"],
        },
        {
          id: "d",
          role: "r",
          systemPrompt: "sp",
          objective: "merge",
          dependsOn: ["b", "c"],
        },
      ]),
      model,
      parallel: true,
    });
    const result = await team.runOnce();
    expect(result.status).toBe("completed");
    expect(result.agents).toHaveLength(4);
    expect(maxInFlight).toBeGreaterThanOrEqual(2);
  });

  it("retries a failed agent when maxRetries > 0", async () => {
    let calls = 0;
    const model: ModelAdapter = {
      async complete(): Promise<ModelResponse> {
        calls++;
        if (calls === 1) throw new Error("transient");
        return {
          content: [{ type: "text", text: "recovered" }],
          stopReason: "end_turn",
        };
      },
    };
    const team = new Team({
      config: teamConfig([
        {
          id: "solo",
          role: "r",
          systemPrompt: "sp",
          objective: "o",
          dependsOn: [],
        },
      ]),
      model,
      maxRetries: 1,
    });
    const result = await team.runOnce();
    expect(result.status).toBe("completed");
    expect(result.agents[0]?.finalText).toBe("recovered");
    expect(calls).toBe(2);
  });

  it("records onAgentFinish and agent row when run throws", async () => {
    const finished: string[] = [];
    const model: ModelAdapter = {
      async complete(): Promise<ModelResponse> {
        throw new Error("hard fail");
      },
    };
    const team = new Team({
      config: teamConfig([
        {
          id: "solo",
          role: "r",
          systemPrompt: "sp",
          objective: "o",
          dependsOn: [],
        },
      ]),
      model,
      onAgentFinish({ spec, result }) {
        finished.push(`${spec.id}:${result.stopReason}`);
      },
    });
    const result = await team.runOnce();
    expect(result.status).toBe("failed");
    expect(result.agents).toHaveLength(1);
    expect(result.agents[0]?.id).toBe("solo");
    expect(result.agents[0]?.stopReason).toBe("aborted");
    expect(finished).toEqual(["solo:aborted"]);
  });

  it("does not retry when the team abort signal fires", async () => {
    let calls = 0;
    const ac = new AbortController();
    const model: ModelAdapter = {
      async complete({ signal }): Promise<ModelResponse> {
        calls += 1;
        ac.abort("stop team");
        await new Promise<void>((_resolve, reject) => {
          const onAbort = (): void => {
            reject(new Error("aborted"));
          };
          if (signal?.aborted) onAbort();
          else signal?.addEventListener("abort", onAbort, { once: true });
        });
        return {
          content: [{ type: "text", text: "unreachable" }],
          stopReason: "end_turn",
        };
      },
    };
    const team = new Team({
      config: teamConfig([
        {
          id: "solo",
          role: "r",
          systemPrompt: "sp",
          objective: "o",
          dependsOn: [],
        },
      ]),
      model,
      maxRetries: 3,
      signal: ac.signal,
    });
    const result = await team.runOnce();
    expect(result.status).toBe("failed");
    expect(result.error).toMatch(/team aborted/);
    expect(calls).toBe(1);
  });
});

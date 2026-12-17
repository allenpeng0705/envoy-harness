/**
 * Hard-brake hardening: cost rollup abort, brake classification,
 * deadline honesty, SIGINT helper, compact ceiling projection.
 */
import { describe, expect, it } from "vitest";
import { z } from "zod";

import {
  Agent,
  CostTracker,
  InMemorySession,
  ToolRegistry,
  newSessionId,
  makeTaskTool,
  createExternalWorkerSubmitter,
  createExternalAgentWorker,
  FakeExternalWorkerTransport,
  DEADLINE_NOT_ENFORCED_MESSAGE,
} from "../src/index.js";
import { classifyBrake } from "../src/agent/brake.js";
import { withSigintAbort } from "../src/cli/run/wire-sigint-abort.js";
import { FakeModel } from "./fixtures/fake-model.js";
import type { MeshSubmitter, SubagentResult } from "../src/subagent/types.js";
import { textToolOutput } from "../src/tools/contract.js";

function session() {
  return new InMemorySession(newSessionId(), {
    cwd: "/tmp",
    permissionMode: "read-only",
    startedAt: new Date().toISOString(),
  });
}

function okChild(costUsd: number): SubagentResult {
  return {
    status: "completed",
    content: [{ type: "text", text: "done" }],
    workerPeerId: "local",
    workerRuntime: "envoy-harness",
    costUsd,
    durationMs: 1,
    verdict: { kind: "pass", score: 1, confidence: "high" },
    signature: "",
  };
}

describe("classifyBrake", () => {
  it("maps cost / cancel / work_budget", () => {
    expect(classifyBrake("max-cost-usd exceeded: $1 > $0.5").kind).toBe(
      "max_cost",
    );
    expect(classifyBrake("SIGINT: user cancel").kind).toBe("user_cancel");
    expect(classifyBrake("session cancelled").kind).toBe("user_cancel");
    expect(classifyBrake("work_budget exhausted").kind).toBe("work_budget");
    expect(classifyBrake("something else").kind).toBe("other");
  });
});

describe("sub-agent cost exceeds parent ceiling", () => {
  it("aborts parent after tools with brake max_cost", async () => {
    const submitter: MeshSubmitter = {
      enforcesDeadline: true,
      async submit() {
        // Actual spend can exceed the child's declared ceiling when the
        // submitter is a fake/hermetic stub (production children self-cap).
        return okChild(0.05);
      },
    };
    const model = new FakeModel([
      {
        content: [
          {
            type: "tool_call",
            id: "1",
            name: "task",
            args: {
              objective: "burn",
              capability_tag: "research",
              // Ceiling fits parent remaining so pre-admit allows spawn;
              // actual rollup (0.05) then trips the hard abort.
              cost_ceiling_usd: 0.015,
              deadline_ms: 1000,
            },
          },
        ],
        stopReason: "tool_use",
      },
      {
        content: [{ type: "text", text: "should not run" }],
        stopReason: "end_turn",
      },
    ]);
    const tools = new ToolRegistry();
    const agent = new Agent({
      model,
      tools,
      session: session(),
      maxCostUsd: 0.02,
      meshSubmitter: submitter,
    });
    // mesh registers task; ensure present
    expect(agent.tools.has("task")).toBe(true);

    const result = await agent.run("spawn");
    expect(result.stopReason).toBe("aborted");
    expect(result.brake?.kind).toBe("max_cost");
    expect(result.metrics.costUsd).toBeGreaterThan(0.02);
    expect(
      result.content.some(
        (b) => b.type === "text" && b.text.includes("max-cost-usd"),
      ),
    ).toBe(true);
    // Second scripted model call must not have run.
    expect(model.calls.length).toBe(1);
  });
});

describe("deadline honesty", () => {
  it("refuses task when submitter declares enforcesDeadline false", async () => {
    const worker = createExternalAgentWorker({
      id: "acp:fake",
      kind: "acp",
      transport: new FakeExternalWorkerTransport("x"),
    });
    const submitter = createExternalWorkerSubmitter(worker);
    expect(submitter.enforcesDeadline).toBe(false);
    const tool = makeTaskTool({ submitter });
    const res = await tool.execute(
      {
        objective: "x",
        capability_tag: "research",
        cost_ceiling_usd: 1,
        deadline_ms: 1000,
      },
      {
        cwd: "/tmp",
        session: { id: "s" },
        abortSignal: new AbortController().signal,
      } as never,
    );
    expect(res.isError).toBe(true);
    expect(String(res.content)).toBe(DEADLINE_NOT_ENFORCED_MESSAGE);
  });
});

describe("CostTracker.projectAddUsage", () => {
  it("projects without mutating", () => {
    const t = new CostTracker({ model: "gpt-4o" });
    t.addUsage({ inputTokens: 1000, outputTokens: 0 });
    const before = t.total().costUsd;
    const projected = t.projectAddUsage({
      inputTokens: 1000,
      outputTokens: 0,
    });
    expect(projected.costUsd).toBeGreaterThan(before);
    expect(t.total().costUsd).toBe(before);
  });
});

describe("parent pre-admit of child ceilings", () => {
  it("refuses a task whose ceiling would exceed remaining parent budget", async () => {
    const submitter: MeshSubmitter = {
      enforcesDeadline: true,
      async submit() {
        return okChild(0.01);
      },
    };
    const model = new FakeModel([
      {
        content: [
          {
            type: "tool_call",
            id: "1",
            name: "task",
            args: {
              objective: "burn",
              capability_tag: "research",
              cost_ceiling_usd: 1,
              deadline_ms: 1000,
            },
          },
        ],
        stopReason: "tool_use",
      },
      {
        content: [{ type: "text", text: "after refuse" }],
        stopReason: "end_turn",
      },
    ]);
    const tools = new ToolRegistry();
    const agent = new Agent({
      model,
      tools,
      session: session(),
      maxCostUsd: 0.5,
      meshSubmitter: submitter,
    });
    // Seed parent spend so remaining < child ceiling.
    agent.costTracker.addSubagentCost(0.2);
    const result = await agent.run("spawn");
    // Tool refused via pre-admit; loop continues to second model call.
    expect(result.stopReason).toBe("end_turn");
    const toolMsg = result.messages.find((m) => m.role === "tool");
    const text = JSON.stringify(toolMsg?.content ?? "");
    expect(text).toMatch(/pre-admit refuse/);
  });
});

describe("withSigintAbort", () => {
  it("prefers cancelTurn over abort on SIGINT", async () => {
    const cancelled: unknown[] = [];
    const aborted: unknown[] = [];
    const agent = {
      cancelTurn(reason?: unknown) {
        cancelled.push(reason);
      },
      abort(reason?: unknown) {
        aborted.push(reason);
      },
    };
    const p = withSigintAbort(agent, async () => {
      process.emit("SIGINT");
      await new Promise((r) => setTimeout(r, 10));
      return "ok";
    });
    await expect(p).resolves.toBe("ok");
    expect(cancelled.some((r) => String(r).includes("SIGINT"))).toBe(true);
    expect(aborted).toHaveLength(0);
  });
});

describe("cancelTurn does not dispose the agent", () => {
  it("allows a subsequent run after turn cancel", async () => {
    const model = new FakeModel([
      {
        content: [
          {
            type: "tool_call",
            id: "1",
            name: "slow",
            args: {},
          },
        ],
        stopReason: "tool_use",
      },
      {
        content: [{ type: "text", text: "second turn ok" }],
        stopReason: "end_turn",
      },
    ]);
    const tools = new ToolRegistry();
    tools.register({
      name: "slow",
      description: "slow",
      parameters: z.object({}),
      output: textToolOutput,
      async execute(_args, ctx) {
        await new Promise<void>((resolve, reject) => {
          const t = setTimeout(resolve, 5000);
          ctx.abortSignal.addEventListener("abort", () => {
            clearTimeout(t);
            reject(new Error("aborted"));
          });
        }).catch(() => undefined);
        return { content: "done" };
      },
    });
    const agent = new Agent({
      model,
      tools,
      session: session(),
    });
    const runP = agent.run("go");
    await new Promise((r) => setTimeout(r, 20));
    agent.cancelTurn("SIGINT: user cancel");
    const first = await runP;
    expect(first.stopReason).toBe("aborted");
    expect(first.brake?.kind).toBe("user_cancel");

    const second = await agent.run("again");
    expect(second.stopReason).toBe("end_turn");
    expect(
      second.content.some(
        (b) => b.type === "text" && b.text.includes("second turn ok"),
      ),
    ).toBe(true);
  });
});

describe("registry routes deadline honesty", () => {
  it("refuses when preferred provider cannot enforce deadline", async () => {
    const { SubagentProviderRegistry } = await import("../src/index.js");
    const registry = new SubagentProviderRegistry();
    registry.register({
      id: "local",
      kind: "local",
      submitter: {
        enforcesDeadline: true,
        async submit() {
          return okChild(0);
        },
      },
    });
    const worker = createExternalAgentWorker({
      id: "acp:fake",
      kind: "acp",
      transport: new FakeExternalWorkerTransport("x"),
    });
    registry.register({
      id: "acp:fake",
      kind: "external",
      submitter: createExternalWorkerSubmitter(worker),
    });
    const tool = makeTaskTool({ submitter: registry });
    const res = await tool.execute(
      {
        objective: "x",
        capability_tag: "research",
        cost_ceiling_usd: 1,
        deadline_ms: 1000,
        preferred_provider_id: "acp:fake",
      },
      {
        cwd: "/tmp",
        session: { id: "s" },
        abortSignal: new AbortController().signal,
      } as never,
    );
    expect(res.isError).toBe(true);
    expect(String(res.content)).toBe(DEADLINE_NOT_ENFORCED_MESSAGE);
  });
});

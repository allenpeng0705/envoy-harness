/**
 * Wave 11.1–11.4 — inject, sponsor, soft physiology, subtraction suite.
 */
import { describe, expect, it } from "vitest";
import { z } from "zod";

import {
  Agent,
  InMemorySession,
  ToolRegistry,
  newSessionId,
  OBJECTIVE_ENERGY_BIRTH,
  OBJECTIVE_ENERGY_EPSILON,
} from "../src/index.js";
import { buildGoalsFragment } from "../src/goal/inject.js";
import {
  applySoftGoalPhysiology,
  pickPrimaryObjective,
} from "../src/goal/loop-hooks.js";
import {
  debitSponsor,
  mitosisWarning,
  refundSponsor,
  spawnEnergyCost,
} from "../src/goal/sponsor.js";
import { createGoalStore } from "../src/goal/store.js";
import { makeGoalTools } from "../src/goal/tools.js";
import { assembleTurnContext } from "../src/context/turn-context.js";
import { makeTaskTool } from "../src/subagent/tools.js";
import type { MeshSubmitter, SubagentResult } from "../src/subagent/types.js";
import { FakeModel } from "./fixtures/fake-model.js";
import { textToolOutput } from "../src/tools/contract.js";

function okResult(text: string): SubagentResult {
  return {
    status: "completed",
    content: [{ type: "text", text }],
    workerPeerId: "local",
    workerRuntime: "envoy-harness",
    costUsd: 0.01,
    durationMs: 1,
    verdict: { kind: "pass", score: 1, confidence: "high" },
    signature: "test",
  };
}

function agentOpts(model: FakeModel, enableGoals: boolean) {
  return {
    model,
    tools: new ToolRegistry(),
    session: new InMemorySession(newSessionId(), {
      cwd: "/tmp",
      permissionMode: "read-only" as const,
      startedAt: new Date().toISOString(),
    }),
    enableGoals,
  };
}

describe("Wave 11.1 physiology emit", () => {
  it("emits goal_physiology on debit/recharge/quiesce", async () => {
    const store = createGoalStore();
    const events: Array<{ phase: string; energy: number }> = [];
    const byName = new Map(
      makeGoalTools({
        store,
        emit: (e) => {
          events.push({ phase: e.phase, energy: e.energy });
        },
      }).map((t) => [t.name, t]),
    );
    const ctx = {
      cwd: "/tmp",
      session: { id: "t" },
    } as Parameters<NonNullable<ReturnType<typeof makeGoalTools>[number]>["execute"]>[1];

    await byName.get("create_goal")!.execute(
      { title: "Ship", still_wanted_if_parent_gone: true },
      ctx,
    );
    const id = store.list()[0]!.id;
    await byName.get("goal_debit")!.execute(
      { id, cost: OBJECTIVE_ENERGY_EPSILON },
      ctx,
    );
    await byName.get("goal_recharge")!.execute(
      { id, relevance: "LOW", fact_summary: "new fact" },
      ctx,
    );
    await byName.get("goal_quiesce")!.execute({ id, reason: "completion" }, ctx);

    expect(events.map((e) => e.phase)).toEqual([
      "create",
      "debit",
      "recharge",
      "quiesce",
    ]);
  });
});

describe("Wave 11.2 inject + soft hooks", () => {
  it("buildGoalsFragment includes active Objectives", () => {
    const store = createGoalStore();
    store.create({ title: "Keep directory intact" });
    const frags = buildGoalsFragment(store.list());
    expect(frags).toHaveLength(1);
    const text = frags[0]!.render();
    expect(text).toMatch(/ACTIVE OBJECTIVES/);
    expect(text).toMatch(/Keep directory intact/);
    expect(text).toMatch(/E=5/);
  });

  it("assembleTurnContext injects goals into text", async () => {
    const store = createGoalStore();
    store.create({ title: "Purpose" });
    const ac = new AbortController();
    const assembled = await assembleTurnContext({
      cwd: "/tmp",
      signal: ac.signal,
      goals: store.list(),
    });
    expect(assembled.text).toMatch(/ACTIVE OBJECTIVES/);
    expect(assembled.text).toMatch(/Purpose/);
    expect(assembled.included).toContain("objectives");
  });

  it("soft debit then soft-quiesce on exhaustion", () => {
    const store = createGoalStore();
    const g = store.create({ title: "Near empty", energy: 0 });
    expect(pickPrimaryObjective(store)?.id).toBe(g.id);
    const events: string[] = [];
    const out = applySoftGoalPhysiology({
      store,
      toolNames: ["bash"],
      successfulToolNames: ["bash"],
      emit: (e) => events.push(e.phase),
    });
    expect(out.quiescent).toBe(true);
    expect(store.get(g.id)!.quiescence).toBe("exhaustion");
    expect(events).toContain("quiesce");
    expect(out.hint).toMatch(/soft-quiesced/);
  });

  it("does not soft-debit failed expensive tools", () => {
    const store = createGoalStore();
    const g = store.create({ title: "Intact" });
    const out = applySoftGoalPhysiology({
      store,
      toolNames: ["bash"],
      successfulToolNames: [],
    });
    expect(out.debited).toBeUndefined();
    expect(store.get(g.id)!.energy).toBe(OBJECTIVE_ENERGY_BIRTH);
  });

  it("skips soft debit when orchestration ran this iteration", () => {
    const store = createGoalStore();
    const g = store.create({ title: "Sponsored" });
    const out = applySoftGoalPhysiology({
      store,
      toolNames: ["task", "write"],
      successfulToolNames: ["task", "write"],
    });
    expect(out.debited).toBeUndefined();
    expect(store.get(g.id)!.energy).toBe(OBJECTIVE_ENERGY_BIRTH);
  });

  it("soft LOW recharge after fact tools", () => {
    const store = createGoalStore();
    const g = store.create({ title: "Learn" });
    const out = applySoftGoalPhysiology({
      store,
      toolNames: ["read"],
      successfulToolNames: ["read"],
    });
    expect(out.recharged).toBe(true);
    expect(store.get(g.id)!.energy).toBe(OBJECTIVE_ENERGY_BIRTH + 1);
  });
});

describe("Wave 11.3 task sponsor anti-mitosis", () => {
  it("refuses spawn when sponsor cannot afford Energy", async () => {
    const store = createGoalStore();
    const g = store.create({ title: "Sponsor", energy: 0.05 });
    const submitter: MeshSubmitter = {
      async submit() {
        return okResult("should not run");
      },
    };
    const tool = makeTaskTool({ submitter, goalStore: store });
    const res = await tool.execute(
      {
        objective: "do thing",
        capability_tag: "research",
        cost_ceiling_usd: 1,
        deadline_ms: 1000,
        sponsor_goal_id: g.id,
      },
      {
        cwd: "/tmp",
        session: { id: "s" },
        abortSignal: new AbortController().signal,
      } as never,
    );
    expect(res.isError).toBe(true);
    expect(String(res.content)).toMatch(/cannot afford|below ε|Energy/i);
  });

  it("debits sponsor Energy on successful task admit", async () => {
    const store = createGoalStore();
    const g = store.create({ title: "Sponsor" });
    const submitter: MeshSubmitter = {
      async submit() {
        return okResult("done");
      },
    };
    const phases: string[] = [];
    const tool = makeTaskTool({
      submitter,
      goalStore: store,
      emitGoalPhysiology: (e) => phases.push(e.phase),
    });
    const cost = spawnEnergyCost({ costCeilingUsd: 0.5 });
    const res = await tool.execute(
      {
        objective: "do thing",
        capability_tag: "research",
        cost_ceiling_usd: 0.5,
        deadline_ms: 1000,
        sponsor_goal_id: g.id,
      },
      {
        cwd: "/tmp",
        session: { id: "s" },
        abortSignal: new AbortController().signal,
      } as never,
    );
    expect(res.isError).toBeFalsy();
    expect(store.get(g.id)!.energy).toBe(OBJECTIVE_ENERGY_BIRTH - cost);
    expect(phases).toContain("sponsor");
  });

  it("mitosisWarning when work_budget lacks sponsor amid Objectives", () => {
    const store = createGoalStore();
    store.create({ title: "Active" });
    expect(
      mitosisWarning({
        store,
        sponsorGoalId: undefined,
        workBudget: 3,
      }),
    ).toMatch(/anti-mitosis/);
    expect(debitSponsor(store, undefined, 1)).toEqual({ ok: true });
  });

  it("credits refund after failed post-debit spawn", () => {
    const store = createGoalStore();
    const g = store.create({ title: "Sponsor" });
    const cost = spawnEnergyCost({ costCeilingUsd: 0.5 });
    const paid = debitSponsor(store, g.id, cost);
    expect(paid.ok).toBe(true);
    expect(store.get(g.id)!.energy).toBe(OBJECTIVE_ENERGY_BIRTH - cost);
    refundSponsor(store, g.id, cost);
    expect(store.get(g.id)!.energy).toBe(OBJECTIVE_ENERGY_BIRTH);
  });
});

describe("Wave 11.4 subtraction experiments", () => {
  it("circuit-only agent (no goals) still answers across tool feedback", async () => {
    const model = new FakeModel([
      {
        content: [
          {
            type: "tool_call",
            id: "1",
            name: "bash",
            args: { command: "echo purpose" },
          },
        ],
        stopReason: "tool_use",
      },
      {
        content: [
          {
            type: "text",
            text: "Still pursuing: echoed purpose from the tool.",
          },
        ],
        stopReason: "end_turn",
      },
    ]);
    const agent = new Agent(agentOpts(model, false));
    agent.tools.register({
      name: "bash",
      description: "stub",
      parameters: z.object({ command: z.string() }),
      output: textToolOutput,
      async execute() {
        return { content: "purpose\n" };
      },
    });
    const result = await agent.run("Hold purpose across the tool turn.");
    expect(result.stopReason).toBe("end_turn");
    const text = result.content
      .filter((b): b is { type: "text"; text: string } => b.type === "text")
      .map((b) => b.text)
      .join("");
    expect(text).toMatch(/purpose/i);
    expect(result.lastGoalQuiescence).toBeUndefined();
    expect(agent.goalStore).toBeUndefined();
  });

  it("with goals, scripted quiescence surfaces on AgentResult", async () => {
    const model = new FakeModel([
      {
        content: [{ type: "text", text: "Noted." }],
        stopReason: "end_turn",
      },
    ]);
    const agent = new Agent(agentOpts(model, true));
    const g = agent.createGoal({ title: "Directory integrity" });
    agent.goalStore!.markQuiescent(g.id, {
      reason: "semantic_equilibrium",
      kind: "epistemic_fulfillment",
      note: "enough evidence under scripted Facts",
    });
    const result = await agent.run("Stop when you know enough.");
    expect(result.lastGoalQuiescence?.reason).toBe("semantic_equilibrium");
    expect(result.lastGoalQuiescence?.kind).toBe("epistemic_fulfillment");
    expect(result.lastGoalQuiescence?.goalId).toBe(g.id);
  });
});

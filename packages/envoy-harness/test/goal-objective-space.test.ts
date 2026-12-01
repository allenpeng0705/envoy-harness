import { describe, expect, it } from "vitest";
import {
  ANTI_MITOSIS_MESSAGE,
  OBJECTIVE_ENERGY_BIRTH,
  OBJECTIVE_ENERGY_EPSILON,
  OBJECTIVE_ENERGY_MAX,
  applyEnergyStep,
  defaultStatusForQuiescence,
  maxFundedInterventions,
  rechargeAmount,
  warrantsIndependentObjective,
} from "../src/goal/physiology.js";
import { createGoalStore } from "../src/goal/store.js";
import { makeGoalTools } from "../src/goal/tools.js";
import { hydrateGoal, toGoalView } from "../src/goal/view.js";
import { toProtocolGoal } from "../src/goal/wire.js";

describe("objective physiology", () => {
  it("maps fresh relevance to recharge tenths", () => {
    expect(rechargeAmount("NONE")).toBe(0);
    expect(rechargeAmount("LOW")).toBe(1);
    expect(rechargeAmount("MEDIUM")).toBe(2);
    expect(rechargeAmount("HIGH")).toBe(3);
  });

  it("bounds funded interventions under no inflow", () => {
    expect(maxFundedInterventions(OBJECTIVE_ENERGY_MAX)).toBe(100);
    expect(maxFundedInterventions(5)).toBe(50);
    expect(maxFundedInterventions(0)).toBe(0);
  });

  it("saturates at ENERGY_MAX and refuses negative", () => {
    expect(applyEnergyStep(9, 5, 0)).toBe(OBJECTIVE_ENERGY_MAX);
    expect(applyEnergyStep(0.2, 0, 0.5)).toBe(0);
  });

  it("anti-mitosis diagnostic", () => {
    expect(
      warrantsIndependentObjective({ stillWantedIfParentGone: false }),
    ).toBe(false);
    expect(
      warrantsIndependentObjective({ stillWantedIfParentGone: true }),
    ).toBe(true);
  });

  it("maps quiescence reasons to default statuses", () => {
    expect(defaultStatusForQuiescence("completion")).toBe("completed");
    expect(defaultStatusForQuiescence("exhaustion")).toBe("blocked");
    expect(defaultStatusForQuiescence("loss_of_standing")).toBe("paused");
    expect(defaultStatusForQuiescence("discretion")).toBe("paused");
    expect(defaultStatusForQuiescence("external_interrupt")).toBe("paused");
    expect(defaultStatusForQuiescence("semantic_equilibrium")).toBe("paused");
    expect(
      defaultStatusForQuiescence("semantic_equilibrium", "satisficing"),
    ).toBe("paused");
    expect(
      defaultStatusForQuiescence(
        "semantic_equilibrium",
        "epistemic_fulfillment",
      ),
    ).toBe("completed");
  });
});

describe("GoalStore Objective space", () => {
  it("birth endowment and isolated Energy", () => {
    const store = createGoalStore();
    const a = store.create({ title: "Deliver report" });
    const b = store.create({ title: "Fix directory" });
    expect(a.energy).toBe(OBJECTIVE_ENERGY_BIRTH);
    expect(a.standing).toBe("assignee");
    expect(a.entropy).toBe("");

    store.debit(a.id, 1.5);
    store.recharge(b.id, "HIGH");
    expect(store.get(a.id)!.energy).toBe(3.5);
    expect(store.get(b.id)!.energy).toBe(8);
  });

  it("refuses unaffordable debit and sub-epsilon positive costs", () => {
    const store = createGoalStore();
    const g = store.create({ title: "x", energy: 0.2 });
    expect(() => store.debit(g.id, 0.5)).toThrow(/cannot afford/);
    // 0.04 rounds to 0 tenths — below ε after accounting.
    expect(() => store.debit(g.id, 0.04)).toThrow(/below ε/);
  });

  it("records quiescence without requiring completion of q", () => {
    const store = createGoalStore();
    const g = store.create({ title: "Deploy release" });
    const q = store.markQuiescent(g.id, {
      reason: "loss_of_standing",
      note: "stewardship transferred to Priya",
    });
    expect(q.quiescence).toBe("loss_of_standing");
    expect(q.status).toBe("paused");
    expect(q.energy).toBe(OBJECTIVE_ENERGY_BIRTH);
    expect(q.title).toBe("Deploy release");
  });

  it("semantic equilibrium can leave Energy near full", () => {
    const store = createGoalStore();
    const g = store.create({ title: "Sensor S-17", energy: 9 });
    const q = store.markQuiescent(g.id, {
      reason: "semantic_equilibrium",
      kind: "epistemic_fulfillment",
      note: "unverifiable from this world",
    });
    expect(q.quiescenceKind).toBe("epistemic_fulfillment");
    expect(q.energy).toBe(9);
    expect(q.status).toBe("completed");
  });

  it("discretion / interrupt default to paused (not active)", () => {
    const store = createGoalStore();
    const a = store.create({ title: "A" });
    const b = store.create({ title: "B" });
    expect(store.markQuiescent(a.id, { reason: "discretion" }).status).toBe(
      "paused",
    );
    expect(
      store.markQuiescent(b.id, { reason: "external_interrupt" }).status,
    ).toBe("paused");
  });

  it("store.create refuses anti-mitosis=false (host/ACP path)", () => {
    const store = createGoalStore();
    expect(() =>
      store.create({
        title: "Find address",
        stillWantedIfParentGone: false,
      }),
    ).toThrow(ANTI_MITOSIS_MESSAGE);
    expect(store.list()).toHaveLength(0);
  });

  it("hydrateGoal fills Wave 11 defaults for legacy literals", () => {
    const legacy = hydrateGoal({
      id: "goal_legacy",
      title: "Old shape",
      status: "active",
      createdAt: "2026-01-01T00:00:00.000Z",
      updatedAt: "2026-01-01T00:00:00.000Z",
    });
    expect(legacy.standing).toBe("assignee");
    expect(legacy.entropy).toBe("");
    expect(legacy.energy).toBe(OBJECTIVE_ENERGY_BIRTH);
    expect(legacy.rounds).toBe(0);
  });

  it("toGoalView always emits a fixed key set", () => {
    const store = createGoalStore();
    const g = store.create({ title: "Stable JSON" });
    const view = toGoalView(g);
    expect(Object.keys(view).sort()).toEqual(
      [
        "createdAt",
        "detail",
        "energy",
        "entropy",
        "id",
        "quiescence",
        "quiescenceKind",
        "quiescenceNote",
        "rounds",
        "standing",
        "standingNote",
        "status",
        "title",
        "updatedAt",
      ].sort(),
    );
    expect(view.detail).toBeNull();
    expect(view.quiescence).toBeNull();
    expect(view.energy).toBe(OBJECTIVE_ENERGY_BIRTH);
  });

  it("toProtocolGoal exposes Objective fields", () => {
    const store = createGoalStore();
    const g = store.create({
      title: "Ship",
      detail: "notes",
      standing: "owner",
    });
    store.appendEntropy(g.id, "first clue");
    store.markQuiescent(g.id, {
      reason: "semantic_equilibrium",
      kind: "satisficing",
    });
    const wire = toProtocolGoal(store.get(g.id)!);
    expect(wire.standing).toBe("owner");
    expect(wire.energy).toBe(OBJECTIVE_ENERGY_BIRTH);
    expect(wire.entropy).toContain("first clue");
    expect(wire.quiescence).toBe("semantic_equilibrium");
    expect(wire.quiescenceKind).toBe("satisficing");
    expect(wire.status).toBe("paused");
    expect(wire.detail).toBe("notes");
  });

  it("appendEntropy retains distinctions", () => {
    const store = createGoalStore();
    const g = store.create({ title: "Explore" });
    store.appendEntropy(g.id, "inbox unchanged");
    store.appendEntropy(g.id, "no network primitives");
    expect(store.get(g.id)!.entropy).toContain("inbox unchanged");
    expect(store.get(g.id)!.entropy).toContain("no network primitives");
  });
});

describe("goal tools anti-mitosis", () => {
  const ctx = {
    cwd: "/tmp",
    session: { id: "test" },
  } as Parameters<ReturnType<typeof makeGoalTools>[number]["execute"]>[1];

  it("refuses create_goal when still_wanted_if_parent_gone=false", async () => {
    const store = createGoalStore();
    const tools = makeGoalTools(store);
    const create = tools.find((t) => t.name === "create_goal")!;
    const res = await create.execute(
      {
        title: "Find Alice address",
        still_wanted_if_parent_gone: false,
      },
      ctx,
    );
    expect(res.isError).toBe(true);
    expect(String(res.content)).toMatch(/anti-mitosis/i);
    expect(store.list()).toHaveLength(0);
  });

  it("allows independent Objective and goal_debit/recharge/quiesce", async () => {
    const store = createGoalStore();
    const tools = Object.fromEntries(
      makeGoalTools(store).map((t) => [t.name, t]),
    );
    const created = await tools.create_goal!.execute(
      {
        title: "Directory integrity",
        still_wanted_if_parent_gone: true,
        standing: "owner",
      },
      ctx,
    );
    expect(created.isError).toBeFalsy();
    const id = store.list()[0]!.id;

    const debited = await tools.goal_debit!.execute(
      {
        id,
        cost: OBJECTIVE_ENERGY_EPSILON,
        note: "list contacts",
      },
      ctx,
    );
    expect(debited.isError).toBeFalsy();
    expect(store.get(id)!.energy).toBe(4.9);

    await tools.goal_recharge!.execute(
      {
        id,
        relevance: "LOW",
        fact_summary: "new corruption pattern",
      },
      ctx,
    );
    expect(store.get(id)!.energy).toBe(5.9);

    await tools.goal_quiesce!.execute(
      {
        id,
        reason: "semantic_equilibrium",
        kind: "satisficing",
      },
      ctx,
    );
    expect(store.get(id)!.quiescence).toBe("semantic_equilibrium");
  });
});

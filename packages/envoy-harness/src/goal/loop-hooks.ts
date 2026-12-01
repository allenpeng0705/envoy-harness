/**
 * Wave 11.2 — soft debit / recharge hooks in the agent loop.
 *
 * Soft means: never abort the turn. Unaffordable debit may record
 * exhaustion quiescence; recharge remains advisory unless a fact tool
 * succeeds (then a LOW soft recharge on the primary Objective).
 * Global maxCostUsd / Esc remain the hard brakes.
 */

import { OBJECTIVE_ENERGY_EPSILON } from "./physiology.js";
import type { Goal, GoalStore } from "./store.js";
import type { GoalPhysiologyEmit } from "./tools.js";

/** Tools that count as sponsored interventions (soft debit). */
export const EXPENSIVE_GOAL_TOOLS = new Set([
  "task",
  "workflow",
  "bash",
  "run_code",
  "write",
  "edit",
]);

/** Tools whose success looks like an external Fact (soft LOW recharge). */
export const FACT_GOAL_TOOLS = new Set([
  "bash",
  "read",
  "grep",
  "glob",
  "web_search",
  "web_fetch",
]);

export function pickPrimaryObjective(
  store: GoalStore,
): Goal | undefined {
  const live = store
    .list()
    .filter((g) => g.status === "active" || g.status === "blocked")
    .filter((g) => g.standing !== "none" && g.standing !== "observer");
  return live[0];
}

export interface SoftPhysiologyInput {
  store: GoalStore;
  toolNames: ReadonlyArray<string>;
  /** Successful tool names this iteration (non-error). */
  successfulToolNames: ReadonlyArray<string>;
  emit?: GoalPhysiologyEmit;
}

export interface SoftPhysiologyResult {
  /** Optional session hint for the model (recharge / quiesce). */
  hint?: string;
  debited?: boolean;
  recharged?: boolean;
  quiescent?: boolean;
}

/**
 * After tools run: soft-debit ε once for expensive work; soft-recharge LOW
 * once when a fact tool succeeded and the model did not call goal_recharge.
 */
export function applySoftGoalPhysiology(
  input: SoftPhysiologyInput,
): SoftPhysiologyResult {
  const primary = pickPrimaryObjective(input.store);
  if (primary === undefined) return {};

  const result: SoftPhysiologyResult = {};
  // Soft debit only for successful local expensive tools. Skip when this
  // iteration already ran task/workflow (sponsor path owns orchestration
  // Energy) or an explicit goal_debit.
  const orchestrationThisIter =
    input.toolNames.includes("task") || input.toolNames.includes("workflow");
  const expensiveOk = input.successfulToolNames.some(
    (n) =>
      EXPENSIVE_GOAL_TOOLS.has(n) && n !== "task" && n !== "workflow",
  );
  const modelRecharged = input.toolNames.includes("goal_recharge");
  const modelDebited = input.toolNames.includes("goal_debit");
  const factOk = input.successfulToolNames.some((n) => FACT_GOAL_TOOLS.has(n));

  // Soft debit once per iteration when expensive tools succeeded.
  if (expensiveOk && !modelDebited && !orchestrationThisIter) {
    try {
      const next = input.store.debit(primary.id, OBJECTIVE_ENERGY_EPSILON);
      result.debited = true;
      input.emit?.({
        phase: "debit",
        goalId: next.id,
        energy: next.energy,
        cost: OBJECTIVE_ENERGY_EPSILON,
        detail: "soft_loop",
      });
    } catch {
      const g = input.store.get(primary.id);
      if (
        g !== undefined &&
        g.energy < OBJECTIVE_ENERGY_EPSILON &&
        g.quiescence === undefined
      ) {
        const q = input.store.markQuiescent(g.id, {
          reason: "exhaustion",
          note: "soft_loop: Energy below ε",
        });
        result.quiescent = true;
        input.emit?.({
          phase: "quiesce",
          goalId: q.id,
          energy: q.energy,
          ...(q.quiescence !== undefined ? { quiescence: q.quiescence } : {}),
          detail: "soft_loop_exhaustion",
        });
        result.hint =
          `[system] Objective ${q.id} soft-quiesced (exhaustion): local Energy ` +
          `below ε. Call goal_recharge on fresh Facts, or goal_quiesce with another reason. ` +
          `Session maxCostUsd / Esc remain the hard stop.`;
      }
    }
  }

  if (factOk && !modelRecharged && result.hint === undefined) {
    try {
      const next = input.store.recharge(primary.id, "LOW");
      result.recharged = true;
      input.emit?.({
        phase: "recharge",
        goalId: next.id,
        energy: next.energy,
        relevance: "LOW",
        detail: "soft_loop_fact",
      });
    } catch {
      // Soft: ignore recharge failures.
    }
  }

  return result;
}

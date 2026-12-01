/**
 * Wave 11.3 — orchestration sponsorship (anti-mitosis for task/workflow).
 *
 * Energetic sponsorship is local to one Objective. Spawning work without a
 * sponsor is still allowed for backward compatibility; when a sponsor is
 * named, the local Energy must cover the debit or the spawn is refused.
 */

import {
  OBJECTIVE_ENERGY_EPSILON,
  roundTenths,
} from "./physiology.js";
import type { GoalStore } from "./store.js";

export function spawnEnergyCost(input: {
  costCeilingUsd?: number;
  workUnits?: number;
}): number {
  if (input.workUnits !== undefined && input.workUnits > 0) {
    return roundTenths(
      Math.max(OBJECTIVE_ENERGY_EPSILON, Math.min(2, input.workUnits * 0.1)),
    );
  }
  if (input.costCeilingUsd !== undefined && input.costCeilingUsd > 0) {
    return roundTenths(
      Math.max(
        OBJECTIVE_ENERGY_EPSILON,
        Math.min(2, input.costCeilingUsd),
      ),
    );
  }
  return OBJECTIVE_ENERGY_EPSILON;
}

/**
 * Debit a sponsor Objective for an orchestration spawn.
 * Returns an error string when sponsorship cannot be paid.
 */
export function debitSponsor(
  store: GoalStore | undefined,
  sponsorGoalId: string | undefined,
  cost: number,
): { ok: true; energy?: number } | { ok: false; error: string } {
  if (sponsorGoalId === undefined || sponsorGoalId.trim() === "") {
    return { ok: true };
  }
  if (store === undefined) {
    return {
      ok: false,
      error:
        "sponsor_goal_id set but goals are not enabled on this agent " +
        "(pass enableGoals / --goals)",
    };
  }
  const g = store.get(sponsorGoalId);
  if (g === undefined) {
    return { ok: false, error: `unknown sponsor_goal_id '${sponsorGoalId}'` };
  }
  if (g.status === "completed" || g.status === "paused") {
    return {
      ok: false,
      error: `sponsor goal '${sponsorGoalId}' is ${g.status} — pick an active Objective`,
    };
  }
  try {
    const next = store.debit(sponsorGoalId, cost);
    return { ok: true, energy: next.energy };
  } catch (err) {
    return {
      ok: false,
      error: err instanceof Error ? err.message : String(err),
    };
  }
}

/**
 * Refund a prior sponsor debit when spawn is refused after payment
 * (preflight passed, then spawn threw / aborted before children started).
 */
export function refundSponsor(
  store: GoalStore | undefined,
  sponsorGoalId: string | undefined,
  cost: number,
): void {
  if (store === undefined) return;
  if (sponsorGoalId === undefined || sponsorGoalId.trim() === "") return;
  if (!(cost > 0)) return;
  try {
    store.credit(sponsorGoalId, cost);
  } catch {
    // Best-effort: goal may have been deleted mid-turn.
  }
}

/**
 * Soft anti-mitosis warning when minting work_budget without a sponsor
 * while Objectives exist.
 */
export function mitosisWarning(input: {
  store: GoalStore | undefined;
  sponsorGoalId: string | undefined;
  workBudget?: number;
}): string | undefined {
  if (input.sponsorGoalId !== undefined) return undefined;
  if (input.workBudget === undefined || input.workBudget <= 0) return undefined;
  if (input.store === undefined) return undefined;
  const active = input.store
    .list()
    .filter((g) => g.status === "active" || g.status === "blocked");
  if (active.length === 0) return undefined;
  return (
    "work_budget without sponsor_goal_id while Objectives are active — " +
    "prefer sponsoring an Objective (anti-mitosis) instead of minting free capacity"
  );
}

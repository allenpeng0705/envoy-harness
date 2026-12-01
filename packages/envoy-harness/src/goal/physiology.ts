/**
 * CAT-inspired Objective physiology helpers (Wave 11 / research track).
 *
 * Numbers follow *The Thermodynamics of Desire* Draft 1.3 (companion to
 * *Autonomy Is Causality* v1.7): local Energy in tenths, birth endowment 5,
 * max 10, minimum intervention cost ε = 0.1, fresh-relevance recharge
 * NONE/LOW/MEDIUM/HIGH → +0/+1/+2/+3. Energy never crosses Objectives.
 *
 * These are authored experimental constraints for the harness, not claims
 * about literal thermodynamics of mind.
 */

/** Maximum Energy a living Objective may hold. */
export const OBJECTIVE_ENERGY_MAX = 10;

/** Procedural endowment when an Objective is explicitly adopted. */
export const OBJECTIVE_ENERGY_BIRTH = 5;

/** Minimum positive debit for a funded external intervention. */
export const OBJECTIVE_ENERGY_EPSILON = 0.1;

export type FreshRelevance = "NONE" | "LOW" | "MEDIUM" | "HIGH";

/** Autonomous quiescence taxonomy (paper B §6) + external interrupt. */
export type QuiescenceReason =
  | "completion"
  | "exhaustion"
  | "discretion"
  | "loss_of_standing"
  | "semantic_equilibrium"
  | "external_interrupt";

/** Subtypes under semantic_equilibrium (paper B §§7–9). */
export type SemanticEquilibriumKind =
  | "satisficing"
  | "causal_closure"
  | "epistemic_fulfillment";

export type StandingKind =
  | "owner"
  | "steward"
  | "assignee"
  | "observer"
  | "none";

const RECHARGE: Record<FreshRelevance, number> = {
  NONE: 0,
  LOW: 1,
  MEDIUM: 2,
  HIGH: 3,
};

/** Round to exact tenths (CAT accounting unit). */
export function roundTenths(n: number): number {
  return Math.round(n * 10) / 10;
}

export function clampEnergy(n: number): number {
  const v = roundTenths(n);
  if (v <= 0) return 0;
  if (v >= OBJECTIVE_ENERGY_MAX) return OBJECTIVE_ENERGY_MAX;
  return v;
}

export function rechargeAmount(relevance: FreshRelevance): number {
  return RECHARGE[relevance];
}

/**
 * Apply fresh Energy inflow then optional debit. Saturation discards excess
 * above OBJECTIVE_ENERGY_MAX (paper B §3.4).
 */
export function applyEnergyStep(
  current: number,
  inflow: number,
  debit = 0,
): number {
  const afterInflow = clampEnergy(current + Math.max(0, inflow));
  const cost = Math.max(0, roundTenths(debit));
  return clampEnergy(afterInflow - cost);
}

/**
 * Bound on further funded interventions with no further inflow
 * (paper B §4 — local, not a halting theorem).
 */
export function maxFundedInterventions(energy: number): number {
  if (energy <= 0) return 0;
  return Math.floor(energy / OBJECTIVE_ENERGY_EPSILON);
}

/**
 * Anti-mitosis diagnostic (paper B §2.2): if the parent desire vanished,
 * would this condition still be wanted? If no → instrumental method,
 * not a fresh Objective endowment.
 */
export function warrantsIndependentObjective(input: {
  stillWantedIfParentGone: boolean;
}): boolean {
  return input.stillWantedIfParentGone === true;
}

export const ANTI_MITOSIS_MESSAGE =
  "Refused: instrumental methods stay under the parent Objective (anti-mitosis). " +
  "Set stillWantedIfParentGone / still_wanted_if_parent_gone=true only when this " +
  "condition is wanted independently.";

/**
 * Default GoalStatus when recording quiescence without an explicit override.
 * Keeps UI from showing bare `active` + quiescence simultaneously.
 */
export function defaultStatusForQuiescence(
  reason: QuiescenceReason,
  kind?: SemanticEquilibriumKind,
): "active" | "paused" | "completed" | "blocked" {
  switch (reason) {
    case "completion":
      return "completed";
    case "exhaustion":
      return "blocked";
    case "loss_of_standing":
      return "paused";
    case "discretion":
      return "paused";
    case "external_interrupt":
      return "paused";
    case "semantic_equilibrium":
      // Epistemic fulfillment: boundary recorded as the answer → completed.
      // Satisficing / causal closure: concern may resume → paused.
      return kind === "epistemic_fulfillment" ? "completed" : "paused";
    default: {
      const _exhaustive: never = reason;
      return _exhaustive;
    }
  }
}

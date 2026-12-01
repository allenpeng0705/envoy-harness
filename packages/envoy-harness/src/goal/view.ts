/**
 * Stable Goal JSON for tools / external consumers (Wave 11).
 *
 * Always emits the same keys so callers can rely on a fixed shape instead of
 * "extra fields appeared" or "entropy omitted when empty".
 */

import {
  OBJECTIVE_ENERGY_BIRTH,
  type QuiescenceReason,
  type SemanticEquilibriumKind,
  type StandingKind,
} from "./physiology.js";
import type { Goal, GoalStatus } from "./store.js";

/** Wire-/tool-facing goal row — every field always present (null when unset). */
export interface GoalView {
  id: string;
  title: string;
  detail: string | null;
  status: GoalStatus;
  createdAt: string;
  updatedAt: string;
  rounds: number;
  standing: StandingKind;
  standingNote: string | null;
  entropy: string;
  energy: number;
  quiescence: QuiescenceReason | null;
  quiescenceKind: SemanticEquilibriumKind | null;
  quiescenceNote: string | null;
}

/**
 * Fill Wave 11 defaults on a partial / pre-Wave-11 goal literal.
 * Use this instead of hand-building a complete `Goal`.
 */
export function hydrateGoal(
  row: Partial<Goal> &
    Pick<Goal, "id" | "title" | "status" | "createdAt" | "updatedAt">,
): Goal {
  const g: Goal = {
    id: row.id,
    title: row.title,
    status: row.status,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
    standing: row.standing ?? "assignee",
    entropy: row.entropy ?? "",
    energy:
      row.energy !== undefined && Number.isFinite(row.energy)
        ? row.energy
        : OBJECTIVE_ENERGY_BIRTH,
    rounds: row.rounds ?? 0,
  };
  if (row.detail !== undefined) g.detail = row.detail;
  if (row.standingNote !== undefined) g.standingNote = row.standingNote;
  if (row.quiescence !== undefined) g.quiescence = row.quiescence;
  if (row.quiescenceKind !== undefined) g.quiescenceKind = row.quiescenceKind;
  if (row.quiescenceNote !== undefined) g.quiescenceNote = row.quiescenceNote;
  return g;
}

/** Stable tool/JSON view — fixed key set, null for optional absences. */
export function toGoalView(g: Goal): GoalView {
  return {
    id: g.id,
    title: g.title,
    detail: g.detail ?? null,
    status: g.status,
    createdAt: g.createdAt,
    updatedAt: g.updatedAt,
    rounds: g.rounds ?? 0,
    standing: g.standing,
    standingNote: g.standingNote ?? null,
    entropy: g.entropy,
    energy: g.energy,
    quiescence: g.quiescence ?? null,
    quiescenceKind: g.quiescenceKind ?? null,
    quiescenceNote: g.quiescenceNote ?? null,
  };
}

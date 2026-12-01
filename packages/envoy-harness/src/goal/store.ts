/**
 * Wave 4 goal store + Wave 11 CAT Objective-space fields.
 *
 * A Goal is the harness representation of one living Objective space:
 *   Ω = ⟨q, ρ, σ, E⟩  (desired condition, standing, entropy, energy)
 * See docs/cat-objective-spaces.md.
 */

import {
  ANTI_MITOSIS_MESSAGE,
  OBJECTIVE_ENERGY_BIRTH,
  OBJECTIVE_ENERGY_EPSILON,
  applyEnergyStep,
  clampEnergy,
  defaultStatusForQuiescence,
  rechargeAmount,
  roundTenths,
  warrantsIndependentObjective,
  type FreshRelevance,
  type QuiescenceReason,
  type SemanticEquilibriumKind,
  type StandingKind,
} from "./physiology.js";

export type GoalStatus = "active" | "paused" | "completed" | "blocked";

export interface Goal {
  id: string;
  /** Desired condition q — short title. */
  title: string;
  /** Optional elaboration of q. */
  detail?: string;
  status: GoalStatus;
  createdAt: string;
  updatedAt: string;
  rounds?: number;
  /** Standing ρ — whose concern this is. */
  standing: StandingKind;
  /** Free-text standing note (promise, transfer, assignment). */
  standingNote?: string;
  /** Semantic Entropy σ — retained prose about this concern's landscape. */
  entropy: string;
  /** Local Energy E in tenths [0, 10]. Nontransferable. */
  energy: number;
  /** Why pursuit became quiescent (if recorded). */
  quiescence?: QuiescenceReason;
  quiescenceKind?: SemanticEquilibriumKind;
  quiescenceNote?: string;
}

export interface GoalCreateInput {
  title: string;
  detail?: string;
  standing?: StandingKind;
  standingNote?: string;
  /** Override birth endowment (tests); default OBJECTIVE_ENERGY_BIRTH. */
  energy?: number;
  entropy?: string;
  /**
   * Anti-mitosis gate (uniform for tools / host / ACP).
   * `false` → refuse. Omitted → allow (root / host create).
   * `true` → allow as independently wanted concern.
   */
  stillWantedIfParentGone?: boolean;
}

export interface GoalUpdatePatch {
  title?: string;
  detail?: string;
  status?: GoalStatus;
  standing?: StandingKind;
  standingNote?: string;
  entropy?: string;
  quiescence?: QuiescenceReason | null;
  quiescenceKind?: SemanticEquilibriumKind | null;
  quiescenceNote?: string | null;
}

export interface GoalStore {
  create(input: GoalCreateInput): Goal;
  get(id: string): Goal | undefined;
  update(id: string, patch: GoalUpdatePatch): Goal;
  list(): Goal[];
  /** Debit local Energy for a sponsored intervention; throws if unaffordable. */
  debit(id: string, cost: number): Goal;
  /**
   * Credit local Energy (refund / host adjustment). Saturates at ENERGY_MAX.
   * Does not invent standing or cross Goals.
   */
  credit(id: string, amount: number): Goal;
  /** Recharge from fresh-relevance class (NONE→0 … HIGH→+3). */
  recharge(id: string, relevance: FreshRelevance): Goal;
  /** Append a distinction to Entropy (does not invent Energy). */
  appendEntropy(id: string, note: string): Goal;
  /** Record autonomous quiescence; optionally set status. */
  markQuiescent(
    id: string,
    input: {
      reason: QuiescenceReason;
      kind?: SemanticEquilibriumKind;
      note?: string;
      status?: GoalStatus;
    },
  ): Goal;
}

export function createGoalStore(): GoalStore {
  const goals = new Map<string, Goal>();
  let seq = 0;

  const touch = (g: Goal): Goal => {
    g.updatedAt = new Date().toISOString();
    return g;
  };

  return {
    create(input) {
      if (
        input.stillWantedIfParentGone === false ||
        (input.stillWantedIfParentGone !== undefined &&
          !warrantsIndependentObjective({
            stillWantedIfParentGone: input.stillWantedIfParentGone,
          }))
      ) {
        throw new Error(ANTI_MITOSIS_MESSAGE);
      }
      const now = new Date().toISOString();
      const energy =
        input.energy !== undefined
          ? clampEnergy(input.energy)
          : OBJECTIVE_ENERGY_BIRTH;
      const g: Goal = {
        id: `goal_${++seq}`,
        title: input.title,
        ...(input.detail !== undefined ? { detail: input.detail } : {}),
        status: "active",
        createdAt: now,
        updatedAt: now,
        rounds: 0,
        standing: input.standing ?? "assignee",
        ...(input.standingNote !== undefined
          ? { standingNote: input.standingNote }
          : {}),
        entropy: input.entropy?.trim() ?? "",
        energy,
      };
      goals.set(g.id, g);
      return g;
    },
    get(id) {
      return goals.get(id);
    },
    update(id, patch) {
      const g = goals.get(id);
      if (g === undefined) throw new Error(`unknown goal '${id}'`);
      if (patch.title !== undefined) g.title = patch.title;
      if (patch.detail !== undefined) g.detail = patch.detail;
      if (patch.status !== undefined) g.status = patch.status;
      if (patch.standing !== undefined) g.standing = patch.standing;
      if (patch.standingNote !== undefined) g.standingNote = patch.standingNote;
      if (patch.entropy !== undefined) g.entropy = patch.entropy;
      if (patch.quiescence === null) {
        delete g.quiescence;
        delete g.quiescenceKind;
        delete g.quiescenceNote;
      } else if (patch.quiescence !== undefined) {
        g.quiescence = patch.quiescence;
      }
      if (patch.quiescenceKind === null) delete g.quiescenceKind;
      else if (patch.quiescenceKind !== undefined) {
        g.quiescenceKind = patch.quiescenceKind;
      }
      if (patch.quiescenceNote === null) delete g.quiescenceNote;
      else if (patch.quiescenceNote !== undefined) {
        g.quiescenceNote = patch.quiescenceNote;
      }
      return touch(g);
    },
    list() {
      return [...goals.values()];
    },
    debit(id, cost) {
      const g = goals.get(id);
      if (g === undefined) throw new Error(`unknown goal '${id}'`);
      const c = roundTenths(Math.max(0, cost));
      // Positive spends must land on at least ε after tenths rounding.
      if (cost > 0 && c < OBJECTIVE_ENERGY_EPSILON) {
        throw new Error(
          `intervention cost ${cost} below ε=${OBJECTIVE_ENERGY_EPSILON}`,
        );
      }
      if (c > g.energy) {
        throw new Error(
          `goal '${id}' cannot afford cost ${c} (energy ${g.energy})`,
        );
      }
      g.energy = applyEnergyStep(g.energy, 0, c);
      g.rounds = (g.rounds ?? 0) + 1;
      return touch(g);
    },
    credit(id, amount) {
      const g = goals.get(id);
      if (g === undefined) throw new Error(`unknown goal '${id}'`);
      const a = roundTenths(Math.max(0, amount));
      if (a <= 0) return g;
      g.energy = applyEnergyStep(g.energy, a, 0);
      return touch(g);
    },
    recharge(id, relevance) {
      const g = goals.get(id);
      if (g === undefined) throw new Error(`unknown goal '${id}'`);
      const inflow = rechargeAmount(relevance);
      g.energy = applyEnergyStep(g.energy, inflow, 0);
      return touch(g);
    },
    appendEntropy(id, note) {
      const g = goals.get(id);
      if (g === undefined) throw new Error(`unknown goal '${id}'`);
      const line = note.trim();
      if (line.length === 0) return g;
      g.entropy =
        g.entropy.trim().length === 0 ? line : `${g.entropy.trim()}\n${line}`;
      return touch(g);
    },
    markQuiescent(id, input) {
      const g = goals.get(id);
      if (g === undefined) throw new Error(`unknown goal '${id}'`);
      g.quiescence = input.reason;
      if (input.kind !== undefined) g.quiescenceKind = input.kind;
      else delete g.quiescenceKind;
      if (input.note !== undefined && input.note.trim() !== "") {
        g.quiescenceNote = input.note.trim();
      } else delete g.quiescenceNote;
      if (input.status !== undefined) g.status = input.status;
      else {
        g.status = defaultStatusForQuiescence(input.reason, input.kind);
      }
      return touch(g);
    },
  };
}

export type {
  FreshRelevance,
  QuiescenceReason,
  SemanticEquilibriumKind,
  StandingKind,
} from "./physiology.js";

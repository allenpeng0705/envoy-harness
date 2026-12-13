/**
 * Goal round-driver (DeepSeek-shaped, lightweight).
 *
 * When Objectives are active and the turn goes idle with a non-quiescent
 * primary goal, queue a `<goal_round>` steer — unless disarmed (resume/fork)
 * or the same blocker repeated {@link MAX_SAME_BLOCKER_ROUNDS} times.
 */

import type { GoalStore } from "./store.js";
import { pickPrimaryObjective } from "./loop-hooks.js";

export const MAX_SAME_BLOCKER_ROUNDS = 3;

export const GOAL_ROUND_MARKER = "<goal_round>";

export interface GoalRoundDriverState {
  /** When true, do not auto-queue rounds until human resume. */
  disarmed: boolean;
  lastBlocker?: string;
  sameBlockerCount: number;
}

export function createGoalRoundDriverState(): GoalRoundDriverState {
  return { disarmed: false, sameBlockerCount: 0 };
}

/** Disarm after resume/fork until the host/human re-arms. */
export function disarmGoalRounds(state: GoalRoundDriverState): void {
  state.disarmed = true;
  state.sameBlockerCount = 0;
  delete state.lastBlocker;
}

export function armGoalRounds(state: GoalRoundDriverState): void {
  state.disarmed = false;
}

export interface GoalRoundDecision {
  queue: boolean;
  hint?: string;
  blocked?: boolean;
}

/**
 * Decide whether to queue another goal round after a turn ends.
 */
export function decideGoalRound(
  state: GoalRoundDriverState,
  store: GoalStore | undefined,
): GoalRoundDecision {
  if (state.disarmed || store === undefined) {
    return { queue: false };
  }
  const primary = pickPrimaryObjective(store);
  if (primary === undefined) return { queue: false };
  if (primary.quiescence !== undefined) return { queue: false };

  const blocker = primary.energy < 0.15 ? "low_energy" : undefined;
  if (blocker !== undefined) {
    if (state.lastBlocker === blocker) {
      state.sameBlockerCount += 1;
    } else {
      state.lastBlocker = blocker;
      state.sameBlockerCount = 1;
    }
    if (state.sameBlockerCount >= MAX_SAME_BLOCKER_ROUNDS) {
      return {
        queue: false,
        blocked: true,
        hint:
          `${GOAL_ROUND_MARKER} stopped: same blocker (${blocker}) for ` +
          `${MAX_SAME_BLOCKER_ROUNDS} rounds. Update the goal or recharge.`,
      };
    }
  } else {
    state.sameBlockerCount = 0;
    delete state.lastBlocker;
  }

  const rounds = primary.rounds ?? 0;
  return {
    queue: true,
    hint:
      `${GOAL_ROUND_MARKER} Continue the active Objective ` +
      `"${primary.title}" (id=${primary.id}, E=${primary.energy.toFixed(2)}, ` +
      `rounds=${rounds}). Prefer concrete next tools over replanning.`,
  };
}

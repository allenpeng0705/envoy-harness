/**
 * Wave 11.2 — inject active Objectives into turn context (scaffolding).
 */

import {
  createBoundedFragment,
  type ContextualUserFragment,
} from "../context/fragment.js";
import { estimateMessageTokens } from "../context/budget.js";
import type { Goal } from "./store.js";

/** Below plan (1000), above memory bodies (100). */
export const GOALS_FRAGMENT_PRIORITY = 800;

/**
 * Build a compact Objectives fragment for active / blocked goals.
 * Empty when none — callers skip injection.
 */
export function buildGoalsFragment(
  goals: ReadonlyArray<Goal> | undefined,
): ContextualUserFragment[] {
  if (goals === undefined || goals.length === 0) return [];
  const live = goals.filter(
    (g) => g.status === "active" || g.status === "blocked",
  );
  if (live.length === 0) return [];

  const lines = [
    "ACTIVE OBJECTIVES (local Energy · standing · do not mint child goals for prerequisites):",
    ...live.map((g) => {
      const q = g.quiescence
        ? ` quiesce=${g.quiescence}${g.quiescenceKind ? `/${g.quiescenceKind}` : ""}`
        : "";
      const ent =
        g.entropy.trim().length > 0
          ? ` | σ: ${g.entropy.trim().slice(0, 120)}`
          : "";
      return `- ${g.id} [${g.status}] E=${g.energy} ρ=${g.standing}: ${g.title}${q}${ent}`;
    }),
    "When acting for one Objective: goal_debit (sponsor), goal_recharge on fresh Facts, goal_quiesce when done/stuck. Prefer sponsor_goal_id on task/workflow.",
  ];
  const text = lines.join("\n");
  return [
    createBoundedFragment({
      id: "objectives",
      owner: "objectives",
      priority: GOALS_FRAGMENT_PRIORITY,
      estimatedTokens: estimateMessageTokens({
        role: "user",
        content: [{ type: "text", text }],
      }),
      text,
    }),
  ];
}

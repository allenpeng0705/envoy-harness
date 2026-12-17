import { z } from "zod";

import type { Tool, ToolResult } from "../tools/types.js";
import type { Goal, GoalStore } from "./store.js";
import { OBJECTIVE_ENERGY_EPSILON } from "./physiology.js";
import { toGoalView } from "./view.js";
import type { GoalPhysiologyEvent } from "../trace/types.js";
import { jsonObjectOutput } from "../tools/contract.js";

export type GoalPhysiologyEmit = (
  event: Omit<GoalPhysiologyEvent, "ts" | "kind"> & {
    kind?: "goal_physiology";
  },
) => void;

export interface MakeGoalToolsOptions {
  store: GoalStore;
  /** Wave 11.1 — optional physiology tracer hook. */
  emit?: GoalPhysiologyEmit;
}

function okGoal(goal: Goal): ToolResult {
  return { content: JSON.stringify({ ok: true, goal: toGoalView(goal) }) };
}

function emitPhys(
  emit: GoalPhysiologyEmit | undefined,
  phase: GoalPhysiologyEvent["phase"],
  goal: Goal,
  extra?: {
    detail?: string;
    relevance?: string;
    cost?: number;
  },
): void {
  if (emit === undefined) return;
  emit({
    phase,
    goalId: goal.id,
    energy: goal.energy,
    ...(goal.quiescence !== undefined ? { quiescence: goal.quiescence } : {}),
    ...(goal.quiescenceKind !== undefined
      ? { quiescenceKind: goal.quiescenceKind }
      : {}),
    ...(extra?.detail !== undefined ? { detail: extra.detail } : {}),
    ...(extra?.relevance !== undefined ? { relevance: extra.relevance } : {}),
    ...(extra?.cost !== undefined ? { cost: extra.cost } : {}),
  });
}

const standingEnum = z.enum([
  "owner",
  "steward",
  "assignee",
  "observer",
  "none",
]);

const quiescenceEnum = z.enum([
  "completion",
  "exhaustion",
  "discretion",
  "loss_of_standing",
  "semantic_equilibrium",
  "external_interrupt",
]);

const equilibriumKindEnum = z.enum([
  "satisficing",
  "causal_closure",
  "epistemic_fulfillment",
]);

const relevanceEnum = z.enum(["NONE", "LOW", "MEDIUM", "HIGH"]);

/** @deprecated Prefer {@link makeGoalTools} with `{ store }`. */
export function makeGoalTools(storeOrOpts: GoalStore | MakeGoalToolsOptions): Tool[] {
  const options: MakeGoalToolsOptions =
    "list" in storeOrOpts && typeof storeOrOpts.create === "function"
      ? { store: storeOrOpts }
      : (storeOrOpts as MakeGoalToolsOptions);
  const { store, emit } = options;

  return [
    {
      name: "create_goal",
      description:
        "Adopt a long-running Objective (desired condition) for this session. " +
        "Gives a local Energy endowment (default 5/10). Do NOT create a new " +
        "goal merely to mint budget for a prerequisite — use " +
        "still_wanted_if_parent_gone only when the condition is wanted on its own.",
      parameters: z.object({
        title: z.string().min(1),
        detail: z.string().optional(),
        standing: standingEnum.optional(),
        standing_note: z.string().optional(),
        still_wanted_if_parent_gone: z.boolean().optional(),
      }),
      output: jsonObjectOutput,
      async execute(args): Promise<ToolResult> {
        try {
          const goal = store.create({
            title: args.title,
            ...(args.detail !== undefined ? { detail: args.detail } : {}),
            ...(args.standing !== undefined ? { standing: args.standing } : {}),
            ...(args.standing_note !== undefined
              ? { standingNote: args.standing_note }
              : {}),
            ...(args.still_wanted_if_parent_gone !== undefined
              ? { stillWantedIfParentGone: args.still_wanted_if_parent_gone }
              : {}),
          });
          emitPhys(emit, "create", goal, { detail: goal.title });
          return okGoal(goal);
        } catch (err) {
          return {
            content: err instanceof Error ? err.message : String(err),
            isError: true,
          };
        }
      },
    },
    {
      name: "get_goal",
      description:
        "Fetch a goal/Objective by id (includes Energy, Entropy, standing).",
      parameters: z.object({ id: z.string().min(1) }),
      output: jsonObjectOutput,
      isConcurrencySafe: () => true,
      async execute(args): Promise<ToolResult> {
        const goal = store.get(args.id);
        if (goal === undefined) {
          return { content: `unknown goal '${args.id}'`, isError: true };
        }
        return okGoal(goal);
      },
    },
    {
      name: "update_goal",
      description:
        "Update goal title/detail/status/standing/entropy. Status: active|paused|completed|blocked.",
      parameters: z.object({
        id: z.string().min(1),
        title: z.string().optional(),
        detail: z.string().optional(),
        status: z
          .enum(["active", "paused", "completed", "blocked"])
          .optional(),
        standing: standingEnum.optional(),
        standing_note: z.string().optional(),
        entropy: z.string().optional(),
      }),
      output: jsonObjectOutput,
      async execute(args): Promise<ToolResult> {
        try {
          const goal = store.update(args.id, {
            ...(args.title !== undefined ? { title: args.title } : {}),
            ...(args.detail !== undefined ? { detail: args.detail } : {}),
            ...(args.status !== undefined ? { status: args.status } : {}),
            ...(args.standing !== undefined ? { standing: args.standing } : {}),
            ...(args.standing_note !== undefined
              ? { standingNote: args.standing_note }
              : {}),
            ...(args.entropy !== undefined ? { entropy: args.entropy } : {}),
          });
          return okGoal(goal);
        } catch (err) {
          return {
            content: err instanceof Error ? err.message : String(err),
            isError: true,
          };
        }
      },
    },
    {
      name: "goal_debit",
      description:
        `Spend local Objective Energy for an intervention (min ε=${OBJECTIVE_ENERGY_EPSILON}). ` +
        "Fails if the reservoir cannot pay — no borrowing from other goals.",
      parameters: z.object({
        id: z.string().min(1),
        cost: z.number().positive(),
        note: z.string().optional(),
      }),
      output: jsonObjectOutput,
      async execute(args): Promise<ToolResult> {
        try {
          if (args.note?.trim()) {
            store.appendEntropy(
              args.id,
              `debit ${args.cost}: ${args.note.trim()}`,
            );
          }
          const goal = store.debit(args.id, args.cost);
          emitPhys(emit, "debit", goal, {
            cost: args.cost,
            ...(args.note?.trim() ? { detail: args.note.trim() } : {}),
          });
          return okGoal(goal);
        } catch (err) {
          return {
            content: err instanceof Error ? err.message : String(err),
            isError: true,
          };
        }
      },
    },
    {
      name: "goal_recharge",
      description:
        "Recharge Objective Energy from fresh-relevance of a Fact " +
        "(NONE=+0, LOW=+1, MEDIUM=+2, HIGH=+3). Repetition → NONE.",
      parameters: z.object({
        id: z.string().min(1),
        relevance: relevanceEnum,
        fact_summary: z.string().optional(),
      }),
      output: jsonObjectOutput,
      async execute(args): Promise<ToolResult> {
        try {
          if (args.fact_summary?.trim()) {
            store.appendEntropy(
              args.id,
              `[${args.relevance}] ${args.fact_summary.trim()}`,
            );
          }
          const goal = store.recharge(args.id, args.relevance);
          emitPhys(emit, "recharge", goal, {
            relevance: args.relevance,
            ...(args.fact_summary?.trim()
              ? { detail: args.fact_summary.trim() }
              : {}),
          });
          return okGoal(goal);
        } catch (err) {
          return {
            content: err instanceof Error ? err.message : String(err),
            isError: true,
          };
        }
      },
    },
    {
      name: "goal_quiesce",
      description:
        "Record why this Objective became quiescent: completion | exhaustion | " +
        "discretion | loss_of_standing | semantic_equilibrium | external_interrupt. " +
        "For semantic_equilibrium, set kind: satisficing | causal_closure | epistemic_fulfillment.",
      parameters: z.object({
        id: z.string().min(1),
        reason: quiescenceEnum,
        kind: equilibriumKindEnum.optional(),
        note: z.string().optional(),
        status: z
          .enum(["active", "paused", "completed", "blocked"])
          .optional(),
      }),
      output: jsonObjectOutput,
      async execute(args): Promise<ToolResult> {
        try {
          const goal = store.markQuiescent(args.id, {
            reason: args.reason,
            ...(args.kind !== undefined ? { kind: args.kind } : {}),
            ...(args.note !== undefined ? { note: args.note } : {}),
            ...(args.status !== undefined ? { status: args.status } : {}),
          });
          emitPhys(emit, "quiesce", goal, {
            ...(args.note?.trim() ? { detail: args.note.trim() } : {}),
          });
          return okGoal(goal);
        } catch (err) {
          return {
            content: err instanceof Error ? err.message : String(err),
            isError: true,
          };
        }
      },
    },
  ];
}

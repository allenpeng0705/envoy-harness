/**
 * Model-facing `workflow` tool — wraps host {@link parallel} / {@link pipeline}.
 *
 * DeepSeek exposes workflow as a blocking tool; envoy previously only had
 * the programmatic API in `workflow.ts`.
 */

import { z } from "zod";

import type { Tool, ToolResult } from "../tools/types.js";
import type { GoalStore } from "../goal/store.js";
import type { GoalPhysiologyEmit } from "../goal/tools.js";
import { roundTenths } from "../goal/physiology.js";
import {
  debitSponsor,
  mitosisWarning,
  refundSponsor,
  spawnEnergyCost,
} from "../goal/sponsor.js";
import {
  DEADLINE_NOT_ENFORCED_MESSAGE,
  DEADLINE_UNKNOWN_WARNING,
  deadlineEnforcementForInput,
} from "./deadline.js";
import type { MeshSubmitter, SubagentInput, SubagentResult } from "./types.js";
import { parallel, pipeline } from "./workflow.js";
import { jsonObjectOutput } from "../tools/contract.js";

const WorkflowTaskSchema = z.object({
  objective: z.string().min(1).describe("What this step/child should do"),
  capability_tag: z
    .string()
    .min(1)
    .describe("Routing tag (e.g. research, code-search)"),
  cost_ceiling_usd: z
    .number()
    .positive()
    .describe("Cost ceiling in USD for this child"),
  deadline_ms: z
    .number()
    .int()
    .positive()
    .describe("Wall-clock deadline in ms for this child"),
  preferred_peer_id: z
    .string()
    .optional()
    .describe("Optional mesh peer routing hint"),
  preferred_provider_id: z
    .string()
    .min(1)
    .optional()
    .describe(
      "Optional SubagentProviderRegistry id (local / peer:… / acp:…)",
    ),
});

const WorkflowParams = z.object({
  mode: z
    .enum(["parallel", "pipeline"])
    .describe(
      "parallel: run all tasks concurrently and aggregate. " +
        "pipeline: run steps in order; each step sees prior text as context.",
    ),
  tasks: z
    .array(WorkflowTaskSchema)
    .min(1)
    .describe("Tasks (parallel) or ordered steps (pipeline)"),
  work_budget: z
    .number()
    .int()
    .positive()
    .optional()
    .describe("Max children to admit (shared across the workflow)."),
  token_budget: z
    .number()
    .int()
    .positive()
    .optional()
    .describe("Shared token budget across children (when usage is reported)."),
  sponsor_goal_id: z
    .string()
    .min(1)
    .optional()
    .describe(
      "Wave 11.3 — Objective that sponsors this workflow (anti-mitosis). " +
        "Debits local Energy; refused when unaffordable.",
    ),
});

function toInput(
  t: z.infer<typeof WorkflowTaskSchema>,
): SubagentInput {
  return {
    objective: t.objective,
    capabilityTag: t.capability_tag,
    costCeilingUsd: t.cost_ceiling_usd,
    deadlineMs: t.deadline_ms,
    ...(t.preferred_peer_id !== undefined
      ? { preferredPeerId: t.preferred_peer_id }
      : {}),
    ...(t.preferred_provider_id !== undefined
      ? { preferredProviderId: t.preferred_provider_id }
      : {}),
  };
}

function publicResult(r: SubagentResult): Record<string, unknown> {
  const text = r.content
    .filter((b): b is { type: "text"; text: string } => b.type === "text")
    .map((b) => b.text)
    .join("\n");
  return {
    status: r.status,
    text: text.length > 0 ? text : "(no text)",
    cost_usd: r.costUsd,
    duration_ms: r.durationMs,
    worker_peer_id: r.workerPeerId,
  };
}

export interface MakeWorkflowToolOptions {
  submitter: MeshSubmitter;
  maxSubagents?: number;
  onSubagentComplete?: (result: SubagentResult) => void;
  /** Pre-admit child ceilings against parent remaining budget. */
  reserveSubagentBudget?: (
    ceilingUsd: number,
  ) => { ok: true } | { ok: false; reason: string };
  releaseSubagentBudget?: (ceilingUsd: number) => void;
  /** Wave 11.3 — GoalStore for sponsor_goal_id Energy debit. */
  goalStore?: GoalStore;
  emitGoalPhysiology?: GoalPhysiologyEmit;
}

/** Build the blocking `workflow` tool bound to a mesh submitter. */
export function makeWorkflowTool(options: MakeWorkflowToolOptions): Tool {
  const {
    submitter,
    maxSubagents,
    onSubagentComplete,
    reserveSubagentBudget,
    releaseSubagentBudget,
    goalStore,
    emitGoalPhysiology,
  } = options;

  return {
    name: "workflow",
    description:
      "Run an explicit multi-child workflow. mode=parallel fans out all " +
      "tasks at once and returns an aggregated result; mode=pipeline runs " +
      "steps in order, feeding each step the prior step's text. Blocks " +
      "until the workflow finishes (unlike run_in_background task). Prefer " +
      "this when you need structured parallel or sequential orchestration " +
      "in one tool call. Prefer sponsor_goal_id when Objectives are active.",
    parameters: WorkflowParams,
    output: jsonObjectOutput,
    // Exclusive: owns many child sessions; do not parallelize with other tools.
    async execute(args, ctx): Promise<ToolResult> {
      const tasks = args.tasks.map(toInput);
      const onTaskComplete =
        onSubagentComplete !== undefined
          ? (result: SubagentResult) => {
              onSubagentComplete(result);
            }
          : undefined;

      if (maxSubagents !== undefined && tasks.length > maxSubagents) {
        return {
          content: `maxSubagents reached: ${tasks.length} workflow children requested (cap is ${maxSubagents}). Refused.`,
          isError: true,
        };
      }

      let deadlineWarning: string | undefined;
      for (const t of tasks) {
        const deadlineMode = deadlineEnforcementForInput(submitter, toInput(t));
        if (deadlineMode === "not_enforced") {
          return { content: DEADLINE_NOT_ENFORCED_MESSAGE, isError: true };
        }
        if (deadlineMode === "unknown") {
          deadlineWarning = DEADLINE_UNKNOWN_WARNING;
        }
      }

      // Prefer work_budget unit costing; else sum per-step cost_ceiling_usd
      // so sponsorship matches equivalent task-tool pricing.
      const energyCost =
        args.work_budget !== undefined
          ? spawnEnergyCost({ workUnits: args.work_budget }) *
            Math.max(1, tasks.length)
          : roundTenths(
              tasks.reduce(
                (sum: number, t: SubagentInput) =>
                  sum + spawnEnergyCost({ costCeilingUsd: t.costCeilingUsd }),
                0,
              ),
            );

      const sponsored = debitSponsor(
        goalStore,
        args.sponsor_goal_id,
        energyCost,
      );
      if (!sponsored.ok) {
        return { content: sponsored.error, isError: true };
      }
      if (
        sponsored.energy !== undefined &&
        args.sponsor_goal_id !== undefined
      ) {
        emitGoalPhysiology?.({
          phase: "sponsor",
          goalId: args.sponsor_goal_id,
          energy: sponsored.energy,
          cost: energyCost,
          detail: "workflow",
        });
      }
      const antiMitosisNote = mitosisWarning({
        store: goalStore,
        sponsorGoalId: args.sponsor_goal_id,
        ...(args.work_budget !== undefined
          ? { workBudget: args.work_budget }
          : {}),
      });

      const ceilings = tasks.map((t: SubagentInput) => t.costCeilingUsd);
      const reserved: number[] = [];
      if (reserveSubagentBudget !== undefined) {
        for (const c of ceilings) {
          const admitted = reserveSubagentBudget(c);
          if (!admitted.ok) {
            for (const x of reserved) releaseSubagentBudget?.(x);
            refundSponsor(goalStore, args.sponsor_goal_id, energyCost);
            return { content: admitted.reason, isError: true };
          }
          reserved.push(c);
        }
      }

      try {
        const budgetOpts = {
          ...(args.work_budget !== undefined
            ? { workBudget: args.work_budget }
            : {}),
          ...(args.token_budget !== undefined
            ? { tokenBudget: args.token_budget }
            : {}),
        };
        if (args.mode === "parallel") {
          const out = await parallel(submitter, tasks, {
            signal: ctx.abortSignal,
            ...(maxSubagents !== undefined ? { maxSubagents } : {}),
            ...(onTaskComplete !== undefined ? { onTaskComplete } : {}),
            ...budgetOpts,
          });
          const failed = out.aggregated.status === "failed";
          return {
            content: JSON.stringify({
              mode: "parallel",
              results: out.results.map(publicResult),
              aggregated: publicResult(out.aggregated),
              ...(out.budgetExhausted === true
                ? { budget_exhausted: true }
                : {}),
              ...(antiMitosisNote !== undefined
                ? { anti_mitosis_warning: antiMitosisNote }
                : {}),
              ...(deadlineWarning !== undefined
                ? { deadline_warning: deadlineWarning }
                : {}),
              ...(args.sponsor_goal_id !== undefined
                ? {
                    sponsor_goal_id: args.sponsor_goal_id,
                    sponsor_energy: sponsored.energy,
                  }
                : {}),
            }),
            ...(failed ? { isError: true } : {}),
          };
        }

        const out = await pipeline(submitter, tasks, {
          signal: ctx.abortSignal,
          ...(maxSubagents !== undefined ? { maxSubagents } : {}),
          ...(onTaskComplete !== undefined ? { onTaskComplete } : {}),
          ...budgetOpts,
        });
        const failed = out.final.status === "failed";
        return {
          content: JSON.stringify({
            mode: "pipeline",
            results: out.results.map(publicResult),
            final: publicResult(out.final),
            ...(out.budgetExhausted === true
              ? { budget_exhausted: true }
              : {}),
            ...(antiMitosisNote !== undefined
              ? { anti_mitosis_warning: antiMitosisNote }
              : {}),
            ...(deadlineWarning !== undefined
              ? { deadline_warning: deadlineWarning }
              : {}),
            ...(args.sponsor_goal_id !== undefined
              ? {
                  sponsor_goal_id: args.sponsor_goal_id,
                  sponsor_energy: sponsored.energy,
                }
              : {}),
          }),
          ...(failed ? { isError: true } : {}),
        };
      } catch (err) {
        refundSponsor(goalStore, args.sponsor_goal_id, energyCost);
        return {
          content: err instanceof Error ? err.message : String(err),
          isError: true,
        };
      } finally {
        for (const c of reserved) releaseSubagentBudget?.(c);
      }
    },
  };
}

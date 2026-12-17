/**
 * `makeTaskTool` — the `task` tool the parent agent
 * uses to spawn a sub-agent (or a batch via `tasks[]`).
 */

import { z } from "zod";

import { DEFAULT_MAX_PARALLEL_TOOL_CALLS } from "../agent/tool-scheduler.js";
import type { ContentBlock, Tool } from "../tools/types.js";
import { mapBoundedParallel } from "./bounded-parallel.js";
import {
  aggregateFanOutResults,
  resolveFanOutInputs,
  type FanOutRegistry,
} from "./fan-out.js";
import {
  spawnBackgroundSubagent,
  supportsContinuable,
} from "./background.js";
import type { MeshSubmitter, SubagentInput, SubagentResult } from "./types.js";
import type { GoalStore } from "../goal/store.js";
import type { GoalPhysiologyEmit } from "../goal/tools.js";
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
import { taskToolOutput } from "../tools/contract.js";

const TaskItemSchema = z.object({
  objective: z.string().min(1).describe("What this child should do."),
  capability_tag: z
    .string()
    .min(1)
    .optional()
    .describe("Overrides the parent call's capability_tag when set."),
  cost_ceiling_usd: z
    .number()
    .positive()
    .optional()
    .describe("Overrides the parent call's cost_ceiling_usd when set."),
  deadline_ms: z
    .number()
    .int()
    .positive()
    .optional()
    .describe("Overrides the parent call's deadline_ms when set."),
});

/** Field shape visible to the model (before cross-field refine). */
export const TaskInputObjectSchema = z.object({
  objective: z
    .string()
    .min(1)
    .optional()
    .describe(
      "What the sub-agent should do. Required unless `tasks` is set.",
    ),
  capability_tag: z
    .string()
    .min(1)
    .optional()
    .describe(
      "Routing tag (e.g. code-search, summarize). Required for a single " +
        "spawn, or as the default for items in `tasks`.",
    ),
  cost_ceiling_usd: z
    .number()
    .positive()
    .optional()
    .describe(
      "Cost ceiling in USD. Required for a single spawn, or as the " +
        "default for items in `tasks`.",
    ),
  deadline_ms: z
    .number()
    .int()
    .positive()
    .optional()
    .describe(
      "Wall-clock deadline in ms. Required for a single spawn, or as " +
        "the default for items in `tasks`.",
    ),
  preferred_peer_id: z
    .string()
    .optional()
    .describe(
      "Optional: prefer a specific peer (mesh routing hint). " +
        "LocalMeshSubmitter ignores it; a peer-backed submitter " +
        "(standalone peer cluster) routes by it. Read the `peers` tool " +
        "to discover peer ids/models.",
    ),
  preferred_runtime: z
    .string()
    .optional()
    .describe(
      "Optional: prefer a specific runtime. v0's LocalMeshSubmitter " +
        "ignores this.",
    ),
  preferred_provider_id: z
    .string()
    .min(1)
    .optional()
    .describe(
      "Optional: prefer a named SubagentProviderRegistry id " +
        "(e.g. local, peer:default, acp:codex). Takes precedence over " +
        "preferred_peer_id when a provider registry is configured.",
    ),
  tasks: z
    .array(TaskItemSchema)
    .min(1)
    .optional()
    .describe(
      "Spawn several sub-agents in one call. Each item needs an " +
        "objective; capability_tag / cost_ceiling_usd / deadline_ms " +
        "inherit from the parent fields when omitted. Length is capped " +
        "by maxSubagents. Prefer this or multiple task calls in one " +
        "assistant message for independent parallel work.",
    ),
  run_in_background: z
    .boolean()
    .optional()
    .describe(
      "When true, start without waiting and return job id(s) so you can " +
        "keep working. Watch with job_* / wait_agents; cancel with " +
        "job_kill; steer continuable children with send_message.",
    ),
  background_mode: z
    .enum(["one-shot", "continuable"])
    .optional()
    .describe(
      "Only meaningful with run_in_background, and REJECTED without it. " +
        "'one-shot' (default) runs the objective and finishes. " +
        "'continuable' keeps the child alive after its first turn so you " +
        "can send follow-up messages to it; you must eventually stop it " +
        "with job_kill. A continuable child is still bounded by " +
        "deadline_ms — measured from when it started, not per message — so " +
        "size that budget for the whole conversation.",
    ),
  sponsor_goal_id: z
    .string()
    .min(1)
    .optional()
    .describe(
      "Wave 11.3 — Objective that sponsors this spawn (anti-mitosis). " +
        "Debits local Energy from that goal; refused when unaffordable. " +
        "Prefer this over minting a new goal for child capacity.",
    ),
  work_budget: z
    .number()
    .int()
    .positive()
    .optional()
    .describe(
      "Optional work units for Energy costing when sponsor_goal_id is set. " +
        "Without a sponsor while Objectives are active, a soft anti-mitosis " +
        "warning is attached to the result.",
    ),
});

/** The tool's input schema (zod), including cross-field checks. */
export const TaskInputSchema = TaskInputObjectSchema.superRefine((data, ctx) => {
    const hasTasks = data.tasks !== undefined && data.tasks.length > 0;
    if (hasTasks) {
      for (let i = 0; i < data.tasks!.length; i++) {
        const t = data.tasks![i]!;
        const tag = t.capability_tag ?? data.capability_tag;
        const cost = t.cost_ceiling_usd ?? data.cost_ceiling_usd;
        const deadline = t.deadline_ms ?? data.deadline_ms;
        if (tag === undefined || cost === undefined || deadline === undefined) {
          ctx.addIssue({
            code: z.ZodIssueCode.custom,
            message:
              `tasks[${i}] needs capability_tag, cost_ceiling_usd, and ` +
              `deadline_ms (set on the item or on the parent call)`,
            path: ["tasks", i],
          });
        }
      }
      return;
    }
    if (
      data.objective === undefined ||
      data.capability_tag === undefined ||
      data.cost_ceiling_usd === undefined ||
      data.deadline_ms === undefined
    ) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message:
          "Provide objective, capability_tag, cost_ceiling_usd, and " +
          "deadline_ms — or a non-empty tasks array",
      });
    }
  });
export type TaskInput = z.infer<typeof TaskInputSchema>;

export type TaskResult = {
  status: "completed" | "failed" | "partial";
  content: ReadonlyArray<ContentBlock>;
  workerPeerId: string;
  workerRuntime: string;
  costUsd: number;
  durationMs: number;
  verdict: unknown;
  signature: string;
};

export type SubagentBudgetAdmit =
  | { ok: true }
  | { ok: false; reason: string };

export interface MakeTaskToolOptions {
  submitter: MeshSubmitter;
  fanOutRegistry?: FanOutRegistry;
  onSubagentComplete?: (result: SubagentResult) => void;
  /**
   * Pre-admit a child's `costCeilingUsd` against the parent remaining
   * budget (spent + reserved). Prevents parallel overshoot.
   */
  reserveSubagentBudget?: (ceilingUsd: number) => SubagentBudgetAdmit;
  /** Release a prior reservation after the child settles (or fails). */
  releaseSubagentBudget?: (ceilingUsd: number) => void;
  /**
   * Called when a background child settles (push notice for the parent).
   * Not used for foreground awaits.
   */
  onBackgroundSettle?: (info: {
    jobId: string;
    agentId: string;
    result: SubagentResult;
  }) => void;
  /** Gap 1 — called when a background child is spawned. */
  onBackgroundSpawn?: (info: {
    jobId: string;
    agentId: string;
    objective: string;
  }) => void;
  maxSubagents?: number;
  /** Concurrency for tasks[] / fan-out expands. Default 4. */
  maxParallel?: number;
  jobs?: import("../jobs/types.js").JobRegistry;
  backgroundMode?: import("./background.js").SubagentBackgroundMode;
  /** Wave 11.3 — GoalStore for sponsor_goal_id Energy debit. */
  goalStore?: GoalStore;
  /** Wave 11.1/11.3 — physiology tracer for sponsor debits. */
  emitGoalPhysiology?: GoalPhysiologyEmit;
}

export const VERDICT_IS_PREDICTION =
  "Treat the returned `verdict` as a PREDICTION about the work's quality " +
  "(synthesized from how the sub-agent stopped and what it produced), not as " +
  "evidence that the work succeeded. It is a fallible judgment, not an " +
  "observation of consequence. The causal evidence is the work's own output: " +
  "command output, test results, diffs, files. If the verdict and the " +
  "evidence disagree, believe the evidence, and verify external state " +
  "yourself before relying on the result.";

function resolveInputs(args: TaskInput): SubagentInput[] | { error: string } {
  const peer =
    args.preferred_peer_id !== undefined
      ? { preferredPeerId: args.preferred_peer_id }
      : {};
  const runtime =
    args.preferred_runtime !== undefined
      ? { preferredRuntime: args.preferred_runtime as never }
      : {};
  const provider =
    args.preferred_provider_id !== undefined
      ? { preferredProviderId: args.preferred_provider_id }
      : {};

  if (args.tasks !== undefined && args.tasks.length > 0) {
    const out: SubagentInput[] = [];
    for (const t of args.tasks) {
      const tag = t.capability_tag ?? args.capability_tag;
      const cost = t.cost_ceiling_usd ?? args.cost_ceiling_usd;
      const deadline = t.deadline_ms ?? args.deadline_ms;
      if (tag === undefined || cost === undefined || deadline === undefined) {
        return {
          error:
            "tasks items need capability_tag, cost_ceiling_usd, and deadline_ms",
        };
      }
      out.push({
        objective: t.objective,
        capabilityTag: tag,
        costCeilingUsd: cost,
        deadlineMs: deadline,
        ...peer,
        ...runtime,
        ...provider,
      });
    }
    return out;
  }

  if (
    args.objective === undefined ||
    args.capability_tag === undefined ||
    args.cost_ceiling_usd === undefined ||
    args.deadline_ms === undefined
  ) {
    return {
      error:
        "objective, capability_tag, cost_ceiling_usd, and deadline_ms are required",
    };
  }
  return [
    {
      objective: args.objective,
      capabilityTag: args.capability_tag,
      costCeilingUsd: args.cost_ceiling_usd,
      deadlineMs: args.deadline_ms,
      ...peer,
      ...runtime,
      ...provider,
    },
  ];
}

function failedResult(text: string, reason: string): SubagentResult {
  return {
    status: "failed",
    content: [{ type: "text", text }],
    workerPeerId: "",
    workerRuntime: "envoy-harness",
    costUsd: 0,
    durationMs: 0,
    verdict: { kind: "fail", reason, rollback: false },
    signature: "",
  };
}

/** When abort skips some children, surface requested vs completed to the model. */
function markPartialAbort(
  result: SubagentResult,
  completed: number,
  requested: number,
): SubagentResult {
  const note: ContentBlock = {
    type: "text",
    text:
      `[aborted] completed ${completed}/${requested} sub-agents before abort. ` +
      `Treat this as incomplete — do not assume the missing children ran.\n`,
  };
  return {
    ...result,
    // Incomplete batch is always "partial" so the model cannot treat
    // an aborted fan-out as a full success/failure of the whole set.
    status: "partial",
    content: [note, ...result.content],
  };
}

export function makeTaskTool(
  submitterOrOptions: MeshSubmitter | MakeTaskToolOptions,
): Tool {
  const submitter: MeshSubmitter =
    "submit" in submitterOrOptions
      ? submitterOrOptions
      : submitterOrOptions.submitter;
  const fanOutRegistry: FanOutRegistry | undefined =
    "submit" in submitterOrOptions
      ? undefined
      : submitterOrOptions.fanOutRegistry;
  const onSubagentComplete: ((result: SubagentResult) => void) | undefined =
    "submit" in submitterOrOptions
      ? undefined
      : submitterOrOptions.onSubagentComplete;
  const reserveSubagentBudget =
    "submit" in submitterOrOptions
      ? undefined
      : submitterOrOptions.reserveSubagentBudget;
  const releaseSubagentBudget =
    "submit" in submitterOrOptions
      ? undefined
      : submitterOrOptions.releaseSubagentBudget;
  const onBackgroundSettle =
    "submit" in submitterOrOptions
      ? undefined
      : submitterOrOptions.onBackgroundSettle;
  const onBackgroundSpawn =
    "submit" in submitterOrOptions
      ? undefined
      : submitterOrOptions.onBackgroundSpawn;
  const maxSubagents: number | undefined =
    "submit" in submitterOrOptions
      ? undefined
      : submitterOrOptions.maxSubagents;
  const maxParallel =
    "submit" in submitterOrOptions
      ? DEFAULT_MAX_PARALLEL_TOOL_CALLS
      : (submitterOrOptions.maxParallel ?? DEFAULT_MAX_PARALLEL_TOOL_CALLS);
  const backgroundJobs =
    "submit" in submitterOrOptions ? undefined : submitterOrOptions.jobs;
  const backgroundMode =
    "submit" in submitterOrOptions
      ? undefined
      : submitterOrOptions.backgroundMode;
  const goalStore =
    "submit" in submitterOrOptions ? undefined : submitterOrOptions.goalStore;
  const emitGoalPhysiology =
    "submit" in submitterOrOptions
      ? undefined
      : submitterOrOptions.emitGoalPhysiology;

  return {
    name: "task",
    description:
      "Spawn one or more sub-agents in NEW sessions (own permission state " +
      "and transcript); they may run on this node or a peer in the mesh. " +
      "For independent work, either emit several task calls in one " +
      "assistant message or pass a tasks array in one call. Foreground " +
      "awaits results; set run_in_background: true to keep working and " +
      "join later with wait_agents / job_wait (settlement notices also " +
      "arrive in-session). Prefer sponsor_goal_id when Objectives are active " +
      "(anti-mitosis — debit local Energy instead of minting a child goal). " +
      VERDICT_IS_PREDICTION,
    parameters: TaskInputSchema,
    output: taskToolOutput,
    isConcurrencySafe: () => true,
    async execute(args, ctx) {
      if (args.background_mode !== undefined && args.run_in_background !== true) {
        return {
          content:
            "background_mode has no effect without run_in_background: true. Set run_in_background, or drop background_mode.",
          isError: true,
        };
      }

      const resolved = resolveInputs(args);
      if ("error" in resolved) {
        return { content: resolved.error, isError: true };
      }
      const inputs = resolved;

      let deadlineWarning: string | undefined;
      for (const input of inputs) {
        const deadlineMode = deadlineEnforcementForInput(submitter, input);
        if (deadlineMode === "not_enforced") {
          return { content: DEADLINE_NOT_ENFORCED_MESSAGE, isError: true };
        }
        if (deadlineMode === "unknown") {
          deadlineWarning = DEADLINE_UNKNOWN_WARNING;
        }
      }

      if (maxSubagents !== undefined && inputs.length > maxSubagents) {
        return {
          content: `maxSubagents reached: ${inputs.length} sub-agents requested (cap is ${maxSubagents}). Refused.`,
          isError: true,
        };
      }

      const unitCost = spawnEnergyCost({
        ...(args.cost_ceiling_usd !== undefined
          ? { costCeilingUsd: args.cost_ceiling_usd }
          : {}),
        ...(args.work_budget !== undefined
          ? { workUnits: args.work_budget }
          : {}),
      });
      const antiMitosisNote = mitosisWarning({
        store: goalStore,
        sponsorGoalId: args.sponsor_goal_id,
        ...(args.work_budget !== undefined
          ? { workBudget: args.work_budget }
          : {}),
      });

      /** Debit sponsor for the true child count (after fan-out expansion). */
      const paySponsor = (
        childCount: number,
      ):
        | { ok: true; energy?: number; cost: number }
        | { ok: false; error: string } => {
        const cost = unitCost * Math.max(1, childCount);
        const sponsored = debitSponsor(
          goalStore,
          args.sponsor_goal_id,
          cost,
        );
        if (!sponsored.ok) return sponsored;
        if (
          sponsored.energy !== undefined &&
          args.sponsor_goal_id !== undefined
        ) {
          emitGoalPhysiology?.({
            phase: "sponsor",
            goalId: args.sponsor_goal_id,
            energy: sponsored.energy,
            cost,
            detail: "task",
          });
        }
        return { ok: true, cost, ...(sponsored.energy !== undefined ? { energy: sponsored.energy } : {}) };
      };

      // ---- background path -------------------------------------------
      if (args.run_in_background === true) {
        if (backgroundJobs === undefined) {
          return {
            content:
              "run_in_background is unavailable: this host did not wire a background job registry.",
            isError: true,
          };
        }
        if (!supportsContinuable(submitter)) {
          return {
            content:
              "run_in_background is unavailable: the configured sub-agent submitter cannot run continuable children.",
            isError: true,
          };
        }
        // Fan-out before debit so Energy matches real child count.
        const backgroundInputs: SubagentInput[] = [];
        for (const input of inputs) {
          if (fanOutRegistry !== undefined) {
            backgroundInputs.push(
              ...resolveFanOutInputs(fanOutRegistry, input),
            );
          } else {
            backgroundInputs.push(input);
          }
        }
        if (
          maxSubagents !== undefined &&
          backgroundInputs.length > maxSubagents
        ) {
          return {
            content: `maxSubagents reached: ${backgroundInputs.length} background sub-agents requested (cap is ${maxSubagents}). Refused.`,
            isError: true,
          };
        }
        const sponsored = paySponsor(backgroundInputs.length);
        if (!sponsored.ok) {
          return { content: sponsored.error, isError: true };
        }
        try {
          const mode = args.background_mode ?? backgroundMode ?? "one-shot";
          const batch: Array<{
            job_id: string;
            agent_id: string;
            status: string;
          }> = [];
          for (const input of backgroundInputs) {
            const admitted = reserveCeilings(
              [input.costCeilingUsd],
              reserveSubagentBudget,
            );
            if (!admitted.ok) {
              releaseCeilings(admitted.reserved, releaseSubagentBudget);
              refundSponsor(goalStore, args.sponsor_goal_id, sponsored.cost);
              return { content: admitted.reason, isError: true };
            }
            const ids: { jobId: string; agentId: string } = {
              jobId: "",
              agentId: "",
            };
            const ceiling = input.costCeilingUsd;
            const s = spawnBackgroundSubagent({
              submitter,
              jobs: backgroundJobs,
              input,
              owner: ctx.session.id,
              mode,
              parentSignal: ctx.abortSignal,
              onResult: (result) => {
                try {
                  onSubagentComplete?.(result);
                } finally {
                  releaseSubagentBudget?.(ceiling);
                }
              },
              ...(onBackgroundSettle !== undefined
                ? {
                    onSettle: (result) => {
                      onBackgroundSettle({
                        jobId: ids.jobId,
                        agentId: ids.agentId,
                        result,
                      });
                    },
                  }
                : {}),
            });
            ids.jobId = s.jobId;
            ids.agentId = s.agentId;
            onBackgroundSpawn?.({
              jobId: s.jobId,
              agentId: s.agentId,
              objective: input.objective,
            });
            batch.push({
              job_id: s.jobId,
              agent_id: s.agentId,
              status: s.status,
            });
          }
          return {
            content: JSON.stringify({
              ...(batch.length === 1
                ? {
                    job_id: batch[0]!.job_id,
                    agent_id: batch[0]!.agent_id,
                    status: batch[0]!.status,
                  }
                : { jobs: batch }),
              mode,
              hint: "wait_agents / job_status / job_output / job_wait observe; job_kill cancels; list_agents finds them later.",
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
          };
        } catch (err) {
          refundSponsor(goalStore, args.sponsor_goal_id, sponsored.cost);
          return {
            content: `failed to start background sub-agent: ${err instanceof Error ? err.message : String(err)}`,
            isError: true,
          };
        }
      }
      // ---- end background path ---------------------------------------

      // Single input + fan-out registry
      if (inputs.length === 1) {
        const baseInput = inputs[0]!;
        let result: SubagentResult;
        let sponsorEnergy: number | undefined;
        let paidSponsorId: string | undefined;
        if (fanOutRegistry?.lookup(baseInput.capabilityTag) !== undefined) {
          const fanInputs = resolveFanOutInputs(fanOutRegistry, baseInput);
          if (fanInputs.length < 1) {
            result = failedResult(
              `FanOutSpec for "${baseInput.capabilityTag}" expanded to 0 children.`,
              "invalid FanOutSpec expand",
            );
          } else if (
            maxSubagents !== undefined &&
            fanInputs.length > maxSubagents
          ) {
            result = failedResult(
              `maxSubagents reached: FanOutSpec for "${baseInput.capabilityTag}" expands to ${fanInputs.length} sub-agents (cap is ${maxSubagents}). Refused.`,
              "maxSubagents exceeded by FanOutSpec",
            );
          } else {
            const sponsored = paySponsor(fanInputs.length);
            if (!sponsored.ok) {
              return { content: sponsored.error, isError: true };
            }
            const fanCeilings = fanInputs.map((i) => i.costCeilingUsd);
            const fanReserve = reserveCeilings(
              fanCeilings,
              reserveSubagentBudget,
            );
            if (!fanReserve.ok) {
              releaseCeilings(fanReserve.reserved, releaseSubagentBudget);
              refundSponsor(goalStore, args.sponsor_goal_id, sponsored.cost);
              return { content: fanReserve.reason, isError: true };
            }
            sponsorEnergy = sponsored.energy;
            paidSponsorId = args.sponsor_goal_id;
            try {
              const results = await mapBoundedParallel(
                fanInputs,
                maxParallel,
                ctx.abortSignal,
                (input) => submitter.submit(input, ctx.abortSignal),
              );
              if (results.length === 0) {
                refundSponsor(goalStore, args.sponsor_goal_id, sponsored.cost);
                return {
                  content:
                    "aborted: no fan-out sub-agents completed before abort",
                  isError: true,
                };
              }
              result = aggregateFanOutResults(results);
              if (results.length < fanInputs.length) {
                result = markPartialAbort(
                  result,
                  results.length,
                  fanInputs.length,
                );
              }
              if (onSubagentComplete) onSubagentComplete(result);
            } finally {
              releaseCeilings(fanCeilings, releaseSubagentBudget);
            }
          }
        } else {
          const sponsored = paySponsor(1);
          if (!sponsored.ok) {
            return { content: sponsored.error, isError: true };
          }
          const oneReserve = reserveCeilings(
            [baseInput.costCeilingUsd],
            reserveSubagentBudget,
          );
          if (!oneReserve.ok) {
            releaseCeilings(oneReserve.reserved, releaseSubagentBudget);
            refundSponsor(goalStore, args.sponsor_goal_id, sponsored.cost);
            return { content: oneReserve.reason, isError: true };
          }
          sponsorEnergy = sponsored.energy;
          paidSponsorId = args.sponsor_goal_id;
          try {
            result = await submitter.submit(baseInput, ctx.abortSignal);
            if (onSubagentComplete) onSubagentComplete(result);
          } finally {
            releaseCeilings(
              [baseInput.costCeilingUsd],
              releaseSubagentBudget,
            );
          }
        }
        return attachTaskMeta(
          result,
          antiMitosisNote,
          paidSponsorId,
          sponsorEnergy,
          deadlineWarning,
        );
      }

      // Multi tasks[] foreground — bounded parallel, then aggregate
      const sponsored = paySponsor(inputs.length);
      if (!sponsored.ok) {
        return { content: sponsored.error, isError: true };
      }
      const multiCeilings = inputs.map((i) => i.costCeilingUsd);
      const multiReserve = reserveCeilings(
        multiCeilings,
        reserveSubagentBudget,
      );
      if (!multiReserve.ok) {
        releaseCeilings(multiReserve.reserved, releaseSubagentBudget);
        refundSponsor(goalStore, args.sponsor_goal_id, sponsored.cost);
        return { content: multiReserve.reason, isError: true };
      }
      try {
        const results = await mapBoundedParallel(
          inputs,
          maxParallel,
          ctx.abortSignal,
          (input) => submitter.submit(input, ctx.abortSignal),
        );
        if (results.length === 0) {
          refundSponsor(goalStore, args.sponsor_goal_id, sponsored.cost);
          return {
            content: "aborted: no sub-agents completed before abort",
            isError: true,
          };
        }
        let result = aggregateFanOutResults(results);
        if (results.length < inputs.length) {
          result = markPartialAbort(result, results.length, inputs.length);
        }
        if (onSubagentComplete) onSubagentComplete(result);
        return attachTaskMeta(
          result,
          antiMitosisNote,
          args.sponsor_goal_id,
          sponsored.energy,
          deadlineWarning,
        );
      } finally {
        releaseCeilings(multiCeilings, releaseSubagentBudget);
      }
    },
  };
}

/** Pre-admit child ceilings; rolls back partial reserves on refuse. */
function reserveCeilings(
  ceilings: ReadonlyArray<number>,
  reserve:
    | ((ceilingUsd: number) => SubagentBudgetAdmit)
    | undefined,
): SubagentBudgetAdmit & { reserved: number[] } {
  if (reserve === undefined) return { ok: true, reserved: [] };
  const reserved: number[] = [];
  for (const c of ceilings) {
    const admitted = reserve(c);
    if (!admitted.ok) {
      return { ok: false, reason: admitted.reason, reserved };
    }
    reserved.push(c);
  }
  return { ok: true, reserved };
}

function releaseCeilings(
  ceilings: ReadonlyArray<number>,
  release: ((ceilingUsd: number) => void) | undefined,
): void {
  if (release === undefined) return;
  for (const c of ceilings) release(c);
}

function attachTaskMeta(
  result: SubagentResult,
  antiMitosisNote: string | undefined,
  sponsorGoalId: string | undefined,
  sponsorEnergy: number | undefined,
  deadlineWarning?: string,
): { content: SubagentResult | Record<string, unknown> } {
  if (
    antiMitosisNote === undefined &&
    sponsorGoalId === undefined &&
    deadlineWarning === undefined
  ) {
    return { content: result };
  }
  return {
    content: {
      ...result,
      ...(antiMitosisNote !== undefined
        ? { anti_mitosis_warning: antiMitosisNote }
        : {}),
      ...(sponsorGoalId !== undefined
        ? { sponsor_goal_id: sponsorGoalId, sponsor_energy: sponsorEnergy }
        : {}),
      ...(deadlineWarning !== undefined
        ? { deadline_warning: deadlineWarning }
        : {}),
    },
  };
}

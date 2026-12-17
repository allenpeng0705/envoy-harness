/**
 * Background (asynchronous) sub-agents.
 *
 * **The problem this solves.** `task` used to be the only way to spawn a
 * child, and it always *awaited* the child's result: the parent's turn
 * was blocked for the child's whole lifetime, including when the child
 * was a long research run the parent did not need immediately. The
 * continuable runtime ({@link ContinuableSubagentRegistry}) already
 * existed and could start a child without blocking, but nothing called
 * it, so the capability was unreachable from the model.
 *
 * **How it fits together.**
 *
 * - `spawnBackgroundSubagent` starts a continuable child and registers it
 *   in the {@link JobRegistry} as a `subagent` job. The registry — not
 *   this module — owns the id, the status, the waiters and the
 *   per-owner cap, so the existing `job_status` / `job_output` /
 *   `job_wait` / `job_kill` / `job_list` tools work on sub-agent jobs
 *   with no change (the registry's own type comment already reserved
 *   `subagent-N` ids).
 * - `makeSubagentControlTools` adds the three control tools over the live
 *   handle registry: `list_agents`, `send_message`, `interrupt_agent`.
 *
 * **Two background modes.**
 *
 * - `one-shot` — the child runs its objective and settles. The job
 *   completes with the final text. This is the default.
 * - `continuable` — the child stays alive after its first turn, so the
 *   parent can steer it with `send_message` (each message is another
 *   turn). The job stays `running` until the child settles or is killed.
 *
 * **`readOutput` is turn-granular, not token-granular.** Output is
 * appended once per completed turn (via the continuable runtime's
 * `onTurn` hook), so `job_output` shows progress between turns but not
 * mid-turn. Streaming mid-turn output would require plumbing the child's
 * tracer; that is a deliberate non-goal here.
 */

import { z } from "zod";

import type {
  JobOutcome,
  JobRegistry,
  JobSnapshot,
  JobStatus,
} from "../jobs/index.js";
import type { Tool, ToolResult } from "../tools/types.js";
import type {
  ContinuableSubmitter,
  ContinuableSubagentHandle,
} from "./continuable.js";
import type {
  MeshSubmitter,
  SubagentInput,
  SubagentResult,
} from "./types.js";
import { jsonObjectOutput } from "../tools/contract.js";

/** How long a background child lives. */
export type SubagentBackgroundMode = "one-shot" | "continuable";

export interface SpawnBackgroundOptions {
  /** A submitter that can run continuable children. */
  submitter: ContinuableSubmitter;
  /** The registry that owns the job identity and lifecycle. */
  jobs: JobRegistry;
  input: SubagentInput;
  /** Default `"one-shot"`. */
  mode?: SubagentBackgroundMode;
  /** Job owner (the parent session id). */
  owner?: string;
  /** Job label. Defaults to the objective. */
  label?: string;
  outputLimitBytes?: number;
  /** Parent abort — propagates to the child. */
  parentSignal?: AbortSignal;
  /**
   * Called once per completed turn with that turn's result. Used by the
   * parent to fold the child's cost into its own tracker. It is **not**
   * called again at settle — the settling result is the last turn's
   * result, so calling back there would double-count.
   */
  onResult?: (result: SubagentResult) => void;
  /** Called once when the child settles (for parent settlement notices). */
  onSettle?: (result: SubagentResult) => void;
}

export interface SpawnBackgroundResult {
  jobId: string;
  /** The child's durable id (also its session id). */
  agentId: string;
  status: JobStatus;
}

/**
 * Start a child in the background and register it as a `subagent` job.
 *
 * The child is created **inside** `jobs.start`'s `run()` hook, so the
 * registry's per-owner cap is enforced *before* a child exists. Creating
 * it first and registering second would leak a running child whenever
 * the cap rejected the job.
 */
export function spawnBackgroundSubagent(
  options: SpawnBackgroundOptions,
): SpawnBackgroundResult {
  const mode: SubagentBackgroundMode = options.mode ?? "one-shot";
  let handle: ContinuableSubagentHandle | undefined;
  let cancelRequested = false;
  /**
   * How much of the child's output has been handed out. `job_output`
   * promises "new output since the last read", and bash jobs honour that
   * with a consuming cursor, so a sub-agent job must too — otherwise a
   * poller would re-print the whole transcript on every read.
   */
  let consumed = 0;

  const jobId = options.jobs.start({
    kind: "subagent",
    label: options.label ?? options.input.objective,
    ...(options.owner !== undefined ? { owner: options.owner } : {}),
    ...(options.outputLimitBytes !== undefined
      ? { outputLimitBytes: options.outputLimitBytes }
      : {}),
    run: () => {
      // Child turn results carry cumulative session costUsd. Fold only
      // the delta into the parent so multi-turn continuable children
      // cannot double-charge maxCostUsd.
      let chargedCostUsd = 0;
      handle = options.submitter.submitContinuable(options.input, {
        autoSettleAfterIdle: mode === "one-shot",
        onTurn: (result) => {
          try {
            const delta = Math.max(0, result.costUsd - chargedCostUsd);
            chargedCostUsd = result.costUsd;
            options.onResult?.(
              delta === result.costUsd
                ? result
                : { ...result, costUsd: delta },
            );
          } catch {
            // A host callback must not break the child.
          }
        },
        ...(options.parentSignal !== undefined
          ? { parentSignal: options.parentSignal }
          : {}),
        ...(options.owner !== undefined
          ? { ownerSessionId: options.owner }
          : {}),
      });
      const child = handle;
      return {
        cancel: (reason) => {
          cancelRequested = true;
          child.interrupt(reason ?? "cancelled by job_kill");
        },
        // The runtime owns the buffer: completed turns plus the in-flight
        // turn's streamed text, so a read shows progress within a turn.
        readOutput: () => {
          const full = child.output();
          // The runtime keeps a bounded tail, so the buffer can shrink.
          // Re-emit rather than silently lose the reader's place.
          if (full.length < consumed) consumed = 0;
          const delta = full.slice(consumed);
          consumed = full.length;
          return delta;
        },
        done: child.waitSettle().then((result): JobOutcome => {
          try {
            options.onSettle?.(result);
          } catch {
            // Host notice callback must not break job settlement.
          }
          return {
            status: cancelRequested
              ? "killed"
              : result.status === "failed" || result.status === "partial"
                ? "failed"
                : "completed",
            detail: `subagent ${child.id} settled ${result.status}`,
            output: child.output(),
          };
        }),
      };
    },
  });

  if (handle === undefined) {
    // `run()` is invoked synchronously by `start`, so this is unreachable
    // — but returning an id for a child that does not exist would be a
    // silent lie, so fail loudly instead.
    throw new Error("spawnBackgroundSubagent: submitter did not start a child");
  }

  return {
    jobId,
    agentId: handle.id,
    status: options.jobs.get(jobId, options.owner).status,
  };
}

// ---------------------------------------------------------------------------
// Control tools
// ---------------------------------------------------------------------------

/** A submitter that can also be listed and steered. */
export type SteerableSubmitter = MeshSubmitter & Partial<ContinuableSubmitter>;

/**
 * Optional probe for composite submitters (e.g. {@link SubagentProviderRegistry})
 * that always expose `submitContinuable` / `getHandle` but may have no
 * continuable provider underneath.
 */
export type ContinuableCapabilityProbe = {
  hasContinuableProvider(): boolean;
};

/** True when the submitter can serve background/steerable children. */
export function supportsContinuable(
  submitter: MeshSubmitter,
): submitter is SteerableSubmitter & ContinuableSubmitter {
  const probe = submitter as MeshSubmitter & Partial<ContinuableCapabilityProbe>;
  if (typeof probe.hasContinuableProvider === "function") {
    return probe.hasContinuableProvider();
  }
  return (
    typeof (submitter as Partial<ContinuableSubmitter>).submitContinuable ===
      "function" &&
    typeof (submitter as Partial<ContinuableSubmitter>).getHandle === "function"
  );
}

function errResult(message: string): ToolResult {
  return { content: message, isError: true };
}

const ListAgentsParams = z.object({});
const SendMessageParams = z.object({
  agent_id: z.string().describe("Child id from list_agents or the task result"),
  message: z.string().min(1).describe("The follow-up instruction"),
  delivery: z
    .enum(["queue", "trigger"])
    .optional()
    .describe(
      "queue: enqueue only (do not wake an idle child). " +
        "trigger: enqueue and ensure the child runs (default).",
    ),
});
const InterruptAgentParams = z.object({
  agent_id: z.string().describe("Child id from list_agents or the task result"),
  reason: z.string().optional().describe("Why it was interrupted"),
});

/**
 * The three control tools: `list_agents`, `send_message`,
 * `interrupt_agent`.
 *
 * A child cannot use these on its parent: the child is a separate `Agent`
 * with its own tool registry, and this factory is registered by the
 * parent's `Agent`. Parent→child steering is the scope here.
 */
const WaitAgentsParams = z.object({
  job_ids: z
    .array(z.string().min(1))
    .optional()
    .describe("Background job ids returned by task (run_in_background)."),
  agent_ids: z
    .array(z.string().min(1))
    .optional()
    .describe(
      "Child agent ids from list_agents / task. Resolved via the " +
        "continuable handle registry when still live.",
    ),
  timeout_ms: z
    .number()
    .int()
    .positive()
    .optional()
    .describe(
      "Max wait per target in ms. Default 120000. Timed-out targets " +
        "return status timed_out without cancelling the child.",
    ),
});

/**
 * Lean join tool: wait for background job ids and/or agent ids to settle.
 * Registered when the host wires both a continuable submitter and jobs.
 */
export function makeWaitAgentsTool(options: {
  submitter: SteerableSubmitter;
  jobs: JobRegistry;
  /** Caller session id for FOREIGN_OWNER checks on shared submitters. */
  callerSessionId?: string;
}): Tool<typeof WaitAgentsParams> {
  const { submitter, jobs } = options;
  return {
    name: "wait_agents",
    description:
      "Wait until the given background sub-agent jobs (and/or live agent " +
      "ids) settle, then return their status and a truncated output " +
      "excerpt. Prefer this over busy-polling job_status. Does not cancel " +
      "timed-out children.",
    parameters: WaitAgentsParams,
    output: jsonObjectOutput,
    async execute(args, ctx): Promise<ToolResult> {
      const jobIds = args.job_ids ?? [];
      const agentIds = args.agent_ids ?? [];
      if (jobIds.length === 0 && agentIds.length === 0) {
        return errResult("wait_agents requires job_ids and/or agent_ids");
      }
      const timeoutMs = args.timeout_ms ?? 120_000;
      const owner = options.callerSessionId ?? ctx.session.id;

      const waitOneJob = async (
        id: string,
      ): Promise<Record<string, unknown>> => {
        try {
          const snap: JobSnapshot = await jobs.wait(
            id,
            timeoutMs,
            owner,
            ctx.abortSignal,
          );
          let output = "";
          try {
            output = jobs.read(id, owner).text;
          } catch {
            /* ignore */
          }
          return {
            kind: "job",
            id,
            status: snap.status,
            ...(snap.detail !== undefined ? { detail: snap.detail } : {}),
            output: truncate(output, 1500),
          };
        } catch (err) {
          const code =
            err instanceof Error && "code" in err
              ? String((err as { code?: string }).code)
              : "";
          const msg = err instanceof Error ? err.message : String(err);
          // Abort before timeout: JobRegistry maps abort to WAIT_ABORTED
          // (or a reason Error); older paths may still say "wait aborted".
          if (
            ctx.abortSignal.aborted ||
            code === "WAIT_ABORTED" ||
            /wait aborted/i.test(msg)
          ) {
            return {
              kind: "job",
              id,
              status: "interrupted",
              error: "wait interrupted by abort",
            };
          }
          if (code === "WAIT_TIMEOUT" || /timed out/i.test(msg)) {
            return { kind: "job", id, status: "timed_out", error: msg };
          }
          return { kind: "job", id, status: "error", error: msg };
        }
      };

      const waitOneAgent = async (
        id: string,
      ): Promise<Record<string, unknown>> => {
        const handle = submitter.getHandle?.(id);
        if (handle === undefined) {
          return {
            kind: "agent",
            id,
            status: "unknown",
            error:
              "no continuable child with that id (it may have settled — use job_ids)",
          };
        }
        const childOwner = handle.status().ownerSessionId;
        if (
          childOwner !== undefined &&
          childOwner !== owner
        ) {
          return {
            kind: "agent",
            id,
            status: "error",
            error: `child '${id}' is owned by another session`,
          };
        }
        try {
          const result = await handle.waitSettle({
            timeoutMs,
            signal: ctx.abortSignal,
          });
          const text = result.content
            .filter(
              (b): b is { type: "text"; text: string } => b.type === "text",
            )
            .map((b) => b.text)
            .join("\n");
          return {
            kind: "agent",
            id,
            status: result.status,
            output: truncate(text, 1500),
          };
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err);
          if (
            ctx.abortSignal.aborted ||
            /wait aborted/i.test(msg) ||
            /aborted/i.test(msg)
          ) {
            return {
              kind: "agent",
              id,
              status: "interrupted",
              error: "wait interrupted by abort",
            };
          }
          if (/timed out/i.test(msg)) {
            return { kind: "agent", id, status: "timed_out" };
          }
          return { kind: "agent", id, status: "error", error: msg };
        }
      };

      const settled = await Promise.all([
        ...jobIds.map(waitOneJob),
        ...agentIds.map(waitOneAgent),
      ]);
      return { content: JSON.stringify({ results: settled }) };
    },
  };
}

function truncate(text: string, max: number): string {
  if (text.length <= max) return text;
  return `${text.slice(0, max)}…`;
}

export function makeSubagentControlTools(
  submitter: SteerableSubmitter,
  options?: {
    jobs?: JobRegistry;
    /** Wave 4 — durable child snapshots for generation fencing. */
    getPendingChildren?: () => ReadonlyArray<{
      sessionId: string;
      status: string;
      generation?: number;
    }>;
    /** Caller session id for FOREIGN_OWNER checks on shared submitters. */
    callerSessionId?: string;
  },
): Tool[] {
  const resolveOwnedHandle = (
    agentId: string,
  ): ContinuableSubagentHandle | { error: string } => {
    const handle = submitter.getHandle?.(agentId);
    if (handle === undefined) {
      return {
        error: `no continuable child '${agentId}' in this session (it may have settled, or been started without run_in_background)`,
      };
    }
    const owner = handle.status().ownerSessionId;
    const caller = options?.callerSessionId;
    if (
      caller !== undefined &&
      owner !== undefined &&
      owner !== caller
    ) {
      return {
        error: `child '${agentId}' is owned by another session`,
      };
    }
    return handle;
  };

  const listAgents: Tool<typeof ListAgentsParams> = {
    name: "list_agents",
    description:
      "List the child agents this session has spawned, with their durable " +
      "id, status, objective and cost. Use it to find the id for " +
      "send_message / interrupt_agent, or to check whether a background " +
      "child is still running.",
    parameters: ListAgentsParams,
    output: jsonObjectOutput,
    isConcurrencySafe: () => true,
    async execute(): Promise<ToolResult> {
      let records =
        typeof submitter.listSubagents === "function"
          ? [...submitter.listSubagents()]
          : [];
      const caller = options?.callerSessionId;
      if (caller !== undefined) {
        records = records.filter(
          (r) =>
            r.ownerSessionId === undefined || r.ownerSessionId === caller,
        );
      }
      return {
        content: JSON.stringify({
          agents: records.map((r) => ({
            id: r.sessionId,
            capability_tag: r.capabilityTag,
            objective: r.objective,
            status: r.status,
            started_at: r.startedAt,
            ...(r.completedAt !== undefined
              ? { completed_at: r.completedAt }
              : {}),
            ...(r.costUsd !== undefined ? { cost_usd: r.costUsd } : {}),
            ...(r.durationMs !== undefined ? { duration_ms: r.durationMs } : {}),
          })),
        }),
      };
    },
  };

  const sendMessage: Tool<typeof SendMessageParams> = {
    name: "send_message",
    description:
      "Send a follow-up message to a continuable child agent. The message " +
      "is enqueued on the child's inbox; use delivery: \"trigger\" (default) " +
      "to wake an idle child, or delivery: \"queue\" to enqueue without " +
      "starting a turn. Only works on children started with " +
      "`run_in_background` in `continuable` mode (a one-shot child has " +
      "already settled).",
    parameters: SendMessageParams,
    output: jsonObjectOutput,
    async execute(args): Promise<ToolResult> {
      const resolved = resolveOwnedHandle(args.agent_id);
      if ("error" in resolved) return errResult(resolved.error);
      const handle = resolved;
      // Wave 4 — generation fence.
      const pending = options?.getPendingChildren?.() ?? [];
      const snapChild = pending.find((c) => c.sessionId === args.agent_id);
      if (snapChild?.status === "stale") {
        return errResult(
          `child '${args.agent_id}' is stale after resume; refuse steer (generation fence)`,
        );
      }
      const liveGen = handle.status().generation;
      if (
        snapChild?.generation !== undefined &&
        liveGen !== undefined &&
        snapChild.generation !== liveGen
      ) {
        return errResult(
          `child '${args.agent_id}' generation mismatch ` +
            `(snapshot ${snapChild.generation} vs live ${liveGen}); refuse steer`,
        );
      }
      const delivery = args.delivery ?? "trigger";
      try {
        await handle.send(args.message, { delivery });
      } catch (err) {
        return errResult(err instanceof Error ? err.message : String(err));
      }
      return {
        content: JSON.stringify({
          queued: true,
          delivery,
          agent_id: args.agent_id,
          status: handle.status().status,
        }),
      };
    },
  };

  const interruptAgent: Tool<typeof InterruptAgentParams> = {
    name: "interrupt_agent",
    description:
      "Stop a child agent's current turn. Use this when the child is going " +
      "the wrong way and you want to redirect it with send_message. " +
      "To cancel the child's background job entirely, use job_kill on its " +
      "job id instead.",
    parameters: InterruptAgentParams,
    output: jsonObjectOutput,
    async execute(args): Promise<ToolResult> {
      const resolved = resolveOwnedHandle(args.agent_id);
      if ("error" in resolved) {
        return errResult(
          resolved.error.includes("owned by another")
            ? resolved.error
            : `no continuable child '${args.agent_id}' in this session (it may have settled)`,
        );
      }
      const handle = resolved;
      handle.interrupt(args.reason);
      return {
        content: JSON.stringify({
          interrupted: true,
          agent_id: args.agent_id,
          status: handle.status().status,
        }),
      };
    },
  };

  const tools: Tool[] = [listAgents, sendMessage, interruptAgent];
  if (options?.jobs !== undefined) {
    tools.push(
      makeWaitAgentsTool({
        submitter,
        jobs: options.jobs,
        ...(options.callerSessionId !== undefined
          ? { callerSessionId: options.callerSessionId }
          : {}),
      }),
    );
  }
  return tools;
}

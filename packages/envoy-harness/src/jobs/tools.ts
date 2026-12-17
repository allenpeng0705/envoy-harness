/**
 * Phase C / Item 7 — model-facing job tools.
 */

import { z } from "zod";

import type { Tool, ToolResult } from "../tools/types.js";
import { createProcessJobHooks } from "./process-provider.js";
import type { JobRegistry, JobSnapshot } from "./types.js";
import { JobError } from "./types.js";
import { jsonObjectOutput } from "../tools/contract.js";

function publicSnap(s: JobSnapshot): Record<string, unknown> {
  return {
    id: s.id,
    kind: s.kind,
    label: s.label,
    status: s.status,
    ...(s.detail !== undefined ? { detail: s.detail } : {}),
    startedAt: s.startedAt,
    ...(s.finishedAt !== undefined ? { finishedAt: s.finishedAt } : {}),
  };
}

function errResult(err: unknown): ToolResult {
  if (err instanceof JobError) {
    return {
      content: `job error (${err.code}): ${err.message}`,
      isError: true,
    };
  }
  return {
    content: err instanceof Error ? err.message : String(err),
    isError: true,
  };
}

/** Build the six job tools bound to a registry. */
export function makeJobTools(registry: JobRegistry): Tool[] {
  const jobStart: Tool = {
    name: "job_start",
    description:
      "Start a background shell job. Returns a job id immediately; " +
      "use job_status / job_output / job_wait / job_kill to observe it.",
    parameters: z.object({
      command: z.string().describe("Shell command to run in the background"),
      label: z
        .string()
        .optional()
        .describe("Optional one-line label (defaults to the command)"),
      outputLimitBytes: z
        .number()
        .int()
        .positive()
        .optional()
        .describe("Cap retained output bytes (default 256KiB)"),
    }),
    output: jsonObjectOutput,
    async execute(args, ctx): Promise<ToolResult> {
      try {
        const label = args.label ?? args.command;
        const id = registry.start({
          kind: "bash",
          label,
          ...(args.outputLimitBytes !== undefined
            ? { outputLimitBytes: args.outputLimitBytes }
            : {}),
          owner: ctx.session.id,
          run: () =>
            createProcessJobHooks({
              command: args.command,
              cwd: ctx.cwd,
              ...(args.outputLimitBytes !== undefined
                ? { outputLimitBytes: args.outputLimitBytes }
                : {}),
            }),
        });
        return {
          content: JSON.stringify({
            id,
            ...publicSnap(registry.get(id, ctx.session.id)),
          }),
        };
      } catch (err) {
        return errResult(err);
      }
    },
  };

  const jobStatus: Tool = {
    name: "job_status",
    description: "Get a snapshot of one background job by id.",
    parameters: z.object({
      id: z.string().describe("Job id from job_start"),
    }),
    output: jsonObjectOutput,
    isConcurrencySafe: () => true,
    async execute(args, ctx): Promise<ToolResult> {
      try {
        return {
          content: JSON.stringify(
            publicSnap(registry.get(args.id, ctx.session.id)),
          ),
        };
      } catch (err) {
        return errResult(err);
      }
    },
  };

  const jobOutput: Tool = {
    name: "job_output",
    description:
      "Read new output from a background job since the last read " +
      "(consuming cursor). Set wait: true only when you are genuinely " +
      "blocked on the job finishing; a timed-out wait leaves the job " +
      "running.",
    parameters: z.object({
      id: z.string().describe("Job id from job_start"),
      wait: z
        .boolean()
        .optional()
        .describe(
          "When true, block until the job finishes or timeout_ms expires. " +
            "Defaults to false.",
        ),
      timeout_ms: z
        .number()
        .int()
        .positive()
        .optional()
        .describe(
          "Max wait in ms when wait: true (default 30000, capped at 600000).",
        ),
    }),
    output: jsonObjectOutput,
    async execute(args, ctx): Promise<ToolResult> {
      try {
        if (args.wait === true) {
          const timeoutMs = Math.min(args.timeout_ms ?? 30_000, 600_000);
          registry.beginSettlementSuppress(args.id);
          try {
            await registry.wait(
              args.id,
              timeoutMs,
              ctx.session.id,
              ctx.abortSignal,
            );
          } catch (err) {
            // Timed-out / aborted waits still return current output + snapshot
            // (DeepSeek-style): the job keeps running; the model decides next.
            if (
              err instanceof JobError &&
              (err.code === "WAIT_TIMEOUT" || err.code === "WAIT_ABORTED")
            ) {
              const read = registry.read(args.id, ctx.session.id);
              return {
                content: JSON.stringify({
                  text: read.text.length > 0 ? read.text : "(no new output)",
                  snapshot: publicSnap(read.snapshot),
                  wait: err.code === "WAIT_ABORTED" ? "interrupted" : "timed_out",
                }),
              };
            }
            if (ctx.abortSignal.aborted) {
              const read = registry.read(args.id, ctx.session.id);
              return {
                content: JSON.stringify({
                  text: read.text.length > 0 ? read.text : "(no new output)",
                  snapshot: publicSnap(read.snapshot),
                  wait: "interrupted",
                }),
              };
            }
            throw err;
          } finally {
            registry.endSettlementSuppress(args.id);
          }
        }
        const read = registry.read(args.id, ctx.session.id);
        return {
          content: JSON.stringify({
            text: read.text.length > 0 ? read.text : "(no new output)",
            snapshot: publicSnap(read.snapshot),
          }),
        };
      } catch (err) {
        return errResult(err);
      }
    },
  };

  const jobWait: Tool = {
    name: "job_wait",
    description:
      "Wait for a background job to finish (does not cancel it). " +
      "Returns the terminal snapshot or a timeout error.",
    parameters: z.object({
      id: z.string().describe("Job id from job_start"),
      timeoutMs: z
        .number()
        .int()
        .positive()
        .optional()
        .describe("Max wait in ms (default 60000)"),
    }),
    output: jsonObjectOutput,
    async execute(args, ctx): Promise<ToolResult> {
      try {
        const snap = await registry.wait(
          args.id,
          args.timeoutMs ?? 60_000,
          ctx.session.id,
          ctx.abortSignal,
        );
        return { content: JSON.stringify(publicSnap(snap)) };
      } catch (err) {
        return errResult(err);
      }
    },
  };

  const jobKill: Tool = {
    name: "job_kill",
    description: "Request cancellation of a background job.",
    parameters: z.object({
      id: z.string().describe("Job id from job_start"),
      reason: z.string().optional().describe("Optional cancel reason"),
    }),
    output: jsonObjectOutput,
    async execute(args, ctx): Promise<ToolResult> {
      try {
        registry.markSettlementKilledByModel(args.id);
        const result = registry.kill(args.id, ctx.session.id, args.reason);
        return {
          content: JSON.stringify({
            result,
            snapshot: publicSnap(registry.get(args.id, ctx.session.id)),
          }),
        };
      } catch (err) {
        return errResult(err);
      }
    },
  };

  const jobList: Tool = {
    name: "job_list",
    description:
      "List background jobs visible to this session (owned + unowned).",
    parameters: z.object({}),
    output: jsonObjectOutput,
    isConcurrencySafe: () => true,
    async execute(_args, ctx): Promise<ToolResult> {
      try {
        const list = registry.list(ctx.session.id).map(publicSnap);
        return { content: JSON.stringify({ jobs: list }) };
      } catch (err) {
        return errResult(err);
      }
    },
  };

  return [jobStart, jobStatus, jobOutput, jobWait, jobKill, jobList];
}

/** Register all job tools on a tool registry. */
export function registerJobTools(
  tools: { register(tool: Tool): unknown },
  registry: JobRegistry,
): void {
  for (const tool of makeJobTools(registry)) {
    tools.register(tool);
  }
}

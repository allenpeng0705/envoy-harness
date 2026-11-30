/**
 * R4.17 — explicit workflow orchestration over {@link MeshSubmitter}.
 *
 * Complements F10.4 opaque capability fan-out and R4.8 Team DAGs with
 * host/model-facing `parallel(tasks)` and `pipeline(steps)`.
 */

import type { ContentBlock } from "../tools/types.js";
import { aggregateFanOutResults } from "./fan-out.js";
import type { MeshSubmitter, SubagentInput, SubagentResult } from "./types.js";

/** One unit of work for {@link parallel} / {@link pipeline}. */
export type WorkflowTask = SubagentInput;

export interface WorkflowRunOptions {
  /** Abort for all in-flight / remaining submits. */
  signal?: AbortSignal;
  /**
   * Cap on concurrent tasks in {@link parallel}. Default: no cap
   * beyond `tasks.length`. When set and `tasks.length` exceeds it,
   * throws (refuse-all, same teaching signal as F10.2 maxSubagents).
   */
  maxSubagents?: number;
  /**
   * Wave 3 — shared work units across children. Each admitted child
   * consumes 1; when exhausted, remaining children are skipped.
   */
  workBudget?: number;
  /**
   * Wave 3 — shared token budget across children. Consumes
   * `result.usage` input+output when present; stops admitting when exhausted.
   */
  tokenBudget?: number;
  /** Fired after each pipeline step (and each parallel settle). */
  onTaskComplete?: (
    result: SubagentResult,
    index: number,
    task: WorkflowTask,
  ) => void;
}

function usageTokens(result: SubagentResult): number {
  const u = (result as { usage?: { inputTokens?: number; outputTokens?: number } })
    .usage;
  if (u === undefined) return 0;
  return (u.inputTokens ?? 0) + (u.outputTokens ?? 0);
}

export interface WorkflowParallelResult {
  /** Per-task results in input order. */
  results: ReadonlyArray<SubagentResult>;
  /** Aggregated view (same rules as F10.4 `aggregateFanOutResults`). */
  aggregated: SubagentResult;
}

/**
 * Run tasks concurrently via `Promise.all`.
 * Optional `preferredPeerId` on each task routes when a peer
 * submitter is configured (Package 1 tests stay local-only).
 */
export async function parallel(
  submitter: MeshSubmitter,
  tasks: ReadonlyArray<WorkflowTask>,
  options: WorkflowRunOptions = {},
): Promise<WorkflowParallelResult & { budgetExhausted?: boolean }> {
  if (tasks.length === 0) {
    throw new Error("workflow.parallel: tasks must be non-empty");
  }
  if (
    options.maxSubagents !== undefined &&
    tasks.length > options.maxSubagents
  ) {
    throw new Error(
      `workflow.parallel: ${tasks.length} tasks exceed maxSubagents=${options.maxSubagents}`,
    );
  }
  const signal = options.signal ?? new AbortController().signal;
  let workLeft = options.workBudget;
  let tokensLeft = options.tokenBudget;
  let budgetExhausted = false;
  const slots: Array<SubagentResult | undefined> = new Array(tasks.length);
  const inFlight = new Set<Promise<void>>();
  let next = 0;
  // tokenBudget is observed after settle — admit one-at-a-time so a
  // parallel wave cannot overshoot before any usage is known. Without
  // a token budget, run the full admitted set concurrently.
  const concurrency =
    options.tokenBudget !== undefined ? 1 : Math.max(1, tasks.length);

  const start = (index: number): void => {
    const task = tasks[index]!;
    if (workLeft !== undefined) workLeft -= 1;
    const p = (async () => {
      const result = await submitter.submit(task, signal);
      slots[index] = result;
      if (tokensLeft !== undefined) {
        tokensLeft -= usageTokens(result);
        if (tokensLeft <= 0) budgetExhausted = true;
      }
      options.onTaskComplete?.(result, index, task);
    })().finally(() => {
      inFlight.delete(p);
    });
    inFlight.add(p);
  };

  while (next < tasks.length || inFlight.size > 0) {
    while (
      next < tasks.length &&
      inFlight.size < concurrency &&
      !signal.aborted &&
      (workLeft === undefined || workLeft > 0) &&
      (tokensLeft === undefined || tokensLeft > 0)
    ) {
      start(next);
      next += 1;
    }
    if (
      next < tasks.length &&
      inFlight.size === 0 &&
      ((workLeft !== undefined && workLeft <= 0) ||
        (tokensLeft !== undefined && tokensLeft <= 0) ||
        signal.aborted)
    ) {
      budgetExhausted =
        budgetExhausted ||
        (workLeft !== undefined && workLeft <= 0) ||
        (tokensLeft !== undefined && tokensLeft <= 0);
      break;
    }
    if (inFlight.size === 0) break;
    await Promise.race(inFlight);
  }

  const results = slots.filter((r): r is SubagentResult => r !== undefined);
  return {
    results,
    aggregated: aggregateFanOutResults(results),
    ...(budgetExhausted ? { budgetExhausted: true } : {}),
  };
}

function textFromResult(result: SubagentResult): string {
  const parts: string[] = [];
  for (const b of result.content as ReadonlyArray<ContentBlock>) {
    if (b.type === "text") parts.push(b.text);
  }
  return parts.join("\n").trim();
}

/**
 * Run steps sequentially. Each step after the first receives prior
 * step text appended under "Context from previous step:".
 * Stops early if a step fails (`status === "failed"`).
 */
export async function pipeline(
  submitter: MeshSubmitter,
  steps: ReadonlyArray<WorkflowTask>,
  options: WorkflowRunOptions = {},
): Promise<{
  results: ReadonlyArray<SubagentResult>;
  final: SubagentResult;
  budgetExhausted?: boolean;
}> {
  if (steps.length === 0) {
    throw new Error("workflow.pipeline: steps must be non-empty");
  }
  if (
    options.maxSubagents !== undefined &&
    steps.length > options.maxSubagents
  ) {
    throw new Error(
      `workflow.pipeline: ${steps.length} steps exceed maxSubagents=${options.maxSubagents}`,
    );
  }
  const signal = options.signal ?? new AbortController().signal;
  const results: SubagentResult[] = [];
  let priorText = "";
  let workLeft = options.workBudget;
  let tokensLeft = options.tokenBudget;
  let budgetExhausted = false;

  for (let i = 0; i < steps.length; i++) {
    if (workLeft !== undefined && workLeft <= 0) {
      budgetExhausted = true;
      break;
    }
    if (tokensLeft !== undefined && tokensLeft <= 0) {
      budgetExhausted = true;
      break;
    }
    if (workLeft !== undefined) workLeft -= 1;
    const step = steps[i]!;
    const objective =
      priorText.length > 0
        ? `${step.objective}\n\nContext from previous step:\n${priorText}`
        : step.objective;
    const input: SubagentInput = { ...step, objective };
    const result = await submitter.submit(input, signal);
    if (tokensLeft !== undefined) {
      tokensLeft -= usageTokens(result);
    }
    results.push(result);
    options.onTaskComplete?.(result, i, step);
    if (result.status === "failed") {
      return {
        results,
        final: result,
        ...(budgetExhausted ? { budgetExhausted: true } : {}),
      };
    }
    priorText = textFromResult(result) || priorText;
  }
  return {
    results,
    final: results[results.length - 1]!,
    ...(budgetExhausted ? { budgetExhausted: true } : {}),
  };
}

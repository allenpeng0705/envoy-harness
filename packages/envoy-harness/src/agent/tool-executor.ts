/**
 * ToolExecutor — the per-tool-call execution seam
 * extracted from `agent.ts` in T2.3.
 *
 * **What it does (per design §3.4 step 5):**
 * 1. Fire `PreToolUse` hook; abort on `block`.
 * 2. If the hook returned `ask`, call the host's
 *    `askHandler`; on `deny` abort; on `modify`
 *    replace the args.
 * 3. Validate args against the tool's zod schema.
 * 4. Execute the tool. Catch errors → `isError: true`.
 *    Then check a successful `content` against `tool.output`.
 * 5. Emit `tool_call` + `tool_result` trace events.
 * 6. Fire `PostToolUse` hook; honor `modify`.
 * 7. Append the `tool_result` to the session.
 *
 * **Why a separate class (T2.3 + T3.1 plan):** the
 * agent loop's `executeToolCall` is ~220 lines and
 * the only seam in the loop that needs to be
 * reachable from a mesh-side hook surface (the
 * F10.3+ RemoteMeshSubmitter runs the same flow
 * for sub-agents, but today the code is inlined
 * inside Agent). Extracting the class makes:
 * - the unit test surface smaller (a ToolExecutor
 *   can be tested in isolation with a fake context;
 *   today the test goes through Agent)
 * - the seam explicit (the host / mesh can replace
 *   or wrap the executor without forking Agent)
 * - T3.1's full `agent.ts` split (ToolExecutor +
 *   RunState + facade) easier — the executor
 *   already lives in its own file
 *
 * **Pure refactor:** no behavior change. The Agent
 * keeps the same public API; the private methods
 * are now on ToolExecutor and called via the
 * instance.
 */
import type { HookDecision } from "../hooks/index.js";
import type { Session } from "../session.js";
import type { ContentBlock, ToolRegistry } from "../tools/index.js";
import { acceptToolResult, relaxOptionalNulls, toolFailureMessage } from "../tools/contract.js";
import type {
  AskForApproval,
  AskHandler,
  AskRequest,
  SandboxPolicy,
} from "../types.js";
import type { SandboxExecutor } from "../sandbox/types.js";
import type { TraceEvent } from "../trace/index.js";
import type { MeshSubmitter } from "../subagent/index.js";
import {
  estimateFanOutChildren,
  type FanOutRegistry,
} from "../subagent/fan-out.js";
// T3.12: import the constant rather than hardcoding
// the `"mcp__"` prefix literal in the routing check
// (the audit-pass #2 finding). If MCP_TOOL_PREFIX
// ever changes, the routing check stays in sync
// with the name-construction in run-loop.ts:115.
import { MCP_TOOL_PREFIX } from "../mcp/types.js";
import { collaborationModeBlockReason } from "../plan/tool-policy.js";
import {
  durabilityToolRefusalMessage,
  ensureDurable,
} from "./durability.js";
import {
  fireNotification,
  firePermissionRequest,
  fireSubagentStop,
} from "../hooks/lifecycle.js";
import { runWithToolTimeout } from "./tool-timeout.js";
import { inferToolNameFromArgs } from "./tool-name-inference.js";
import {
  createToolCallSurfaces,
  type ToolCallSurfaces,
} from "./sandbox-escalation-wiring.js";
import type { ToolResultMeta } from "../tools/types.js";
import {
  DEFAULT_MAX_PARALLEL_TOOL_CALLS,
  runToolGroupInModelOrder,
  type ToolResultSink,
} from "./tool-scheduler.js";

// Re-exported so the public API keeps a single import path for hosts
// that already pull these from the executor module.
export {
  DEFAULT_MAX_PARALLEL_TOOL_CALLS,
  type PendingToolResult,
  type ToolResultSink,
} from "./tool-scheduler.js";
export { inferToolNameFromArgs } from "./tool-name-inference.js";

/**
 * Best-effort planned child count for a `task` / `workflow` tool call.
 * Uses `tasks[]` length when present; expands host fan-out (dynamic
 * count / expand / one nested tier) when a registry is provided.
 * Workflow never fan-outs — count is always `tasks.length`.
 */
export function estimateSubagentChildren(
  call: Extract<ContentBlock, { type: "tool_call" }>,
  fanOut?: FanOutRegistry,
): number {
  if (call.name !== "task" && call.name !== "workflow") return 0;
  const args = call.args;
  if (args === null || typeof args !== "object" || Array.isArray(args)) {
    return call.name === "task" ? 1 : 0;
  }
  const a = args as {
    tasks?: Array<{
      capability_tag?: string;
      objective?: string;
      cost_ceiling_usd?: number;
      deadline_ms?: number;
    }>;
    capability_tag?: string;
    objective?: string;
    cost_ceiling_usd?: number;
    deadline_ms?: number;
  };

  const countFor = (
    tag: string | undefined,
    objective: string,
    cost: number,
    deadline: number,
  ): number => {
    if (tag === undefined || fanOut === undefined) return 1;
    return estimateFanOutChildren(fanOut, {
      capabilityTag: tag,
      objective,
      costCeilingUsd: cost,
      deadlineMs: deadline,
    });
  };

  if (Array.isArray(a.tasks) && a.tasks.length > 0) {
    if (call.name === "workflow") return a.tasks.length;
    let n = 0;
    for (const t of a.tasks) {
      n += countFor(
        t.capability_tag ?? a.capability_tag,
        t.objective ?? a.objective ?? "x",
        t.cost_ceiling_usd ?? a.cost_ceiling_usd ?? 1,
        t.deadline_ms ?? a.deadline_ms ?? 1_000,
      );
    }
    return n;
  }
  if (call.name === "workflow") return 0;
  return countFor(
    a.capability_tag,
    a.objective ?? "x",
    a.cost_ceiling_usd ?? 1,
    a.deadline_ms ?? 1_000,
  );
}

/**
 * The dependencies ToolExecutor reads from the
 * owning Agent. Held by reference (readonly); the
 * Agent mutates them in place (e.g. counters).
 *
 * **Why a context interface, not the Agent itself:**
 * passing `Agent` would create a circular import
 * and would let the executor reach into agent
 * internals it shouldn't (cost tracking, the
 * result builder, etc.). The context is the
 * narrowest possible seam.
 *
 * **Why some fields are getter functions, not values:**
 * `sandboxPolicy`, `approval`, and `askHandler` can
 * change at runtime (the REPL's `/sandbox`,
 * `/approval`, and a future `/askHandler` slash
 * command). The context holds getter functions
 * so the executor always reads the LIVE value,
 * not a stale snapshot from construction time.
 * The other fields are set once and don't change
 * during the agent's lifetime.
 */
export interface ToolExecutorContext {
  /**
   * The hook firer. Any event may be fired from here — the context used
   * to narrow this to `PreToolUse`/`PostToolUse`, which is part of why
   * the other ten declared events had no fire site.
   */
  readonly hooks: import("../hooks/lifecycle.js").HookFirer;
  /** The tool registry. The executor looks up tools by name. */
  readonly tools: ToolRegistry;
  /** The session. The executor appends `tool_result` messages. */
  readonly session: Session;
  /** The cwd. Passed to the tool's `ToolContext`. */
  readonly cwd: string;
  /**
   * Expanded webdev/mobile policy for this domain tool call only.
   * Undefined means the tool receives the normal live policy.
   */
  readonly getDomainSandboxPolicy?: (
    toolName: string,
  ) => SandboxPolicy | undefined;
  /**
   * The live sandbox policy. Read at call time so
   * `/sandbox workspace-write` takes effect on the
   * next tool call (not "next agent construction").
   * The bash tool reads this.
   */
  readonly getSandboxPolicy: () => SandboxPolicy;
  /**
   * Phase F: live OS sandbox executor. Read at call
   * time so a host can swap backends without
   * reconstructing the agent. Bash uses this after
   * the 6 validators.
   */
  readonly getSandboxExecutor: () => SandboxExecutor | undefined;
  /**
   * Opt-in credential-path denials (Codex protect_credential_files).
   */
  readonly getProtectCredentialFiles?: () => boolean;
  /**
   * The live ask handler. Read at call time so a
   * future host swap takes effect on the next ask.
   * For F9.1 per-call approval.
   */
  readonly getAskHandler: () => AskHandler | undefined;
  /**
   * The live approval mode. Read at call time so
   * `/approval never` takes effect on the next
   * tool call. `"never"` fails closed.
   */
  readonly getApproval: () => AskForApproval;
  /**
   * Env map for bash/job spawns (after shell_environment_policy).
   * When omitted, tools fall back to process.env.
   */
  readonly getShellEnv?: () => Record<string, string>;
  /**
   * Abort signal. Prefer {@link getAbortSignal} when the agent may
   * replace its AbortController between turns (REPL cancel).
   */
  readonly abortSignal: AbortSignal;
  /** Live abort signal (per-turn controller). Falls back to {@link abortSignal}. */
  readonly getAbortSignal?: () => AbortSignal;
  /** F10.2: cap on parallel sub-agent calls per turn. */
  readonly maxSubagents: number;
  /** F10.1: the mesh submitter. Drives the parallel-fan-out detection. */
  readonly meshSubmitter: MeshSubmitter | undefined;
  /**
   * F10.4 — host fan-out registry. Used by the per-turn child planner
   * so fan-out expansion is included in the maxSubagents sum.
   */
  readonly fanOutRegistry?: FanOutRegistry;
  /**
   * T3.3: the MCP client registry. When a tool call's
   * name starts with `mcp__`, the executor routes it
   * to the matching client (parsed via
   * `parseMcpToolName`). When undefined, `mcp__*`
   * calls fail with "unknown tool" (the same as a
   * missing built-in tool).
   */
  /**
   * R4.14b — optional exec-world for FS/shell tools (peer-targeted).
   */
  readonly execWorld?: import("../exec-world/types.js").ExecWorld;
  /**
   * Emit a trace event. The Agent's `emit` wraps the
   * tracer with the `subagentOf` tag; the executor
   * just calls back into the owner.
   */
  emit(event: TraceEvent): void;
  /**
   * Increment the per-`run` tool-call counter on the
   * owning Agent. Called once per `execute()`. The
   * counter is read by `Agent.makeResult` to populate
   * `AgentResult.toolCalls`.
   */
  noteToolCall(): void;
  /**
   * Forward live tool stdout to the protocol host (bash streaming).
   */
  emitToolOutput?: (info: {
    toolName: string;
    callId: string;
    stdout: string;
  }) => void;
  /** Record write/edit changes for `/undo`. */
  recordUndo?: (entry: {
    path: string;
    previousContent: string | null;
  }) => void;
  /**
   * Cap on tool calls running concurrently within one model turn.
   *
   * Applies to consecutive concurrency-safe groups in `executeMany`.
   * Distinct from `maxSubagents` (a count cap that refuses excess
   * `task` calls). Optional so existing hosts keep working; defaults
   * to {@link DEFAULT_MAX_PARALLEL_TOOL_CALLS}.
   */
  getMaxParallelToolCalls?: () => number;
  /**
   * Codex rollout-budget lite: consume one unit before a tool batch.
   * When this returns false, the whole batch is refused.
   */
  tryConsumeWorkBudget?: (units?: number) => boolean;
  /**
   * Gap 9 — optional Guardian reviewer before dispatch.
   * Scores are forensic only (not model context).
   */
  guardian?: import("../guardian/types.js").GuardianReviewer;
  /**
   * Wave 1 — deferred exposure gate. When false, refuse the call
   * (tool exists but is not granted for the model).
   */
  isToolVisibleToModel?: (tool: import("../tools/types.js").Tool) => boolean;
}


export class ToolExecutor {
  /**
   * The approval + diagnostics wiring for sandbox escalation.
   *
   * Built once in the constructor so the tool-call path stays a thin
   * delegation; the logic lives in `sandbox-escalation-wiring.ts` (this
   * file is already at the module-size ceiling).
   */
  private readonly escalation: ToolCallSurfaces;

  constructor(private readonly ctx: ToolExecutorContext) {
    this.escalation = createToolCallSurfaces({
      session: ctx.session,
      cwd: ctx.cwd,
      hooks: ctx.hooks,
      abortSignal: ctx.abortSignal,
      ...(ctx.getAbortSignal !== undefined
        ? { getAbortSignal: ctx.getAbortSignal }
        : {}),
      getSandboxPolicy: ctx.getSandboxPolicy,
      getSandboxExecutor: ctx.getSandboxExecutor,
      ...(ctx.getProtectCredentialFiles !== undefined
        ? { getProtectCredentialFiles: ctx.getProtectCredentialFiles }
        : {}),
      getApproval: ctx.getApproval,
      getAskHandler: ctx.getAskHandler,
      ...(ctx.getShellEnv !== undefined ? { getShellEnv: ctx.getShellEnv } : {}),
      ...(ctx.recordUndo !== undefined ? { recordUndo: ctx.recordUndo } : {}),
      ...(ctx.execWorld !== undefined ? { execWorld: ctx.execWorld } : {}),
    });
  }

  /** Live turn abort signal (supports per-turn AbortController reset). */
  private liveAbortSignal(): AbortSignal {
    return this.ctx.getAbortSignal?.() ?? this.ctx.abortSignal;
  }

  /**
   * Run a batch of tool calls. When ALL calls are
   * `task` (sub-agents) and a `meshSubmitter` is
   * configured, runs them in parallel; otherwise
   * runs them serially (so a `bash` call that
   * depends on a prior `task` result still works).
   *
   * **Cap:** when parallel + count > `maxSubagents`,
   * refuses ALL (every call gets an `isError: true`
   * result explaining the cap).
   *
   * **Abort:** the serial path checks `abortSignal`
   * between calls (Promise.all cannot interrupt).
   */
  async executeMany(
    calls: ReadonlyArray<Extract<ContentBlock, { type: "tool_call" }>>,
    iteration: number,
  ): Promise<void> {
    if (calls.length === 0) return;

    if (this.ctx.tryConsumeWorkBudget?.(1) === false) {
      for (const call of calls) {
        this.appendToolResult(
          call.id,
          "work_budget exhausted: no new tool work admitted for this agent.",
          true,
        );
      }
      return;
    }

    // Gap 9: Guardian pre-batch review (NullGuardian = allow).
    if (this.ctx.guardian !== undefined) {
      const review = await Promise.resolve(
        this.ctx.guardian.reviewToolBatch(calls),
      );
      // Only record forensic diagnostics for non-default / non-allow-noop
      // reviews so NullGuardian does not spam the session header path.
      if (review.decision === "block" || review.score !== undefined || review.reason !== undefined) {
        this.ctx.session.recordDiagnostic?.({
          kind: "guardian_review",
          at: new Date().toISOString(),
          detail: `${review.decision}${review.score !== undefined ? `:score=${review.score}` : ""}${review.reason !== undefined ? `:${review.reason}` : ""}`,
          iteration,
        });
      }
      if (review.decision === "block") {
        const reason =
          review.reason ?? "guardian blocked this tool batch";
        for (const call of calls) {
          this.appendToolResult(
            call.id,
            `guardian blocked: ${reason}`,
            true,
          );
        }
        return;
      }
    }

    // Per-turn child cap: sum planned children across `task` + `workflow`
    // (including `tasks[]` batch size), not merely the number of tool calls.
    if (this.ctx.meshSubmitter !== undefined) {
      const spawnCalls = calls.filter(
        (c) => c.name === "task" || c.name === "workflow",
      );
      let planned = 0;
      for (const call of spawnCalls) {
        planned += estimateSubagentChildren(call, this.ctx.fanOutRegistry);
      }
      if (planned > this.ctx.maxSubagents) {
        for (const call of spawnCalls) {
          this.appendToolResult(
            call.id,
            `maxSubagents reached: ${planned} sub-agents requested in one turn (cap is ${this.ctx.maxSubagents}). Refused.`,
            true,
          );
        }
        const nonSpawn = calls.filter(
          (c) => c.name !== "task" && c.name !== "workflow",
        );
        if (nonSpawn.length === 0) return;
        await this.executeManyBarriers(nonSpawn, iteration);
        return;
      }
    }

    await this.executeManyBarriers(calls, iteration);
  }

  /**
   * Walk calls in model order: consecutive concurrency-safe tools run
   * as a parallel group; exclusive tools are barriers (run alone).
   * Fail-closed when `isConcurrencySafe` is omitted.
   */
  private async executeManyBarriers(
    calls: ReadonlyArray<Extract<ContentBlock, { type: "tool_call" }>>,
    iteration: number,
  ): Promise<void> {
    let i = 0;
    while (i < calls.length) {
      if (this.liveAbortSignal().aborted) {
        // Close remaining calls so the transcript never has dangling
        // tool_call blocks (DSH cancel / OpenAI pairing contract).
        this.closeSkippedCalls(calls.slice(i));
        break;
      }
      const call = calls[i]!;
      if (!this.isCallConcurrencySafe(call)) {
        await this.execute(call, iteration);
        i += 1;
        continue;
      }
      const group: Array<Extract<ContentBlock, { type: "tool_call" }>> = [
        call,
      ];
      i += 1;
      while (i < calls.length) {
        const next = calls[i]!;
        if (!this.isCallConcurrencySafe(next)) break;
        group.push(next);
        i += 1;
      }
      if (group.length === 1) {
        await this.execute(group[0]!, iteration);
      } else {
        await this.executeBoundedParallel(group, iteration);
      }
    }
  }

  /** Append error tool_results for calls never started (abort mid-batch). */
  private closeSkippedCalls(
    calls: ReadonlyArray<Extract<ContentBlock, { type: "tool_call" }>>,
  ): void {
    for (const call of calls) {
      this.appendToolResult(
        call.id,
        "not executed: the turn was aborted before this call started",
        true,
      );
    }
  }

  private isCallConcurrencySafe(
    call: Extract<ContentBlock, { type: "tool_call" }>,
  ): boolean {
    const tool = this.ctx.tools.get(call.name);
    return tool?.isConcurrencySafe?.(call.args) === true;
  }

  /**
   * Run `calls` with a bounded rolling pool, then commit every result
   * to the transcript **in model order**.
   *
   * The scheduling lives in `tool-scheduler.ts`; this method only wires
   * it to the executor (execute, commit, record a skipped call).
   */
  private async executeBoundedParallel(
    calls: ReadonlyArray<Extract<ContentBlock, { type: "tool_call" }>>,
    iteration: number,
  ): Promise<void> {
    await runToolGroupInModelOrder({
      calls,
      maxParallel:
        this.ctx.getMaxParallelToolCalls?.() ?? DEFAULT_MAX_PARALLEL_TOOL_CALLS,
      signal: this.liveAbortSignal(),
      runOne: (call, sink) => this.execute(call, iteration, sink),
      commit: (result) =>
        this.appendToolResult(result.id, result.content, result.isError),
      onSkipped: (call) =>
        this.appendToolResult(
          call.id,
          "not executed: the turn was aborted before this call started",
          true,
        ),
    });
  }

  /**
   * Run a single tool call. The 5-step flow is
   * documented at the top of this file.
   *
   * **Why this is a public method:** the parallel
   * fan-out path in `executeMany` calls it directly
   * (one per call). Tests in T3.1 may exercise it
   * in isolation.
   */
  async execute(
    call: Extract<ContentBlock, { type: "tool_call" }>,
    iteration: number,
    sink?: ToolResultSink,
  ): Promise<void> {
    this.ctx.noteToolCall();
    // Commit target: the caller's sink (parallel batches collect, then
    // commit in model order) or the transcript directly.
    const commit: ToolResultSink =
      sink ??
      ((id, content, isError) => this.appendToolResult(id, content, isError));
    const isMcpCall = call.name.startsWith(MCP_TOOL_PREFIX);

    // Malformed model call (empty tool name): some OpenAI-compatible
    // providers (MiniMax, local llama-server) omit the tool name in the
    // response while still sending the args. Recover by inferring the
    // name from the args when EXACTLY ONE registered tool validates
    // them. Otherwise refuse WITHOUT the permission hook — a host must
    // never see "Allow tool ``?" for a call that cannot execute.
    if (call.name.trim().length === 0) {
      const inferred = inferToolNameFromArgs(this.ctx.tools, call.args);
      if (inferred !== undefined) {
        call = { ...call, name: inferred };
      } else {
        this.ctx.emit({
          kind: "tool_call",
          ts: new Date().toISOString(),
          iteration,
          call,
        });
        // Diagnostic: include the args + registered tool names so the
        // model (and the user) can see exactly what failed and what the
        // executor compared against. This also lets the model correct
        // its next call instead of looping blindly.
        const message = `tool call missing a tool name (args: ${JSON.stringify(
          call.args,
        )}; registered: ${this.ctx.tools
          .list()
          .map((t) => t.name)
          .join(", ")})`;
        commit(call.id, message, true);
        this.ctx.emit({
          kind: "tool_result",
          ts: new Date().toISOString(),
          iteration,
          callId: call.id,
          toolName: call.name,
          result: { content: message, isError: true },
          durationMs: 0,
        });
        return;
      }
    }
    const tool = this.ctx.tools.get(call.name);

    // R4.6 — collaboration mode hard-deny before hooks / execution.
    {
      const modeKind = this.ctx.session.getCollaborationMode().kind;
      const blocked = collaborationModeBlockReason(modeKind, call.name);
      if (blocked !== undefined) {
        this.ctx.emit({
          kind: "tool_call",
          ts: new Date().toISOString(),
          iteration,
          call,
        });
        commit(call.id, blocked, true);
        this.ctx.emit({
          kind: "tool_result",
          ts: new Date().toISOString(),
          iteration,
          callId: call.id,
          toolName: call.name,
          result: { content: blocked, isError: true },
          durationMs: 0,
        });
        return;
      }
    }

    // Unknown tool (not an MCP-routed call): surface the error directly
    // instead of pausing on a permission prompt for a tool that cannot
    // execute. The trace still records the attempt + error.
    if (!tool && !isMcpCall) {
      this.ctx.emit({
        kind: "tool_call",
        ts: new Date().toISOString(),
        iteration,
        call,
      });
      commit(call.id, `unknown tool: ${call.name}`, true);
      this.ctx.emit({
        kind: "tool_result",
        ts: new Date().toISOString(),
        iteration,
        callId: call.id,
        toolName: call.name,
        result: { content: `unknown tool: ${call.name}`, isError: true },
        durationMs: 0,
      });
      return;
    }

    if (
      tool !== undefined &&
      this.ctx.isToolVisibleToModel?.(tool) === false
    ) {
      const message =
        `deferred tool '${call.name}' is not granted; call tool_search first`;
      this.ctx.emit({
        kind: "tool_call",
        ts: new Date().toISOString(),
        iteration,
        call,
      });
      commit(call.id, message, true);
      this.ctx.emit({
        kind: "tool_result",
        ts: new Date().toISOString(),
        iteration,
        callId: call.id,
        toolName: call.name,
        result: { content: message, isError: true },
        durationMs: 0,
      });
      return;
    }

    // PreToolUse hook (audit log, rate limit, block, ask).
    const preDecision = await this.firePreToolUse(call);
    if (preDecision.kind === "block") {
      this.ctx.emit({
        kind: "tool_call",
        ts: new Date().toISOString(),
        iteration,
        call,
      });
      commit(call.id, `blocked by PreToolUse: ${preDecision.reason}`, true);
      this.ctx.emit({
        kind: "tool_result",
        ts: new Date().toISOString(),
        iteration,
        callId: call.id,
        toolName: call.name,
        result: {
          content: `blocked by PreToolUse: ${preDecision.reason}`,
          isError: true,
        },
        durationMs: 0,
      });
      return;
    }

    // F9.1: per-call approval. The hook wants the host
    // to approve. We call the host's handler (if any)
    // and act on the decision. No handler → safe deny.
    if (preDecision.kind === "ask") {
      // Approval mode `never` fails closed regardless of any
      // host-installed askHandler.
      if (this.ctx.getApproval() === "never") {
        this.ctx.emit({
          kind: "tool_call",
          ts: new Date().toISOString(),
          iteration,
          call,
        });
        const denial = `denied: approval mode is 'never' (${preDecision.question})`;
        commit(call.id, denial, true);
        this.ctx.emit({
          kind: "tool_result",
          ts: new Date().toISOString(),
          iteration,
          callId: call.id,
        toolName: call.name,
          result: { content: denial, isError: true },
          durationMs: 0,
        });
        return;
      }
      // `PermissionRequest`: a hook that knows this action is forbidden
      // should deny it outright rather than putting the question to a
      // human. `Notification` tells observers a decision is pending.
      const permission = await firePermissionRequest(this.ctx.hooks, {
        sessionId: this.ctx.session.id,
        tool: call.name,
        args: call.args,
        question: preDecision.question,
      });
      if (permission.blocked !== undefined) {
        commit(call.id, `blocked by PermissionRequest: ${permission.blocked}`, true);
        return;
      }
      await fireNotification(this.ctx.hooks, {
        sessionId: this.ctx.session.id,
        kind: "permission_request",
        message: preDecision.question,
      });

      const askReq: AskRequest = {
        tool: call.name,
        args: call.args,
        question: preDecision.question,
        ...(preDecision.options ? { options: preDecision.options } : {}),
        signal: this.liveAbortSignal(),
      };
      const askHandler = this.ctx.getAskHandler();
      const decision = askHandler
        ? await askHandler(askReq)
        : { kind: "deny" as const, reason: "no ask handler configured" };
      // Host may have cancelled while the permission dialog was open.
      if (this.liveAbortSignal().aborted) {
        this.ctx.emit({
          kind: "tool_call",
          ts: new Date().toISOString(),
          iteration,
          call,
        });
        const denial = "denied: cancelled while awaiting approval";
        commit(call.id, denial, true);
        this.ctx.emit({
          kind: "tool_result",
          ts: new Date().toISOString(),
          iteration,
          callId: call.id,
        toolName: call.name,
          result: { content: denial, isError: true },
          durationMs: 0,
        });
        return;
      }
      if (decision.kind === "deny") {
        this.ctx.emit({
          kind: "tool_call",
          ts: new Date().toISOString(),
          iteration,
          call,
        });
        const denial = `denied by user: ${decision.reason}`;
        commit(call.id, denial, true);
        this.ctx.emit({
          kind: "tool_result",
          ts: new Date().toISOString(),
          iteration,
          callId: call.id,
        toolName: call.name,
          result: { content: denial, isError: true },
          durationMs: 0,
        });
        return;
      }
      if (decision.kind === "modify") {
        // Replace the args. We'll re-validate below
        // against the tool's zod schema.
        call = { ...call, args: decision.args };
      }
      // decision.kind === "allow" → fall through to
      // the tool runner.
    }

    // PreToolUse modify: the hook changed the tool call's args.
    // We re-validate against the tool's zod schema below.
    if (preDecision.kind === "modify") {
      call = { ...call, args: preDecision.modified };
    }

    // MCP tools must be registered via `registerMcpTools` so
    // hooks / zod / permissions apply. Unregistered mcp__* names
    // are refused (no silent client fallback).
    if (isMcpCall && tool === undefined) {
      this.ctx.emit({
        kind: "tool_call",
        ts: new Date().toISOString(),
        iteration,
        call,
      });
      const denial =
        `mcp tool not registered: ${call.name} ` +
        `(configure mcp_servers and await bridge registration)`;
      commit(call.id, denial, true);
      this.ctx.emit({
        kind: "tool_result",
        ts: new Date().toISOString(),
        iteration,
        callId: call.id,
        toolName: call.name,
        result: {
          content: denial,
          isError: true,
          meta: { mcp: { server: "unknown", tool: call.name } },
        },
        durationMs: 0,
      });
      return;
    }

    // Both the unknown-tool and MCP branches returned above, so `tool`
    // is guaranteed defined here. TS cannot narrow the compound
    // conditions, so capture it once.
    const registeredTool = tool as NonNullable<typeof tool>;

    // F9.4: emit tool_call (after the PreToolUse hook
    // passes but BEFORE arg validation). The model can
    // see the call in the next iteration; the trace
    // gets it now. Even if arg validation fails, the
    // trace records the attempt.
    this.ctx.emit({
      kind: "tool_call",
      ts: new Date().toISOString(),
      iteration,
      call,
    });

    // Arg validation. Re-runs for the `modify` case
    // (the host may have given us a different shape).
    const parsed = registeredTool.parameters.safeParse(
      relaxOptionalNulls(call.args, registeredTool.parameters),
    );
    if (!parsed.success) {
      const message = toolFailureMessage(
        `invalid arguments: ${parsed.error.message}`,
        "invalid_arguments",
      );
      const meta = { failure: { code: "invalid_arguments" as const, ran: false } };
      commit(call.id, message, true);
      this.ctx.emit({
        kind: "tool_result",
        ts: new Date().toISOString(),
        iteration,
        callId: call.id,
        toolName: call.name,
        result: { content: message, isError: true, meta },
        durationMs: 0,
      });
      return;
    }

    // Execute. Errors are caught — the model needs to see them.
    let resultContent: unknown;
    let isError = false;
    /** Structured sandbox/escalation outcome reported by the tool. */
    let resultMeta: ToolResultMeta | undefined;
    // F9.4: track tool execution duration for the
    // tool_result event. The timer starts AFTER arg
    // validation (we don't want to count time spent
    // in the hook / validation; the trace is for
    // tool execution time).
    const toolStart = Date.now();

    // DURABILITY BARRIER. The `tool_call` was just appended; make it
    // durable BEFORE the body runs. A tool with side effects whose call
    // is not recorded can be re-executed after a crash, and the model
    // cannot be told the truth about what happened.
    {
      const durable = await ensureDurable(this.ctx.session);
      if (!durable.ok) {
        const refusal = durabilityToolRefusalMessage(durable.message);
        commit(call.id, refusal, true);
        this.ctx.emit({
          kind: "tool_result",
          ts: new Date().toISOString(),
          iteration,
          callId: call.id,
          toolName: call.name,
          result: { content: refusal, isError: true },
          durationMs: 0,
        });
        return;
      }
    }

    try {
      // Per-tool wall-clock budget. `read_file`/`write`/`edit`/`git`
      // declared none, so a stuck filesystem or a hung git could hang the
      // turn forever. See `tool-timeout.ts` for the cooperative-then-bounded
      // strategy.
      const timeoutOutcome = await runWithToolTimeout({
        timeoutMs: registeredTool.timeoutMs,
        signal: this.liveAbortSignal(),
        body: (toolSignal) => {
          const toolContext = this.escalation.buildToolContext(toolSignal);
          const domainPolicy = this.ctx.getDomainSandboxPolicy?.(call.name);
          return registeredTool.execute(parsed.data, {
            ...toolContext,
            ...(domainPolicy !== undefined ? { sandboxPolicy: domainPolicy } : {}),
            ...(this.ctx.emitToolOutput !== undefined
              ? {
                  onToolOutput: (stdout: string) =>
                    this.ctx.emitToolOutput!({
                      toolName: call.name,
                      callId: call.id,
                      stdout,
                    }),
                }
              : {}),
          });
        },
        onTimeout: ({ timeoutMs, abandoned }) => ({
          content: toolFailureMessage(
            abandoned
              ? `tool timed out after ${timeoutMs}ms and did not respond to ` +
                  "cancellation. It may STILL BE RUNNING — do not assume it had " +
                  "no effect; verify external state before retrying."
              : `tool timed out after ${timeoutMs}ms`,
            "execution",
          ),
          isError: true,
          meta: { failure: { code: "execution" as const, ran: true } },
        }),
      });
      resultContent = timeoutOutcome.result.content;
      isError = timeoutOutcome.result.isError ?? false;
      resultMeta = timeoutOutcome.result.meta;
    } catch (err) {
      resultContent = toolFailureMessage(
        `tool execution error: ${(err as Error).message}`,
        "execution",
      );
      isError = true;
      resultMeta = { failure: { code: "execution", ran: true } };
    }

    // Output contract. Input was checked before execute; this is the
    // matching check on the way out. A mismatch becomes an error result
    // for the model. The tool has already run, so this does not undo it.
    {
      const checked = acceptToolResult(registeredTool, {
        content: resultContent,
        ...(isError ? { isError: true } : {}),
        ...(resultMeta !== undefined ? { meta: resultMeta } : {}),
      });
      resultContent = checked.content;
      isError = checked.isError === true;
      if (checked.meta !== undefined) resultMeta = checked.meta;
    }

    // F9.4: emit tool_result (after execution, before
    // post-hook / transcript append). The duration
    // is the time spent in the tool's `execute`.
    const toolDurationMs = Date.now() - toolStart;
    this.ctx.emit({
      kind: "tool_result",
      ts: new Date().toISOString(),
      iteration,
      callId: call.id,
      toolName: call.name,
      result: {
        content: resultContent,
        ...(isError ? { isError } : {}),
        ...(resultMeta !== undefined ? { meta: resultMeta } : {}),
      },
      durationMs: toolDurationMs,
    });
    // The prose above is for the model; this is the durable, switchable
    // record. A resumed session can then answer "was this turn ever
    // refused by the sandbox, and did the user widen it?" without a trace
    // stream (which is off by default).
    this.escalation.recordSandboxDiagnostics(iteration, call.name, resultMeta);

    // PostToolUse hook (modify the result, add context).
    const postDecision = await this.firePostToolUse(call, {
      content: resultContent,
      isError,
    });
    if (postDecision.kind === "modify") {
      // The hook returned a new result. We treat it as opaque
      // (the hook is the source of truth for the new shape).
      const m = postDecision.modified as { content?: unknown; isError?: boolean } | undefined;
      if (m && typeof m === "object") {
        resultContent = m.content ?? resultContent;
        isError = m.isError ?? isError;
      } else {
        resultContent = postDecision.modified;
      }
    }
    // `SubagentStop`: a `task` call IS a sub-agent, and this is the one
    // boundary holding the PARENT's hook registry (the submitter only
    // knows its own sub-session). Fired once the result is final so the
    // hook observes the outcome that actually happened.
    if (call.name === "task") {
      await fireSubagentStop(this.ctx.hooks, {
        parentSessionId: this.ctx.session.id,
        // The submitter does not advertise a peer id on the base
        // interface; the result's own `workerPeerId` is authoritative
        // and travels in the result, so report the local default here.
        workerPeerId: "local",
        status: isError ? "failed" : "completed",
      });
    }

    commit(call.id, resultContent, isError);
  }

  private appendToolResult(
    toolCallId: string,
    content: unknown,
    isError: boolean,
  ): void {
    this.ctx.session.appendMessage("tool", [
      { type: "tool_result", toolCallId, content, isError },
    ]);
  }

  private async firePreToolUse(
    call: Extract<ContentBlock, { type: "tool_call" }>,
  ): Promise<HookDecision> {
    return this.ctx.hooks.fire("PreToolUse", {
      tool: call.name,
      args: call.args,
    });
  }

  private async firePostToolUse(
    call: Extract<ContentBlock, { type: "tool_call" }>,
    result: { content: unknown; isError: boolean },
  ): Promise<HookDecision> {
    return this.ctx.hooks.fire("PostToolUse", {
      tool: call.name,
      args: call.args,
      result,
    });
  }

}

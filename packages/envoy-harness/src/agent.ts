/**
 * Agent — the main loop that drives model ↔ tool execution.
 *
 * **Design doc:** `docs/design.md` §3 (runtime core).
 *
 * **The loop (per design §3.4):**
 *
 * 1. Append the user's prompt to the session.
 * 2. Call the model with the full transcript + available tools.
 * 3. Append the assistant's response to the session.
 * 4. If the response has no tool calls, return the result.
 * 5. For each tool call:
 *    a. Fire `PreToolUse` hook; abort if `block`.
 *    b. Validate args against the tool's zod schema.
 *    c. Execute the tool.
 *    d. Fire `PostToolUse` hook; honor `modify`.
 *    e. Append the tool result to the session.
 * 6. Loop back to step 2.
 *
 * **Max iterations:** the loop is bounded by `maxIterations`
 * (default 50). If exceeded, the agent throws — the orchestrator
 * (CLI / mesh) is responsible for retry / abort policy. A
 * runaway loop is a configuration error, not a recoverable
 * condition.
 *
 * **Error handling:** tool exceptions are caught and turned into
 * `isError: true` tool results. The model can read the error
 * message and try again. Only the `maxIterations` exhaustion
 * is a hard throw.
 *
 * **Hook integration:** PreToolUse / PostToolUse are wired in.
 * The other 10 hook events (SessionStart, PreCompact, etc.) are
 * fired by the orchestrator (CLI / mesh), not the agent loop.
 * Per design §8.1, the agent loop is one of several fire sites.
 *
 * **Stability:** the public API is `run()`. Adding new options
 * (e.g. `systemPrompt`) is additive.
 */

import {
  HookRegistry,
} from "./hooks/index.js";
import { ActionJournal } from "./action-journal.js";
import { InMemorySession, newSessionId } from "./session.js";
import type { ModelAdapter } from "./model.js";
import type { Session } from "./session.js";
import type { ContentBlock, ToolRegistry } from "./tools/index.js";
import type {
  AskForApproval,
  AskHandler,
  PermissionMode,
  SandboxPolicy,
} from "./types.js";
import { CostTracker } from "./cost.js";
import { applyShellEnvironmentPolicy } from "./config/shell-env.js";
import {
  policyFromMode,
  readOnlyPolicyPreservingDomainRoots,
} from "./permissions/policy.js";
import {
  expandSandboxPolicyForDomainTool,
  isBrowserDomainTool,
  isMobileDomainTool,
} from "./permissions/domain-access.js";
import { isMobileDeviceAccessAllowed } from "./permissions/mobile-roots.js";
import { isWebBrowserAccessAllowed } from "./permissions/webdev-roots.js";
import type { AutoRunPolicy } from "./permissions/auto-run.js";
import {
  matchPermissionPreset,
  resolvePermissionPreset,
  resolvePresetWritableRoots,
  type PermissionPresetName,
  type PermissionPresetResolved,
} from "./permissions/presets.js";
import { resolveSandboxExecutor } from "./sandbox/resolve.js";
import type { SandboxExecutor } from "./sandbox/types.js";
import type { LspManager } from "./lsp/index.js";
import { makeLspTools } from "./lsp/tools.js";
import { NullTracer } from "./trace/null-tracer.js";
import type { Tracer } from "./trace/index.js";
import type { MeshSubmitter, SubagentResult } from "./subagent/index.js";
import { makeTaskTool } from "./subagent/tools.js";
import { makeWorkflowTool } from "./subagent/workflow-tool.js";
import {
  makeSubagentControlTools,
  supportsContinuable,
  type SubagentBackgroundMode,
} from "./subagent/background.js";
import { makeCollaborationAliasTools } from "./subagent/collaboration-aliases.js";
import { NullGuardian } from "./guardian/index.js";
import type { GuardianReviewer } from "./guardian/types.js";
import { makeRunCodeTool } from "./tools/run-code.js";
import { makeCodeModeTools } from "./tools/code-mode/index.js";
import { createInMemoryCodeModeGrantStore } from "./tools/code-mode/grants.js";
import {
  createDeferredGrantStore,
  getToolExposure,
  type DeferredGrantStore,
} from "./tools/deferred.js";
import { makeToolSearchTool } from "./tools/tool-search.js";
import { makeTeamTools } from "./team/tools.js";
import { AgentMailbox } from "./agent/mailbox.js";
import { classifyBrake, type BrakeInfo } from "./agent/brake.js";
import { createScheduleStore } from "./schedule/store.js";
import { makeScheduleTools } from "./schedule/tools.js";
import { createGoalStore } from "./goal/store.js";
import { makeGoalTools } from "./goal/tools.js";
import {
  armGoalRounds,
  createGoalRoundDriverState,
  decideGoalRound,
  disarmGoalRounds,
} from "./goal/round-driver.js";
import { measureTokenPressure } from "./context/token-pressure.js";
import { makePresentTool } from "./deliverables/present.js";
import { makeMcpResourceTools } from "./mcp/resources.js";
import type { FanOutRegistry } from "./subagent/fan-out.js";
import {
  formatJobSettlementNotice,
  formatSettlementNotice,
} from "./subagent/settlement-notice.js";
import { ToolExecutor, type ToolExecutorContext } from "./agent/tool-executor.js";
import { DEFAULT_MAX_PARALLEL_TOOL_CALLS } from "./agent/tool-scheduler.js";
import {
  AgentInbox,
  inboxContentToBlocks,
  makeWaitInboxActivityTool,
  type InboxContent,
} from "./agent/inbox.js";
import {
  buildSessionCompactionRecord,
  buildSessionEvent,
} from "./session/format.js";
import type { PendingChildSnapshot } from "./session.js";
import type { RetryPolicy } from "./llm/retry.js";
import {
  firePostCompact,
  firePreCompact,
} from "./hooks/lifecycle.js";
import { runAgentLoop } from "./agent/run-loop.js";
import {
  compactMessages,
  compactMessagesBudget,
  compactMessagesBudgetWithSummary,
  compactMessagesWithSummary,
  previewCompactWithSummary,
} from "./agent/compact.js";
import {
  injectRetainedContext,
  RetainedContextStore,
  type AddRetainedOptions,
  type RetainedFragment,
} from "./context/retained.js";
import {
  createAskForApprovalShim,
} from "./interaction/ask-for-approval-shim.js";
import { makeAskUserTool } from "./interaction/ask-user-tool.js";
import { makeSuggestFollowUpsTool } from "./interaction/suggest-follow-ups-tool.js";
import {
  emptyTurnHints,
  hasTurnHints,
  mergeTurnHints,
  type TurnHints,
} from "./interaction/turn-hints.js";
import {
  makeEnterPlanModeTool,
  makeExitPlanModeTool,
} from "./plan/mode-tools.js";
import { makeTodoWriteTool } from "./plan/todo-write.js";
import type { PlanItem } from "./plan/items.js";
import {
  createCollaborationModeState,
  modeForcesReadOnly,
  type ModeKind,
} from "./plan/index.js";
import type { UserQuestionService } from "./interaction/user-questions.js";

/** Default max model calls per phase before the loop yields `max_iterations` (or continues). */
export const DEFAULT_MAX_ITERATIONS = 50;
/**
 * Extra phases after the first budget is spent. `0` = one hard phase (one-shot /
 * tests). Long-running hosts (ACP / REPL) set this higher so a large task can
 * continue instead of dying mid-investigation.
 */
export const DEFAULT_MAX_CONTINUATION_PHASES = 0;
/** F10.2: default cap on sub-agents per turn.
 *  Picked to be generous (the model rarely needs
 *  more than 3-4 sub-agents in one turn) while
 *  still bounding cost. The host can lower this
 *  for production. */
export const DEFAULT_MAX_SUBAGENTS = 8;

export interface AgentOptions {
  /** The model adapter. Required. */
  model: ModelAdapter;
  /** The tool registry. The agent looks up tools by name. */
  tools: ToolRegistry;
  /** The session. The agent appends to its transcript. */
  session: Session;
  /**
   * Hook registry. Defaults to a **fresh** `HookRegistry` per Agent so
   * PreToolUse / ACP permission hooks cannot stack on a process-wide
   * singleton. Pass `defaultRegistry` explicitly only when intentional.
   */
  hooks?: HookRegistry;
  /** Working directory for tool execution. Defaults to `process.cwd()`. */
  cwd?: string;
  /** Max model calls per phase. Default 50. Exhaustion returns `max_iterations` (or continues — see `maxContinuationPhases`). */
  maxIterations?: number;
  /**
   * How many times the loop may reset the per-phase budget after
   * `maxIterations` with a continuation hint. Default 0 (one phase).
   * ACP / REPL set this so big tasks finish instead of stopping cold.
   */
  maxContinuationPhases?: number;
  /**
   * Retry policy for transient model failures (429 / 5xx / dropped
   * socket / timeout). Defaults to {@link DEFAULT_RETRY_POLICY}
   * (5 retries, 500ms→10s exponential backoff with jitter). Set
   * `{ maxRetries: 0 }` to disable.
   */
  retryPolicy?: RetryPolicy;
  /**
   * Abort signal. When aborted, the agent stops the loop and
   * any in-flight tool is canceled (via the `ToolContext`'s
   * `abortSignal`).
   */
  abortSignal?: AbortSignal;
  /**
   * Optional system prompt. Prepended to the transcript as a
   * system message before the first model call. v0 simply
   * appends; adapters that prefer separate system channels
   * can read the first system message and inject it natively.
   */
  systemPrompt?: string;
  /**
   * F7.5: cost ceiling. When the accumulated
   * `costTracker.total().costUsd` exceeds this number, the
   * agent aborts (sets `stopReason: "aborted"`). The check
   * runs after every model call that reports `usage`, and
   * again when sub-agent costs are rolled into the parent
   * tracker (`task` / `workflow` via `onSubagentComplete`).
   * Omit or pass `<= 0` for no cap (CLI `--max-cost-usd 0`
   * is uncapped, not a zero-dollar budget). Default: no cap.
   *
   * **Parallel children:** before spawn, the parent *pre-admits*
   * each child's `cost_ceiling_usd` against remaining budget
   * (spent + reserved + ceiling). That prevents concurrent
   * children from overshooting by summing actuals after the fact.
   * Set child ceilings so they fit the remaining parent budget.
   */
  maxCostUsd?: number;
  /**
   * Soft cost warn threshold (USD). Defaults to
   * `0.8 * maxCostUsd` when a ceiling is set. Emits a
   * one-shot `cost_snapshot` with `level: "warn"`; does
   * not abort. Explicit `0` disables the warn band.
   */
  warnAtUsd?: number;
  /**
   * Auto-compact when estimated transcript tokens exceed
   * this value. Default **100_000**. Pass **0** to disable.
   */
  autoCompactThresholdTokens?: number;
  /**
   * Keep-target for auto `compactWithBudget` (default **60_000**).
   */
  autoCompactKeepTokens?: number;
  /**
   * F9.1: per-call approval handler. When a hook returns
   * `kind: "ask"`, the agent loop pauses and calls this
   * handler. The handler returns an `AskDecision`
   * (allow / deny / modify). When `undefined`, the agent
   * defaults to `deny` (safe default — the tool is
   * blocked with "no ask handler configured").
   */
  askHandler?: AskHandler;
  /**
   * F9.2: LSP manager. When provided, the 4 LSP tools
   * (`lsp_definition`, `lsp_references`, `lsp_hover`,
   * `lsp_diagnostics`) are auto-registered with the
   * tool registry. No manager → no LSP tools (the
   * model's tool list doesn't mention LSP at all).
   *
   * **Lifecycle:** the agent does NOT close the
   * manager. The host (Tauri, the CLI) owns the
   * `LspManager`'s lifecycle; the agent borrows it for
   * the duration of a run.
   */
  lspManager?: LspManager;
  /**
   * F9.4: tracer. When undefined, a `NullTracer` is
   * used (no observable side effect). The CLI's
   * `--json` flag wires a `JsonLinesTracer` to stdout.
   *
   * **Sync contract:** `Tracer.emit` is synchronous.
   * The agent does not await; a tracer that needs
   * async I/O must buffer.
   */
  tracer?: Tracer;
  /**
   * F10.1: mesh submitter. When set, the `task`
   * tool is auto-registered with the parent's tool
   * registry. The model can spawn sub-agents via
   * the `task` tool; the submitter decides where
   * the sub-agent runs (locally, on a peer, etc.).
   *
   * **No submitter → no `task` tool.** The model
   * never sees the tool if the host hasn't
   * configured a submitter. This is the
   * "opt-in" pattern: sub-agents are an explicit
   * capability the host turns on.
   *
   * **Default submitter:** `LocalMeshSubmitter` +
   * `defaultBuildSubagentFactory` are the
   * recommended defaults for a same-node host.
   * Cross-node hosts inject a future
   * `RemoteMeshSubmitter`.
   */
  meshSubmitter?: MeshSubmitter;
  /**
   * What a background sub-agent does after its first turn:
   * `"one-shot"` (default) runs the objective and settles;
   * `"continuable"` keeps the child alive so `send_message` can steer it.
   *
   * A per-call `background_mode` on the `task` tool overrides this.
   * Only consulted when a `meshSubmitter` and a `jobRegistry` are both
   * wired; otherwise `run_in_background` is refused with a clear error.
   */
  subagentBackgroundMode?: SubagentBackgroundMode;
  /**
   * F10.2: max sub-agents per turn. Hard cap
   * on the number of `task` calls the model
   * can emit in a single iteration. Default: 8.
   *
   * **When exceeded:** the agent refuses ALL the
   * `task` calls in that turn (returns one
   * `isError: true` tool_result per refused call
   * with the message `"maxSubagents reached: N
   * task calls in one turn (cap is M). Refused."`).
   * **Why refuse all, not partial:** partial runs
   * would hide the constraint from the model;
   * refusing all teaches the model to budget
   * its sub-agents.
   *
   * **Sub-agent cost:** each child has its own
   * `CostTracker` and `cost_ceiling_usd` as a child
   * `maxCostUsd`. Completed child spend is also added
   * to the parent's tracker; if that pushes the parent
   * over `maxCostUsd`, the parent aborts.
   */
  maxSubagents?: number;
  /**
   * Concurrency cap for parallel `task` batches and `tasks[]`
   * expands. Distinct from {@link maxSubagents} (count cap).
   * Default: {@link DEFAULT_MAX_PARALLEL_TOOL_CALLS} (4).
   */
  maxParallelToolCalls?: number;
  /**
   * When a background sub-agent settles while this agent is **idle**,
   * start a follow-up turn with the settlement notice as the user
   * message (DeepSeek-style wake). Mid-turn settlements still queue
   * and flush before the next model call.
   *
   * Default false for programmatic hosts; CLI/REPL/ACP enable it.
   * Ignored when {@link onIdleSettlement} is set.
   */
  settlementFollowup?: boolean;
  /**
   * Host hook when a background child settles while idle. Receives the
   * notice text. Prefer this when the host owns turn scheduling
   * (e.g. ACP). When set, {@link settlementFollowup} is not used.
   */
  onIdleSettlement?: (notice: string) => void | Promise<void>;
  /**
   * Cap consecutive idle settlement auto-turns without a host/human
   * `run()` in between (DeepSeek maxConsecutiveWakes). After the cap,
   * further notices queue for the next host turn instead of calling
   * `run()`. Default 3. Ignored when {@link onIdleSettlement} is set.
   */
  maxConsecutiveSettlementWakes?: number;
  /**
   * Cap on new tool-batch / background-spawn work units for this agent
   * (Codex rollout-budget lite). When remaining hits 0, further tool
   * batches and background spawns are refused. Omit for unlimited.
   */
  workBudget?: number;
  /**
   * Gap 9 — optional Guardian reviewer (default NullGuardian / allow).
   */
  guardian?: import("./guardian/types.js").GuardianReviewer;
  /**
   * When true, run the verifier cascade after each successful
   * `run()` turn (rules-first; LLM when `verifyLlmModel` set).
   * Also enabled when `ENVOY_VERIFY_AFTER_TURN=1`.
   */
  verifyAfterTurn?: boolean;
  /** Rules for post-turn verify. Default: `DEFAULT_RULES`. */
  verifierRules?: ReadonlyArray<import("./verifier/types.js").VerifierRule>;
  /** Optional cheaper model for §12.3 LLM escalation. */
  verifyLlmModel?: ModelAdapter;
  /** Cap post-turn verifies per session (peer-style budget). */
  verifyBudget?: import("./verifier/budget.js").VerifySessionBudget;
  /** Criticality for cascade cross-source step. */
  verifyCriticality?: "low" | "medium" | "high";
  /** Cross-verify fn for high-criticality cascade. */
  verifyCross?: import("./verifier/cascade.js").CrossVerifyFn;
  /** Human escalation hook when cascade remains disputed/partial. */
  onVerifyEscalate?: (combined: import("./types.js").Verdict) => void;
  /**
   * Journal for post-turn fail/partial/disputed verdicts
   * (feeds self-evolve hypothesize).
   */
  verifyFailureJournal?: import("./verifier/failure-journal.js").VerifyFailureJournal;
  /**
   * Gap 6 — register opt-in `run_code` (node:vm + tools.invoke). Default false.
   */
  enableRunCode?: boolean;
  /** PTC: max overlapping concurrency-safe nested invokes. Default 10. */
  runCodeMaxParallelSubCalls?: number;
  /** PTC: override total nested invoke allowance per program. */
  runCodeMaxInvokes?: number;
  /**
   * Wave 1 — register Codex-shaped `code_mode_exec` / `code_mode_wait`.
   * Default false.
   */
  enableCodeMode?: boolean;
  /**
   * Wave 1 — register `tool_search` and treat matching tools as deferred.
   * Default false.
   */
  enableToolSearch?: boolean;
  /** Wave 3 — register schedule_* tools + tick into inbox. */
  enableSchedule?: boolean;
  /** Wave 4/11 — register goal/Objective tools (create/get/update + debit/recharge/quiesce). */
  enableGoals?: boolean;
  /** Wave 4 — register present deliverable tool. */
  enablePresent?: boolean;
  /** Wave 3 — register MCP resource/prompt tools when mcpClients set. */
  enableMcpResources?: boolean;
  /**
   * Gap 8 — optional shared team job board for model `team_*` tools / ACP.
   */
  teamJobRegistry?: import("./protocol/team-job-board.js").TeamJobRegistry;
  /**
   * F10.4.1: optional fan-out registry. When set,
   * the `task` tool consults the registry on every
   * call. If a `FanOutSpec` matches the input's
   * `capability_tag`, the tool expands ONE model
   * call into N parallel sub-agents (per the
   * spec's `count`), then aggregates the N results
   * into ONE for the model.
   *
   * **No registry → no fan-out** (F10.1 + F10.2
   * baseline). The model emits N `task` calls;
   * the agent runs them in parallel. With a
   * registry, the host controls fan-out without
   * teaching the model about it.
   *
   * **Example:** the host wants every
   * `capability_tag: "research"` call to fan out
   * to 3 sub-agents with different objectives.
   * The model emits ONE call; the registry
   * expands it. The model sees ONE result.
   */
  fanOutRegistry?: FanOutRegistry;
  /**
   * F10.6: the parent session id, when this
   * `Agent` is a SUB-agent. When set, every
   * `TraceEvent` emitted by this agent carries
   * `subagentOf: <parentSessionId>`. The PARENT's
   * own agents do NOT set this (the parent is the
   * root; its events have no `subagentOf`).
   *
   * **Who sets it:** the `LocalMeshSubmitter`'s
   * `defaultBuildSubagentFactory` (when `parentTracer`
   * is set) and the F10.3.2 `RemoteMeshSubmitter`
   * factory. The host doesn't set this directly;
   * the submitter does.
   *
   * **Why a separate field, not just `sessionId`:**
   * the sub-agent has its own `sessionId` (the
   * sub-agent's own `AgentStartEvent.sessionId`).
   * `subagentOf` points UP to the parent, separate
   * from the sub-agent's own id. A Tauri UI showing
   * a tree (parent → 3 sub-agents) uses
   * `subagentOf` for the parent edge and
   * `sessionId` for the child node.
   */
  subagentOf?: string;
  /**
   * Approval policy for the session. Controls how `ask`
   * hook decisions are resolved:
   *
   * - `never`: asks are denied unconditionally (fail-closed,
   *   even if a host installed an allow-ing `askHandler`).
   * - `unless-trusted` / `on-request` / `granular`: asks are
   *   delegated to `askHandler` (default: deny when no handler
   *   is installed).
   *
   * Default: `on-request` (delegate). v0 has no per-tool
   * trust metadata, so `unless-trusted` and `granular` behave
   * like `on-request` until such metadata exists.
   */
  approval?: import("./types.js").AskForApproval;
  /**
   * T3.3: MCP client registry. Prefer registering tools
   * with `registerMcpTools` (CLI does). If only
   * `mcpClients` is set, the run loop auto-bridges once
   * into ToolRegistry. Unregistered `mcp__*` calls are
   * refused. The registry owns client lifecycles.
   */
  mcpClients?: import("./mcp/index.js").McpClientRegistry;
  /**
   * Phase C: background job registry. When set, `abort()` calls
   * `disposeOwner(session.id)` so background bash / terminal
   * sends are cancelled with the session.
   */
  jobRegistry?: import("./jobs/types.js").JobRegistry;
  /**
   * Phase C: terminal session service. When set, `abort()` closes
   * every terminal owned by `session.id`.
   */
  terminalService?: import("./terminal/types.js").TerminalSessionService;
  /**
   * Memory store for per-turn memory-index injection.
   */
  memoryStore?: import("./memories/store.js").MemoryStore;
  /**
   * When true (default if `memoryStore` is set), hosts may run
   * `consolidateMemories` at session end. Set false or
   * `ENVOY_MEMORY_CONSOLIDATE=0` to skip.
   */
  consolidateMemoriesOnEnd?: boolean;
  /** Optional spill store — purged for this session on retire/close. */
  spillStore?: import("./spill/store.js").SpillStore;
  /**
   * Skill registry for per-turn skill-catalog injection.
   */
  skills?: import("./skills/registry.js").SkillRegistry;
  /**
   * Codex-shaped shell env filter applied to bash / background jobs.
   */
  shellEnvironmentPolicy?: import("./config/shell-env.js").ShellEnvironmentPolicy;
  /**
   * Optional pre-built sandbox policy (from ConfigLayer). When set,
   * overrides the policy derived from session permission mode alone.
   */
  sandboxPolicy?: import("./types.js").SandboxPolicy;
  /**
   * R4.5b — initial auto-run policy (from permission preset / config).
   * Hosts that gate tool asks via LiveSession.autoRun should also set
   * that field; this keeps Agent.getPermissionPreset() accurate.
   */
  autoRun?: import("./permissions/auto-run.js").AutoRunPolicy;
  /** R4.5b — named preset applied at construction (e.g. mobile). */
  permissionPreset?: import("./permissions/presets.js").PermissionPresetName;
  /**
   * Phase F: optional explicit OS sandbox executor.
   * When omitted, the agent resolves one from the
   * live sandbox policy + host platform (landlock
   * on Linux, seatbelt on macOS, noop elsewhere /
   * when `backend: "none"`).
   */
  sandboxExecutor?: import("./sandbox/types.js").SandboxExecutor;
  /**
   * Opt-in pathname deny for credential/secret files under writable
   * roots (Codex `protect_credential_files`). Default `false`.
   */
  protectCredentialFiles?: boolean;
  /**
   * R4.14b — optional exec-world (think local / tools on peer).
   * When set, `read_file` / `write` / `bash` use this instead of
   * the process filesystem/shell.
   */
  execWorld?: import("./exec-world/types.js").ExecWorld;
  /**
   * Phase B / Item 3.1: capability-module registry.
   * When set, the constructor stores it on the
   * `agent.plugins` field. The host (the CLI runner)
   * constructs the agent FIRST (so the plugin's
   * hooks / tools can register on the SAME
   * `HookRegistry` / `ToolRegistry` the agent uses),
   * then loads + registers the plugins via
   * `registry.register(module, config, ctx)` where
   * `ctx.hooks` and `ctx.tools` are the agent's own
   * registries. The agent itself doesn't auto-wire
   * plugins — the host owns that step.
   *
   * **Future chunks** add the integration: `/plugins`
   * REPL command, sub-agent inheritance, and the
   * `disposeAll()` call on `clearSession` /
   * `newSession`.
   */
  plugins?: import("./plugins/index.js").PluginRegistry;
  /**
   * Phase A / Item 5: the user-question service. When
   * set, the agent:
   *
   * 1. Auto-registers the `ask_user` tool on the tool
   *    registry (the model can then call it to ask the
   *    human questions; the tool delegates to the
   *    service).
   * 2. Installs an `AskForApproval` shim as the default
   *    `askHandler` (when no explicit `askHandler` was
   *    provided). Hooks that return `kind: "ask"` go
   *    through the same service, so the human sees ONE
   *    interaction surface for both `ask_user` and
   *    approval.
   *
   * **No service → no `ask_user` tool, no shim.** The
   * existing v0 behavior is preserved (no model-facing
   * ask_user; `askHandler` defaults to deny or the
   * host-injected handler).
   *
   * **Why opt-in:** the headless / Tauri / mesh hosts
   * each wire their own provider. The CLI one-shot
   * path deliberately does NOT set this (no human
   * channel); the existing `defaultAskHandler` (deny +
   * log) is the right behavior.
   */
  userQuestions?: UserQuestionService;
  /**
   * Optional System One decision gate (Laya / Jev). When set,
   * the run loop may consult input-guard / model-router add-ons
   * before the coding model turn. Default: unset (off).
   */
  decisionConfig?: import("./decision/types.js").DecisionConfig;
  decisionClient?: import("./decision/types.js").DecisionClient;
  /** Optional sink for decision audit records (safe-auto / F / B). */
  decisionOnRecord?: (
    record:
      | import("./decision/types.js").SafeAutoRecord
      | import("./decision/input-guard.js").InputGuardRecord
      | import("./decision/model-router.js").ModelRouterRecord,
  ) => void;
  /**
   * Provider/model labels for the adapter passed as `model`, used by the
   * model-router to resolve the incumbent profile on the first turn.
   */
  decisionModelHint?: { provider?: string; model?: string };
}

/** What `Agent.run()` returns. */
export interface AgentResult {
  /** The final assistant content blocks. */
  content: ContentBlock[];
  /**
   * Why the loop exited. `tool_use` is the model's own signal
   * (it emitted tool calls but the model stop reason is still
   * `end_turn` after the agent executes them). `max_iterations`
   * is the agent's own bound. `aborted` is the user / system.
   */
  stopReason:
    | "end_turn"
    | "tool_use"
    | "max_tokens"
    | "stop_sequence"
    | "max_iterations"
    | "aborted";
  /** Number of model calls made. */
  iterations: number;
  /** Total tool calls executed. */
  toolCalls: number;
  /**
   * The full transcript (system + user + assistant + tool). The
   * verifier reads from this to check sandbox-respect and
   * approval-respect. v0 exposes the full transcript so the
   * verifier can see exactly what the worker did.
   */
  messages: ReadonlyArray<import("./tools/index.js").Message>;
  /**
   * Effective sandbox policy. The verifier's `sandbox-respected`
   * rule uses this to bound which paths are allowed.
   */
  sandboxPolicy: SandboxPolicy;
  /**
   * Accumulated cost + token metrics across the run. F7.1:
   * populated from each `ModelResponse.usage` via the
   * `CostTracker`. `costUsd` is 0 when no usage was reported
   * (e.g. FakeModel, local models, or adapters that don't
   * surface usage).
   */
  metrics: {
    inputTokens: number;
    outputTokens: number;
    costUsd: number;
    cacheReadTokens?: number;
  };
  /**
   * Optional follow-up suggestions and deferred tasks recorded via
   * `suggest_follow_ups` during this turn.
   */
  turnHints?: TurnHints;
  /**
   * Post-turn verifier combined verdict (§12). Prediction only —
   * never substitutes for tool evidence. Present when
   * `verifyAfterTurn` is enabled on the Agent.
   */
  verdict?: import("./types.js").Verdict;
  /**
   * Wave 11.1 — latest recorded Objective quiescence reason this
   * session (inspectable stop layer; orthogonal to maxCostUsd / Esc).
   */
  lastGoalQuiescence?: {
    goalId: string;
    reason: string;
    kind?: string;
    note?: string;
  };
  /**
   * Hard-brake detail when `stopReason` is `aborted` (cost / cancel /
   * work_budget / durability / other). Distinct from Objective Energy.
   */
  brake?: import("./agent/brake.js").BrakeInfo;
}

export class Agent {
  // T3.1: the state fields are now public (with @internal
  // JSDoc) so the extracted `runAgentLoop` function in
  // `run-loop.ts` can read them. The Agent's PUBLIC API
  // is the set of `getX` / `setX` / `run` methods; consumers
  // should never reach into these fields directly. The
  // @internal tag tells API extractors (and humans) that
  // these are package-internal and may change without a
  // semver bump.
  /** @internal */
  model: ModelAdapter;
  /** @internal */
  tools: ToolRegistry;
  /** @internal */
  session: Session;
  /** @internal */
  hooks: HookRegistry;
  /** @internal */
  cwd: string;
  /** @internal */
  maxIterations: number;
  /** @internal Extra phases after the first budget (see {@link AgentOptions.maxContinuationPhases}). */
  maxContinuationPhases: number;
  readonly retryPolicy: RetryPolicy | undefined;
  /** @internal */
  abortController: AbortController;
  /**
   * Identity of the turn currently running, or `undefined` between
   * turns. Used by {@link abortTurnIfActive} so a late abort (a
   * watchdog, a hook timeout, an extension) cannot kill the turn that
   * started after the one it meant to stop.
   */
  #activeTurnId: string | undefined;
  #turnSeq = 0;
  /** @internal */
  systemPrompt: string | undefined;
  /** @internal */
  toolCallCount = 0;
  /** @internal Effective sandbox policy, derived from the session. The verifier reads this. */
  sandboxPolicy: SandboxPolicy;
  /** @internal R4.5b — last applied auto-run policy (for preset matching). */
  autoRun: AutoRunPolicy | undefined;
  /** @internal R4.5b — last applied named preset, when known. */
  permissionPresetName: PermissionPresetName | undefined;
  /**
   * @internal Phase F: optional host-supplied OS sandbox
   * executor. When undefined, `getSandboxExecutor` resolves
   * from policy + platform.
   */
  sandboxExecutor: SandboxExecutor | undefined;
  /**
   * @internal Opt-in credential-path denials under writable roots.
   */
  protectCredentialFiles: boolean;
  /**
   * @internal R4.14b: optional peer-targeted exec-world.
   */
  execWorld: import("./exec-world/types.js").ExecWorld | undefined;
  /** @internal Cost tracker; populated across the run. F7.1. */
  costTracker: CostTracker;
  /** @internal F7.5: cost ceiling; when exceeded, the agent aborts. */
  maxCostUsd: number | undefined;
  /** @internal Soft warn threshold (USD); see AgentOptions.warnAtUsd. */
  warnAtUsd: number | undefined;
  /**
   * @internal Auto-compact when estimated tokens exceed this.
   * `0` disables. Default 100_000.
   */
  autoCompactThresholdTokens: number;
  /** @internal Keep-target for auto budget compact. Default 60_000. */
  autoCompactKeepTokens: number;
  /** @internal F9.1: per-call approval handler. */
  askHandler: AskHandler | undefined;
  /** @internal F9.2: LSP manager (when provided, the 4 LSP tools are registered). */
  lspManager: LspManager | undefined;
  /** @internal F9.4: tracer. Always non-null (defaults to NullTracer). */
  tracer: Tracer;
  /** @internal F10.1: mesh submitter. When set, the `task` tool
   *  is auto-registered in the constructor. */
  meshSubmitter: MeshSubmitter | undefined;
  /** @internal Background sub-agent mode (host policy; `task` may override). */
  subagentBackgroundMode: SubagentBackgroundMode;
  /** @internal F10.4.1: fan-out registry. When set, the `task`
   *  tool consults it on every call. */
  fanOutRegistry: FanOutRegistry | undefined;
  /**
   * T3.3: MCP client registry. Hosts typically call
   * `registerMcpTools` before constructing the Agent
   * (CLI does). When tools are missing, the run loop
   * auto-bridges once so SDK callers that only set
   * `mcpClients` still get governed `mcp__*` tools.
   */
  mcpClients: import("./mcp/index.js").McpClientRegistry | undefined;
  /** @internal True after the once-per-agent MCP bridge attempt. */
  mcpToolsBridgeEnsured: boolean;
  /** @internal True after Setup/SessionStart have been fired once. */
  startupHooksFired: boolean;
  /** @internal Phase C: dispose background jobs on abort. */
  jobRegistry: import("./jobs/types.js").JobRegistry | undefined;
  /** @internal Phase C: close owned terminals on abort. */
  terminalService:
    | import("./terminal/types.js").TerminalSessionService
    | undefined;
  /** @internal Per-turn memory index injection. */
  memoryStore: import("./memories/store.js").MemoryStore | undefined;
  /**
   * When true, session-end hosts should call consolidateMemories.
   * Default true when a memoryStore is configured.
   */
  consolidateMemoriesOnEnd: boolean;
  /** @internal True after one successful/attempted end consolidation. */
  memoriesConsolidated: boolean;
  /**
   * Citation keys already injected this session (avoid re-loading
   * the same `[memory:…]` body every turn).
   */
  injectedCitationKeys: Set<string>;
  /**
   * Lightweight lifecycle phase (not a full Session FSM).
   * Hosts may observe `compacting` for UI; correctness uses hooks.
   */
  lifecyclePhase: "active" | "compacting" | "closing";
  /** Last compaction quality score (0..1), when a summary ran. */
  lastCompactionScore: number | undefined;
  /** Optional spill store for session-end purge. */
  spillStore: import("./spill/store.js").SpillStore | undefined;
  /** @internal Per-turn skill catalog injection. */
  skills: import("./skills/registry.js").SkillRegistry | undefined;
  /** @internal Digest of last injected skill catalog (KV-cache stable). */
  skillCatalogDigest: string | undefined;
  /** @internal Shell env policy for bash/jobs. */
  shellEnvironmentPolicy:
    | import("./config/shell-env.js").ShellEnvironmentPolicy
    | undefined;
  /** @internal F10.2: max sub-agents per turn. */
  maxSubagents: number;
  /** @internal Concurrency cap for parallel task batches. */
  maxParallelToolCalls: number;
  /**
   * @internal Settlement notices from background sub-agents.
   * Flushed into the session before each model call while a turn is
   * running (mid-turn DeepSeek-style steer). Idle delivery uses
   * {@link settlementFollowup} / {@link onIdleSettlement}.
   */
  pendingSettlementNotices: string[] = [];
  /** @internal When true, idle settlements auto-run a follow-up turn. */
  settlementFollowup: boolean;
  /** @internal Host-owned idle settlement wake (overrides settlementFollowup). */
  onIdleSettlement: ((notice: string) => void | Promise<void>) | undefined;
  /** @internal Cap on consecutive settlementFollowup auto-runs. */
  maxConsecutiveSettlementWakes: number;
  /** @internal Re-entrancy guard for settlement follow-up turns. */
  #settlementFollowupRunning = false;
  /** @internal Settlement auto-runs since last host `run()`. */
  #settlementWakeCount = 0;
  /** @internal After abort/dispose: no new settlement followups. */
  #disposed = false;
  /** @internal Pending hard-brake classification for the next makeResult. */
  #pendingBrake: BrakeInfo | undefined;
  /** @internal After {@link cancelTurn}, next `run()` gets a fresh AbortController. */
  #needsAbortReset = false;
  /** @internal Host-linked abort signal (constructor); re-linked on turn reset. */
  #externalAbortSignal: AbortSignal | undefined;
  /**
   * @internal Reserved USD for in-flight sub-agents (sum of child
   * `cost_ceiling_usd` pre-admitted but not yet rolled into the tracker).
   */
  #reservedSubagentUsd = 0;
  /**
   * @internal Goal round-driver state (disarmed on resume/fork until armed).
   */
  #goalRoundState = createGoalRoundDriverState();
  /** @internal Unsubscribe jobRegistry.onJobDone. */
  #unsubscribeJobDone: (() => void) | undefined;
  /**
   * @internal DeepSeek-lite parent inbox (followup / steer / inject).
   */
  readonly inbox: AgentInbox = new AgentInbox();
  /** @internal Skip appending `run()` prompt — wake claimed from inbox. */
  #inboxWakeSkipPrompt = false;
  /** @internal Re-entrancy guard for inbox-driven idle wakes. */
  #inboxWakeRunning = false;
  /** @internal Resolvers for {@link whenIdle}. */
  #idleWaiters: Array<() => void> = [];
  /**
   * @internal Remaining work units for Gap 3 stop-new-work.
   * `undefined` = unlimited. Decremented on tool batches / background spawns.
   */
  workBudgetRemaining: number | undefined;
  /** @internal Gap 9 Guardian reviewer. */
  guardian: GuardianReviewer;
  /** @internal Post-turn verifier cascade (§12). */
  verifyAfterTurn: boolean;
  /** @internal */
  verifierRules:
    | ReadonlyArray<import("./verifier/types.js").VerifierRule>
    | undefined;
  /** @internal */
  verifyLlmModel: ModelAdapter | undefined;
  /** @internal */
  verifyBudget:
    | import("./verifier/budget.js").VerifySessionBudget
    | undefined;
  /** @internal */
  verifyCriticality: "low" | "medium" | "high" | undefined;
  /** @internal */
  verifyCross: import("./verifier/cascade.js").CrossVerifyFn | undefined;
  /** @internal */
  onVerifyEscalate:
    | ((combined: import("./types.js").Verdict) => void)
    | undefined;
  /** @internal */
  verifyFailureJournal:
    | import("./verifier/failure-journal.js").VerifyFailureJournal
    | undefined;
  /** @internal Gap 8 team job board (optional). */
  teamJobRegistry:
    | import("./protocol/team-job-board.js").TeamJobRegistry
    | undefined;
  /** @internal Wave 1 — deferred tool grants (tool_search). */
  deferredGrants: DeferredGrantStore;
  /** @internal Wave 1 — code_mode namespace grants. */
  codeModeGrants: ReturnType<typeof createInMemoryCodeModeGrantStore>;
  /** @internal Wave 1 — tool_search enabled. */
  toolSearchEnabled: boolean;
  /** @internal Wave 3 — mailbox V2 board. */
  mailbox: AgentMailbox;
  /** @internal Wave 3 — schedule store (when enabled). */
  scheduleStore: ReturnType<typeof createScheduleStore> | undefined;
  /** @internal Wave 4 — goal store (when enabled). */
  goalStore: ReturnType<typeof createGoalStore> | undefined;
  /** @internal F10.6: parent session id (when this is a
   *  sub-agent). Every `TraceEvent.emit` includes
   *  this as `subagentOf` so the parent tracer can
   *  attribute events without consumer-side
   *  inference. Undefined for the root agent. */
  subagentOf: string | undefined;
  /**
   * @internal Phase B / Item 3.1: capability-module
   * registry. When set, the agent exposes a
   * `CapabilityContext` to the registry (so plugins can
   * register hooks / tools on this agent). The host
   * owns the registry's lifetime; the agent is just
   * a consumer.
   */
  plugins: import("./plugins/index.js").PluginRegistry | undefined;
  /** @internal F-fix: approval policy. Defaults to `on-request`. */
  approval: AskForApproval;
  /**
   * @internal Phase A / Item 5: the user-question service.
   * When set, the agent exposes the `ask_user` tool and
   * (when no explicit `askHandler` is configured) routes
   * approval asks through the same service. The setter
   * `setUserQuestions` lets hosts (e.g. the REPL) install
   * the service after construction; the tool is
   * registered / unregistered on the tool registry.
   */
  userQuestions: UserQuestionService | undefined;
  /**
   * @internal Protocol / TUI: assistant token sink for the
   * current `run()` turn. Set by `createAgentSessionBackend`
   * during `prompt`; cleared in `finally`.
   */
  assistantStreamSink: ((delta: string) => void) | undefined;
  /**
   * @internal Protocol / TUI: live tool stdout sink for the
   * current `run()` turn. Set by `createAgentSessionBackend`
   * during `prompt`; cleared in `finally`.
   */
  toolOutputSink:
    | ((info: { toolName: string; callId: string; stdout: string }) => void)
    | undefined;
  /** @internal Write/edit journal for `/undo`. */
  actionJournal: ActionJournal;
  /**
   * R4.2 — facts / answers that survive compaction.
   * @internal Hosts use `retainContext` / `listRetainedContext`.
   */
  retainedContext: RetainedContextStore;
  /** @internal Follow-ups / deferrals collected during the current `run()`. */
  turnHints: TurnHints = emptyTurnHints();
  /**
   * @internal System One decision gate (optional). Synced from the
   * session backend or CLI config layer.
   */
  decisionConfig: import("./decision/types.js").DecisionConfig | undefined;
  /** @internal */
  decisionClient: import("./decision/types.js").DecisionClient | undefined;
  /** @internal */
  decisionOnRecord:
    | ((
        record:
          | import("./decision/types.js").SafeAutoRecord
          | import("./decision/input-guard.js").InputGuardRecord
          | import("./decision/model-router.js").ModelRouterRecord,
      ) => void)
    | undefined;
  /**
   * @internal Last model-router profile id (incumbent for the next turn).
   * When unset, routing matches {@link decisionIncumbentProvider}/Model
   * against configured profiles (or uses an unmatched sentinel).
   */
  decisionModelProfileId: string | undefined;
  /**
   * @internal Live adapter provider/model labels for profile matching.
   */
  decisionIncumbentProvider: string | undefined;
  /** @internal */
  decisionIncumbentModel: string | undefined;
  /**
   * @internal Host called `setModel` — do not auto-route unless
   * the operator clears the lock (future: profile id `"auto"`).
   */
  decisionModelHostLocked = false;
  /**
   * @internal Last model-router choice (for config/get surface).
   */
  decisionModelRouterLastChosen: string | undefined;
  /**
   * @internal Phase A / Item 5 (self-review): `true` when
   * `this.askHandler` is the auto-installed
   * `AskForApproval` shim (i.e. NOT an explicit
   * host-supplied handler). Used by `setUserQuestions`
   * to know whether the shim should be REPLACED on a
   * service change, and by `setAskHandler(undefined)`
   * to know whether to install / clear the shim.
   *
   * **Invariant:** `this.askHandlerIsShim === false`
   * whenever `this.askHandler` is an explicit
   * host-supplied handler. The constructor + both
   * setters keep this invariant.
   */
  askHandlerIsShim: boolean;
  /**
   * ACP hosts subscribe so `todo_write` can push `plan_update`
   * without the tool knowing about JSON-RPC.
   * @internal
   */
  planItemsListener?: (sessionId: string, items: readonly PlanItem[]) => void;
  /**
   * T2.3: the per-tool-call execution seam, extracted
   * from this file. `run()` calls `executor.executeMany(calls, iter)`
   * for each batch of tool calls in the model's response.
   * The executor holds no state of its own — it reads
   * everything from a `ToolExecutorContext` that's
   * rebuilt each time `executor` is reassigned (today:
   * never; the context captures the live references).
   *
   * @internal T3.1: now public (no modifier) so the
   * `runAgentLoop` function in `./agent/run-loop.ts`
   * can call `agent.executor.executeMany`. The
   * public API doesn't expose `executor` — consumers
   * use `Agent.run`, never `agent.executor` directly.
   */
  executor: ToolExecutor;
  constructor(options: AgentOptions) {
    this.model = options.model;
    this.tools = options.tools;
    this.session = options.session;
    this.hooks = options.hooks ?? new HookRegistry();
    this.cwd = options.cwd ?? process.cwd();
    this.maxIterations = options.maxIterations ?? DEFAULT_MAX_ITERATIONS;
    this.maxContinuationPhases =
      options.maxContinuationPhases ?? DEFAULT_MAX_CONTINUATION_PHASES;
    this.retryPolicy = options.retryPolicy;
    this.maxCostUsd =
      options.maxCostUsd !== undefined && options.maxCostUsd > 0
        ? options.maxCostUsd
        : undefined;
    if (options.warnAtUsd === 0) {
      this.warnAtUsd = undefined;
    } else if (options.warnAtUsd !== undefined && options.warnAtUsd > 0) {
      this.warnAtUsd = options.warnAtUsd;
    } else if (this.maxCostUsd !== undefined) {
      this.warnAtUsd = this.maxCostUsd * 0.8;
    } else {
      this.warnAtUsd = undefined;
    }
    this.autoCompactThresholdTokens =
      options.autoCompactThresholdTokens !== undefined
        ? Math.max(0, Math.floor(options.autoCompactThresholdTokens))
        : 100_000;
    this.autoCompactKeepTokens =
      options.autoCompactKeepTokens !== undefined &&
      options.autoCompactKeepTokens > 0
        ? Math.floor(options.autoCompactKeepTokens)
        : 60_000;
    this.askHandler = options.askHandler;
    // Phase A / Item 5 (self-review): the shim is NOT
    // installed at this point — the explicit handler
    // wins by default. The shim is installed below
    // (in the `userQuestions` block) when both
    // `userQuestions` is set AND no explicit `askHandler`
    // was provided.
    this.askHandlerIsShim = false;
    this.lspManager = options.lspManager;
    this.tracer = options.tracer ?? new NullTracer();
    this.meshSubmitter = options.meshSubmitter;
    this.subagentBackgroundMode = options.subagentBackgroundMode ?? "one-shot";
    this.fanOutRegistry = options.fanOutRegistry;
    this.mcpClients = options.mcpClients;
    this.mcpToolsBridgeEnsured = false;
    this.startupHooksFired = false;
    this.jobRegistry = options.jobRegistry;
    this.terminalService = options.terminalService;
    this.memoryStore = options.memoryStore;
    this.consolidateMemoriesOnEnd =
      options.consolidateMemoriesOnEnd ??
      (options.memoryStore !== undefined);
    this.memoriesConsolidated = false;
    this.injectedCitationKeys = new Set();
    this.lifecyclePhase = "active";
    this.lastCompactionScore = undefined;
    this.spillStore = options.spillStore;
    this.skills = options.skills;
    this.skillCatalogDigest = undefined;
    this.shellEnvironmentPolicy = options.shellEnvironmentPolicy;
    this.maxSubagents = options.maxSubagents ?? DEFAULT_MAX_SUBAGENTS;
    this.maxParallelToolCalls =
      options.maxParallelToolCalls ?? DEFAULT_MAX_PARALLEL_TOOL_CALLS;
    this.pendingSettlementNotices = [];
    this.settlementFollowup = options.settlementFollowup ?? false;
    this.onIdleSettlement = options.onIdleSettlement;
    this.maxConsecutiveSettlementWakes =
      options.maxConsecutiveSettlementWakes ?? 3;
    this.workBudgetRemaining =
      options.workBudget !== undefined && Number.isFinite(options.workBudget)
        ? Math.max(0, Math.floor(options.workBudget))
        : undefined;
    this.guardian = options.guardian ?? NullGuardian;
    this.verifyAfterTurn =
      options.verifyAfterTurn === true ||
      process.env["ENVOY_VERIFY_AFTER_TURN"] === "1";
    this.verifierRules = options.verifierRules;
    this.verifyLlmModel = options.verifyLlmModel;
    this.verifyBudget = options.verifyBudget;
    // Tie verify admission to remaining session USD when a ceiling is set.
    if (this.verifyBudget !== undefined && this.maxCostUsd !== undefined) {
      const floorRaw = process.env["ENVOY_VERIFY_MIN_REMAINING_USD"];
      let floor = 0.01;
      if (floorRaw !== undefined && floorRaw.length > 0) {
        const parsed = Number(floorRaw);
        if (Number.isFinite(parsed) && parsed >= 0) floor = parsed;
      }
      this.verifyBudget.setSpendGate(
        floor,
        () => this.maxCostUsd! - this.costTracker.total().costUsd,
      );
    }
    this.verifyCriticality = options.verifyCriticality;
    this.verifyCross = options.verifyCross;
    this.onVerifyEscalate = options.onVerifyEscalate;
    this.verifyFailureJournal = options.verifyFailureJournal;
    this.teamJobRegistry = options.teamJobRegistry;
    this.deferredGrants = createDeferredGrantStore();
    this.codeModeGrants = createInMemoryCodeModeGrantStore();
    this.toolSearchEnabled = options.enableToolSearch === true;
    this.mailbox = new AgentMailbox();
    this.scheduleStore = undefined;
    this.goalStore = undefined;
    this.subagentOf = options.subagentOf;
    // Gap 4b: restore durable inbox queues from session header (no wake).
    const pending =
      this.session.getPendingInbox?.() ?? this.session.metadata.pendingInbox;
    if (pending !== undefined) {
      this.inbox.restore(pending);
    }
    // Gap 1: mark continuable children that did not survive process restart.
    this.#markStalePendingChildren();
    // Bash (and other non-subagent) jobs: push settlement notices the
    // same way background sub-agents do. Skip kind=subagent — those
    // already notify via onBackgroundSettle.
    if (this.jobRegistry !== undefined) {
      this.#unsubscribeJobDone = this.jobRegistry.onJobDone((snap) => {
        if (this.#disposed) return;
        if (snap.owner !== undefined && snap.owner !== this.session.id) {
          return;
        }
        if (snap.kind === "subagent") return;
        if (this.jobRegistry!.consumeSettlementNoticeSuppress(snap.id)) {
          return;
        }
        this.enqueueSettlementNotice(formatJobSettlementNotice(snap));
      });
    }
    this.approval = options.approval ?? "on-request";
    this.userQuestions = options.userQuestions;
    this.plugins = options.plugins;
    this.decisionConfig = options.decisionConfig;
    this.decisionClient = options.decisionClient;
    this.decisionOnRecord = options.decisionOnRecord;
    this.decisionModelProfileId = undefined;
    this.decisionIncumbentProvider = options.decisionModelHint?.provider;
    this.decisionIncumbentModel = options.decisionModelHint?.model;
    this.decisionModelHostLocked = false;
    this.decisionModelRouterLastChosen = undefined;
    this.assistantStreamSink = undefined;
    this.toolOutputSink = undefined;
    this.actionJournal = new ActionJournal();
    this.retainedContext = new RetainedContextStore();
    if (this.session.metadata.retainedContext !== undefined) {
      this.retainedContext.loadSnapshot(this.session.metadata.retainedContext);
    }
    this.turnHints = emptyTurnHints();
    this.tools.register(
      makeSuggestFollowUpsTool({
        record: (hints) => this.recordTurnHints(hints),
      }),
    );
    this.tools.register(
      makeWaitInboxActivityTool({
        wait: (opts) => this.waitForInboxActivity(opts),
      }),
    );
    if (options.enableRunCode === true) {
      this.tools.register(
        makeRunCodeTool({
          tools: this.tools,
          tryConsumeWorkBudget: (units) => this.tryConsumeWorkBudget(units),
          ...(options.runCodeMaxParallelSubCalls !== undefined
            ? { maxParallelSubCalls: options.runCodeMaxParallelSubCalls }
            : {}),
          ...(options.runCodeMaxInvokes !== undefined
            ? { maxInvokes: options.runCodeMaxInvokes }
            : {}),
        }),
      );
    }
    if (options.enableCodeMode === true) {
      for (const tool of makeCodeModeTools({
        tools: this.tools,
        grants: this.codeModeGrants,
        tryConsumeWorkBudget: (units) => this.tryConsumeWorkBudget(units),
      })) {
        this.tools.register(tool);
      }
    }
    if (this.toolSearchEnabled) {
      this.tools.register(
        makeToolSearchTool({
          tools: this.tools,
          grants: this.deferredGrants,
          codeModeGrants: this.codeModeGrants,
        }),
      );
    }
    if (options.enableSchedule === true) {
      this.scheduleStore = createScheduleStore();
      for (const tool of makeScheduleTools(this.scheduleStore)) {
        this.tools.register(tool);
      }
    }
    if (options.enableGoals === true) {
      this.goalStore = createGoalStore();
      for (const tool of makeGoalTools({
        store: this.goalStore,
        emit: (e) => {
          this.emit({
            kind: "goal_physiology",
            ts: new Date().toISOString(),
            phase: e.phase,
            goalId: e.goalId,
            energy: e.energy,
            ...(e.detail !== undefined ? { detail: e.detail } : {}),
            ...(e.relevance !== undefined ? { relevance: e.relevance } : {}),
            ...(e.quiescence !== undefined
              ? { quiescence: e.quiescence }
              : {}),
            ...(e.quiescenceKind !== undefined
              ? { quiescenceKind: e.quiescenceKind }
              : {}),
            ...(e.cost !== undefined ? { cost: e.cost } : {}),
          });
        },
      })) {
        this.tools.register(tool);
      }
      // Resume/fork: disarm auto goal rounds until human re-arms.
      const prov = this.session.metadata.provenance;
      if (
        prov?.resumedFrom !== undefined ||
        prov?.forkedFrom !== undefined ||
        prov?.goalsClearedOnFork === true
      ) {
        disarmGoalRounds(this.#goalRoundState);
      }
    }
    if (options.enablePresent === true) {
      this.tools.register(
        makePresentTool({ getSession: () => this.session }),
      );
    }
    if (
      options.enableMcpResources === true &&
      this.mcpClients !== undefined
    ) {
      for (const tool of makeMcpResourceTools(this.mcpClients)) {
        this.tools.register(tool);
      }
    }
    if (this.teamJobRegistry !== undefined) {
      for (const tool of makeTeamTools({
        registry: this.teamJobRegistry,
        getModel: () => this.model,
        getCwd: () => this.cwd,
      })) {
        this.tools.register(tool);
      }
    }
    // F9.2: register the 4 LSP tools when the host provides
    // a manager. We do this AFTER the constructor sets
    // `this.tools` so the registry is available.
    if (this.lspManager) {
      for (const tool of makeLspTools(this.lspManager)) {
        this.tools.register(tool);
      }
    }
    // Phase A / Item 5: register the `ask_user` tool when
    // the host provides a UserQuestionService. Without
    // the service, the model never sees the tool (opt-in,
    // same pattern as `task` + LSP). The tool closes
    // over the service; `setUserQuestions(s)` replaces
    // it with a fresh closure over the new service.
    // Cursor-style checklist — always available so EnvoyDev can track progress.
    this.tools.register(
      makeTodoWriteTool({
        onChange: (sessionId, items) => this.planItemsListener?.(sessionId, items),
      }),
    );
    if (this.userQuestions) {
      this.tools.register(
        makeAskUserTool({
          service: this.userQuestions,
          onLateAnswer: (info) => {
            // steer wakes an idle agent; inject alone would sit until the next turn.
            this.steer(
              `Late answer for ${info.pendingId} (${info.prompt}): ${info.answer.value}`,
            );
          },
        }),
      );
      this.tools.register(
        makeEnterPlanModeTool({ userQuestions: this.userQuestions }),
      );
      this.tools.register(
        makeExitPlanModeTool({ userQuestions: this.userQuestions }),
      );
      // When the host did NOT provide an explicit
      // `askHandler`, install a shim that delegates to
      // the same service. The shim is a `AskHandler`
      // (F9.1) that translates the AskRequest into a
      // UserQuestionRequest and the answer back into
      // an AskDecision. Host-supplied handlers always
      // win (they take precedence over the shim).
      if (this.askHandler === undefined) {
        this.askHandler = createAskForApprovalShim({
          service: this.userQuestions,
        });
        this.askHandlerIsShim = true;
      }
    }
    // F10.1: register the `task` tool when the host
    // provides a MeshSubmitter. Without one, the
    // model never sees the tool (opt-in).
    if (this.meshSubmitter) {
      // F10.5: cost aggregation callback. When the
      // task tool returns a SubagentResult (single
      // or fan-out aggregated), the parent adds the
      // result's costUsd to its own CostTracker. The
      // callback is wired through the tool to keep
      // the tool ignorant of the parent's tracker.
      const reserveSubagentBudget = (
        ceilingUsd: number,
      ): { ok: true } | { ok: false; reason: string } => {
        if (this.maxCostUsd === undefined) return { ok: true };
        const ceiling = Math.max(0, ceilingUsd);
        const spent = this.costTracker.total().costUsd;
        if (spent + this.#reservedSubagentUsd + ceiling > this.maxCostUsd) {
          return {
            ok: false,
            reason:
              `parent maxCostUsd pre-admit refuse: spent $${spent.toFixed(4)}` +
              ` + reserved $${this.#reservedSubagentUsd.toFixed(4)}` +
              ` + child ceiling $${ceiling.toFixed(4)}` +
              ` would exceed $${this.maxCostUsd}`,
          };
        }
        this.#reservedSubagentUsd += ceiling;
        return { ok: true };
      };
      const releaseSubagentBudget = (ceilingUsd: number): void => {
        this.#reservedSubagentUsd = Math.max(
          0,
          this.#reservedSubagentUsd - Math.max(0, ceilingUsd),
        );
      };
      const onSubagentComplete = (result: SubagentResult): void => {
        if (result.costUsd > 0) {
          this.costTracker.addSubagentCost(result.costUsd);
        }
        // F-fix: sub-agent costs count toward the parent's cap.
        // The cap check normally runs after model calls; this is
        // the only point where sub-agent costs enter the tracker.
        // Pre-admit (reserveSubagentBudget) bounds parallel overshoot;
        // this is the post-actual hard abort.
        if (this.maxCostUsd !== undefined) {
          const total = this.costTracker.total();
          if (total.costUsd > this.maxCostUsd) {
            const reason =
              `max-cost-usd exceeded (incl. sub-agent costs): $${total.costUsd.toFixed(4)} > $${this.maxCostUsd}`;
            this.noteBrake(reason);
            this.emit({
              kind: "cost_snapshot",
              ts: new Date().toISOString(),
              spentUsd: total.costUsd,
              ceilingUsd: this.maxCostUsd,
              ...(this.warnAtUsd !== undefined
                ? { warnAtUsd: this.warnAtUsd }
                : {}),
              level: "exceeded",
              inputTokens: total.inputTokens,
              outputTokens: total.outputTokens,
              ...(total.cacheReadTokens > 0
                ? { cacheReadTokens: total.cacheReadTokens }
                : {}),
            });
            this.abortController.abort(reason);
          }
        }
      };
      const emitGoalPhysiology = (e: {
        phase: "create" | "debit" | "recharge" | "quiesce" | "sponsor";
        goalId: string;
        energy: number;
        detail?: string;
        relevance?: string;
        quiescence?: string;
        quiescenceKind?: string;
        cost?: number;
      }): void => {
        this.emit({
          kind: "goal_physiology",
          ts: new Date().toISOString(),
          phase: e.phase,
          goalId: e.goalId,
          energy: e.energy,
          ...(e.detail !== undefined ? { detail: e.detail } : {}),
          ...(e.relevance !== undefined ? { relevance: e.relevance } : {}),
          ...(e.quiescence !== undefined ? { quiescence: e.quiescence } : {}),
          ...(e.quiescenceKind !== undefined
            ? { quiescenceKind: e.quiescenceKind }
            : {}),
          ...(e.cost !== undefined ? { cost: e.cost } : {}),
        });
      };
      this.tools.register(
        makeTaskTool({
          submitter: this.meshSubmitter,
          reserveSubagentBudget,
          releaseSubagentBudget,
          ...(this.fanOutRegistry ? { fanOutRegistry: this.fanOutRegistry } : {}),
          onSubagentComplete,
          onBackgroundSpawn: (info) => {
            this.noteChildSpawn({
              sessionId: info.agentId,
              jobId: info.jobId,
              objective: info.objective,
            });
          },
          onBackgroundSettle: (info) => {
            this.session.recordEvent?.(
              buildSessionEvent("child_settle", {
                detail: info.agentId,
                sessionId: info.agentId,
                jobId: info.jobId,
              }),
            );
            this.emit({
              kind: "orchestration",
              ts: new Date().toISOString(),
              phase: "subagent_settle",
              agentId: info.agentId,
              jobId: info.jobId,
              status: info.result.status,
            });
            this.#syncPendingChildren();
            this.enqueueSettlementNotice(formatSettlementNotice(info));
          },
          maxSubagents: this.maxSubagents,
          maxParallel: this.maxParallelToolCalls,
          backgroundMode: this.subagentBackgroundMode,
          ...(this.jobRegistry ? { jobs: this.jobRegistry } : {}),
          ...(this.goalStore !== undefined
            ? { goalStore: this.goalStore, emitGoalPhysiology }
            : {}),
        }),
      );
      this.tools.register(
        makeWorkflowTool({
          submitter: this.meshSubmitter,
          maxSubagents: this.maxSubagents,
          onSubagentComplete,
          reserveSubagentBudget,
          releaseSubagentBudget,
          ...(this.goalStore !== undefined
            ? { goalStore: this.goalStore, emitGoalPhysiology }
            : {}),
        }),
      );
      // Background/steerable children: the control tools exist only when
      // the submitter can actually run them. Registering `send_message`
      // against a submitter with no handle registry would advertise a
      // capability that always errors.
      if (supportsContinuable(this.meshSubmitter)) {
        const controlTools = makeSubagentControlTools(this.meshSubmitter, {
          ...(this.jobRegistry !== undefined
            ? { jobs: this.jobRegistry }
            : {}),
          callerSessionId: this.session.id,
          getPendingChildren: () =>
            this.session.getPendingChildren?.() ??
            this.session.metadata.pendingChildren ??
            [],
        });
        for (const tool of controlTools) {
          this.tools.register(tool);
        }
        const taskTool = this.tools.get("task");
        const underlying = [
          ...(taskTool !== undefined ? [taskTool] : []),
          ...controlTools,
        ];
        for (const alias of makeCollaborationAliasTools({
          underlying,
          waitInboxActivity: (opts) => this.waitForInboxActivity(opts),
        })) {
          this.tools.register(alias);
        }
      }
    }
    if (options.abortSignal) {
      // Wrap caller-provided signal so we can also fire on
      // internal errors without leaking listeners.
      this.#externalAbortSignal = options.abortSignal;
      this.abortController = new AbortController();
      this.#linkExternalAbort(options.abortSignal);
    } else {
      this.abortController = new AbortController();
    }
    this.systemPrompt = options.systemPrompt;
    // Host-supplied ConfigLayer policy wins; otherwise derive from
    // session permission mode (bash uses this via ToolContext).
    this.sandboxPolicy =
      options.sandboxPolicy ??
      policyFromMode(
        this.session.metadata.permissionMode ?? "read-only",
        this.cwd,
      );
    this.autoRun = options.autoRun;
    this.permissionPresetName = options.permissionPreset;
    this.sandboxExecutor = options.sandboxExecutor;
    this.protectCredentialFiles = options.protectCredentialFiles === true;
    this.execWorld = options.execWorld;
    // Cost tracker. Prefer the host's model hint when known so
    // pre-call spend admission prices correctly before the first
    // response. Otherwise "local" ($0) until addUsage sees a model.
    this.costTracker = new CostTracker({
      model: this.decisionIncumbentModel ?? "local",
      ...(this.warnAtUsd !== undefined ? { warnAtUsd: this.warnAtUsd } : {}),
      ...(this.maxCostUsd !== undefined
        ? { ceilingUsd: this.maxCostUsd }
        : {}),
    });
    // T2.3: build the ToolExecutor. The context captures
    // live references to the agent's state; methods on the
    // executor (executeMany, execute) read them at call
    // time, not construction time. `noteToolCall` is a
    // closure that bumps the per-run counter.
    this.executor = new ToolExecutor(this.buildExecutorContext());
  }

  /**
   * T2.3: build the ToolExecutor context. Called once
   * in the constructor; the returned object holds
   * references (not snapshots) so the executor always
   * reads the agent's live state. `sandboxPolicy`,
   * `askHandler`, and `approval` are getter callbacks
   * because they can change at runtime (REPL slash
   * commands `/sandbox`, future `/askHandler`, and
   * `/approval`).
   */
  private buildExecutorContext(): ToolExecutorContext {
    return {
      hooks: this.hooks,
      tools: this.tools,
      session: this.session,
      cwd: this.cwd,
      getDomainSandboxPolicy: (toolName) => {
        if (!isBrowserDomainTool(toolName) && !isMobileDomainTool(toolName)) {
          return undefined;
        }
        const live = this.sandboxPolicy;
        const allowed = isBrowserDomainTool(toolName)
          ? isWebBrowserAccessAllowed(live)
          : isMobileDeviceAccessAllowed(live);
        if (!allowed) return undefined;
        const scoped = expandSandboxPolicyForDomainTool(live, toolName, this.cwd);
        // Preserve plan mode's filtering of domain roots by transforming
        // after expanding, as the previous session-wide expansion did.
        return modeForcesReadOnly(this.session.getCollaborationMode().kind)
          ? readOnlyPolicyPreservingDomainRoots(scoped, this.cwd)
          : scoped;
      },
      getSandboxPolicy: () => {
        // R4.6: plan/review force read-only for bash validators even
        // when the host's configured sandbox is writeable — but keep
        // webdev/mobile domain roots so browser/device work can still write caches.
        const kind = this.session.getCollaborationMode().kind;
        if (modeForcesReadOnly(kind)) {
          return readOnlyPolicyPreservingDomainRoots(
            this.sandboxPolicy,
            this.cwd,
          );
        }
        return this.sandboxPolicy;
      },
      getSandboxExecutor: () =>
        this.sandboxExecutor ??
        resolveSandboxExecutor({ policy: this.sandboxPolicy }),
      getProtectCredentialFiles: () => this.protectCredentialFiles,
      getAskHandler: () => this.askHandler,
      getApproval: () => this.approval,
      getShellEnv: () =>
        applyShellEnvironmentPolicy(this.shellEnvironmentPolicy),
      abortSignal: this.abortController.signal,
      getAbortSignal: () => this.abortController.signal,
      maxSubagents: this.maxSubagents,
      getMaxParallelToolCalls: () => this.maxParallelToolCalls,
      tryConsumeWorkBudget: (units) => this.tryConsumeWorkBudget(units),
      guardian: this.guardian,
      isToolVisibleToModel: (tool) => this.isToolVisibleToModel(tool),
      meshSubmitter: this.meshSubmitter,
      ...(this.fanOutRegistry !== undefined
        ? { fanOutRegistry: this.fanOutRegistry }
        : {}),
      ...(this.execWorld !== undefined ? { execWorld: this.execWorld } : {}),
      // The agent's `emit` wraps the tracer with the
      // `subagentOf` tag. We pass the bound method
      // so the executor doesn't have to know about
      // sub-agent state.
      emit: (event) => this.emit(event),
      // Counter increment as a closure so the
      // executor never has to touch `this.toolCallCount`
      // directly.
      noteToolCall: () => {
        this.toolCallCount++;
      },
      emitToolOutput: (info) => {
        this.toolOutputSink?.(info);
      },
      recordUndo: (entry) => {
        this.actionJournal.push(entry);
      },
    };
  }

  /** The AbortSignal tools see in their context. */
  get abortSignal(): AbortSignal {
    return this.abortController.signal;
  }

  /** Whether `/undo` can restore the last write/edit. */
  canUndo(): boolean {
    return this.actionJournal.canUndo();
  }

  /** Restore the last journaled write or edit. */
  async undoLastFileChange(): Promise<{
    path: string;
    action: "restored" | "removed";
  }> {
    return this.actionJournal.undoLast();
  }

  /** Clear follow-up hints at the start of each `run()`. */
  clearTurnHints(): void {
    this.turnHints = emptyTurnHints();
  }

  /** Merge hints from `suggest_follow_ups` tool calls. */
  recordTurnHints(partial: TurnHints): void {
    this.turnHints = mergeTurnHints(this.turnHints, partial);
  }

  /**
   * Await the session's durability barrier.
   *
   * Compaction publishes atomically but does not itself wait for the
   * fsync, so a host that wants "the compaction is on disk before I
   * report success" awaits this. Called internally after summarised
   * compaction.
   */
  async flushSession(): Promise<void> {
    await this.session.flush();
  }

  /**
   * Append PreCompact `add-context` (if any) and fire `PostCompact`.
   */
  async #postCompact(
    messagesBefore: number,
    summarized: boolean,
    preContext = "",
    score?: number,
    strategy: import("./session/format.js").CompactionStrategy = summarized
      ? "summary"
      : "drop",
  ): Promise<void> {
    if (preContext.length > 0) {
      this.session.appendMessage("user", [
        { type: "text", text: preContext },
      ]);
    }
    this.#syncRetainedToSession();
    const after = this.session.messages.length;
    const droppedCount = Math.max(0, messagesBefore - after);
    // Prefer explicit score; else the value set by summarizeDroppedMessages.
    const effectiveScore = score ?? this.lastCompactionScore;
    if (effectiveScore !== undefined) this.lastCompactionScore = effectiveScore;
    // Legacy string event (still useful for grepping older tooling).
    this.session.recordEvent?.(
      buildSessionEvent("compact", {
        detail:
          `phase=done:summarized=${summarized}:` +
          `before=${messagesBefore}:after=${after}:dropped=${droppedCount}` +
          (effectiveScore !== undefined
            ? `:score=${effectiveScore.toFixed(3)}`
            : ""),
      }),
    );
    // v3 typed forensic record.
    this.session.recordCompaction?.(
      buildSessionCompactionRecord({
        strategy,
        beforeMessages: messagesBefore,
        afterMessages: after,
        droppedCount,
        summarized,
        ...(effectiveScore !== undefined ? { score: effectiveScore } : {}),
      }),
    );
    await firePostCompact(this.hooks, {
      sessionId: this.session.id,
      messagesBefore,
      messagesAfter: after,
      droppedCount,
      summarized,
    });
    this.lifecyclePhase = "active";
  }

  /** Enter compacting phase (lightweight FSM for hosts/UI). */
  #beginCompacting(): void {
    this.lifecyclePhase = "compacting";
  }

  /** Persist retained fragments into session metadata for `--resume`. */
  #syncRetainedToSession(): void {
    const snap = this.retainedContext.toSnapshot();
    if (snap.length === 0) {
      delete this.session.metadata.retainedContext;
    } else {
      this.session.metadata.retainedContext = snap;
    }
  }

  /** Identity of the running turn, or `undefined` when idle. */
  get activeTurnId(): string | undefined {
    return this.#activeTurnId;
  }

  /**
   * Deliver a background-settlement notice DeepSeek-style:
   * - mid-turn → queue for flush before the next model call
   * - idle + host hook → `onIdleSettlement`
   * - idle + `settlementFollowup` → auto `run(notice)`
   * - idle otherwise → queue until the next host turn
   */
  enqueueSettlementNotice(notice: string): void {
    if (this.#disposed) return;
    if (this.#activeTurnId !== undefined) {
      this.pendingSettlementNotices.push(notice);
      return;
    }
    if (this.onIdleSettlement !== undefined) {
      void Promise.resolve(this.onIdleSettlement(notice)).catch(() => undefined);
      return;
    }
    if (this.settlementFollowup) {
      if (this.#settlementWakeCount >= this.maxConsecutiveSettlementWakes) {
        // Wake budget exhausted — queue for the next host turn only.
        this.pendingSettlementNotices.push(notice);
        return;
      }
      if (!this.canAdmitNewWork()) {
        this.pendingSettlementNotices.push(notice);
        return;
      }
      void this.#runSettlementFollowup(notice);
      return;
    }
    this.pendingSettlementNotices.push(notice);
  }

  /**
   * Append any queued settlement notices to the session (user-role text).
   * Called by the run loop before each model call.
   */
  flushSettlementNotices(): void {
    if (this.pendingSettlementNotices.length === 0) return;
    const notices = this.pendingSettlementNotices.splice(
      0,
      this.pendingSettlementNotices.length,
    );
    for (const text of notices) {
      this.session.appendMessage("user", [{ type: "text", text }]);
    }
  }

  /**
   * Admit pending inbox messages into the transcript as user-role text.
   * - `turn-start`: all next-step + one next-turn (DeepSeek first-step claim)
   * - `step`: next-step only
   */
  flushInbox(mode: "turn-start" | "step"): void {
    const entries =
      mode === "turn-start"
        ? this.inbox.claimTurnStart()
        : this.inbox.claimStep();
    for (const entry of entries) {
      this.session.appendMessage("user", inboxContentToBlocks(entry.content));
      this.session.recordEvent?.(
        buildSessionEvent("inbox_claim", {
          detail: `${mode}:${entry.target}`,
        }),
      );
    }
    if (entries.length > 0) this.#syncPendingInbox();
  }

  /** True when the next `run()` should not append its prompt (inbox wake). */
  consumeInboxWakeSkipPrompt(): boolean {
    if (!this.#inboxWakeSkipPrompt) return false;
    this.#inboxWakeSkipPrompt = false;
    return true;
  }

  /**
   * Queue a message for its own turn and wake if idle (DeepSeek followup).
   */
  followup(content: InboxContent): void {
    this.#enqueueInbox("next-turn", content, true);
  }

  /**
   * Queue a message for the next step boundary and wake if idle
   * (DeepSeek steer). Mid-turn: flushed before the next model call.
   *
   * **preserveOnSteer:** this never cancels pending ask_user /
   * permission prompts or aborts the turn. Hosts must not call
   * `abort` / `cancelPendingUserQuestions` when delivering a steer
   * (Codex `openai/preserveOnSteer` contract).
   */
  steer(content: InboxContent): void {
    this.#enqueueInbox("next-step", content, true);
  }

  /**
   * Queue a next-step message without waking (DeepSeek inject).
   * Delivered when a later steer/followup/host turn claims it.
   */
  inject(content: InboxContent): void {
    this.#enqueueInbox("next-step", content, false);
  }

  /**
   * Resolves when no turn is active and no settlement/inbox auto-wake
   * is running.
   */
  whenIdle(): Promise<void> {
    if (this.#isIdle()) return Promise.resolve();
    return new Promise<void>((resolve) => {
      this.#idleWaiters.push(resolve);
    });
  }

  /**
   * Wait until the next inbox enqueue (followup/steer/inject), or
   * timeout/abort (Gap 2 activity wait).
   */
  waitForInboxActivity(options?: {
    signal?: AbortSignal;
    timeoutMs?: number;
  }): Promise<{ target: "next-turn" | "next-step"; content: InboxContent }> {
    if (this.#disposed) {
      return Promise.reject(new Error("agent disposed"));
    }
    return new Promise((resolve, reject) => {
      let settled = false;
      const finish = (
        err: Error | undefined,
        event?: { target: "next-turn" | "next-step"; content: InboxContent },
      ) => {
        if (settled) return;
        settled = true;
        unsub();
        options?.signal?.removeEventListener("abort", onAbort);
        if (timer !== undefined) clearTimeout(timer);
        if (err) reject(err);
        else resolve(event!);
      };
      const unsub = this.inbox.onActivity((event) => {
        finish(undefined, event);
      });
      const onAbort = () => {
        finish(new Error("waitForInboxActivity aborted"));
      };
      if (options?.signal !== undefined) {
        if (options.signal.aborted) {
          finish(new Error("waitForInboxActivity aborted"));
          return;
        }
        options.signal.addEventListener("abort", onAbort, { once: true });
      }
      const timer =
        options?.timeoutMs !== undefined
          ? setTimeout(() => {
              finish(new Error("waitForInboxActivity timed out"));
            }, options.timeoutMs)
          : undefined;
    });
  }

  /** @internal Consume one work-budget unit; returns false when exhausted. */
  tryConsumeWorkBudget(units = 1): boolean {
    if (this.workBudgetRemaining === undefined) return true;
    if (this.workBudgetRemaining < units) return false;
    this.workBudgetRemaining -= units;
    return true;
  }

  /**
   * Gap 4 — host turn / wake admission (Codex stop-new-work).
   * Distinct from {@link tryConsumeWorkBudget}: this only peeks.
   * Tool batches still consume; exhausted budget refuses new turns.
   */
  canAdmitNewWork(): boolean {
    if (this.workBudgetRemaining === undefined) return true;
    return this.workBudgetRemaining > 0;
  }

  /**
   * Wave 3 — claim due schedules and inject prompts into the inbox.
   * Hosts (or whenIdle) should call this periodically.
   */
  tickSchedules(now?: Date): number {
    if (this.scheduleStore === undefined) return 0;
    const due = this.scheduleStore.claimDue(now);
    for (const task of due) {
      void this.inject(`[schedule ${task.id}] ${task.prompt}`);
    }
    return due.length;
  }

  /** Wave 3 — list schedule tasks (empty when schedule tools are off). */
  listSchedules(): ReadonlyArray<
    import("./schedule/store.js").ScheduleTask
  > {
    return this.scheduleStore?.list() ?? [];
  }

  /** Wave 4 — list goals (empty when goal tools are off). */
  listGoals(): ReadonlyArray<import("./goal/store.js").Goal> {
    return this.goalStore?.list() ?? [];
  }

  /** Wave 3 — create a schedule from the host / REPL (no model turn). */
  createSchedule(input: {
    prompt: string;
    runAt?: string;
    everyMs?: number;
  }): import("./schedule/store.js").ScheduleTask {
    if (this.scheduleStore === undefined) {
      throw new Error("schedules not enabled (pass enableSchedule: true)");
    }
    return this.scheduleStore.create(input);
  }

  /** Wave 4/11 — create a goal/Objective from the host / REPL (no model turn). */
  createGoal(
    input: import("./goal/store.js").GoalCreateInput,
  ): import("./goal/store.js").Goal {
    if (this.goalStore === undefined) {
      throw new Error("goals not enabled (pass enableGoals: true)");
    }
    const goal = this.goalStore.create(input);
    this.emit({
      kind: "goal_physiology",
      ts: new Date().toISOString(),
      phase: "create",
      goalId: goal.id,
      energy: goal.energy,
      detail: goal.title,
    });
    // Creating/updating goals re-arms round continuation.
    armGoalRounds(this.#goalRoundState);
    return goal;
  }

  /** Allow automatic `<goal_round>` steers after resume/fork disarm. */
  armGoalRounds(): void {
    armGoalRounds(this.#goalRoundState);
  }

  /** Stop automatic goal rounds (e.g. after resume until human continues). */
  disarmGoalRounds(): void {
    disarmGoalRounds(this.#goalRoundState);
  }

  /**
   * Replay token pressure from the current transcript (no model call).
   * Used by hosts / compaction chrome (DeepSeek token-meter analogue).
   */
  measureTokenPressure(opts?: {
    elevatedAt?: number;
    criticalAt?: number;
  }): import("./context/token-pressure.js").TokenPressureSnapshot {
    return measureTokenPressure({
      messages: this.session.messages,
      elevatedAt: opts?.elevatedAt ?? this.autoCompactThresholdTokens,
      ...(opts?.criticalAt !== undefined
        ? { criticalAt: opts.criticalAt }
        : {}),
    });
  }

  /**
   * @internal After a successful end_turn, maybe queue a goal round steer.
   */
  maybeQueueGoalRound(): void {
    if (this.goalStore === undefined) return;
    const decision = decideGoalRound(this.#goalRoundState, this.goalStore);
    if (decision.hint !== undefined && decision.blocked === true) {
      this.inject(decision.hint);
      return;
    }
    if (decision.queue && decision.hint !== undefined) {
      this.steer(decision.hint);
    }
  }

  /** Wave 3 — deliver a child message onto the mailbox board. */
  deliverMailbox(fromChildId: string, body: string): void {
    const msg = this.mailbox.deliver(fromChildId, body);
    this.session.recordEvent?.(
      buildSessionEvent("inbox_splice", {
        detail: `mailbox from ${fromChildId}: ${msg.id}`,
        sessionId: fromChildId,
      }),
    );
  }

  /**
   * Wave 1 — whether a registered tool should appear in the model catalog.
   * Deferred tools require a `tool_search` (or equivalent) grant.
   */
  isToolVisibleToModel(tool: { name: string; exposure?: string } | import("./tools/types.js").Tool): boolean {
    if (!this.toolSearchEnabled) return true;
    if (tool.name === "tool_search") return true;
    if (getToolExposure(tool as import("./tools/types.js").Tool) === "always") {
      return true;
    }
    return this.deferredGrants.has(tool.name);
  }

  #isIdle(): boolean {
    return (
      this.#activeTurnId === undefined &&
      !this.#settlementFollowupRunning &&
      !this.#inboxWakeRunning
    );
  }

  #resolveIdleWaiters(): void {
    if (!this.#isIdle() || this.#idleWaiters.length === 0) return;
    const waiters = this.#idleWaiters.splice(0, this.#idleWaiters.length);
    for (const w of waiters) w();
  }

  #enqueueInbox(
    target: "next-turn" | "next-step",
    content: InboxContent,
    wakeup: boolean,
  ): void {
    if (this.#disposed) return;
    this.inbox.enqueue(target, content);
    this.#syncPendingInbox();
    const detail = `${target}${wakeup ? "+wake" : ""}`;
    this.session.recordDiagnostic?.({
      kind: "inbox_splice",
      at: new Date().toISOString(),
      detail,
    });
    this.session.recordEvent?.(
      buildSessionEvent("inbox_splice", { detail }),
    );
    if (wakeup) this.#wakeFromInbox();
  }

  /** Mirror inbox queues onto session metadata for durable resume. */
  #syncPendingInbox(): void {
    const snap = this.inbox.snapshot();
    if (this.session.setPendingInbox !== undefined) {
      this.session.setPendingInbox(
        snap.nextTurn.length === 0 && snap.nextStep.length === 0
          ? undefined
          : snap,
      );
      return;
    }
    if (snap.nextTurn.length === 0 && snap.nextStep.length === 0) {
      delete this.session.metadata.pendingInbox;
    } else {
      this.session.metadata.pendingInbox = snap;
    }
  }

  /** Gap 1 — mirror listSubagents into session.metadata.pendingChildren. */
  #syncPendingChildren(): void {
    const ownerId = this.session.id;
    const list = (this.meshSubmitter?.listSubagents?.() ?? []).filter(
      (r) =>
        r.ownerSessionId === undefined || r.ownerSessionId === ownerId,
    );
    const children: PendingChildSnapshot[] = list.map((r) => ({
      sessionId: r.sessionId,
      objective: r.objective,
      ...(r.capabilityTag !== undefined
        ? { capabilityTag: r.capabilityTag }
        : {}),
      status: r.status,
      startedAt: r.startedAt,
      ...(r.completedAt !== undefined ? { completedAt: r.completedAt } : {}),
      ...(r.generation !== undefined ? { generation: r.generation } : {}),
    }));
    if (this.session.setPendingChildren !== undefined) {
      this.session.setPendingChildren(
        children.length === 0 ? undefined : children,
      );
      return;
    }
    if (children.length === 0) delete this.session.metadata.pendingChildren;
    else this.session.metadata.pendingChildren = children;
  }

  /**
   * Gap 1 — on resume, mark header children as stale when no live handle.
   * Does not invent zombies: process restart cannot revive in-process kids.
   */
  #markStalePendingChildren(): void {
    const existing =
      this.session.getPendingChildren?.() ??
      this.session.metadata.pendingChildren ??
      [];
    if (existing.length === 0) return;
    const getHandle = (
      this.meshSubmitter as
        | { getHandle?: (id: string) => unknown }
        | undefined
    )?.getHandle;
    const next: PendingChildSnapshot[] = existing.map((c) => {
      const alive =
        typeof getHandle === "function" && getHandle(c.sessionId) !== undefined;
      if (alive) return c;
      if (c.status === "stale") return c;
      return { ...c, status: "stale" as const };
    });
    if (this.session.setPendingChildren !== undefined) {
      this.session.setPendingChildren(next);
    } else {
      this.session.metadata.pendingChildren = next;
    }
  }

  /** @internal Notify child spawn for event log + pendingChildren. */
  noteChildSpawn(info: {
    sessionId: string;
    jobId?: string;
    objective: string;
  }): void {
    this.session.recordEvent?.(
      buildSessionEvent("child_spawn", {
        detail: info.objective.slice(0, 120),
        sessionId: info.sessionId,
        ...(info.jobId !== undefined ? { jobId: info.jobId } : {}),
      }),
    );
    this.emit({
      kind: "orchestration",
      ts: new Date().toISOString(),
      phase: "subagent_spawn",
      detail: info.objective.slice(0, 120),
      agentId: info.sessionId,
      ...(info.jobId !== undefined ? { jobId: info.jobId } : {}),
    });
    this.#syncPendingChildren();
  }

  #wakeFromInbox(): void {
    if (this.#disposed) return;
    if (this.#activeTurnId !== undefined) return;
    if (this.#settlementFollowupRunning || this.#inboxWakeRunning) return;
    if (this.inbox.isEmpty) return;
    // Gap 4: stop-new-work — leave messages parked until budget recovers.
    if (!this.canAdmitNewWork()) return;
    this.#inboxWakeRunning = true;
    this.#inboxWakeSkipPrompt = true;
    void (async () => {
      try {
        await this.run("");
      } catch {
        /* never throw from wake path */
      } finally {
        this.#inboxWakeRunning = false;
        this.#resolveIdleWaiters();
        // Drain remaining next-turn messages with further wakes.
        if (
          !this.#disposed &&
          this.#activeTurnId === undefined &&
          !this.inbox.isEmpty &&
          this.inbox.nextTurnLength > 0
        ) {
          this.#wakeFromInbox();
        }
      }
    })();
  }

  async #runSettlementFollowup(notice: string): Promise<void> {
    if (
      this.#disposed ||
      this.#settlementFollowupRunning ||
      this.#activeTurnId !== undefined
    ) {
      if (!this.#disposed) this.pendingSettlementNotices.push(notice);
      return;
    }
    if (this.#settlementWakeCount >= this.maxConsecutiveSettlementWakes) {
      this.pendingSettlementNotices.push(notice);
      return;
    }
    if (!this.canAdmitNewWork()) {
      this.pendingSettlementNotices.push(notice);
      return;
    }
    this.#settlementFollowupRunning = true;
    this.#settlementWakeCount += 1;
    try {
      await this.run(notice);
    } catch {
      /* Host can inspect session; never throw from settle path. */
    } finally {
      this.#settlementFollowupRunning = false;
      if (
        !this.#disposed &&
        this.#activeTurnId === undefined &&
        this.pendingSettlementNotices.length > 0 &&
        this.settlementFollowup &&
        this.onIdleSettlement === undefined &&
        this.#settlementWakeCount < this.maxConsecutiveSettlementWakes
      ) {
        const more = this.pendingSettlementNotices
          .splice(0, this.pendingSettlementNotices.length)
          .join("\n\n");
        // Starts sync-set of #settlementFollowupRunning before await —
        // so the idle resolve below stays blocked until that chain ends.
        void this.#runSettlementFollowup(more);
      }
      // Mirror #wakeFromInbox: clear the settle flag then wake idle waiters
      // (cancel repair / hosts awaiting whenIdle).
      this.#resolveIdleWaiters();
    }
  }

  /**
   * Mark a turn as running and return its identity.
   *
   * Called by the run loop. Exposed so a host can capture the id and
   * later abort *that* turn specifically.
   */
  beginTurn(): string {
    this.#turnSeq += 1;
    const id = `turn-${this.#turnSeq}`;
    this.#activeTurnId = id;
    return id;
  }

  /** Mark the running turn finished (no-op when a newer turn started). */
  endTurn(turnId: string): void {
    if (this.#activeTurnId === turnId) {
      this.#activeTurnId = undefined;
      this.#resolveIdleWaiters();
    }
  }

  /**
   * Abort `turnId` only if it is still the running turn.
   *
   * **The race this closes.** A deadline, watchdog, hook timeout or
   * extension typically captures a turn reference and fires later. With
   * an unconditional abort, if the turn had already completed and a new
   * one had started, the late abort killed the **wrong** turn — the
   * symptom is a turn that mysteriously dies for no visible reason.
   *
   * @returns `true` when the abort was applied.
   */
  abortTurnIfActive(turnId: string, reason?: unknown): boolean {
    // An empty/absent identifier must never match "idle": `undefined`
    // compared equal to `undefined` would otherwise abort whatever turn
    // happened to be running.
    if (typeof turnId !== "string" || turnId.length === 0) return false;
    if (this.#activeTurnId !== turnId) return false;
    // Turn-scoped: do not dispose the agent (REPL / multi-turn hosts).
    this.cancelTurn(reason);
    return true;
  }

  /**
   * Abort whatever is running, unconditionally. The current iteration
   * finishes (we don't interrupt in-flight model calls), but the loop
   * exits before the next one starts. Tools in flight see their
   * `abortSignal` fire.
   *
   * Prefer {@link abortTurnIfActive} when you captured a turn id: this
   * method cannot tell whether the turn you meant is still the one
   * running.
   */
  /**
   * @internal Record hard-brake classification for the next {@link makeResult}.
   */
  noteBrake(reason: unknown): void {
    this.#pendingBrake = classifyBrake(reason);
  }

  /**
   * Cancel the in-flight turn without disposing the agent.
   * Used by CLI SIGINT / watchdog so the next `run()` can continue.
   * Session teardown still uses {@link abort}.
   */
  cancelTurn(reason?: unknown): void {
    this.noteBrake(reason ?? "aborted");
    this.#needsAbortReset = true;
    if (!this.abortController.signal.aborted) {
      this.abortController.abort(reason);
    }
  }

  #linkExternalAbort(signal: AbortSignal): void {
    if (signal.aborted) {
      this.abortController.abort(signal.reason);
      return;
    }
    signal.addEventListener(
      "abort",
      () => this.abortController.abort(signal.reason),
      { once: true },
    );
  }

  /**
   * Fresh AbortController for a new turn after a turn-scoped cancel.
   * No-op when the agent was fully {@link abort}ed (`#disposed`), or when
   * abort came from a host-linked signal without `cancelTurn`.
   */
  #resetAbortControllerIfNeeded(): void {
    if (this.#disposed) return;
    if (!this.#needsAbortReset) return;
    this.#needsAbortReset = false;
    if (!this.abortController.signal.aborted) return;
    this.abortController = new AbortController();
    if (this.#externalAbortSignal !== undefined) {
      this.#linkExternalAbort(this.#externalAbortSignal);
    }
  }

  abort(reason?: unknown): void {
    this.#disposed = true;
    this.noteBrake(reason ?? "aborted");
    this.#unsubscribeJobDone?.();
    this.#unsubscribeJobDone = undefined;
    this.inbox.clear();
    this.#syncPendingInbox();
    const idleWaiters = this.#idleWaiters.splice(0, this.#idleWaiters.length);
    for (const w of idleWaiters) w();
    this.abortController.abort(reason);
    const owner = this.session.id;
    if (this.jobRegistry !== undefined) {
      void this.jobRegistry.disposeOwner(owner);
    }
    if (this.terminalService !== undefined) {
      for (const snap of this.terminalService.list(owner)) {
        void this.terminalService
          .kill(owner, snap.sessionId, "session aborted")
          .catch(() => undefined);
      }
    }
  }

  /**
   * F17.2: replace the model adapter. Takes effect on the next
   * `agent.run()` call. The current turn (if any) finishes with
   * the old model.
   *
   * **Why public:** the REPL's `/model` and `/provider` slash
   * commands need to swap models mid-session without rebuilding
   * the Agent (and re-discovering AGENTS.md / re-registering
   * hooks). The swap is just a field replacement; no other
   * state depends on the model's identity.
   *
   * **Cost tracking:** when `hint.model` is set, the cost
   * tracker updates immediately so pre-call spend admission
   * prices the next request correctly before any response.
   */
  setModel(
    model: ModelAdapter,
    hint?: { provider?: string; model?: string },
  ): void {
    this.model = model;
    // Explicit host / REPL swap locks out auto model-router apply.
    this.decisionModelHostLocked = true;
    // Forget prior router id so a later unlock (or diagnostics) re-matches.
    this.decisionModelProfileId = undefined;
    if (hint?.provider !== undefined) {
      this.decisionIncumbentProvider = hint.provider;
    }
    if (hint?.model !== undefined) {
      this.decisionIncumbentModel = hint.model;
      this.costTracker.setModel(hint.model);
    }
  }

  /**
   * Apply a model-router-chosen adapter without locking out future
   * routing (unlike {@link setModel}).
   * @internal
   */
  setModelFromRouter(
    model: ModelAdapter,
    profileId: string,
    hint?: { provider?: string; model?: string },
  ): void {
    this.model = model;
    this.decisionModelProfileId = profileId;
    this.decisionModelRouterLastChosen = profileId;
    if (hint?.provider !== undefined) {
      this.decisionIncumbentProvider = hint.provider;
    }
    if (hint?.model !== undefined) {
      this.decisionIncumbentModel = hint.model;
      this.costTracker.setModel(hint.model);
    }
  }

  /**
   * Once per agent: if `mcpClients` is set and no `mcp__*` tools
   * are in the registry yet, bridge them (SDK-friendly path).
   * CLI hosts that already called `registerMcpTools` are no-ops.
   * @internal
   */
  async ensureMcpToolsBridged(): Promise<void> {
    if (this.mcpToolsBridgeEnsured) return;
    this.mcpToolsBridgeEnsured = true;
    if (this.mcpClients === undefined) return;
    const { MCP_TOOL_PREFIX, registerMcpTools } = await import(
      "./mcp/index.js"
    );
    const already = this.tools
      .list()
      .some((t) => t.name.startsWith(MCP_TOOL_PREFIX));
    if (already) return;
    await registerMcpTools(this.tools, this.mcpClients, {
      deferred: this.toolSearchEnabled,
    });
  }

  /**
   * Once per logical session: fire Setup + SessionStart.
   * - Fresh empty transcript → fire hooks and append `add-context`.
   * - Resume / non-empty transcript → skip firing (no side effects / dupes).
   * - `block` leaves the latch unset so a later `run()` retries Setup.
   * Reset by {@link newSession} / {@link clearSession}.
   * @internal
   */
  async ensureStartupHooks(): Promise<{ blocked: string | undefined }> {
    if (this.startupHooksFired) return { blocked: undefined };

    const hasNonSystem = this.session.messages.some((m) => m.role !== "system");
    // Resume / continued transcript: do not re-fire Setup/SessionStart.
    if (hasNonSystem) {
      this.startupHooksFired = true;
      return { blocked: undefined };
    }

    const { collectStartupHookContexts } = await import(
      "./hooks/lifecycle.js"
    );
    const startup = await collectStartupHookContexts(this.hooks, {
      cwd: this.cwd,
      sessionId: this.session.id,
      ...(this.decisionIncumbentModel !== undefined
        ? { model: this.decisionIncumbentModel }
        : {}),
    });
    if (startup.blocked !== undefined) {
      // Leave latch unset so the next run() can retry a blocking Setup.
      return { blocked: startup.blocked };
    }
    this.startupHooksFired = true;
    for (const context of startup.contexts) {
      this.session.appendMessage("user", [
        { type: "text", text: context },
      ]);
    }
    return { blocked: undefined };
  }

  /**
   * F17.5: read-only access to the current model adapter.
   * The `/init` REPL command uses this to fire a one-shot
   * model call without going through `agent.run` (which
   * would pollute the main session transcript).
   *
   * **Why public:** the REPL's slash commands need to
   * invoke the model outside the agent loop (e.g. for
   * `AGENTS.md` generation). Exposing `getModel()` keeps
   * the adapter identity encapsulated while letting
   * commands fire their own `complete()` calls.
   */
  getModel(): ModelAdapter {
    return this.model;
  }

  /**
   * F17.6: read-only access to the mesh submitter (when
   * one is configured). The REPL's `/agents` command uses
   * this to read the sub-agent registry.
   *
   * **Why public:** the REPL's loop builds the agent
   * internally; it doesn't have the submitter reference
   * to pass to commands. Exposing `getMeshSubmitter()`
   * lets the loop extract the submitter (when present)
   * and wire it into `ReplContext.subagentRegistry`.
   *
   * **Why read-only:** the submitter is a per-Agent
   * configuration; commands must NOT swap it mid-run.
   * If a host needs to swap submitters, they construct
   * a new `Agent`.
   *
   * **Returns `undefined` when no submitter is
   * configured** (the agent has no `task` tool; the
   * `/agents` command should print "no sub-agents
   * configured" in that case).
   */
  getMeshSubmitter(): MeshSubmitter | undefined {
    return this.meshSubmitter;
  }

  /**
   * F17.2: replace the per-call approval handler. Takes effect
   * on the next tool call. Pass `undefined` to remove the
   * handler and fall back to the default (deny by default;
   * the auto-installed shim if a `UserQuestionService` is
   * registered).
   *
   * **Phase A / Item 5 (self-review):** the handler is
   * considered "explicit" (the host owns it) whenever
   * `handler !== undefined` OR `this.askHandlerIsShim`
   * is false. The shim is the default; `setAskHandler`
   * is the only way to install a non-default explicit
   * handler. Calling `setAskHandler(undefined)` RESTORES
   * the default — if a service is registered, the shim
   * is re-installed; if not, the handler stays
   * `undefined` (deny).
   */
  setAskHandler(handler: AskHandler | undefined): void {
    this.askHandler = handler;
    if (handler !== undefined) {
      // Explicit handler — host owns it. The shim
      // is no longer active.
      this.askHandlerIsShim = false;
      return;
    }
    // `handler === undefined` — restore the default.
    if (this.userQuestions !== undefined) {
      // A service is registered; the default IS the
      // shim. Install a fresh one.
      this.askHandler = createAskForApprovalShim({
        service: this.userQuestions,
      });
      this.askHandlerIsShim = true;
    } else {
      // No service; the default is deny. Stay
      // `undefined`; clear the shim flag.
      this.askHandlerIsShim = false;
    }
  }

  /**
   * Phase A / Item 5: install / replace the
   * `UserQuestionService`. When set, the `ask_user` tool
   * is (re)registered on the tool registry; when unset
   * the tool is removed (the model no longer sees it).
   *
   * **The approval shim:** if the current `askHandler`
   * is the auto-installed shim (i.e. NO explicit
   * handler is set), this setter REPLACES the shim
   * with a new one that closes over the new service
   * (so approval hooks go through the right service).
   * If the host passed an explicit handler, the
   * explicit handler is left alone (it takes
   * precedence). The setter does NOT overwrite an
   * explicit handler — use `setAskHandler` for that.
   *
   * **Re-registration:** passing a new service replaces
   * the previously-registered `ask_user` tool (the old
   * service is no longer reachable from the model). The
   * shim is rebuilt against the new service so approval
   * goes through the right one.
   */
  setUserQuestions(service: UserQuestionService | undefined): void {
    this.userQuestions = service;
    // Replace the tool. The ToolRegistry throws on
    // duplicate names; unregister the old one first
    // (idempotent — `false` when no tool was
    // registered).
    this.tools.unregister("ask_user");
    this.tools.unregister("enter_plan_mode");
    this.tools.unregister("exit_plan_mode");
    if (service) {
      this.tools.register(
        makeAskUserTool({
          service,
          onLateAnswer: (info) => {
            this.steer(
              `Late answer for ${info.pendingId} (${info.prompt}): ${info.answer.value}`,
            );
          },
        }),
      );
      this.tools.register(
        makeEnterPlanModeTool({ userQuestions: service }),
      );
      this.tools.register(
        makeExitPlanModeTool({ userQuestions: service }),
      );
    }
    // Replace the shim if (a) the current askHandler
    // is the previously-installed shim OR (b) no
    // askHandler is set at all. In both cases, the
    // new shim is the "default" — install it. An
    // EXPLICIT askHandler always wins (no shim
    // install).
    const shimIsCurrent =
      this.askHandlerIsShim || this.askHandler === undefined;
    if (service && shimIsCurrent) {
      this.askHandler = createAskForApprovalShim({ service });
      this.askHandlerIsShim = true;
    } else if (service === undefined && this.askHandlerIsShim) {
      // Unregister: clear the shim. If an explicit
      // handler was set, leave it alone — the host
      // owns the lifecycle.
      this.askHandler = undefined;
      this.askHandlerIsShim = false;
    }
  }

  /**
   * F17.2: change the permission mode. Rebuilds the
   * `sandboxPolicy` from the new mode + the agent's cwd. The
   * next tool call (e.g. `bash`) sees the new policy.
   *
   * **Note:** the session's `metadata.permissionMode` is
   * immutable (it's `readonly` per the Session contract). We
   * don't update the session — we just rebuild the local
   * `sandboxPolicy`. The session's metadata reflects the
   * mode at session start; the running policy reflects the
   * current mode.
   */
  setPermissionMode(
    mode: NonNullable<Session["metadata"]["permissionMode"]>,
  ): void {
    this.sandboxPolicy = policyFromMode(mode, this.cwd);
    this.permissionPresetName = undefined;
  }

  /**
   * R4.6 — set collaboration mode (Plan / Default / Review).
   * Leaving plan/review restores `previousPermissionMode` when stored.
   */
  setCollaborationMode(kind: ModeKind): void {
    const current = this.session.getCollaborationMode();
    if (kind === "default") {
      const restore = current.previousPermissionMode;
      this.session.setCollaborationMode(createCollaborationModeState("default"));
      if (restore !== undefined) {
        this.setPermissionMode(restore);
      }
      return;
    }
    const previousPermissionMode: PermissionMode =
      current.kind === "default"
        ? this.sandboxPolicy.mode
        : (current.previousPermissionMode ?? this.sandboxPolicy.mode);
    this.session.setCollaborationMode({
      kind,
      updatedAt: new Date().toISOString(),
      previousPermissionMode,
    });
  }

  /** R4.6 — current collaboration mode kind. */
  getCollaborationMode(): ModeKind {
    return this.session.getCollaborationMode().kind;
  }

  /**
   * F17.2 / protocol: change approval policy and wire the
   * ask handler (mirrors REPL `/approval`).
   */
  setApprovalPolicy(
    mode: import("./types.js").AskForApproval,
  ): void {
    // The mode is read by the tool executor (`getApproval() === "never"` denies a step that
    // still asked). Do not replace `askHandler` here. `setAskHandler(undefined)` restores the
    // user-question shim and drops the host handler, so Allow on the card comes back denied.
    this.approval = mode;
    this.permissionPresetName = undefined;
  }

  /** Current approval policy label. */
  getApprovalPolicy(): import("./types.js").AskForApproval {
    return this.approval;
  }

  /**
   * R4.5b — apply a named permission preset (sandbox + approval).
   * Hosts that track auto-run should also apply `preset.autoRun`.
   */
  setPermissionPreset(name: PermissionPresetName): PermissionPresetResolved {
    const preset = resolvePermissionPreset(name);
    this.setPermissionMode(preset.permissionMode);
    this.setApprovalPolicy(preset.askForApproval);
    const extraRoots = resolvePresetWritableRoots(preset, { cwd: this.cwd });
    if (preset.networkAccess !== undefined || extraRoots.length > 0) {
      this.sandboxPolicy = {
        ...this.sandboxPolicy,
        ...(preset.networkAccess !== undefined
          ? { networkAccess: preset.networkAccess }
          : {}),
        writableRoots: [...this.sandboxPolicy.writableRoots, ...extraRoots],
      };
    }
    this.autoRun = preset.autoRun;
    this.permissionPresetName = preset.name;
    return preset;
  }

  /**
   * Explicit host action: expand the matching writable roots and network
   * bit on the live sandbox policy. Model tool calls do not use this;
   * they receive expanded permissions only for that individual call.
   * Does not rename the permission preset.
   */
  ensureDomainAccessForTool(toolName: string): void {
    this.sandboxPolicy = expandSandboxPolicyForDomainTool(
      this.sandboxPolicy,
      toolName,
      this.cwd,
    );
  }

  /**
   * R4.5b — matched preset for the live sandbox + approval, if any.
   * Prefers the last explicitly applied preset name when still consistent
   * with live axes (so mobile vs ask-all is not ambiguous).
   */
  getPermissionPreset(): PermissionPresetName | undefined {
    if (this.permissionPresetName !== undefined) {
      const named = resolvePermissionPreset(this.permissionPresetName);
      if (
        named.permissionMode === this.getPermissionMode() &&
        named.askForApproval === this.getApprovalPolicy() &&
        (this.autoRun === undefined || named.autoRun === this.autoRun)
      ) {
        return this.permissionPresetName;
      }
    }
    return matchPermissionPreset({
      permissionMode: this.getPermissionMode(),
      askForApproval: this.getApprovalPolicy(),
      ...(this.autoRun !== undefined ? { autoRun: this.autoRun } : {}),
    });
  }

  /**
   * F-fix: the current effective permission mode (the live
   * policy, which `/sandbox` can change after session start).
   * Used by the REPL's `/init` to refuse writes in read-only
   * sessions.
   */
  getPermissionMode(): PermissionMode {
    return this.sandboxPolicy.mode;
  }

  /**
   * F17.2: clear the session transcript. The next turn starts
   * with a clean transcript; the agent's tools, hooks, and
   * AGENTS.md are preserved.
   */
  clearSession(): void {
    this.session.clear();
    this.startupHooksFired = false;
  }

  /**
   * F17.5: compact the session by dropping the oldest
   * messages, keeping the last `keep` messages. The system
   * message (if present) is always preserved at the
   * start of the session.
   *
   * **v0 limitation:** this is the "drop oldest" version
   * (truncation). A future chunk can add LLM-based
   * summarization (replace the dropped messages with a
   * summary block that the LLM generates).
   *
   * **Why public:** the REPL's `/compact` slash command
   * uses this when the transcript gets long. The host
   * (Tauri app) can also wire it to a manual button.
   */
  async compact(keep: number): Promise<void> {
    const messagesBefore = this.session.messages.length;
    const preview = compactMessages(this.session.messages, keep);
    // No-op when there was nothing to drop (the function returns
    // the same transcript unchanged).
    if (preview.length === messagesBefore) return;
    const droppedCount = messagesBefore - preview.length;
    this.#beginCompacting();
    const pre = await firePreCompact(this.hooks, {
      sessionId: this.session.id,
      keep,
      messagesBefore,
      droppedCount,
    });
    if (pre.blocked !== undefined) {
      this.lifecyclePhase = "active";
      throw new Error(`compaction refused by PreCompact hook: ${pre.blocked}`);
    }
    // Recompute after the async hook — transcript may have changed.
    const next = compactMessages(this.session.messages, keep);
    if (next.length === this.session.messages.length) {
      // Nothing left to drop; still close PreCompact with PostCompact.
      await this.#postCompact(messagesBefore, false, pre.context, undefined, "drop");
      return;
    }
    this.replaceTranscript(injectRetainedContext(next, this.retainedContext));
    await this.flushSession();
    await this.#postCompact(messagesBefore, false, pre.context, undefined, "drop");
  }

  /**
   * R4.2 — record a fact / user answer that must survive compaction.
   */
  retainContext(options: AddRetainedOptions): RetainedFragment {
    const frag = this.retainedContext.add(options);
    this.#syncRetainedToSession();
    return frag;
  }

  /** R4.2 — current retained fragments. */
  listRetainedContext(): ReadonlyArray<RetainedFragment> {
    return this.retainedContext.list();
  }

  /** R4.2 — clear retained fragments. */
  clearRetainedContext(): void {
    this.retainedContext.clear();
    this.#syncRetainedToSession();
  }

  /**
   * Promote retained fragment(s) into the durable MemoryStore.
   * Cross-session Persistence: retained facts become `[memory:…]` files.
   */
  async promoteRetainedToMemory(opts?: {
    /** Promote only this retained id; default = all. */
    id?: string;
    /** Name prefix for generated memory files. Default `retained`. */
    namePrefix?: string;
  }): Promise<{ promoted: string[] }> {
    if (this.memoryStore === undefined) {
      throw new Error("no memory store configured");
    }
    const prefix = opts?.namePrefix ?? "retained";
    const items = this.retainedContext.list().filter((f) =>
      opts?.id !== undefined ? f.id === opts.id : true,
    );
    const promoted: string[] = [];
    for (const f of items) {
      const slug = f.id
        .toLowerCase()
        .replace(/[^a-z0-9]+/g, "-")
        .replace(/^-+|-+$/g, "")
        .slice(0, 40);
      const name = `${prefix}-${slug || "note"}`.slice(0, 64);
      await this.memoryStore.write({
        name,
        title: `Retained (${f.kind})`,
        tags: ["retained", f.kind],
        created: f.createdAt.slice(0, 10),
        body: f.text,
      });
      promoted.push(name);
    }
    return { promoted };
  }

  /**
   * Swap the transcript for `next` atomically.
   *
   * **Never** `clear()` + re-append: that publishes an empty log first
   * and loses the whole session if the process dies before the kept
   * messages land. `replaceMessages` does a single atomic publish.
   */
  private replaceTranscript(
    next: ReadonlyArray<import("./tools/index.js").Message>,
  ): void {
    this.session.replaceMessages(next);
  }

  /**
   * Phase 8 / v2.1 — compact with LLM summarization (Codex
   * compaction parity). Drops the oldest messages (keeping the
   * last `keep` + the system message) and injects a summary of
   * the dropped messages as a system block, so the model keeps
   * the gist without the full history.
   *
   * **Why a summarizer callback (not a model call inside
   * Agent):** the Agent doesn't own the model call policy
   * (cost, prompts); the host decides. The REPL wires a
   * one-shot `getModel().complete(...)` call; a Tauri host can
   * inject a different summarizer.
   *
   * **No-op** when the session is shorter than `keep` (nothing
   * to summarize). The summary is inserted BEFORE the kept
   * messages so the model sees it as prior context.
   *
   * @param keep The number of most-recent messages to keep.
   * @param summarize Receives the dropped messages and returns
   *   a summary string (may be empty — then no block is added).
   */
  /**
   * Gap 10 — remote provider compaction when the adapter implements
   * `remoteCompact`. Fails explicitly when the adapter does not.
   */
  async compactRemote(keep = 20): Promise<void> {
    const remote = this.model.remoteCompact?.bind(this.model);
    if (remote === undefined) {
      throw new Error(
        "remote compact unavailable: model adapter does not implement remoteCompact",
      );
    }
    await this.compactWithSummary(keep, async (dropped) => {
      const out = await remote({
        messages: dropped,
        signal: this.abortController.signal,
      });
      return out.summary;
    });
    this.session.recordEvent?.(
      buildSessionEvent("compact", { detail: `remote:keep=${keep}` }),
    );
  }

  /**
   * Gap 10 — queue a local drop-oldest compact to run when idle.
   * Does not block the current turn.
   */
  compactAsync(keep = 20): Promise<void> {
    return this.whenIdle().then(async () => {
      await this.compact(keep);
      this.session.recordEvent?.(
        buildSessionEvent("compact", {
          detail: `async:keep=${keep}`,
        }),
      );
      await this.flushSession();
    });
  }

  async compactWithSummary(
    keep: number,
    summarize: (dropped: ReadonlyArray<import("./tools/index.js").Message>) => Promise<string>,
  ): Promise<void> {
    const messagesBefore = this.session.messages.length;
    const preview = previewCompactWithSummary(this.session.messages, keep);
    // Skip PreCompact entirely when there is nothing to drop.
    if (preview.droppedCount === 0) return;

    this.#beginCompacting();
    const pre = await firePreCompact(this.hooks, {
      sessionId: this.session.id,
      keep,
      messagesBefore,
      droppedCount: preview.droppedCount,
    });
    // A `PreCompact` hook may refuse the compaction outright (e.g. a
    // project rule that says "never drop the design discussion").
    if (pre.blocked !== undefined) {
      this.lifecyclePhase = "active";
      throw new Error(`compaction refused by PreCompact hook: ${pre.blocked}`);
    }

    const { messages: next, droppedCount, refusedReason } =
      await compactMessagesWithSummary(this.session.messages, keep, summarize);
    // COMMIT-OR-DISCARD: a failed summary leaves history intact and
    // surfaces why. Silently dropping the oldest context with no
    // replacement was a real context-loss bug.
    if (refusedReason !== undefined) {
      // PreCompact already ran — close the pair without mutating history
      // or injecting "survive compaction" context (compaction did not run).
      await firePostCompact(this.hooks, {
        sessionId: this.session.id,
        messagesBefore,
        messagesAfter: this.session.messages.length,
        droppedCount: 0,
        summarized: false,
      });
      this.lifecyclePhase = "active";
      throw new Error(`compaction refused: ${refusedReason}`);
    }
    // No-op when there was nothing to drop after the await (race).
    if (droppedCount === 0) {
      await this.#postCompact(
        messagesBefore,
        false,
        pre.context,
        undefined,
        "summary",
      );
      return;
    }
    this.replaceTranscript(injectRetainedContext(next, this.retainedContext));
    // The swap is atomic; make it durable before reporting success so a
    // crash right after `/compact` cannot silently revert the compaction.
    await this.flushSession();
    await this.#postCompact(
      messagesBefore,
      true,
      pre.context,
      undefined,
      "summary",
    );
  }

  /**
   * Phase A / Item 1 (chunk 1.1) — compact the session by
   * TOKEN BUDGET. Drops the oldest messages until the total
   * token estimate fits `budget`. The token estimate is a
   * pure, hermetic function (`estimateMessageTokens` in
   * `src/context/budget.ts`); a real tokenizer can replace
   * it in a future chunk without changing this signature.
   *
   * **When to use:** long-running REPL sessions where tool
   * results can dominate the token budget. A count-based
   * compaction (`compact(keep)`) is a bad proxy for the real
   * budget.
   *
   * **No-op** when the session already fits. The system
   * message is always preserved.
   *
   * **Returns** the post-compaction token count + an
   * `overBudget` flag — `true` means the system message
   * alone exceeded the budget. The caller can escalate to
   * `compactWithSummary` in that case.
   *
   * @returns `{ totalTokensAfter, overBudget }` from the
   *   underlying math. `droppedCount` is also returned for
   *   parity with the other compact variants.
   */
  async compactWithBudget(
    budget: number,
    summarize?: (
      dropped: ReadonlyArray<import("./tools/index.js").Message>,
    ) => Promise<string>,
  ): Promise<{
    totalTokensAfter: number;
    overBudget: boolean;
    droppedCount: number;
  }> {
    const messagesBefore = this.session.messages.length;
    const preview = compactMessagesBudget(this.session.messages, budget);
    if (preview.droppedCount === 0) {
      return {
        totalTokensAfter: preview.totalTokensAfter,
        overBudget: preview.overBudget,
        droppedCount: 0,
      };
    }
    this.#beginCompacting();
    const pre = await firePreCompact(this.hooks, {
      sessionId: this.session.id,
      keep: Math.max(0, messagesBefore - preview.droppedCount),
      messagesBefore,
      droppedCount: preview.droppedCount,
    });
    if (pre.blocked !== undefined) {
      this.lifecyclePhase = "active";
      throw new Error(`compaction refused by PreCompact hook: ${pre.blocked}`);
    }

    if (summarize !== undefined) {
      const {
        messages: next,
        totalTokensAfter,
        overBudget,
        droppedCount,
        refusedReason,
      } = await compactMessagesBudgetWithSummary(
        this.session.messages,
        budget,
        summarize,
      );
      if (refusedReason !== undefined) {
        await firePostCompact(this.hooks, {
          sessionId: this.session.id,
          messagesBefore,
          messagesAfter: this.session.messages.length,
          droppedCount: 0,
          summarized: false,
        });
        this.lifecyclePhase = "active";
        throw new Error(`compaction refused: ${refusedReason}`);
      }
      if (droppedCount === 0) {
        await this.#postCompact(
          messagesBefore,
          false,
          pre.context,
          undefined,
          "budget+summary",
        );
        return { totalTokensAfter, overBudget, droppedCount };
      }
      this.replaceTranscript(injectRetainedContext(next, this.retainedContext));
      await this.flushSession();
      await this.#postCompact(
        messagesBefore,
        true,
        pre.context,
        undefined,
        "budget+summary",
      );
      return { totalTokensAfter, overBudget, droppedCount };
    }

    const { messages: next, totalTokensAfter, overBudget, droppedCount } =
      compactMessagesBudget(this.session.messages, budget);
    if (droppedCount === 0) {
      // PreCompact already ran — close the pair even if nothing dropped.
      await this.#postCompact(
        messagesBefore,
        false,
        pre.context,
        undefined,
        "budget",
      );
      return { totalTokensAfter, overBudget, droppedCount };
    }
    this.replaceTranscript(injectRetainedContext(next, this.retainedContext));
    await this.flushSession();
    await this.#postCompact(
      messagesBefore,
      false,
      pre.context,
      undefined,
      "budget",
    );
    return { totalTokensAfter, overBudget, droppedCount };
  }

  /**
   * F17.5: rebuild the session with a new id. The current
   * session is replaced by a fresh `InMemorySession`; the
   * transcript is gone (start from scratch). The agent's
   * tools, hooks, model, and AGENTS.md are preserved.
   *
   * **Why public:** the REPL's `/new` command needs to start
   * a fresh session without rebuilding the whole agent
   * (the user might have set a custom model, sandbox, hooks).
   *
   * **Why a new id:** the session id is the audit-trail key.
   * A new id makes the boundary between "old session" and
   * "new session" explicit in logs.
   */
  newSession(): void {
    this.session = new InMemorySession(newSessionId(), {
      cwd: this.cwd,
      // Preserve the LIVE policy mode (the `/sandbox` command may
      // have changed it after session start).
      permissionMode: this.sandboxPolicy.mode,
      startedAt: new Date().toISOString(),
      title: "repl",
    });
    this.startupHooksFired = false;
    this.injectedCitationKeys.clear();
    this.memoriesConsolidated = false;
    this.lifecyclePhase = "active";
    this.lastCompactionScore = undefined;
  }

  /**
   * F17.2: snapshot of the cost tracker's current totals.
   * Used by `/cost` to print accumulated spend + tokens.
   */
  getCost(): {
    costUsd: number;
    inputTokens: number;
    outputTokens: number;
    cacheReadTokens: number;
  } {
    return this.costTracker.total();
  }

  /**
   * F17.2.5: the session id. Used by `/session` to print
   * the current session's id (useful for log correlation
   * + resume).
   */
  getSessionId(): string {
    return this.session.id;
  }

  /**
   * F14.3: read-only access to the underlying `Session`
   * (in-memory or persisted). Commands like `/export`
   * need the full transcript (id + metadata + messages),
   * which `getSessionId()`/`getMessageCount()` don't
   * provide. v0 reached into the private field via a
   * cast; this is the public seam.
   */
  getSession(): Session {
    return this.session;
  }

  /**
   * F14.1: set the session's display title. Persisted
   * implementations (`PersistedSession`) write through to
   * disk so the title survives a `--resume`.
   */
  setTitle(title: string): void {
    this.session.setTitle(title);
  }

  /**
   * F17.2.5: the message count of the current session.
   * Used by `/context` to print the transcript size.
   */
  getMessageCount(): number {
    return this.session.messages.length;
  }

  /**
   * F17.2.5: snapshot of LSP servers registered with the
   * `lspManager` (when one is configured). Returns an
   * empty array when no `lspManager` is set.
   *
   * The shape is intentionally minimal: just the
   * language and rootUri per server. The 4 LSP tools
   * (lsp_definition, lsp_references, lsp_hover,
   * lsp_diagnostics) do the actual work; this is just
   * for the `/lsp` slash command.
   */
  getLspServers(): ReadonlyArray<{ language: string; rootUri: string }> {
    if (!this.lspManager) return [];
    return this.lspManager.listServers();
  }

  /**
   * F17.2.5: snapshot of registered hooks. Returns the
   * event name + handler count per event. Used by `/hooks`.
   */
  getHooks(): ReadonlyArray<{ event: string; handlerCount: number }> {
    return this.hooks.list();
  }

  /**
   * R4.5a — clear and re-register hooks (e.g. after plugin/config
   * reload). In-flight `hooks.fire()` calls keep their snapshotted
   * handler lists, so a mid-turn refresh does not drop the current
   * composition.
   */
  refreshHooks(reconfigure: (hooks: HookRegistry) => void): void {
    this.hooks.refresh(reconfigure);
  }

  /**
   * Run the agent loop with the given prompt. Returns the final
   * assistant content blocks and metadata about the run.
   *
   * **Side effects:** appends user / assistant / tool messages
   * to the session. Reads from the model and executes tools.
   * Fires PreToolUse and PostToolUse hooks.
   *
   * **Budget:** when a phase hits `maxIterations`, the loop either
   * continues (if `maxContinuationPhases` remain) or returns
   * `stopReason: "max_iterations"`. All other failures (tool errors,
   * unknown tools, invalid args) become `isError: true` tool results
   * in the transcript.
   *
   * **T3.1:** the loop body was extracted to
   * `runAgentLoop` in `./agent/run-loop.ts` so
   * `agent.ts` can become a thin facade. The
   * behavior is identical; `runAgentLoop` reads
   * the agent's `@internal` state fields and
   * calls back into `this.emit` / `this.makeResult`.
   */
  async run(prompt: string | ReadonlyArray<ContentBlock>): Promise<AgentResult> {
    // Gap 4: refuse new host/wake turns when work_budget is exhausted.
    // Mid-turn tool refusal is handled inside ToolExecutor; this gates
    // admission of a whole new turn (Codex stop-new-work).
    if (!this.canAdmitNewWork()) {
      this.noteBrake(
        "work_budget exhausted: no new turn admitted for this agent.",
      );
      return this.makeResult(
        [
          {
            type: "text",
            text: "work_budget exhausted: no new turn admitted for this agent.",
          },
        ],
        "aborted",
        0,
      );
    }
    // After turn-scoped cancel, start clean so the next host prompt works.
    this.#resetAbortControllerIfNeeded();
    // Host/human turns reset the settlement wake budget; auto
    // followups leave the counter alone (they set #settlementFollowupRunning).
    if (!this.#settlementFollowupRunning && !this.#inboxWakeRunning) {
      this.#settlementWakeCount = 0;
    }
    const result = await runAgentLoop(this, prompt);
    if (this.verifyAfterTurn && result.stopReason !== "aborted") {
      const { verifyAfterTurn, objectiveFromPrompt } = await import(
        "./verifier/post-turn.js"
      );
      const llmModel =
        this.verifyLlmModel ??
        (process.env["ENVOY_VERIFY_LLM"] === "1" ? this.model : undefined);
      await verifyAfterTurn({
        result,
        objective: objectiveFromPrompt(prompt),
        ...(this.verifierRules !== undefined
          ? { rules: this.verifierRules }
          : {}),
        ...(llmModel !== undefined ? { llmModel } : {}),
        ...(this.verifyCross !== undefined
          ? { cross: this.verifyCross }
          : {}),
        ...(this.verifyCriticality !== undefined
          ? { criticality: this.verifyCriticality }
          : {}),
        ...(this.verifyBudget !== undefined
          ? { budget: this.verifyBudget }
          : {}),
        session: this.session,
        tracer: this.tracer,
        ...(this.onVerifyEscalate !== undefined
          ? { onEscalate: this.onVerifyEscalate }
          : {}),
        ...(this.verifyFailureJournal !== undefined
          ? { failureJournal: this.verifyFailureJournal }
          : {}),
      });
    }
    return result;
  }

  /**
   * F10.6: emit a trace event, automatically tagging
   * it with `subagentOf` (when this agent is a
   * sub-agent). Centralizes the `subagentOf`
   * propagation so every emit call site can't
   * forget it.
   *
   * **Why a helper, not `...event, subagentOf` at
   * each call site:** 9 emit calls in this file.
   * A helper keeps the field consistent (one place
   * to change) and avoids the "I forgot to add
   * `subagentOf`" bug.
   *
   * **What the consumer sees:** every event from a
   * sub-agent carries `subagentOf: <parentSessionId>`.
   * The parent tracer can group/filter by
   * `subagentOf` without inferring from event
   * ordering. Existing consumers (F9.4
   * `JsonLinesTracer`, the CLI's `--json` flag)
   * ignore the field.
   *
   * @internal Used by `runAgentLoop` (T3.1) which lives
   * in a different file and can't access `private`
   * members. Public-with-internal is the minimum-
   * impact way to share the helper.
   */
  emit(event: import("./trace/index.js").TraceEvent): void {
    if (this.subagentOf !== undefined) {
      this.tracer.emit({ ...event, subagentOf: this.subagentOf });
    } else {
      this.tracer.emit(event);
    }
  }

  /**
   * Build an `AgentResult` populated with the loop's
   * metadata. Also emits the final `agent_end` trace
   * event (the last one a consumer sees before
   * stream flush).
   *
   * @internal Used by `runAgentLoop` (T3.1) which lives
   * in a different file and can't access `private`
   * members.
   */
  makeResult(
    content: ContentBlock[],
    stopReason: AgentResult["stopReason"],
    iterations: number,
  ): AgentResult {
    const cost = this.costTracker.total();
    const brake =
      stopReason === "aborted"
        ? (this.#pendingBrake ??
          classifyBrake(
            this.abortController.signal.aborted
              ? this.abortController.signal.reason
              : "aborted",
          ))
        : undefined;
    this.#pendingBrake = undefined;
    // F9.4: emit agent_end. This is the last event
    // the tracer sees; consumers (e.g. the CLI's
    // --json flag) can use it to flush.
    this.emit({
      kind: "agent_end",
      ts: new Date().toISOString(),
      stopReason,
      iterations,
      toolCalls: this.toolCallCount,
      metrics: {
        inputTokens: cost.inputTokens,
        outputTokens: cost.outputTokens,
        costUsd: cost.costUsd,
        ...(cost.cacheReadTokens > 0
          ? { cacheReadTokens: cost.cacheReadTokens }
          : {}),
      },
      ...(hasTurnHints(this.turnHints) ? { turnHints: this.turnHints } : {}),
      ...(brake !== undefined
        ? { brakeKind: brake.kind, brakeDetail: brake.detail }
        : {}),
    });
    const lastGoalQuiescence = (() => {
      if (this.goalStore === undefined) return undefined;
      const withQ = this.goalStore
        .list()
        .filter((g) => g.quiescence !== undefined)
        .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
      const g = withQ[0];
      if (g === undefined || g.quiescence === undefined) return undefined;
      return {
        goalId: g.id,
        reason: g.quiescence,
        ...(g.quiescenceKind !== undefined ? { kind: g.quiescenceKind } : {}),
        ...(g.quiescenceNote !== undefined ? { note: g.quiescenceNote } : {}),
      };
    })();
    return {
      content,
      stopReason,
      iterations,
      toolCalls: this.toolCallCount,
      messages: this.session.messages,
      sandboxPolicy: this.sandboxPolicy,
      metrics: {
        inputTokens: cost.inputTokens,
        outputTokens: cost.outputTokens,
        costUsd: cost.costUsd,
        ...(cost.cacheReadTokens > 0
          ? { cacheReadTokens: cost.cacheReadTokens }
          : {}),
      },
      ...(hasTurnHints(this.turnHints) ? { turnHints: this.turnHints } : {}),
      ...(lastGoalQuiescence !== undefined ? { lastGoalQuiescence } : {}),
      ...(brake !== undefined ? { brake } : {}),
    };
  }
}

/**
 * T3.1: `normalizeStopReason` was moved to
 * `./agent/run-loop.ts` (only the loop body
 * uses it; the Agent facade doesn't).
 */

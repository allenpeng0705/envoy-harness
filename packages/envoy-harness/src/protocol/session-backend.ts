/**
 * Phase E — shared session backend for ACP + SDK dialects.
 */

import type {
  HostUserQuestionAnswer,
  HostUserQuestionRequest,
} from "../interaction/providers/host-bridge.js";
import type { WorkspaceEntry } from "../workspace/index.js";
import { VERSION } from "../version.js";

export interface ProtocolPermissionRequest {
  sessionId: string;
  toolName: string;
  description: string;
  args: unknown;
}

export type ProtocolPermissionDecision = "allow" | "deny";

/**
 * R4.1 — server → client user question (mirrors permission requests).
 * Alias of the canonical host-bridge wire shape.
 */
export type ProtocolUserQuestionRequest = HostUserQuestionRequest;

/** Alias of the canonical host-bridge wire answer. */
export type ProtocolUserQuestionAnswer = HostUserQuestionAnswer;

export interface ProtocolCommittedMessage {
  role: "user" | "assistant" | "tool" | "system";
  text: string;
  /** True for in-flight assistant text (superseded by the final message). */
  partial?: boolean;
}

/** One assistant text delta during streaming (`session/token`). */
export interface ProtocolToken {
  role: "assistant";
  delta: string;
}

export interface ProtocolPromptResult {
  stopReason: string;
  messages: ProtocolCommittedMessage[];
  turnHints?: import("../interaction/turn-hints.js").TurnHints;
}

export interface ProtocolCompactResult {
  messageCountBefore: number;
  messageCountAfter: number;
  droppedCount: number;
  totalTokensAfter?: number;
  overBudget?: boolean;
  summarized?: boolean;
}

export interface ProtocolSetModelResult {
  provider: string;
  model?: string;
  /** Effective API base URL override when set. */
  baseUrl?: string;
}

export interface ProtocolSetPolicyResult {
  sandbox?: string;
  approval?: string;
  autoRun?: string;
  /** R4.5b — named preset when set or matched. */
  preset?: string;
}

/** Public decision-gate snapshot returned by `session/set_decision`. */
export type ProtocolSetDecisionResult = Record<string, unknown>;

export interface ProtocolGitResult {
  output: string;
}

/** Live progress from the agent trace stream (`session/activity`). */
export interface ProtocolActivityEvent {
  kind:
    | "agent_start"
    | "model_response"
    | "tool_call"
    | "tool_result"
    | "tool_progress"
    | "agent_end"
    | "error"
    | "cost_snapshot"
    | "context_compact"
    | "verifier_fired"
    | "orchestration"
    | "goal_physiology";
  ts: string;
  subagentOf?: string;
  /** Human-readable one-liner for terminals. */
  summary: string;
  toolName?: string;
  toolArgs?: unknown;
  toolCallId?: string;
  resultPreview?: string;
  /** Multimodal tool images (e.g. device_screenshot) for host transcript. */
  images?: ReadonlyArray<{ mimeType: string; data: string }>;
  isError?: boolean;
  durationMs?: number;
  iterations?: number;
  toolCalls?: number;
  costUsd?: number;
  stopReason?: string;
  message?: string;
  tools?: string[];
}

export interface ProtocolToolInfo {
  name: string;
  description: string;
}

/** One connected peer in the host's peer cluster (R3 peer surface). */
export interface ProtocolPeerInfo {
  id: string;
  model?: string;
  capabilities?: readonly string[];
  /** `"host:port"` when the host wired a TCP peer endpoint. */
  endpoint?: string;
}

/** U1 — per-peer health snapshot for the cluster rail. */
export interface ProtocolPeerHealth {
  ok: boolean;
  rttMs?: number;
  lastPingAt?: string;
  error?: string;
}

/** U1 — `cluster/status`: the host's peer cluster with health. */
export interface ProtocolClusterStatus {
  peers: Array<{
    id: string;
    model?: string;
    capabilities?: readonly string[];
    endpoint?: string;
    health: ProtocolPeerHealth;
  }>;
  connected: number;
  failed: number;
}

/** U1 — one agent inside a `team/jobs` entry. */
export interface ProtocolTeamAgentStatus {
  id: string;
  /** `"local"` or `"peer://<id>"`. */
  host: string;
  model?: string;
  status: "pending" | "running" | "completed" | "failed";
  costUsd?: number;
  startedAt?: string;
  completedAt?: string;
}

/** U1 — `team/jobs`: running/finished distributed team runs. */
export interface ProtocolTeamJob {
  jobId: string;
  status: "running" | "completed" | "failed";
  createdAt: string;
  costUsd?: number;
  agents: ProtocolTeamAgentStatus[];
}

/** U1 — `scoreboard/summary`: reputation per (peer, skill). */
export interface ProtocolScoreboardEntry {
  workerPeerId: string;
  skillId: string;
  score: number;
  passCount: number;
  failCount: number;
  partialCount: number;
}

/**
 * `verifier/scoreboard`: self-evolution audit trail
 * (distinct from mesh peer reputation above).
 */
export interface ProtocolVerifierScoreboardEntry {
  version: number;
  hypothesis: string;
  status: "kept" | "reverted";
  passRateBefore: number;
  passRateAfter: number;
  meanScore: number;
  nRuns: number;
  rulesetHash: string;
  createdAt: string;
  ruleNames?: ReadonlyArray<string>;
}

/** `self-evolve/run` result. */
export interface ProtocolSelfEvolveResult {
  kept: boolean;
  version: number;
  hypothesis: string;
  status: "kept" | "reverted";
  passRateBefore: number;
  passRateAfter: number;
  nRuns: number;
  rulesetHash: string;
  shadowMode: boolean;
  signedWith: "ed25519" | "sha256";
  federated?: {
    skipped: boolean;
    /** Local gate kept the candidate. */
    adopted: number;
    /** Rules actually written (only when commit=true). */
    rulesCommitted: number;
    rejected: number;
    filtered: number;
  };
}

/** U3 — one discovery/lifecycle event pushed to subscribed clients. */
export interface ProtocolDiscoveryEvent {
  type: "peer.connected" | "peer.disconnected" | "peer.failed" | "peer.health";
  peerId: string;
  model?: string;
  rttMs?: number;
  error?: string;
  at: string;
}

export type ProtocolPromptInput =
  | { text: string }
  | { content: ReadonlyArray<{ type: "text"; text: string } | { type: "image"; mimeType: string; data: string }> };

export interface ProtocolSessionBackend {
  createSession(params?: { cwd?: string }): Promise<{ sessionId: string }>;
  /**
   * Load a persisted session transcript into a live agent (ACP `session/load`).
   * When available, `messages` is a UI-friendly transcript for host hydrate.
   */
  loadSession?(params: {
    sessionId: string;
    cwd?: string;
  }): Promise<{
    sessionId: string;
    /** Resolved working directory for the live agent (for host UI sync). */
    cwd?: string;
    messages?: ReadonlyArray<{
      role: "user" | "assistant" | "system" | "tool";
      text: string;
      images?: ReadonlyArray<{ mimeType: string; data: string }>;
    }>;
  }>;
  /** U6a.5 — list persisted sessions for resume picker. */
  listSessions?(): Promise<
    ReadonlyArray<{
      id: string;
      mtimeMs: number;
      title?: string;
      cwd?: string;
      startedAt?: string;
      messageCount: number;
    }>
  >;
  /** Wave 1 web — delete a persisted session file. */
  deleteSession?(sessionId: string): Promise<{ deleted: boolean }>;
  prompt(params: {
    sessionId: string;
    prompt: ProtocolPromptInput;
    signal: AbortSignal;
    requestPermission: (
      req: ProtocolPermissionRequest,
    ) => Promise<ProtocolPermissionDecision>;
    /**
     * R4.1 — ask the host a structured question without blocking the
     * host's input queue (JSON-RPC request to the client). Optional for
     * backends that never wire `ask_user`.
     */
    requestUserQuestion?: (
      req: ProtocolUserQuestionRequest,
    ) => Promise<ProtocolUserQuestionAnswer>;
    onUpdate?: (msg: ProtocolCommittedMessage) => void;
    onActivity?: (activity: ProtocolActivityEvent) => void;
    onToken?: (token: ProtocolToken) => void;
    /**
     * Spec-shaped `session/update.update` (e.g. `plan_update`). Distinct from
     * `onUpdate`, which carries harness committed message rows.
     */
    onSessionUpdate?: (update: {
      sessionUpdate: string;
      [key: string]: unknown;
    }) => void;
  }): Promise<ProtocolPromptResult>;
  cancel(sessionId: string): void;
  /**
   * Mid-turn steer that does **not** cancel pending ask_user / permission
   * waits (Codex `preserveOnSteer`). Prefer this over cancel+reprompt when
   * the host delivers a follow-up while a verification prompt is open.
   */
  steer?(params: {
    sessionId: string;
    content: string | ReadonlyArray<import("../tools/types.js").ContentBlock>;
  }): { queued: boolean };
  listTools?(): ProtocolToolInfo[];
  getConfig?(): Record<string, unknown>;
  /**
   * R3 — the host's connected peer cluster (static discovery). The
   * standalone harness CLI has no peers of its own; hosts that embed
   * the ACP/SDK server (e.g. EnvoyMesh's in-process ACP host) wire this
   * to their registry so clients can render a `/peers` surface.
   */
  listPeers?(): ReadonlyArray<ProtocolPeerInfo>;
  /**
   * U1 — the host's cluster status (peers + health). Optional: the UI
   * shows "unavailable" when the host doesn't wire it.
   */
  clusterStatus?(): ProtocolClusterStatus | Promise<ProtocolClusterStatus>;
  /** U1 — the host's team jobs (running/finished). Optional. */
  teamJobs?(): ReadonlyArray<ProtocolTeamJob>;
  /** U1 — the host's peer reputation scoreboard. Optional. */
  scoreboardSummary?(): ReadonlyArray<ProtocolScoreboardEntry>;
  /**
   * Self-evolution verifier scoreboard (`verifier-scoreboard.yaml`),
   * not mesh peer reputation. Optional.
   */
  verifierScoreboard?():
    | ReadonlyArray<ProtocolVerifierScoreboardEntry>
    | Promise<ReadonlyArray<ProtocolVerifierScoreboardEntry>>;
  /**
   * `self-evolve/run` — one 5-step cycle. Defaults to shadow
   * mode (`commit` false) so remote clients cannot rewrite
   * rules without an explicit opt-in.
   */
  runSelfEvolve?(params?: {
    commit?: boolean;
    pull?: boolean;
    peerId?: string;
  }): Promise<ProtocolSelfEvolveResult>;
  /**
   * U3 — subscribe to discovery/lifecycle events. Returns an
   * unsubscribe function (or undefined when the backend doesn't
   * support unsubscribing). The server forwards events to the client
   * as `discovery/event` notifications.
   */
  subscribeDiscovery?(
    listener: (event: ProtocolDiscoveryEvent) => void,
  ): (() => void) | void;
  /**
   * U3 — routing preview: which peer would run a task with this
   * capability tag (and optional preferred peer id). Optional.
   */
  routePeer?(input: {
    capabilityTag: string;
    preferredPeerId?: string;
  }): ProtocolPeerInfo | undefined;
  /**
   * Runtime mesh wiring — connect a peer without restarting the host
   * (`cluster/connect` over ACP/SDK).
   */
  connectPeer?(params: {
    id: string;
    endpoint: string;
    model?: string;
    capabilities?: readonly string[];
  }): Promise<{ ok: boolean; error?: string }>;
  /** Drop oldest messages (REPL `/compact` parity). */
  compact?(params: {
    sessionId: string;
    keep?: number;
    budget?: number;
    summarize?: boolean;
  }): Promise<ProtocolCompactResult>;
  /** Swap model provider (`/provider` / `/model`). */
  setModel?(params: {
    sessionId: string;
    provider: string;
    model?: string;
    /** Optional API base URL (OpenAI-/Anthropic-compatible). */
    baseUrl?: string;
  }): Promise<ProtocolSetModelResult>;
  /** Change sandbox or approval policy mid-session. */
  setPolicy?(params: {
    sessionId: string;
    sandbox?: "read-only" | "workspace-write" | "danger-full-access";
    approval?: "unless-trusted" | "on-request" | "granular" | "never";
    autoRun?: "always-confirm" | "safe-only" | "off";
    /** R4.5b — one-knob preset; expands sandbox + approval + autoRun (+ domain roots). */
    preset?: "safe" | "ask-all" | "approve-all" | "mobile" | "webdev";
  }): Promise<ProtocolSetPolicyResult>;
  /** Read the current sandbox / approval / auto-run policy for a session. */
  getPolicy?(params: {
    sessionId: string;
  }): Promise<ProtocolSetPolicyResult>;
  /**
   * Update System One decision-gate settings (Laya / Jev). Optional;
   * default remains off. Secrets stay in host env — not in this RPC.
   */
  setDecision?(params: {
    sessionId: string;
    mode?: "off" | "shadow" | "enforce";
    backend?: "null" | "laya-http" | "jev" | "onnx";
    endpoint?: string;
    timeoutMs?: number;
    apiKeyEnv?: string;
    model?: string;
    safeAuto?: {
      enabled?: boolean;
      tools?: string[];
      destructiveThreshold?: number;
      minConfidence?: number;
      honorDeny?: boolean;
    };
    modelRouter?: {
      enabled?: boolean;
      timeoutMs?: number;
      minConfidence?: number;
      defaultProfile?: string;
      profiles?: Array<{
        id: string;
        provider: string;
        model: string;
        baseUrl?: string;
        description?: string;
        toolsOk?: boolean;
      }>;
    };
    inputGuard?: {
      enabled?: boolean;
      timeoutMs?: number;
      injectionThreshold?: number;
      harmScoreBlock?: number;
      honorBlock?: boolean;
    };
  }): Promise<ProtocolSetDecisionResult>;
  /** Read-only `git diff` for the session cwd. */
  gitDiff?(params: {
    sessionId: string;
    staged?: boolean;
    stat?: boolean;
  }): Promise<ProtocolGitResult>;
  /** Read-only `git status --porcelain` for the session cwd. */
  gitStatus?(params: { sessionId: string }): Promise<ProtocolGitResult>;
  /** Message count + token usage (`/context`). */
  getSessionContext?(params: {
    sessionId: string;
  }): Promise<{
    messageCount: number;
    inputTokens: number;
    outputTokens: number;
    costUsd: number;
  }>;
  /** R4.4 — turn outline for the session transcript. */
  getTurnOutline?(params: {
    sessionId: string;
  }): Promise<import("../session/turn-outline.js").TurnOutline>;
  /** Registered hooks (`/hooks`). */
  listSessionHooks?(params: {
    sessionId: string;
  }): Promise<{ hooks: Array<{ event: string; handlerCount: number }> }>;
  /** MCP server names (`/mcp`). */
  listSessionMcp?(params: { sessionId: string }): Promise<{ servers: string[] }>;
  /** Sub-agents spawned this session (`/agents`). */
  listSessionAgents?(params: { sessionId: string }): Promise<{
    /** Human-readable rendering (terminal clients). */
    output: string;
    /**
     * The same records as data, with the **full** agent id — the handle
     * the control methods below require. `output` truncates ids for
     * display, so a client must not parse it to find one.
     */
    agents?: ReadonlyArray<{
      id: string;
      capabilityTag: string;
      objective: string;
      status: "running" | "completed" | "failed" | "partial";
      startedAt: string;
      completedAt?: string;
      costUsd?: number;
      durationMs?: number;
      steerable: boolean;
      /** Tail of a running child's live output (streams within a turn). */
      outputPreview?: string;
    }>;
  }>;
  /**
   * Steer a continuable child (web UI / control surface). Returns a
   * structured `error` for a child that has already settled rather than
   * throwing: losing that race is normal, not exceptional.
   */
  sendAgentMessage?(params: {
    sessionId: string;
    agentId: string;
    message: string;
  }): Promise<{ queued: boolean; status: string; error?: string }>;
  /** Interrupt a child's current turn (it stays alive for follow-ups). */
  interruptAgent?(params: {
    sessionId: string;
    agentId: string;
    reason?: string;
  }): Promise<{ interrupted: boolean; status: string; error?: string }>;
  /** The project registry, for a project picker / grouped session list. */
  listWorkspaces?(): Promise<{ workspaces: ReadonlyArray<WorkspaceEntry> }>;
  addWorkspace?(params: {
    path: string;
    name?: string;
  }): Promise<{ workspace: WorkspaceEntry }>;
  removeWorkspace?(params: { path: string }): Promise<{ removed: boolean }>;
  /** Wave 2 — one-level directory listing under the session cwd. */
  listWorkspaceFs?(params: {
    sessionId: string;
    path?: string;
  }): Promise<{
    entries: ReadonlyArray<{
      name: string;
      path: string;
      kind: "file" | "dir";
    }>;
  }>;
  /** Wave 2 — read a text file under the session cwd. */
  readWorkspaceFs?(params: {
    sessionId: string;
    path: string;
    maxBytes?: number;
  }): Promise<{
    path: string;
    text?: string;
    truncated?: boolean;
    mime?: string;
    binary?: boolean;
  }>;
  /** Wave 2 — write under `{cwd}/.envoy-attachments/`. */
  attachWorkspaceFile?(params: {
    sessionId: string;
    name: string;
    dataBase64: string;
    mimeType?: string;
  }): Promise<{ relativePath: string; path: string; bytes: number }>;
  /** Wave 3 — interactive PTY open (owner = sessionId). */
  openTerminal?(params: {
    sessionId: string;
    cwd?: string;
    name?: string;
  }): Promise<{
    terminalId: string;
    type: string;
    motd: string;
    status: unknown;
  }>;
  writeTerminal?(params: {
    sessionId: string;
    terminalId: string;
    data: string;
    submit?: boolean;
    onDelta?: (delta: string) => void;
  }): Promise<{
    viewport: string;
    waitReason: string;
    truncated: boolean;
    status: unknown;
  }>;
  readTerminal?(params: {
    sessionId: string;
    terminalId: string;
    offset?: number;
    count?: number;
  }): Promise<{
    text: string;
    totalLines: number;
    lineBegin: number;
    lineEnd: number;
    truncated: boolean;
  }>;
  listTerminals?(params: {
    sessionId: string;
  }): Promise<{
    terminals: ReadonlyArray<{
      sessionId: string;
      name?: string;
      type: string;
      pid?: number;
      status: unknown;
    }>;
  }>;
  closeTerminal?(params: {
    sessionId: string;
    terminalId: string;
  }): Promise<{ closed: boolean }>;
  /** Plan lifecycle (`/plan`). */
  sessionPlan?(params: {
    sessionId: string;
    action: string;
    text?: string;
    reason?: string;
  }): Promise<ProtocolGitResult>;
  /** R4.6 — collaboration mode (`/mode`). */
  setCollaborationMode?(params: {
    sessionId: string;
    mode?: "default" | "plan" | "review";
  }): Promise<{ mode: string }>;
  /** Memory store ops (`/memory`). */
  sessionMemory?(params: {
    sessionId: string;
    op: "list" | "read" | "add" | "consolidate" | "pin" | "off";
    name?: string;
    body?: string;
  }): Promise<ProtocolGitResult>;
  /** Model code review (`/review`). */
  sessionReview?(params: {
    sessionId: string;
    staged?: boolean;
  }): Promise<ProtocolGitResult>;
  /** Generate AGENTS.md (`/init`). */
  sessionInit?(params: { sessionId: string }): Promise<ProtocolGitResult>;
  /** Wave 8 — schedule list/create/tick (REPL `/schedule` parity). */
  sessionSchedule?(params: {
    sessionId: string;
    action: "list" | "create" | "tick";
    prompt?: string;
    runAt?: string;
    everyMs?: number;
  }): Promise<ProtocolScheduleResult>;
  /** Wave 8 — goals list/create (REPL `/goals` parity). Wave 11 Objective fields optional. */
  sessionGoals?(params: {
    sessionId: string;
    action: "list" | "create";
    title?: string;
    detail?: string;
    standing?: string;
    /** Anti-mitosis: false refuses create. */
    stillWantedIfParentGone?: boolean;
  }): Promise<ProtocolGoalsResult>;
}

/** Wire shape for one schedule task (Wave 8). */
export interface ProtocolScheduleTask {
  id: string;
  prompt: string;
  enabled: boolean;
  createdAt: string;
  lastFiredAt?: string;
  recurrence:
    | { kind: "once"; at: string }
    | { kind: "interval"; everyMs: number; nextAt: string };
}

export interface ProtocolScheduleResult {
  schedules?: ReadonlyArray<ProtocolScheduleTask>;
  schedule?: ProtocolScheduleTask;
  fired?: number;
  enabled?: boolean;
  error?: string;
}

/** Wire shape for one goal (Wave 8 + Wave 11 Objective space). */
export interface ProtocolGoal {
  id: string;
  title: string;
  detail?: string;
  status: string;
  createdAt: string;
  updatedAt: string;
  /** CAT standing ρ. */
  standing?: string;
  standingNote?: string;
  /** Semantic Entropy σ (prose). */
  entropy?: string;
  /** Local Energy E in tenths. */
  energy?: number;
  quiescence?: string;
  quiescenceKind?: string;
  quiescenceNote?: string;
}

export interface ProtocolGoalsResult {
  goals?: ReadonlyArray<ProtocolGoal>;
  goal?: ProtocolGoal;
  enabled?: boolean;
  error?: string;
}

/** In-memory backend for hermetic protocol tests. */
export function createFakeSessionBackend(options?: {
  tools?: ProtocolToolInfo[];
  config?: Record<string, unknown>;
  permissionTool?: string;
  /**
   * R4.1 — when set, prompt asks a host user question with this prompt
   * before echoing (for ACP/SDK round-trip tests).
   */
  userQuestion?: {
    prompt: string;
    options?: ReadonlyArray<string>;
    recommendedIndex?: number;
  };
  peers?: ProtocolPeerInfo[];
  clusterStatus?: ProtocolClusterStatus;
  teamJobs?: ProtocolTeamJob[];
  scoreboard?: ProtocolScoreboardEntry[];
  /** U3 — replayed to each `discovery/subscribe` (for tests). */
  discoveryEvents?: ProtocolDiscoveryEvent[];
  routePeer?: (input: {
    capabilityTag: string;
    preferredPeerId?: string;
  }) => ProtocolPeerInfo | undefined;
  /** Returned by `loadSession` when set (WebUI hydrate tests). */
  loadMessages?: ReadonlyArray<{
    role: "user" | "assistant" | "system" | "tool";
    text: string;
  }>;
}): ProtocolSessionBackend & {
  cancelled: string[];
  prompts: Array<{ sessionId: string; text: string }>;
  userAnswers: ProtocolUserQuestionAnswer[];
} {
  let seq = 0;
  const sessions = new Set<string>();
  const policies = new Map<
    string,
    { sandbox: string; approval: string; autoRun?: string }
  >();
  const aborts = new Map<string, AbortController>();
  const cancelled: string[] = [];
  const prompts: Array<{ sessionId: string; text: string }> = [];
  const userAnswers: ProtocolUserQuestionAnswer[] = [];
  const tools = options?.tools ?? [
    { name: "bash", description: "Run a shell command" },
  ];

  return {
    cancelled,
    prompts,
    userAnswers,
    async createSession() {
      const sessionId = `sess-${++seq}`;
      sessions.add(sessionId);
      policies.set(sessionId, {
        sandbox: "workspace-write",
        approval: "on-request",
      });
      return { sessionId };
    },
    async loadSession(params) {
      sessions.add(params.sessionId);
      if (!policies.has(params.sessionId)) {
        policies.set(params.sessionId, {
          sandbox: "workspace-write",
          approval: "on-request",
        });
      }
      return {
        sessionId: params.sessionId,
        ...(options?.loadMessages !== undefined
          ? { messages: options.loadMessages }
          : {}),
      };
    },
    async prompt(params) {
      if (!sessions.has(params.sessionId)) {
        throw new Error(`unknown session: ${params.sessionId}`);
      }
      const promptText =
        "text" in params.prompt
          ? params.prompt.text
          : params.prompt.content
              .map((b) =>
                b.type === "text" ? b.text : `[image:${b.mimeType}]`,
              )
              .join("\n");
      prompts.push({ sessionId: params.sessionId, text: promptText });
      const ac = new AbortController();
      aborts.set(params.sessionId, ac);
      const onAbort = (): void => ac.abort();
      params.signal.addEventListener("abort", onAbort, { once: true });

      try {
        if (options?.permissionTool !== undefined) {
          const decision = await params.requestPermission({
            sessionId: params.sessionId,
            toolName: options.permissionTool,
            description: `Allow ${options.permissionTool}?`,
            args: {},
          });
          if (decision === "deny") {
            return {
              stopReason: "permission_denied",
              messages: [{ role: "assistant", text: "permission denied" }],
            };
          }
        }
        if (options?.userQuestion !== undefined) {
          if (params.requestUserQuestion === undefined) {
            return {
              stopReason: "end_turn",
              messages: [
                { role: "assistant", text: "user_question unsupported" },
              ],
            };
          }
          const answer = await params.requestUserQuestion({
            sessionId: params.sessionId,
            questionId: `uq-${params.sessionId}`,
            prompt: options.userQuestion.prompt,
            ...(options.userQuestion.options !== undefined
              ? { options: options.userQuestion.options }
              : {}),
            ...(options.userQuestion.recommendedIndex !== undefined
              ? { recommendedIndex: options.userQuestion.recommendedIndex }
              : {}),
          });
          userAnswers.push(answer);
          if (answer.cancelled) {
            return {
              stopReason: "cancelled",
              messages: [{ role: "assistant", text: "question cancelled" }],
            };
          }
        }
        if (ac.signal.aborted || params.signal.aborted) {
          return {
            stopReason: "cancelled",
            messages: [{ role: "assistant", text: "cancelled" }],
          };
        }
        const assistant: ProtocolCommittedMessage = {
          role: "assistant",
          text: `echo:${promptText}`,
        };
        params.onUpdate?.(assistant);
        return {
          stopReason: "end_turn",
          messages: [
            { role: "user", text: promptText },
            assistant,
          ],
        };
      } finally {
        params.signal.removeEventListener("abort", onAbort);
        aborts.delete(params.sessionId);
      }
    },
    cancel(sessionId) {
      cancelled.push(sessionId);
      aborts.get(sessionId)?.abort();
    },
    steer(params) {
      if (!sessions.has(params.sessionId)) {
        throw new Error(`unknown session: ${params.sessionId}`);
      }
      // Fake backend: record as queued without touching asks.
      return { queued: true };
    },
    async setPolicy(params) {
      const p = policies.get(params.sessionId);
      if (p === undefined) throw new Error(`unknown session: ${params.sessionId}`);
      if (params.sandbox !== undefined) p.sandbox = params.sandbox;
      if (params.approval !== undefined) p.approval = params.approval;
      if (params.autoRun !== undefined) p.autoRun = params.autoRun;
      return { ...p };
    },
    async getPolicy(params) {
      const p = policies.get(params.sessionId);
      if (p === undefined) throw new Error(`unknown session: ${params.sessionId}`);
      return { ...p };
    },
    listTools: () => tools,
    getConfig: () => options?.config ?? { version: VERSION },
    ...(options?.peers !== undefined
      ? { listPeers: () => options.peers ?? [] }
      : {}),
    ...(options?.clusterStatus !== undefined
      ? { clusterStatus: () => options.clusterStatus ?? emptyClusterStatus() }
      : {}),
    ...(options?.teamJobs !== undefined
      ? { teamJobs: () => options.teamJobs ?? [] }
      : {}),
    ...(options?.scoreboard !== undefined
      ? { scoreboardSummary: () => options.scoreboard ?? [] }
      : {}),
    ...(options?.discoveryEvents !== undefined
      ? {
          subscribeDiscovery: (
            listener: (event: ProtocolDiscoveryEvent) => void,
          ) => {
            for (const event of options.discoveryEvents ?? []) listener(event);
            return () => undefined;
          },
        }
      : {}),
    ...(options?.routePeer !== undefined
      ? { routePeer: options.routePeer }
      : {}),
  };
}

function emptyClusterStatus(): ProtocolClusterStatus {
  return { peers: [], connected: 0, failed: 0 };
}

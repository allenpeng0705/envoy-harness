/**
 * Team runner — executes a `TeamConfig` once.
 *
 * **What this module does:**
 * 1. Topologically sorts the agents by `dependsOn`.
 * 2. For each agent, in order:
 *    - Builds a system prompt (the agent's
 *      `systemPrompt`).
 *    - Builds the user message: the agent's
 *      `objective` (with `${input}` substituted
 *      to the team-level input) + the upstream
 *      agents' final text.
 *    - Constructs an `Agent` with the configured
 *      model + the message + the system prompt.
 *    - Runs the agent; captures the final text.
 * 3. Returns a `TeamResult` with per-agent results
 *    in execution order.
 *
 * **Why topological sort:** a downstream agent
 * shouldn't run before its upstream agents finish.
 * The sort gives a stable order; ties (no shared
 * ancestor) preserve TOML order.
 *
 * **Why in-process:** v0 has no distributed
 * execution. The host (system cron, k8s CronJob)
 * calls `runOnce()` on schedule. The orchestrator
 * can run multiple teams in parallel by spawning
 * multiple `Team.runOnce()` calls in different
 * processes.
 *
 * **Why error-on-missing-dependency:** a typo'd
 * `dependsOn` ID is a bug, not a soft failure.
 * The runner fails fast with a clear error
 * ("agent X depends on Y, but Y is not in the
 * team"). The host sees the error in the result.
 *
 * **Why error-on-cycle:** a cycle is a bug in
 * the config. The runner detects cycles during
 * topological sort and throws.
 *
 * **Stability:** `Team` (class) is the public
 * surface. Additive; new options on the
 * constructor are additive.
 */

import {
  Agent,
  buildAgentSystemPrompt,
  HookRegistry,
  InMemorySession,
  newSessionId,
  ToolRegistry,
  type ModelAdapter,
} from "../index.js";
import type { AgentRunResult, AgentSpec, TeamConfig, TeamResult } from "./types.js";

/** Options for `Team`. */
export interface TeamOptions {
  /** The team config (parsed from TOML). */
  config: TeamConfig;
  /** The model adapter. Used for every agent. */
  model: ModelAdapter;
  /** Working directory. Default: `process.cwd()`. */
  cwd?: string;
  /**
   * Optional factory: receive an `AgentSpec` and
   * return a partial `AgentOptions` to merge
   * with the defaults. Used to customize the
   * tool registry, hook registry, tracer, etc.
   * per agent. Default: a fresh `ToolRegistry()`
   * (no tools) + the default `HookRegistry()`
   * (no hooks) for every agent.
   */
  optionsFor?: (spec: AgentSpec) => Partial<ConstructorParameters<typeof Agent>[0]>;
  /**
   * Optional input substitution. The team-level
   * input is used to substitute `${input}` in
   * each agent's `objective`. Default: empty
   * string.
   */
  input?: string;
  /**
   * D4 — dispatch an agent whose `spec.host` is `"peer://<id>"`. The
   * peer package (`@envoymesh/envoy-harness-peer`) provides the
   * implementation (`createPeerTeamExecutor`); Package 1 only declares
   * the seam. Absent → a peer-hosted agent fails with a clear error.
   */
  peerExecutor?: (
    spec: AgentSpec,
    prompt: string,
    signal?: AbortSignal,
  ) => Promise<string>;
  /**
   * R4.7 — optional lifecycle callbacks for live `team/jobs` boards
   * (standalone peer path / hosts). Fired around `runOnce()`.
   */
  onTeamStart?: (ctx: {
    teamName: string;
    agents: ReadonlyArray<AgentSpec>;
  }) => void;
  onAgentStart?: (ctx: { teamName: string; spec: AgentSpec }) => void;
  onAgentFinish?: (ctx: {
    teamName: string;
    spec: AgentSpec;
    result: AgentRunResult;
  }) => void;
  onTeamFinish?: (ctx: { result: TeamResult }) => void;
  /**
   * R4.8 — when true (default), agents whose dependencies are
   * satisfied run concurrently in waves. When false, run the
   * classic sequential topological order.
   */
  parallel?: boolean;
  /**
   * R4.8 — retry a failed agent this many extra times before
   * failing the team. Default 0 (no retries).
   */
  maxRetries?: number;
  /**
   * When aborted, stop admitting new agents and abort in-flight
   * local Agent runs. Peer-hosted agents rely on their own signal
   * plumbing via `peerExecutor`.
   */
  signal?: AbortSignal;
  /** Optional tracer for orchestration stage events. */
  tracer?: import("../trace/types.js").Tracer;
}

/** The runner. */
export class Team {
  private readonly config: TeamConfig;
  private readonly model: ModelAdapter;
  private readonly cwd: string;
  private readonly optionsFor: ((spec: AgentSpec) => Partial<ConstructorParameters<typeof Agent>[0]>) | undefined;
  private readonly input: string;
  private readonly peerExecutor:
    | ((
        spec: AgentSpec,
        prompt: string,
        signal?: AbortSignal,
      ) => Promise<string>)
    | undefined;
  private readonly onTeamStart: TeamOptions["onTeamStart"];
  private readonly onAgentStart: TeamOptions["onAgentStart"];
  private readonly onAgentFinish: TeamOptions["onAgentFinish"];
  private readonly onTeamFinish: TeamOptions["onTeamFinish"];
  private readonly parallel: boolean;
  private readonly maxRetries: number;
  private readonly signal: AbortSignal | undefined;
  private readonly tracer: import("../trace/types.js").Tracer | undefined;

  constructor(options: TeamOptions) {
    this.config = options.config;
    this.model = options.model;
    this.cwd = options.cwd ?? process.cwd();
    this.optionsFor = options.optionsFor;
    this.input = options.input ?? "";
    this.peerExecutor = options.peerExecutor;
    this.onTeamStart = options.onTeamStart;
    this.onAgentStart = options.onAgentStart;
    this.onAgentFinish = options.onAgentFinish;
    this.onTeamFinish = options.onTeamFinish;
    this.parallel = options.parallel !== false;
    this.maxRetries = Math.max(0, options.maxRetries ?? 0);
    this.signal = options.signal;
    this.tracer = options.tracer;
  }

  private emitOrchestration(
    phase:
      | "team_start"
      | "team_agent_start"
      | "team_agent_finish"
      | "team_finish",
    extra?: { agentId?: string; status?: string; detail?: string },
  ): void {
    this.tracer?.emit({
      kind: "orchestration",
      ts: new Date().toISOString(),
      phase,
      teamName: this.config.name,
      ...(extra?.agentId !== undefined ? { agentId: extra.agentId } : {}),
      ...(extra?.status !== undefined ? { status: extra.status } : {}),
      ...(extra?.detail !== undefined ? { detail: extra.detail } : {}),
    });
  }

  private finishTeam(result: TeamResult): TeamResult {
    this.onTeamFinish?.({ result });
    this.emitOrchestration("team_finish", {
      status: result.status,
      ...(result.error !== undefined ? { detail: result.error } : {}),
    });
    return result;
  }

  /**
   * Execute the team once. Returns a `TeamResult`
   * with per-agent results in execution order.
   *
   * **Errors:** if the team has a missing
   * dependency (an ID in `dependsOn` that doesn't
   * exist) or a cycle, throws immediately. The
   * caller catches the error and decides what to
   * do (log, surface to the user, etc.).
   *
   * **Per-agent errors:** if an individual agent
   * throws (e.g. model error), the team result
   * is `status: "failed"` and includes the error
   * message. The agents that ran before the
   * failure are still in the result.
   */
  async runOnce(): Promise<TeamResult> {
    // Validate graph (missing deps / cycles) via topological sort.
    const order = topologicalSort(this.config.agents);
    const byId = new Map(order.map((a) => [a.id, a]));
    const results = new Map<string, AgentRunResult>();
    this.onTeamStart?.({
      teamName: this.config.name,
      agents: order,
    });
    this.emitOrchestration("team_start", {
      detail: `${order.length} agents`,
    });

    if (!this.parallel) {
      return this.runSequential(order, results);
    }
    return this.runParallelWaves(byId, results);
  }

  private async runSequential(
    order: ReadonlyArray<AgentSpec>,
    results: Map<string, AgentRunResult>,
  ): Promise<TeamResult> {
    let firstError: string | undefined;
    for (const spec of order) {
      if (this.signal?.aborted) {
        return this.finishTeam(this.abortedTeamResult(results, spec.id));
      }
      const outcome = await this.runOneAgent(spec, results);
      if (outcome.kind === "failed") {
        // Team-level abort — stop admitting further agents.
        return this.finishTeam(outcome.result);
      }
      if (outcome.kind === "agent_failed") {
        // Keep going so runWhen branches (deps_succeeded / deps_failed) can fire.
        firstError ??= outcome.error;
      }
    }
    if (firstError !== undefined) {
      return this.finishTeam({
        teamName: this.config.name,
        agents: Array.from(results.values()),
        status: "failed",
        error: firstError,
      });
    }
    return this.finishTeam({
      teamName: this.config.name,
      agents: Array.from(results.values()),
      status: "completed",
    });
  }

  private async runParallelWaves(
    byId: Map<string, AgentSpec>,
    results: Map<string, AgentRunResult>,
  ): Promise<TeamResult> {
    const remaining = new Set(byId.keys());
    let firstError: string | undefined;
    while (remaining.size > 0) {
      if (this.signal?.aborted) {
        return this.finishTeam(this.abortedTeamResult(results));
      }
      const ready = [...remaining]
        .map((id) => byId.get(id)!)
        .filter((spec) =>
          spec.dependsOn.every((dep) => results.has(dep)),
        );
      if (ready.length === 0) {
        throw new Error(
          "team runner: no ready agents while remaining work exists (internal)",
        );
      }
      const wave = await Promise.all(
        ready.map((spec) => this.runOneAgent(spec, results)),
      );
      for (const outcome of wave) {
        if (outcome.kind === "failed") {
          return this.finishTeam(outcome.result);
        }
        if (outcome.kind === "agent_failed") {
          firstError ??= outcome.error;
        }
        remaining.delete(outcome.specId);
      }
    }
    if (firstError !== undefined) {
      return this.finishTeam({
        teamName: this.config.name,
        agents: Array.from(results.values()),
        status: "failed",
        error: firstError,
      });
    }
    return this.finishTeam({
      teamName: this.config.name,
      agents: Array.from(results.values()),
      status: "completed",
    });
  }

  private depsOutcome(
    spec: AgentSpec,
    results: Map<string, AgentRunResult>,
  ): { anyFailed: boolean; allSucceeded: boolean } {
    let anyFailed = false;
    let allSucceeded = true;
    for (const dep of spec.dependsOn) {
      const r = results.get(dep);
      if (r === undefined) {
        anyFailed = true;
        allSucceeded = false;
        continue;
      }
      // Intentional runWhen skips are neither success nor failure —
      // deps_failed must not fire on a skipped upstream.
      if (r.stopReason === "skipped") {
        allSucceeded = false;
        continue;
      }
      if (r.stopReason !== "end_turn") {
        anyFailed = true;
        allSucceeded = false;
      }
    }
    if (spec.dependsOn.length === 0) {
      anyFailed = false;
      allSucceeded = true;
    }
    return { anyFailed, allSucceeded };
  }

  private async runOneAgent(
    spec: AgentSpec,
    results: Map<string, AgentRunResult>,
  ): Promise<
    | { kind: "ok"; specId: string }
    | { kind: "agent_failed"; specId: string; error: string }
    | { kind: "failed"; result: TeamResult }
  > {
    const startedAt = Date.now();
    const runWhen = spec.runWhen ?? "always";
    if (runWhen !== "always") {
      const { anyFailed, allSucceeded } = this.depsOutcome(spec, results);
      const shouldRun =
        runWhen === "deps_succeeded" ? allSucceeded : anyFailed;
      if (!shouldRun) {
        const skipped: AgentRunResult = {
          id: spec.id,
          finalText: "",
          stopReason: "skipped",
          durationMs: 0,
        };
        results.set(spec.id, skipped);
        this.onAgentStart?.({ teamName: this.config.name, spec });
        this.emitOrchestration("team_agent_start", {
          agentId: spec.id,
          status: "skipped",
        });
        this.onAgentFinish?.({
          teamName: this.config.name,
          spec,
          result: skipped,
        });
        this.emitOrchestration("team_agent_finish", {
          agentId: spec.id,
          status: "skipped",
        });
        return { kind: "ok", specId: spec.id };
      }
    }
    this.onAgentStart?.({ teamName: this.config.name, spec });
    this.emitOrchestration("team_agent_start", { agentId: spec.id });
    const upstreamContext = this.buildUpstreamContext(spec, results);
    const objective = substituteInput(spec.objective, this.input);
    const prompt = upstreamContext
      ? `${objective}\n\nContext from upstream agents:\n${upstreamContext}`
      : objective;

    let lastError: Error | undefined;
    const attempts = 1 + this.maxRetries;
    for (let attempt = 0; attempt < attempts; attempt++) {
      try {
        const { text, stopReason } = await this.runAgent(spec, prompt);
        const agentResult: AgentRunResult = {
          id: spec.id,
          finalText: text,
          stopReason,
          durationMs: Date.now() - startedAt,
        };
        if (stopReason === "aborted") {
          // External team abort must not retry; only retry transient
          // model/agent aborts when the team signal is still live.
          if (!this.signal?.aborted && attempt + 1 < attempts) {
            continue;
          }
          results.set(spec.id, agentResult);
          this.onAgentFinish?.({
            teamName: this.config.name,
            spec,
            result: agentResult,
          });
          this.emitOrchestration("team_agent_finish", {
            agentId: spec.id,
            status: stopReason,
          });
          const error = this.signal?.aborted
            ? `team aborted (agent ${spec.id})`
            : `agent ${spec.id} aborted (see transcript for details)`;
          if (this.signal?.aborted) {
            return {
              kind: "failed",
              result: {
                teamName: this.config.name,
                agents: Array.from(results.values()),
                status: "failed",
                error,
              },
            };
          }
          return { kind: "agent_failed", specId: spec.id, error };
        }
        results.set(spec.id, agentResult);
        this.onAgentFinish?.({
          teamName: this.config.name,
          spec,
          result: agentResult,
        });
        this.emitOrchestration("team_agent_finish", {
          agentId: spec.id,
          status: stopReason,
        });
        return { kind: "ok", specId: spec.id };
      } catch (err) {
        lastError = err as Error;
        if (attempt + 1 >= attempts) break;
      }
    }
    const failedResult: AgentRunResult = {
      id: spec.id,
      finalText: lastError?.message ?? "unknown",
      stopReason: "aborted",
      durationMs: Date.now() - startedAt,
    };
    results.set(spec.id, failedResult);
    this.onAgentFinish?.({
      teamName: this.config.name,
      spec,
      result: failedResult,
    });
    this.emitOrchestration("team_agent_finish", {
      agentId: spec.id,
      status: "aborted",
    });
    return {
      kind: "agent_failed",
      specId: spec.id,
      error: `agent ${spec.id} failed: ${lastError?.message ?? "unknown"}`,
    };
  }

  // --- helpers ---

  private abortedTeamResult(
    results: Map<string, AgentRunResult>,
    pendingId?: string,
  ): TeamResult {
    return {
      teamName: this.config.name,
      agents: Array.from(results.values()),
      status: "failed",
      error:
        pendingId !== undefined
          ? `team aborted before agent ${pendingId}`
          : "team aborted",
    };
  }

  private async runAgent(
    spec: AgentSpec,
    prompt: string,
  ): Promise<{ text: string; stopReason: string }> {
    // D4 — peer-hosted agents dispatch through the host's peer executor
    // (the peer package routes via PeerRegistry + PeerMeshSubmitter).
    if (spec.host !== undefined && spec.host !== "local") {
      if (this.peerExecutor === undefined) {
        throw new Error(
          `agent ${spec.id} host "${spec.host}" requires TeamOptions.peerExecutor ` +
            "(provided by @envoymesh/envoy-harness-peer's createPeerTeamExecutor)",
        );
      }
      if (this.signal?.aborted) {
        return { text: "team aborted", stopReason: "aborted" };
      }
      const text = await this.peerExecutor(
        spec,
        prompt,
        this.signal,
      );
      return { text, stopReason: "end_turn" };
    }
    const session = new InMemorySession(newSessionId(), {
      cwd: this.cwd,
      permissionMode: "read-only",
      startedAt: new Date().toISOString(),
    });
    const tools = new ToolRegistry();
    const hooks = new HookRegistry();
    const partial = this.optionsFor?.(spec) ?? {};
    const agent = new Agent({
      model: this.model,
      tools,
      session,
      hooks,
      cwd: this.cwd,
      // Phase G — when the team spec doesn't pin a system prompt, fall
      // back to the default assembly (AGENTS.md discovery + guidance).
      systemPrompt:
        spec.systemPrompt ??
        (await buildAgentSystemPrompt({ cwd: this.cwd })),
      ...partial,
      ...(this.signal !== undefined ? { abortSignal: this.signal } : {}),
    });
    const onAbort = (): void => {
      agent.abort(
        typeof this.signal?.reason === "string"
          ? this.signal.reason
          : "team aborted",
      );
    };
    if (this.signal !== undefined) {
      if (this.signal.aborted) onAbort();
      else this.signal.addEventListener("abort", onAbort, { once: true });
    }
    try {
      const result = await agent.run(prompt);
      const text = result.content
        .filter(
          (b): b is Extract<typeof b, { type: "text" }> => b.type === "text",
        )
        .map((b) => b.text)
        .join("\n");
      return { text, stopReason: result.stopReason };
    } finally {
      this.signal?.removeEventListener("abort", onAbort);
    }
  }

  private buildUpstreamContext(
    spec: AgentSpec,
    results: Map<string, AgentRunResult>,
  ): string {
    if (spec.dependsOn.length === 0) return "";
    const lines: string[] = [];
    for (const dep of spec.dependsOn) {
      const r = results.get(dep);
      if (!r) {
        // Defensive: topological sort should have
        // caught this, but if a cycle slipped
        // through, surface it here.
        throw new Error(
          `agent ${spec.id} depends on ${dep}, but ${dep} has not run yet`,
        );
      }
      lines.push(`[${r.id}]: ${r.finalText}`);
    }
    return lines.join("\n\n");
  }
}

// ---------------------------------------------------------------------------
// Topological sort
// ---------------------------------------------------------------------------

/**
 * Sort the agents in topological order (each agent
 * comes after all of its `dependsOn` agents). Throws
 * on missing dependency or cycle.
 */
function topologicalSort(
  agents: ReadonlyArray<AgentSpec>,
): ReadonlyArray<AgentSpec> {
  const byId = new Map(agents.map((a) => [a.id, a]));
  // Validate every dependsOn.
  for (const a of agents) {
    for (const dep of a.dependsOn) {
      if (!byId.has(dep)) {
        throw new Error(
          `agent ${a.id} depends on ${dep}, but ${dep} is not in the team`,
        );
      }
    }
  }
  // Kahn's algorithm: process nodes with in-degree 0
  // first, then remove their outgoing edges.
  const inDegree = new Map<string, number>();
  const dependents = new Map<string, string[]>();
  for (const a of agents) {
    inDegree.set(a.id, a.dependsOn.length);
    for (const dep of a.dependsOn) {
      const list = dependents.get(dep) ?? [];
      list.push(a.id);
      dependents.set(dep, list);
    }
  }
  const queue: string[] = [];
  for (const [id, deg] of inDegree) {
    if (deg === 0) queue.push(id);
  }
  const order: AgentSpec[] = [];
  while (queue.length > 0) {
    // Pop the first; preserve insertion order for
    // ties.
    const id = queue.shift()!;
    const spec = byId.get(id);
    if (!spec) {
      throw new Error(`internal: missing spec for ${id}`);
    }
    order.push(spec);
    for (const next of dependents.get(id) ?? []) {
      const nextDeg = (inDegree.get(next) ?? 0) - 1;
      inDegree.set(next, nextDeg);
      if (nextDeg === 0) queue.push(next);
    }
  }
  if (order.length !== agents.length) {
    throw new Error(
      `team has a cycle: topological sort produced ${order.length} of ${agents.length} agents`,
    );
  }
  return order;
}

/** Replace `${input}` with the team-level input. */
function substituteInput(objective: string, input: string): string {
  return objective.replace(/\$\{input\}/g, input);
}

/**
 * F17.1 + F17.2 — REPL loop.
 *
 * The interactive REPL reads lines, dispatches them to a long-lived
 * `Agent`, and prints the result. A single `Agent` is reused across
 * turns so the session, hooks, AGENTS.md, and permission state are
 * preserved.
 *
 * **Scope:**
 * - F17.1: loop + agent reuse + exit on `/quit`, `/exit`, or EOF.
 * - F17.2: slash command registry (built-ins: `/help`, `/model`,
 *   `/provider`, `/sandbox`, `/approval`, `/clear`, `/cost`,
 *   `/status`, `/quit`; host-extensible via
 *   `ReplOptions.customCommands`).
 *
 * **Out of scope (later chunks):**
 * - History persistence (F17.3).
 * - Tab completion (deferred to F17.5 if needed).
 * - TUI rendering (out of scope for v0; plain readline + ANSI).
 *
 * **Design doc:** `docs/design.en.md` (Phase 6 F17).
 * **Implementation plan:** `docs/implementation-plan.md` §6.7.
 */

import * as readline from "node:readline";
import { stdin, stdout, stderr } from "node:process";
import * as fs from "node:fs/promises";
import * as pathModule from "node:path";
import { resolveWritableEnvoyStateRoot } from "../../paths/state-root.js";
import {
  Agent,
  HookRegistry,
  InMemorySession,
  createDecisionClient,
  mergeDecisionConfig,
  newSessionId,
  ToolRegistry,
  type Session,
  type SessionMetadata,
  buildAgentSystemPrompt,
  loadConfigStack,
  systemPromptOptionsFromConfig,
} from "../../index.js";
import {
  createReplStdinProvider,
  createUserQuestionService,
  type UserQuestionService,
} from "../../interaction/index.js";
import { LocalMemoryStore } from "../../memories/index.js";
import type { MemoryStore } from "../../memories/index.js";
import { buildBuiltinRegistry } from "./builtin-registry.js";
import { EXIT_NAMES, dispatchCommand, parseCommandLine } from "./registry.js";
import type { LineReader, ReplOptions, ReplResult } from "./types.js";

/**
 * Run the REPL. Returns when the user types `/quit`/`/exit` or
 * hits Ctrl-D. Errors from the agent loop print to stderr but
 * don't kill the REPL (the next turn can still run).
 *
 * **Why a separate `runRepl` (not inlined into `runAgent`)?**
 * the lifecycle is different: `runAgent` is one-shot (build → run
 * → print → exit), `runRepl` is long-lived (build once → loop).
 * Keeping them separate makes the dispatch in `run.ts` a clean
 * `if (args.repl) runRepl(...) else runAgent(...)`.
 */
export async function runRepl(opts: ReplOptions): Promise<ReplResult> {
  const out = opts.stdout ?? stdout;
  const err = opts.stderr ?? stderr;
  const prompt = opts.prompt ?? "envoy> ";
  // F14.2: `cwd` may be reassigned below when the
  // loop loads a persisted session (the loaded
  // session's metadata.cwd wins). Default to the
  // host's `opts.cwd` (or argv, or pwd).
  let cwd = opts.cwd ?? opts.args.cwd ?? process.cwd();

  // 1. Build the line reader.
  const lineReader = opts.lineReader ?? createReadlineLineReader(prompt);

  // 2. Build the Agent ONCE. The session id is stable across turns.
  //
  // F14.2: three session modes:
  //   a. `createSession?: () => Promise<Session>` (set
  //      by the CLI runner for `--persist` REPL mode):
  //      await the factory and use its result.
  //   b. `sessionStore + resumeFromId` (set by the
  //      CLI runner for `--resume` REPL mode): load
  //      the persisted session from the store.
  //   c. Neither: create a fresh `InMemorySession`
  //      (the v0 default — same as before F14.2).
  //
  // The loaded session's `metadata.cwd` is honored
  // (it wins over `opts.cwd`); the user resumes
  // exactly where they left off. The
  // `permissionMode` similarly comes from the
  // loaded session (it was set at session start;
  // `/sandbox` can still change it live via
  // `setPermissionMode`).
  let session: Session;
  if (opts.createSession) {
    session = await opts.createSession();
  } else if (opts.sessionStore && opts.resumeFromId) {
    try {
      session = await opts.sessionStore.load(opts.resumeFromId);
    } catch (err) {
      throw new Error(
        `runRepl: failed to load session ${opts.resumeFromId}: ${(err as Error).message}`,
      );
    }
    // The loaded session's cwd wins. The user might
    // have changed cwd in a different shell; the
    // resumed session still operates in the cwd
    // it was created in.
    cwd = session.metadata.cwd;
  } else if (opts.sessionStore) {
    // sessionStore without resumeFromId is an
    // error: the user probably meant `--resume`.
    throw new Error(
      "runRepl: sessionStore requires resumeFromId (use createSession for --persist REPL mode)",
    );
  } else {
    session = newSession({
      cwd,
      sandbox: opts.args.sandbox ?? "read-only",
    });
  }
  // Everything below runs with an acquired session; a failure here must
  // release the write lease before propagating (the loop's `finally` has
  // not been entered yet).
  try {
    const tools = new ToolRegistry();
    const patchOverrides: import("../../config/schema.js").ConfigLayer = {};
    if (opts.args.configPatch !== undefined) {
      const { parseConfigPatchFragment } = await import(
        "../run/config-patch.js"
      );
      Object.assign(
        patchOverrides,
        parseConfigPatchFragment(opts.args.configPatch),
      );
    }
    let { layer: configLayer } = await loadConfigStack({
      cwd,
      ...(opts.args.config !== undefined ? { filePath: opts.args.config } : {}),
      ...(Object.keys(patchOverrides).length > 0
        ? { overrides: patchOverrides }
        : {}),
    });
    const { createConfigProfileLoader, profileAsOverrides } = await import(
      "../run/profile-loader.js"
    );
    const defaultProfileLoader = createConfigProfileLoader(configLayer);
    if (opts.args.profile !== undefined) {
      const profile = defaultProfileLoader.get(opts.args.profile);
      if (profile === null) {
        throw new Error(`unknown --profile: ${opts.args.profile}`);
      }
      configLayer = { ...configLayer, ...profileAsOverrides(profile) };
    }
    // Local binding — do not mutate caller-owned ReplOptions.
    const profileLoader = opts.profileLoader ?? defaultProfileLoader;
    if (opts.args.permissionPreset !== undefined) {
      configLayer = {
        ...configLayer,
        permissionPreset: opts.args.permissionPreset,
      };
    }
    const { wireDefaultTools } = await import("../run/wire-default-tools.js");
    const { defaultSessionDir } = await import("../run/helpers.js");
    const wired = await wireDefaultTools({
      tools,
      cwd,
      configLayer,
      runtimeDefaults: {
        permissionMode: session.metadata.permissionMode ?? "read-only",
        ...(configLayer.askForApproval !== undefined
          ? { askForApproval: configLayer.askForApproval }
          : opts.args.approval !== undefined
            ? {
                askForApproval: opts.args.approval as
                  | "unless-trusted"
                  | "on-request"
                  | "granular"
                  | "never",
              }
            : {}),
      },
      sessionDir: defaultSessionDir(opts.args),
      ...(opts.skills !== undefined ? { skills: opts.skills } : {}),
    });
    const environment = wired.environment;
    const mcpWire = wired.mcpWire;
    const jobRegistry = wired.jobRegistry;
    const hooks = opts.hooks ?? new HookRegistry();

    const agentOptions: ConstructorParameters<typeof Agent>[0] = {
      model: opts.model,
      tools,
      session,
      hooks,
      cwd,
      jobRegistry,
      terminalService: environment.terminals,
      skills: environment.skills,
      enableToolSearch: true,
      sandboxPolicy: wired.sandboxPolicy,
      protectCredentialFiles: true,
      ...(mcpWire !== undefined ? { mcpClients: mcpWire.registry } : {}),
      ...(configLayer.shellEnvironmentPolicy !== undefined
        ? { shellEnvironmentPolicy: configLayer.shellEnvironmentPolicy }
        : {}),
      ...(configLayer.askForApproval !== undefined
        ? { approval: configLayer.askForApproval }
        : {}),
      ...(wired.autoRun !== undefined ? { autoRun: wired.autoRun } : {}),
      ...(wired.permissionPreset !== undefined
        ? { permissionPreset: wired.permissionPreset }
        : {}),
    };
    // Phase G — the REPL's system prompt: AGENTS.md discovery + terminal
    // guidance (the REPL wires terminal tools via wireEnvironmentTools).
    agentOptions.systemPrompt = await buildAgentSystemPrompt({
      cwd,
      ...systemPromptOptionsFromConfig(configLayer),
      permissionMode: session.metadata.permissionMode ?? "read-only",
      taskGuidance: opts.args.noSubagents !== true,
      ...(configLayer.askForApproval !== undefined
        ? { askForApproval: configLayer.askForApproval }
        : {}),
    });
    // R8.2 — REPL default turn budget (long-run friendly). One-shot keeps 50.
    const REPL_DEFAULT_MAX_TURNS = 200;
    if (opts.args.maxTurns !== undefined) {
      agentOptions.maxIterations = opts.args.maxTurns;
    } else {
      agentOptions.maxIterations = REPL_DEFAULT_MAX_TURNS;
    }
    // Same multi-phase continue as ACP: a stuck tool loop gets wrap-up /
    // Task hints instead of dying at the first phase boundary.
    agentOptions.maxContinuationPhases = 3;
    if (opts.args.maxCostUsd !== undefined) {
      agentOptions.maxCostUsd = opts.args.maxCostUsd;
    }
    if (opts.args.autoCompactThresholdTokens !== undefined) {
      agentOptions.autoCompactThresholdTokens =
        opts.args.autoCompactThresholdTokens;
    }
    if (opts.args.autoCompactKeepTokens !== undefined) {
      agentOptions.autoCompactKeepTokens = opts.args.autoCompactKeepTokens;
    }
    // F-fix: `--approval` was validated by argv but never wired in
    // REPL mode (the one-shot path got this wiring earlier). The
    // agent's `approval === "never"` fail-closed check now works
    // from the CLI flag, not just from the `/approval` command.
    if (opts.args.approval !== undefined) {
      agentOptions.approval = opts.args.approval as
        | "unless-trusted"
        | "on-request"
        | "granular"
        | "never";
    }
    if (opts.lspManager) {
      agentOptions.lspManager = opts.lspManager;
    }
    // F9.4 + §16: --json / --verbose / --trace-file compose a Tracer.
    {
      const { composeCliTracer } = await import("../run/trace-wiring.js");
      const composed = composeCliTracer({
        json: opts.args.json === true,
        verbose: opts.args.verbose === true,
        ...(opts.args.traceFile !== undefined
          ? { traceFile: opts.args.traceFile }
          : {}),
        stdout: out,
        stderr: err,
      });
      agentOptions.tracer = composed.tracer;
    }

    // Phase A / Item 5: build a `UserQuestionService` +
    // register the REPL stdin provider. The agent's
    // constructor uses this to auto-register the
    // `ask_user` tool + install the approval shim.
    //
    // The provider uses the SAME `process.stdin` /
    // `process.stdout` as the main loop's readline. The
    // Node `readline` package handles concurrent
    // interfaces correctly (the second interface pauses
    // the first; closing the second resumes the first),
    // so the user prompt for `ask_user` interleaves
    // cleanly with the main REPL prompt.
    const userQuestions: UserQuestionService = opts.userQuestions ??
      createUserQuestionService();
    const disposeUserQuestionsProvider = userQuestions.registerProvider(
      createReplStdinProvider(),
    );
    agentOptions.userQuestions = userQuestions;

    // Phase A / Item 2: build the default memory store
    // when the host didn't inject one. The default is
    // `./memories` (relative to the REPL's cwd) or
    // `$ENVOY_MEMORY_DIR` when set. The store is NOT
    // created (just referenced) — the first `write`
    // call creates the directory on demand. Tests
    // inject a `LocalMemoryStore` rooted at a temp dir.
    const memoryStore: MemoryStore = opts.memoryStore ??
      new LocalMemoryStore({
        memoryRoot: process.env["ENVOY_MEMORY_DIR"] ?? "./memories",
      });
    agentOptions.memoryStore = memoryStore;
    agentOptions.spillStore = wired.spill;

    // Late-bound so child spawn inherits the live parent's permission/sandbox.
    const parentRef: { agent?: Agent } = {};
    // R8.1 — default LocalMeshSubmitter so standalone REPL gets `task`.
    if (!opts.args.noSubagents) {
      const { buildCliLocalMeshSubmitter } = await import(
        "../run/build-local-mesh-submitter.js"
      );
      const { policyFromMode } = await import("../../permissions/policy.js");
      const fallbackMode =
        session.metadata.permissionMode ?? "workspace-write";
      agentOptions.meshSubmitter = buildCliLocalMeshSubmitter({
        model: opts.model,
        cwd,
        skills: environment.skills,
        permissionMode: fallbackMode,
        getPermissionMode: () =>
          parentRef.agent?.getPermissionMode() ?? fallbackMode,
        getSandboxPolicy: () =>
          parentRef.agent?.sandboxPolicy ?? policyFromMode(fallbackMode, cwd),
        ...(agentOptions.tracer !== undefined
          ? { parentTracer: agentOptions.tracer }
          : {}),
        parentSessionId: session.id,
      });
      // DeepSeek-like: wake the parent when a background child settles idle.
      agentOptions.settlementFollowup = true;
    }

    {
      const decision = mergeDecisionConfig(configLayer.decision);
      agentOptions.decisionConfig = decision;
      agentOptions.decisionClient = createDecisionClient(decision);
      if (
        opts.args.provider !== undefined ||
        opts.args.model !== undefined
      ) {
        agentOptions.decisionModelHint = {
          ...(opts.args.provider !== undefined
            ? { provider: opts.args.provider }
            : {}),
          ...(opts.args.model !== undefined ? { model: opts.args.model } : {}),
        };
      }
    }

    {
      const { applyPowerFeatureFlags } = await import("../run/power-flags.js");
      applyPowerFeatureFlags(agentOptions, opts.args, {
        scheduleGoalsPresent: true,
      });
      const { resolveSandboxExecutorFromArgs } = await import(
        "../run/sandbox-executor-flag.js"
      );
      const sandboxExecutor = resolveSandboxExecutorFromArgs(opts.args, cwd);
      if (sandboxExecutor !== undefined) {
        agentOptions.sandboxExecutor = sandboxExecutor;
      }
    }
    {
      const { wireVerifyLayer } = await import("../run/wire-verify-layer.js");
      const verify = wireVerifyLayer({
        tools,
        stateDir: pathModule.join(cwd, ".envoymesh"),
        sessionId: session.id,
        model: opts.model,
        ...(opts.args.provider !== undefined
          ? { workerProvider: opts.args.provider }
          : {}),
      });
      Object.assign(agentOptions, verify.agentOptions);
    }
    const agent = new Agent(agentOptions);
    parentRef.agent = agent;

    // Constrain: PreToolUse asks honor autoRun + --approval (ACP parity).
    // REPL has no interactive askHandler by default → headless deny mapping.
    {
      const { installCliPermissionAskHook } = await import(
        "../run/permission-ask-wiring.js"
      );
      installCliPermissionAskHook(agent, { headlessDenyHandler: true });
    }

    // F17.6: extract the sub-agent registry from the
    // agent's mesh submitter (when one is configured).
    // The host can override via `opts.subagentRegistry`
    // (used by tests). The default is the agent's own
    // submitter's `listSubagents()` (if it implements
    // the optional method). When neither is set, the
    // `/agents` command prints "no sub-agents".
    let subagentRegistry: import("./types.js").SubagentRegistry | undefined =
      opts.subagentRegistry;
    if (!subagentRegistry) {
      const submitter = agent.getMeshSubmitter();
      if (submitter && typeof submitter.listSubagents === "function") {
        const list = submitter.listSubagents.bind(submitter);
        // Continuable children can also be steered. Detected structurally:
        // a submitter without a handle registry lists only.
        const candidate = submitter as Partial<
          import("../../subagent/continuable.js").ContinuableSubmitter
        >;
        const getHandle =
          typeof candidate.getHandle === "function"
            ? candidate.getHandle.bind(submitter)
            : undefined;
        subagentRegistry =
          getHandle === undefined
            ? { list }
            : {
                list,
                send: async (agentId, message) => {
                  const handle = getHandle(agentId);
                  if (handle === undefined) {
                    throw new Error(
                      `no continuable child '${agentId}' (it may have settled)`,
                    );
                  }
                  await handle.send(message);
                },
                interrupt: (agentId, reason) => {
                  getHandle(agentId)?.interrupt(reason);
                },
                output: (agentId) => getHandle(agentId)?.output() ?? "",
              };
      }
    }

    // 3. Same registry ACP publishes. Custom commands first;
    //    built-ins last so they win on a name collision.
    const registry = buildBuiltinRegistry(opts.customCommands);

    // 4. The loop.
    let turns = 0;
    let totalCostUsd = 0;
    // F17.3: `exiting` flag so the dispatcher's "exit" can
    // break out of the loop (rather than `return` from
    // `runRepl`). Returning would skip the `finally` block
    // that writes the history file.
    let exiting = false;
    // F14.1: track the last assistant text so `/copy`
    // can print it. Initialized from `opts.lastResponse`
    // (used by tests for deterministic assertions);
    // the loop overwrites it on every turn.
    let lastResponse: string | undefined = opts.lastResponse;

    // F17.3: history. We maintain our own array (the
    // readline interface's history is per-session and not
    // seedable from disk; persistence is our concern). The
    // history covers all non-blank lines the user types
    // (slash commands included — the user might want to
    // recall `/model foo` later). Blank lines are skipped.
    const historySize = opts.historySize ?? 1000;
    const history: string[] = [];
    const historyPath = resolveHistoryPath(opts.historyPath);
    if (historyPath) {
      const loaded = await loadHistory(historyPath, historySize);
      history.push(...loaded);
    }

    try {
      for await (const rawLine of lineReader) {
        // F17.3: if the previous iteration asked us to
        // exit, break here. We check at the TOP of each
        // iteration because `break` inside the switch
        // below only breaks the switch, not the for-await.
        if (exiting) break;
        const line = rawLine.trim();
        if (line === "") continue; // ignore blank lines

        // F17.3: append to history (dedupe consecutive,
        // like readline's default). Cap at historySize.
        // Skip exit commands (/quit, /exit) — they're noise
        // (the user almost never wants to recall them).
        if (!EXIT_NAMES.has(line)) {
          appendHistory(history, line, historySize);
        }

        // 4a. Slash commands.
        const parsed = parseCommandLine(line);
        if (parsed !== null) {
          const ctx = {
            agent,
            args: opts.args,
            stdout: out,
            stderr: err,
            turns,
            totalCostUsd,
            registry,
            ...(opts.scoreboard ? { scoreboard: opts.scoreboard } : {}),
            ...(opts.verifierRules ? { verifierRules: opts.verifierRules } : {}),
            ...(profileLoader ? { profileLoader } : {}),
            ...(subagentRegistry ? { subagentRegistry } : {}),
            ...(lastResponse !== undefined ? { lastResponse } : {}),
            ...(opts.reviewDiff ? { reviewDiff: opts.reviewDiff } : {}),
            ...(memoryStore ? { memoryStore } : {}),
          };
          const result = await dispatchCommand(registry, parsed.name, parsed.args, ctx);
          switch (result.kind) {
            case "ok":
              continue;
            case "exit":
              // Clean exit. Set the flag + continue so we
              // re-check `exiting` at the top of the loop
              // and break out (without falling through to
              // the non-slash block below).
              exiting = true;
              continue;
            case "unknown":
              err.write(
                `unknown command: ${result.name}\n` +
                  `type /help for a list of commands\n`,
              );
              continue;
            case "error":
              err.write(`error: ${result.message}\n`);
              continue;
          }
        }

        // 4b. Non-slash input → send to the agent as a new turn.
        //     The session is shared, so each turn appends to
        //     the same transcript.
        try {
          // Wave 3 — claim due schedules into the inbox before the turn.
          agent.tickSchedules();
          const { withSigintAbort } = await import("../run/wire-sigint-abort.js");
          const result = await withSigintAbort(agent, () => agent.run(line));
          const text = result.content
            .filter((b): b is Extract<typeof b, { type: "text" }> => b.type === "text")
            .map((b) => b.text)
            .join("\n");
          // F14.1: track the last assistant text so the
          // `/copy` command can print it. Empty text is
          // a valid response (the model returned a tool
          // call only); we still set it to "" so the
          // user gets a clear "no text" message from
          // /copy rather than a stale previous response.
          lastResponse = text;
          if (!opts.args.quiet) {
            out.write(text + "\n");
          }
          turns++;
          totalCostUsd += result.metrics.costUsd;
        } catch (caught) {
          // Don't kill the REPL on a single turn's failure.
          // Print the error and let the user try again.
          err.write(`error: ${(caught as Error).message}\n`);
        }
      }
    } finally {
      lineReader.close();
      // Session-end memory consolidation (opt-out: /memory off or
      // ENVOY_MEMORY_CONSOLIDATE=0). Best-effort before closing the lease.
      try {
        const { maybeConsolidateSessionMemories } = await import(
          "../../memories/session-end.js"
        );
        await maybeConsolidateSessionMemories(agent);
      } catch {
        // ignore — exit path must stay reliable
      }
      // Spill lifecycle: drop this session's spilled tool output.
      try {
        if (agent.spillStore !== undefined) {
          await agent.spillStore.purgeOwner(agent.getSessionId());
        }
      } catch {
        // ignore
      }
      // Flush persisted-session writes AND release the write lease. A
      // failure here means the transcript on disk is INCOMPLETE — reporting
      // it is the whole point (silently swallowing it is how a user
      // discovers at `--resume` that hours of work are missing).
      //
      // `close()` rather than `flush()`: flush alone leaves the exclusive
      // write lease held, so the next process to `--resume` this session
      // fails with `SessionFileBusyError` until the stale-PID reclaim
      // heuristic fires. `close()` flushes and releases.
      try {
        if (session.close !== undefined) await session.close();
        else await session.flush();
      } catch (flushErr) {
        err.write(
          `warning: session transcript may be incomplete on disk: ${(flushErr as Error).message}\n`,
        );
      }
      // F17.3: save history on exit. Errors here are silent
      // (the user is closing the REPL; we don't want a
      // history-write error to surface as a confusing
      // "error: ..." right at exit).
      if (historyPath) {
        await saveHistory(historyPath, history).catch(() => undefined);
      }
      // Phase A / Item 5: unregister the REPL stdin
      // provider. The service itself is GC'd with the
      // agent. Errors here are silent (we're at exit;
      // a provider-disposal failure is not actionable).
      disposeUserQuestionsProvider();
      if (wired.cordisDispose !== undefined) {
        await wired.cordisDispose().catch(() => undefined);
      }
      await environment.dispose().catch(() => undefined);
      const { closeAllBrowserToolSessions } = await import(
        "../../tools/builtin/browser/index.js"
      );
      await closeAllBrowserToolSessions().catch(() => undefined);
      if (mcpWire !== undefined) {
        await mcpWire.dispose().catch(() => undefined);
      }
    }

    return { exitCode: 0, turns, totalCostUsd, sessionId: agent.getSessionId() };
  } catch (startupErr) {
    // Startup threw after the session was acquired. The loop's own
    // `finally` never ran, so the exclusive write lease is still held —
    // leaving it would lock out the next `--resume` of this session
    // until the stale-PID reclaim heuristic fires.
    if (session.close !== undefined) {
      await session.close().catch(() => undefined);
    }
    throw startupErr;
  }
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

/**
 * Create a `LineReader` backed by `node:readline` on stdin. The
 * `for await` loop calls `rl.prompt()` between lines so the user
 * sees the prompt for each turn.
 *
 * **Why not `readline/promises`'s `rl.question()`?** the promise
 * API doesn't expose the readline stream's lifecycle cleanly; the
 * event-based iterator + `setPrompt` is the canonical pattern.
 */
function createReadlineLineReader(prompt: string): LineReader {
  const rl = readline.createInterface({
    input: stdin,
    output: stdout,
    terminal: true,
  });
  rl.setPrompt(prompt);
  rl.prompt();

  const reader: LineReader = {
    [Symbol.asyncIterator](): AsyncIterator<string> {
      return this;
    },
    async next(): Promise<IteratorResult<string>> {
      // Use a once-style wrapper around the 'line' / 'close' events.
      // Each `next()` call waits for exactly one line.
      return new Promise((resolve) => {
        const onLine = (line: string) => {
          cleanup();
          // Re-show the prompt for the next readline.
          rl.prompt();
          resolve({ value: line, done: false });
        };
        const onClose = () => {
          cleanup();
          resolve({ value: undefined as unknown as string, done: true });
        };
        const cleanup = () => {
          rl.removeListener("line", onLine);
          rl.removeListener("close", onClose);
        };
        rl.once("line", onLine);
        rl.once("close", onClose);
      });
    },
    close() {
      rl.close();
    },
  };
  return reader;
}

/**
 * Build a fresh `Session` for the REPL. The session id is what
 * gets returned in `ReplResult.sessionId` so the caller can
 * correlate.
 *
 * The permission mode honors `--sandbox` (default read-only,
 * per design invariant #1). v0 hardcoded workspace-write here,
 * which ignored `envoy --repl --sandbox read-only`.
 */
function newSession(opts: {
  cwd: string;
  sandbox: NonNullable<SessionMetadata["permissionMode"]>;
}): Session {
  const meta: SessionMetadata = {
    cwd: opts.cwd,
    permissionMode: opts.sandbox,
    startedAt: new Date().toISOString(),
    title: "repl",
  };
  return new InMemorySession(newSessionId(), meta);
}

// ---------------------------------------------------------------------------
// F17.3: history persistence
// ---------------------------------------------------------------------------

/** The default XDG state home path for envoy-harness. */
function defaultHistoryPath(): string {
  const env = process.env["ENVOY_HARNESS_HISTORY"];
  if (env && env.length > 0) return env;
  return pathModule.join(resolveWritableEnvoyStateRoot(), "history");
}

/**
 * Resolve the history path. Returns `null` when history
 * persistence is disabled (`historyPath: ""` in
 * `ReplOptions`).
 */
function resolveHistoryPath(option: string | undefined): string | null {
  if (option === "") return null; // explicitly disabled
  if (option !== undefined) return option;
  return defaultHistoryPath();
}

/**
 * Load the history file. Returns the lines (most recent
 * `maxLines` lines; older lines are dropped on load).
 *
 * **Returns `[]` when the file doesn't exist** (first run).
 * **Returns `[]` on read error** (don't block the REPL on
 * a corrupt history file).
 */
async function loadHistory(path: string, maxLines: number): Promise<string[]> {
  try {
    const content = await fs.readFile(path, "utf-8");
    const lines = content.split("\n").filter((l) => l.length > 0);
    // Keep the most recent maxLines lines.
    return lines.slice(-maxLines);
  } catch {
    return [];
  }
}

/**
 * Save the history file. Writes the lines (one per row,
 * trailing newline). Overwrites the file. Creates the
 * parent directory if it doesn't exist.
 *
 * **Silent on error** (the user is closing the REPL; a
 * write failure is not actionable here).
 */
async function saveHistory(path: string, history: ReadonlyArray<string>): Promise<void> {
  // mkdir-p the parent so a fresh-install write doesn't
  // fail with ENOENT.
  await fs.mkdir(pathModule.dirname(path), { recursive: true });
  await fs.writeFile(path, history.join("\n") + "\n", "utf-8");
}

/**
 * Append a line to the history. Dedupes consecutive
 * duplicates (matches readline's default behavior) and
 * caps at `maxLines` (FIFO).
 */
function appendHistory(
  history: string[],
  line: string,
  maxLines: number,
): void {
  // Skip blank lines (already filtered by the loop, but
  // defensive).
  if (line === "") return;
  // Dedupe consecutive.
  const last = history[history.length - 1];
  if (last === line) return;
  history.push(line);
  // Cap (FIFO).
  while (history.length > maxLines) {
    history.shift();
  }
}

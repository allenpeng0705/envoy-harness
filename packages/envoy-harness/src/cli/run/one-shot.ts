/**
 * The `run` subcommand (default; one-shot) handler.
 * Extracted in T3.2 from `cli/run.ts` so each
 * subcommand has its own file.
 *
 * The flow:
 * 1. Resolve the prompt (positional, `-` for
 *    stdin, or a path).
 * 2. Resolve the model (programmatic or
 *    `--provider + env`).
 * 3. Load the user config (TOML; CLI > config
 *    > default per design §20.1).
 * 4. Build the agent (sandbox policy from CLI
 *    + plan + config; tools; hooks; tracer;
 *    ask handler).
 * 5. Run the loop.
 * 6. Flush the session (so the JSONL write chain
 *    drains before the CLI returns).
 * 7. Print the result.
 */
import {
  Agent,
  ConfigLoadError,
  EXIT_USAGE,
  HookRegistry,
  LocalMemoryStore,
  createDecisionClient,
  loadConfigStack,
  loadConfigWithImport,
  mergeDecisionConfig,
  ToolRegistry,
  type ConfigLayer,
  type Session,
  type SessionMetadata,
  DEFAULT_RETRY_POLICY,
  buildAgentSystemPrompt,
  fireSessionEnd,
  projectConfigWarning,
  systemPromptOptionsFromConfig,
} from "../../index.js";
import { policyFromMode } from "../../permissions/policy.js";
import * as path from "node:path";
import { resolveSession } from "../../session/resolve.js";
import type { ParsedArgs } from "../argv.js";
import { CliError } from "./errors.js";
import {
  DEFAULT_MAX_COST_USD,
  defaultAskHandler,
  defaultSessionDir,
  resolveModel,
  resolvePrompt,
} from "./helpers.js";
import type { RunOptions, RunResult } from "./types.js";

export async function runAgent(
  parsed: Extract<ParsedArgs, { subcommand: "run" }>,
  options: RunOptions,
  stdout: NodeJS.WritableStream,
  stderr: NodeJS.WritableStream,
): Promise<RunResult> {
  void stderr; // reserved for future use (e.g. verbose log)
  // 1. Resolve the prompt.
  const prompt = await resolvePrompt(parsed);
  if (prompt === null) {
    throw new CliError(
      "no prompt provided (pass it as an argument)",
      EXIT_USAGE,
    );
  }

  // 2. Resolve the model. F7.5: when no model is injected
  //    via RunOptions, dispatch from --provider + env vars.
  //    This makes the bin script usable end-to-end (no
  //    need to wire a default adapter in user code).
  const model = resolveModel(parsed, options);

  // 2.5. T2.2: load the user config (TOML). CLI flags
  //      win over the file; the file wins over the agent's
  //      built-in defaults (design §20.1 layer composition).
  //      Missing file → empty config (silent). Malformed file
  //      → throws ConfigLoadError (caught below as a usage error).
  //
  //      Phase B / Item 15.1: `--import-config <path> --from <format>`
  //      adds an imported layer (e.g. codex's config.toml).
  //      Imported values win over the native config; CLI flags
  //      win over both (enforced below by the `??` chain).
  //
  //      Validation: the two flags must appear together. Passing
  //      one without the other is a usage error (the user almost
  //      certainly forgot the companion flag).
  if (
    (parsed.importConfig === undefined) !==
    (parsed.importFrom === undefined)
  ) {
    throw new CliError(
      "--import-config and --from must be passed together",
      EXIT_USAGE,
    );
  }
  let configLayer: ConfigLayer = {};
  let importWarningSummary: string | undefined;
  if (parsed.importConfig !== undefined) {
    // The user explicitly asked to import a file. Surface
    // ALL errors (no ENOENT silencing here — they want THIS
    // file, and a missing file is a clear mistake).
    // `parsed.importFrom` is guaranteed defined here (the
    // XOR check above enforces it), so the conditional
    // spread is just to satisfy `exactOptionalPropertyTypes`.
    const result = await loadConfigWithImport({
      ...(parsed.config !== undefined ? { filePath: parsed.config } : {}),
      importPath: parsed.importConfig,
      ...(parsed.importFrom !== undefined ? { importFrom: parsed.importFrom } : {}),
    });
    configLayer = result.layer;
    if (result.importResult !== undefined && result.importResult.warnings.length > 0) {
      const warnings = result.importResult.warnings;
      const n = warnings.length;
      importWarningSummary =
        `import: ${n} codex key${n === 1 ? "" : "s"} not mapped ` +
        (parsed.verbose
          ? `(${warnings.map((w: { key: string }) => w.key).join(", ")})`
          : "(use --verbose to list)");
      if (parsed.verbose) {
        // Print the full list to stderr too (one per line) for
        // the user who runs --verbose and wants to grep.
        for (const w of warnings) {
          stderr.write(`  imported warning: ${w.key} — ${w.reason}\n`);
        }
      }
    }
  } else {
    // Config stack: dist → user → project `.envoy/config.toml`.
    try {
      const cwd = parsed.cwd ?? options.cwd ?? process.cwd();
      const overrides: import("../../config/schema.js").ConfigLayer = {};
      if (parsed.configPatch !== undefined) {
        const { parseConfigPatchFragment } = await import("./config-patch.js");
        Object.assign(overrides, parseConfigPatchFragment(parsed.configPatch));
      }
      const { layer, ignoredProjectKeys } = await loadConfigStack({
        cwd,
        ...(parsed.config !== undefined ? { filePath: parsed.config } : {}),
        ...(Object.keys(overrides).length > 0 ? { overrides } : {}),
      });
      configLayer = layer;
      // SECURITY: the project layer is repository-controlled. Never
      // silently drop its attempt to lift the sandbox, register hooks,
      // or spawn servers — tell the user what was ignored and how to
      // opt in.
      if (ignoredProjectKeys.length > 0 && !parsed.quiet) {
        stderr.write(
          `${projectConfigWarning(
            path.join(cwd, ".envoy", "config.toml"),
            ignoredProjectKeys,
          )}\n`,
        );
      }
    } catch (err) {
      if (
        !(err instanceof ConfigLoadError) ||
        !/ENOENT/.test(String(err.cause))
      ) {
        throw err;
      }
    }
  }
  // `--config-patch` / `--profile` apply after both import and stack
  // loads so they win as highest file-layer overrides.
  if (parsed.importConfig !== undefined && parsed.configPatch !== undefined) {
    const { parseConfigPatchFragment } = await import("./config-patch.js");
    configLayer = {
      ...configLayer,
      ...parseConfigPatchFragment(parsed.configPatch),
    };
  }
  if (parsed.profile !== undefined) {
    const { createConfigProfileLoader, profileAsOverrides } = await import(
      "./profile-loader.js"
    );
    const loader = createConfigProfileLoader(configLayer);
    const profile = loader.get(parsed.profile);
    // ReplProfileLoader.get returns null for unknown names.
    if (profile === null) {
      throw new CliError(
        `unknown --profile: ${parsed.profile}`,
        EXIT_USAGE,
      );
    }
    configLayer = { ...configLayer, ...profileAsOverrides(profile) };
  }
  // Surface the import-warning summary (one line) so the user
  // sees it even without --verbose. We do this BEFORE the agent
  // runs so the user doesn't miss it.
  if (importWarningSummary !== undefined) {
    stderr.write(`${importWarningSummary}\n`);
  }
  if (parsed.verbose) {
    const { collectStartupReport, formatStartupReport } = await import(
      "./startup-report.js"
    );
    const report = await collectStartupReport({
      cwd: parsed.cwd ?? options.cwd ?? process.cwd(),
      ...(parsed.config !== undefined ? { config: parsed.config } : {}),
      ...(parsed.sessionDir !== undefined
        ? { sessionDir: parsed.sessionDir }
        : {}),
      ...(parsed.sandboxExecutor !== undefined
        ? { sandboxExecutor: parsed.sandboxExecutor }
        : {}),
    });
    stderr.write(`${formatStartupReport(report)}\n`);
  }

  // 3. Build the agent.
  let cwd = parsed.cwd ?? options.cwd ?? process.cwd();
  // F-fix: `--plan` forces a read-only session (plan mode is
  // read + think, no writes) regardless of `--sandbox`.
  // T2.2: the config file's `permissionMode` is the next
  // fallback (CLI > config > "read-only" default).
  const configMode = configLayer.permissionMode;
  const effectiveMode: SessionMetadata["permissionMode"] = parsed.plan
    ? "read-only"
    : parsed.sandbox ?? configMode ?? "read-only";
  const meta: SessionMetadata = {
    cwd,
    ...(effectiveMode !== undefined ? { permissionMode: effectiveMode } : {}),
    startedAt: new Date().toISOString(),
    title: prompt.slice(0, 60),
    ...(parsed.plan === true
      ? {
          collaborationMode: {
            kind: "plan" as const,
            updatedAt: new Date().toISOString(),
          },
        }
      : {}),
  };

  // F14.1: resolve the session. Three modes:
  //   1. `--resume <id>`  → load from disk, pass to Agent.
  //   2. `--fork <id>`    → load from disk, copy messages to
  //                         a NEW session (fresh id), persist.
  //   3. `--persist`      → create a new persisted session.
  //   4. (none of the above) → in-memory session (current behavior).
  const session: Session = await resolveSession(
    parsed,
    meta,
    defaultSessionDir(parsed),
    stderr,
  );
  // F-fix: the session's recorded cwd wins (matches the REPL's
  // `--repl --resume` behavior). For fresh in-memory / --persist
  // sessions this is the same cwd we just built; for --resume it
  // restores the directory the session was created in.
  cwd = session.metadata.cwd;
  // Resume/fork: saved permissionMode wins unless `--sandbox` was explicit
  // (or `--plan` forced read-only). Launch config defaults must not clobber.
  const sessionMode =
    parsed.plan === true
      ? ("read-only" as const)
      : parsed.sandbox !== undefined
        ? parsed.sandbox
        : (session.metadata.permissionMode ?? effectiveMode ?? "read-only");

  if (parsed.permissionPreset !== undefined) {
    configLayer = {
      ...configLayer,
      permissionPreset: parsed.permissionPreset,
    };
  }
  const tools = new ToolRegistry();
  const { wireDefaultTools } = await import("./wire-default-tools.js");
  const approvalForRuntime =
    configLayer.askForApproval ??
    (parsed.approval !== undefined
      ? (parsed.approval as
          | "unless-trusted"
          | "on-request"
          | "granular"
          | "never")
      : undefined);
  const wired = await wireDefaultTools({
    tools,
    cwd,
    configLayer,
    runtimeDefaults: {
      permissionMode: sessionMode,
      ...(approvalForRuntime !== undefined
        ? { askForApproval: approvalForRuntime }
        : {}),
    },
    sessionDir: defaultSessionDir(parsed),
    ...(options.skills !== undefined ? { skills: options.skills } : {}),
  });
  const environment = wired.environment;
  const mcpWire = wired.mcpWire;
  const jobRegistry = wired.jobRegistry;
  const hooks = options.hooks ?? new HookRegistry();

  // Build the sandbox executor from CLI flags (opt-in).
  // `--sandbox-executor landlock` / `seatbelt` activates a
  // kernel-level executor; absence (or `none`) keeps the
  // default noop. RunOptions.sandboxExecutor wins if set.
  let sandboxExecutor: import("../../index.js").SandboxExecutor | undefined =
    options.sandboxExecutor;
  if (sandboxExecutor === undefined) {
    const { resolveSandboxExecutorFromArgs } = await import(
      "./sandbox-executor-flag.js"
    );
    sandboxExecutor = resolveSandboxExecutorFromArgs(parsed, cwd);
  }

  const agentOptions: ConstructorParameters<typeof Agent>[0] = {
    model,
    tools,
    session,
    hooks,
    cwd,
    jobRegistry: jobRegistry,
    terminalService: environment.terminals,
    ...(mcpWire !== undefined ? { mcpClients: mcpWire.registry } : {}),
    ...(sandboxExecutor !== undefined ? { sandboxExecutor } : {}),
  };
  const { applyPowerFeatureFlags } = await import("./power-flags.js");
  applyPowerFeatureFlags(agentOptions, parsed);
  // Tools layer: deferred MCP / web_* need tool_search on CLI hosts.
  if (agentOptions.enableToolSearch !== false) {
    agentOptions.enableToolSearch = true;
  }
  if (parsed.maxTurns !== undefined) {
    agentOptions.maxIterations = parsed.maxTurns;
  }
  // Transient-failure retry policy from config.toml. Without this the
  // policy was only reachable from embedding hosts, so a CLI user could
  // not tune (or disable) retrying.
  if (configLayer.retry !== undefined) {
    agentOptions.retryPolicy = {
      ...DEFAULT_RETRY_POLICY,
      ...(configLayer.retry.maxRetries !== undefined
        ? { maxRetries: configLayer.retry.maxRetries }
        : {}),
      ...(configLayer.retry.initialDelayMs !== undefined
        ? { initialDelayMs: configLayer.retry.initialDelayMs }
        : {}),
      ...(configLayer.retry.maxDelayMs !== undefined
        ? { maxDelayMs: configLayer.retry.maxDelayMs }
        : {}),
      ...(configLayer.retry.jitterRatio !== undefined
        ? { jitterRatio: configLayer.retry.jitterRatio }
        : {}),
    };
    if (agentOptions.retryPolicy.initialDelayMs > agentOptions.retryPolicy.maxDelayMs) {
      throw new CliError(
        `config: retry.initialDelayMs (${agentOptions.retryPolicy.initialDelayMs}) ` +
          `must be <= retry.maxDelayMs (${agentOptions.retryPolicy.maxDelayMs})`,
        EXIT_USAGE,
      );
    }
  }
  if (parsed.maxCostUsd !== undefined) {
    agentOptions.maxCostUsd = parsed.maxCostUsd;
  } else {
    // F-fix: the CLI help promises a default $5.00 ceiling;
    // apply it (the library's Agent itself stays uncapped).
    agentOptions.maxCostUsd = DEFAULT_MAX_COST_USD;
  }
  if (parsed.approval !== undefined) {
    agentOptions.approval = parsed.approval as
      | "unless-trusted"
      | "on-request"
      | "granular"
      | "never";
  }
  // Phase G — wire the system-prompt assembly (AGENTS.md discovery +
  // optional plan mode + terminal guidance) instead of a flat string.
  agentOptions.systemPrompt = await buildAgentSystemPrompt({
    cwd,
    plan: parsed.plan === true,
    ...systemPromptOptionsFromConfig(configLayer),
    permissionMode: sessionMode,
    // Parallel sub-agent coaching only when the host will wire meshSubmitter.
    taskGuidance: parsed.noSubagents !== true,
    ...(configLayer.askForApproval !== undefined
      ? { askForApproval: configLayer.askForApproval }
      : parsed.approval !== undefined
        ? {
            askForApproval: parsed.approval as
              | "unless-trusted"
              | "on-request"
              | "granular"
              | "never",
          }
        : {}),
  });
  agentOptions.memoryStore = new LocalMemoryStore({
    memoryRoot:
      process.env["ENVOY_MEMORY_DIR"] ?? path.join(cwd, "memories"),
  });
  agentOptions.spillStore = wired.spill;
  agentOptions.skills = environment.skills;
  if (configLayer.shellEnvironmentPolicy !== undefined) {
    agentOptions.shellEnvironmentPolicy = configLayer.shellEnvironmentPolicy;
  }
  if (configLayer.askForApproval !== undefined) {
    agentOptions.approval = configLayer.askForApproval;
  } else if (parsed.approval !== undefined) {
    agentOptions.approval = parsed.approval as
      | "unless-trusted"
      | "on-request"
      | "granular"
      | "never";
  }
  agentOptions.sandboxPolicy = wired.sandboxPolicy;
  // CLI hosts opt into credential-path denials under writable roots.
  agentOptions.protectCredentialFiles = true;
  if (wired.autoRun !== undefined) {
    agentOptions.autoRun = wired.autoRun;
  }
  if (wired.permissionPreset !== undefined) {
    agentOptions.permissionPreset = wired.permissionPreset;
  }
  if (options.askHandler) {
    agentOptions.askHandler = options.askHandler;
  } else {
    // F9.1 default: log to stderr + deny. The host (Tauri,
    // web, etc.) injects a real UI handler via RunOptions.
    agentOptions.askHandler = defaultAskHandler;
  }
  if (parsed.autoCompactThresholdTokens !== undefined) {
    agentOptions.autoCompactThresholdTokens =
      parsed.autoCompactThresholdTokens;
  }
  if (parsed.autoCompactKeepTokens !== undefined) {
    agentOptions.autoCompactKeepTokens = parsed.autoCompactKeepTokens;
  }
  // F9.4 + §16: --json / --verbose / --trace-file compose a Tracer.
  const { composeCliTracer } = await import("./trace-wiring.js");
  const composed = composeCliTracer({
    json: parsed.json === true,
    verbose: parsed.verbose === true,
    ...(parsed.traceFile !== undefined ? { traceFile: parsed.traceFile } : {}),
    stdout,
    stderr,
    ...(options.tracer !== undefined ? { injected: options.tracer } : {}),
    onDropped: (err) => {
      stderr.write(
        `[envoy-harness] trace-file write failed: ${err instanceof Error ? err.message : String(err)}\n`,
      );
    },
  });
  agentOptions.tracer = composed.tracer;
  const telemetryFlush = composed.telemetry?.flush?.bind(composed.telemetry);
  // Late-bound so child spawn inherits the live parent's permission/sandbox.
  const parentRef: { agent?: Agent } = {};
  // R8.1 — default LocalMeshSubmitter so standalone CLI gets `task`.
  if (!parsed.noSubagents) {
    const { buildCliLocalMeshSubmitter } = await import(
      "./build-local-mesh-submitter.js"
    );
    const fallbackMode = effectiveMode ?? "workspace-write";
    agentOptions.meshSubmitter = buildCliLocalMeshSubmitter({
      model,
      cwd,
      skills: environment.skills,
      permissionMode: fallbackMode,
      getPermissionMode: () =>
        parentRef.agent?.getPermissionMode() ?? fallbackMode,
      getSandboxPolicy: () =>
        parentRef.agent?.sandboxPolicy ??
        policyFromMode(fallbackMode, cwd),
      ...(agentOptions.tracer !== undefined
        ? { parentTracer: agentOptions.tracer }
        : {}),
      parentSessionId: session.id,
    });
    // Do NOT enable settlementFollowup here: after the primary run returns
    // the CLI tears down the session/process. An idle wake would race that
    // teardown. Mid-turn flush still delivers notices during the run;
    // REPL/ACP enable settlementFollowup for long-lived sessions.
  }
  {
    const decision = mergeDecisionConfig(configLayer.decision);
    agentOptions.decisionConfig = decision;
    agentOptions.decisionClient = createDecisionClient(decision);
    if (parsed.provider !== undefined || parsed.model !== undefined) {
      agentOptions.decisionModelHint = {
        ...(parsed.provider !== undefined ? { provider: parsed.provider } : {}),
        ...(parsed.model !== undefined ? { model: parsed.model } : {}),
      };
    }
  }
  {
    const { wireVerifyLayer } = await import("./wire-verify-layer.js");
    const verify = wireVerifyLayer({
      tools,
      stateDir: path.join(cwd, ".envoymesh"),
      sessionId: session.id,
      model,
      ...(parsed.provider !== undefined
        ? { workerProvider: parsed.provider }
        : {}),
    });
    Object.assign(agentOptions, verify.agentOptions);
  }
  const agent = new Agent(agentOptions);
  // Constrain: wire PreToolUse asks (ACP parity). Headless defaultAskHandler
  // denies asks — use safe-only mapping for on-request so reads still run.
  {
    const { installCliPermissionAskHook } = await import(
      "./permission-ask-wiring.js"
    );
    installCliPermissionAskHook(agent, {
      headlessDenyHandler: options.askHandler === undefined,
    });
  }
  parentRef.agent = agent;

  // Register config hooks before the first `agent.run()` so Setup /
  // SessionStart (fired inside the run loop) see them.
  if (configLayer.hooks !== undefined && configLayer.hooks.length > 0) {
    const { registerHooksFromConfig } = await import(
      "../../hooks/register-from-config.js"
    );
    registerHooksFromConfig(agent.hooks, configLayer.hooks);
  }

  // Phase B / Item 3.1: load + register plugins. The
  // host (the runner) is the wire-up: it builds a
  // `CapabilityContext` from the agent's already-
  // constructed sub-registries + cwd, then registers
  // each plugin on a `PluginRegistry`. The agent
  // doesn't need to know about plugins for chunk 3.1;
  // the registry is held by the runner (or passed to
  // the agent via `options.plugins` for future chunks
  // that need it for `/plugins` listing / sub-agent
  // inheritance).
  //
  // Phase B / Item 3.3: per-plugin configs from
  // `--plugin-config <name>.<key>=<value>`. The
  // runner merges every entry into a
  // `Map<name, Record<string, unknown>>` and passes
  // the right config to each plugin's
  // `register(module, config, ctx)`. Plugins without
  // a matching `--plugin-config` entry get `{}`.
  if (parsed.plugins.length > 0) {
    const {
      PluginRegistry,
      loadPlugin,
      mergePluginConfigs,
      PluginConfigError,
      PluginLoadError,
      resolvePluginAllowList,
      isAllowedPlugin,
      validatePluginConfig,
    } = await import("../../plugins/index.js");
    // Build the resolved allow-list (built-in samples ∪
    // `config.plugins.allow`). This is the security gate
    // for the loader: every `--plugin` entry is checked
    // against this set. The runner builds it once per
    // invocation and threads it through every loadPlugin
    // call.
    const allowList = resolvePluginAllowList({
      ...(configLayer.plugins?.allow !== undefined
        ? { configured: configLayer.plugins.allow }
        : {}),
    });
    const registry = new PluginRegistry();
    const pluginLogger = {
      info: (msg: string) => stderr.write(`[plugin] ${msg}\n`),
      warn: (msg: string) => stderr.write(`[plugin] warn: ${msg}\n`),
      error: (msg: string) => stderr.write(`[plugin] error: ${msg}\n`),
    };
    // The plugin's `CapabilityContext` exposes the same
    // `hooks` + `tools` registries the agent uses.
    // Plugins register hooks / tools on these
    // registries; the agent picks them up.
    const pluginCtx = {
      cwd: agent.cwd,
      hooks: agent.hooks,
      tools: agent.tools,
      logger: pluginLogger,
      jobs: environment.jobs,
      web: environment.web,
      terminals: environment.terminals,
      credentials: environment.credentials,
    };
    // Build the per-plugin config map once (the
    // merge is pure). Plugins with no `--plugin-config`
    // entries get `{}` (the merge returns an empty
    // map, and the `get(name) ?? {}` below supplies
    // the default).
    const configByPlugin = mergePluginConfigs(parsed.pluginConfigs);
    for (const modulePath of parsed.plugins) {
      // Quick allow-list check (the loader also
      // checks; this just gives the user a friendlier
      // error before the async import kicks in).
      if (!isAllowedPlugin(modulePath, allowList)) {
        throw new CliError(
          `plugin not in allow-list: ${modulePath} ` +
            `(add it to config.plugins.allow in your TOML config)`,
          EXIT_USAGE,
        );
      }
      let loaded;
      try {
        loaded = await loadPlugin({ modulePath, allowList });
      } catch (err) {
        if (err instanceof PluginLoadError) {
          throw new CliError(err.message, EXIT_USAGE);
        }
        throw err;
      }
      // v0: pass the per-plugin config (or `{}` if
      // the user didn't supply any for this plugin).
      // Chunk 3.4: validate the config against the
      // plugin's `configSchema` (when present) BEFORE
      // calling `apply`. A bad config throws
      // `PluginConfigError`; we convert to
      // `CliError(EXIT_USAGE)` so the user sees a
      // clear "config is invalid" message.
      const rawConfig = configByPlugin.get(modulePath) ?? {};
      let config: unknown = rawConfig;
      try {
        config = validatePluginConfig(loaded.module, rawConfig);
      } catch (err) {
        if (err instanceof PluginConfigError) {
          throw new CliError(err.message, EXIT_USAGE);
        }
        throw err;
      }
      registry.register(loaded.module, config, pluginCtx);
    }
    // The registry is held by the runner for the
    // agent's lifetime. We don't dispose at the
    // end (the process is exiting anyway).
    void registry;
  }

  // R8.2 — peers parity with ACP (connect cluster for --peers / ENVOY_PEERS).
  const { wireCliPeers } = await import("./wire-cli-peers.js");
  const disposePeers = await wireCliPeers({ parsed, configLayer, stderr });

  try {
    // 4. Run the loop (SIGINT → agent.abort, same idea as ACP cancel).
    const { withSigintAbort } = await import("./wire-sigint-abort.js");
    const result = await withSigintAbort(agent, () => agent.run(prompt));

    // F-fix: make sure the transcript is durable before the CLI
    // returns (PersistedSession's appends are fire-and-forget).
    await session.flush();
    if (telemetryFlush !== undefined) {
      await telemetryFlush().catch(() => undefined);
    }

    // 5. Print the result.
    const text = result.content
      .filter((b): b is Extract<typeof b, { type: "text" }> => b.type === "text")
      .map((b) => b.text)
      .join("\n");
    if (!parsed.quiet) {
      stdout.write(text + "\n");
    }

    await environment.dispose().catch(() => undefined);
    if (wired.cordisDispose !== undefined) {
      await wired.cordisDispose().catch(() => undefined);
    }
    if (mcpWire !== undefined) {
      await mcpWire.dispose().catch(() => undefined);
    }

    return {
      subcommand: "run",
      content: text,
      stopReason: result.stopReason,
      sessionId: session.id,
      iterations: result.iterations,
      toolCalls: result.toolCalls,
    };
  } finally {
    // Session-end memory consolidation (opt-out via /memory off or
    // ENVOY_MEMORY_CONSOLIDATE=0). Best-effort; never blocks exit.
    const { maybeConsolidateSessionMemories } = await import(
      "../../memories/session-end.js"
    );
    await maybeConsolidateSessionMemories(agent).catch(() => undefined);
    if (agent.spillStore !== undefined) {
      await agent.spillStore
        .purgeOwner(agent.getSessionId())
        .catch(() => undefined);
    }
    // `SessionEnd` is an observer: fire it on every exit path (success,
    // error, or abort) so a hook can archive or report on the session.
    await fireSessionEnd(agent.hooks, {
      sessionId: session.id,
      reason: "exit",
      messages: session.messages.length,
    }).catch(() => undefined);
    const { closeAllBrowserToolSessions } = await import(
      "../../tools/builtin/browser/index.js"
    );
    await closeAllBrowserToolSessions().catch(() => undefined);
    await disposePeers().catch(() => undefined);
    // Release the exclusive write lease on EVERY exit path — including a
    // throw out of `agent.run`. Flushing alone leaves `PersistedSession`'s
    // lease held, so the next process to open the file fails with
    // `SessionFileBusyError` until the stale-PID reclaim heuristic fires.
    // `close()` flushes and releases; never let it mask the real error.
    if (session.close !== undefined) {
      await session.close().catch(() => undefined);
    }
  }
}

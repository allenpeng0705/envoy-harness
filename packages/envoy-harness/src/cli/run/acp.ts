/**
 * Phase E / G — `--acp` stdio server dispatch.
 *
 * Serves the ACP dialect on stdin/stdout with Content-Length
 * JSON-RPC framing. Hosts (TUI, EnvoyMesh Tauri) attach as
 * clients; stdout is reserved for frames (status → stderr).
 */

import type { Readable, Writable } from "node:stream";
import * as path from "node:path";

import {
  Agent,
  attachAcpServer,
  buildAgentSystemPrompt,
  createAgentSessionBackend,
  createFakeSessionBackend,
  createFileWorkspaceRegistry,
  defaultWorkspacesFilePath,
  workspaceRootsFromEnv,
  HookRegistry,
  InMemorySession,
  JsonRpcConnection,
  LocalMemoryStore,
  SessionStore,
  ToolRegistry,
  type ModelAdapter,
  loadConfigStack,
  mergeDecisionConfig,
  resolveAgentRuntimeConfig,
  systemPromptOptionsFromConfig,
  type ProtocolSessionBackend,
  VERSION,
} from "../../index.js";
import type { ParsedArgs } from "../argv.js";
import { CliError } from "./errors.js";
import { makeEmptyRunResult, resolveModel, defaultSessionDir } from "./helpers.js";
import { EXIT_USAGE, type RunOptions, type RunResult } from "./types.js";
import { mergeClusterSeams, wirePeerCluster } from "../../peers/wire-cluster.js";
import { buildCliLocalMeshSubmitter } from "./build-local-mesh-submitter.js";
import { applyPowerFeatureFlags } from "./power-flags.js";
import { wireVerifyLayer } from "./wire-verify-layer.js";
import { resolveSandboxExecutorFromArgs } from "./sandbox-executor-flag.js";

/** Per-phase model-call budget when `--max-turns` is unset (matches REPL). */
export const ACP_DEFAULT_MAX_ITERATIONS = 200;
/** Extra phases after budget exhaustion so large ACP tasks can finish. */
export const ACP_DEFAULT_MAX_CONTINUATION_PHASES = 3;

/**
 * Run until the JSON-RPC input stream ends (or the connection
 * closes). Returns an empty run result.
 */
export async function runAcpDispatch(
  parsed: Extract<ParsedArgs, { subcommand: "run" }>,
  options: RunOptions,
  stdout: NodeJS.WritableStream,
  stderr: NodeJS.WritableStream,
): Promise<RunResult> {
  if (parsed.repl) {
    throw new CliError("--acp and --repl are mutually exclusive", EXIT_USAGE);
  }
  if (parsed.positional.length > 0) {
    throw new CliError(
      "--acp takes no positional prompt (hosts send session/prompt)",
      EXIT_USAGE,
    );
  }

  const input: Readable = options.stdin ?? process.stdin;
  // stdout is the RPC channel — do not write human text here.
  // RunOptions uses NodeJS.WritableStream; JsonRpcConnection wants stream.Writable.
  const output = stdout as Writable;

  const { backend, dispose: disposeBackend } = await resolveAcpBackend(
    parsed,
    options,
    stderr,
  );
  const connection = new JsonRpcConnection({ input, output });
  const dispose = attachAcpServer({
    connection,
    backend,
    serverInfo: { name: "envoy-harness", version: VERSION },
  });

  try {
    await new Promise<void>((resolve) => {
      if (connection.closed) {
        resolve();
        return;
      }
      connection.on("close", () => resolve());
    });
  } finally {
    dispose();
    connection.close();
    await disposeBackend().catch(() => undefined);
  }

  return makeEmptyRunResult();
}

/**
 * Prefer a live Agent when the host injects a model or `--provider`
 * is set (same resolution as one-shot). Otherwise use the hermetic
 * demo backend so TUI/CI smoke works without API keys.
 */
function resolveLiveModel(
  parsed: Extract<ParsedArgs, { subcommand: "run" }>,
  options: RunOptions,
): ModelAdapter | undefined {
  if (options.model !== undefined) return options.model;
  if (parsed.provider) return resolveModel(parsed, options);
  return undefined;
}

async function resolveAcpBackend(
  parsed: Extract<ParsedArgs, { subcommand: "run" }>,
  options: RunOptions,
  stderr: NodeJS.WritableStream,
): Promise<{
  backend: ProtocolSessionBackend;
  /**
   * Dispose the backend's environment (jobs / terminals / credentials).
   * Always a no-op for the demo backend and for an injected
   * `options.protocolBackend` (caller owns disposal).
   */
  dispose: () => Promise<void>;
}> {
  if (options.protocolBackend !== undefined) {
    return {
      backend: options.protocolBackend,
      dispose: async () => undefined,
    };
  }

  const defaultCwdEarly = parsed.cwd ?? options.cwd ?? process.cwd();
  const patchOverrides: import("../../config/schema.js").ConfigLayer = {};
  if (parsed.configPatch !== undefined) {
    const { parseConfigPatchFragment } = await import("./config-patch.js");
    Object.assign(patchOverrides, parseConfigPatchFragment(parsed.configPatch));
  }
  let { layer: configLayer } = await loadConfigStack({
    cwd: defaultCwdEarly,
    ...(parsed.config !== undefined ? { filePath: parsed.config } : {}),
    ...(Object.keys(patchOverrides).length > 0
      ? { overrides: patchOverrides }
      : {}),
  });
  if (parsed.profile !== undefined) {
    const { createConfigProfileLoader, profileAsOverrides } = await import(
      "./profile-loader.js"
    );
    const loader = createConfigProfileLoader(configLayer);
    const profile = loader.get(parsed.profile);
    if (profile === null) {
      throw new CliError(
        `unknown --profile: ${parsed.profile}`,
        EXIT_USAGE,
      );
    }
    configLayer = { ...configLayer, ...profileAsOverrides(profile) };
  }
  const { resolvePeerEndpoints } = await import("../../peers/resolve.js");
  const peerEndpoints = resolvePeerEndpoints({
    configLayer,
    cliPeers: parsed.peers,
  });

  let clusterDispose: (() => Promise<void>) | undefined;
  const wireCluster = async (backend: ProtocolSessionBackend): Promise<ProtocolSessionBackend> => {
    if (peerEndpoints.length === 0) return backend;
    try {
      const wired = await wirePeerCluster({
        peers: peerEndpoints,
        discovery: parsed.discovery,
        ...(parsed.peerConnectTimeoutMs !== undefined
          ? { connectTimeoutMs: parsed.peerConnectTimeoutMs }
          : {}),
        onFailure: (id, err) => {
          if (!parsed.quiet) {
            stderr.write(`envoy-harness: peer ${id} failed: ${err.message}\n`);
          }
        },
      });
      if (wired === undefined) return backend;
      clusterDispose = wired.dispose;
      return mergeClusterSeams(backend, wired.seams);
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      throw new CliError(message, EXIT_USAGE);
    }
  };

  const model = resolveLiveModel(parsed, options);
  if (model !== undefined) {
    const defaultCwd = defaultCwdEarly;
    // Build the tool registry + environment ONCE for the whole
    // ACP server. Building them inside the createAgent factory
    // (one call per session) leaks jobs / terminals / web
    // providers across sessions, because the env's `dispose()`
    // is never reached. The shared registry is safe to reuse:
    // jobs and terminals are owner-fenced by `session.id`, so
    // two sessions can never see each other's resources.
    if (parsed.permissionPreset !== undefined) {
      configLayer = {
        ...configLayer,
        permissionPreset: parsed.permissionPreset,
      };
    }
    const tools = new ToolRegistry();
    const { wireDefaultTools } = await import("./wire-default-tools.js");
    // Shared registry for the ACP process lifetime; spill isolates by
    // ctx.session.id at write time. Domain packs are on the default
    // catalog so the model can select oasis_* / browser_* / device_*.
    const wired = await wireDefaultTools({
      tools,
      cwd: defaultCwd,
      configLayer,
      runtimeDefaults: {
        permissionMode: parsed.sandbox ?? "workspace-write",
        ...(parsed.approval !== undefined
          ? {
              askForApproval: parsed.approval as
                | "unless-trusted"
                | "on-request"
                | "granular"
                | "never",
            }
          : {}),
      },
      sessionDir: parsed.sessionDir ?? defaultSessionDir(parsed),
      ...(options.skills !== undefined ? { skills: options.skills } : {}),
    });
    const env = wired.environment;
    const mcpWire = wired.mcpWire;
    const jobRegistry = wired.jobRegistry;
    const runtime = {
      permissionMode: wired.permissionMode,
      askForApproval: wired.askForApproval,
      sandboxPolicy: wired.sandboxPolicy,
      autoRun: wired.autoRun,
      permissionPreset: wired.permissionPreset,
    };
    const memoryStore = new LocalMemoryStore({
      memoryRoot:
        process.env["ENVOY_MEMORY_DIR"] ??
        path.join(defaultCwd, "memories"),
    });
    const systemPrompt = await buildAgentSystemPrompt({
      cwd: defaultCwd,
      ...systemPromptOptionsFromConfig(configLayer),
      permissionMode: runtime.permissionMode,
      askForApproval: runtime.askForApproval,
      plan: parsed.plan === true,
      taskGuidance: parsed.noSubagents !== true,
    });
    return {
      backend: await wireCluster(
        createAgentSessionBackend({
          defaultCwd,
          memoryStore,
          // Wave 3 — interactive PTY over ACP (same service as terminal_* tools).
          terminals: env.terminals,
          // Project registry: lets an ACP host (the web UI) open a project
          // other than `defaultCwd` and group sessions by project. Lazy —
          // constructing it does no I/O until a client asks.
          // `ENVOY_WORKSPACE_ROOTS` bounds which directories may be added;
          // unset = unbounded, the local-operator default.
          workspaces: createFileWorkspaceRegistry({
            filePath:
              process.env["ENVOY_WORKSPACES_FILE"] ?? defaultWorkspacesFilePath(),
            allowedRoots: workspaceRootsFromEnv(),
          }),
          decision: mergeDecisionConfig(configLayer.decision),
          ...(runtime.autoRun !== undefined
            ? { initialAutoRun: runtime.autoRun }
            : {}),
          // Self-evolution audit trail (distinct from mesh scoreboard/summary).
          verifierScoreboard: async () => {
            try {
              const { readScoreboard } = await import("../../scoreboard/index.js");
              const board = await readScoreboard(
                path.join(defaultCwd, ".envoymesh", "verifier-scoreboard.yaml"),
              );
              return board.map((e) => ({
                version: e.version,
                hypothesis: e.hypothesis,
                status: e.status,
                passRateBefore: e.passRateBefore,
                passRateAfter: e.passRateAfter,
                meanScore: e.meanScore,
                nRuns: e.nRuns,
                rulesetHash: e.rulesetHash,
                createdAt: e.createdAt,
                ...(e.ruleNames !== undefined
                  ? { ruleNames: e.ruleNames }
                  : {}),
              }));
            } catch {
              return [];
            }
          },
          // Shadow by default — commit requires explicit params.commit=true.
          runSelfEvolve: async (params) => {
            const { runSelfEvolveCycle } = await import(
              "../../scoreboard/run-cycle.js"
            );
            const result = await runSelfEvolveCycle({
              model,
              cwd: defaultCwd,
              commit: params?.commit === true,
              pull: params?.pull === true,
              ...(params?.peerId !== undefined
                ? { peerId: params.peerId }
                : {}),
            });
            return {
              kept: result.kept,
              version: result.version,
              hypothesis: result.hypothesis,
              status: result.status,
              passRateBefore: result.passRateBefore,
              passRateAfter: result.passRateAfter,
              nRuns: result.nRuns,
              rulesetHash: result.rulesetHash,
              shadowMode: result.shadowMode,
              signedWith: result.signedWith,
              ...(result.federated !== undefined
                ? {
                    federated: {
                      skipped: result.federated.skipped,
                      adopted: result.federated.adopted,
                      rulesCommitted: result.federated.rulesCommitted,
                      rejected: result.federated.rejected,
                      filtered: result.federated.filtered,
                    },
                  }
                : {}),
            };
          },
          // U2 — WebUI Settings / status bar read provider+model from config/get.
          getConfig: () => ({
            version: VERSION,
            cwd: defaultCwd,
            ...(parsed.provider !== undefined
              ? { provider: parsed.provider }
              : {}),
            ...(parsed.model !== undefined
              ? { model: parsed.model }
              : parsed.provider !== undefined
                ? { model: parsed.provider }
                : {}),
            ...(parsed.baseUrl !== undefined
              ? { baseUrl: parsed.baseUrl }
              : {}),
          }),
          listTools: () =>
            tools.list().map((t) => ({
              name: t.name,
              description: t.description,
            })),
          createAgent: ({
            sessionId,
            cwd,
            askHandler,
            session,
            userQuestions,
          }) => {
            const sessionCwd = cwd ?? defaultCwd;
            // Resume/fork: saved permissionMode wins unless `--sandbox` was
            // explicit (Codex ResumePermissions). Launch defaults must not
            // widen a read-only session or narrow danger-full-access.
            const sessionMode =
              parsed.sandbox !== undefined
                ? parsed.sandbox
                : (session?.metadata.permissionMode ?? runtime.permissionMode);
            // Rematerialize for sessionCwd: backend (auto), preset domain
            // roots, config writableRoots/network — not a stale launch-cwd
            // policyFromMode fragment.
            const sessionRuntime = resolveAgentRuntimeConfig(
              sessionCwd,
              { ...configLayer, permissionMode: sessionMode },
              { askForApproval: runtime.askForApproval },
            );
            const sessionSandboxPolicy = sessionRuntime.sandboxPolicy;
            if (session !== undefined) {
              // Keep metadata aligned with the effective resume policy
              // (explicit `--sandbox` override or saved mode).
              session.metadata.permissionMode = sessionMode;
            }
            const hooks = new HookRegistry();
            const parentRef: { agent?: Agent } = {};
            const agentOptions: ConstructorParameters<typeof Agent>[0] = {
              model,
              tools,
              hooks,
              session:
                session ??
                new InMemorySession(sessionId, {
                  cwd: sessionCwd,
                  permissionMode: sessionMode,
                  startedAt: new Date().toISOString(),
                }),
              cwd: sessionCwd,
              askHandler,
              systemPrompt,
              approval: runtime.askForApproval,
              sandboxPolicy: sessionSandboxPolicy,
              protectCredentialFiles: true,
              enableToolSearch: true,
              ...(runtime.autoRun !== undefined
                ? { autoRun: runtime.autoRun }
                : {}),
              ...(runtime.permissionPreset !== undefined
                ? { permissionPreset: runtime.permissionPreset }
                : {}),
              memoryStore,
              spillStore: wired.spill,
              skills: env.skills,
              ...(mcpWire !== undefined
                ? { mcpClients: mcpWire.registry }
                : {}),
              ...(configLayer.shellEnvironmentPolicy !== undefined
                ? {
                    shellEnvironmentPolicy:
                      configLayer.shellEnvironmentPolicy,
                  }
                : {}),
              ...(parsed.provider !== undefined || parsed.model !== undefined
                ? {
                    decisionModelHint: {
                      ...(parsed.provider !== undefined
                        ? { provider: parsed.provider }
                        : {}),
                      ...(parsed.model !== undefined
                        ? { model: parsed.model }
                        : {}),
                    },
                  }
                : {}),
              jobRegistry,
              terminalService: env.terminals,
              // Long-run like the REPL: 200 turns/phase and a few continuation
              // phases so a broad "analyze this repo" finishes instead of dying
              // at the Agent default of 50 with a hard throw.
              maxIterations: parsed.maxTurns ?? ACP_DEFAULT_MAX_ITERATIONS,
              maxContinuationPhases: ACP_DEFAULT_MAX_CONTINUATION_PHASES,
              ...(parsed.maxCostUsd !== undefined
                ? { maxCostUsd: parsed.maxCostUsd }
                : {}),
              ...(parsed.autoCompactThresholdTokens !== undefined
                ? {
                    autoCompactThresholdTokens:
                      parsed.autoCompactThresholdTokens,
                  }
                : {}),
              ...(parsed.autoCompactKeepTokens !== undefined
                ? { autoCompactKeepTokens: parsed.autoCompactKeepTokens }
                : {}),
              // R4.1 — host-bridged via session/user_question (TUI answers).
              userQuestions,
              // R8.1 — default LocalMeshSubmitter unless --no-subagents.
              ...(!parsed.noSubagents
                ? {
                    meshSubmitter: buildCliLocalMeshSubmitter({
                      model,
                      cwd: sessionCwd,
                      skills: env.skills,
                      permissionMode: sessionMode,
                      getPermissionMode: () =>
                        parentRef.agent?.getPermissionMode() ?? sessionMode,
                      getSandboxPolicy: () =>
                        parentRef.agent?.sandboxPolicy ??
                        sessionSandboxPolicy,
                      parentSessionId: sessionId,
                    }),
                    settlementFollowup: true,
                  }
                : {}),
            };
            applyPowerFeatureFlags(agentOptions, parsed, {
              scheduleGoalsPresent: true,
            });
            const sandboxExecutor = resolveSandboxExecutorFromArgs(
              parsed,
              sessionCwd,
            );
            if (sandboxExecutor !== undefined) {
              agentOptions.sandboxExecutor = sandboxExecutor;
            }
            {
              const verify = wireVerifyLayer({
                tools,
                stateDir: path.join(sessionCwd, ".envoymesh"),
                sessionId,
                model,
                ...(parsed.provider !== undefined
                  ? { workerProvider: parsed.provider }
                  : {}),
              });
              Object.assign(agentOptions, verify.agentOptions);
            }
            const agent = new Agent(agentOptions);
            parentRef.agent = agent;
            return agent;
          },
          sessionStore: new SessionStore({
            dir: parsed.sessionDir ?? defaultSessionDir(parsed),
          }),
        }),
      ),
      async dispose() {
        if (mcpWire !== undefined) {
          await mcpWire.dispose().catch(() => undefined);
        }
        if (wired.cordisDispose !== undefined) {
          await wired.cordisDispose().catch(() => undefined);
        }
        await env.dispose().catch(() => undefined);
        const { closeAllBrowserToolSessions } = await import(
          "../../tools/builtin/browser/index.js"
        );
        await closeAllBrowserToolSessions().catch(() => undefined);
        if (clusterDispose !== undefined) {
          await clusterDispose().catch(() => undefined);
        }
      },
    };
  }

  if (!parsed.quiet) {
    stderr.write(
      "envoy-harness: --acp using demo backend (pass --provider <name> or inject RunOptions.model for a live Agent)\n",
    );
  }
  return {
    backend: await wireCluster(createFakeSessionBackend()),
    dispose: async () => {
      if (clusterDispose !== undefined) {
        await clusterDispose().catch(() => undefined);
      }
    },
  };
}

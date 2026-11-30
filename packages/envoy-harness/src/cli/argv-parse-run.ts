/**
 * `envoy-harness run` argv parser.
 */

import { parsePeerEndpoint, parsePeerEndpointsFromEnv } from "../peers/endpoints.js";
import { parsePluginConfigEntry, PluginConfigParseError } from "../plugins/config-parser.js";
import { ArgvError, type RunParsedArgs } from "./argv-types.js";
import { handleCommonFlag, isPermissionMode } from "./argv-common.js";

/** v0 flag set for the `run` subcommand (default). */
const RUN_FLAGS = new Set([
  "--help",
  "--version",
  "--json",
  "--sandbox",
  "--sandbox-executor",
  "--permission-preset",
  "--approval",
  "--model",
  "--provider",
  "--base-url",
  "--cwd",
  "--max-turns",
  "--max-cost-usd",
  "--auto-compact-tokens",
  "--auto-compact-keep",
  "--trace-file",
  "--resume",
  "--resume-remote",
  "--fork",
  "--persist",
  "--session-dir",
  "--config",
  "--import-config",
  "--from",
  "--plugin",
  "--plugin-config",
  "--peers",
  "--peer",
  "--discovery",
  "--connect-timeout-ms",
  "--plan",
  "--repl",
  "--acp",
  "--no-color",
  "--verbose",
  "--quiet",
  "--no-subagents",
  "--run-code",
  "--code-mode",
  "--tool-search",
  "--schedule",
  "--no-schedule",
  "--goals",
  "--no-goals",
  "--present",
  "--no-present",
  "--power",
  "--config-patch",
  "--profile",
]);

/** A flag that takes a value (--flag value) for the run subcommand. */
const RUN_VALUED_FLAGS = new Set([
  "--sandbox",
  "--sandbox-executor",
  "--permission-preset",
  "--approval",
  "--model",
  "--provider",
  "--base-url",
  "--cwd",
  "--max-turns",
  "--max-cost-usd",
  "--auto-compact-tokens",
  "--auto-compact-keep",
  "--trace-file",
  "--resume",
  "--resume-remote",
  "--fork",
  "--session-dir",
  "--config",
  "--import-config",
  "--from",
  "--plugin",
  "--plugin-config",
  "--peers",
  "--peer",
  "--discovery",
  "--connect-timeout-ms",
  "--config-patch",
  "--profile",
]);

// ---------------------------------------------------------------------------
// run subcommand (default)
// ---------------------------------------------------------------------------

export function parseRunArgs(argv: ReadonlyArray<string>): RunParsedArgs {
  const out: RunParsedArgs = {
    subcommand: "run",
    help: false,
    version: false,
    json: false,
    sandbox: undefined,
    sandboxExecutor: undefined,
    permissionPreset: undefined,
    approval: undefined,
    model: undefined,
    provider: undefined,
    baseUrl: undefined,
    cwd: undefined,
    maxTurns: undefined,
    maxCostUsd: undefined,
    autoCompactThresholdTokens: undefined,
    autoCompactKeepTokens: undefined,
    traceFile: undefined,
    noSubagents: false,
    runCode: false,
    codeMode: false,
    toolSearch: false,
    schedule: undefined,
    goals: undefined,
    present: undefined,
    power: false,
    resume: undefined,
    resumeRemote: undefined,
    fork: undefined,
    persist: false,
    sessionDir: undefined,
    config: undefined,
    importConfig: undefined,
    importFrom: undefined,
    configPatch: undefined,
    profile: undefined,
    plugins: [],
    pluginConfigs: [],
    plan: false,
    repl: false,
    acp: false,
    peers: [],
    discovery: "static",
    peerConnectTimeoutMs: undefined,
    noColor: false,
    verbose: false,
    quiet: false,
    positional: [],
  };

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === undefined) continue;
    if (arg.startsWith("--")) {
      if (!RUN_FLAGS.has(arg)) {
        throw new ArgvError(`unknown flag: ${arg}`);
      }
      if (handleCommonFlag(arg, out)) continue;
      if (arg === "--json") {
        out.json = true;
        continue;
      }
      if (arg === "--plan") {
        out.plan = true;
        continue;
      }
      if (arg === "--repl") {
        out.repl = true;
        continue;
      }
      if (arg === "--acp") {
        out.acp = true;
        continue;
      }
      if (arg === "--persist") {
        out.persist = true;
        continue;
      }
      if (arg === "--no-subagents") {
        out.noSubagents = true;
        continue;
      }
      if (arg === "--run-code") {
        out.runCode = true;
        continue;
      }
      if (arg === "--code-mode") {
        out.codeMode = true;
        continue;
      }
      if (arg === "--tool-search") {
        out.toolSearch = true;
        continue;
      }
      if (arg === "--schedule") {
        out.schedule = true;
        continue;
      }
      if (arg === "--no-schedule") {
        out.schedule = false;
        continue;
      }
      if (arg === "--goals") {
        out.goals = true;
        continue;
      }
      if (arg === "--no-goals") {
        out.goals = false;
        continue;
      }
      if (arg === "--present") {
        out.present = true;
        continue;
      }
      if (arg === "--no-present") {
        out.present = false;
        continue;
      }
      if (arg === "--power") {
        out.power = true;
        continue;
      }
      // Valued flags: consume the next arg.
      if (RUN_VALUED_FLAGS.has(arg)) {
        const value = argv[++i];
        if (value === undefined) {
          throw new ArgvError(`${arg} requires a value`);
        }
        switch (arg) {
          case "--sandbox":
            if (!isPermissionMode(value)) {
              throw new ArgvError(
                `invalid --sandbox: ${value} (expected read-only | workspace-write | danger-full-access)`,
              );
            }
            out.sandbox = value;
            break;
          case "--sandbox-executor":
            if (
              value !== "landlock" &&
              value !== "seatbelt" &&
              value !== "windows-sandbox" &&
              value !== "none"
            ) {
              throw new ArgvError(
                `invalid --sandbox-executor: ${value} (expected landlock | seatbelt | windows-sandbox | none)`,
              );
            }
            out.sandboxExecutor = value;
            break;
          case "--permission-preset":
            if (
              value !== "safe" &&
              value !== "ask-all" &&
              value !== "approve-all" &&
              value !== "mobile" &&
              value !== "webdev"
            ) {
              throw new ArgvError(
                `invalid --permission-preset: ${value} (expected safe | ask-all | approve-all | mobile | webdev)`,
              );
            }
            out.permissionPreset = value;
            break;
          case "--approval":
            if (
              value !== "unless-trusted" &&
              value !== "on-request" &&
              value !== "granular" &&
              value !== "never"
            ) {
              throw new ArgvError(
                `invalid --approval: ${value} (expected unless-trusted | on-request | granular | never)`,
              );
            }
            out.approval = value;
            break;
          case "--model":
            out.model = value;
            break;
          case "--provider":
            out.provider = value;
            break;
          case "--base-url":
            out.baseUrl = value;
            break;
          case "--cwd":
            out.cwd = value;
            break;
          case "--max-turns": {
            const n = Number(value);
            if (!Number.isFinite(n) || n <= 0) {
              throw new ArgvError(`invalid --max-turns: ${value}`);
            }
            out.maxTurns = n;
            break;
          }
          case "--max-cost-usd": {
            const n = Number(value);
            if (!Number.isFinite(n) || n < 0) {
              throw new ArgvError(`invalid --max-cost-usd: ${value}`);
            }
            out.maxCostUsd = n;
            break;
          }
          case "--auto-compact-tokens": {
            const n = Number(value);
            if (!Number.isFinite(n) || n < 0) {
              throw new ArgvError(`invalid --auto-compact-tokens: ${value}`);
            }
            out.autoCompactThresholdTokens = n;
            break;
          }
          case "--auto-compact-keep": {
            const n = Number(value);
            if (!Number.isFinite(n) || n <= 0) {
              throw new ArgvError(`invalid --auto-compact-keep: ${value}`);
            }
            out.autoCompactKeepTokens = n;
            break;
          }
          case "--trace-file":
            out.traceFile = value;
            break;
          case "--resume":
            out.resume = value;
            break;
          case "--resume-remote":
            out.resumeRemote = value;
            break;
          case "--fork":
            out.fork = value;
            break;
          case "--session-dir":
            out.sessionDir = value;
            break;
          case "--config":
            out.config = value;
            break;
          case "--import-config":
            out.importConfig = value;
            break;
          case "--from":
            out.importFrom = value;
            break;
          case "--config-patch":
            out.configPatch = value;
            break;
          case "--profile":
            out.profile = value;
            break;
          case "--plugin":
            out.plugins.push(value);
            break;
          case "--plugin-config":
            try {
              out.pluginConfigs.push(parsePluginConfigEntry(value));
            } catch (err) {
              if (err instanceof PluginConfigParseError) {
                // Re-throw as `ArgvError` so the runner
                // converts to `CliError(EXIT_USAGE)`.
                throw new ArgvError(err.message);
              }
              throw err;
            }
            break;
          case "--peers":
          case "--peer": {
            try {
              out.peers.push(parsePeerEndpoint(value));
            } catch (err) {
              throw new ArgvError((err as Error).message);
            }
            break;
          }
          case "--discovery": {
            if (value !== "static" && value !== "mdns" && value !== "none") {
              throw new ArgvError(
                `invalid --discovery: ${value} (expected static|mdns|none)`,
              );
            }
            out.discovery = value;
            break;
          }
          case "--connect-timeout-ms": {
            const n = Number(value);
            if (!Number.isInteger(n) || n <= 0) {
              throw new ArgvError(`invalid --connect-timeout-ms: ${value}`);
            }
            out.peerConnectTimeoutMs = n;
            break;
          }
        }
        continue;
      }
      // Should be unreachable.
      throw new ArgvError(`unhandled flag: ${arg}`);
    }
    // Strip the optional default subcommand keyword. Hosts (and our
    // own help) write `envoy-harness run --acp`; without this, `run`
    // lands in `positional` and `--acp` refuses to start — the same
    // strip `team` / `mcp` / `doctor` already do for their names.
    if (arg === "run") continue;
    out.positional.push(arg);
  }
  if (out.peers.length === 0) {
    out.peers = [...parsePeerEndpointsFromEnv()];
  }
  return out;
}

/**
 * CLI argv types + ArgvError (extracted for module size).
 */

import type { PermissionMode } from "../types.js";
import type { PluginConfigEntry } from "../plugins/config-parser.js";

// ---------------------------------------------------------------------------
// ParsedArgs — discriminated union by subcommand
// ---------------------------------------------------------------------------

/** Args for the default `run` subcommand (no subcommand keyword). */
export interface RunParsedArgs {
  subcommand: "run";
  /** `--help`: print help and exit. */
  help: boolean;
  /** `--version`: print version and exit. */
  version: boolean;
  /** `--json`: machine-readable JSON Lines output (Phase 2). */
  json: boolean;
  /** `--sandbox <mode>`: permission mode. */
  sandbox: PermissionMode | undefined;
  /**
   * `--permission-preset <name>`: one-knob preset
   * (`safe` | `ask-all` | `approve-all` | `mobile` | `webdev`).
   * Expands to sandbox + approval + (for mobile/webdev) network + domain roots.
   */
  permissionPreset:
    | "safe"
    | "ask-all"
    | "approve-all"
    | "mobile"
    | "webdev"
    | undefined;
  /**
   * `--sandbox-executor <name>`: opt into a kernel-level
   * sandbox backend. `none` is the default (validators only,
   * hermetic tests). Supported: `landlock` (Linux only),
   * `seatbelt` (macOS only), `windows-sandbox` (Windows only).
   * On a non-matching platform the resolver falls back to noop
   * rather than fail-closed.
   */
  sandboxExecutor:
    | "landlock"
    | "seatbelt"
    | "windows-sandbox"
    | "none"
    | undefined;
  /** `--approval <mode>`: ask-for-approval policy. */
  approval: string | undefined;
  /** `--model <id>`: model identifier (passed to the adapter). */
  model: string | undefined;
  /** `--provider <name>`: provider name (openai, anthropic, etc.). */
  provider: string | undefined;
  /**
   * `--base-url <url>`: override the provider API base URL
   * (OpenAI-/Anthropic-compatible proxies). Wins over `*_BASE_URL` env.
   */
  baseUrl: string | undefined;
  /** `--cwd <path>`: override the working directory. */
  cwd: string | undefined;
  /** `--max-turns <n>`: max iterations for the agent loop. */
  maxTurns: number | undefined;
  /** `--max-cost-usd <n>`: cost ceiling USD. Omit or 0 = uncapped. */
  maxCostUsd: number | undefined;
  /**
   * `--auto-compact-tokens <n>`: auto-compact when estimated transcript
   * tokens exceed N (default 100000; `0` disables).
   */
  autoCompactThresholdTokens: number | undefined;
  /**
   * `--auto-compact-keep <n>`: keep-target for budget compact (default 60000).
   */
  autoCompactKeepTokens: number | undefined;
  /**
   * `--trace-file <path>`: append JSONL trace events to a file (tees with
   * `--json` / default null tracer).
   */
  traceFile: string | undefined;
  /**
   * `--no-subagents`: disable the default LocalMeshSubmitter / `task` tool
   * (R8.1 — sub-agents are on by default for standalone CLI).
   */
  noSubagents: boolean;
  /**
   * Wave 1–4 power features (CLI). `--power` enables all of them.
   * `schedule` / `goals` / `present` may be `false` via `--no-*`
   * (REPL/ACP default those three on).
   */
  runCode: boolean;
  codeMode: boolean;
  toolSearch: boolean;
  /** `true` = --schedule; `false` = --no-schedule; `undefined` = default. */
  schedule: boolean | undefined;
  goals: boolean | undefined;
  present: boolean | undefined;
  power: boolean;
  /** `--resume <session-id>`: resume a saved session. */
  resume: string | undefined;
  /**
   * Phase D / Item 14b: `--resume-remote <node>/<session>`.
   * Parsed for forward-compat; Package 1 stubs with a clear
   * "requires mesh adapter" error (no network).
   */
  resumeRemote: string | undefined;
  /** `--fork <session-id>`: fork a saved session. */
  fork: string | undefined;
  /**
   * F14.1: `--persist` (no value). Opt in to disk
   * persistence for the new session. When set,
   * the runner creates a `PersistedSession`
   * instead of an `InMemorySession` and writes
   * the session id to stderr for `--resume` later.
   */
  persist: boolean;
  /**
   * T2.2: `--config <path>`: explicit path to a
   * TOML config file. Default is
   * `~/.config/envoy-harness/config.toml` (or
   * `$ENVOY_HARNESS_CONFIG` if set). The file
   * is optional; missing file → empty config.
   * CLI flags still win over the file (design §20.1
   * layer composition).
   */
  config?: string | undefined;
  /**
   * Phase B / Item 15.1: `--import-config <path>`:
   * path to a config file in a foreign format
   * (codex, deepseek). Imported into the native
   * `ConfigLayer`; imported values win over the
   * native `--config` file but lose to explicit
   * CLI flags. Requires `--from <format>` to
   * pick the importer.
   */
  importConfig?: string | undefined;
  /**
   * Phase B / Item 15.1: `--from <format>`: the
   * format of the `--import-config` file. v0
   * supports `codex` only. The two flags are
   * required together (passing one without the
   * other is a usage error).
   */
  importFrom?: string | undefined;
  /**
   * Wave 1 ops: `--config-patch <toml-or-json>` merged as highest
   * file-stack override before CLI field winners.
   */
  configPatch?: string | undefined;
  /**
   * Wave 1 ops: `--profile <name>` selects a named profile from
   * the top-level `[profiles]` table. Applies sandbox/approval
   * into the config layer; provider/model are not auto-swapped.
   */
  profile?: string | undefined;
  /**
   * Phase B / Item 3.1: `--plugin <module>` (repeatable):
   * a plugin module path to load. The path MUST be in
   * the curated whitelist (security boundary). v0
   * accepts the built-in samples (e.g.
   * `envoy-harness-plugin-audit-log`). An empty array
   * means "no plugins loaded" (the default).
   */
  plugins: string[];
  /**
   * Phase B / Item 3.3: `--plugin-config <name>.<key>=<value>`
   * (repeatable): a per-plugin config entry. The
   * `<name>.` prefix scopes the entry to a specific
   * plugin; multiple flags for the same plugin
   * accumulate. The runner builds a
   * `Map<name, Record<string, unknown>>` via
   * `mergePluginConfigs` and passes the right config
   * to each plugin's `register(module, config, ctx)`.
   * An empty array means "no configs supplied" (the
   * default; every plugin gets `{}`).
   */
  pluginConfigs: PluginConfigEntry[];
  /**
   * F14.1: `--session-dir <path>`: where to
   * store / load persisted sessions. Default
   * `~/.local/state/envoy-harness/sessions`.
   * Override via `ENVOY_HARNESS_SESSION_DIR` env
   * var (set in `run.ts` when not specified on
   * the CLI).
   */
  sessionDir: string | undefined;
  /** `--plan`: plan-only mode. */
  plan: boolean;
  /** `--repl`: enter the interactive REPL (F17.1). */
  repl: boolean;
  /**
   * Phase E / G: `--acp` — serve ACP JSON-RPC on stdio
   * (Content-Length framing). No positional prompt.
   * Mutually exclusive with `--repl`.
   */
  acp: boolean;
  /**
   * `--peers <id>@<host:port>` (repeatable): static peer cluster for
   * mesh collaboration (cluster rail, /peers, /route, …). Also reads
   * `ENVOY_PEERS` when no CLI peers are given.
   */
  peers: Array<{ id: string; endpoint: string }>;
  /**
   * R5.3 — `--discovery static|mdns|none` (default `static`).
   * How `--peers` enter the managed cluster.
   */
  discovery: "static" | "mdns" | "none";
  /** `--connect-timeout-ms <n>`: per-peer TCP connect timeout. */
  peerConnectTimeoutMs: number | undefined;
  /** `--no-color`: disable ANSI colors. */
  noColor: boolean;
  /** `--verbose`: print hook fires and validator verdicts. */
  verbose: boolean;
  /** `--quiet`: suppress human output, only stream-json. */
  quiet: boolean;
  /** Positional args: the prompt (or `-` for stdin, or a file path). */
  positional: string[];
}

/** Args for the `self-evolve` subcommand. */
export interface SelfEvolveParsedArgs {
  subcommand: "self-evolve";
  /** `--help`: print help and exit. */
  help: boolean;
  /** `--version`: print version and exit. */
  version: boolean;
  /** `--model <id>`: model identifier (passed to the adapter). */
  model: string | undefined;
  /** `--provider <name>`: provider name. */
  provider: string | undefined;
  /** `--base-url <url>`: override the provider API base URL. */
  baseUrl: string | undefined;
  /** `--scoreboard <path>`: scoreboard YAML file. */
  scoreboard: string | undefined;
  /** `--snapshot-dir <path>`: snapshot directory. */
  snapshotDir: string | undefined;
  /** `--benchmark <path>`: frozen benchmark YAML file. */
  benchmark: string | undefined;
  /** `--ruleset <path>`: live ruleset file (committed on `kept`). */
  ruleset: string | undefined;
  /** `--agents-md <path>`: user AGENTS.md (snapshotted, not edited in v0). */
  agentsMd: string | undefined;
  /** `--adoptions <path>`: federated adoptions YAML file. */
  adoptions: string | undefined;
  /** `--commit`: actually write the candidate on `kept` (default: shadow). */
  commit: boolean;
  /** `--recent-failures <n>`: number of recent entries to feed the prompt. */
  recentFailures: number | undefined;
  /** `--pull`: opt in to federated pull (off by default per design §13.3). */
  pull: boolean;
  /** `--peer-id <id>`: this peer's id (recorded in the adoptions log). */
  peerId: string | undefined;
  /** `--no-color`: disable ANSI colors. */
  noColor: boolean;
  /** `--verbose`: print hook fires and validator verdicts. */
  verbose: boolean;
  /** `--quiet`: suppress human output, only stream-json. */
  quiet: boolean;
}

/** Args for the `team` subcommand. */
export interface TeamParsedArgs {
  subcommand: "team";
  /** `--help`: print help and exit. */
  help: boolean;
  /** `--version`: print version and exit. */
  version: boolean;
  /** `--model <id>`: model identifier (passed to the adapter). */
  model: string | undefined;
  /** `--provider <name>`: provider name. */
  provider: string | undefined;
  /** `--base-url <url>`: override the provider API base URL. */
  baseUrl: string | undefined;
  /** `--cwd <path>`: override the working directory. */
  cwd: string | undefined;
  /** `--input <s>`: the team-level input (substituted
   *  into each agent's objective as `${input}`). */
  input: string | undefined;
  /** `--json`: machine-readable JSON Lines output. */
  json: boolean;
  /** `--quiet`: suppress human output, only stream-json. */
  quiet: boolean;
  /** The first positional: the path to the TOML
   *  team config. */
  positional: string[];
}

/** Args for the `doctor` subcommand. */
export interface DoctorParsedArgs {
  subcommand: "doctor";
  help: boolean;
  version: boolean;
  config?: string | undefined;
  /** Override the reported session directory (default `~/.local/state/...`). */
  sessionDir?: string | undefined;
}

/**
 * Args for `envoy-harness scoreboard show` — verifier
 * self-evolution audit (not mesh reputation `/scoreboard`).
 */
export interface ScoreboardShowParsedArgs {
  subcommand: "scoreboard";
  action: "show";
  help: boolean;
  version: boolean;
  /** Machine-readable JSON on stdout. */
  json: boolean;
  /** Override working directory for default `.envoymesh/` paths. */
  cwd?: string | undefined;
  /** Override `verifier-scoreboard.yaml` path. */
  scoreboard?: string | undefined;
  /** Override `federated-adoptions.yaml` path. */
  adoptions?: string | undefined;
  /** Max scoreboard entries to print (default: all). */
  limit?: number | undefined;
}

/** Args for `envoy-harness config dump`. */
export interface ConfigDumpParsedArgs {
  subcommand: "config";
  action: "dump";
  help: boolean;
  version: boolean;
  json: boolean;
  /** Annotate that CLI flags win at run time (file stack dump). */
  effective: boolean;
  config?: string | undefined;
  cwd?: string | undefined;
}

/** Args for the `mcp` subcommand (stdio MCP server). */
export interface McpParsedArgs {
  subcommand: "mcp";
  help: boolean;
  version: boolean;
  cwd?: string | undefined;
  oasis?: boolean | undefined;
  sandbox?: "read-only" | "workspace-write" | "danger-full-access" | undefined;
}

/** Args for the `tui` subcommand (delegate to envoy-harness-tui). */
export interface TuiParsedArgs {
  subcommand: "tui";
  help: boolean;
  version: boolean;
  noColor: boolean;
}

/** Args for the `web` subcommand (delegate to envoy-harness-web). */
export interface WebParsedArgs {
  subcommand: "web";
  help: boolean;
  version: boolean;
}

export type ParsedArgs =
  | RunParsedArgs
  | SelfEvolveParsedArgs
  | TeamParsedArgs
  | DoctorParsedArgs
  | ScoreboardShowParsedArgs
  | ConfigDumpParsedArgs
  | McpParsedArgs
  | TuiParsedArgs
  | WebParsedArgs;

/** Error thrown when argv parsing fails. Caught by the runner. */
export class ArgvError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ArgvError";
  }
}

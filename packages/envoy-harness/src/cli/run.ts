/**
 * CLI runner — the `envoy-harness` entry point.
 *
 * **T3.2 (split):** the four subcommand handlers
 * (`runAgent`, `runReplDispatch`, `runSelfEvolve`,
 * `runTeam`) live in `cli/run/{one-shot,repl,
 * self-evolve,team}.ts`. The shared helpers
 * (`resolveModel`, `defaultSessionDir`,
 * `resolvePrompt`, `isFile`, `makeEmptyRunResult`,
 * `formatHelpText`, `defaultAskHandler`) live
 * in `cli/run/helpers.ts`. The result types live
 * in `cli/run/types.ts`. The `CliError` class
 * lives in `cli/run/errors.ts`. The session
 * resolver (`resolveSession`) lives in
 * `session/resolve.ts`.
 *
 * This file is now a thin dispatcher: `run()`
 * parses argv, handles `--help` / `--version`,
 * and dispatches to the subcommand. The
 * public API re-exports (`run`, `CliError`,
 * `RunOptions`, `RunResult`, `SelfEvolveRunResult`,
 * `TeamRunResult`, `CliRunResult`, `ExitCode`,
 * `EXIT_OK`, `EXIT_ERROR`, `EXIT_USAGE`,
 * `EXIT_DATAERR`, `EXIT_NOINPUT`,
 * `defaultAskHandler`, `DEFAULT_MAX_COST_USD`)
 * is unchanged; consumers via
 * `src/cli/index.ts` see no difference.
 */
import { parseArgs, type ParsedArgs } from "./argv.js";
import { stripRunnerSeparators } from "./argv-normalize.js";
import { CliError } from "./run/errors.js";
import { EXIT_USAGE } from "./run/types.js";
import { formatHelpText, makeEmptyRunResult } from "./run/helpers.js";
import { runAcpDispatch } from "./run/acp.js";
import { runConfigDumpDispatch } from "./run/config-dump.js";
import { runDoctorDispatch } from "./run/doctor.js";
import { writeStartupFailureLog } from "./run/startup-report.js";
import { runMcpServerDispatch } from "./run/mcp.js";
import { runTuiDispatch } from "./run/tui.js";
import { runWebDispatch } from "./run/web.js";
import { runAgent } from "./run/one-shot.js";
import { runReplDispatch } from "./run/repl.js";
import { runScoreboardShow } from "./run/scoreboard.js";
import { runSelfEvolve } from "./run/self-evolve.js";
import { runTeam } from "./run/team.js";
import { VERSION } from "../index.js";
import type { CliRunResult } from "./run/types.js";

// Re-exports — keep the public API stable.
export { CliError } from "./run/errors.js";
export {
  EXIT_DATAERR,
  EXIT_ERROR,
  EXIT_NOINPUT,
  EXIT_OK,
  EXIT_USAGE,
} from "./run/types.js";
export { defaultAskHandler, DEFAULT_MAX_COST_USD } from "./run/helpers.js";
export type {
  CliRunResult,
  ExitCode,
  RunOptions,
  RunResult,
  ScoreboardShowResult,
  SelfEvolveRunResult,
  TeamRunResult,
} from "./run/types.js";

/**
 * Run the CLI. Returns a `CliRunResult` on success, or throws
 * `CliError` on usage / runtime errors. The bin script catches
 * the error and sets the exit code.
 *
 * **Dispatch:**
 * 1. `parseArgs(argv)` — discriminated union by subcommand.
 * 2. `--help` → print help + return empty.
 * 3. `--version` → print version + return empty.
 * 4. `self-evolve` subcommand → `runSelfEvolve`.
 * 5. `team` subcommand → `runTeam`.
 * 6. `run` + `--acp` → `runAcpDispatch` (stdio ACP server).
 * 7. `run` + `--repl` (no positional) → `runReplDispatch`.
 * 8. `run` (default) → `runAgent`.
 */
export async function run(
  options: import("./run/types.js").RunOptions = {},
): Promise<CliRunResult> {
  const argv = options.argv ?? process.argv.slice(2);
  const stdout = options.stdout ?? process.stdout;
  const stderr = options.stderr ?? process.stderr;

  // 1. Parse argv.
  let parsed: ParsedArgs;
  try {
    parsed = parseArgs(argv);
  } catch (err) {
    throw new CliError((err as Error).message, EXIT_USAGE);
  }

  // 2. Handle --help / --version (common to all subcommands).
  if (parsed.help) {
    stdout.write(formatHelpText() + "\n");
    return makeEmptyRunResult();
  }
  if (parsed.version) {
    stdout.write(`${VERSION}\n`);
    return makeEmptyRunResult();
  }

  // 3. Dispatch on subcommand.
  if (parsed.subcommand === "self-evolve") {
    return runSelfEvolve(parsed, options, stdout, stderr);
  }
  if (parsed.subcommand === "team") {
    return runTeam(parsed, options, stdout, stderr);
  }
  if (parsed.subcommand === "doctor") {
    return runDoctorDispatch(parsed, options, stdout);
  }
  if (parsed.subcommand === "scoreboard") {
    return runScoreboardShow(parsed, options, stdout);
  }
  if (parsed.subcommand === "config") {
    return runConfigDumpDispatch(parsed, options, stdout);
  }
  if (parsed.subcommand === "mcp") {
    return runMcpServerDispatch(parsed, stdout);
  }
  if (parsed.subcommand === "tui") {
    // Strip pnpm/npm `--` the same way parseArgs does — forwarders
    // re-walk raw argv and would otherwise reject the separator.
    return runTuiDispatch(parsed, stripRunnerSeparators(argv));
  }
  if (parsed.subcommand === "web") {
    return runWebDispatch(parsed, stripRunnerSeparators(argv));
  }
  try {
    // 3a. Phase E / G: --acp serves ACP JSON-RPC on stdio.
    if (parsed.subcommand === "run" && parsed.acp) {
      return await runAcpDispatch(parsed, options, stdout, stderr);
    }
    // 3b. F17.1: --repl activates the interactive REPL. The
    //     REPL takes no positional prompt; a positional + --repl
    //     is a usage error.
    if (parsed.repl) {
      if (parsed.positional.length > 0) {
        throw new CliError(
          "--repl takes no positional prompt; type into the REPL instead",
          EXIT_USAGE,
        );
      }
      return await runReplDispatch(parsed, options, stdout, stderr);
    }
    return await runAgent(parsed, options, stdout, stderr);
  } catch (err) {
    if (!(err instanceof CliError) || err.exitCode !== EXIT_USAGE) {
      try {
        const logPath = writeStartupFailureLog(err, parsed.sessionDir);
        stderr.write(`startup failure logged: ${logPath}\n`);
      } catch {
        // ignore log write failures
      }
    }
    throw err;
  }
}

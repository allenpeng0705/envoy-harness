/**
 * The `self-evolve` subcommand handler.
 *
 * Thin CLI wrapper around `runSelfEvolveCycle` (shared with ACP).
 */
import * as path from "node:path";

import {
  CliError,
  EXIT_USAGE,
  createProviderAdapter,
  runSelfEvolveCycle,
  sharedBenchmarkPath,
} from "../../index.js";
import type { ParsedArgs } from "../argv.js";
import type { RunOptions, SelfEvolveRunResult } from "./types.js";

export async function runSelfEvolve(
  parsed: Extract<ParsedArgs, { subcommand: "self-evolve" }>,
  options: RunOptions,
  stdout: NodeJS.WritableStream,
  stderr: NodeJS.WritableStream,
): Promise<SelfEvolveRunResult> {
  const model = options.model
    ? options.model
    : (() => {
        if (!parsed.provider) {
          throw new CliError(
            "no model configured: pass one via RunOptions.model, or use --provider <openai|anthropic|deepseek|ollama> with the matching *_API_KEY env var",
            EXIT_USAGE,
          );
        }
        try {
          return createProviderAdapter({
            provider: parsed.provider,
            ...(parsed.model !== undefined ? { model: parsed.model } : {}),
            ...(parsed.baseUrl !== undefined ? { baseUrl: parsed.baseUrl } : {}),
          });
        } catch (err) {
          throw new CliError((err as Error).message, EXIT_USAGE);
        }
      })();

  const cwd = options.cwd ?? process.cwd();
  const result = await runSelfEvolveCycle({
    model,
    cwd,
    commit: parsed.commit === true,
    pull: parsed.pull === true,
    ...(parsed.peerId !== undefined ? { peerId: parsed.peerId } : {}),
    ...(parsed.recentFailures !== undefined
      ? { recentFailureWindow: parsed.recentFailures }
      : {}),
    paths: {
      ...(parsed.scoreboard !== undefined
        ? { scoreboard: parsed.scoreboard }
        : {}),
      ...(parsed.snapshotDir !== undefined
        ? { snapshotDir: parsed.snapshotDir }
        : {}),
      ...(parsed.benchmark !== undefined
        ? { benchmark: parsed.benchmark }
        : { benchmark: sharedBenchmarkPath() }),
      ...(parsed.ruleset !== undefined ? { ruleset: parsed.ruleset } : {}),
      ...(parsed.agentsMd !== undefined ? { agentsMd: parsed.agentsMd } : {}),
    },
  });

  const adoptionsFile = path.join(cwd, ".envoymesh", "federated-adoptions.yaml");

  if (!parsed.quiet) {
    const lines = [
      `envoy self-evolve: cycle v${result.version}`,
      `  status: ${result.status}`,
      `  hypothesis: ${result.hypothesis}`,
      `  pass rate: ${result.passRateBefore.toFixed(2)} → ${result.passRateAfter.toFixed(2)} (${result.nRuns} runs)`,
      `  ruleset hash: ${result.rulesetHash}`,
      `  signature: ${result.signedWith}`,
      result.kept && result.shadowMode
        ? `  (shadow mode: candidate was NOT committed)`
        : result.kept
          ? `  (committed to ${result.paths.ruleset})`
          : `  (reverted: no improvement)`,
    ];
    if (result.federated) {
      if (result.federated.skipped) {
        lines.push(`  federated: skipped (no --pull peers)`);
      } else {
        lines.push(
          `  federated: ${result.federated.adopted} gate-kept, ${result.federated.rulesCommitted} rules-committed, ${result.federated.rejected} rejected, ${result.federated.filtered} filtered`,
        );
        lines.push(`    (audit log: ${adoptionsFile})`);
      }
    }
    lines.push("");
    stdout.write(lines.join("\n"));
  }

  // Soft visibility: which ruleset was in effect.
  stderr.write(
    `self-evolve: signature=${result.signedWith}; shadow=${result.shadowMode}\n`,
  );

  return {
    subcommand: "self-evolve",
    kept: result.kept,
    version: result.version,
    hypothesis: result.hypothesis,
    status: result.status,
    passRateBefore: result.passRateBefore,
    passRateAfter: result.passRateAfter,
    nRuns: result.nRuns,
    rulesetHash: result.rulesetHash,
    ...(result.federated !== undefined ? { federated: result.federated } : {}),
  };
}

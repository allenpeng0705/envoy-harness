/**
 * `envoy-harness scoreboard show` — read-only dump of the
 * verifier self-evolution audit trail + federated adoptions.
 *
 * Distinct from REPL `/scoreboard` (mesh reputation).
 */

import * as path from "node:path";

import { readAdoptions, readScoreboard } from "../../scoreboard/index.js";
import type { ParsedArgs } from "../argv.js";
import type { RunOptions, ScoreboardShowResult } from "./types.js";

function sigKind(sig: string): "ed25519" | "sha256" {
  return sig.startsWith("ed25519:") ? "ed25519" : "sha256";
}

/**
 * Show local verifier-scoreboard + federated-adoptions.
 */
export async function runScoreboardShow(
  parsed: Extract<ParsedArgs, { subcommand: "scoreboard" }>,
  options: RunOptions,
  stdout: NodeJS.WritableStream,
): Promise<ScoreboardShowResult> {
  const cwd = parsed.cwd ?? options.cwd ?? process.cwd();
  const root = path.join(cwd, ".envoymesh");
  const scoreboardPath =
    parsed.scoreboard ?? path.join(root, "verifier-scoreboard.yaml");
  const adoptionsPath =
    parsed.adoptions ?? path.join(root, "federated-adoptions.yaml");

  const board = await readScoreboard(scoreboardPath);
  const adoptions = await readAdoptions(adoptionsPath);
  const limit = parsed.limit;
  const entries =
    limit !== undefined && limit < board.length
      ? board.slice(-limit)
      : board;

  const kept = board.filter((e) => e.status === "kept").length;
  const reverted = board.length - kept;
  const adoptionsKept = adoptions.filter((a) => a.kept).length;
  const shownAdoptions =
    limit !== undefined && limit < adoptions.length
      ? adoptions.slice(-limit)
      : adoptions;

  if (parsed.json) {
    const payload = {
      kind: "verifier-scoreboard" as const,
      paths: { scoreboard: scoreboardPath, adoptions: adoptionsPath },
      summary: {
        entries: board.length,
        kept,
        reverted,
        adoptions: adoptions.length,
        adoptionsKept,
      },
      entries: entries.map((e) => ({
        version: e.version,
        status: e.status,
        hypothesis: e.hypothesis,
        passRateBefore: e.passRateBefore,
        passRateAfter: e.passRateAfter,
        nRuns: e.nRuns,
        meanScore: e.meanScore,
        rulesetHash: e.rulesetHash,
        createdAt: e.createdAt,
        signedWith: sigKind(e.ownerSignature),
        ...(e.ruleNames !== undefined ? { ruleNames: e.ruleNames } : {}),
      })),
      adoptions: shownAdoptions.map((a) => ({
        peerId: a.peerId,
        kept: a.kept,
        adoptedAt: a.adoptedAt,
        reason: a.reason,
        sourceHypothesis: a.sourceEntry.hypothesis,
        sourceVersion: a.sourceEntry.version,
      })),
    };
    stdout.write(`${JSON.stringify(payload, null, 2)}\n`);
  } else {
    const lines: string[] = [
      "envoy scoreboard show (verifier self-evolution audit)",
      `  scoreboard: ${scoreboardPath}`,
      `  adoptions:  ${adoptionsPath}`,
      `  entries: ${board.length} (${kept} kept, ${reverted} reverted)`,
      `  federated adoptions: ${adoptions.length} (${adoptionsKept} kept)`,
      "",
    ];
    if (entries.length === 0) {
      lines.push("  (no scoreboard entries yet — run `envoy-harness self-evolve`)");
    } else {
      lines.push("  recent cycles:");
      for (const e of entries) {
        const delta = e.passRateAfter - e.passRateBefore;
        const deltaStr = `${delta >= 0 ? "+" : ""}${delta.toFixed(2)}`;
        lines.push(
          `    v${e.version} ${e.status.padEnd(8)} ${e.passRateBefore.toFixed(2)}→${e.passRateAfter.toFixed(2)} (${deltaStr})  ${sigKind(e.ownerSignature)}  ${e.hypothesis}`,
        );
      }
    }
    if (shownAdoptions.length > 0) {
      lines.push("");
      lines.push("  federated adoptions:");
      for (const a of shownAdoptions) {
        const tag = a.kept ? "kept    " : "rejected";
        const why = a.reason !== undefined ? ` — ${a.reason}` : "";
        lines.push(
          `    ${tag} peer=${a.peerId} v${a.sourceEntry.version} ${a.sourceEntry.hypothesis}${why}`,
        );
      }
    }
    lines.push("");
    stdout.write(lines.join("\n"));
  }

  return {
    subcommand: "scoreboard",
    action: "show",
    scoreboardPath,
    adoptionsPath,
    entryCount: board.length,
    adoptionCount: adoptions.length,
    kept,
    reverted,
  };
}

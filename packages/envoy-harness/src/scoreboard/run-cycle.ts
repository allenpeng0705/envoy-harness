/**
 * Shared self-evolve cycle runner for CLI + ACP/SDK hosts.
 *
 * Defaults to shadow mode (`commit: false`) so a remote ACP
 * client cannot rewrite rules without an explicit opt-in.
 */

import * as path from "node:path";

import type { ModelAdapter } from "../model.js";
import { createFeedbackStore } from "../feedback/index.js";
import { createVerifyFailureJournal } from "../verifier/failure-journal.js";
import { DEFAULT_RULES } from "../verifier/rules/index.js";
import {
  createDefaultFederatedPeerSource,
  FederatedScoreboard,
} from "./federated.js";
import { resolveOwnerPrivateKeyPem } from "./owner-key.js";
import {
  DefaultBenchmarkRunner,
  loadRulesetFromFile,
  ModelHypothesisProvider,
  SelfEvolve,
  type RunOneCycleResult,
  type SelfEvolvePaths,
} from "./self-evolve.js";
import { sharedBenchmarkPath } from "./shared-benchmark.js";

export interface RunSelfEvolveCycleInput {
  model: ModelAdapter;
  /** Workspace root; paths default under `<cwd>/.envoymesh/`. */
  cwd: string;
  /** When true, commit an improving candidate. Default false (shadow). */
  commit?: boolean;
  /**
   * When true, pull federated candidates from `.envoymesh/peers/`
   * plus HTTP roots in `federated-peers.json` / `ENVOY_FEDERATED_PEERS`.
   */
  pull?: boolean;
  peerId?: string;
  /** Override individual paths. */
  paths?: Partial<SelfEvolvePaths>;
  /** Optional PKCS#8 PEM; else env / key file. */
  ownerPrivateKeyPem?: string;
  recentFailureWindow?: number;
}

export interface RunSelfEvolveCycleResult {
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
  paths: SelfEvolvePaths;
  federated?: {
    skipped: boolean;
    /** Local gate said kept. */
    adopted: number;
    /** Actually written to verifier-rules.json (only when commit). */
    rulesCommitted: number;
    rejected: number;
    filtered: number;
  };
  cycle: RunOneCycleResult;
}

/** Resolve default self-evolve paths under `<cwd>/.envoymesh/`. */
export function defaultSelfEvolvePaths(
  cwd: string,
  overrides: Partial<SelfEvolvePaths> = {},
): SelfEvolvePaths {
  const root = path.join(cwd, ".envoymesh");
  return {
    scoreboard:
      overrides.scoreboard ?? path.join(root, "verifier-scoreboard.yaml"),
    snapshotDir: overrides.snapshotDir ?? path.join(root, "snapshots"),
    benchmark: overrides.benchmark ?? sharedBenchmarkPath(),
    ruleset: overrides.ruleset ?? path.join(root, "verifier-rules.json"),
    agentsMd: overrides.agentsMd ?? path.join(root, "AGENTS.md"),
  };
}

/**
 * Run one self-evolve cycle (+ optional federated pull/adopt).
 */
export async function runSelfEvolveCycle(
  input: RunSelfEvolveCycleInput,
): Promise<RunSelfEvolveCycleResult> {
  const cwd = input.cwd;
  const root = path.join(cwd, ".envoymesh");
  const paths = defaultSelfEvolvePaths(cwd, input.paths ?? {});
  const adoptionsFile = path.join(root, "federated-adoptions.yaml");

  const ownerPrivateKeyPem =
    input.ownerPrivateKeyPem ?? (await resolveOwnerPrivateKeyPem());

  const committed = await loadRulesetFromFile(paths.ruleset, DEFAULT_RULES);
  const currentRules = committed ?? DEFAULT_RULES;

  const feedbackStore = createFeedbackStore({
    dir: path.join(root, "feedback"),
  });
  const failureJournal = createVerifyFailureJournal(root);

  const evolve = new SelfEvolve({
    paths,
    currentRules,
    hypothesisProvider: new ModelHypothesisProvider(input.model),
    benchmarkRunner: new DefaultBenchmarkRunner(),
    shadowMode: input.commit !== true,
    feedbackProvider: {
      async list(opts) {
        const all = await feedbackStore.list();
        const limit = opts?.limit ?? all.length;
        return all.slice(-limit);
      },
    },
    taskFailureProvider: {
      async list(opts) {
        return failureJournal.list(opts);
      },
    },
    ...(input.recentFailureWindow !== undefined
      ? { recentFailureWindow: input.recentFailureWindow }
      : {}),
    ...(ownerPrivateKeyPem !== undefined
      ? { ownerPrivateKeyPem }
      : {}),
  });

  const cycle = await evolve.runOneCycle();

  let federated: RunSelfEvolveCycleResult["federated"];
  if (input.pull === true) {
    const peerSource = await createDefaultFederatedPeerSource(root);
    const fed = new FederatedScoreboard(peerSource);
    const pullResult = await fed.pull({ optIn: true });
    if (!pullResult.skipped) {
      const adoptResult = await fed.adopt(pullResult, evolve, {
        adoptionsFile,
        apply: input.commit === true,
        ...(input.peerId !== undefined ? { peerId: input.peerId } : {}),
      });
      federated = {
        skipped: false,
        adopted: adoptResult.adopted.length,
        rulesCommitted: adoptResult.applied.length,
        rejected: adoptResult.rejected.length,
        filtered: pullResult.rejected.length,
      };
    } else {
      federated = {
        skipped: true,
        adopted: 0,
        rulesCommitted: 0,
        rejected: 0,
        filtered: 0,
      };
    }
  }

  const signedWith = cycle.entry.ownerSignature.startsWith("ed25519:")
    ? ("ed25519" as const)
    : ("sha256" as const);

  return {
    kept: cycle.kept,
    version: cycle.entry.version,
    hypothesis: cycle.entry.hypothesis,
    status: cycle.entry.status,
    passRateBefore: cycle.entry.passRateBefore,
    passRateAfter: cycle.entry.passRateAfter,
    nRuns: cycle.entry.nRuns,
    rulesetHash: cycle.entry.rulesetHash,
    shadowMode: input.commit !== true,
    signedWith,
    paths,
    ...(federated !== undefined ? { federated } : {}),
    cycle,
  };
}

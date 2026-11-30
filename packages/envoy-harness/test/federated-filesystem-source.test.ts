import { promises as fs } from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

import { afterEach, beforeEach, describe, expect, it } from "vitest";

import {
  DEFAULT_RULES,
  FederatedScoreboard,
  FileSystemPeerSource,
  generateOwnerKeyPair,
  SelfEvolve,
  resolveRuleNames,
  signEntry,
  writeBenchmark,
  writeScoreboard,
  type BenchmarkRunner,
  type HypothesisProvider,
  type ScoreboardEntry,
  type SelfEvolvePaths,
} from "../src/index.js";

const PEER_KEYS = generateOwnerKeyPair();

let tmpDir: string;

beforeEach(async () => {
  tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "envoy-fs-peer-"));
});

afterEach(async () => {
  await fs.rm(tmpDir, { recursive: true, force: true });
});

async function writePeerScoreboard(
  peerDir: string,
  base: Omit<ScoreboardEntry, "ownerSignature">,
): Promise<void> {
  await fs.mkdir(peerDir, { recursive: true });
  const entry: ScoreboardEntry = {
    ...base,
    ownerSignature: await signEntry(base, {
      privateKeyPem: PEER_KEYS.privateKeyPem,
    }),
  };
  await writeScoreboard(
    path.join(peerDir, "verifier-scoreboard.yaml"),
    [entry],
  );
  await fs.writeFile(
    path.join(peerDir, "owner.pub.pem"),
    PEER_KEYS.publicKeyPem,
    "utf8",
  );
}

describe("FileSystemPeerSource + federated adopt with ruleNames", () => {
  it("discovers peer scoreboards under peers/<id>/", async () => {
    const peerDir = path.join(tmpDir, "peers", "alice");
    await writePeerScoreboard(peerDir, {
      version: 1,
      hypothesis: "keep non-empty",
      rulesetHash: "h",
      meanScore: 0.9,
      passRateBefore: 0.5,
      passRateAfter: 0.9,
      nRuns: 4,
      status: "kept",
      createdAt: "2026-08-18T00:00:00.000Z",
      ruleNames: DEFAULT_RULES.map((r) => r.name),
    });

    const source = new FileSystemPeerSource(path.join(tmpDir, "peers"));
    const boards = await source.fetchScoreboards();
    expect(boards).toHaveLength(1);
    expect(boards[0]?.peerId).toBe("alice");
    expect(boards[0]?.publicKeyPem).toContain("BEGIN PUBLIC KEY");
    expect(boards[0]?.entries[0]?.ruleNames).toEqual(
      DEFAULT_RULES.map((r) => r.name),
    );
  });

  it("resolveRuleNames reports rules and missing names", () => {
    const resolved = resolveRuleNames(
      ["non-empty-content", "nope"],
      DEFAULT_RULES,
    );
    expect(resolved.rules.map((r) => r.name)).toEqual(["non-empty-content"]);
    expect(resolved.missing).toEqual(["nope"]);
  });

  it("adopt evaluates candidates that ship ruleNames", async () => {
    const paths: SelfEvolvePaths = {
      scoreboard: path.join(tmpDir, "scoreboard.yaml"),
      snapshotDir: path.join(tmpDir, "snapshots"),
      benchmark: path.join(tmpDir, "benchmark.yaml"),
      ruleset: path.join(tmpDir, "ruleset.json"),
      agentsMd: path.join(tmpDir, "AGENTS.md"),
    };
    await writeBenchmark(paths.benchmark, {
      name: "t",
      tasks: [{ id: "t1", objective: "x", stubKind: "ok" }],
    });

    const peerDir = path.join(tmpDir, "peers", "bob");
    await writePeerScoreboard(peerDir, {
      version: 1,
      hypothesis: "subset rules",
      rulesetHash: "h",
      meanScore: 0.9,
      passRateBefore: 0.4,
      passRateAfter: 0.9,
      nRuns: 4,
      status: "kept",
      createdAt: "2026-08-18T00:00:00.000Z",
      ruleNames: DEFAULT_RULES.map((r) => r.name),
    });

    let rates = [0.4, 0.9];
    const runner: BenchmarkRunner = {
      async run() {
        const passRate = rates.shift() ?? 0.5;
        return {
          passRate,
          meanScore: passRate,
          nRuns: 1,
          tasks: [{ id: "t1", pass: passRate > 0.5 }],
        };
      },
    };
    const provider: HypothesisProvider = {
      async proposeHypothesis() {
        return null;
      },
    };
    const evolve = new SelfEvolve({
      paths,
      currentRules: DEFAULT_RULES,
      hypothesisProvider: provider,
      benchmarkRunner: runner,
      shadowMode: true,
    });
    const fed = new FederatedScoreboard(
      new FileSystemPeerSource(path.join(tmpDir, "peers")),
    );
    const pull = await fed.pull({ optIn: true });
    expect(pull.validatedCandidates.length).toBe(1);
    expect(pull.validatedCandidates[0]?.peerId).toBe("bob");
    const adopt = await fed.adopt(pull, evolve, {
      adoptionsFile: path.join(tmpDir, "adoptions.yaml"),
    });
    // Improvement 0.4 → 0.9 should keep (shadow: not applied)
    expect(adopt.adopted.length).toBe(1);
    expect(adopt.applied.length).toBe(0);
    expect(adopt.adopted[0]?.applied).toBe(false);
  });

  it("apply:true commits winning federated rules", async () => {
    const paths: SelfEvolvePaths = {
      scoreboard: path.join(tmpDir, "scoreboard.yaml"),
      snapshotDir: path.join(tmpDir, "snapshots"),
      benchmark: path.join(tmpDir, "benchmark.yaml"),
      ruleset: path.join(tmpDir, "ruleset.json"),
      agentsMd: path.join(tmpDir, "AGENTS.md"),
    };
    await writeBenchmark(paths.benchmark, {
      name: "t",
      tasks: [{ id: "t1", objective: "x", stubKind: "ok" }],
    });
    await fs.writeFile(paths.ruleset, "INITIAL", "utf8");

    const peerDir = path.join(tmpDir, "peers", "carol");
    await writePeerScoreboard(peerDir, {
      version: 1,
      hypothesis: "apply me",
      rulesetHash: "h",
      meanScore: 0.9,
      passRateBefore: 0.4,
      passRateAfter: 0.9,
      nRuns: 4,
      status: "kept",
      createdAt: "2026-08-18T00:00:00.000Z",
      ruleNames: DEFAULT_RULES.map((r) => r.name),
    });

    let rates = [0.4, 0.9];
    const runner: BenchmarkRunner = {
      async run() {
        const passRate = rates.shift() ?? 0.5;
        return {
          passRate,
          meanScore: passRate,
          nRuns: 1,
          tasks: [{ id: "t1", pass: passRate > 0.5 }],
        };
      },
    };
    const evolve = new SelfEvolve({
      paths,
      currentRules: DEFAULT_RULES,
      hypothesisProvider: { async proposeHypothesis() { return null; } },
      benchmarkRunner: runner,
      shadowMode: false,
    });
    const fed = new FederatedScoreboard(
      new FileSystemPeerSource(path.join(tmpDir, "peers")),
    );
    const pull = await fed.pull({ optIn: true });
    const adopt = await fed.adopt(pull, evolve, { apply: true });
    expect(adopt.adopted.length).toBe(1);
    expect(adopt.applied.length).toBe(1);
    const live = await fs.readFile(paths.ruleset, "utf8");
    expect(live).not.toBe("INITIAL");
  });
});

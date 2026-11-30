import { promises as fs } from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import {
  appendAdoption,
  appendEntry,
  generateOwnerKeyPair,
  readAdoptions,
  readScoreboard,
  signEntry,
  type FederatedAdoptionRecord,
  type ScoreboardEntry,
} from "../../src/index.js";

const keys = generateOwnerKeyPair();
let tmpDir: string;

afterEach(async () => {
  if (tmpDir) await fs.rm(tmpDir, { recursive: true, force: true });
});

async function makeEntry(version: number): Promise<ScoreboardEntry> {
  const base = {
    version,
    hypothesis: `h${version}`,
    rulesetHash: "abc",
    meanScore: 0.5,
    passRateBefore: 0.4,
    passRateAfter: 0.5,
    nRuns: 1,
    status: "kept" as const,
    createdAt: "2026-08-18T00:00:00.000Z",
  };
  return {
    ...base,
    ownerSignature: await signEntry(base, {
      privateKeyPem: keys.privateKeyPem,
    }),
  };
}

function makeAdoption(n: number): FederatedAdoptionRecord {
  return {
    peerId: `peer-${n}`,
    sourceEntry: {
      version: n,
      hypothesis: `hyp-${n}`,
      rulesetHash: "h",
      passRateAfter: 0.8,
      ownerSignature: "sig",
    },
    kept: n % 2 === 0,
    adoptedAt: "2026-08-18T01:00:00.000Z",
  };
}

describe("appendEntry concurrency", () => {
  it("serializes concurrent appends without losing entries", async () => {
    tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "envoy-sb-lock-"));
    const file = path.join(tmpDir, "scoreboard.yaml");
    const entries = await Promise.all(
      [1, 2, 3, 4, 5, 6, 7, 8].map((v) => makeEntry(v)),
    );
    await Promise.all(entries.map((e) => appendEntry(file, e)));
    const board = await readScoreboard(file);
    expect(board).toHaveLength(8);
    expect(board.map((e) => e.version).sort((a, b) => a - b)).toEqual([
      1, 2, 3, 4, 5, 6, 7, 8,
    ]);
  });
});

describe("appendAdoption concurrency", () => {
  it("serializes concurrent appends without losing records", async () => {
    tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "envoy-adopt-lock-"));
    const file = path.join(tmpDir, "federated-adoptions.yaml");
    const records = [1, 2, 3, 4, 5, 6, 7, 8].map(makeAdoption);
    await Promise.all(records.map((r) => appendAdoption(file, r)));
    const listed = await readAdoptions(file);
    expect(listed).toHaveLength(8);
    expect(
      listed.map((a) => a.sourceEntry.version).sort((a, b) => a - b),
    ).toEqual([1, 2, 3, 4, 5, 6, 7, 8]);
  });
});

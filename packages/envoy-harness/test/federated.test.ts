/**
 * Federated scoreboard tests (§13.3, F6.1).
 *
 * Covers F6.1 only: the PeerSource seam, the filter+verify
 * pass, and the opt-in default. The local 5-step gate
 * (F6.2) and adoption records (F6.3) land in separate
 * sub-chunks; their tests live in their own files.
 *
 * **Test isolation:** every test uses a fresh
 * `FederatedScoreboard` with a fresh `PeerSource`. No
 * shared state.
 */

import { describe, expect, it } from "vitest";

import {
  FederatedScoreboard,
  generateOwnerKeyPair,
  LocalPeerSource,
  signEntry,
  type OwnerKeyPair,
  type PeerScoreboard,
  type PeerSource,
  type ScoreboardEntry,
} from "../src/index.js";

const PEER_KEYS: OwnerKeyPair = generateOwnerKeyPair();

/** Build a properly-signed scoreboard entry for tests. */
async function makeEntry(
  overrides: Partial<Omit<ScoreboardEntry, "ownerSignature">> = {},
): Promise<ScoreboardEntry> {
  const base = {
    version: 1,
    hypothesis: "h",
    rulesetHash: "abc",
    meanScore: 0.8,
    passRateBefore: 0.6,
    passRateAfter: 0.8,
    nRuns: 10,
    status: "kept" as const,
    createdAt: "2026-08-18T00:00:00.000Z",
  };
  const merged = { ...base, ...overrides };
  const sig = await signEntry(merged, {
    privateKeyPem: PEER_KEYS.privateKeyPem,
  });
  return { ...merged, ownerSignature: sig };
}

/** Build a peer scoreboard from a list of entries. */
function makePeer(
  peerId: string,
  entries: ScoreboardEntry[],
): PeerScoreboard {
  return {
    peerId,
    entries,
    publicKeyPem: PEER_KEYS.publicKeyPem,
  };
}

/** A `PeerSource` that returns the given scoreboards. */
class MockPeerSource implements PeerSource {
  constructor(private readonly scoreboards: PeerScoreboard[]) {}
  async fetchScoreboards(): Promise<ReadonlyArray<PeerScoreboard>> {
    return this.scoreboards;
  }
}

/** A `PeerSource` that throws on fetch. */
class FailingPeerSource implements PeerSource {
  async fetchScoreboards(): Promise<ReadonlyArray<PeerScoreboard>> {
    throw new Error("transport error");
  }
}

// ---------------------------------------------------------------------------
// LocalPeerSource (the v0 default)
// ---------------------------------------------------------------------------

describe("LocalPeerSource", () => {
  it("returns an empty list (no network in v0)", async () => {
    const src = new LocalPeerSource();
    const result = await src.fetchScoreboards();
    expect(result).toEqual([]);
  });
});

// ---------------------------------------------------------------------------
// FederatedScoreboard.pull — opt-in default
// ---------------------------------------------------------------------------

describe("FederatedScoreboard.pull: opt-in default", () => {
  it("is a no-op when optIn is not set", async () => {
    const peer = makePeer("p1", [await makeEntry()]);
    const fed = new FederatedScoreboard(new MockPeerSource([peer]));
    const result = await fed.pull();
    expect(result.skipped).toBe(true);
    expect(result.validatedCandidates).toEqual([]);
    expect(result.rejected).toEqual([]);
  });

  it("is a no-op when optIn is false", async () => {
    const peer = makePeer("p1", [await makeEntry()]);
    const fed = new FederatedScoreboard(new MockPeerSource([peer]));
    const result = await fed.pull({ optIn: false });
    expect(result.skipped).toBe(true);
    expect(result.validatedCandidates).toEqual([]);
  });

  it("queries the source when optIn is true", async () => {
    const peer = makePeer("p1", [await makeEntry()]);
    const fed = new FederatedScoreboard(new MockPeerSource([peer]));
    const result = await fed.pull({ optIn: true });
    expect(result.skipped).toBe(false);
    expect(result.validatedCandidates).toHaveLength(1);
    expect(result.validatedCandidates[0]?.peerId).toBe("p1");
  });
});

// ---------------------------------------------------------------------------
// FederatedScoreboard.pull — filter
// ---------------------------------------------------------------------------

describe("FederatedScoreboard.pull: filter", () => {
  it("drops entries with status !== 'kept'", async () => {
    const kept = await makeEntry({ status: "kept", version: 1 });
    const reverted = await makeEntry({ status: "reverted", version: 2 });
    const peer = makePeer("p1", [kept, reverted]);
    const fed = new FederatedScoreboard(new MockPeerSource([peer]));
    const result = await fed.pull({ optIn: true });
    expect(result.validatedCandidates.map((c) => c.entry.version)).toEqual([1]);
    expect(result.rejected).toHaveLength(1);
    expect(result.rejected[0]?.reason).toBe("status=reverted");
  });
});

// ---------------------------------------------------------------------------
// FederatedScoreboard.pull — signature verify
// ---------------------------------------------------------------------------

describe("FederatedScoreboard.pull: signature verify", () => {
  it("accepts a properly-signed Ed25519 entry with peer pubkey", async () => {
    const entry = await makeEntry();
    const peer = makePeer("p1", [entry]);
    const fed = new FederatedScoreboard(new MockPeerSource([peer]));
    const result = await fed.pull({ optIn: true });
    expect(result.validatedCandidates).toHaveLength(1);
    expect(result.rejected).toEqual([]);
  });

  it("rejects legacy SHA-256 signatures (forgeable across peers)", async () => {
    const base = {
      version: 1,
      hypothesis: "legacy",
      rulesetHash: "abc",
      meanScore: 0.8,
      passRateBefore: 0.6,
      passRateAfter: 0.8,
      nRuns: 10,
      status: "kept" as const,
      createdAt: "2026-08-18T00:00:00.000Z",
    };
    const prevPem = process.env["ENVOY_OWNER_PRIVATE_KEY_PEM"];
    const prevPath = process.env["ENVOY_OWNER_KEY_PATH"];
    delete process.env["ENVOY_OWNER_PRIVATE_KEY_PEM"];
    delete process.env["ENVOY_OWNER_KEY_PATH"];
    try {
      const sig = await signEntry(base);
      expect(sig.startsWith("ed25519:")).toBe(false);
      const entry: ScoreboardEntry = { ...base, ownerSignature: sig };
      const peer = makePeer("p1", [entry]);
      const fed = new FederatedScoreboard(new MockPeerSource([peer]));
      const result = await fed.pull({ optIn: true });
      expect(result.validatedCandidates).toHaveLength(0);
      expect(result.rejected[0]?.reason).toMatch(/signature-not-ed25519/);
    } finally {
      if (prevPem !== undefined) process.env["ENVOY_OWNER_PRIVATE_KEY_PEM"] = prevPem;
      if (prevPath !== undefined) process.env["ENVOY_OWNER_KEY_PATH"] = prevPath;
    }
  });

  it("rejects when peer public key is missing", async () => {
    const entry = await makeEntry();
    const peer: PeerScoreboard = { peerId: "p1", entries: [entry] };
    const fed = new FederatedScoreboard(new MockPeerSource([peer]));
    const result = await fed.pull({ optIn: true });
    expect(result.validatedCandidates).toHaveLength(0);
    expect(result.rejected[0]?.reason).toMatch(/peer-public-key-missing/);
  });

  it("rejects an entry with a tampered signature", async () => {
    const entry = await makeEntry();
    const tampered: ScoreboardEntry = {
      ...entry,
      hypothesis: "totally-different-hypothesis",
    };
    const peer = makePeer("p1", [tampered]);
    const fed = new FederatedScoreboard(new MockPeerSource([peer]));
    const result = await fed.pull({ optIn: true });
    expect(result.validatedCandidates).toHaveLength(0);
    expect(result.rejected).toHaveLength(1);
    expect(result.rejected[0]?.reason).toBe("signature-invalid");
  });

  it("rejects an entry with a zeroed non-ed25519 signature", async () => {
    const entry = await makeEntry();
    const zeroed: ScoreboardEntry = { ...entry, ownerSignature: "0".repeat(64) };
    const peer = makePeer("p1", [zeroed]);
    const fed = new FederatedScoreboard(new MockPeerSource([peer]));
    const result = await fed.pull({ optIn: true });
    expect(result.rejected[0]?.reason).toMatch(/signature-not-ed25519/);
  });
});

// ---------------------------------------------------------------------------
// FederatedScoreboard.pull — fan-in
// ---------------------------------------------------------------------------

describe("FederatedScoreboard.pull: fan-in across peers", () => {
  it("aggregates entries from multiple peers", async () => {
    const p1 = makePeer("p1", [await makeEntry({ version: 1 })]);
    const p2 = makePeer("p2", [await makeEntry({ version: 2 })]);
    const fed = new FederatedScoreboard(new MockPeerSource([p1, p2]));
    const result = await fed.pull({ optIn: true });
    expect(
      result.validatedCandidates.map((c) => c.entry.version).sort(),
    ).toEqual([1, 2]);
  });

  it("respects maxCandidates (caps the total)", async () => {
    const entries = await Promise.all(
      [1, 2, 3, 4, 5].map((v) => makeEntry({ version: v })),
    );
    const peer = makePeer("p1", entries);
    const fed = new FederatedScoreboard(new MockPeerSource([peer]));
    const result = await fed.pull({ optIn: true, maxCandidates: 2 });
    expect(result.validatedCandidates).toHaveLength(2);
  });
});

// ---------------------------------------------------------------------------
// FederatedScoreboard.pull — error handling
// ---------------------------------------------------------------------------

describe("FederatedScoreboard.pull: error handling", () => {
  it("does not throw when the PeerSource fails (transport error)", async () => {
    const fed = new FederatedScoreboard(new FailingPeerSource());
    const result = await fed.pull({ optIn: true });
    expect(result.validatedCandidates).toEqual([]);
    expect(result.skipped).toBe(false);
  });
});

/**
 * Federated scoreboard (§13.3 of the design).
 *
 * **The promise.** A peer running envoy-harness can opt in
 * to a federated scoreboard: pulling rules that have been
 * validated by other peers running envoy-harness, on similar
 * tasks. The pull is opt-in (never push), and the local
 * 5-step protocol is the final gate.
 *
 * **The 3-step pull protocol (v0):**
 *
 * 1. **Fetch.** Query bonded peers for their public scoreboard.
 *    v0: in-memory stub (`LocalPeerSource`). Phase 2: libp2p pubsub.
 * 2. **Filter.** Drop entries with `status !== 'kept'`. Verify
 *    each entry's signature (`verifyEntrySignature`).
 * 3. **Adopt or reject.** Run the local 5-step protocol
 *    against each validated candidate. Adopt iff the local
 *    pass rate is strictly greater than the local baseline.
 *    The result is recorded in `federated-adoptions.yaml`
 *    (the audit trail: "we tried X, the local protocol
 *    said yes/no").
 *
 * **Why pull is opt-in (and push is never a thing):**
 * the design's safety story rests on local evaluation as
 * the final gate. Auto-pushed rules would let a malicious
 * peer inject code paths; the operator must consciously
 * opt in to the federated layer.
 *
 * **Why a stub `PeerSource` in v0:** Phase 2 (mesh-native)
 * is the right place to wire libp2p pubsub. v0 needs the
 * class shape, the type contracts, and the local 5-step
 * gate so the federated layer is correct on its own; the
 * network transport is a separate concern.
 *
 * **Stability:** `PeerSource` is the extension surface. New
 * transports (libp2p, HTTPS webhook, IPFS) implement it.
 * `FederatedScoreboard` is closed to modification; the
 * algorithm is per design §13.3 and changes require a
 * design revision.
 */

import { promises as fs } from "node:fs";
import * as path from "node:path";

import {
  appendAdoption,
  parseScoreboardYaml,
  readScoreboard,
  verifyEntrySignature,
} from "./storage.js";
import type { FederatedAdoptionRecord, ScoreboardEntry } from "./types.js";
import type { Hypothesis, SelfEvolve } from "./self-evolve.js";
import type { VerifierRule } from "../verifier/types.js";

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

/**
 * A peer's public scoreboard. Only the entries that the peer
 * chose to publish are included; the rest stay private.
 * v0: every entry in the scoreboard is public; Phase 2
 * adds a per-entry `public: boolean` field.
 */
export interface PeerScoreboard {
  /** Stable peer id (e.g. peer DID or libp2p peer id). */
  peerId: string;
  /** The peer's published entries, oldest first. */
  entries: ReadonlyArray<ScoreboardEntry>;
  /**
   * Optional SPKI Ed25519 public PEM for verifying
   * `ed25519:…` ownerSignatures on pulled entries.
   */
  publicKeyPem?: string;
}

/**
 * Where to fetch peer scoreboards from. v0 implementations:
 * - `LocalPeerSource` (no network; returns []).
 * - `MockPeerSource` (test fixture; returns predetermined entries).
 * Phase 2: a `Libp2pPeerSource` that subscribes to a pubsub
 * topic and collects responses.
 *
 * **Why a single `fetchScoreboards` method?** the pull
 * protocol is a one-shot request, not a stream. Phase 2
 * may add streaming / subscription semantics via a
 * different method.
 */
export interface PeerSource {
  /**
   * Fetch the current public scoreboards from bonded peers.
   * May return an empty list (no peers, no response yet).
   * May throw on transport errors; the caller is expected
   * to log and continue.
   */
  fetchScoreboards(): Promise<ReadonlyArray<PeerScoreboard>>;
}

// ---------------------------------------------------------------------------
// Default PeerSource implementations
// ---------------------------------------------------------------------------

/**
 * The default `PeerSource`: no network, returns an empty list.
 * v0 has no mesh; the federated pull is a no-op until Phase 2
 * wires a real source.
 *
 * **Why this exists:** callers can wire a `FederatedScoreboard`
 * without conditional checks. The federated layer is "always
 * there, but returns nothing until you give it a real source".
 */
export class LocalPeerSource implements PeerSource {
  async fetchScoreboards(): Promise<ReadonlyArray<PeerScoreboard>> {
    return [];
  }
}

/**
 * Fan-in multiple PeerSources (filesystem + HTTP, etc.).
 * Transport errors on one source do not abort the others.
 */
export class CompositePeerSource implements PeerSource {
  constructor(private readonly sources: ReadonlyArray<PeerSource>) {}

  async fetchScoreboards(): Promise<ReadonlyArray<PeerScoreboard>> {
    const out: PeerScoreboard[] = [];
    for (const src of this.sources) {
      try {
        const boards = await src.fetchScoreboards();
        for (const b of boards) out.push(b);
      } catch {
        // skip failing transport
      }
    }
    return out;
  }
}

/**
 * Read peer scoreboards from the local filesystem.
 *
 * Layout (default under `.envoymesh/peers/`):
 * ```
 * peers/<peerId>/verifier-scoreboard.yaml
 * ```
 *
 * Or pass explicit `{ peerId, scoreboardPath }` roots.
 * This closes the "LocalPeerSource always empty" gap for
 * operators who sync peer scoreboards via git/rsync without
 * waiting on libp2p.
 */
export class FileSystemPeerSource implements PeerSource {
  private readonly roots: ReadonlyArray<{
    peerId: string;
    scoreboardPath: string;
  }>;

  constructor(
    rootsOrDir:
      | string
      | ReadonlyArray<{ peerId: string; scoreboardPath: string }>,
  ) {
    if (typeof rootsOrDir === "string") {
      this.roots = [];
      this.peersDir = rootsOrDir;
    } else {
      this.roots = rootsOrDir;
      this.peersDir = undefined;
    }
  }

  private readonly peersDir: string | undefined;

  async fetchScoreboards(): Promise<ReadonlyArray<PeerScoreboard>> {
    const roots =
      this.peersDir !== undefined
        ? await this.#discover(this.peersDir)
        : this.roots;
    const out: PeerScoreboard[] = [];
    for (const r of roots) {
      try {
        const entries = await readScoreboard(r.scoreboardPath);
        let publicKeyPem: string | undefined;
        const pubPath = path.join(
          path.dirname(r.scoreboardPath),
          "owner.pub.pem",
        );
        try {
          publicKeyPem = await fs.readFile(pubPath, "utf8");
        } catch {
          // optional
        }
        out.push({
          peerId: r.peerId,
          entries,
          ...(publicKeyPem !== undefined ? { publicKeyPem } : {}),
        });
      } catch {
        // Missing / unreadable — skip that peer.
      }
    }
    return out;
  }

  async #discover(
    dir: string,
  ): Promise<Array<{ peerId: string; scoreboardPath: string }>> {
    try {
      const names = await fs.readdir(dir);
      const roots: Array<{ peerId: string; scoreboardPath: string }> = [];
      for (const name of names) {
        const scoreboardPath = path.join(
          dir,
          name,
          "verifier-scoreboard.yaml",
        );
        try {
          await fs.access(scoreboardPath);
          roots.push({ peerId: name, scoreboardPath });
        } catch {
          // no scoreboard in this peer dir
        }
      }
      return roots;
    } catch {
      return [];
    }
  }
}

/** One HTTP federated peer root (file / env JSON). */
export interface FederatedHttpPeerConfig {
  peerId: string;
  url: string;
  publicKeyPem?: string;
  publicKeyUrl?: string;
}

/**
 * Load HTTP peer roots from `.envoymesh/federated-peers.json`
 * and/or `ENVOY_FEDERATED_PEERS` (JSON array of the same shape).
 */
export async function loadFederatedHttpPeerConfigs(
  rootDir: string,
  env: NodeJS.ProcessEnv = process.env,
): Promise<ReadonlyArray<FederatedHttpPeerConfig>> {
  const out: FederatedHttpPeerConfig[] = [];
  const filePath = path.join(rootDir, "federated-peers.json");
  try {
    const raw = await fs.readFile(filePath, "utf8");
    const parsed = JSON.parse(raw) as unknown;
    if (Array.isArray(parsed)) {
      for (const item of parsed) {
        const c = normalizeHttpPeerConfig(item);
        if (c !== undefined) out.push(c);
      }
    }
  } catch {
    // missing / invalid file — ok
  }
  const envRaw = env["ENVOY_FEDERATED_PEERS"]?.trim();
  if (envRaw !== undefined && envRaw.length > 0) {
    try {
      const parsed = JSON.parse(envRaw) as unknown;
      if (Array.isArray(parsed)) {
        for (const item of parsed) {
          const c = normalizeHttpPeerConfig(item);
          if (c !== undefined) out.push(c);
        }
      }
    } catch {
      // ignore bad env JSON
    }
  }
  return out;
}

function normalizeHttpPeerConfig(item: unknown): FederatedHttpPeerConfig | undefined {
  if (item === null || typeof item !== "object" || Array.isArray(item)) {
    return undefined;
  }
  const o = item as Record<string, unknown>;
  const peerId =
    typeof o["peerId"] === "string"
      ? o["peerId"]
      : typeof o["id"] === "string"
        ? o["id"]
        : undefined;
  const url = typeof o["url"] === "string" ? o["url"] : undefined;
  if (peerId === undefined || url === undefined) return undefined;
  if (peerId.length === 0 || url.length === 0) return undefined;
  return {
    peerId,
    url,
    ...(typeof o["publicKeyPem"] === "string"
      ? { publicKeyPem: o["publicKeyPem"] }
      : {}),
    ...(typeof o["publicKeyUrl"] === "string"
      ? { publicKeyUrl: o["publicKeyUrl"] }
      : {}),
  };
}

/**
 * Fetch peer scoreboards over HTTP(S).
 *
 * Each root is `{ peerId, url }` where `url` returns the YAML
 * body of `verifier-scoreboard.yaml`. Optional `publicKeyPem`
 * or `publicKeyUrl` enables Ed25519 verify on pull.
 *
 * This is the production-shaped network PeerSource without
 * pulling libp2p into package1.
 */
/** Default HTTP pull timeout (hostile/slow peers). */
export const FEDERATED_HTTP_TIMEOUT_MS = 15_000;
/** Cap scoreboard / pubkey body size (~2 MiB). */
export const FEDERATED_HTTP_MAX_BYTES = 2 * 1024 * 1024;

async function fetchTextCapped(
  url: string,
  fetchImpl: typeof fetch,
  opts: { timeoutMs: number; maxBytes: number },
): Promise<string | undefined> {
  const ac = new AbortController();
  const timer = setTimeout(() => ac.abort(), opts.timeoutMs);
  try {
    const res = await fetchImpl(url, { signal: ac.signal });
    if (!res.ok) return undefined;
    const buf = await res.arrayBuffer();
    if (buf.byteLength > opts.maxBytes) {
      throw new Error(
        `federated HTTP body exceeds ${opts.maxBytes} bytes (${url})`,
      );
    }
    return new TextDecoder("utf8").decode(buf);
  } finally {
    clearTimeout(timer);
  }
}

export class HttpPeerSource implements PeerSource {
  private readonly timeoutMs: number;
  private readonly maxBytes: number;

  constructor(
    private readonly roots: ReadonlyArray<{
      peerId: string;
      url: string;
      publicKeyPem?: string;
      publicKeyUrl?: string;
    }>,
    private readonly fetchImpl: typeof fetch = fetch,
    opts: { timeoutMs?: number; maxBytes?: number } = {},
  ) {
    this.timeoutMs = opts.timeoutMs ?? FEDERATED_HTTP_TIMEOUT_MS;
    this.maxBytes = opts.maxBytes ?? FEDERATED_HTTP_MAX_BYTES;
  }

  async fetchScoreboards(): Promise<ReadonlyArray<PeerScoreboard>> {
    const out: PeerScoreboard[] = [];
    const fetchOpts = { timeoutMs: this.timeoutMs, maxBytes: this.maxBytes };
    for (const r of this.roots) {
      try {
        const text = await fetchTextCapped(r.url, this.fetchImpl, fetchOpts);
        if (text === undefined) continue;
        const entries = parseScoreboardYaml(text);
        let publicKeyPem = r.publicKeyPem;
        if (publicKeyPem === undefined && r.publicKeyUrl !== undefined) {
          publicKeyPem =
            (await fetchTextCapped(r.publicKeyUrl, this.fetchImpl, fetchOpts)) ??
            undefined;
        }
        out.push({
          peerId: r.peerId,
          entries,
          ...(publicKeyPem !== undefined ? { publicKeyPem } : {}),
        });
      } catch {
        // skip peer on transport / size / parse error
      }
    }
    return out;
  }
}

/**
 * Build the default pull PeerSource: filesystem peers dir
 * plus optional HTTP roots from config/env.
 */
export async function createDefaultFederatedPeerSource(
  rootDir: string,
  env: NodeJS.ProcessEnv = process.env,
): Promise<PeerSource> {
  const sources: PeerSource[] = [
    new FileSystemPeerSource(path.join(rootDir, "peers")),
  ];
  const httpConfigs = await loadFederatedHttpPeerConfigs(rootDir, env);
  if (httpConfigs.length > 0) {
    sources.push(new HttpPeerSource(httpConfigs));
  }
  return sources.length === 1 ? sources[0]! : new CompositePeerSource(sources);
}

/** Result of resolving federated rule names against a local catalog. */
export interface ResolveRuleNamesResult {
  rules: VerifierRule[];
  missing: string[];
}

/**
 * Resolve federated `ruleNames` against a local rule catalog.
 * Unknown names are reported in `missing` — callers must reject
 * partial resolution so the gate scores the peer's full claim.
 */
export function resolveRuleNames(
  names: ReadonlyArray<string>,
  catalog: ReadonlyArray<VerifierRule>,
): ResolveRuleNamesResult {
  const byName = new Map(catalog.map((r) => [r.name, r]));
  const rules: VerifierRule[] = [];
  const missing: string[] = [];
  for (const name of names) {
    const rule = byName.get(name);
    if (rule !== undefined) rules.push(rule);
    else missing.push(name);
  }
  return { rules, missing };
}

// ---------------------------------------------------------------------------
// FederatedScoreboard
// ---------------------------------------------------------------------------

/** Options for `FederatedScoreboard.pull`. */
export interface PullOptions {
  /**
   * **Opt-in is the safety net.** When `false`, `pull` is a
   * no-op and returns an empty result. Default: `false`.
   * Per design §13.3: "Pull is opt-in, never push."
   */
  optIn?: boolean;
  /**
   * Maximum number of candidates to consider per pull. Limits
   * the blast radius of a malicious or buggy peer. Default: 50.
   */
  maxCandidates?: number;
}

/** A pull candidate with its peer identity (for audit + verify). */
export interface ValidatedCandidate {
  entry: ScoreboardEntry;
  peerId: string;
  publicKeyPem?: string;
}

/** The result of a single pull. */
export interface PullResult {
  /** Candidates that passed fetch + filter + Ed25519 verify. */
  validatedCandidates: ReadonlyArray<ValidatedCandidate>;
  /** Entries that were filtered out (with reason). */
  rejected: ReadonlyArray<{ entry: ScoreboardEntry; reason: string }>;
  /** Whether the pull was a no-op (optIn: false). */
  skipped: boolean;
}

/**
 * The federated pull layer. v0 does the fetch + filter +
 * verify; F6.2 adds the local 5-step gate. The class is
 * constructed with a `PeerSource`; the local `SelfEvolve` is
 * injected in F6.2.
 */
export class FederatedScoreboard {
  private peerSource: PeerSource;

  constructor(peerSource: PeerSource) {
    this.peerSource = peerSource;
  }

  /**
   * Pull peer scoreboards. F6.1: returns the validated
   * candidates (filter + verify only). F6.2 adds the local
   * 5-step gate: each candidate runs through the local
   * protocol; adopt iff the local pass rate improves.
   *
   * **Opt-in is the default.** Pass `optIn: true` to
   * actually fetch from peers. The CLI flag is
   * `envoy self-evolve --pull` (per implementation plan F6.4).
   */
  async pull(options: PullOptions = {}): Promise<PullResult> {
    const optIn = options.optIn ?? false;
    if (!optIn) {
      return {
        validatedCandidates: [],
        rejected: [],
        skipped: true,
      };
    }

    const max = options.maxCandidates ?? 50;

    // 1. Fetch.
    let peerScoreboards: ReadonlyArray<PeerScoreboard>;
    try {
      peerScoreboards = await this.peerSource.fetchScoreboards();
    } catch {
      // Transport error. The pull is a no-op; the operator
      // can retry. We do NOT throw — a failed pull should
      // not abort the local cycle.
      return {
        validatedCandidates: [],
        rejected: [],
        skipped: false,
      };
    }

    // 2. Filter + verify. Federated trust requires Ed25519 + peer pubkey
    //    — legacy SHA-256 is integrity-only and forgeable across peers.
    const { ED25519_SIG_PREFIX } = await import("./owner-key.js");
    const validated: ValidatedCandidate[] = [];
    const rejected: Array<{ entry: ScoreboardEntry; reason: string }> = [];

    for (const peer of peerScoreboards) {
      for (const entry of peer.entries) {
        if (validated.length >= max) break;
        if (entry.status !== "kept") {
          rejected.push({ entry, reason: `status=${entry.status}` });
          continue;
        }
        if (!entry.ownerSignature.startsWith(ED25519_SIG_PREFIX)) {
          rejected.push({
            entry,
            reason: "signature-not-ed25519 — federated pull requires ed25519: signatures",
          });
          continue;
        }
        if (
          peer.publicKeyPem === undefined ||
          peer.publicKeyPem.trim().length === 0
        ) {
          rejected.push({
            entry,
            reason: "peer-public-key-missing — cannot verify ed25519 signature",
          });
          continue;
        }
        const ok = await verifyEntrySignature(entry, {
          publicKeyPem: peer.publicKeyPem,
          requireEd25519: true,
        });
        if (!ok) {
          rejected.push({ entry, reason: "signature-invalid" });
          continue;
        }
        validated.push({
          entry,
          peerId: peer.peerId,
          publicKeyPem: peer.publicKeyPem,
        });
      }
      if (validated.length >= max) break;
    }

    return {
      validatedCandidates: validated,
      rejected,
      skipped: false,
    };
  }

  /**
   * F6.2: run the local 5-step gate against each validated
   * candidate. For each, calls `SelfEvolve.runOneCycleAgainst`
   * with the candidate's hypothesis (the entry's `hypothesis`
   * text + an empty ruleChanges list — federated candidates
   * don't ship full rule bodies in v0; only the hypothesis
   * text and the operator's local re-implementation count).
   *
   * F6.3: when `adoptionsFile` is provided, every evaluated
   * candidate (kept or rejected) is appended to the file
   * — it's the audit trail of "we tried X, the local gate
   * said Y". Without `adoptionsFile`, the function still
   * returns the AdoptResult but doesn't persist.
   *
   * **Adoption criteria:** the candidate's local 5-step
   * evaluation must say `kept: true` (strict greater pass
   * rate). The audit trail of each evaluation is in the
   * main scoreboard (the cycle counter advances); the
   * "adopted" set (the candidates that passed) is returned
   * to the caller for further action.
   *
   * **Throws:** if `selfEvolve` is not set (the gate is
   * required). The caller is expected to pass it.
   */
  async adopt(
    pullResult: PullResult,
    selfEvolve: SelfEvolve,
    options: {
      adoptionsFile?: string;
      /** @deprecated Prefer per-candidate peerId from pull. */
      peerId?: string;
      /**
       * When true, commit winning candidates' rules + agentsMdDelta
       * to the live ruleset (requires host `commit: true`).
       */
      apply?: boolean;
    } = {},
  ): Promise<AdoptResult> {
    if (pullResult.skipped) {
      return {
        adopted: [],
        applied: [],
        rejected: [],
        skipped: true,
      };
    }
    const adopted: AdoptedCandidate[] = [];
    const applied: AdoptedCandidate[] = [];
    const rejected: Array<{ entry: ScoreboardEntry; reason: string }> = [];

    for (const candidate of pullResult.validatedCandidates) {
      const entry = candidate.entry;
      const peerId = candidate.peerId || options.peerId || "unknown";
      const names = entry.ruleNames ?? [];
      const resolved = resolveRuleNames(names, selfEvolve.getCurrentRules());
      if (names.length === 0) {
        const reason =
          "federated candidate carries no ruleNames — the local gate needs a concrete ruleset to evaluate";
        rejected.push({ entry, reason });
        if (options.adoptionsFile) {
          await appendAdoption(
            options.adoptionsFile,
            buildRecord(peerId, entry, undefined, false, reason),
          );
        }
        continue;
      }
      if (resolved.missing.length > 0) {
        const reason = `federated ruleNames incomplete — missing locally: ${resolved.missing.join(",")}`;
        rejected.push({ entry, reason });
        if (options.adoptionsFile) {
          await appendAdoption(
            options.adoptionsFile,
            buildRecord(peerId, entry, undefined, false, reason),
          );
        }
        continue;
      }
      const hypothesis: Hypothesis = {
        text: entry.hypothesis,
        ruleChanges: resolved.rules,
        ...(entry.agentsMdDelta !== undefined
          ? { agentsMdDelta: entry.agentsMdDelta }
          : {}),
      };
      let cycle;
      try {
        cycle = await selfEvolve.runOneCycleAgainst(hypothesis);
      } catch (err) {
        const reason = `local-cycle-error: ${(err as Error).message}`;
        rejected.push({ entry, reason });
        if (options.adoptionsFile) {
          await appendAdoption(
            options.adoptionsFile,
            buildRecord(peerId, entry, undefined, false, reason),
          );
        }
        continue;
      }
      if (cycle.kept) {
        const won: AdoptedCandidate = {
          entry,
          cycle,
          peerId,
          applied: false,
        };
        if (options.apply === true) {
          await selfEvolve.applyFederatedWinner(hypothesis);
          won.applied = true;
          applied.push(won);
        }
        adopted.push(won);
        if (options.adoptionsFile) {
          await appendAdoption(
            options.adoptionsFile,
            buildRecord(
              peerId,
              entry,
              cycle.entry,
              true,
              won.applied ? "applied" : "evaluated-kept-not-applied",
            ),
          );
        }
      } else {
        const reason = `local-pass-rate-did-not-improve: ${cycle.entry.passRateBefore.toFixed(2)} → ${cycle.entry.passRateAfter.toFixed(2)}`;
        rejected.push({ entry, reason });
        if (options.adoptionsFile) {
          await appendAdoption(
            options.adoptionsFile,
            buildRecord(peerId, entry, cycle.entry, false, reason),
          );
        }
      }
    }
    return { adopted, applied, rejected, skipped: false };
  }
}

/**
 * Build a `FederatedAdoptionRecord` from a peer's entry and
 * the local cycle that evaluated it.
 */
function buildRecord(
  peerId: string,
  sourceEntry: ScoreboardEntry,
  localEntry: import("./self-evolve.js").RunOneCycleResult["entry"] | undefined,
  kept: boolean,
  reason?: string,
): FederatedAdoptionRecord {
  return {
    peerId,
    sourceEntry: {
      version: sourceEntry.version,
      hypothesis: sourceEntry.hypothesis,
      rulesetHash: sourceEntry.rulesetHash,
      passRateAfter: sourceEntry.passRateAfter,
      ownerSignature: sourceEntry.ownerSignature,
    },
    ...(localEntry
      ? {
          localEntry: {
            version: localEntry.version,
            passRateBefore: localEntry.passRateBefore,
            passRateAfter: localEntry.passRateAfter,
          },
        }
      : {}),
    kept,
    adoptedAt: new Date().toISOString(),
    ...(reason !== undefined ? { reason } : {}),
  };
}

/** A candidate that passed the local 5-step gate. */
export interface AdoptedCandidate {
  /** The peer's scoreboard entry. */
  entry: ScoreboardEntry;
  /** The local cycle that evaluated it. */
  cycle: import("./self-evolve.js").RunOneCycleResult;
  /** Peer that published the candidate. */
  peerId: string;
  /** Whether rules/AGENTS.md were written to disk. */
  applied: boolean;
}

/** The result of a federated adoption. */
export interface AdoptResult {
  /** Local gate said kept (may or may not be applied). */
  adopted: ReadonlyArray<AdoptedCandidate>;
  /** Subset of adopted that were committed to the live ruleset. */
  applied: ReadonlyArray<AdoptedCandidate>;
  rejected: ReadonlyArray<{ entry: ScoreboardEntry; reason: string }>;
  /** True if the upstream pull was skipped. */
  skipped: boolean;
}

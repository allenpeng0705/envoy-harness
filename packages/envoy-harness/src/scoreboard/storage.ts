/**
 * Scoreboard file I/O (§13 of the design).
 *
 * **Format:** YAML. The scoreboard is a list of entries;
 * each entry is the shape defined in `types.ts`. The file
 * is round-trip-stable: read → write produces identical
 * content (modulo whitespace, which is normalized on write).
 *
 * **Atomic writes:** every write goes through a temp file
 * + rename. A crash mid-write leaves the previous scoreboard
 * intact. (A crash mid-read is impossible — read is
 * synchronous until the buffer is in memory.)
 *
 * **Why a separate module from types?** The types are pure
 * data; the file I/O is impure. Keeping them apart means
 * tests can construct scoreboards without touching disk.
 *
 * **Stability:** the on-disk format is YAML with the
 * `ScoreboardEntry` shape. New optional fields are additive;
 * renaming existing fields is a major version bump.
 */

import { promises as fs } from "node:fs";
import * as path from "node:path";

import { parse as parseYaml, stringify as stringifyYaml } from "yaml";

import {
  BenchmarkSchema,
  FederatedAdoptionsSchema,
  ScoreboardEntrySchema,
  ScoreboardSchema,
  type Benchmark,
  type FederatedAdoptions,
  type FederatedAdoptionRecord,
  type Scoreboard,
  type ScoreboardEntry,
} from "./types.js";

/**
 * Read the scoreboard from a file. Returns an empty scoreboard
 * if the file doesn't exist (a fresh peer has no history).
 * Throws if the file exists but is malformed — the user
 * should fix it manually, not have us silently drop entries.
 */
/** Parse a scoreboard YAML string (empty → []). */
export function parseScoreboardYaml(raw: string): Scoreboard {
  if (raw.trim().length === 0) return [];
  const parsed = parseYaml(raw);
  return ScoreboardSchema.parse(parsed);
}

export async function readScoreboard(filePath: string): Promise<Scoreboard> {
  let raw: string;
  try {
    raw = await fs.readFile(filePath, "utf8");
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return [];
    throw err;
  }
  return parseScoreboardYaml(raw);
}

/** In-process mutex chain per resolved scoreboard path. */
const appendEntryChains = new Map<string, Promise<unknown>>();

/**
 * Append a new entry to the scoreboard. Atomic write via
 * temp + rename. The file is created if it doesn't exist.
 *
 * Concurrent appends for the same path are serialized in-process
 * so read-modify-write cycles cannot drop entries.
 */
export async function appendEntry(
  filePath: string,
  entry: ScoreboardEntry,
): Promise<void> {
  const key = path.resolve(filePath);
  const prev = appendEntryChains.get(key) ?? Promise.resolve();
  const run = prev.then(
    async () => {
      const validated = ScoreboardEntrySchema.parse(entry);
      const existing = await readScoreboard(filePath);
      existing.push(validated);
      await writeScoreboard(filePath, existing);
    },
    async () => {
      // Prior failure must not block this append.
      const validated = ScoreboardEntrySchema.parse(entry);
      const existing = await readScoreboard(filePath);
      existing.push(validated);
      await writeScoreboard(filePath, existing);
    },
  );
  appendEntryChains.set(
    key,
    run.then(
      () => undefined,
      () => undefined,
    ),
  );
  await run;
}

/**
 * Write the whole scoreboard, atomically. Used by
 * `appendEntry` after appending. Exposed publicly for
 * tests and for cases where the caller wants a clean write.
 */
export async function writeScoreboard(
  filePath: string,
  scoreboard: Scoreboard,
): Promise<void> {
  const validated = ScoreboardSchema.parse(scoreboard);
  await fs.mkdir(path.dirname(filePath), { recursive: true });
  const tmp = `${filePath}.tmp`;
  await fs.writeFile(tmp, stringifyYaml(validated), "utf8");
  await fs.rename(tmp, filePath);
}

/**
 * Read a benchmark from a YAML file. Throws on missing or
 * malformed. The benchmark is FROZEN — a peer's benchmark
 * file should not be edited during a cycle.
 */
export async function readBenchmark(filePath: string): Promise<Benchmark> {
  const raw = await fs.readFile(filePath, "utf8");
  const parsed = parseYaml(raw);
  return BenchmarkSchema.parse(parsed);
}

/**
 * Write a benchmark to YAML. Used by tests to materialize
 * fixtures. Production code never writes the benchmark —
 * it's frozen by the operator.
 */
export async function writeBenchmark(
  filePath: string,
  benchmark: Benchmark,
): Promise<void> {
  const validated = BenchmarkSchema.parse(benchmark);
  await fs.mkdir(path.dirname(filePath), { recursive: true });
  const tmp = `${filePath}.tmp`;
  await fs.writeFile(tmp, stringifyYaml(validated), "utf8");
  await fs.rename(tmp, filePath);
}

// ---------------------------------------------------------------------------
// Federated adoptions (§13.3) — separate file from the main scoreboard
// ---------------------------------------------------------------------------

/**
 * Read the federated adoptions log. Returns an empty list
 * if the file doesn't exist (a fresh peer has no federated
 * history).
 */
export async function readAdoptions(
  filePath: string,
): Promise<FederatedAdoptions> {
  let raw: string;
  try {
    raw = await fs.readFile(filePath, "utf8");
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return [];
    throw err;
  }
  if (raw.trim().length === 0) return [];
  const parsed = parseYaml(raw);
  return FederatedAdoptionsSchema.parse(parsed);
}

/** In-process mutex chain per resolved adoptions path. */
const appendAdoptionChains = new Map<string, Promise<unknown>>();

/**
 * Append a record to the federated adoptions log. Atomic
 * write via temp + rename. The file is created if it
 * doesn't exist.
 *
 * Concurrent appends for the same path are serialized
 * in-process (same pattern as `appendEntry`).
 */
export async function appendAdoption(
  filePath: string,
  record: FederatedAdoptionRecord,
): Promise<void> {
  const key = path.resolve(filePath);
  const prev = appendAdoptionChains.get(key) ?? Promise.resolve();
  const run = prev.then(
    async () => {
      const validated = FederatedAdoptionsSchema.element.parse(record);
      const existing = await readAdoptions(filePath);
      existing.push(validated);
      await fs.mkdir(path.dirname(filePath), { recursive: true });
      const tmp = `${filePath}.tmp`;
      await fs.writeFile(tmp, stringifyYaml(existing), "utf8");
      await fs.rename(tmp, filePath);
    },
    async () => {
      // Prior failure must not block this append.
      const validated = FederatedAdoptionsSchema.element.parse(record);
      const existing = await readAdoptions(filePath);
      existing.push(validated);
      await fs.mkdir(path.dirname(filePath), { recursive: true });
      const tmp = `${filePath}.tmp`;
      await fs.writeFile(tmp, stringifyYaml(existing), "utf8");
      await fs.rename(tmp, filePath);
    },
  );
  appendAdoptionChains.set(
    key,
    run.then(
      () => undefined,
      () => undefined,
    ),
  );
  await run;
}

/**
 * Hash a VerifierRuleset. The hash is a SHA-256 of the
 * canonicalized list of (name + summary) pairs.
 *
 * **Why name + summary, not the full function?** Functions
 * aren't serializable. The hash is a stable identifier for
 * "this is ruleset version X" — what changes between cycles
 * is the set of rule names (and their descriptions), not the
 * internal logic (which is in TypeScript code, not data).
 */
export async function hashRuleset(
  rules: ReadonlyArray<{ name: string; description?: string | undefined }>,
): Promise<string> {
  const { createHash } = await import("node:crypto");
  const canonical = rules
    .map((r) => `${r.name}:${r.description ?? ""}`)
    .sort()
    .join("\n");
  return createHash("sha256").update(canonical, "utf8").digest("hex");
}

/** Options for signing / verifying scoreboard entries. */
export interface ScoreboardSignOptions {
  /** PKCS#8 Ed25519 private PEM. When set, signs as `ed25519:<base64>`. */
  privateKeyPem?: string;
  /** SPKI Ed25519 public PEM for verify. */
  publicKeyPem?: string;
  /**
   * When true, reject legacy SHA-256 signatures and do not fall
   * back to env owner keys — caller must supply `publicKeyPem`.
   * Used by federated pull.
   */
  requireEd25519?: boolean;
}

/** Canonical JSON payload for signing (stable field order). */
export function canonicalEntryPayload(
  entry: Omit<ScoreboardEntry, "ownerSignature">,
): string {
  return JSON.stringify({
    version: entry.version,
    hypothesis: entry.hypothesis,
    rulesetHash: entry.rulesetHash,
    meanScore: entry.meanScore,
    passRateBefore: entry.passRateBefore,
    passRateAfter: entry.passRateAfter,
    nRuns: entry.nRuns,
    status: entry.status,
    createdAt: entry.createdAt,
    ...(entry.ruleNames !== undefined ? { ruleNames: entry.ruleNames } : {}),
    ...(entry.agentsMdDelta !== undefined
      ? { agentsMdDelta: entry.agentsMdDelta }
      : {}),
  });
}

/**
 * Sign the canonical payload of a scoreboard entry.
 *
 * - With `privateKeyPem` (or resolved env key): `ed25519:<base64>`.
 * - Without a key: SHA-256 hex of the payload (legacy v0; still
 *   verified for backward compat with existing scoreboards).
 */
export async function signEntry(
  entry: Omit<ScoreboardEntry, "ownerSignature">,
  options: ScoreboardSignOptions = {},
): Promise<string> {
  const canonical = canonicalEntryPayload(entry);
  let privateKeyPem = options.privateKeyPem;
  if (privateKeyPem === undefined) {
    const { resolveOwnerPrivateKeyPem } = await import("./owner-key.js");
    privateKeyPem = await resolveOwnerPrivateKeyPem();
  }
  if (privateKeyPem !== undefined) {
    const { ED25519_SIG_PREFIX, signEd25519 } = await import("./owner-key.js");
    return `${ED25519_SIG_PREFIX}${signEd25519(canonical, privateKeyPem)}`;
  }
  const { createHash } = await import("node:crypto");
  return createHash("sha256").update(canonical, "utf8").digest("hex");
}

/**
 * Verify a scoreboard entry's signature.
 *
 * - `ed25519:…` → Ed25519 verify (needs public key via options/env).
 * - otherwise → legacy SHA-256 recompute (corruption check only).
 */
export async function verifyEntrySignature(
  entry: ScoreboardEntry,
  options: ScoreboardSignOptions = {},
): Promise<boolean> {
  const { ownerSignature, ...rest } = entry;
  const canonical = canonicalEntryPayload(rest);
  const { ED25519_SIG_PREFIX, resolveOwnerPublicKeyPem, verifyEd25519 } =
    await import("./owner-key.js");

  if (options.requireEd25519 === true) {
    if (!ownerSignature.startsWith(ED25519_SIG_PREFIX)) return false;
    if (
      options.publicKeyPem === undefined ||
      options.publicKeyPem.trim().length === 0
    ) {
      return false;
    }
    const sig = ownerSignature.slice(ED25519_SIG_PREFIX.length);
    return verifyEd25519(canonical, sig, options.publicKeyPem);
  }

  if (ownerSignature.startsWith(ED25519_SIG_PREFIX)) {
    let publicKeyPem = options.publicKeyPem;
    if (publicKeyPem === undefined) {
      publicKeyPem = await resolveOwnerPublicKeyPem(
        undefined,
        options.privateKeyPem,
      );
    }
    if (publicKeyPem === undefined) {
      return false;
    }
    const sig = ownerSignature.slice(ED25519_SIG_PREFIX.length);
    return verifyEd25519(canonical, sig, publicKeyPem);
  }

  // Legacy SHA-256 integrity hash (local / v0 only — not federated trust).
  const { createHash } = await import("node:crypto");
  const expected = createHash("sha256").update(canonical, "utf8").digest("hex");
  return expected === ownerSignature;
}

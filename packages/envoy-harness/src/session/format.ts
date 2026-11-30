/**
 * R4.3 + memory forensics — persisted session format versions + header helpers.
 *
 * Adjacent-successor discipline: readers accept supported versions;
 * writers emit the current version; migrations are explicit (never
 * silent on open).
 *
 * **v3:** typed append-only `_kind: "compaction"` records (resume /
 * mesh forensics). Legacy `_kind: "event"` with `kind: "compact"`
 * remains valid.
 */

import type { SessionMetadata } from "../session.js";

/** Current writer format. Bumped for typed compaction records. */
export const PERSISTED_SESSION_FORMAT_VERSION = 3 as const;

/** Versions `PersistedSession.open` may load without migrating. */
export const SUPPORTED_SESSION_FORMAT_VERSIONS = [1, 2, 3] as const;

export type SupportedSessionFormatVersion =
  (typeof SUPPORTED_SESSION_FORMAT_VERSIONS)[number];

export interface PersistedHeader {
  _kind: "header";
  id: string;
  metadata: SessionMetadata;
  /**
   * On-disk format version. Optional on v1 legacy files;
   * required for v2+.
   */
  formatVersion?: number;
  /**
   * Monotonic generation for the file identity (v2+).
   * Starts at 1 on create / after migrate.
   */
  generation?: number;
  /** Optional provenance when an explicit migrate wrote this file. */
  migratedFrom?: {
    formatVersion: number;
  };
}

export function isSupportedFormatVersion(
  version: number,
): version is SupportedSessionFormatVersion {
  return (SUPPORTED_SESSION_FORMAT_VERSIONS as readonly number[]).includes(
    version,
  );
}

/**
 * Normalize a parsed header's format version.
 * Missing → v1 (legacy). Throws on unsupported / invalid.
 */
export function resolveHeaderFormatVersion(header: PersistedHeader): number {
  if (header.formatVersion === undefined) {
    return 1;
  }
  if (typeof header.formatVersion !== "number") {
    throw new Error(
      `invalid formatVersion (expected number, got ${typeof header.formatVersion})`,
    );
  }
  if (!isSupportedFormatVersion(header.formatVersion)) {
    throw new Error(
      `unsupported formatVersion ${header.formatVersion} ` +
        `(supported: ${SUPPORTED_SESSION_FORMAT_VERSIONS.join(", ")}); ` +
        `run migrateSessionFile for adjacent upgrades`,
    );
  }
  if (header.formatVersion >= 2) {
    if (
      typeof header.generation !== "number" ||
      !Number.isFinite(header.generation) ||
      header.generation < 1
    ) {
      throw new Error(
        `formatVersion ${header.formatVersion} requires generation >= 1`,
      );
    }
  }
  return header.formatVersion;
}

/** Build a header for a newly created session (current writer version). */
export function buildCreateHeader(
  id: string,
  metadata: SessionMetadata,
): PersistedHeader {
  return {
    _kind: "header",
    id,
    metadata,
    formatVersion: PERSISTED_SESSION_FORMAT_VERSION,
    generation: 1,
  };
}

/** Gap 1 — durable session event kinds (forensic JSONL, not model context). */
export type SessionEventKind =
  | "inbox_splice"
  | "inbox_claim"
  | "compact"
  | "child_spawn"
  | "child_settle";

/** One append-only event line (`_kind: "event"`). */
export interface SessionEventRecord {
  readonly _kind: "event";
  readonly kind: SessionEventKind;
  /** ISO timestamp. */
  readonly at: string;
  /** Short human-readable detail. */
  readonly detail?: string;
  /** Optional child / job correlation. */
  readonly sessionId?: string;
  readonly jobId?: string;
}

export function isSessionEventRecord(
  value: unknown,
): value is SessionEventRecord {
  if (typeof value !== "object" || value === null) return false;
  const v = value as Record<string, unknown>;
  return v._kind === "event" && typeof v.kind === "string" && typeof v.at === "string";
}

export function buildSessionEvent(
  kind: SessionEventKind,
  fields?: {
    detail?: string;
    sessionId?: string;
    jobId?: string;
    at?: string;
  },
): SessionEventRecord {
  return {
    _kind: "event",
    kind,
    at: fields?.at ?? new Date().toISOString(),
    ...(fields?.detail !== undefined ? { detail: fields.detail } : {}),
    ...(fields?.sessionId !== undefined ? { sessionId: fields.sessionId } : {}),
    ...(fields?.jobId !== undefined ? { jobId: fields.jobId } : {}),
  };
}

// ---------------------------------------------------------------------------
// v3 — typed compaction forensic record
// ---------------------------------------------------------------------------

export type CompactionStrategy =
  | "drop"
  | "summary"
  | "budget"
  | "budget+summary"
  | "remote";

/**
 * Append-only compaction forensic line (`_kind: "compaction"`).
 * Not model context — resume / mesh / ops only.
 */
export interface SessionCompactionRecord {
  readonly _kind: "compaction";
  readonly at: string;
  readonly strategy: CompactionStrategy;
  readonly beforeMessages: number;
  readonly afterMessages: number;
  readonly droppedCount: number;
  readonly beforeTokens?: number;
  readonly afterTokens?: number;
  readonly score?: number;
  readonly rollingSummaryKey?: string;
  readonly summarized?: boolean;
  readonly detail?: string;
}

export function isSessionCompactionRecord(
  value: unknown,
): value is SessionCompactionRecord {
  if (typeof value !== "object" || value === null) return false;
  const v = value as Record<string, unknown>;
  return (
    v._kind === "compaction" &&
    typeof v.at === "string" &&
    typeof v.strategy === "string" &&
    typeof v.beforeMessages === "number" &&
    typeof v.afterMessages === "number" &&
    typeof v.droppedCount === "number"
  );
}

export function buildSessionCompactionRecord(
  fields: Omit<SessionCompactionRecord, "_kind" | "at"> & { at?: string },
): SessionCompactionRecord {
  return {
    _kind: "compaction",
    at: fields.at ?? new Date().toISOString(),
    strategy: fields.strategy,
    beforeMessages: fields.beforeMessages,
    afterMessages: fields.afterMessages,
    droppedCount: fields.droppedCount,
    ...(fields.beforeTokens !== undefined
      ? { beforeTokens: fields.beforeTokens }
      : {}),
    ...(fields.afterTokens !== undefined
      ? { afterTokens: fields.afterTokens }
      : {}),
    ...(fields.score !== undefined ? { score: fields.score } : {}),
    ...(fields.rollingSummaryKey !== undefined
      ? { rollingSummaryKey: fields.rollingSummaryKey }
      : {}),
    ...(fields.summarized !== undefined
      ? { summarized: fields.summarized }
      : {}),
    ...(fields.detail !== undefined ? { detail: fields.detail } : {}),
  };
}

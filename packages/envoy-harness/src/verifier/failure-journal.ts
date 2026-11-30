/**
 * Durable journal of post-turn verify misses (§13 hypothesize input).
 *
 * Scoreboard `recentFailures` are self-evolve *cycle* entries.
 * This journal records live agent-turn verdicts (fail / partial /
 * disputed) so the optimizer can see real task-level misses.
 */

import { promises as fs } from "node:fs";
import * as path from "node:path";

export type VerifyFailureKind = "fail" | "partial" | "disputed";

export interface VerifyFailureRecord {
  ts: string;
  kind: VerifyFailureKind;
  /** Truncated objective (max ~500 chars). */
  objective: string;
  sources?: ReadonlyArray<string>;
  detail?: string;
  sessionId?: string;
}

export interface VerifyFailureJournal {
  append(record: Omit<VerifyFailureRecord, "ts"> & { ts?: string }): Promise<void>;
  list(opts?: { limit?: number }): Promise<ReadonlyArray<VerifyFailureRecord>>;
  readonly filePath: string;
}

/** Hard cap for journaled objectives (prompt uses a tighter sanitize). */
const MAX_OBJECTIVE = 200;

/** Strip common secret-shaped tokens before journaling / prompting. */
export function sanitizeObjectiveForHypothesize(objective: string): string {
  let t = objective.trim();
  t = t.replace(/\b(sk-[A-Za-z0-9_-]+|ghp_[A-Za-z0-9]+|api[_-]?key[=:\s]*\S+)/gi, "[redacted]");
  t = t.replace(/\b[A-Za-z0-9+/_-]{40,}={0,2}\b/g, "[redacted]");
  t = t.replace(/-----BEGIN [A-Z ]+PRIVATE KEY-----[\s\S]*?-----END [A-Z ]+PRIVATE KEY-----/g, "[redacted-key]");
  if (t.length > MAX_OBJECTIVE) t = `${t.slice(0, MAX_OBJECTIVE)}…`;
  return t;
}

function truncateObjective(objective: string): string {
  return sanitizeObjectiveForHypothesize(objective);
}

/**
 * Append-only JSONL journal under `dir/verify-failures.jsonl`.
 */
export function createVerifyFailureJournal(dir: string): VerifyFailureJournal {
  const filePath = path.join(dir, "verify-failures.jsonl");
  return {
    filePath,
    async append(record) {
      if (
        record.kind !== "fail" &&
        record.kind !== "partial" &&
        record.kind !== "disputed"
      ) {
        return;
      }
      await fs.mkdir(dir, { recursive: true });
      const entry: VerifyFailureRecord = {
        ts: record.ts ?? new Date().toISOString(),
        kind: record.kind,
        objective: truncateObjective(record.objective),
        ...(record.sources !== undefined ? { sources: [...record.sources] } : {}),
        ...(record.detail !== undefined ? { detail: record.detail } : {}),
        ...(record.sessionId !== undefined
          ? { sessionId: record.sessionId }
          : {}),
      };
      await fs.appendFile(filePath, `${JSON.stringify(entry)}\n`, "utf8");
    },
    async list(opts) {
      let raw: string;
      try {
        raw = await fs.readFile(filePath, "utf8");
      } catch {
        return [];
      }
      const out: VerifyFailureRecord[] = [];
      for (const line of raw.split("\n")) {
        const trimmed = line.trim();
        if (trimmed.length === 0) continue;
        try {
          const parsed = JSON.parse(trimmed) as VerifyFailureRecord;
          if (
            typeof parsed.ts === "string" &&
            typeof parsed.kind === "string" &&
            typeof parsed.objective === "string"
          ) {
            out.push(parsed);
          }
        } catch {
          // skip corrupt line
        }
      }
      const limit = opts?.limit;
      if (limit === undefined || limit >= out.length) return out;
      return out.slice(-limit);
    },
  };
}

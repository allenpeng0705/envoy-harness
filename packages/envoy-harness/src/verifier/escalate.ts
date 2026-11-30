/**
 * Default human-escalation notify for §12.4 step 5.
 *
 * Writes an audit line and emits stderr so CLI/ACP operators
 * see disputed/partial outcomes that survived automated sources.
 */

import { promises as fs } from "node:fs";
import * as path from "node:path";

import type { Verdict } from "../types.js";

export interface EscalateNotifyOptions {
  /** Directory for `verify-escalations.jsonl`. */
  stateDir: string;
  sessionId?: string;
  /** Override stderr writer (tests). */
  writeErr?: (line: string) => void;
}

/**
 * Build an `onVerifyEscalate` handler that logs + appends JSONL.
 */
export function createVerifyEscalateHandler(
  opts: EscalateNotifyOptions,
): (combined: Verdict) => void {
  const filePath = path.join(opts.stateDir, "verify-escalations.jsonl");
  const writeErr =
    opts.writeErr ??
    ((line: string) => {
      try {
        process.stderr.write(line);
      } catch {
        // ignore broken pipe
      }
    });

  return (combined: Verdict) => {
    const ts = new Date().toISOString();
    const summary =
      combined.kind === "disputed"
        ? `disputed:${(combined.signals ?? []).slice(0, 3).join("|")}`
        : combined.kind === "partial"
          ? `partial:${combined.reason ?? ""}`
          : combined.kind;
    writeErr(`[envoy verify] escalate ${summary}\n`);

    const entry = {
      ts,
      kind: combined.kind,
      summary,
      ...(opts.sessionId !== undefined ? { sessionId: opts.sessionId } : {}),
      verdict: combined,
    };
    void fs
      .mkdir(opts.stateDir, { recursive: true })
      .then(() => fs.appendFile(filePath, `${JSON.stringify(entry)}\n`, "utf8"))
      .catch(() => {
        // best-effort audit
      });
  };
}

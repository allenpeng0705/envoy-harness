/**
 * Explicit adjacent-successor session migrations.
 *
 * `PersistedSession.open` never rewrites the file. Callers that need
 * the current writer version must invoke {@link migrateSessionFile}
 * (one step) or {@link migrateSessionFileToLatest} (loop).
 *
 * Steps: v1 → v2 (generation), v2 → v3 (typed compaction records).
 */

import { promises as fs } from "node:fs";
import * as path from "node:path";

import {
  PERSISTED_SESSION_FORMAT_VERSION,
  type PersistedHeader,
  resolveHeaderFormatVersion,
} from "./format.js";

export interface MigrateSessionFileResult {
  fromVersion: number;
  toVersion: number;
  generation: number;
  filePath: string;
}

export interface MigrateSessionFileOptions {
  /** Keep a `.vN.bak` copy of the pre-migration file. Default true. */
  backup?: boolean;
}

/**
 * Migrate a session JSONL file one adjacent step toward the current
 * writer version. Idempotent guard: already-current throws.
 */
export async function migrateSessionFile(
  filePath: string,
  options: MigrateSessionFileOptions = {},
): Promise<MigrateSessionFileResult> {
  const backup = options.backup !== false;
  const raw = await fs.readFile(filePath, "utf-8");
  const lines = raw.split("\n").filter((l) => l.length > 0);
  if (lines.length === 0) {
    throw new Error(`empty session file: ${filePath}`);
  }
  const header = JSON.parse(lines[0]!) as PersistedHeader;
  if (header._kind !== "header") {
    throw new Error(`first line is not a header: ${filePath}`);
  }
  const fromVersion = resolveHeaderFormatVersion(header);
  if (fromVersion === PERSISTED_SESSION_FORMAT_VERSION) {
    throw new Error(
      `already format version ${fromVersion}; nothing to migrate`,
    );
  }
  const toVersion = fromVersion + 1;
  if (toVersion > PERSISTED_SESSION_FORMAT_VERSION) {
    throw new Error(
      `no adjacent migration from formatVersion ${fromVersion} ` +
        `to ${PERSISTED_SESSION_FORMAT_VERSION}`,
    );
  }

  const generation =
    typeof header.generation === "number" && header.generation >= 1
      ? header.generation
      : 1;

  const nextHeader: PersistedHeader = {
    ...header,
    formatVersion: toVersion,
    migratedFrom: { formatVersion: fromVersion },
    ...(toVersion >= 2 ? { generation } : {}),
  };

  const tmpPath = `${filePath}.migrate-${process.pid}.tmp`;
  const outLines = [JSON.stringify(nextHeader), ...lines.slice(1)];
  await fs.writeFile(tmpPath, outLines.join("\n") + "\n", "utf-8");

  if (backup) {
    const bak = `${filePath}.v${fromVersion}.bak`;
    await fs.copyFile(filePath, bak);
  }

  await fs.rename(tmpPath, filePath);

  return {
    fromVersion,
    toVersion,
    generation: nextHeader.generation ?? 1,
    filePath: path.resolve(filePath),
  };
}

/**
 * Migrate repeatedly until the file is at
 * {@link PERSISTED_SESSION_FORMAT_VERSION}.
 */
export async function migrateSessionFileToLatest(
  filePath: string,
  options: MigrateSessionFileOptions = {},
): Promise<MigrateSessionFileResult[]> {
  const steps: MigrateSessionFileResult[] = [];
  for (;;) {
    const raw = await fs.readFile(filePath, "utf-8");
    const first = raw.split("\n").find((l) => l.length > 0);
    if (first === undefined) {
      throw new Error(`empty session file: ${filePath}`);
    }
    const header = JSON.parse(first) as PersistedHeader;
    const ver = resolveHeaderFormatVersion(header);
    if (ver === PERSISTED_SESSION_FORMAT_VERSION) {
      if (steps.length === 0) {
        throw new Error(
          `already format version ${ver}; nothing to migrate`,
        );
      }
      return steps;
    }
    steps.push(await migrateSessionFile(filePath, options));
  }
}

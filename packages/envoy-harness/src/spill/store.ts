/**
 * Wave 2 — spill store for oversized tool output.
 *
 * When a tool result exceeds `maxInlineChars`, the full body is written
 * under `root` and the caller returns a short locator the model can read.
 *
 * Includes lifecycle helpers: purge by session owner, TTL + total-bytes GC.
 */

import { promises as fs } from "node:fs";
import * as path from "node:path";
import { randomBytes } from "node:crypto";

export interface SpillStore {
  maybeSpill(
    content: string,
    opts?: {
      label?: string;
      maxInlineChars?: number;
      ownerSessionId?: string;
    },
  ): Promise<{ content: string; spilled: boolean; path?: string }>;
  read(locatorOrPath: string): Promise<string>;
  /** Delete all spill files for one session owner. */
  purgeOwner(ownerSessionId: string): Promise<{ deleted: number }>;
  /**
   * Garbage-collect by age and/or total size under root.
   * Deletes oldest files first when over `maxTotalBytes`.
   */
  gc(opts?: {
    maxAgeMs?: number;
    maxTotalBytes?: number;
  }): Promise<{ deleted: number; bytesFreed: number }>;
  readonly root: string;
}

export interface CreateSpillStoreOptions {
  root: string;
  /** Default inline budget. Default 8_000. */
  maxInlineChars?: number;
  /** Optional default max age for GC (ms). */
  defaultMaxAgeMs?: number;
  /** Optional default total bytes cap for GC. */
  defaultMaxTotalBytes?: number;
}

/** Sanitize a session id for use as a single path segment. */
export function safeSpillSessionDir(sessionId: string): string {
  const cleaned = sessionId.replace(/[^a-zA-Z0-9._-]/g, "_").slice(0, 128);
  return `session-${cleaned.length > 0 ? cleaned : "unknown"}`;
}

async function walkFiles(dir: string): Promise<string[]> {
  const out: string[] = [];
  let entries;
  try {
    entries = await fs.readdir(dir, { withFileTypes: true });
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return out;
    throw err;
  }
  for (const e of entries) {
    const p = path.join(dir, e.name);
    if (e.isDirectory()) {
      out.push(...(await walkFiles(p)));
    } else if (e.isFile()) {
      out.push(p);
    }
  }
  return out;
}

export function createSpillStore(options: CreateSpillStoreOptions): SpillStore {
  const maxInline = options.maxInlineChars ?? 8_000;
  const root = path.resolve(options.root);
  const defaultMaxAgeMs = options.defaultMaxAgeMs;
  const defaultMaxTotalBytes = options.defaultMaxTotalBytes;

  return {
    root,
    async maybeSpill(content, opts) {
      const budget = opts?.maxInlineChars ?? maxInline;
      if (content.length <= budget) {
        return { content, spilled: false };
      }
      const dir =
        opts?.ownerSessionId !== undefined && opts.ownerSessionId.length > 0
          ? path.join(root, safeSpillSessionDir(opts.ownerSessionId))
          : root;
      await fs.mkdir(dir, { recursive: true });
      const id = randomBytes(8).toString("hex");
      const label = (opts?.label ?? "spill").replace(/[^a-zA-Z0-9_-]/g, "_");
      const filePath = path.join(dir, `${label}-${id}.txt`);
      await fs.writeFile(filePath, content, "utf8");
      const locator =
        `[spilled ${content.length} chars to ${filePath}; ` +
        `use read_file or spill_read to inspect]`;
      return { content: locator, spilled: true, path: filePath };
    },
    async read(locatorOrPath) {
      const m = /spilled \d+ chars to ([^\];]+)/.exec(locatorOrPath);
      const raw = m?.[1]?.trim() ?? locatorOrPath;
      const resolved = path.resolve(raw);
      const rootResolved = path.resolve(root);
      const rel = path.relative(rootResolved, resolved);
      if (
        rel.startsWith("..") ||
        path.isAbsolute(rel) ||
        rel.includes(`..${path.sep}`)
      ) {
        throw new Error(
          `spill_read refused: path escapes spill root (${rootResolved})`,
        );
      }
      // Refuse symlinks under the spill tree (lstat) and re-check
      // the real path stays inside the spill root.
      const st = await fs.lstat(resolved);
      if (st.isSymbolicLink()) {
        throw new Error(
          `spill_read refused: symlink not allowed under spill root`,
        );
      }
      const realFile = await fs.realpath(resolved);
      const realRoot = await fs.realpath(rootResolved);
      const realRel = path.relative(realRoot, realFile);
      if (
        realRel.startsWith("..") ||
        path.isAbsolute(realRel) ||
        realRel.includes(`..${path.sep}`)
      ) {
        throw new Error(
          `spill_read refused: path escapes spill root (${realRoot})`,
        );
      }
      return fs.readFile(realFile, "utf8");
    },
    async purgeOwner(ownerSessionId) {
      const dir = path.join(root, safeSpillSessionDir(ownerSessionId));
      let deleted = 0;
      try {
        const files = await walkFiles(dir);
        for (const f of files) {
          await fs.unlink(f).catch(() => undefined);
          deleted += 1;
        }
        await fs.rm(dir, { recursive: true, force: true }).catch(() => undefined);
      } catch {
        // missing dir is fine
      }
      return { deleted };
    },
    async gc(opts) {
      const maxAgeMs = opts?.maxAgeMs ?? defaultMaxAgeMs;
      const maxTotalBytes = opts?.maxTotalBytes ?? defaultMaxTotalBytes;
      const files = await walkFiles(root);
      const now = Date.now();
      let deleted = 0;
      let bytesFreed = 0;

      type Entry = { path: string; mtimeMs: number; size: number };
      const stats: Entry[] = [];
      for (const f of files) {
        try {
          const st = await fs.stat(f);
          stats.push({ path: f, mtimeMs: st.mtimeMs, size: st.size });
        } catch {
          // ignore
        }
      }

      if (maxAgeMs !== undefined && maxAgeMs > 0) {
        for (const e of stats) {
          if (now - e.mtimeMs > maxAgeMs) {
            await fs.unlink(e.path).catch(() => undefined);
            deleted += 1;
            bytesFreed += e.size;
            e.size = -1;
          }
        }
      }

      const remaining = stats.filter((e) => e.size >= 0);
      if (maxTotalBytes !== undefined && maxTotalBytes > 0) {
        remaining.sort((a, b) => a.mtimeMs - b.mtimeMs);
        let total = remaining.reduce((n, e) => n + e.size, 0);
        for (const e of remaining) {
          if (total <= maxTotalBytes) break;
          await fs.unlink(e.path).catch(() => undefined);
          deleted += 1;
          bytesFreed += e.size;
          total -= e.size;
        }
      }
      return { deleted, bytesFreed };
    },
  };
}

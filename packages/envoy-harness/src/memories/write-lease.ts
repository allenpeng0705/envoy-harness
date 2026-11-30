/**
 * Cross-process write ownership for the memory store root.
 *
 * Sidecar lock (`<memoryRoot>/.envoy-harness-memory.lock`) via exclusive
 * create (`wx`) — same shape as session write leases. Contended writers
 * fail with {@link MemoryStoreBusyError}.
 *
 * Readers (`list` / `read`) stay lock-free.
 */

import { promises as fs } from "node:fs";
import * as path from "node:path";

export class MemoryStoreBusyError extends Error {
  readonly code = "MEMORY_STORE_BUSY" as const;
  readonly memoryRoot: string;

  constructor(memoryRoot: string, detail?: string) {
    super(
      detail ??
        `memory store is locked by another process: ${memoryRoot}`,
    );
    this.name = "MemoryStoreBusyError";
    this.memoryRoot = memoryRoot;
  }
}

export interface MemoryWriteLease {
  readonly memoryRoot: string;
  readonly lockPath: string;
  release(): Promise<void>;
}

export interface MemoryWriteLeaseProvider {
  acquire(memoryRoot: string): Promise<MemoryWriteLease>;
}

function lockPathFor(memoryRoot: string): string {
  return path.join(memoryRoot, ".envoy-harness-memory.lock");
}

async function pidAlive(pid: number): Promise<boolean> {
  if (!Number.isFinite(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

async function tryRemoveStaleLock(lockPath: string): Promise<boolean> {
  try {
    const raw = await fs.readFile(lockPath, "utf-8");
    const parsed = JSON.parse(raw) as { pid?: unknown };
    const pid = typeof parsed.pid === "number" ? parsed.pid : NaN;
    if (!(await pidAlive(pid))) {
      await fs.unlink(lockPath);
      return true;
    }
  } catch {
    try {
      await fs.unlink(lockPath);
      return true;
    } catch {
      return false;
    }
  }
  return false;
}

interface SameProcessHold {
  refs: number;
  releaseBase(): Promise<void>;
}

const sameProcessHolds = new Map<string, SameProcessHold>();

function wrapShared(
  memoryRoot: string,
  entry: SameProcessHold,
): MemoryWriteLease {
  const lockPath = lockPathFor(memoryRoot);
  let released = false;
  return {
    memoryRoot,
    lockPath,
    async release() {
      if (released) return;
      released = true;
      entry.refs -= 1;
      if (entry.refs <= 0) {
        sameProcessHolds.delete(memoryRoot);
        await entry.releaseBase();
      }
    },
  };
}

/** Default exclusive sidecar-lock provider for a memory root. */
export const defaultMemoryWriteLeaseProvider: MemoryWriteLeaseProvider = {
  async acquire(memoryRoot: string): Promise<MemoryWriteLease> {
    const root = path.resolve(memoryRoot);
    const existing = sameProcessHolds.get(root);
    if (existing !== undefined) {
      existing.refs += 1;
      return wrapShared(root, existing);
    }

    await fs.mkdir(root, { recursive: true });
    const lockPath = lockPathFor(root);
    const payload = JSON.stringify({
      pid: process.pid,
      acquiredAt: new Date().toISOString(),
    });

    const tryCreate = async (): Promise<fs.FileHandle> =>
      fs.open(lockPath, "wx");

    let handle: fs.FileHandle;
    try {
      handle = await tryCreate();
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      if (code !== "EEXIST") throw err;
      const removed = await tryRemoveStaleLock(lockPath);
      if (!removed) {
        throw new MemoryStoreBusyError(root);
      }
      try {
        handle = await tryCreate();
      } catch (err2) {
        if ((err2 as NodeJS.ErrnoException).code === "EEXIST") {
          throw new MemoryStoreBusyError(root);
        }
        throw err2;
      }
    }

    await handle.writeFile(payload, "utf-8");

    const entry: SameProcessHold = {
      refs: 1,
      async releaseBase() {
        try {
          await handle.close();
        } catch {
          /* ignore */
        }
        try {
          await fs.unlink(lockPath);
        } catch {
          /* ignore */
        }
      },
    };
    sameProcessHolds.set(root, entry);
    return wrapShared(root, entry);
  },
};

let activeProvider: MemoryWriteLeaseProvider = defaultMemoryWriteLeaseProvider;

/** Test hook — swap the lease provider. */
export function setMemoryWriteLeaseProvider(
  provider: MemoryWriteLeaseProvider,
): void {
  activeProvider = provider;
}

export function resetMemoryWriteLeaseProvider(): void {
  activeProvider = defaultMemoryWriteLeaseProvider;
}

export async function acquireMemoryWriteLease(
  memoryRoot: string,
): Promise<MemoryWriteLease> {
  return activeProvider.acquire(memoryRoot);
}

/**
 * Run `fn` while holding the memory-root write lease.
 * Always releases, even on throw.
 */
export async function withMemoryWriteLease<T>(
  memoryRoot: string,
  fn: () => Promise<T>,
): Promise<T> {
  const lease = await acquireMemoryWriteLease(memoryRoot);
  try {
    return await fn();
  } finally {
    await lease.release();
  }
}

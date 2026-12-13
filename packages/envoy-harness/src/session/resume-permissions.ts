/**
 * Codex-shaped resume/fork permission inheritance.
 *
 * Saved thread policy wins unless the host passes an *explicit* override
 * (CLI `--sandbox`, `--cwd`, etc.). Launch defaults must not clobber a
 * resumed/forked session.
 */

import type { SessionMetadata } from "../session.js";

export type PermissionMode = NonNullable<SessionMetadata["permissionMode"]>;

export interface ExplicitPermissionOverrides {
  /** Set only when the host explicitly chose a sandbox/permission mode. */
  permissionMode?: PermissionMode;
  /** Set only when the host explicitly chose a working directory. */
  cwd?: string;
  /** Optional writable roots when the host explicitly sets them. */
  writableRoots?: ReadonlyArray<string>;
}

/**
 * Merge saved session metadata with explicit host overrides.
 * Unspecified override fields keep the saved values.
 */
export function mergeResumePermissions(
  saved: SessionMetadata,
  explicit: ExplicitPermissionOverrides = {},
): Pick<SessionMetadata, "cwd" | "permissionMode"> & {
  writableRoots?: ReadonlyArray<string>;
} {
  const permissionMode =
    explicit.permissionMode ?? saved.permissionMode ?? "read-only";
  const cwd = explicit.cwd ?? saved.cwd;
  const out: Pick<SessionMetadata, "cwd" | "permissionMode"> & {
    writableRoots?: ReadonlyArray<string>;
  } = {
    cwd,
    permissionMode,
  };
  if (explicit.writableRoots !== undefined) {
    out.writableRoots = explicit.writableRoots;
  }
  return out;
}

/**
 * Build fork metadata: inherit source policy, apply explicit overrides,
 * stamp provenance (forkedFrom + goals cleared).
 * Does **not** copy plan / collaborationMode / pendingInbox / goals —
 * side-fork isolation (DeepSeek sidechat pattern).
 */
export function buildForkMetadata(
  source: SessionMetadata,
  sourceSessionId: string,
  launchDefaults: SessionMetadata,
  explicit: ExplicitPermissionOverrides,
): SessionMetadata {
  const merged = mergeResumePermissions(source, explicit);
  return {
    cwd: merged.cwd,
    ...(merged.permissionMode !== undefined
      ? { permissionMode: merged.permissionMode }
      : {}),
    startedAt: launchDefaults.startedAt,
    title: source.title ?? launchDefaults.title ?? "forked session",
    provenance: {
      ...(source.provenance?.originNode !== undefined
        ? { originNode: source.provenance.originNode }
        : {}),
      forkedFrom: sourceSessionId,
      goalsClearedOnFork: true,
    },
  };
}

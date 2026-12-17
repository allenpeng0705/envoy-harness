/**
 * write — the file-write built-in tool.
 *
 * **Design doc:** §10.1.
 *
 * **Why a tool (vs `bash` with `cat > file`):**
 * structured writes. The model can declare
 * `path` + `content` as separate fields; the
 * `content` is not parsed by a shell, so quotes /
 * newlines / Unicode don't need escaping. The
 * 6 bash validators already block `>` redirects
 * in read-only; this tool honors the same policy
 * via `ToolContext.sandboxPolicy.mode`.
 *
 * **Permission model:**
 * - `read-only` → "permission denied: write is
 *   not allowed in read-only mode" (the model
 *   must use `/sandbox workspace-write` first).
 * - `workspace-write` → allowed when the path is
 *   under `writableRoots` (default: `ctx.cwd`).
 * - `danger-full-access` → always allowed.
 *
 * **Path resolution:** paths are resolved against
 * `ctx.cwd`. Absolute paths in the args bypass cwd
 * (but still go through the permission check).
 *
 * **Atomicity:** v0 uses `fs.writeFile` directly
 * (not write-then-rename). A future chunk can
 * add atomic writes if the harness needs
 * crash-safety for partial writes.
 *
 * **Stability:** the `path` + `content` parameters
 * are required. `createDirectories` defaults to
 * `false` (the model must mkdir explicitly).
 */
import { promises as fs } from "node:fs";
import * as path from "node:path";

import { z } from "zod";

import { policyFromMode } from "../../permissions/policy.js";
import {
  credentialPathDenyMessage,
  isCredentialPathDenied,
} from "../../sandbox/credential-deny.js";
import type { Tool } from "../types.js";
import { textToolOutput } from "../contract.js";

/**
 * The write tool. Two required parameters: `path`
 * and `content`. One optional: `createDirectories`
 * (default: false).
 */
export const writeTool: Tool<
  z.ZodObject<{
    path: z.ZodString;
    content: z.ZodString;
    createDirectories: z.ZodOptional<z.ZodBoolean>;
  }>
> = {
  name: "write",
  timeoutMs: 60_000,
  description:
    "Write `content` to the file at `path` (relative to cwd or absolute). " +
    "Overwrites if the file exists; creates if not. Use `createDirectories: true` " +
    "to mkdir -p the parent. Permission is enforced via the agent's sandbox mode " +
    "(read-only rejects writes; workspace-write allows paths under `writableRoots`).",
  parameters: z.object({
    path: z.string().describe("Path to write, relative to cwd or absolute"),
    content: z.string().describe("The full file content to write (UTF-8)"),
    createDirectories: z
      .boolean()
      .optional()
      .describe("If true, mkdir -p the parent directory before writing"),
  }),
  output: textToolOutput,
  async execute({ path: filePath, content, createDirectories }, ctx) {
    const resolved = path.isAbsolute(filePath)
      ? filePath
      : path.resolve(ctx.cwd, filePath);
    if (
      ctx.protectCredentialFiles === true &&
      isCredentialPathDenied(resolved)
    ) {
      return {
        content: credentialPathDenyMessage(resolved),
        isError: true,
      };
    }
    const policy = ctx.sandboxPolicy ?? policyFromMode("read-only", ctx.cwd);

    // Permission check: read-only rejects writes.
    if (policy.mode === "read-only") {
      return {
        content:
          "permission denied: write is not allowed in read-only mode " +
          "(use /sandbox workspace-write or pass --sandbox to the agent)",
        isError: true,
      };
    }
    // workspace-write: the resolved path must be
    // under ctx.cwd OR under one of the writableRoots.
    // Empty writableRoots falls back to [ctx.cwd] —
    // matches `pathValidation` (bash) at
    // `src/permissions/bash/path.ts:75-78` so the
    // two surfaces agree. Without the fallback, a
    // host that constructs {mode: "workspace-write",
    // writableRoots: []} would deny even in-workspace
    // writes, which is the conservative-but-wrong
    // default for a "just give me cwd" caller.
    if (policy.mode === "workspace-write") {
      const roots =
        policy.writableRoots.length > 0
          ? policy.writableRoots
          : [ctx.cwd];
      const allowed = roots.some((root) => {
        const absRoot = path.resolve(root);
        return resolved === absRoot || resolved.startsWith(absRoot + path.sep);
      });
      if (!allowed) {
        return {
          content: `permission denied: ${resolved} is not under any writable root`,
          isError: true,
        };
      }
    }
    // danger-full-access: no check.

    let previousContent: string | null = null;
    if (ctx.execWorld !== undefined) {
      try {
        const prev = await ctx.execWorld.readFile(
          resolved,
          {},
          ctx.abortSignal,
        );
        previousContent = prev.content;
      } catch {
        previousContent = null;
      }
      try {
        await ctx.execWorld.writeFile(
          resolved,
          content,
          { createDirectories: createDirectories === true },
          ctx.abortSignal,
        );
        if (ctx.recordUndo !== undefined) {
          ctx.recordUndo({ path: resolved, previousContent });
        }
        const bytes = Buffer.byteLength(content, "utf8");
        return { content: `wrote ${bytes} bytes to ${resolved}` };
      } catch (err) {
        return {
          content: `write error: ${err instanceof Error ? err.message : String(err)}`,
          isError: true,
        };
      }
    }

    try {
      previousContent = await fs.readFile(resolved, "utf8");
    } catch (err) {
      const e = err as NodeJS.ErrnoException;
      if (e.code !== "ENOENT") {
        return {
          content: `write error: cannot read ${resolved}: ${e.code ?? "UNKNOWN"}: ${e.message}`,
          isError: true,
        };
      }
    }

    try {
      if (createDirectories) {
        await fs.mkdir(path.dirname(resolved), { recursive: true });
      }
      await fs.writeFile(resolved, content, "utf8");
      if (ctx.recordUndo !== undefined) {
        ctx.recordUndo({ path: resolved, previousContent });
      }
      const bytes = Buffer.byteLength(content, "utf8");
      return {
        content: `wrote ${bytes} bytes to ${resolved}`,
      };
    } catch (err) {
      const e = err as NodeJS.ErrnoException;
      return {
        content: `write error: ${e.code ?? "UNKNOWN"}: ${e.message}`,
        isError: true,
      };
    }
  },
};

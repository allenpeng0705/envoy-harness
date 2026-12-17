/**
 * read_file — the simplest built-in tool.
 *
 * **Design doc:** `docs/design.md` §10.
 *
 * **Why so simple?** read_file is the model's primary input channel.
 * Making it the canonical "does this harness even work" tool keeps
 * the surface small. If you can read a file, the agent loop is
 * functional.
 *
 * **Permission model:** read is allowed in all three permission
 * modes (`read-only`, `workspace-write`, `danger-full-access`).
 * The model can read in any session.
 *
 * **Path resolution:** paths are resolved against `ctx.cwd`.
 * Absolute paths in the args bypass cwd. Symlinks are followed
 * (Node's default `fs.readFile` behavior).
 *
 * **Stability:** the `path` parameter is required. Output is a
 * UTF-8 string; binary files are not supported (the model would
 * see garbled text and likely fail to plan). A future chunk can
 * add a `binary: boolean` option if needed.
 */

import { promises as fs } from "node:fs";
import * as path from "node:path";

import { z } from "zod";

import type { Tool } from "../types.js";
import {
  credentialPathDenyMessage,
  isCredentialPathDenied,
} from "../../sandbox/credential-deny.js";
import { decodeUtf8Within } from "../../util/retention.js";
import { textToolOutput } from "../contract.js";

/**
 * The read_file tool. Single required parameter: `path`.
 *
 * **Error handling:** ENOENT, EACCES, EISDIR are caught and
 * returned as `{ content: <message>, isError: true }`. The model
 * can read the error message and try a different path.
 */
export const readFileTool: Tool<
  z.ZodObject<{ path: z.ZodString; maxBytes: z.ZodOptional<z.ZodNumber> }>
> = {
  name: "read_file",
  // A stuck network mount should surface, not hang.
  timeoutMs: 30_000,
  isConcurrencySafe: () => true,
  description:
    "Read the contents of a file at `path` (relative to cwd or absolute). " +
    "Returns the file contents as a UTF-8 string. Use `maxBytes` to cap " +
    "the size for very large files (default: 1 MB).",
  parameters: z.object({
    path: z.string().describe("Path to the file, relative to cwd or absolute"),
    maxBytes: z
      .number()
      .int()
      .positive()
      .optional()
      .describe(
        "Maximum bytes to read. Defaults to 1 MB. Larger files are truncated.",
      ),
  }),
  output: textToolOutput,
  async execute({ path: filePath, maxBytes }, ctx) {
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
    const cap = maxBytes ?? 1024 * 1024; // 1 MB default
    if (ctx.execWorld !== undefined) {
      try {
        const result = await ctx.execWorld.readFile(
          resolved,
          { maxBytes: cap },
          ctx.abortSignal,
        );
        if (result.truncated) {
          return {
            content:
              result.content +
              `\n\n[truncated at ${cap} bytes; full size is ${result.byteLength} bytes]`,
          };
        }
        return { content: result.content };
      } catch (err) {
        return {
          content: `read_file error: ${err instanceof Error ? err.message : String(err)}`,
          isError: true,
        };
      }
    }
    try {
      const buf = await fs.readFile(resolved);
      // `decodeUtf8Within` backs off to a UTF-8 boundary, so a cut that
      // lands mid-sequence never emits U+FFFD into the transcript.
      const decoded = decodeUtf8Within(buf, cap);
      const truncated = decoded.truncated;
      const content = decoded.text;
      if (truncated) {
        return {
          content:
            content +
            `\n\n[truncated at ${cap} bytes; full size is ${buf.byteLength} bytes]`,
        };
      }
      return { content };
    } catch (err) {
      const e = err as NodeJS.ErrnoException;
      return {
        content: `read_file error: ${e.code ?? "UNKNOWN"}: ${e.message}`,
        isError: true,
      };
    }
  },
};

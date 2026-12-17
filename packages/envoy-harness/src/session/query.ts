/**
 * Phase D / Item 14a — session history search service + tool.
 *
 * Indexes JSONL sessions under a configured directory and
 * exposes pattern / role / tool / time filters. Results are
 * bounded; paths outside the session dir are rejected.
 *
 * Freshness: `search` / tool execute auto-reindex when the
 * session directory mtime (or file set) changed since last index.
 */

import { promises as fs } from "node:fs";
import * as path from "node:path";

import { z } from "zod";

import type { Role } from "../tools/types.js";
import type { Tool, ToolResult } from "../tools/types.js";
import type { ToolRegistry } from "../tools/registry.js";
import {
  indexSessionDirectory,
  isPathInside,
  type SessionIndexEntry,
} from "./indexer.js";
import { jsonObjectOutput } from "../tools/contract.js";

export interface SessionQueryRequest {
  pattern?: string;
  role?: Role;
  toolName?: string;
  since?: string;
  until?: string;
  limit?: number;
}

export interface SessionQueryHit {
  sessionId: string;
  messageIndex: number;
  role: Role;
  toolNames: readonly string[];
  snippet: string;
  ts?: string;
}

export interface SessionQueryService {
  reindex(): Promise<{ entryCount: number; errors: readonly string[] }>;
  /** Reindex only when the session dir appears newer than the last index. */
  ensureFresh(): Promise<{ reindexed: boolean; entryCount: number }>;
  search(request: SessionQueryRequest): SessionQueryHit[];
  readonly dir: string;
}

export interface SessionQueryServiceOptions {
  dir: string;
  snippetChars?: number;
}

const DEFAULT_LIMIT = 20;
const HARD_LIMIT = 100;
const DEFAULT_SNIPPET = 240;

function clip(text: string, max: number): string {
  if (text.length <= max) return text;
  return text.slice(0, max) + "…";
}

async function dirFingerprint(dir: string): Promise<string> {
  try {
    const st = await fs.stat(dir);
    let names: string[] = [];
    try {
      names = (await fs.readdir(dir)).filter((n) => n.endsWith(".jsonl")).sort();
    } catch {
      names = [];
    }
    // Include per-file mtimes so appends to an existing JSONL invalidate.
    const parts: string[] = [`${st.mtimeMs}`];
    for (const n of names) {
      try {
        const fst = await fs.stat(path.join(dir, n));
        parts.push(`${n}:${fst.mtimeMs}:${fst.size}`);
      } catch {
        parts.push(n);
      }
    }
    return parts.join("|");
  } catch {
    return "missing";
  }
}

/**
 * Create a {@link SessionQueryService} bound to a session dir.
 */
export function createSessionQueryService(
  options: SessionQueryServiceOptions,
): SessionQueryService {
  const dir = options.dir;
  const snippetChars = options.snippetChars ?? DEFAULT_SNIPPET;
  let entries: SessionIndexEntry[] = [];
  let lastFingerprint = "";

  const service: SessionQueryService = {
    dir,
    async reindex() {
      const result = await indexSessionDirectory({ dir });
      entries = result.entries;
      lastFingerprint = await dirFingerprint(dir);
      return { entryCount: entries.length, errors: result.errors };
    },
    async ensureFresh() {
      const fp = await dirFingerprint(dir);
      if (fp === lastFingerprint && lastFingerprint.length > 0) {
        return { reindexed: false, entryCount: entries.length };
      }
      await service.reindex();
      return { reindexed: true, entryCount: entries.length };
    },
    search(request) {
      const limit = Math.min(
        Math.max(1, request.limit ?? DEFAULT_LIMIT),
        HARD_LIMIT,
      );
      let pattern: RegExp | undefined;
      if (request.pattern !== undefined && request.pattern.length > 0) {
        try {
          pattern = new RegExp(request.pattern, "i");
        } catch {
          throw new Error(`invalid pattern: ${request.pattern}`);
        }
      }

      const hits: SessionQueryHit[] = [];
      for (const e of entries) {
        if (!isPathInside(e.filePath, dir)) continue;
        if (request.role !== undefined && e.role !== request.role) continue;
        if (
          request.toolName !== undefined &&
          !e.toolNames.includes(request.toolName)
        ) {
          continue;
        }
        if (request.since !== undefined && e.ts !== undefined) {
          if (e.ts < request.since) continue;
        }
        if (request.until !== undefined && e.ts !== undefined) {
          if (e.ts > request.until) continue;
        }
        if (pattern !== undefined && !pattern.test(e.text)) continue;

        const hit: SessionQueryHit = {
          sessionId: e.sessionId,
          messageIndex: e.messageIndex,
          role: e.role,
          toolNames: e.toolNames,
          snippet: clip(e.text, snippetChars),
        };
        if (e.ts !== undefined) hit.ts = e.ts;
        hits.push(hit);
        if (hits.length >= limit) break;
      }
      return hits;
    },
  };
  return service;
}

/** Build the model-facing `session_query` tool. */
export function makeSessionQueryTool(service: SessionQueryService): Tool {
  return {
    name: "session_query",
    description:
      "Search persisted session history under the configured session " +
      "directory (pattern / role / toolName / time range). Results are bounded. " +
      "The index refreshes automatically when session files change.",
    parameters: z.object({
      pattern: z.string().optional().describe("Regex (case-insensitive)"),
      role: z
        .enum(["system", "user", "assistant", "tool"])
        .optional()
        .describe("Filter by message role"),
      toolName: z.string().optional().describe("Filter by tool_call name"),
      since: z.string().optional().describe("ISO lower bound"),
      until: z.string().optional().describe("ISO upper bound"),
      limit: z.number().int().positive().optional().describe("Max hits"),
      reindex: z
        .boolean()
        .optional()
        .describe("Force re-scan the session directory before searching"),
    }),
    output: jsonObjectOutput,
    async execute(args): Promise<ToolResult> {
      try {
        if (args.reindex === true) {
          await service.reindex();
        } else {
          await service.ensureFresh();
        }
        const req: SessionQueryRequest = {};
        if (args.pattern !== undefined) req.pattern = args.pattern;
        if (args.role !== undefined) req.role = args.role;
        if (args.toolName !== undefined) req.toolName = args.toolName;
        if (args.since !== undefined) req.since = args.since;
        if (args.until !== undefined) req.until = args.until;
        if (args.limit !== undefined) req.limit = args.limit;
        const hits = service.search(req);
        return { content: JSON.stringify({ hits, dir: service.dir }) };
      } catch (err) {
        return {
          content: err instanceof Error ? err.message : String(err),
          isError: true,
        };
      }
    },
  };
}

/** Register `session_query` on a tool registry. */
export function registerSessionQueryTool(
  tools: ToolRegistry,
  service: SessionQueryService,
): void {
  tools.register(makeSessionQueryTool(service));
}

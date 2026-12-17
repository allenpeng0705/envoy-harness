/**
 * Phase C / Item 8 — model-facing web tools.
 */

import { z } from "zod";

import type { Tool, ToolResult } from "../tools/types.js";
import type { WebRuntime } from "./types.js";
import { WebError } from "./types.js";
import { jsonObjectOutput } from "../tools/contract.js";

function errResult(err: unknown): ToolResult {
  if (err instanceof WebError) {
    return {
      content: `web error (${err.code}): ${err.message}`,
      isError: true,
    };
  }
  return {
    content: err instanceof Error ? err.message : String(err),
    isError: true,
  };
}

/** Build `web_search` + `web_fetch` tools bound to a runtime. */
export function makeWebTools(runtime: WebRuntime): Tool[] {
  const webSearch: Tool = {
    name: "web_search",
    description:
      "Search the web. Returns sources (url, title, snippet). " +
      "Requires a configured search provider.",
    parameters: z.object({
      query: z.string().describe("Search query"),
      maxResults: z
        .number()
        .int()
        .positive()
        .max(20)
        .optional()
        .describe("Max sources to return (default 5)"),
    }),
    output: jsonObjectOutput,
    async execute(args, ctx): Promise<ToolResult> {
      try {
        const result = await runtime.search(
          {
            query: args.query,
            maxResults: args.maxResults ?? 5,
          },
          ctx.abortSignal,
        );
        return { content: JSON.stringify(result) };
      } catch (err) {
        return errResult(err);
      }
    },
  };

  const webFetch: Tool = {
    name: "web_fetch",
    description:
      "Fetch a URL and return a size-capped text/html body. " +
      "Non-2xx responses are returned as results (not errors).",
    parameters: z.object({
      url: z.string().url().describe("HTTP(S) URL to fetch"),
    }),
    output: jsonObjectOutput,
    async execute(args, ctx): Promise<ToolResult> {
      try {
        const result = await runtime.fetch(
          { url: args.url },
          ctx.abortSignal,
        );
        return { content: JSON.stringify(result) };
      } catch (err) {
        return errResult(err);
      }
    },
  };

  return [webSearch, webFetch];
}

/** Register web tools on a tool registry. */
export function registerWebTools(
  tools: { register(tool: Tool): unknown },
  runtime: WebRuntime,
): void {
  for (const tool of makeWebTools(runtime)) {
    tools.register(tool);
  }
}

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

export function isHtmlShell(html: string): boolean {
  const visible = html
    .replace(/<!--[\s\S]*?-->/gu, " ")
    .replace(/<(script|style|noscript|template|head)\b[^>]*>[\s\S]*?<\/\1\s*>/giu, " ")
    .replace(/<[^>]+>/gu, " ")
    .replace(/&(?:nbsp|#160);/giu, " ")
    .replace(/\s+/gu, " ")
    .trim();
  return visible.length < 200 && /<script\b/iu.test(html);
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
      "Non-2xx responses are returned as results (not errors). " +
      'Set render to "oasis" to execute JavaScript in an anonymous Oasis browser, or "auto" to render HTML pages with little initial content. Default: "http".',
    parameters: z.object({
      url: z.string().url().describe("HTTP(S) URL to fetch"),
      render: z.enum(["http", "oasis", "auto"]).optional()
        .describe("Rendering mode: http (default), oasis, or auto"),
    }),
    output: jsonObjectOutput,
    timeoutMs: 180_000,
    async execute(args, ctx): Promise<ToolResult> {
      try {
        const render = args.render ?? "http";
        if (render === "http") {
          const result = await runtime.fetch({ url: args.url }, ctx.abortSignal);
          return { content: JSON.stringify(result) };
        }
        const { requireBrowserAccess } = await import("../tools/builtin/browser/gate.js");
        const { collaborationKind } = await import("../tools/builtin/browser/oasis-permissions.js");
        const denied = requireBrowserAccess(ctx);
        if (denied && render === "oasis") return denied;
        if (collaborationKind(ctx) === "review" && render === "oasis") {
          return { content: "blocked by collaboration mode (review): rendered web_fetch is not allowed", isError: true };
        }
        const result = await runtime.fetch({ url: args.url }, ctx.abortSignal);
        if (result.body.kind !== "html") return { content: JSON.stringify(result) };
        if (render === "auto") {
          if (denied || collaborationKind(ctx) === "review" ||
              result.statusCode < 200 || result.statusCode >= 300 ||
              !isHtmlShell(result.body.content)) {
            return { content: JSON.stringify(result) };
          }
        }
        const { loadOasisRuntime } = await import("../tools/builtin/browser/oasis-runtime-loader.js");
        const { getOasisToolConfig } = await import("../tools/builtin/browser/oasis-managers.js");
        const oasis = await loadOasisRuntime();
        const config = getOasisToolConfig();
        const url = oasis.util.normalizeNavigableUrl(result.url || args.url);
        const allowPrivateNetwork = config.allowPrivateNetwork === true;
        const verdict = oasis.createOasisRequestPolicy({
          allowPrivateNetwork,
          blockedHostnames: config.blockedHostnames,
        })({ url });
        try {
          if (verdict !== "allow") {
            throw new Error(typeof verdict === "object" ? verdict.reason : "URL blocked by policy");
          }
          const rendered = await oasis.ext.runPooledPrint({
            request: {
              url,
              format: "html",
              viewport: config.defaultViewport,
              allowPrivateNetwork,
              blockedHostnames: config.blockedHostnames,
              strict: false,
              includeResponse: true,
              readOnly: true,
            },
            cwd: ctx.cwd,
            config: { ...config },
            signal: ctx.abortSignal,
            agentKey: `${ctx.session.id}\u0000anonymous-web-fetch`,
          });
          const html = String(rendered.text ?? "");
          const bytes = Buffer.from(html, "utf8");
          const maxBytes = 512 * 1024;
          const truncated = bytes.byteLength > maxBytes;
          return {
            content: JSON.stringify({
              url: rendered.url ?? result.url,
              statusCode: typeof rendered.status === "number" ? rendered.status : result.statusCode,
              body: {
                kind: "html",
                content: truncated ? bytes.subarray(0, maxBytes).toString("utf8").replace(/\uFFFD$/u, "") : html,
              },
              truncated,
              rendered: "oasis",
              title: rendered.title ?? "",
            }),
          };
        } catch (error) {
          if (render === "auto" && !ctx.abortSignal?.aborted) {
            return {
              content: JSON.stringify({
                ...result,
                renderError: error instanceof Error ? error.message : String(error),
              }),
            };
          }
          throw error;
        }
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

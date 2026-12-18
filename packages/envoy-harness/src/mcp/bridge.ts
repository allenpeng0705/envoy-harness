/**
 * Phase G — MCP tool bridge: connect MCP servers to envoy's model-facing
 * tools.
 *
 * Every tool from every registered MCP client becomes an envoy `Tool`
 * named `mcp__<server>__<rawName>` (the same server-qualified convention
 * Codex, Claude Code, and deepseek's `dsh-mcp-client` use), so the whole
 * MCP ecosystem — not just one harness — is reusable through envoy's
 * existing tool registry, hooks, permissions, and sandbox.
 *
 * `registerMcpTools` is additive: it registers the bridge tools and
 * returns `{ registered, catalog }` for the host's bookkeeping / prompt
 * catalog. Call it after the registry is populated (or re-call to
 * re-sync after a server's tool list changes).
 */

import type {
  MultimodalToolContent,
  ToolImageContent,
} from "../tools/multimodal.js";
import {
  multimodalToolContentToText,
} from "../tools/multimodal.js";
import { withExposure } from "../tools/deferred.js";
import type { Tool, ToolResult } from "../tools/types.js";
import {
  mcpContentBlocks,
  multimodalToolOutput,
  relaxOptionalNulls,
  toolFailureMessage,
} from "../tools/contract.js";
import {
  mcpToolName,
  parseMcpToolName,
  type McpCallToolResult,
  type McpClientRegistry,
} from "./types.js";

export interface McpToolBridgeResult {
  /** Number of MCP tools registered as envoy tools. */
  registered: number;
  /** Sorted `mcp__<server>__<tool>` names (one per line) for catalogs. */
  catalog: string;
  /** Servers whose tool list could not be read (others still registered). */
  errors: ReadonlyArray<{ server: string; error: string }>;
}

/**
 * Convert an MCP `tools/call` result into multimodal tool content so
 * image blocks reach the model as vision input (not text placeholders).
 */
export function mcpResultToMultimodal(
  result: McpCallToolResult,
): MultimodalToolContent {
  const textParts: string[] = [];
  const images: ToolImageContent[] = [];
  for (const block of result.content) {
    switch (block.type) {
      case "text":
        textParts.push(block.text);
        break;
      case "image":
        images.push({ mimeType: block.mimeType, data: block.data });
        break;
      case "resource":
        textParts.push(block.text ?? `[resource ${block.uri}]`);
        break;
    }
  }
  return { text: textParts.join("\n"), images };
}

/** Text-only rendering (legacy / hosts without vision). */
export function formatMcpResult(result: McpCallToolResult): string {
  return multimodalToolContentToText(mcpResultToMultimodal(result));
}

/**
 * Register every MCP tool from every registered client into an envoy
 * tool registry. Duplicate server names (or duplicate tool names within a
 * server) throw via the registry's own duplicate checks.
 */
export interface RegisterMcpToolsOptions {
  /**
   * When true (CLI default), tools are deferred until `tool_search`
   * grants them. Library callers may leave false for always-visible MCP.
   */
  deferred?: boolean;
}

export async function registerMcpTools(
  tools: { register(tool: Tool): unknown },
  registry: McpClientRegistry,
  options?: RegisterMcpToolsOptions,
): Promise<McpToolBridgeResult> {
  const deferred = options?.deferred === true;
  let registered = 0;
  const catalog: string[] = [];
  const errors: Array<{ server: string; error: string }> = [];
  for (const serverName of registry.list()) {
    const client = registry.get(serverName);
    if (client === undefined) continue;
    let mcpTools;
    try {
      mcpTools = await client.listTools();
    } catch (err) {
      // Per-server isolation: a down/unresponsive server must not
      // prevent the other servers' tools from registering.
      errors.push({
        server: serverName,
        error: err instanceof Error ? err.message : String(err),
      });
      continue;
    }
    for (const tool of mcpTools) {
      const fullName = mcpToolName(serverName, tool.name);
      const parsed = parseMcpToolName(fullName);
      const bridged: Tool = {
        name: fullName,
        description: tool.description,
        parameters: tool.inputSchema,
        output: multimodalToolOutput,
        async execute(args): Promise<ToolResult> {
          const meta = {
            mcp: {
              server: parsed?.serverName ?? serverName,
              tool: parsed?.toolName ?? tool.name,
            },
          };
          try {
            const result = await client.callTool(tool.name, args);
            const blocks = mcpContentBlocks.safeParse(result.content);
            if (!blocks.success) {
              return {
                content: toolFailureMessage(
                  `invalid output from ${fullName}: ${blocks.error.message}`,
                  "invalid_output",
                ),
                isError: true,
                meta: { ...meta, failure: { code: "invalid_output", ran: true } },
              };
            }
            // A failed call is not matched against the success schema.
            // The tool has already run; the model still needs the error.
            if (
              result.isError !== true &&
              tool.outputSchema !== undefined &&
              result.structuredContent !== undefined
            ) {
              const structured = tool.outputSchema.safeParse(
                relaxOptionalNulls(result.structuredContent, tool.outputSchema),
              );
              if (!structured.success) {
                return {
                  content: toolFailureMessage(
                    `invalid output from ${fullName}: ${structured.error.message}`,
                    "invalid_output",
                  ),
                  isError: true,
                  meta: { ...meta, failure: { code: "invalid_output", ran: true } },
                };
              }
            }
            if (result.isError === true) {
              return {
                content: mcpResultToMultimodal(result),
                isError: true,
                meta: { ...meta, failure: { code: "execution", ran: true } },
              };
            }
            return {
              content: mcpResultToMultimodal(result),
              meta,
            };
          } catch (err) {
            return {
              content: toolFailureMessage(
                `mcp error (${fullName}): ${
                  err instanceof Error ? err.message : String(err)
                }`,
                "execution",
              ),
              isError: true,
              meta: {
                ...meta,
                failure: { code: "execution", ran: true },
              },
            };
          }
        },
      };
      tools.register(deferred ? withExposure(bridged, "deferred") : bridged);
      registered++;
      catalog.push(fullName);
    }
  }
  return { registered, catalog: catalog.sort().join("\n"), errors };
}

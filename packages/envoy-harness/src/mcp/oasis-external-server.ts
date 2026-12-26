import { randomUUID } from "node:crypto";
import * as path from "node:path";
import * as readline from "node:readline";
import type { Readable, Writable } from "node:stream";

import { policyFromMode } from "../permissions/policy.js";
import { InMemorySession } from "../session.js";
import { isMultimodalToolContent } from "../tools/multimodal.js";
import type { ToolContext } from "../tools/types.js";
import { VERSION } from "../version.js";
import { OASIS_MCP_CATALOG } from "./oasis-mcp-catalog.js";
import { closeOasisMcp, makeOasisMcpTools, oasisMcpInputSchema } from "./oasis-mcp.js";

export type OasisExternalMode = "read-only" | "workspace-write" | "danger-full-access";

interface Request {
  jsonrpc?: string;
  id?: string | number | null;
  method?: string;
  params?: Record<string, unknown>;
}

/**
 * Browser-only MCP server for other coding agents. Unlike exposing the Oasis
 * binary directly, every call goes through the harness workspace and network
 * checks. Standard MCP clients use newline-delimited JSON.
 */
export async function runExternalOasisMcpServer(options: {
  cwd: string;
  mode: OasisExternalMode;
  input?: Readable;
  output?: Pick<Writable, "write">;
}): Promise<void> {
  const cwd = path.resolve(options.cwd);
  const input = options.input ?? process.stdin;
  const output = options.output ?? process.stdout;
  const id = `external-oasis-${randomUUID()}`;
  const session = new InMemorySession(id, { cwd, startedAt: new Date().toISOString() });
  const tools = new Map(
    makeOasisMcpTools().map((tool) => [tool.name.replace(/^mcp__oasis__/u, ""), tool]),
  );
  const definitions = [
    ...OASIS_MCP_CATALOG.map((definition) => ({
      name: definition.name,
      description: definition.description,
      inputSchema: oasisMcpInputSchema(definition),
    })),
    {
      name: "oasis_scene",
      description: "Read the current Oasis spatial scene.",
      inputSchema: { type: "object", properties: {}, additionalProperties: false },
    },
  ];

  const write = (message: unknown): void => {
    output.write(`${JSON.stringify(message)}\n`);
  };
  const controllers = new Map<string | number, AbortController>();
  let initialized = false;
  let queue = Promise.resolve();

  const handle = async (request: Request): Promise<void> => {
    if (request.id === undefined || request.id === null) return;
    const requestId = request.id;
    const reply = (result: unknown): void => write({ jsonrpc: "2.0", id: requestId, result });
    const error = (code: number, message: string): void =>
      write({ jsonrpc: "2.0", id: requestId, error: { code, message } });
    try {
      const params = request.params ?? {};
      switch (request.method) {
        case "initialize": {
          initialized = true;
          const requested = params.protocolVersion;
          const supported = ["2025-06-18", "2025-03-26", "2024-11-05"];
          reply({
            protocolVersion:
              typeof requested === "string" && supported.includes(requested)
                ? requested
                : "2025-03-26",
            capabilities: { tools: {}, resources: {} },
            serverInfo: { name: "envoy-oasis", version: VERSION },
            instructions:
              "Use Oasis to inspect and interact with web pages. For a trusted local development server, " +
              "call oasis_navigate with allowLocalDevelopment=true.",
          });
          return;
        }
        case "ping":
          reply({});
          return;
      }
      if (!initialized) {
        error(-32000, "not initialized");
        return;
      }
      let name: string;
      let args: unknown;
      if (request.method === "tools/list") {
        reply({ tools: definitions });
        return;
      } else if (request.method === "resources/list") {
        reply({
          resources: [{
            uri: "oasis://scene/current",
            name: "Current Oasis spatial scene",
            mimeType: "text/plain",
          }],
        });
        return;
      } else if (request.method === "resources/templates/list") {
        reply({ resourceTemplates: [] });
        return;
      } else if (request.method === "tools/call") {
        if (typeof params.name !== "string" || !tools.has(params.name)) {
          error(-32602, `unknown tool: ${String(params.name)}`);
          return;
        }
        name = params.name;
        args = params.arguments ?? {};
      } else if (request.method === "resources/read") {
        if (params.uri !== "oasis://scene/current") {
          error(-32002, "resource not found");
          return;
        }
        name = "oasis_scene";
        args = {};
      } else {
        error(-32601, `method not found: ${String(request.method)}`);
        return;
      }

      const tool = tools.get(name)!;
      const parsed = tool.parameters.safeParse(args);
      if (!parsed.success) {
        reply({ content: [{ type: "text", text: parsed.error.message }], isError: true });
        return;
      }
      const controller = controllers.get(requestId) ?? new AbortController();
      const ctx: ToolContext = {
        cwd,
        session,
        abortSignal: controller.signal,
        sandboxPolicy: policyFromMode(options.mode, cwd),
      };
      try {
        const result = await tool.execute(parsed.data, ctx);
        const content = isMultimodalToolContent(result.content)
          ? [
              ...(result.content.text ? [{ type: "text", text: result.content.text }] : []),
              ...result.content.images.map((image) => ({
                type: "image",
                data: image.data,
                mimeType: image.mimeType,
              })),
            ]
          : [{
              type: "text",
              text: typeof result.content === "string"
                ? result.content
                : JSON.stringify(result.content),
            }];
        if (request.method === "resources/read" && !result.isError) {
          const text = content.map((block) => block.type === "text" && "text" in block ? block.text : "").join("\n");
          reply({ contents: [{ uri: "oasis://scene/current", mimeType: "text/plain", text }] });
        } else {
          reply({ content, isError: result.isError === true });
        }
      } finally {
        controllers.delete(requestId);
      }
    } catch (err) {
      error(-32000, err instanceof Error ? err.message : String(err));
    }
  };

  const lines = readline.createInterface({ input, crlfDelay: Infinity });
  let stop!: () => void;
  const stopped = new Promise<void>((resolve) => { stop = resolve; });
  const onSignal = (): void => {
    lines.close();
    stop();
  };
  process.once("SIGTERM", onSignal);
  process.once("SIGINT", onSignal);

  try {
    lines.on("line", (line) => {
      if (!line.trim()) return;
      let request: Request;
      try {
        request = JSON.parse(line) as Request;
      } catch {
        write({ jsonrpc: "2.0", id: null, error: { code: -32700, message: "parse error" } });
        return;
      }
      if (!request || typeof request !== "object" || Array.isArray(request)) {
        write({ jsonrpc: "2.0", id: null, error: { code: -32600, message: "invalid request" } });
        return;
      }
      if (request.method === "notifications/cancelled") {
        const cancelled = request.params?.requestId;
        if (typeof cancelled === "string" || typeof cancelled === "number") {
          controllers.get(cancelled)?.abort();
        }
        return;
      }
      if (
        (request.method === "tools/call" || request.method === "resources/read") &&
        (typeof request.id === "string" || typeof request.id === "number")
      ) {
        controllers.set(request.id, new AbortController());
      }
      queue = queue.then(() => handle(request));
    });
    lines.once("close", stop);
    await stopped;
  } finally {
    for (const controller of controllers.values()) controller.abort();
    await closeOasisMcp(id);
    process.off("SIGTERM", onSignal);
    process.off("SIGINT", onSignal);
  }
}

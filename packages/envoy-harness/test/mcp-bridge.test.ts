/**
 * Phase G — MCP tool bridge: MCP servers' tools become envoy tools
 * (`mcp__<server>__<tool>`) and route back to the right client.
 */

import { describe, expect, it } from "vitest";
import { z } from "zod";

import {
  DefaultMcpClientRegistry,
  formatMcpResult,
  mcpResultToMultimodal,
  registerMcpTools,
  type McpClient,
} from "../src/mcp/index.js";
import { ToolRegistry } from "../src/tools/index.js";

function fakeClient(
  serverName: string,
  tools: Array<{
    name: string;
    description: string;
    result: unknown;
    throws?: boolean;
  }>,
): McpClient {
  return {
    serverName,
    async listTools() {
      return tools.map((t) => ({
        name: t.name,
        description: t.description,
        inputSchema: z.object({}),
      }));
    },
    async callTool(name, _args) {
      const tool = tools.find((t) => t.name === name);
      if (tool?.throws) throw new Error(`boom on ${name}`);
      return { content: [{ type: "text", text: String(tool?.result ?? "ok") }] };
    },
    async close() {},
  };
}

describe("registerMcpTools", () => {
  it("registers namespaced tools and routes calls to the right client", async () => {
    const registry = new DefaultMcpClientRegistry();
    registry.register(
      fakeClient("github", [
        { name: "create_issue", description: "Create an issue", result: "created" },
      ]),
    );
    registry.register(
      fakeClient("web", [{ name: "search", description: "Search", result: "hits" }]),
    );

    const tools = new ToolRegistry();
    const result = await registerMcpTools(tools, registry);
    expect(result.registered).toBe(2);
    expect(result.catalog).toContain("mcp__github__create_issue");
    expect(result.catalog).toContain("mcp__web__search");

    const githubTool = tools.get("mcp__github__create_issue");
    expect(githubTool).toBeDefined();
    expect(githubTool?.description).toBe("Create an issue");

    const out = await githubTool!.execute({}, { cwd: "/tmp", session: { id: "s" } as never, abortSignal: new AbortController().signal });
    expect(out.content).toEqual({ text: "created", images: [] });

    const webTool = tools.get("mcp__web__search");
    const webOut = await webTool!.execute({}, { cwd: "/tmp", session: { id: "s" } as never, abortSignal: new AbortController().signal });
    expect(webOut.content).toEqual({ text: "hits", images: [] });
  });

  it("keeps an error result when structuredContent misses the success schema", async () => {
    const registry = new DefaultMcpClientRegistry();
    registry.register({
      serverName: "calc",
      async listTools() {
        return [
          {
            name: "add",
            description: "Add",
            inputSchema: z.object({}),
            outputSchema: z.object({ result: z.number() }),
          },
        ];
      },
      async callTool() {
        return {
          content: [{ type: "text" as const, text: "overflow" }],
          isError: true,
          structuredContent: { error: "overflow" },
        };
      },
      async close() {},
    });
    const tools = new ToolRegistry();
    await registerMcpTools(tools, registry);
    const out = await tools.get("mcp__calc__add")!.execute(
      {},
      { cwd: "/tmp", session: { id: "s" } as never, abortSignal: new AbortController().signal },
    );
    expect(out.isError).toBe(true);
    expect(out.content).toEqual({ text: "overflow", images: [] });
    expect(out.meta?.failure).toEqual({ code: "execution", ran: true });
  });

  it("keeps structured content that matches the success schema", async () => {
    const registry = new DefaultMcpClientRegistry();
    registry.register({
      serverName: "calc",
      async listTools() {
        return [
          {
            name: "add",
            description: "Add",
            inputSchema: z.object({}),
            outputSchema: z.object({ result: z.number() }),
          },
        ];
      },
      async callTool() {
        return {
          content: [{ type: "text" as const, text: "3" }],
          structuredContent: { result: 3 },
        };
      },
      async close() {},
    });
    const tools = new ToolRegistry();
    await registerMcpTools(tools, registry);
    const out = await tools.get("mcp__calc__add")!.execute(
      {},
      { cwd: "/tmp", session: { id: "s" } as never, abortSignal: new AbortController().signal },
    );
    expect(out.isError).toBeUndefined();
    expect(out.content).toEqual({ text: "3", images: [] });
  });

  it("accepts null for an optional structured field and rejects null for a required one", async () => {
    const registry = new DefaultMcpClientRegistry();
    registry.register({
      serverName: "calc",
      async listTools() {
        return [
          {
            name: "add",
            description: "Add",
            inputSchema: z.object({}),
            outputSchema: z.object({
              result: z.number(),
              note: z.string().optional(),
            }),
          },
        ];
      },
      async callTool(_name, args) {
        if (args.kind === "bad") {
          return {
            content: [{ type: "text" as const, text: "bad" }],
            structuredContent: { result: null, note: "x" },
          };
        }
        return {
          content: [{ type: "text" as const, text: "3" }],
          structuredContent: { result: 3, note: null },
        };
      },
      async close() {},
    });
    const tools = new ToolRegistry();
    await registerMcpTools(tools, registry);
    const ctx = {
      cwd: "/tmp",
      session: { id: "s" } as never,
      abortSignal: new AbortController().signal,
    };
    const good = await tools.get("mcp__calc__add")!.execute({}, ctx);
    expect(good.isError).toBeUndefined();
    expect(good.content).toEqual({ text: "3", images: [] });
    const bad = await tools.get("mcp__calc__add")!.execute({ kind: "bad" }, ctx);
    expect(bad.isError).toBe(true);
    expect(String(bad.content)).toMatch(/result/);
  });

  it("turns a success whose structured content misses the schema into an error", async () => {
    const registry = new DefaultMcpClientRegistry();
    registry.register({
      serverName: "calc",
      async listTools() {
        return [
          {
            name: "add",
            description: "Add",
            inputSchema: z.object({}),
            outputSchema: z.object({ result: z.number() }),
          },
        ];
      },
      async callTool() {
        return {
          content: [{ type: "text" as const, text: "nope" }],
          structuredContent: { result: "nope" },
        };
      },
      async close() {},
    });
    const tools = new ToolRegistry();
    await registerMcpTools(tools, registry);
    const out = await tools.get("mcp__calc__add")!.execute(
      {},
      { cwd: "/tmp", session: { id: "s" } as never, abortSignal: new AbortController().signal },
    );
    expect(out.isError).toBe(true);
    expect(String(out.content)).toMatch(/^Error: invalid output from mcp__calc__add/);
    expect(String(out.content)).toMatch(/already ran/);
    expect(out.meta?.failure).toEqual({ code: "invalid_output", ran: true });
  });

  it("rejects a text block that has no text", async () => {
    const registry = new DefaultMcpClientRegistry();
    registry.register({
      serverName: "calc",
      async listTools() {
        return [
          {
            name: "add",
            description: "Add",
            inputSchema: z.object({}),
          },
        ];
      },
      async callTool() {
        return { content: [{ type: "text" as const }] };
      },
      async close() {},
    });
    const tools = new ToolRegistry();
    await registerMcpTools(tools, registry);
    const out = await tools.get("mcp__calc__add")!.execute(
      {},
      { cwd: "/tmp", session: { id: "s" } as never, abortSignal: new AbortController().signal },
    );
    expect(out.isError).toBe(true);
    expect(String(out.content)).toMatch(/^Error: invalid output from mcp__calc__add/);
    expect(String(out.content)).toMatch(/text block requires text/);
  });

  it("maps client errors to isError results", async () => {
    const registry = new DefaultMcpClientRegistry();
    registry.register(
      fakeClient("github", [
        { name: "broken", description: "B", result: "", throws: true },
      ]),
    );
    const tools = new ToolRegistry();
    await registerMcpTools(tools, registry);
    const out = await tools
      .get("mcp__github__broken")!
      .execute({}, { cwd: "/tmp", session: { id: "s" } as never, abortSignal: new AbortController().signal });
    expect(out.isError).toBe(true);
    expect(String(out.content)).toMatch(/^Error: mcp error \(mcp__github__broken\):/);
    expect(String(out.content)).toContain("boom on broken");
    expect(out.meta?.failure).toEqual({ code: "execution", ran: true });
  });

  it("isolates a failing server and still registers the others", async () => {
    const registry = new DefaultMcpClientRegistry();
    registry.register({
      serverName: "down",
      async listTools() {
        throw new Error("server unreachable");
      },
      async callTool() {
        return { content: [] };
      },
      async close() {},
    });
    registry.register(
      fakeClient("web", [{ name: "search", description: "Search", result: "hits" }]),
    );
    const tools = new ToolRegistry();
    const result = await registerMcpTools(tools, registry);
    expect(result.registered).toBe(1);
    expect(result.errors).toEqual([
      { server: "down", error: "server unreachable" },
    ]);
    expect(tools.get("mcp__web__search")).toBeDefined();
  });
});

describe("formatMcpResult", () => {
  it("renders text blocks and notes attached vision images", () => {
    const text = formatMcpResult({
      content: [
        { type: "text", text: "hello" },
        { type: "image", data: "abc", mimeType: "image/png" },
      ],
    });
    expect(text).toContain("hello");
    expect(text).toContain("image/png");
    expect(text).toContain("attached for vision");
  });
});

describe("mcpResultToMultimodal", () => {
  it("preserves image blocks for model vision", () => {
    const mm = mcpResultToMultimodal({
      content: [
        { type: "text", text: "shot" },
        { type: "image", data: "abc123", mimeType: "image/png" },
      ],
    });
    expect(mm.text).toBe("shot");
    expect(mm.images).toEqual([
      { mimeType: "image/png", data: "abc123" },
    ]);
  });
});

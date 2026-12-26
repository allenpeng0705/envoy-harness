/**
 * Tools layer hardening — coding packs, domain unlock, deferred MCP.
 */

import { describe, expect, it } from "vitest";
import { z } from "zod";

import {
  ALL_BUILTIN_TOOLS,
  BROWSER_TOOL_NAMES,
  CODING_BUILTIN_TOOLS,
  MOBILE_DEVICE_TOOL_NAMES,
  ToolRegistry,
  getToolExposure,
  resolveAgentRuntimeConfig,
  withExposure,
} from "../src/index.js";
import {
  domainPacksFromPolicy,
  registerCliBuiltinTools,
  registerDomainBuiltinTools,
} from "../src/cli/run/register-builtin-tools.js";
import { registerMcpTools } from "../src/mcp/bridge.js";
import type { McpClient, McpClientRegistry, McpTool } from "../src/mcp/types.js";
import { textToolOutput } from "../src/tools/contract.js";

describe("CODING_BUILTIN_TOOLS", () => {
  it("excludes browser and mobile tool names", () => {
    const names = CODING_BUILTIN_TOOLS.map((t) => t.name);
    for (const n of BROWSER_TOOL_NAMES) {
      expect(names).not.toContain(n);
    }
    for (const n of MOBILE_DEVICE_TOOL_NAMES) {
      expect(names).not.toContain(n);
    }
    expect(names).toContain("read_file");
    expect(names).toContain("bash");
    expect(names).toContain("git");
  });

  it("ALL_BUILTIN_TOOLS includes domain packs", () => {
    const names = ALL_BUILTIN_TOOLS.map((t) => t.name);
    expect(names).toContain("browser_navigate");
    expect(names).toContain("oasis_native");
    expect(names).toContain("oasis_browser");
    expect(names).toContain("device_list");
    expect(names.indexOf("oasis_native")).toBeLessThan(names.indexOf("oasis_browser"));
    expect(names.indexOf("oasis_browser")).toBeLessThan(names.indexOf("browser_navigate"));
  });
});

describe("registerDomainBuiltinTools", () => {
  it("registers native-first Oasis tools and Playwright compatibility when requested", () => {
    const tools = new ToolRegistry();
    registerCliBuiltinTools(tools, { spillRoot: "/tmp/spill-test" });
    expect(tools.get("browser_navigate")).toBeUndefined();
    expect(tools.get("oasis_native")).toBeUndefined();
    registerDomainBuiltinTools(tools, { browser: true, mobile: false });
    expect(tools.get("oasis_native")).toBeDefined();
    expect(tools.get("oasis_browser")).toBeDefined();
    expect(tools.get("browser_navigate")).toBeDefined();
    expect(tools.get("device_list")).toBeUndefined();
    const names = tools.names();
    expect(names.indexOf("oasis_native")).toBeLessThan(names.indexOf("oasis_browser"));
    expect(names.indexOf("oasis_browser")).toBeLessThan(names.indexOf("browser_navigate"));
  });

  it("is idempotent so a later policy unlock can re-register packs", () => {
    const tools = new ToolRegistry();
    registerDomainBuiltinTools(tools, { browser: true, mobile: true });
    expect(() =>
      registerDomainBuiltinTools(tools, { browser: true, mobile: true }),
    ).not.toThrow();
    expect(tools.get("oasis_native")).toBeDefined();
    expect(tools.get("device_list")).toBeDefined();
  });

  it("domainPacksFromPolicy allows both packs on default workspace-write", () => {
    const runtime = resolveAgentRuntimeConfig("/tmp/spa", {});
    const packs = domainPacksFromPolicy(runtime.sandboxPolicy);
    expect(packs.browser).toBe(true);
    expect(packs.mobile).toBe(true);
  });
});

describe("MCP bridge deferred + meta", () => {
  it("marks bridged tools deferred when requested", async () => {
    const fakeTool: McpTool = {
      name: "ping",
      description: "ping",
      inputSchema: z.object({}),
    };
    const client: McpClient = {
      serverName: "demo",
      async close() {},
      async listTools() {
        return [fakeTool];
      },
      async callTool() {
        throw new Error("boom");
      },
    };
    const registry: McpClientRegistry = {
      register() {},
      async unregister() {},
      get() {
        return client;
      },
      list() {
        return ["demo"];
      },
      async closeAll() {},
      async collectTools() {
        return [];
      },
    };
    const tools = new ToolRegistry();
    await registerMcpTools(tools, registry, { deferred: true });
    const t = tools.get("mcp__demo__ping");
    expect(t).toBeDefined();
    expect(getToolExposure(t!)).toBe("deferred");
    const result = await t!.execute({}, {
      cwd: "/tmp",
      session: { id: "s" } as never,
      abortSignal: new AbortController().signal,
      sandboxPolicy: resolveAgentRuntimeConfig("/tmp", {}).sandboxPolicy,
    });
    expect(result.isError).toBe(true);
    expect(result.meta?.mcp?.server).toBe("demo");
  });
});

describe("withExposure helper", () => {
  it("tags tools deferred", () => {
    const t = withExposure(
      {
        name: "web_search",
        description: "x",
        parameters: z.object({}),
        output: textToolOutput,
        async execute() {
          return { content: "ok" };
        },
      },
      "deferred",
    );
    expect(getToolExposure(t)).toBe("deferred");
  });
});

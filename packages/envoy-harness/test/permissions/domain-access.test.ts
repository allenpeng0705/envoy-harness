/**
 * Domain tools are model-selected: default sandbox modes allow them,
 * and each domain tool call receives expanded writable roots + network.
 */

import * as path from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import {
  Agent,
  expandSandboxPolicyForDomainTool,
  InMemorySession,
  isMobileDeviceAccessAllowed,
  isWebBrowserAccessAllowed,
  policyFromMode,
  ToolRegistry,
} from "../../src/index.js";
import { HookRegistry } from "../../src/hooks/index.js";
import type { SandboxPolicy } from "../../src/types.js";
import type { Tool } from "../../src/tools/types.js";
import {
  browserNavigateTool,
  setBrowserSessionManager,
  type BrowserPageHandle,
  type BrowserSessionManager,
} from "../../src/tools/builtin/browser/index.js";
import { FakeModel, textResponse, toolCall } from "../fixtures/fake-model.js";

describe("domain access for model-selected tools", () => {
  it("allows browser and mobile tools on read-only and workspace-write", () => {
    expect(
      isWebBrowserAccessAllowed(policyFromMode("workspace-write", "/tmp/spa")),
    ).toBe(true);
    expect(
      isMobileDeviceAccessAllowed(policyFromMode("read-only", "/tmp/app")),
    ).toBe(true);
    expect(isWebBrowserAccessAllowed(undefined)).toBe(false);
    expect(isMobileDeviceAccessAllowed(undefined)).toBe(false);
  });

  it("expands webdev roots and network when oasis_native runs", () => {
    const live = policyFromMode("workspace-write", "/tmp/spa");
    expect(live.networkAccess).toBe(false);
    const expanded = expandSandboxPolicyForDomainTool(
      live,
      "oasis_native",
      "/tmp/spa",
    );
    expect(expanded.networkAccess).toBe(true);
    expect(expanded.writableRoots).toContain(path.join("/tmp/spa", ".next"));
    expect(expanded.writableRoots).toContain("/tmp/spa");
  });

  it("expands mobile roots when device_list runs", () => {
    const live = policyFromMode("workspace-write", "/tmp/app");
    const expanded = expandSandboxPolicyForDomainTool(
      live,
      "device_list",
      "/tmp/app",
    );
    expect(expanded.networkAccess).toBe(true);
    expect(
      expanded.writableRoots.some((root) => root.includes("CoreSimulator")),
    ).toBe(true);
  });

  it("Agent.ensureDomainAccessForTool mutates the live policy without renaming the preset", () => {
    const agent = new Agent({
      model: new FakeModel([textResponse("ok")]),
      tools: new ToolRegistry(),
      hooks: new HookRegistry(),
      session: new InMemorySession("auto-tools", {
        cwd: "/tmp/spa",
        permissionMode: "workspace-write",
        startedAt: new Date().toISOString(),
      }),
      cwd: "/tmp/spa",
      sandboxPolicy: policyFromMode("workspace-write", "/tmp/spa"),
    });
    expect(agent.getPermissionPreset()).toBeUndefined();
    expect(agent.sandboxPolicy.networkAccess).toBe(false);
    agent.ensureDomainAccessForTool("browser_navigate");
    expect(agent.sandboxPolicy.networkAccess).toBe(true);
    expect(agent.sandboxPolicy.writableRoots).toContain(
      path.join("/tmp/spa", "node_modules", ".vite"),
    );
    expect(agent.getPermissionPreset()).toBeUndefined();
  });

  it("does not expand policy for a non-domain tool", () => {
    const live = policyFromMode("workspace-write", "/tmp/spa");
    expect(expandSandboxPolicyForDomainTool(live, "bash", "/tmp/spa")).toBe(live);
  });

  it("is idempotent and keeps browser and mobile roots separate", () => {
    const live = policyFromMode("workspace-write", "/tmp/spa");
    const browser = expandSandboxPolicyForDomainTool(live, "oasis_native", "/tmp/spa");
    expect(
      expandSandboxPolicyForDomainTool(browser, "browser_navigate", "/tmp/spa"),
    ).toBe(browser);
    expect(browser.writableRoots.some((root) => root.includes("CoreSimulator"))).toBe(
      false,
    );
    const mobile = expandSandboxPolicyForDomainTool(live, "device_list", "/tmp/app");
    expect(mobile.writableRoots).not.toContain(path.join("/tmp/app", ".next"));
  });

  it("still honours env unlocks when no sandbox policy is present", () => {
    const previousWeb = process.env.ENVOY_WEB_TOOLS;
    const previousMobile = process.env.ENVOY_MOBILE_TOOLS;
    process.env.ENVOY_WEB_TOOLS = "1";
    process.env.ENVOY_MOBILE_TOOLS = "1";
    try {
      expect(isWebBrowserAccessAllowed(undefined)).toBe(true);
      expect(isMobileDeviceAccessAllowed(undefined)).toBe(true);
    } finally {
      if (previousWeb === undefined) delete process.env.ENVOY_WEB_TOOLS;
      else process.env.ENVOY_WEB_TOOLS = previousWeb;
      if (previousMobile === undefined) delete process.env.ENVOY_MOBILE_TOOLS;
      else process.env.ENVOY_MOBILE_TOOLS = previousMobile;
    }
  });

  it("denies an unknown sandbox mode that has no domain roots", () => {
    expect(
      isWebBrowserAccessAllowed({
        mode: "custom",
        writableRoots: ["/tmp/spa"],
      }),
    ).toBe(false);
    expect(
      isMobileDeviceAccessAllowed({
        mode: "custom",
        writableRoots: ["/tmp/app"],
      }),
    ).toBe(false);
  });
});

function mockPage(): BrowserPageHandle {
  let url = "about:blank";
  return {
    async goto(next) {
      url = next;
    },
    async accessibilitySnapshot() {
      return { role: "WebArea", name: "", children: [] };
    },
    async click() {},
    async type() {},
    async press() {},
    async screenshot() {
      return Buffer.from("png");
    },
    url: () => url,
    setRefs() {},
    resolveRef() {
      return undefined;
    },
    getConsole() {
      return [];
    },
    getNetwork() {
      return [];
    },
  };
}

function mockManager(page: BrowserPageHandle): BrowserSessionManager {
  const pages = new Map<string, BrowserPageHandle>();
  return {
    async ensurePage(key) {
      pages.set(key, page);
      return page;
    },
    getPage(key) {
      return pages.get(key);
    },
    async close(key) {
      pages.delete(key);
    },
    async closeAll() {
      pages.clear();
    },
  };
}

afterEach(() => {
  setBrowserSessionManager(undefined);
});

describe("Agent loop selects domain tools without a named preset", () => {
  it("offers oasis_native to the model on the default catalog", async () => {
    const tools = new ToolRegistry();
    tools.register(browserNavigateTool);
    const model = new FakeModel([textResponse("ok")]);
    const agent = new Agent({
      model,
      tools,
      hooks: new HookRegistry(),
      session: new InMemorySession("offer-tools", {
        cwd: "/tmp/spa",
        permissionMode: "workspace-write",
        startedAt: new Date().toISOString(),
      }),
      cwd: "/tmp/spa",
      sandboxPolicy: policyFromMode("workspace-write", "/tmp/spa"),
    });
    await agent.run("inspect the page");
    expect(model.calls[0]?.tools.map((tool) => tool.name)).toContain(
      "browser_navigate",
    );
  });

  it("expands network and webdev roots when the model calls browser_navigate", async () => {
    setBrowserSessionManager(mockManager(mockPage()));
    const tools = new ToolRegistry();
    const seen: Array<SandboxPolicy | undefined> = [];
    tools.register({
      ...browserNavigateTool,
      async execute(args, ctx) {
        seen.push(ctx.sandboxPolicy);
        return browserNavigateTool.execute(args, ctx);
      },
    } as Tool);
    const agent = new Agent({
      model: new FakeModel([
        {
          content: [
            toolCall("c1", "browser_navigate", { url: "http://127.0.0.1:5173/" }),
          ],
          stopReason: "tool_use",
        },
        textResponse("done"),
      ]),
      tools,
      hooks: new HookRegistry(),
      session: new InMemorySession("run-browser", {
        cwd: "/tmp/spa",
        permissionMode: "workspace-write",
        startedAt: new Date().toISOString(),
      }),
      cwd: "/tmp/spa",
      sandboxPolicy: policyFromMode("workspace-write", "/tmp/spa"),
      autoRun: "off",
    });
    expect(agent.sandboxPolicy.networkAccess).toBe(false);
    const result = await agent.run("open the app");
    expect(result.stopReason).toBe("end_turn");
    expect(seen).toHaveLength(1);
    expect(seen[0]?.networkAccess).toBe(true);
    expect(seen[0]?.writableRoots).toContain(path.join("/tmp/spa", ".next"));
    expect(agent.sandboxPolicy).toEqual(policyFromMode("workspace-write", "/tmp/spa"));
    expect(agent.getPermissionPreset()).toBeUndefined();
  });

  it("lets plan mode inspect a page after expanding domain roots", async () => {
    setBrowserSessionManager(mockManager(mockPage()));
    const tools = new ToolRegistry();
    const seen: Array<SandboxPolicy | undefined> = [];
    tools.register({
      ...browserNavigateTool,
      async execute(args, ctx) {
        seen.push(ctx.sandboxPolicy);
        return browserNavigateTool.execute(args, ctx);
      },
    } as Tool);
    const agent = new Agent({
      model: new FakeModel([
        {
          content: [
            toolCall("c1", "browser_navigate", { url: "http://127.0.0.1:5173/" }),
          ],
          stopReason: "tool_use",
        },
        textResponse("planned"),
      ]),
      tools,
      hooks: new HookRegistry(),
      session: new InMemorySession("plan-browser", {
        cwd: "/tmp/spa",
        permissionMode: "workspace-write",
        startedAt: new Date().toISOString(),
      }),
      cwd: "/tmp/spa",
      sandboxPolicy: policyFromMode("workspace-write", "/tmp/spa"),
      autoRun: "off",
    });
    agent.setCollaborationMode("plan");
    const result = await agent.run("inspect the UI");
    expect(result.stopReason).toBe("end_turn");
    const toolResult = result.content.find((block) => block.type === "text");
    expect(String(toolResult && "text" in toolResult ? toolResult.text : "")).toMatch(
      /planned/,
    );
    const toolMsg = agent.session.messages.find((message) => message.role === "tool");
    expect(toolMsg?.content[0]).toMatchObject({
      type: "tool_result",
      isError: false,
    });
    expect(seen).toHaveLength(1);
    expect(seen[0]?.mode).toBe("read-only");
    expect(seen[0]?.networkAccess).toBe(true);
    expect(seen[0]?.writableRoots).toContain(
      path.join("/tmp/spa", "node_modules", ".vite"),
    );
    expect(seen[0]?.writableRoots).not.toContain(path.join("/tmp/spa", "dist"));
    expect(agent.sandboxPolicy).toEqual(policyFromMode("workspace-write", "/tmp/spa"));
  });

  it("blocks browser tools in review mode without expanding domain roots", async () => {
    setBrowserSessionManager(mockManager(mockPage()));
    const tools = new ToolRegistry();
    tools.register(browserNavigateTool);
    const agent = new Agent({
      model: new FakeModel([
        {
          content: [
            toolCall("c1", "browser_navigate", { url: "http://127.0.0.1:5173/" }),
          ],
          stopReason: "tool_use",
        },
        textResponse("reviewed"),
      ]),
      tools,
      hooks: new HookRegistry(),
      session: new InMemorySession("review-deny", {
        cwd: "/tmp/spa",
        permissionMode: "workspace-write",
        startedAt: new Date().toISOString(),
      }),
      cwd: "/tmp/spa",
      sandboxPolicy: policyFromMode("workspace-write", "/tmp/spa"),
      autoRun: "off",
    });
    agent.setCollaborationMode("review");
    const result = await agent.run("review the change");
    expect(result.stopReason).toBe("end_turn");
    const toolMsg = agent.session.messages.find((message) => message.role === "tool");
    expect(toolMsg?.content[0]).toMatchObject({
      type: "tool_result",
      isError: true,
    });
    expect(String((toolMsg?.content[0] as { content?: string } | undefined)?.content)).toMatch(
      /review/,
    );
    expect(agent.sandboxPolicy.networkAccess).toBe(false);
  });

  it("hides browser tools from the model in review mode", async () => {
    const tools = new ToolRegistry();
    tools.register(browserNavigateTool);
    const model = new FakeModel([textResponse("reviewed")]);
    const agent = new Agent({
      model,
      tools,
      hooks: new HookRegistry(),
      session: new InMemorySession("review-browser", {
        cwd: "/tmp/spa",
        permissionMode: "workspace-write",
        startedAt: new Date().toISOString(),
      }),
      cwd: "/tmp/spa",
      sandboxPolicy: policyFromMode("workspace-write", "/tmp/spa"),
    });
    agent.setCollaborationMode("review");
    await agent.run("review the change");
    expect(model.calls[0]?.tools.map((tool) => tool.name)).not.toContain(
      "browser_navigate",
    );
  });
});

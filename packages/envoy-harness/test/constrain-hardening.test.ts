/**
 * Constrain hardening: CLI permission asks, pre-call cost refuse,
 * sandbox backend auto.
 */

import { describe, expect, it } from "vitest";

import {
  Agent,
  HookRegistry,
  InMemorySession,
  ToolRegistry,
  computeCost,
  defaultSandboxBackendForPlatform,
  newSessionId,
  resolveAgentRuntimeConfig,
  resolveSandboxExecutor,
  wouldExceedCostCeiling,
} from "../src/index.js";
import { shouldAskForCliTool } from "../src/cli/run/permission-ask-wiring.js";
import { NoopSandboxExecutor } from "../src/sandbox/types.js";
import { LandlockSandboxExecutor } from "../src/sandbox/backends/landlock.js";
import { SeatbeltSandboxExecutor } from "../src/sandbox/backends/seatbelt.js";

describe("shouldAskForCliTool", () => {
  it("honors autoRun over approval", () => {
    expect(
      shouldAskForCliTool({
        autoRun: "off",
        approval: "on-request",
        toolName: "bash",
        args: { command: "rm -rf /" },
      }),
    ).toBe(false);
  });

  it("maps unless-trusted to safe-only", () => {
    expect(
      shouldAskForCliTool({
        approval: "unless-trusted",
        toolName: "read_file",
        args: { path: "a.ts" },
        workspaceRoot: "/tmp/proj",
      }),
    ).toBe(false);
    expect(
      shouldAskForCliTool({
        approval: "unless-trusted",
        toolName: "bash",
        args: { command: "curl http://x" },
        workspaceRoot: "/tmp/proj",
      }),
    ).toBe(true);
  });

  it("headless on-request uses safe-only (not ask-everything)", () => {
    expect(
      shouldAskForCliTool({
        approval: "on-request",
        headlessDenyHandler: true,
        toolName: "read_file",
        workspaceRoot: "/tmp",
      }),
    ).toBe(false);
    // Risky tools hard-deny in headless mode (do not return true/ask —
    // REPL's stdin ask shim would hang without a TTY).
    expect(
      shouldAskForCliTool({
        approval: "on-request",
        headlessDenyHandler: true,
        toolName: "bash",
        args: { command: "npm install evil" },
        workspaceRoot: "/tmp",
      }),
    ).toBe("deny");
  });

  it("interactive on-request asks for every tool", () => {
    expect(
      shouldAskForCliTool({
        approval: "on-request",
        headlessDenyHandler: false,
        toolName: "read_file",
      }),
    ).toBe(true);
  });
});

describe("wouldExceedCostCeiling", () => {
  it("refuses when already at ceiling", () => {
    expect(
      wouldExceedCostCeiling({
        spentUsd: 5,
        ceilingUsd: 5,
        model: "deepseek-chat",
        estimatedInputTokens: 0,
      }),
    ).toBe(true);
  });

  it("refuses when input cost alone would exceed", () => {
    const spent = 4.9;
    const ceiling = 5;
    // Large input at deepseek rates should tip over.
    const huge = 10_000_000;
    const incr = computeCost("deepseek-chat", huge, 0);
    expect(spent + incr).toBeGreaterThan(ceiling);
    expect(
      wouldExceedCostCeiling({
        spentUsd: spent,
        ceilingUsd: ceiling,
        model: "deepseek-chat",
        estimatedInputTokens: huge,
      }),
    ).toBe(true);
  });

  it("allows when under ceiling with small input", () => {
    expect(
      wouldExceedCostCeiling({
        spentUsd: 0.01,
        ceilingUsd: 5,
        model: "deepseek-chat",
        estimatedInputTokens: 100,
      }),
    ).toBe(false);
  });
});

describe("e2e: pre-call cost refuse", () => {
  it("aborts before complete when spend already at ceiling", async () => {
    let completes = 0;
    const model = {
      async complete() {
        completes += 1;
        return {
          content: [{ type: "text" as const, text: "should not run" }],
          stopReason: "end_turn" as const,
          usage: { inputTokens: 1, outputTokens: 1 },
          model: "deepseek-chat",
        };
      },
    };
    const agent = new Agent({
      model,
      tools: new ToolRegistry(),
      hooks: new HookRegistry(),
      session: new InMemorySession(newSessionId(), {
        cwd: "/tmp",
        permissionMode: "read-only",
        startedAt: new Date().toISOString(),
      }),
      cwd: "/tmp",
      maxCostUsd: 0.001,
    });
    // Pre-load spend above ceiling with a priced model.
    agent.costTracker.setModel("deepseek-chat");
    agent.costTracker.addUsage({ inputTokens: 100_000, outputTokens: 100_000 });
    expect(agent.costTracker.total().costUsd).toBeGreaterThan(0.001);

    const result = await agent.run("hello");
    expect(result.stopReason).toBe("aborted");
    expect(completes).toBe(0);
    expect((result.content[0] as { text: string }).text).toMatch(/pre-call refuse/);
  });

  it("setModel hint syncs costTracker for pre-call pricing", async () => {
    let completes = 0;
    const model = {
      async complete() {
        completes += 1;
        return {
          content: [{ type: "text" as const, text: "nope" }],
          stopReason: "end_turn" as const,
          usage: { inputTokens: 1, outputTokens: 1 },
          model: "deepseek-chat",
        };
      },
    };
    const agent = new Agent({
      model,
      tools: new ToolRegistry(),
      hooks: new HookRegistry(),
      session: new InMemorySession(newSessionId(), {
        cwd: "/tmp",
        permissionMode: "read-only",
        startedAt: new Date().toISOString(),
      }),
      cwd: "/tmp",
      maxCostUsd: 0.001,
    });
    // Swap before any billed response — pre-call must use the new table.
    agent.setModel(model, { model: "deepseek-chat" });
    expect(agent.costTracker.currentModel).toBe("deepseek-chat");
    agent.costTracker.addUsage({ inputTokens: 100_000, outputTokens: 100_000 });
    expect(agent.costTracker.total().costUsd).toBeGreaterThan(0.001);

    const result = await agent.run("hello");
    expect(result.stopReason).toBe("aborted");
    expect(completes).toBe(0);
  });
});

describe("sandbox backend auto", () => {
  it("defaultSandboxBackendForPlatform maps hosts", () => {
    expect(defaultSandboxBackendForPlatform("linux")).toBe("linux-landlock");
    expect(defaultSandboxBackendForPlatform("darwin")).toBe("darwin-sandbox");
    expect(defaultSandboxBackendForPlatform("win32")).toBe("windows-sandbox");
  });

  it("resolveAgentRuntimeConfig defaults non-danger to auto", () => {
    const r = resolveAgentRuntimeConfig("/tmp/p", {
      permissionMode: "workspace-write",
    });
    expect(r.sandboxPolicy.backend).toBe("auto");
  });

  it("explicit none still opts out", () => {
    const r = resolveAgentRuntimeConfig("/tmp/p", {
      permissionMode: "workspace-write",
      sandboxBackend: "none",
    });
    expect(r.sandboxPolicy.backend).toBe("none");
    expect(
      resolveSandboxExecutor({ policy: r.sandboxPolicy }),
    ).toBeInstanceOf(NoopSandboxExecutor);
  });

  it("auto resolves to a platform executor (or noop off-platform)", () => {
    const policy = {
      mode: "read-only" as const,
      approval: "on-request" as const,
      backend: "auto" as const,
      writableRoots: [] as string[],
      networkAccess: false,
      slashTmpWritable: true,
    };
    const exec = resolveSandboxExecutor({ policy, platform: process.platform });
    if (process.platform === "linux") {
      expect(exec).toBeInstanceOf(LandlockSandboxExecutor);
    } else if (process.platform === "darwin") {
      expect(exec).toBeInstanceOf(SeatbeltSandboxExecutor);
    } else if (process.platform === "win32") {
      expect(exec.constructor.name).toMatch(/Windows/);
    }
  });
});

/**
 * Default host wiring registers Oasis / browser / mobile tools without a
 * named webdev or mobile preset.
 */

import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import * as path from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import { ToolRegistry } from "../../src/index.js";
import { wireDefaultTools } from "../../src/cli/run/wire-default-tools.js";
import {
  attachAcpServer,
  createInProcessJsonRpcPair,
} from "../../src/protocol/index.js";
import { createAgentSessionBackend } from "../../src/protocol/agent-backend.js";
import { Agent, InMemorySession } from "../../src/index.js";
import { HookRegistry } from "../../src/hooks/index.js";
import { FakeModel, textResponse } from "../fixtures/fake-model.js";

const cleanups: Array<() => Promise<void>> = [];

afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

describe("wireDefaultTools domain catalog", () => {
  it("registers oasis, browser, and device tools on workspace-write", async () => {
    const cwd = await mkdtemp(path.join(tmpdir(), "envoy-wire-tools-"));
    cleanups.push(async () => {
      await rm(cwd, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    });
    const tools = new ToolRegistry();
    const wired = await wireDefaultTools({
      tools,
      cwd,
      configLayer: {},
      skipCordis: true,
      wireMcp: false,
      spillRoot: path.join(cwd, "spill"),
    });
    expect(wired.domain).toEqual({ browser: true, mobile: true });
    expect(tools.get("oasis_native")).toBeDefined();
    expect(tools.get("oasis_browser")).toBeDefined();
    expect(tools.get("browser_navigate")).toBeDefined();
    expect(tools.get("device_list")).toBeDefined();
    const names = tools.names();
    expect(names.indexOf("oasis_native")).toBeLessThan(names.indexOf("oasis_browser"));
    expect(names.indexOf("oasis_browser")).toBeLessThan(
      names.indexOf("browser_navigate"),
    );
  });

  it("ACP tools/list includes domain tools without session/set_policy preset", async () => {
    const cwd = await mkdtemp(path.join(tmpdir(), "envoy-acp-tools-"));
    cleanups.push(async () => {
      await rm(cwd, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    });
    const tools = new ToolRegistry();
    await wireDefaultTools({
      tools,
      cwd,
      configLayer: {},
      skipCordis: true,
      wireMcp: false,
      spillRoot: path.join(cwd, "spill"),
    });
    const pair = createInProcessJsonRpcPair();
    const backend = createAgentSessionBackend({
      defaultCwd: cwd,
      listTools: () =>
        tools.list().map((tool) => ({
          name: tool.name,
          description: tool.description,
        })),
      createAgent: ({ sessionId, session }) =>
        new Agent({
          model: new FakeModel([textResponse("ok")]),
          tools,
          hooks: new HookRegistry(),
          session:
            session ??
            new InMemorySession(sessionId, {
              cwd,
              permissionMode: "workspace-write",
              startedAt: new Date().toISOString(),
            }),
          cwd,
        }),
    });
    const dispose = attachAcpServer({ connection: pair.server, backend });
    cleanups.push(async () => {
      dispose();
      pair.close();
    });
    await pair.client.request("initialize", {});
    await pair.client.request("session/new", { cwd });
    const listed = (await pair.client.request("tools/list", {})) as {
      tools: Array<{ name: string }>;
    };
    const names = listed.tools.map((tool) => tool.name);
    expect(names).toContain("oasis_native");
    expect(names).toContain("browser_navigate");
    expect(names).toContain("device_list");
  });
});

import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import * as path from "node:path";

import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { z } from "zod";

import {
  Agent,
  InMemorySession,
  policyFromMode,
  ToolRegistry,
  type SandboxPolicy,
} from "../../src/index.js";
import { HookRegistry } from "../../src/hooks/index.js";
import { bashTool } from "../../src/tools/builtin/bash.js";
import { textToolOutput } from "../../src/tools/contract.js";
import type { Tool } from "../../src/tools/types.js";
import { FakeModel, textResponse, toolCall } from "../fixtures/fake-model.js";

let cwd: string;
beforeEach(() => {
  cwd = mkdtempSync(path.join(tmpdir(), "scoped-domain-"));
});
afterEach(() => {
  rmSync(cwd, { recursive: true, force: true });
});

function probe(
  name: string,
  seen: Array<{ name: string; policy: SandboxPolicy | undefined }>,
  fail = false,
): Tool {
  return {
    name,
    description: "Record the policy received by this tool.",
    parameters: z.object({}),
    output: textToolOutput,
    async execute(_args, ctx) {
      seen.push({ name, policy: ctx.sandboxPolicy });
      await new Promise((resolve) => setTimeout(resolve, 5));
      if (fail) throw new Error("probe failed");
      return { content: "ok" };
    },
  };
}

async function run(
  batches: Array<Array<ReturnType<typeof toolCall>>>,
  tools: ToolRegistry,
  policy: SandboxPolicy,
) {
  const agent = new Agent({
    model: new FakeModel([
      ...batches.map((content) => ({ content, stopReason: "tool_use" as const })),
      textResponse("done"),
    ]),
    tools,
    hooks: new HookRegistry(),
    session: new InMemorySession("scoped", {
      cwd,
      permissionMode: "workspace-write",
      startedAt: new Date().toISOString(),
    }),
    cwd,
    sandboxPolicy: policy,
    autoRun: "off",
  });
  await agent.run("run tools");
  return agent;
}

describe("domain permissions are scoped to one tool call", () => {
  it.each([
    ["oasis_native", false],
    ["browser_navigate", false],
    ["oasis_native", true],
    ["device_list", false],
  ] as const)("keeps the session policy after %s (failure: %s)", async (name, fail) => {
    const seen: Array<{ name: string; policy: SandboxPolicy | undefined }> = [];
    const tools = new ToolRegistry();
    tools.register(probe(name, seen, fail));
    tools.register(bashTool);
    const initial = policyFromMode("workspace-write", cwd);
    const agent = await run(
      [
        [toolCall("1", name, {})],
        [toolCall("2", "bash", { command: "curl https://example.com" })],
      ],
      tools,
      initial,
    );
    expect(seen).toHaveLength(1);
    expect(seen[0]?.policy?.networkAccess).toBe(true);
    expect(seen[0]?.policy?.writableRoots.length).toBeGreaterThan(
      initial.writableRoots.length,
    );
    expect(agent.sandboxPolicy).toEqual(initial);
    const results = agent.session.messages
      .flatMap((m) => m.content)
      .filter((b) => b.type === "tool_result");
    const shell = results.find(
      (b) => b.type === "tool_result" && b.toolCallId === "2",
    );
    expect(shell).toMatchObject({ isError: true });
    expect(JSON.stringify(shell)).toMatch(/network/i);
  });

  it("does not share expanded permissions with parallel tools", async () => {
    const seen: Array<{ name: string; policy: SandboxPolicy | undefined }> = [];
    const tools = new ToolRegistry();
    tools.register({ ...probe("oasis_native", seen), isConcurrencySafe: () => true });
    tools.register({ ...probe("read_file", seen), isConcurrencySafe: () => true });
    const initial = policyFromMode("workspace-write", cwd);
    const agent = await run(
      [[toolCall("1", "oasis_native", {}), toolCall("2", "read_file", {})]],
      tools,
      initial,
    );
    expect(seen.find((s) => s.name === "oasis_native")?.policy?.networkAccess).toBe(true);
    expect(seen.find((s) => s.name === "read_file")?.policy).toEqual(initial);
    expect(agent.sandboxPolicy).toEqual(initial);
  });

  it("preserves permissions explicitly granted to the session", async () => {
    const seen: Array<{ name: string; policy: SandboxPolicy | undefined }> = [];
    const tools = new ToolRegistry();
    tools.register(probe("oasis_native", seen));
    const initial = { ...policyFromMode("workspace-write", cwd), networkAccess: true };
    const agent = await run([[toolCall("1", "oasis_native", {})]], tools, initial);
    expect(agent.sandboxPolicy).toEqual(initial);
  });

  it("does not unlock a custom sandbox mode", async () => {
    const seen: Array<{ name: string; policy: SandboxPolicy | undefined }> = [];
    const tools = new ToolRegistry();
    tools.register(probe("oasis_native", seen));
    const initial = {
      ...policyFromMode("workspace-write", cwd),
      mode: "custom",
    } as unknown as SandboxPolicy;
    const previous = process.env.ENVOY_WEB_TOOLS;
    delete process.env.ENVOY_WEB_TOOLS;
    try {
      await run([[toolCall("1", "oasis_native", {})]], tools, initial);
      expect(seen).toHaveLength(1);
      expect(seen[0]?.policy).toEqual(initial);
    } finally {
      if (previous !== undefined) process.env.ENVOY_WEB_TOOLS = previous;
    }
  });
});

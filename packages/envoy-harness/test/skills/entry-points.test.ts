import { mkdtempSync, mkdirSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import * as path from "node:path";
import { fileURLToPath } from "node:url";

import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { InMemorySession, type ToolRegistry } from "../../src/index.js";
import { createMcpServerTools } from "../../src/cli/run/mcp.js";
import { buildCliLocalMeshSubmitter } from "../../src/cli/run/build-local-mesh-submitter.js";
import { createSkillRegistry } from "../../src/skills/index.js";
import { defaultBuildSubagentFactory } from "../../src/subagent/local-mesh-submitter.js";
import type { ToolContext } from "../../src/tools/types.js";
import { FakeModel, textResponse, toolCall } from "../fixtures/fake-model.js";

const bundled = readdirSync(
  path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../skills"),
).filter(
  (name) =>
    name.startsWith("oasis-") ||
    ["vite-react", "nextjs", "frontend-debug"].includes(name),
);

let cwd: string;
beforeEach(() => {
  cwd = mkdtempSync(path.join(tmpdir(), "skill-entry-"));
});
afterEach(() => {
  rmSync(cwd, { recursive: true, force: true });
});

function context(): ToolContext {
  return {
    cwd,
    session: new InMemorySession("skills", {
      cwd,
      startedAt: new Date().toISOString(),
    }),
    abortSignal: new AbortController().signal,
  };
}

async function call(tools: ToolRegistry, name: string, args: Record<string, unknown>) {
  const tool = tools.get(name);
  if (tool === undefined) throw new Error(`missing tool ${name}`);
  return tool.execute(args as never, context());
}

const input = {
  objective: "inspect the page",
  capabilityTag: "browser-debug",
  costCeilingUsd: 1,
  deadlineMs: 30_000,
};

async function expectAllBrowserSkills(tools: ToolRegistry) {
  expect(bundled).toHaveLength(15);
  const list = await call(tools, "skill_list", {});
  expect(list.isError).not.toBe(true);
  for (const name of bundled) {
    expect(String(list.content)).toContain(name);
    const loaded = await call(tools, "skill", { name });
    expect(loaded.isError, name).not.toBe(true);
    expect(String(loaded.content)).toContain("<skill_content>");
  }
  const missing = await call(tools, "skill", { name: "does-not-exist" });
  expect(missing.isError).toBe(true);
}

describe("skill tools across harness entry points", () => {
  it("lets MCP clients discover and load every browser skill", async () => {
    mkdirSync(path.join(cwd, ".envoy", "skills", "project-only"), { recursive: true });
    writeFileSync(
      path.join(cwd, ".envoy", "skills", "project-only", "SKILL.md"),
      "---\nname: project-only\ndescription: Project instructions\n---\nUse the project context.\n",
    );
    const tools = await createMcpServerTools();
    await expectAllBrowserSkills(tools);
    const loaded = await call(tools, "skill", { name: "project-only" });
    expect(String(loaded.content)).toContain("Use the project context.");
  });

  it("lets sub-agents discover and load every browser skill", async () => {
    const agent = defaultBuildSubagentFactory({
      model: new FakeModel([]),
      cwd,
    })(input);
    await expectAllBrowserSkills(agent.tools);
    expect(agent.getPermissionMode()).toBe("read-only");
  });

  it("offers skill tools to the sub-agent model and loads a skill", async () => {
    const model = new FakeModel([
      {
        content: [toolCall("1", "skill", { name: "oasis-native" })],
        stopReason: "tool_use",
      },
      textResponse("done"),
    ]);
    const submitter = buildCliLocalMeshSubmitter({ model, cwd });
    await submitter.submit(input, new AbortController().signal);
    expect(model.calls[0]?.tools.map((t) => t.name)).toEqual(
      expect.arrayContaining(["skill", "skill_list"]),
    );
    expect(JSON.stringify(model.calls[1]?.messages)).toContain("<skill_content>");
  });

  it("keeps CLI sub-agents on the parent's restricted skill catalog", async () => {
    const model = new FakeModel([
      {
        content: [toolCall("1", "skill", { name: "oasis-native" })],
        stopReason: "tool_use",
      },
      textResponse("done"),
    ]);
    const submitter = buildCliLocalMeshSubmitter({
      model,
      cwd,
      skills: createSkillRegistry(),
    });
    await submitter.submit(input, new AbortController().signal);
    expect(JSON.stringify(model.calls[1]?.messages)).toContain(
      "unknown skill: oasis-native",
    );
  });
});

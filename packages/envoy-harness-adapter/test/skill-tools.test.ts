import { mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import * as path from "node:path";
import { fileURLToPath } from "node:url";

import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  createSkillRegistry,
  type ModelAdapter,
} from "@envoymesh/envoy-harness";

import { defaultBuildAgentFactory } from "../src/adapter.js";
import { ENVOY_HARNESS_SKILLS, getToolsForSkill } from "../src/skills.js";

const bundled = readdirSync(
  path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../envoy-harness/skills"),
).filter(
  (name) =>
    name.startsWith("oasis-") ||
    ["vite-react", "nextjs", "frontend-debug"].includes(name),
);

let cwd: string;
beforeEach(() => {
  cwd = mkdtempSync(path.join(tmpdir(), "adapter-skills-"));
});
afterEach(() => {
  rmSync(cwd, { recursive: true, force: true });
});

function model(): ModelAdapter {
  return {
    async complete() {
      return { content: [{ type: "text", text: "done" }], stopReason: "end_turn" };
    },
  };
}

function build(
  skillId: string,
  factory = defaultBuildAgentFactory({ model: model(), cwd }),
) {
  return factory({
    skillId,
    objective: "inspect",
    costCeilingUsd: 1,
    signal: new AbortController().signal,
  });
}

describe("mesh adapter skill tools", () => {
  it("lets a browser worker list and load every browser skill", async () => {
    const agent = build("browser-debug");
    const ctx = {
      cwd,
      session: agent.session,
      abortSignal: new AbortController().signal,
      sandboxPolicy: agent.sandboxPolicy,
    };
    const list = await agent.tools.get("skill_list")!.execute({}, ctx);
    expect(bundled).toHaveLength(15);
    for (const name of bundled) {
      expect(String(list.content)).toContain(name);
      const loaded = await agent.tools.get("skill")!.execute({ name }, ctx);
      expect(loaded.isError, name).not.toBe(true);
      expect(String(loaded.content)).toContain("<skill_content>");
    }
  });

  it("adds skill tools only to known tasks that can read files", () => {
    for (const { skillId } of ENVOY_HARNESS_SKILLS) {
      const agent = build(skillId);
      const expected = getToolsForSkill(skillId).includes("read_file");
      expect(agent.tools.get("skill") !== undefined, skillId).toBe(expected);
      expect(agent.tools.get("skill_list") !== undefined, skillId).toBe(expected);
    }
    const unknown = build("unknown-task");
    expect(unknown.tools.get("skill")).toBeUndefined();
    expect(unknown.tools.get("skill_list")).toBeUndefined();
  });

  it("honors a skill catalog supplied by the host", async () => {
    const agent = build(
      "browser-debug",
      defaultBuildAgentFactory({ model: model(), cwd, skills: createSkillRegistry() }),
    );
    const result = await agent.tools.get("skill")!.execute(
      { name: "oasis-native" },
      { cwd, session: agent.session, abortSignal: new AbortController().signal },
    );
    expect(result.isError).toBe(true);
  });
});

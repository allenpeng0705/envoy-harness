/**
 * Register only the skill tools, for hosts that do not wire the full
 * environment (MCP server, mesh adapter, local sub-agents).
 */

import * as os from "node:os";

import type { Tool } from "../tools/types.js";
import { createFilesystemSkillProvider } from "./fs-provider.js";
import { createSkillRegistry, type SkillRegistry } from "./registry.js";
import { registerSkillTools } from "./tool-skill.js";

export function registerDefaultSkillTools(
  tools: { register(tool: Tool): unknown },
  override?: SkillRegistry,
): SkillRegistry {
  const skills = override ?? createSkillRegistry();
  if (override === undefined) {
    skills.registerProvider(
      createFilesystemSkillProvider({ homeDir: os.homedir() }),
    );
  }
  registerSkillTools(tools, skills);
  return skills;
}

/**
 * Bundled Oasis skills must match the DSH dsh-oasis-browser set:
 * 12 skills, harness frontmatter, entry skill links, and supported actions.
 */

import { readdir, readFile } from "node:fs/promises";
import * as path from "node:path";

import { describe, expect, it } from "vitest";

import {
  OASIS_BROWSER_ACTIONS,
  OASIS_NATIVE_ACTIONS,
  OASIS_NATIVE_METHODS,
  OASIS_PRINT_FORMATS,
} from "../../src/tools/builtin/browser/index.js";
import { bundledSkillRoot } from "../../src/skills/fs-provider.js";
import { parseFrontmatter } from "../../src/skills/frontmatter.js";

const OASIS_SKILLS = [
  "oasis-browser",
  "oasis-native",
  "oasis-photopea",
  "oasis-playwright-testing",
  "oasis-print-publishing",
  "oasis-profile-sessions",
  "oasis-report-builder",
  "oasis-spatial-apps",
  "oasis-structured-data",
  "oasis-visual-qa",
  "oasis-web-debug",
  "oasis-web-research",
] as const;

async function loadOasisSkills(): Promise<
  Array<{ name: string; description: string; body: string; raw: string }>
> {
  const root = bundledSkillRoot().path;
  const loaded = [];
  for (const name of OASIS_SKILLS) {
    const raw = await readFile(path.join(root, name, "SKILL.md"), "utf8");
    const parsed = parseFrontmatter(raw);
    loaded.push({
      name: parsed.frontmatter.name,
      description: parsed.frontmatter.description,
      body: parsed.body,
      raw,
    });
  }
  return loaded;
}

describe("bundled Oasis skills", () => {
  it("ships all 12 DSH Oasis skills with unique names and descriptions", async () => {
    const root = bundledSkillRoot().path;
    const dirs = (await readdir(root)).filter((name) => name.startsWith("oasis-"));
    expect(dirs.sort()).toEqual([...OASIS_SKILLS].sort());
    const skills = await loadOasisSkills();
    expect(skills).toHaveLength(12);
    expect(new Set(skills.map((s) => s.name)).size).toBe(12);
    expect(new Set(skills.map((s) => s.description)).size).toBe(12);
    for (const skill of skills) {
      expect(skill.description.length).toBeGreaterThan(30);
      expect(skill.body.length).toBeGreaterThan(500);
      expect(skill.body).toMatch(/^# Oasis/mu);
      expect(skill.body).not.toMatch(/\b(?:TODO|TBD|FIXME)\b/u);
    }
  });

  it("task skills point at oasis-browser and the entry skill lists them", async () => {
    const skills = await loadOasisSkills();
    const entry = skills.find((s) => s.name === "oasis-browser");
    expect(entry).toBeDefined();
    for (const skill of skills) {
      if (skill.name === "oasis-browser") continue;
      expect(skill.body).toMatch(/Load `oasis-browser` first/u);
      expect(entry!.body).toContain(skill.name);
    }
  });

  it("entry and task skills default to oasis_native and keep Playwright as compatibility", async () => {
    const skills = await loadOasisSkills();
    const entry = skills.find((s) => s.name === "oasis-browser");
    const native = skills.find((s) => s.name === "oasis-native");
    const playwright = skills.find((s) => s.name === "oasis-playwright-testing");
    expect(entry?.body).toMatch(/Native-first rule/u);
    expect(entry?.body).toMatch(/Core loop \(native-first\)/u);
    expect(entry?.body).toMatch(/oasis_native/u);
    expect(entry?.body).toMatch(/Playwright compatibility/u);
    expect(native?.body).toMatch(/default Oasis loop/u);
    expect(native?.body).toMatch(/\| Default open\/observe\/find\/click\/type\/fill/u);
    expect(playwright?.body).toMatch(/Playwright compatibility path/u);
    expect(playwright?.body).toMatch(/oasis_browser action="open"/u);
    for (const skill of skills) {
      if (skill.name === "oasis-playwright-testing") continue;
      expect(skill.body, skill.name).toMatch(/oasis_native/u);
    }
  });

  it("SPA skills start on oasis_native and keep browser_* as fallback", async () => {
    const root = bundledSkillRoot().path;
    for (const name of ["vite-react", "nextjs", "frontend-debug"] as const) {
      const raw = await readFile(path.join(root, name, "SKILL.md"), "utf8");
      const parsed = parseFrontmatter(raw);
      const nativeAt = parsed.body.indexOf("oasis_native");
      const playwrightAt = parsed.body.search(/browser_\*|oasis_browser|browser_navigate/u);
      expect(parsed.body).toMatch(/oasis_native/u);
      expect(parsed.body).toMatch(/allowPrivateNetwork/u);
      expect(parsed.body).toMatch(/Playwright compatibility/u);
      expect(nativeAt).toBeGreaterThanOrEqual(0);
      expect(playwrightAt).toBeGreaterThan(nativeAt);
    }
  });

  it("skill examples use supported oasis_browser / oasis_native actions, methods, and print formats", async () => {
    const skills = await loadOasisSkills();
    const root = bundledSkillRoot().path;
    const spaBodies = await Promise.all(
      (["vite-react", "nextjs", "frontend-debug"] as const).map(async (name) => {
        const raw = await readFile(path.join(root, name, "SKILL.md"), "utf8");
        return { name, body: parseFrontmatter(raw).body };
      }),
    );
    const allowedActions = new Set<string>([
      ...OASIS_BROWSER_ACTIONS,
      ...OASIS_NATIVE_ACTIONS,
    ]);
    const allowedFormats = new Set<string>(OASIS_PRINT_FORMATS);
    const allowedMethods = new Set<string>(OASIS_NATIVE_METHODS);
    for (const skill of [...skills, ...spaBodies]) {
      for (const match of skill.body.matchAll(
        /action=(?:"([a-z_]+)"|'([a-z_]+)'|([a-z_]+))/gu,
      )) {
        const action = match[1] ?? match[2] ?? match[3] ?? "";
        expect(allowedActions.has(action), `${skill.name} uses ${action}`).toBe(
          true,
        );
      }
      for (const match of skill.body.matchAll(
        /format=(?:"([a-z-]+)"|'([a-z-]+)'|([a-z-]+))/gu,
      )) {
        const format = match[1] ?? match[2] ?? match[3] ?? "";
        expect(allowedFormats.has(format), `${skill.name} uses ${format}`).toBe(
          true,
        );
      }
      for (const match of skill.body.matchAll(
        /(?:method=|"method":\s*)(?:"(Oasis\.[A-Za-z]+)"|'(Oasis\.[A-Za-z]+)'|(Oasis\.[A-Za-z]+))/gu,
      )) {
        const method = match[1] ?? match[2] ?? match[3] ?? "";
        expect(allowedMethods.has(method), `${skill.name} uses ${method}`).toBe(
          true,
        );
      }
    }
  });
});

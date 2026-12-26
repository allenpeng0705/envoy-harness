import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import * as path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

import { afterEach, beforeEach, describe, expect, it } from "vitest";

let dir: string;
beforeEach(() => {
  dir = mkdtempSync(path.join(tmpdir(), "oasis-optional-"));
});
afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

const browserDir = fileURLToPath(
  new URL("../../src/tools/builtin/browser/", import.meta.url),
);

function runWithout(missing: string[]) {
  const hooks = path.join(dir, "hooks.mjs");
  writeFileSync(
    hooks,
    `
const missing = ${JSON.stringify(missing)};
export async function resolve(specifier, context, nextResolve) {
  if (missing.includes(specifier)) {
    const error = new Error("Cannot find package '" + specifier + "'");
    error.code = "ERR_MODULE_NOT_FOUND";
    throw error;
  }
  return nextResolve(specifier, context);
}
`,
  );
  const script = path.join(dir, "run.mjs");
  writeFileSync(
    script,
    `
import assert from "node:assert/strict";
import http from "node:http";
import { register } from "node:module";
import { writeFileSync, existsSync } from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";

register(${JSON.stringify(pathToFileURL(hooks).href)});
const load = (file) => import(pathToFileURL(path.join(${JSON.stringify(browserDir)}, file)).href);
const b = await load("index.ts");
const { loadOasisRuntime } = await load("oasis-runtime-loader.ts");
const { PNG } = await import(${JSON.stringify(
      pathToFileURL(createRequire(import.meta.url).resolve("pngjs")).href,
    )});
const tools = Object.fromEntries(b.BROWSER_TOOLS.map((t) => [t.name, t]));
const cwd = process.cwd();
const ctx = {
  cwd,
  session: { id: "optional" },
  abortSignal: new AbortController().signal,
  sandboxPolicy: {
    mode: "workspace-write", approval: "on-request", backend: "none",
    writableRoots: [cwd], networkAccess: false, slashTmpWritable: true,
  },
};
async function run(name, args) {
  const t = tools[name];
  const result = await t.execute(t.parameters.parse(args), ctx);
  const text = String(result.content);
  assert.equal(Boolean(result.isError), false, name + ": " + text);
  assert.doesNotMatch(text, /"ok"\\s*:\\s*false/, name + ": " + text);
  return text;
}

const server = http.createServer((_req, res) => {
  res.setHeader("content-type", "text/html");
  res.end("<!doctype html><title>Native only</title><h1>Native only</h1>");
});
await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
const url = "http://127.0.0.1:" + server.address().port + "/";
try {
  const missing = ${JSON.stringify(missing)};
  if (missing.length > 0) {
    const compat = await tools.oasis_browser.execute(
      tools.oasis_browser.parameters.parse({ action: "open", url, options: { allowPrivateNetwork: true } }),
      ctx,
    );
    assert.match(String(compat.content), /Playwright compatibility needs the optional package/);
    assert.ok(String(compat.content).includes(missing[0]));
  } else {
    await run("oasis_browser", { action: "open", url, options: { allowPrivateNetwork: true } });
    await run("oasis_browser", { action: "close" });
  }

  await run("oasis_native", { action: "open", url, options: { allowPrivateNetwork: true } });
  const observed = await run("oasis_native", { action: "observe" });
  assert.match(observed, /Native only/);
  await run("oasis_native", { action: "close" });
  await run("oasis_print", { html: "<h1>Print</h1>", format: "png", path: "print.png" });
  assert.ok(existsSync(path.join(cwd, "print.png")));
  await run("oasis_markdown_pdf", { markdown: "# Report", path: "report.pdf" });
  assert.ok(existsSync(path.join(cwd, "report.pdf")));
  writeFileSync(path.join(cwd, "a.png"), PNG.sync.write(new PNG({ width: 1, height: 1 })));
  await run("oasis_visual_diff", { baseline: "a.png", current: "a.png" });
  await loadOasisRuntime();
  console.log("optional-playwright-ok");
} finally {
  await b.closeAllBrowserToolSessions();
  server.close();
  server.closeAllConnections();
}
process.exit(0);
`,
  );
  const tsx = createRequire(import.meta.url).resolve("tsx");
  return spawnSync(process.execPath, ["--import", pathToFileURL(tsx).href, script], {
    cwd: dir,
    encoding: "utf8",
    timeout: 60_000,
    env: { ...process.env, NODE_NO_WARNINGS: "1" },
  });
}

describe("Oasis with optional Playwright packages", () => {
  it.each([
    ["both packages missing", ["playwright-core", "@oasiswww/playwright"]],
    ["only the Oasis Playwright bridge missing", ["@oasiswww/playwright"]],
    ["only playwright-core missing", ["playwright-core"]],
    ["both packages installed", []],
  ] as const)("runs native tools: %s", (_label, missing) => {
    const result = runWithout([...missing]);
    expect(result.error).toBeUndefined();
    expect(result.status, `${result.stdout}\n${result.stderr}`).toBe(0);
    expect(result.stdout).toContain("optional-playwright-ok");
  }, 70_000);
});

/* eslint-disable @typescript-eslint/no-explicit-any */
import { existsSync } from "node:fs";
import { createServer, type Server } from "node:http";
import { mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import * as path from "node:path";
import { fileURLToPath } from "node:url";

import { afterEach, beforeEach, describe, expect, it } from "vitest";

import type { Session } from "../../src/session.js";
import {
  OASIS_NATIVE_METHODS,
  closeAllOasisToolSessions,
  oasisBrowserTool,
  resetOasisToolManagersForTests,
} from "../../src/tools/builtin/browser/index.js";
import type { ToolContext } from "../../src/tools/types.js";

const packageRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const available = ["@oasiswww/browser", "@oasiswww/playwright", "playwright-core"].every(
  (name) => existsSync(path.join(packageRoot, "node_modules", name, "package.json")),
);

const PAGE = `<!doctype html><title>Playwright CDP</title><body style="margin:20px">
<button id="go" onclick="document.getElementById('log').textContent='clicked'">Go</button>
<div id="log">idle</div>
<input id="name" aria-label="Name">
<input id="password" type="password" aria-label="Password" value="initial-secret">
<input id="file" type="file" aria-label="Upload">
<select id="choice" aria-label="Choice"><option value="one">One</option><option value="two">Two</option></select>
<canvas id="canvas" width="300" height="150"></canvas>
<a href="/next">Next</a>
<div style="height:1200px"></div><button>Bottom</button>
<script>
window.ups=0;
document.getElementById('canvas').addEventListener('pointerup',()=>window.ups++);
</script></body>`;

describe.skipIf(!available)("Playwright bridge Oasis CDP methods", () => {
  let root: string;
  let cwd: string;
  let server: Server;
  let url: string;
  let ctx: ToolContext;

  beforeEach(async () => {
    root = await mkdtemp(path.join(tmpdir(), "oasis-playwright-cdp-"));
    cwd = path.join(root, "workspace");
    await mkdir(cwd);
    await writeFile(path.join(cwd, "upload.txt"), "upload");
    await writeFile(path.join(root, "outside.txt"), "outside");
    await symlink(path.join(root, "outside.txt"), path.join(cwd, "link.txt"));
    server = createServer((req, res) => {
      res.writeHead(200, { "content-type": "text/html" });
      res.end(req.url === "/next" ? "<!doctype html><title>Next</title><h1>Next page</h1>" : PAGE);
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const address = server.address();
    if (!address || typeof address === "string") throw new Error("no server port");
    url = `http://127.0.0.1:${address.port}/`;
    resetOasisToolManagersForTests();
    ctx = {
      cwd,
      session: { id: "playwright-cdp" } as Session,
      abortSignal: new AbortController().signal,
      sandboxPolicy: {
        mode: "workspace-write",
        approval: "on-request",
        backend: "none",
        writableRoots: [cwd],
        networkAccess: true,
        slashTmpWritable: true,
      },
    };
  });

  afterEach(async () => {
    await closeAllOasisToolSessions();
    resetOasisToolManagersForTests();
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
    await rm(root, { recursive: true, force: true });
  });

  async function raw(args: Record<string, unknown>): Promise<{ error: boolean; data: any; content: string }> {
    const result = await oasisBrowserTool.execute(args as never, ctx);
    const content = String(result.content);
    const index = content.lastIndexOf("\n{");
    let data: any = { text: content };
    if (index >= 0) {
      try {
        data = JSON.parse(content.slice(index + 1));
      } catch {
        // Keep the plain text.
      }
    }
    return { error: result.isError === true || data.ok === false, data, content };
  }

  async function run(args: Record<string, unknown>): Promise<any> {
    const result = await raw(args);
    expect(result.error, `${JSON.stringify(args)}\n${result.content}`).toBe(false);
    return result.data;
  }

  it("runs the Oasis CDP surface and enforces upload and download restrictions", async () => {
    await run({
      action: "open",
      url,
      options: { allowPrivateNetwork: true, viewport: { width: 900, height: 900 } },
    });

    const called = new Set<string>();
    const cdp = async (method: string, params: Record<string, unknown> = {}) => {
      called.add(`Oasis.${method}`);
      const data = await run({ action: "cdp", options: { method: `Oasis.${method}`, params } });
      expect(data.result?.ok, `${method}: ${JSON.stringify(data.result)}`).not.toBe(false);
      return data.result;
    };
    const find = async (query: string, kind?: string) => {
      const result = await cdp("findInScene", { query, ...(kind ? { kind } : {}) });
      const match = result.matches?.find((m: any) => !kind || m.kind === kind);
      expect(match, `find ${query} ${kind ?? ""}: ${JSON.stringify(result)}`).toBeDefined();
      return { handle: match.handle, revision: result.revision, match };
    };
    const target = async (query: string, kind?: string) => {
      const { handle, revision } = await find(query, kind);
      return { handle, revision };
    };

    const initial = await cdp("observeSpatialScene", { mode: "viewport" });
    await cdp("resolveSceneHandle", await target("Go", "BUTTON"));
    await cdp("clickHandle", await target("Go", "BUTTON"));
    await cdp("diffSpatialScene", { sinceRevision: initial.revision, mode: "viewport" });

    const go = (await find("Go", "BUTTON")).match.cssRect;
    await cdp("clickPoint", {
      x: go.x + go.w / 2,
      y: go.y + go.h / 2,
      coordinateSpace: "document",
    });
    await cdp("typeIntoHandle", { ...(await target("Name", "INPUT")), text: "typed", clear: true });
    const name = await target("Name", "INPUT");
    await cdp("fillForm", {
      revision: name.revision,
      fields: [{ handle: name.handle, text: "filled", clear: true }],
    });
    await cdp("selectOption", { ...(await target("Choice", "SELECT")), value: "two" });
    await cdp("setInputFiles", { ...(await target("Upload", "INPUT")), files: ["upload.txt"] });
    await cdp("hoverHandle", await target("Go", "BUTTON"));
    await cdp("pressKey", { key: "Tab" });
    await cdp("drag", {
      from: { x: go.x + 5, y: go.y + 5 },
      to: { x: go.x + 20, y: go.y + 10 },
      coordinateSpace: "document",
      steps: 3,
    });
    await cdp("stroke", {
      ...(await target("", "CANVAS")),
      pointerType: "pen",
      points: [{ x: 15, y: 50 }, { x: 50, y: 25 }, { x: 85, y: 50 }],
    });
    await cdp("strokeBatch", {
      ...(await target("", "CANVAS")),
      defaults: { pointerType: "pen" },
      actions: [{ type: "stroke", points: [{ x: 20, y: 60 }, { x: 50, y: 35 }, { x: 80, y: 60 }] }],
    });
    const capture = await cdp("captureViewportImage", { grid: "10x10", scale: 0.5 });
    expect(capture.grid).toMatchObject({ cols: 10, rows: 10 });
    expect(capture.data).toContain("base64 omitted");
    await cdp("listDownloads", { waitForPending: true });

    const state = await run({
      action: "eval",
      options: {
        expression: `({
          log: document.getElementById('log').textContent,
          name: document.getElementById('name').value,
          choice: document.getElementById('choice').value,
          file: document.getElementById('file').files[0]?.name,
          ups: window.ups
        })`,
      },
    });
    expect(state.value).toEqual({ log: "clicked", name: "filled", choice: "two", file: "upload.txt", ups: 2 });

    const password = await target("Password", "INPUT");
    const changed = await cdp("typeIntoHandle", { ...password, text: "changed-secret", clear: true });
    expect(JSON.stringify(changed)).not.toContain("changed-secret");
    const found = await cdp("findInScene", { query: "Password", kind: "INPUT" });
    expect(JSON.stringify(found)).not.toContain("changed-secret");

    for (const file of [path.join(root, "outside.txt"), "link.txt"]) {
      const upload = { ...(await target("Upload", "INPUT")), files: [file] };
      const denied = await raw({
        action: "cdp",
        options: { method: "Oasis.setInputFiles", params: upload },
      });
      expect(denied.error, denied.content).toBe(true);
      expect(denied.content).toMatch(/workspace/u);
      const scriptDenied = await raw({
        action: "playwright",
        options: { code: `return await cdp.send('Oasis.setInputFiles', ${JSON.stringify(upload)});` },
      });
      expect(scriptDenied.error, scriptDenied.content).toBe(true);
      expect(scriptDenied.content).toMatch(/workspace/u);
    }

    const downloadParams = { behavior: "allow", downloadPath: root };
    const download = await raw({
      action: "cdp",
      options: { method: "Oasis.setDownloadBehavior", params: downloadParams },
    });
    expect(download.error, download.content).toBe(true);
    expect(download.content).toContain("disabled");
    called.add("Oasis.setDownloadBehavior");

    const scripted = await run({
      action: "playwright",
      options: {
        code: `
          const found = await cdp.send('Oasis.findInScene', { query: '', kind: 'CANVAS' });
          return await cdp.send('Oasis.strokeBatch', {
            handle: found.matches[0].handle,
            revision: found.revision,
            actions: [{ type: 'stroke', points: [{ x: 20, y: 60 }, { x: 80, y: 60 }] }],
          });
        `,
      },
    });
    expect(scripted.value.ok).toBe(true);

    await cdp("scroll", { deltaY: 250 });
    await cdp("scrollToHandle", { ...(await target("Bottom", "BUTTON")), align: "center" });
    await run({ action: "open", url: `${url}next` });
    expect((await cdp("back")).url).toBe(url);
    expect((await cdp("forward")).url).toBe(`${url}next`);

    expect([...called].sort()).toEqual([...OASIS_NATIVE_METHODS].sort());
  }, 120_000);
});

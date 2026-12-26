/**
 * Live Oasis coverage for every DSH-parity tool action, print format,
 * markdown PDF, and the native 22-method CDP surface.
 *
 * Skips when @oasiswww/browser is not installed.
 */

import { existsSync } from "node:fs";
import { createRequire } from "node:module";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import * as path from "node:path";

import { afterEach, beforeEach, describe, expect, it } from "vitest";

import {
  OASIS_BROWSER_ACTIONS,
  OASIS_NATIVE_METHODS,
  oasisBrowserTool,
  oasisMarkdownPdfTool,
  oasisNativeTool,
  oasisPrintTool,
  oasisVisualDiffTool,
  closeAllOasisToolSessions,
  resetOasisToolManagersForTests,
} from "../../src/tools/builtin/browser/index.js";
import type { ToolContext } from "../../src/tools/types.js";
import type { Session } from "../../src/session.js";

const require = createRequire(import.meta.url);

function oasisAvailable(): boolean {
  try {
    require.resolve("@oasiswww/browser/package.json");
    require.resolve("playwright-core");
    const playwrightRoot = path.dirname(
      require.resolve("@oasiswww/browser/package.json"),
    );
    return (
      existsSync(path.join(playwrightRoot, "..", "playwright", "package.json")) ||
      existsSync(
        path.join(
          process.cwd(),
          "node_modules",
          "@oasiswww",
          "playwright",
          "package.json",
        ),
      )
    );
  } catch {
    return false;
  }
}

const PAGE = `<!doctype html>
<title>Oasis Live</title>
<style>
  body { margin: 16px; font: 16px system-ui; }
  #scroller { height: 80px; overflow: auto; border: 1px solid #888; }
  #drag { width: 80px; height: 40px; background: #ccd; }
</style>
<h1>Oasis Live</h1>
<button id="go">Go</button>
<div id="log">idle</div>
<input id="name" aria-label="Name" placeholder="Name">
<input id="email" aria-label="Email" placeholder="Email">
<input id="secret" type="password" aria-label="Password" value="hunter2">
<select id="choice" aria-label="Choice"><option value="one">One</option><option value="two">Two</option></select>
<div id="hover" aria-label="Hover target">Hover me</div>
<div id="drag" aria-label="Drag target">Drag me</div>
<div id="scroller"><div style="height:400px">tall</div><button id="bottom">Bottom</button></div>
<a id="next" href="/next">Next</a>
<a id="download" href="/download" download>Download</a>
<script>
  document.getElementById('go').addEventListener('click', () => {
    document.getElementById('log').textContent = 'clicked';
  });
</script>`;

const NATIVE_PAGE = `<!doctype html>
<title>Native Methods Test</title>
<style>
  body { margin: 20px; font: 16px system-ui; }
  #scroller { height: 120px; overflow: auto; border: 1px solid #888; }
  #canvas { display: block; width: 300px; height: 150px; border: 1px solid #333; }
  #drag { width: 120px; height: 60px; background: #ccd; touch-action: none; }
</style>
<button id="button">Click Handle</button><div id="buttonLog">button:0</div>
<button id="pointButton">Click Point</button><div id="pointLog">point:0</div>
<input id="name" aria-label="Name input" placeholder="Name">
<select id="choice" aria-label="Choice"><option value="one">One</option><option value="two">Two</option></select>
<div id="selectLog">choice:one</div>
<input id="file" aria-label="Upload file" type="file">
<div id="hover" aria-label="Hover target">Hover target</div><div id="hoverLog">hover:0</div>
<div id="drag" aria-label="Drag target">Drag me</div><div id="dragLog">drag:0</div>
<div id="key" aria-label="Key target" tabindex="0">Key target</div>
<input id="typeInput" aria-label="Type input" placeholder="Type here">
<input id="fillA" aria-label="Fill A" placeholder="Fill A">
<input id="fillB" aria-label="Fill B" placeholder="Fill B">
<div id="scroller"><div style="height:500px">Scroll area</div><button id="bottom">Bottom</button></div>
<canvas id="canvas" width="300" height="150"></canvas>
<a id="downloadLink" href="/download">Download</a>
<a id="next" href="/next">Next</a>
<div style="height:1200px"></div>
<button id="tallButton">Tall Bottom</button>
<script>
  let buttonCount = 0;
  document.getElementById('button').addEventListener('click', () => {
    buttonCount += 1;
    document.getElementById('buttonLog').textContent = 'button:' + buttonCount;
  });
  let pointCount = 0;
  document.getElementById('pointButton').addEventListener('click', () => {
    pointCount += 1;
    document.getElementById('pointLog').textContent = 'point:' + pointCount;
  });
  document.getElementById('choice').addEventListener('change', (event) => {
    document.getElementById('selectLog').textContent = 'choice:' + event.target.value;
  });
  let hoverCount = 0;
  document.getElementById('hover').addEventListener('mouseover', () => {
    hoverCount += 1;
    document.getElementById('hoverLog').textContent = 'hover:' + hoverCount;
  });
  let dragCount = 0;
  document.getElementById('drag').addEventListener('pointerdown', () => {
    dragCount += 1;
    document.getElementById('dragLog').textContent = 'drag:' + dragCount;
  });
  document.getElementById('canvas').addEventListener('pointerup', (event) => {
    document.getElementById('canvas').setAttribute('data-up', event.pointerType);
  });
</script>`;

function ctxFor(cwd: string, sessionId: string): ToolContext {
  return {
    cwd,
    session: { id: sessionId } as Session,
    abortSignal: new AbortController().signal,
    sandboxPolicy: {
      mode: "workspace-write",
      approval: "on-request",
      backend: "none",
      writableRoots: [cwd, path.join(cwd, ".next")],
      networkAccess: true,
      slashTmpWritable: true,
    },
  };
}

function parseResult(content: unknown): Record<string, unknown> {
  const text = String(content);
  const idx = text.lastIndexOf("\n{");
  if (idx >= 0) return JSON.parse(text.slice(idx + 1)) as Record<string, unknown>;
  return { text };
}

async function startServer(
  handler: (req: IncomingMessage, res: ServerResponse) => void,
): Promise<{ url: string; close: () => Promise<void> }> {
  const server = createServer(handler);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const addr = server.address();
  if (!addr || typeof addr === "string") throw new Error("no port");
  return {
    url: `http://127.0.0.1:${addr.port}/`,
    close: () =>
      new Promise((resolve, reject) =>
        server.close((err) => (err ? reject(err) : resolve())),
      ),
  };
}

const live = oasisAvailable() ? describe : describe.skip;

live("oasis live tools", () => {
  let cwd: string;

  beforeEach(async () => {
    cwd = await mkdtemp(path.join(tmpdir(), "oasis-live-"));
    resetOasisToolManagersForTests();
  });

  afterEach(async () => {
    await closeAllOasisToolSessions();
    resetOasisToolManagersForTests();
    await rm(cwd, { recursive: true, force: true });
  });

  it(
    "covers every oasis_browser action",
    async () => {
      const server = await startServer((req, res) => {
        if (req.url === "/download") {
          res.writeHead(200, {
            "content-type": "text/plain",
            "content-disposition": 'attachment; filename="note.txt"',
          });
          res.end("download-ok\n");
          return;
        }
        if (req.url === "/next") {
          res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
          res.end("<!doctype html><title>Next</title><h1>Next Page</h1>");
          return;
        }
        res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
        res.end(PAGE);
      });
      const ctx = ctxFor(cwd, "browser-live");
      const called = new Set<string>();
      const run = async (args: Record<string, unknown>) => {
        called.add(String(args.action));
        const result = await oasisBrowserTool.execute(
          args as never,
          ctx,
        );
        return { result, parsed: parseResult(result.content) };
      };

      try {
        let { parsed } = await run({
          action: "launch",
          options: { allowPrivateNetwork: true, viewport: { width: 900, height: 700 } },
        });
        expect(parsed.ok, String(parsed.text)).toBe(true);

        ({ parsed } = await run({
          action: "open",
          url: server.url,
          options: { allowPrivateNetwork: true },
        }));
        expect(parsed.ok, String(parsed.text)).toBe(true);
        expect(String(parsed.text)).not.toContain("hunter2");

        ({ parsed } = await run({ action: "observe" }));
        expect(parsed.ok, String(parsed.text)).toBe(true);
        let revision = String(parsed.revision ?? "");
        expect(revision.length).toBeGreaterThan(0);

        ({ parsed } = await run({ action: "find", query: "Go", kind: "BUTTON" }));
        expect(parsed.ok, String(parsed.text)).toBe(true);
        const button = (parsed.matches as Array<Record<string, unknown>>)[0];
        expect(button).toBeDefined();
        revision = String(parsed.revision ?? revision);

        ({ parsed } = await run({
          action: "resolve",
          handle: String(button!.handle),
          revision,
        }));
        expect(parsed.ok, String(parsed.text)).toBe(true);

        ({ parsed } = await run({
          action: "click",
          handle: String(button!.handle),
          revision,
        }));
        expect(parsed.ok, String(parsed.text)).toBe(true);
        revision = String(parsed.revision ?? revision);

        ({ parsed } = await run({ action: "find", query: "Name", kind: "INPUT" }));
        const nameInput = (parsed.matches as Array<Record<string, unknown>>).find(
          (m) => String(m.name ?? "").includes("Name") || String(m.text ?? "").includes("Name"),
        ) ?? (parsed.matches as Array<Record<string, unknown>>)[0];
        revision = String(parsed.revision ?? revision);

        ({ parsed } = await run({
          action: "type",
          handle: String(nameInput!.handle),
          revision,
          text: "Ada",
          options: { clear: true },
        }));
        expect(parsed.ok, String(parsed.text)).toBe(true);
        revision = String(parsed.revision ?? revision);

        ({ parsed } = await run({ action: "find", query: "Email", kind: "INPUT" }));
        const email = (parsed.matches as Array<Record<string, unknown>>)[0];
        revision = String(parsed.revision ?? revision);
        ({ parsed } = await run({ action: "find", query: "Name", kind: "INPUT" }));
        const nameAgain = (parsed.matches as Array<Record<string, unknown>>)[0];
        revision = String(parsed.revision ?? revision);
        ({ parsed } = await run({
          action: "fill",
          revision,
          options: {
            fields: [
              { handle: nameAgain!.handle, text: "Grace", clear: true },
              { handle: email!.handle, text: "grace@example.com", clear: true },
            ],
          },
        }));
        expect(parsed.ok, String(parsed.text)).toBe(true);
        revision = String(parsed.revision ?? revision);

        ({ parsed } = await run({ action: "press", key: "Tab" }));
        expect(parsed.ok, String(parsed.text)).toBe(true);

        ({ parsed } = await run({ action: "scroll", options: { deltaY: 40 } }));
        expect(parsed.ok, String(parsed.text)).toBe(true);
        revision = String(parsed.revision ?? revision);

        ({ parsed } = await run({ action: "find", query: "Bottom", kind: "BUTTON" }));
        const bottom = (parsed.matches as Array<Record<string, unknown>>)[0];
        revision = String(parsed.revision ?? revision);
        ({ parsed } = await run({
          action: "scroll_to",
          handle: String(bottom!.handle),
          revision,
        }));
        expect(parsed.ok, String(parsed.text)).toBe(true);
        revision = String(parsed.revision ?? revision);

        ({ parsed } = await run({ action: "find", query: "Hover me" }));
        const hover = (parsed.matches as Array<Record<string, unknown>>)[0];
        revision = String(parsed.revision ?? revision);
        ({ parsed } = await run({
          action: "hover",
          handle: String(hover!.handle),
          revision,
        }));
        expect(parsed.ok, String(parsed.text)).toBe(true);
        revision = String(parsed.revision ?? revision);

        ({ parsed } = await run({ action: "find", query: "Choice", kind: "SELECT" }));
        const select = (parsed.matches as Array<Record<string, unknown>>)[0];
        revision = String(parsed.revision ?? revision);
        ({ parsed } = await run({
          action: "select",
          handle: String(select!.handle),
          revision,
          options: { value: "two" },
        }));
        expect(parsed.ok, String(parsed.text)).toBe(true);
        revision = String(parsed.revision ?? revision);

        ({ parsed } = await run({ action: "find", query: "Drag me" }));
        const drag = (parsed.matches as Array<Record<string, unknown>>)[0];
        revision = String(parsed.revision ?? revision);
        const rect = drag!.cssRect as { x: number; y: number; w: number; h: number };
        ({ parsed } = await run({
          action: "drag",
          revision,
          options: {
            from: { x: rect.x + rect.w / 2, y: rect.y + rect.h / 2 },
            to: { x: rect.x + rect.w / 2 + 20, y: rect.y + rect.h / 2 + 10 },
          },
        }));
        expect(parsed.ok, String(parsed.text)).toBe(true);

        ({ parsed } = await run({
          action: "screenshot",
          path: "shot.png",
        }));
        expect(parsed.ok, String(parsed.text)).toBe(true);
        expect((await readFile(path.join(cwd, "shot.png"))).subarray(0, 8).toString("hex")).toBe(
          "89504e470d0a1a0a",
        );

        ({ parsed } = await run({ action: "pdf", path: "page.pdf" }));
        expect(parsed.ok, String(parsed.text)).toBe(true);
        expect((await readFile(path.join(cwd, "page.pdf"))).subarray(0, 5).toString()).toBe(
          "%PDF-",
        );

        ({ parsed } = await run({
          action: "eval",
          options: { expression: "document.title" },
        }));
        expect(parsed.ok, String(parsed.text)).toBe(true);

        ({ parsed } = await run({ action: "html" }));
        expect(parsed.ok, String(parsed.text)).toBe(true);
        expect(String(parsed.text)).toContain("Oasis Live");

        ({ parsed } = await run({ action: "wait", options: { ms: 20 } }));
        expect(parsed.ok, String(parsed.text)).toBe(true);

        ({ parsed } = await run({ action: "find", query: "Next", kind: "LINK" }));
        const next = (parsed.matches as Array<Record<string, unknown>>)[0];
        revision = String(parsed.revision ?? revision);
        ({ parsed } = await run({
          action: "click",
          handle: String(next!.handle),
          revision,
        }));
        expect(parsed.ok, String(parsed.text)).toBe(true);

        ({ parsed } = await run({ action: "back" }));
        expect(parsed.ok, String(parsed.text)).toBe(true);
        ({ parsed } = await run({ action: "forward" }));
        expect(parsed.ok, String(parsed.text)).toBe(true);
        ({ parsed } = await run({ action: "reload" }));
        expect(parsed.ok, String(parsed.text)).toBe(true);

        ({ parsed } = await run({
          action: "playwright",
          options: {
            code: "return await page.title()",
          },
        }));
        expect(parsed.ok, String(parsed.text)).toBe(true);

        ({ parsed } = await run({
          action: "cdp",
          options: { method: "Runtime.evaluate", params: { expression: "1+1" } },
        }));
        expect(parsed.ok, String(parsed.text)).toBe(true);

        ({ parsed } = await run({ action: "observe" }));
        revision = String(parsed.revision ?? "");
        ({ parsed } = await run({
          action: "diff",
          options: { sinceRevision: revision },
        }));
        expect(parsed.ok, String(parsed.text)).toBe(true);

        ({ parsed } = await run({ action: "open", url: server.url }));
        ({ parsed } = await run({ action: "find", query: "Download", kind: "LINK" }));
        const download = (parsed.matches as Array<Record<string, unknown>>)[0];
        revision = String(parsed.revision ?? revision);
        ({ parsed } = await run({
          action: "click",
          handle: String(download!.handle),
          revision,
        }));
        ({ parsed } = await run({ action: "downloads" }));
        expect(parsed.ok, String(parsed.text)).toBe(true);

        ({ parsed } = await run({ action: "open", url: server.url }));
        expect(parsed.ok, String(parsed.text)).toBe(true);
        const extensions: Array<Record<string, unknown>> = [
          { action: "accessibility" },
          { action: "locator", options: { locator: { role: "button", name: "Go" }, operation: "click" } },
          { action: "network", options: { operation: "set", rules: [
            { id: "mock", action: "fulfill", url: `${server.url}mock`, status: 200, body: "mocked" },
          ] } },
          { action: "dialogs", options: { operation: "set", accept: false } },
          { action: "events", options: { limit: 20 } },
          { action: "auth", options: { operation: "cookies" } },
          { action: "emulate", options: { viewport: { width: 640, height: 480 }, colorScheme: "dark" } },
          { action: "pages", options: { operation: "create" }, url: server.url },
        ];
        for (const extension of extensions) {
          const response = await run(extension);
          expect(response.parsed.ok, `${String(extension.action)}: ${JSON.stringify(response.result.content)}`).toBe(true);
        }
        ({ parsed } = await run({ action: "server", options: { operation: "show" } }));
        expect(parsed.ok).toBe(false);
        expect(String(parsed.text)).toMatch(/disabled/u);
        ({ parsed } = await run({ action: "pages", options: { operation: "close" } }));
        expect(parsed.ok, String(parsed.text)).toBe(true);

        ({ parsed } = await run({ action: "status" }));
        expect(parsed.ok, String(parsed.text)).toBe(true);

        ({ parsed } = await run({ action: "close" }));
        expect(parsed.ok, String(parsed.text)).toBe(true);

        expect([...called].sort()).toEqual([...OASIS_BROWSER_ACTIONS].sort());
      } finally {
        await server.close();
      }
    },
    180_000,
  );

  it(
    "covers every oasis_print format plus markdown PDF and visual diff",
    async () => {
      const ctx = ctxFor(cwd, "print-live");
      const html = "<!doctype html><title>Print</title><h1>Print Me</h1><p>Body</p>";
      for (const format of ["pdf", "png", "sdl", "sdl-json", "html"] as const) {
        const result = await oasisPrintTool.execute(
          {
            html,
            format,
            path: `out.${format === "sdl-json" ? "json" : format === "html" ? "html" : format === "sdl" ? "txt" : format}`,
          },
          ctx,
        );
        const parsed = parseResult(result.content);
        expect(parsed.ok, `${format}: ${String(parsed.text)}`).toBe(true);
      }
      expect((await readFile(path.join(cwd, "out.pdf"))).subarray(0, 5).toString()).toBe(
        "%PDF-",
      );
      expect(
        (await readFile(path.join(cwd, "out.png"))).subarray(0, 8).toString("hex"),
      ).toBe("89504e470d0a1a0a");

      const md = await oasisMarkdownPdfTool.execute(
        { markdown: "# Report\n\nHello **Oasis**.", title: "Report", path: "report.pdf" },
        ctx,
      );
      expect(parseResult(md.content).ok, String(md.content)).toBe(true);
      expect((await readFile(path.join(cwd, "report.pdf"))).subarray(0, 5).toString()).toBe(
        "%PDF-",
      );

      await writeFile(path.join(cwd, "base.png"), await readFile(path.join(cwd, "out.png")));
      const diff = await oasisVisualDiffTool.execute(
        { baseline: "out.png", current: "base.png" },
        ctx,
      );
      expect(parseResult(diff.content).identical).toBe(true);
    },
    180_000,
  );

  it(
    "refuses a native loopback launch until allowPrivateNetwork is set",
    async () => {
      const server = await startServer((_req, res) => {
        res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
        res.end("<!doctype html><title>Local</title><h1>Local</h1>");
      });
      const ctx = ctxFor(cwd, "native-private");
      try {
        const denied = await oasisNativeTool.execute(
          { action: "launch", url: server.url, sessionId: "native" },
          ctx,
        );
        expect(denied.isError).toBe(true);
        expect(String(denied.content)).toMatch(/allowPrivateNetwork/u);

        const allowed = parseResult(
          (
            await oasisNativeTool.execute(
              {
                action: "launch",
                url: server.url,
                sessionId: "native",
                options: { allowPrivateNetwork: true },
              },
              ctx,
            )
          ).content,
        );
        expect(allowed.ok, String(allowed.text)).toBe(true);
        const status = parseResult(
          (
            await oasisNativeTool.execute(
              { action: "status", sessionId: "native" },
              ctx,
            )
          ).content,
        );
        expect(status.active).toBe(true);
        const playwrightStatus = parseResult(
          (await oasisBrowserTool.execute({ action: "status" }, ctx)).content,
        );
        expect(playwrightStatus.active).toBe(false);
      } finally {
        await oasisNativeTool.execute(
          { action: "close", sessionId: "native" },
          ctx,
        );
        await server.close();
      }
    },
    60_000,
  );

  it.each(["serve", "sdk"] as const)(
    "covers oasis_native actions and Oasis.* methods on %s",
    async (backend) => {
      const server = await startServer((req, res) => {
        if (req.url === "/download") {
          res.writeHead(200, {
            "content-type": "text/plain",
            "content-disposition": 'attachment; filename="native-download.txt"',
          });
          res.end("native download\n");
          return;
        }
        if (req.url === "/next") {
          res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
          res.end("<!doctype html><title>Native Methods Next</title><h1>Next Page</h1>");
          return;
        }
        res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
        res.end(NATIVE_PAGE);
      });
      await writeFile(path.join(cwd, "upload.txt"), "native upload\n");
      const ctx = ctxFor(cwd, "native-live");
      const called = new Set<string>([
        "Oasis.observeSpatialScene",
        "Oasis.findInScene",
        "Oasis.captureViewportImage",
      ]);
      const native = (args: Record<string, unknown>) =>
        oasisNativeTool.execute(args as never, ctx);
      const call = async (method: string, params: Record<string, unknown>) => {
        called.add(method);
        const result = await native({
          action: "call",
          sessionId: "native",
          method,
          params,
        });
        const serveOnly = [
          "Oasis.clickPoint",
          "Oasis.stroke",
          "Oasis.strokeBatch",
          "Oasis.setDownloadBehavior",
        ];
        if (backend === "sdk" && serveOnly.includes(method)) {
          expect(result.isError, String(result.content)).toBe(true);
          expect(JSON.stringify(result.content)).toContain("serve");
          return { ok: true, text: "unsupported method correctly rejected" };
        }
        return parseResult(result.content);
      };
      const firstMatch = (
        parsed: Record<string, unknown>,
        predicate: (m: Record<string, unknown>) => boolean = () => true,
      ) => {
        const result = parsed.result as { matches?: Array<Record<string, unknown>> };
        return result.matches?.find(predicate);
      };

      try {
        let parsed = parseResult(
          (
            await native({
              action: "launch",
              url: server.url,
              sessionId: "native",
              options: { allowPrivateNetwork: true, backend },
            })
          ).content,
        );
        expect(parsed.ok, String(parsed.text)).toBe(true);

        parsed = parseResult(
          (
            await native({
              action: "observe",
              sessionId: "native",
              params: { mode: "viewport" },
            })
          ).content,
        );
        expect(parsed.ok, String(parsed.text)).toBe(true);
        const initialRevision = String(
          (parsed.result as { revision?: string }).revision ?? "",
        );

        parsed = parseResult(
          (
            await native({
              action: "find",
              sessionId: "native",
              params: { query: "Click Handle", kind: "BUTTON" },
            })
          ).content,
        );
        const button = firstMatch(parsed, (m) => m.kind === "BUTTON");
        expect(button).toBeDefined();
        parsed = await call("Oasis.resolveSceneHandle", {
          handle: button!.handle,
          revision: (parsed.result as { revision?: string }).revision,
        });
        expect(parsed.ok, String(parsed.text)).toBe(true);

        parsed = await call("Oasis.clickHandle", {
          handle: button!.handle,
          revision:
            (parsed.result as { currentRevisionToken?: string }).currentRevisionToken ??
            initialRevision,
        });
        expect(parsed.ok, String(parsed.text)).toBe(true);
        parsed = await call("Oasis.diffSpatialScene", {
          sinceRevision: initialRevision,
          mode: "viewport",
        });
        expect(parsed.ok, String(parsed.text)).toBe(true);

        parsed = parseResult(
          (
            await native({
              action: "find",
              sessionId: "native",
              params: { query: "Click Point", kind: "BUTTON" },
            })
          ).content,
        );
        const pointButton = firstMatch(parsed, (m) => m.kind === "BUTTON")!;
        const pointRect = pointButton.cssRect as { x: number; y: number; w: number; h: number };
        parsed = await call("Oasis.clickPoint", {
          x: pointRect.x + pointRect.w / 2,
          y: pointRect.y + pointRect.h / 2,
          coordinateSpace: "document",
        });
        expect(parsed.ok, String(parsed.text)).toBe(true);

        parsed = parseResult(
          (
            await native({
              action: "find",
              sessionId: "native",
              params: { query: "Choice", kind: "SELECT" },
            })
          ).content,
        );
        const select = firstMatch(parsed, (m) => m.kind === "SELECT")!;
        parsed = await call("Oasis.selectOption", {
          handle: select.handle,
          revision: (parsed.result as { revision?: string }).revision,
          value: "two",
        });
        expect(parsed.ok, String(parsed.text)).toBe(true);

        parsed = parseResult(
          (
            await native({
              action: "find",
              sessionId: "native",
              params: { query: "Hover target" },
            })
          ).content,
        );
        const hover = firstMatch(parsed)!;
        parsed = await call("Oasis.hoverHandle", {
          handle: hover.handle,
          revision: (parsed.result as { revision?: string }).revision,
        });
        expect(parsed.ok, String(parsed.text)).toBe(true);

        parsed = parseResult(
          (
            await native({
              action: "find",
              sessionId: "native",
              params: { query: "Drag me" },
            })
          ).content,
        );
        const drag = firstMatch(parsed)!;
        const dragRect = drag.cssRect as { x: number; y: number; w: number; h: number };
        parsed = await call("Oasis.drag", {
          from: { x: dragRect.x + dragRect.w / 2, y: dragRect.y + dragRect.h / 2 },
          to: {
            x: dragRect.x + dragRect.w / 2 + 40,
            y: dragRect.y + dragRect.h / 2 + 20,
          },
          coordinateSpace: "document",
          steps: 4,
        });
        expect(parsed.ok, String(parsed.text)).toBe(true);

        parsed = parseResult(
          (
            await native({
              action: "find",
              sessionId: "native",
              params: { kind: "CANVAS" },
            })
          ).content,
        );
        const canvas = firstMatch(parsed, (m) => m.kind === "CANVAS")!;
        parsed = await call("Oasis.stroke", {
          handle: canvas.handle,
          revision: (parsed.result as { revision?: string }).revision,
          pointerType: "pen",
          pressureProfile: "taper-both",
          spacingPx: 4,
          points: [
            { x: 15, y: 50 },
            { x: 50, y: 25 },
            { x: 85, y: 50 },
          ],
        });
        expect(parsed.ok, String(parsed.text)).toBe(true);

        parsed = parseResult(
          (
            await native({
              action: "find",
              sessionId: "native",
              params: { kind: "CANVAS" },
            })
          ).content,
        );
        const canvas2 = firstMatch(parsed, (m) => m.kind === "CANVAS")!;
        parsed = await call("Oasis.strokeBatch", {
          handle: canvas2.handle,
          revision: (parsed.result as { revision?: string }).revision,
          defaults: {
            pointerType: "pen",
            curve: "catmull-rom",
            pressureProfile: "taper-both",
            spacingPx: 4,
          },
          actions: [
            {
              type: "stroke",
              points: [
                { x: 20, y: 60 },
                { x: 50, y: 35 },
                { x: 80, y: 60 },
              ],
            },
          ],
        });
        expect(parsed.ok, String(parsed.text)).toBe(true);

        parsed = parseResult(
          (
            await native({
              action: "find",
              sessionId: "native",
              params: { query: "Key target" },
            })
          ).content,
        );
        const keyTarget = firstMatch(parsed)!;
        parsed = await call("Oasis.clickHandle", {
          handle: keyTarget.handle,
          revision: (parsed.result as { revision?: string }).revision,
        });
        expect(parsed.ok, String(parsed.text)).toBe(true);
        parsed = await call("Oasis.pressKey", { key: "a" });
        expect(parsed.ok, String(parsed.text)).toBe(true);

        parsed = parseResult(
          (
            await native({
              action: "find",
              sessionId: "native",
              params: { query: "Type input", kind: "INPUT" },
            })
          ).content,
        );
        const typeInput = firstMatch(parsed, (m) => m.kind === "INPUT")!;
        parsed = await call("Oasis.typeIntoHandle", {
          handle: typeInput.handle,
          revision: (parsed.result as { revision?: string }).revision,
          text: "typed",
          clear: true,
        });
        expect(parsed.ok, String(parsed.text)).toBe(true);

        parsed = parseResult(
          (
            await native({
              action: "find",
              sessionId: "native",
              params: { query: "Fill A", kind: "INPUT" },
            })
          ).content,
        );
        const fillA = firstMatch(parsed, (m) => m.kind === "INPUT")!;
        const fillRevision = (parsed.result as { revision?: string }).revision;
        parsed = parseResult(
          (
            await native({
              action: "find",
              sessionId: "native",
              params: { query: "Fill B", kind: "INPUT" },
            })
          ).content,
        );
        const fillB = firstMatch(parsed, (m) => m.kind === "INPUT")!;
        parsed = await call("Oasis.fillForm", {
          revision: fillRevision,
          fields: [
            { handle: fillA.handle, text: "alpha", clear: true },
            { handle: fillB.handle, text: "beta", clear: true },
          ],
        });
        expect(parsed.ok, String(parsed.text)).toBe(true);

        parsed = parseResult(
          (
            await native({
              action: "find",
              sessionId: "native",
              params: { query: "Upload file", kind: "INPUT" },
            })
          ).content,
        );
        const fileInput = firstMatch(parsed, (m) => m.kind === "INPUT")!;
        parsed = await call("Oasis.setInputFiles", {
          handle: fileInput.handle,
          revision: (parsed.result as { revision?: string }).revision,
          files: [path.join(cwd, "upload.txt")],
        });
        expect(parsed.ok, String(parsed.text)).toBe(true);

        parsed = await call("Oasis.setDownloadBehavior", {
          behavior: "allow",
          downloadPath: path.join(cwd, "native-downloads"),
        });
        expect(parsed.ok, String(parsed.text)).toBe(true);
        parsed = parseResult(
          (
            await native({
              action: "find",
              sessionId: "native",
              params: { query: "Download", kind: "LINK" },
            })
          ).content,
        );
        const downloadLink = firstMatch(parsed, (m) => m.kind === "LINK")!;
        parsed = await call("Oasis.clickHandle", {
          handle: downloadLink.handle,
          revision: (parsed.result as { revision?: string }).revision,
        });
        expect(parsed.ok, String(parsed.text)).toBe(true);
        parsed = await call("Oasis.listDownloads", { waitForPending: true });
        expect(parsed.ok, String(parsed.text)).toBe(true);

        parsed = await call("Oasis.scroll", { deltaY: 250 });
        expect(parsed.ok, String(parsed.text)).toBe(true);

        parsed = parseResult(
          (
            await native({
              action: "find",
              sessionId: "native",
              params: { query: "Tall Bottom", kind: "BUTTON" },
            })
          ).content,
        );
        const tall = firstMatch(parsed, (m) => m.kind === "BUTTON")!;
        parsed = await call("Oasis.scrollToHandle", {
          handle: tall.handle,
          revision: (parsed.result as { revision?: string }).revision,
          align: "center",
        });
        expect(parsed.ok, String(parsed.text)).toBe(true);

        parsed = parseResult(
          (
            await native({
              action: "capture",
              sessionId: "native",
              path: "page-grid.png",
              params: {
                fullDocument: true,
                ...(backend === "serve" ? { grid: "10x10" } : {}),
                scale: 0.5,
              },
            })
          ).content,
        );
        expect(parsed.ok, String(parsed.text)).toBe(true);

        parsed = parseResult(
          (
            await native({
              action: "find",
              sessionId: "native",
              params: { query: "Next", kind: "LINK" },
            })
          ).content,
        );
        const nextLink = firstMatch(parsed, (m) => m.kind === "LINK")!;
        parsed = await call("Oasis.clickHandle", {
          handle: nextLink.handle,
          revision: (parsed.result as { revision?: string }).revision,
        });
        expect(parsed.ok, String(parsed.text)).toBe(true);
        parsed = await call("Oasis.back", {});
        expect(parsed.ok, String(parsed.text)).toBe(true);
        parsed = await call("Oasis.forward", {});
        expect(parsed.ok, String(parsed.text)).toBe(true);

        parsed = parseResult(
          (await native({ action: "status", sessionId: "native" })).content,
        );
        expect(parsed.active).toBe(true);
        parsed = parseResult(
          (
            await native({
              action: "open",
              url: server.url,
              sessionId: "native",
              options: { allowPrivateNetwork: true, backend },
            })
          ).content,
        );
        expect(parsed.ok, String(parsed.text)).toBe(true);
        parsed = parseResult(
          (await native({ action: "close", sessionId: "native" })).content,
        );
        expect(parsed.ok, String(parsed.text)).toBe(true);

        expect([...called].sort()).toEqual([...OASIS_NATIVE_METHODS].sort());
      } finally {
        await server.close();
      }
    },
    180_000,
  );
});

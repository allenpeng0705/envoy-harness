/**
 * Hermetic oasis_* tool tests: gate, option validation, session status,
 * visual diff, and markdown conversion. Live Oasis coverage lives in
 * test/web/oasis-live.test.ts.
 */

import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import * as path from "node:path";

import { PNG } from "pngjs";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import {
  BROWSER_LOOP_TOOLS,
  BROWSER_TOOLS,
  OASIS_BROWSER_ACTIONS,
  OASIS_NATIVE_ACTIONS,
  OASIS_NATIVE_METHODS,
  OASIS_PRINT_FORMATS,
  OASIS_TOOLS,
  oasisBrowserTool,
  oasisMarkdownPdfTool,
  oasisNativeTool,
  oasisPrintTool,
  oasisVisualDiffTool,
  resetOasisToolManagersForTests,
} from "../../src/tools/builtin/browser/index.js";
import type { ToolContext } from "../../src/tools/types.js";
import type { Session } from "../../src/session.js";
import {
  loadOasisBridgeSession,
  loadOasisRuntime,
} from "../../src/tools/builtin/browser/oasis-runtime-loader.js";

function webdevCtx(cwd: string, sessionId = "oasis-unit"): ToolContext {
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

function lockedCtx(cwd: string): ToolContext {
  return {
    ...webdevCtx(cwd),
    sandboxPolicy: {
      mode: "workspace-write",
      approval: "on-request",
      backend: "none",
      writableRoots: [cwd],
      networkAccess: false,
      slashTmpWritable: true,
    },
  };
}

function parseResult(content: unknown): Record<string, unknown> {
  const text = String(content);
  const idx = text.lastIndexOf("\n{");
  if (idx >= 0) {
    return JSON.parse(text.slice(idx + 1)) as Record<string, unknown>;
  }
  return { text };
}

async function writePng(
  file: string,
  color: [number, number, number, number],
): Promise<void> {
  const png = new PNG({ width: 4, height: 4 });
  for (let i = 0; i < png.data.length; i += 4) {
    png.data[i] = color[0];
    png.data[i + 1] = color[1];
    png.data[i + 2] = color[2];
    png.data[i + 3] = color[3];
  }
  await writeFile(file, PNG.sync.write(png));
}

let cwd: string;

beforeEach(async () => {
  cwd = await mkdtemp(path.join(tmpdir(), "oasis-tools-"));
  resetOasisToolManagersForTests();
});

afterEach(async () => {
  resetOasisToolManagersForTests();
  await rm(cwd, { recursive: true, force: true });
});

describe("oasis_* registration", () => {
  it("registers native-first Oasis tools, then Playwright compatibility", () => {
    const names = BROWSER_TOOLS.map((t) => t.name);
    expect(names[0]).toBe("oasis_native");
    expect(names).toEqual([
      "oasis_native",
      "oasis_print",
      "oasis_batch",
      "oasis_visual_diff",
      "oasis_markdown_pdf",
      "oasis_browser",
      "browser_navigate",
      "browser_snapshot",
      "browser_click",
      "browser_type",
      "browser_press",
      "browser_screenshot",
      "browser_console",
      "browser_network",
      "browser_close",
    ]);
    expect(OASIS_TOOLS.map((t) => t.name)).toEqual([
      "oasis_native",
      "oasis_print",
      "oasis_batch",
      "oasis_visual_diff",
      "oasis_markdown_pdf",
      "oasis_browser",
    ]);
    expect(oasisNativeTool.description).toMatch(/Default Oasis path/u);
    expect(oasisBrowserTool.description).toMatch(/Playwright compatibility/u);
    for (const tool of BROWSER_LOOP_TOOLS) {
      expect(tool.description, tool.name).toMatch(/Playwright compatibility/u);
    }
    expect([...OASIS_NATIVE_METHODS]).toHaveLength(22);
  });

  it("loads the Oasis runtime from source or dist", async () => {
    const runtime = await loadOasisRuntime();
    expect(typeof (await loadOasisBridgeSession())).toBe("function");
    expect(typeof runtime.BridgeBrowserSession).toBe("function");
    expect(typeof runtime.NativeOasisSession).toBe("function");
    expect(typeof runtime.markdownToHtml).toBe("function");
    expect(typeof runtime.createOasisRequestPolicy).toBe("function");
  });

  it("exposes the full DSH action and format sets", () => {
    expect([...OASIS_BROWSER_ACTIONS]).toEqual([
      "launch",
      "open",
      "observe",
      "find",
      "diff",
      "resolve",
      "click",
      "type",
      "fill",
      "press",
      "scroll",
      "scroll_to",
      "hover",
      "select",
      "drag",
      "screenshot",
      "pdf",
      "eval",
      "html",
      "wait",
      "back",
      "forward",
      "reload",
      "playwright",
      "cdp",
      "downloads",
      "status",
      "close",
      "accessibility",
      "locator",
      "network",
      "dialogs",
      "events",
      "auth",
      "emulate",
      "pages",
      "server",
    ]);
    expect([...OASIS_PRINT_FORMATS]).toEqual([
      "pdf",
      "png",
      "sdl",
      "sdl-json",
      "html",
    ]);
    expect([...OASIS_NATIVE_ACTIONS]).toEqual([
      "launch",
      "open",
      "observe",
      "find",
      "capture",
      "call",
      "status",
      "close",
      "load_html",
      "history",
      "events",
      "watch",
      "wait",
      "act",
      "frames",
      "eval",
      "html",
      "configure",
      "network",
      "dialogs",
      "auth",
      "export",
      "tabs",
      "viewer",
      "scenario",
      "visual_qa",
    ]);
  });
});

describe("oasis_* gate", () => {
  it("refuses every oasis tool without a sandbox policy", async () => {
    const ctx: ToolContext = {
      cwd,
      session: { id: "oasis-locked" } as Session,
      abortSignal: new AbortController().signal,
    };
    const results = await Promise.all([
      oasisBrowserTool.execute({ action: "status" }, ctx),
      oasisPrintTool.execute({ html: "<p>x</p>" }, ctx),
      oasisVisualDiffTool.execute({ baseline: "a.png", current: "b.png" }, ctx),
      oasisMarkdownPdfTool.execute({ markdown: "# Hi" }, ctx),
      oasisNativeTool.execute({ action: "status" }, ctx),
    ]);
    for (const result of results) {
      expect(result.isError).toBe(true);
      expect(String(result.content)).toContain("sandbox policy");
    }
  });

  it("allows oasis status on workspace-write without a webdev preset", async () => {
    const ctx = lockedCtx(cwd);
    const browser = await oasisBrowserTool.execute({ action: "status" }, ctx);
    const native = await oasisNativeTool.execute({ action: "status" }, ctx);
    expect(browser.isError).toBeUndefined();
    expect(native.isError).toBeUndefined();
  });
});

describe("oasis_browser hermetic actions", () => {
  it("reports inactive status without launching", async () => {
    const result = await oasisBrowserTool.execute(
      { action: "status" },
      webdevCtx(cwd),
    );
    const parsed = parseResult(result.content);
    expect(parsed.ok).toBe(true);
    expect(parsed.active).toBe(false);
  });

  it("rejects unknown observe options", async () => {
    await expect(
      oasisBrowserTool.execute(
        { action: "observe", options: { includeSnapshots: true } },
        webdevCtx(cwd),
      ),
    ).resolves.toMatchObject({ isError: true });
  });

  it("requires an open session for handle actions", async () => {
    const ctx = webdevCtx(cwd);
    for (const action of OASIS_BROWSER_ACTIONS) {
      if (action === "status" || action === "close" || action === "launch" || action === "open") {
        continue;
      }
      const result = await oasisBrowserTool.execute({ action }, ctx);
      const parsed = parseResult(result.content);
      expect(parsed.ok, action).toBe(false);
      expect(String(parsed.reason), action).toBe("no-session");
    }
  });
});

describe("oasis_print / markdown / native hermetic checks", () => {
  it("rejects print without url or html", async () => {
    const result = await oasisPrintTool.execute({}, webdevCtx(cwd));
    expect(result.isError).toBe(true);
  });

  it("rejects unknown print options", async () => {
    const result = await oasisPrintTool.execute(
      { html: "<p>x</p>", options: { paper: "A4" } },
      webdevCtx(cwd),
    );
    expect(result.isError).toBe(true);
    expect(String(result.content)).toContain("not supported");
  });

  it("native status is inactive without launching", async () => {
    const status = parseResult(
      (await oasisNativeTool.execute({ action: "status" }, webdevCtx(cwd))).content,
    );
    expect(status.active).toBe(false);
  });

  it("native call rejects standard CDP domains before requiring a session", async () => {
    const result = await oasisNativeTool.execute(
      { action: "call", method: "Page.navigate", params: { url: "https://example.com" } },
      webdevCtx(cwd),
    );
    expect(result.isError).toBe(true);
    expect(String(result.content)).toMatch(/Oasis\.\* methods only/u);
  });

  it("native call without a method fails before launch", async () => {
    const result = await oasisNativeTool.execute(
      { action: "call" },
      webdevCtx(cwd),
    );
    expect(result.isError).toBe(true);
    expect(String(result.content)).toContain("non-empty method");
  });

  it("native observe/find/capture/call need a launched session", async () => {
    const ctx = webdevCtx(cwd);
    for (const args of [
      { action: "observe" },
      { action: "find", params: { query: "Go" } },
      { action: "capture" },
      { action: "call", method: "Oasis.clickHandle", params: { handle: "@e1" } },
    ] as const) {
      const parsed = parseResult(
        (await oasisNativeTool.execute(args, ctx)).content,
      );
      expect(parsed.ok, String(args.action)).toBe(false);
      expect(parsed.reason, String(args.action)).toBe("no-session");
    }
  });

  it("native launch refuses loopback and LAN URLs unless allowPrivateNetwork is set", async () => {
    const ctx = webdevCtx(cwd);
    for (const url of [
      "http://localhost:5173/",
      "http://127.0.0.1:3000/",
      "http://192.168.1.9/",
      "http://10.0.0.4/",
    ]) {
      const result = await oasisNativeTool.execute(
        { action: "launch", url },
        ctx,
      );
      expect(result.isError, url).toBe(true);
      expect(String(result.content), url).toMatch(/allowPrivateNetwork/u);
      const opened = await oasisNativeTool.execute(
        { action: "open", url },
        ctx,
      );
      expect(opened.isError, url).toBe(true);
      expect(String(opened.content), url).toMatch(/allowPrivateNetwork/u);
    }
  });

  it("oasis_browser and oasis_print refuse private URLs unless allowPrivateNetwork is set", async () => {
    const ctx = webdevCtx(cwd);
    const browser = await oasisBrowserTool.execute(
      { action: "open", url: "http://127.0.0.1:5173/" },
      ctx,
    );
    expect(browser.isError).toBe(true);
    expect(String(browser.content)).toMatch(/allowPrivateNetwork/u);

    const printed = await oasisPrintTool.execute(
      { url: "http://192.168.0.8/" },
      ctx,
    );
    expect(printed.isError).toBe(true);
    expect(String(printed.content)).toMatch(/allowPrivateNetwork/u);
  });

  it("native launch refuses credentials, file URLs, and missing urls", async () => {
    const ctx = webdevCtx(cwd);
    const credentials = await oasisNativeTool.execute(
      { action: "open", url: "https://user:pass@example.com/" },
      ctx,
    );
    expect(credentials.isError).toBe(true);
    expect(String(credentials.content)).toMatch(/credentials/u);

    const fileUrl = await oasisNativeTool.execute(
      { action: "launch", url: "file:///etc/passwd" },
      ctx,
    );
    expect(fileUrl.isError).toBe(true);
    expect(String(fileUrl.content)).toMatch(/http or https/u);

    const missing = await oasisNativeTool.execute({ action: "launch" }, ctx);
    expect(missing.isError).toBe(true);
    expect(String(missing.content)).toMatch(/non-empty url/u);
  });

  it("native observe rejects launch-only options", async () => {
    const result = await oasisNativeTool.execute(
      { action: "observe", options: { allowPrivateNetwork: true } },
      webdevCtx(cwd),
    );
    expect(result.isError).toBe(true);
    expect(String(result.content)).toContain("launch/open");
  });

  it("oasis_print refuses output paths outside the workspace", async () => {
    const result = await oasisPrintTool.execute(
      { html: "<p>x</p>", path: "/tmp/outside.pdf" },
      webdevCtx(cwd),
    );
    expect(result.isError).toBe(true);
  });
});

describe("oasis_visual_diff", () => {
  it("reports identical and different PNGs", async () => {
    const ctx = webdevCtx(cwd);
    await writePng(path.join(cwd, "a.png"), [255, 0, 0, 255]);
    await writePng(path.join(cwd, "b.png"), [255, 0, 0, 255]);
    await writePng(path.join(cwd, "c.png"), [0, 0, 255, 255]);
    const same = parseResult(
      (
        await oasisVisualDiffTool.execute(
          { baseline: "a.png", current: "b.png", diff: "diff.png" },
          ctx,
        )
      ).content,
    );
    expect(same.ok).toBe(true);
    expect(same.identical).toBe(true);
    const changed = parseResult(
      (
        await oasisVisualDiffTool.execute(
          { baseline: "a.png", current: "c.png" },
          ctx,
        )
      ).content,
    );
    expect(changed.ok).toBe(true);
    expect(changed.identical).toBe(false);
    expect(Number(changed.changedPixels)).toBeGreaterThan(0);
  });

  it("reports a dimension mismatch instead of comparing different sizes", async () => {
    const ctx = webdevCtx(cwd);
    await writePng(path.join(cwd, "a.png"), [255, 0, 0, 255]);
    const wide = new PNG({ width: 8, height: 4 });
    wide.data.fill(255);
    await writeFile(path.join(cwd, "wide.png"), PNG.sync.write(wide));
    const parsed = parseResult(
      (
        await oasisVisualDiffTool.execute(
          { baseline: "a.png", current: "wide.png" },
          ctx,
        )
      ).content,
    );
    expect(parsed.ok).toBe(false);
    expect(parsed.reason).toBe("dimensions-mismatch");
  });

  it("refuses paths outside the workspace", async () => {
    const result = await oasisVisualDiffTool.execute(
      { baseline: "/etc/passwd", current: "a.png" },
      webdevCtx(cwd),
    );
    expect(result.isError).toBe(true);
  });
});

describe("oasis markdown conversion", () => {
  it("disables raw HTML and renders headings", async () => {
    const runtime = await loadOasisRuntime();
    const html = runtime.markdownToHtml("# Title\n\n<script>alert(1)</script>", {
      title: "Doc",
    });
    expect(html).toContain("<h1>Title</h1>");
    expect(html).not.toContain("<script>");
    expect(html).toContain("&lt;script&gt;");
  });
});

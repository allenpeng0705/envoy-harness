/* eslint-disable @typescript-eslint/no-explicit-any */
import { createRequire } from "node:module";
import { createServer, type Server } from "node:http";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import * as path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { PNG } from "pngjs";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { closeOasisMcp, makeOasisMcpTools } from "../../src/mcp/oasis-mcp.js";
import type { Session } from "../../src/session.js";
import {
  closeAllOasisToolSessions,
  closeOasisToolSessionsForAgent,
  oasisBatchTool,
  oasisBrowserTool,
  oasisNativeTool,
  oasisPrintTool,
  resetOasisToolManagersForTests,
} from "../../src/tools/builtin/browser/index.js";
import { getOasisNativeManager, getOasisToolConfig } from "../../src/tools/builtin/browser/oasis-managers.js";
import { loadOasisRuntime } from "../../src/tools/builtin/browser/oasis-runtime-loader.js";
import type { ToolContext, ToolResult } from "../../src/tools/types.js";
import { makeWebTools } from "../../src/web/tools.js";
import type { WebRuntime } from "../../src/web/types.js";

const require = createRequire(import.meta.url);
let available = true;
try {
  require.resolve("@oasiswww/browser/package.json");
} catch {
  available = false;
}

let root: string;
let cwd: string;
let server: Server;
let other: Server;
let base: string;
let otherBase: string;
let requests: Array<{ url: string; headers: Record<string, unknown> }>;
let otherRequests: Array<Record<string, unknown>>;

function ctxFor(id = "extended-live", signal = new AbortController().signal): ToolContext {
  return {
    cwd,
    session: { id } as Session,
    abortSignal: signal,
    sandboxPolicy: {
      mode: "workspace-write",
      approval: "on-request",
      backend: "none",
      writableRoots: [cwd],
      networkAccess: true,
      slashTmpWritable: true,
    },
  };
}

function decode(result: ToolResult<any>): any {
  const content = result.content;
  const text = typeof content === "string" ? content : String(content?.text ?? "");
  const index = text.lastIndexOf("\n{");
  if (index >= 0) {
    try {
      return JSON.parse(text.slice(index + 1));
    } catch {
      // Return plain text below.
    }
  }
  return { ok: !result.isError, text };
}

async function native(args: Record<string, unknown>, ctx = ctxFor()): Promise<any> {
  const result = await oasisNativeTool.execute(args as never, ctx);
  const parsed = decode(result);
  expect(result.isError, `${String(args.action)}: ${JSON.stringify(result.content).slice(0, 3000)}`).not.toBe(true);
  expect(parsed.ok, JSON.stringify(parsed).slice(0, 3000)).not.toBe(false);
  return parsed;
}

async function nativeFailure(args: Record<string, unknown>, ctx = ctxFor()): Promise<string> {
  const result = await oasisNativeTool.execute(args as never, ctx);
  expect(result.isError, JSON.stringify(result.content)).toBe(true);
  return JSON.stringify(result.content);
}

async function evaluate(expression: string, sessionId = "default"): Promise<any> {
  return (await native({ action: "eval", sessionId, params: { expression } })).result.value;
}

async function listen(s: Server): Promise<string> {
  await new Promise<void>((resolve) => s.listen(0, "127.0.0.1", resolve));
  const address = s.address();
  if (!address || typeof address === "string") throw new Error("no server port");
  return `http://127.0.0.1:${address.port}`;
}

async function stop(s: Server): Promise<void> {
  s.closeAllConnections();
  await new Promise<void>((resolve) => s.close(() => resolve()));
}

async function poolStats(): Promise<any[]> {
  const file = fileURLToPath(new URL("../../src/tools/builtin/browser/oasis-runtime/pool.mjs", import.meta.url));
  const pool: any = await import(pathToFileURL(file).href);
  return pool.oasisPoolStats();
}

function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

beforeEach(async () => {
  root = await mkdtemp(path.join(tmpdir(), "oasis-extended-live-"));
  cwd = path.join(root, "workspace");
  await mkdir(cwd);
  vi.stubEnv("ENVOY_OASIS_AUTH_DIR", path.join(root, "auth"));
  resetOasisToolManagersForTests();
  requests = [];
  otherRequests = [];
  other = createServer((req, res) => {
    otherRequests.push({ ...req.headers });
    res.writeHead(200, { "content-type": "text/plain", "access-control-allow-origin": "*" });
    res.end("other origin");
  });
  otherBase = await listen(other);
  server = createServer((req, res) => {
    const url = new URL(req.url ?? "/", "http://localhost");
    requests.push({ url: req.url ?? "/", headers: { ...req.headers } });
    if (url.pathname === "/api") {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ message: "real" }));
      return;
    }
    if (url.pathname === "/redirect") {
      res.writeHead(302, { location: `${otherBase}/landing` });
      res.end();
      return;
    }
    if (url.pathname === "/login") {
      res.writeHead(200, {
        "content-type": "text/html",
        "set-cookie": "sid=private-login-value; Path=/; HttpOnly",
      });
      res.end(`<!doctype html><title>Login</title><h1>Logged in</h1>
        <script>localStorage.setItem("account", "alice");</script>`);
      return;
    }
    if (url.pathname === "/frame") {
      res.writeHead(200, { "content-type": "text/html" });
      res.end(`<!doctype html><title>Frame</title><button id="inner" onclick="document.getElementById('out').textContent='frame clicked'">Inner</button><p id="out">frame idle</p>`);
      return;
    }
    if (url.pathname === "/state") {
      res.writeHead(200, { "content-type": "text/html" });
      res.end(`<!doctype html><title>State</title><p id="state">pending</p><script>
        const previous = localStorage.getItem('visit') || 'none';
        document.getElementById('state').textContent = 'previous=' + previous + ';cookie=' + document.cookie;
        localStorage.setItem('visit', 'seen');
        document.cookie = 'visit=seen; Path=/';
      </script>`);
      return;
    }
    if (url.pathname === "/next") {
      res.writeHead(200, { "content-type": "text/html" });
      res.end("<!doctype html><title>Next</title><h1>Next page</h1>");
      return;
    }
    if (url.pathname === "/app") {
      res.writeHead(200, { "content-type": "text/html" });
      res.end(`<!doctype html><html><body><div id="root"></div><script>
        document.getElementById('root').innerHTML = '<h1>Rendered application</h1>';
      </script></body></html>`);
      return;
    }
    res.writeHead(200, { "content-type": "text/html" });
    res.end(`<!doctype html><html><head><title>Extended Oasis</title></head><body>
      <h1>Extended Oasis</h1>
      <input id="name" aria-label="Name">
      <button id="save">Save</button><p id="status">idle</p>
      <div id="notice"></div>
      <iframe name="child" src="/frame" width="400" height="200"></iframe>
      <script>
        console.error('initial diagnostic');
        fetch('/api').then(r => r.json()).then(data => {
          document.body.setAttribute('data-api', data.message);
        }).catch(() => {});
        document.getElementById('save').addEventListener('click', () => {
          document.getElementById('status').textContent = 'saved ' + document.getElementById('name').value;
          document.getElementById('notice').innerHTML = '<button id="late">Late notice</button>';
        });
      </script>
    </body></html>`);
  });
  base = await listen(server);
});

afterEach(async () => {
  await closeAllOasisToolSessions();
  await closeOasisMcp();
  resetOasisToolManagersForTests();
  await stop(server);
  await stop(other);
  vi.unstubAllEnvs();
  await rm(root, { recursive: true, force: true });
});

describe.skipIf(!available)("extended Oasis live sessions", () => {
  it("captures initial events, runs watchers, controls iframes, and handles dialogs", async () => {
    const opened = await native({
      action: "open",
      url: `${base}/`,
      options: {
        allowPrivateNetwork: true,
        observe: true,
        watchers: [{
          id: "late",
          target: "css:#late",
          on: "appear",
          do: { action: "extract" },
          maxRuns: 1,
        }],
      },
    });
    expect(opened.backend).toBe("sdk");
    expect(opened.observation.revision).toBeTruthy();
    await native({ action: "wait", params: { script: "document.body.getAttribute('data-api') === 'real'", timeoutMs: 5000 } });

    const events = await native({ action: "events", params: { limit: 500 } });
    expect(JSON.stringify(events.result)).toContain("initial diagnostic");
    expect(events.result.events.some((e: any) => e.type === "response" && String(e.data.url).includes("/api"))).toBe(true);

    await native({
      action: "scenario",
      params: {
        steps: [
          { action: "fill", params: { fields: [{ target: "css:#name", text: "Alice" }], submit: "BUTTON:Save" } },
          { action: "wait", params: { selector: "#late", timeoutMs: 5000 } },
          { action: "assert", params: { text: "saved Alice", response: { contains: "/api", status: 200 } } },
        ],
      },
    });
    await native({ action: "wait", params: { event: "watch", contains: "late", cursor: 0, timeoutMs: 5000 } });

    const frames = await native({ action: "frames", params: { operation: "list" } });
    expect(JSON.stringify(frames.result)).toContain("/frame");
    await native({ action: "frames", params: { operation: "click", frame: "child", target: "BUTTON:Inner" } });
    const frame = await native({ action: "eval", params: { frame: "child", expression: "document.getElementById('out').textContent" } });
    expect(frame.result.value).toBe("frame clicked");

    expect(await evaluate("confirm('first')")).toBe(false);
    await native({ action: "dialogs", params: { operation: "set", accept: true, once: true } });
    expect(await evaluate("confirm('second')")).toBe(true);
    expect(await evaluate("confirm('third')")).toBe(false);

    const failed = await oasisNativeTool.execute({
      action: "scenario",
      params: {
        steps: [
          { action: "assert", params: { text: "this text does not exist" } },
          { action: "open", url: `${base}/next` },
        ],
      },
    }, ctxFor());
    expect(failed.isError).toBe(true);
    expect(decode(failed)).toMatchObject({ failedStep: 1, completed: [] });
    expect(await evaluate("document.title")).toBe("Extended Oasis");

    await native({ action: "open", url: `${base}/next` });
    await native({ action: "history", params: { direction: "back" } });
    expect(await evaluate("document.title")).toBe("Extended Oasis");
    await native({ action: "history", params: { direction: "forward" } });
    expect(await evaluate("document.title")).toBe("Next");
  }, 60_000);

  it.each(["sdk", "serve"] as const)("mocks and blocks network requests on %s", async (backend) => {
    await native({
      action: "open",
      url: `${base}/`,
      options: {
        backend,
        allowPrivateNetwork: true,
        networkRules: [
          { id: "mock", contains: "/api", action: "fulfill", status: 503, headers: { "content-type": "application/json" }, body: '{"message":"mocked"}' },
        ],
      },
    });
    await native({
      action: "network",
      params: {
        operation: "add",
        rules: [
          { id: "deny", contains: "/denied", action: "deny" },
          { id: "headers", origin: base, action: "headers", headers: { "x-test-auth": "scoped-secret" } },
        ],
      },
    });
    const listed = await native({ action: "network", params: { operation: "list" } });
    expect(listed.result.rules).toHaveLength(3);
    expect(JSON.stringify(listed)).not.toContain("scoped-secret");

    if (backend === "sdk") {
      const result = await evaluate(`(async () => {
        const mock = await fetch('/api');
        const denied = await fetch('/denied').then(() => 'allowed', () => 'blocked');
        await fetch('/headers');
        await fetch(${JSON.stringify(otherBase + "/cross")});
        return { status: mock.status, body: await mock.text(), denied };
      })()`);
      expect(result).toMatchObject({ status: 503, denied: "blocked" });
      expect(result.body).toContain("mocked");
      expect(requests.find((r) => r.url === "/headers")?.headers["x-test-auth"]).toBe("scoped-secret");
      expect(otherRequests.length).toBeGreaterThan(0);
      expect(otherRequests.every((h) => h["x-test-auth"] === undefined)).toBe(true);
    } else {
      await native({ action: "history", params: { direction: "reload" } });
      await native({ action: "wait", params: { ms: 200 } });
      const events = await native({ action: "events", params: { limit: 500 } });
      expect(JSON.stringify(events.result)).toContain("mock");
    }
    expect(requests.some((r) => r.url === "/api")).toBe(false);
    expect(requests.some((r) => r.url === "/denied")).toBe(false);

    await native({ action: "network", params: { operation: "clear" } });
    await native({ action: "history", params: { direction: "reload" } });
    await vi.waitFor(() => expect(requests.some((r) => r.url === "/api")).toBe(true), { timeout: 5000 });
    await native({ action: "configure", params: { viewport: { width: 640, height: 480 } } });
    await native({ action: "export", params: { formats: ["pdf", "png"], directory: "exports" } });
    expect((await readFile(path.join(cwd, "exports", "page.pdf"))).subarray(0, 5).toString()).toBe("%PDF-");
    expect(PNG.sync.read(await readFile(path.join(cwd, "exports", "page.png"))).width).toBe(640);
  }, 60_000);

  it("saves and transfers authentication without exposing credentials", async () => {
    await native({ action: "open", url: `${base}/login`, options: { allowPrivateNetwork: true } });
    const cookies = await native({ action: "auth", params: { operation: "cookies" } });
    expect(JSON.stringify(cookies)).toContain("sid");
    expect(JSON.stringify(cookies)).not.toContain("private-login-value");
    await native({ action: "auth", params: { operation: "save", name: "login" } });

    await native({
      action: "open",
      sessionId: "restored",
      url: `${base}/next`,
      options: { allowPrivateNetwork: true, auth: "login" },
    });
    expect(await evaluate("localStorage.getItem('account')", "restored")).toBe("alice");
    expect(await evaluate("document.cookie", "restored")).not.toContain("private-login-value");

    await native({
      action: "open",
      sessionId: "server",
      url: `${base}/next`,
      options: { backend: "serve", allowPrivateNetwork: true },
    });
    await nativeFailure({ action: "auth", params: { operation: "transfer", targetSessionId: "server" } });
    await native({ action: "auth", params: { operation: "transfer", targetSessionId: "server", cookiesOnly: true } });
    const transferred = await native({ action: "auth", sessionId: "server", params: { operation: "cookies" } });
    expect(JSON.stringify(transferred)).toContain('"sid"');

    const browser = await oasisBrowserTool.execute({
      action: "open",
      url: `${base}/next`,
      options: { allowPrivateNetwork: true },
    }, ctxFor());
    expect(browser.isError, String(browser.content)).not.toBe(true);
    await native({ action: "auth", params: { operation: "transfer", targetSessionId: "default", targetTool: "browser" } });
    const browserCookies = await oasisBrowserTool.execute({ action: "auth", options: { operation: "cookies" } }, ctxFor());
    expect(String(browserCookies.content)).toContain("sid");
    expect(String(browserCookies.content)).not.toContain("private-login-value");

    const stranger = ctxFor("another-agent");
    await nativeFailure({ action: "observe", sessionId: "restored" }, stranger);
    const saved = await native({ action: "auth", params: { operation: "list" } }, stranger);
    expect(saved.result.saved).toEqual([]);
  }, 60_000);

  it("applies the latest deferred authentication restore in Playwright", async () => {
    await native({ action: "open", url: `${base}/login`, options: { allowPrivateNetwork: true } });
    await native({ action: "auth", params: { operation: "save", name: "first" } });
    await evaluate("localStorage.setItem('account', 'bob')");
    await native({ action: "auth", params: { operation: "save", name: "second" } });

    const browser = async (args: Record<string, unknown>) => {
      const result = await oasisBrowserTool.execute(args as never, ctxFor());
      expect(result.isError, JSON.stringify(result.content)).not.toBe(true);
      return String(result.content);
    };
    await browser({ action: "launch", options: { allowPrivateNetwork: true } });
    await browser({ action: "auth", options: { operation: "restore", name: "first" } });
    await browser({ action: "auth", options: { operation: "restore", name: "second" } });
    const reopened = await browser({ action: "open", url: `${base}/next`, options: { locale: "fr-FR" } });
    expect(reopened).toContain("launch options (locale)");
    const { getOasisBrowserManager } = await import("../../src/tools/builtin/browser/oasis-managers.js");
    const session = getOasisBrowserManager().get("extended-live", "default")! as any;
    expect(await session.page.evaluate(() => localStorage.getItem("account"))).toBe("bob");
    await session.page.evaluate(() => localStorage.setItem("account", "changed"));
    await browser({ action: "open", url: `${base}/next` });
    expect(await session.page.evaluate(() => localStorage.getItem("account"))).toBe("changed");

    const disabled = await oasisBrowserTool.execute({ action: "server", options: { operation: "disable" } } as never, ctxFor());
    expect(disabled.isError).toBe(true);
    expect(String(disabled.content)).toContain("Close the Oasis session");
  }, 60_000);

  it("exports current HTML, captures responsive layouts, and manages tabs", async () => {
    await writeFile(path.join(cwd, "page.html"), `<!doctype html><title>Local HTML</title>
      <h1>Local HTML</h1><div style="width:1600px;height:30px;background:red">Wide content</div>`);
    await native({ action: "load_html", path: "page.html", sessionId: "default" });
    await native({ action: "export", params: { formats: ["pdf", "png", "html", "sdl", "sdl-json"], directory: "all" } });
    expect(await readFile(path.join(cwd, "all", "page.html"), "utf8")).toContain("Local HTML");

    const capture = await oasisNativeTool.execute({
      action: "capture",
      path: "inline.png",
      params: { inline: true },
    }, ctxFor());
    expect(capture.isError).not.toBe(true);
    expect(typeof capture.content).toBe("object");
    expect((capture.content as any).images[0].mimeType).toBe("image/png");

    await native({ action: "configure", params: { viewport: { width: 800, height: 600 } } });
    const qa = await native({
      action: "visual_qa",
      params: {
        viewports: [{ name: "mobile", width: 390, height: 700 }, { name: "desktop", width: 1000, height: 700 }],
        colorSchemes: ["light", "dark"],
      },
    });
    expect(qa.captures).toHaveLength(4);
    expect(qa.captures[0].issues.length).toBeGreaterThan(0);
    expect(await evaluate("innerWidth")).toBe(800);

    await native({ action: "tabs", params: { operation: "create", tab: "second", html: "<h1>Second tab</h1>" } });
    expect((await native({ action: "html" })).text).toContain("Second tab");
    expect((await native({ action: "html", sessionId: "default" })).text).toContain("Local HTML");
    await native({ action: "tabs", params: { operation: "switch", tab: "default" } });
    expect((await native({ action: "html" })).text).toContain("Local HTML");
    await native({ action: "tabs", params: { operation: "close", tab: "second" } });
    expect((await native({ action: "tabs", params: { operation: "list" } })).tabs).toHaveLength(1);

    await nativeFailure({ action: "open", url: `${base}/`, options: { viewport: { width: 500, height: 500 } } });
    await nativeFailure({ action: "call", method: "Runtime.evaluate", params: { expression: "1" } });
  }, 60_000);

  it("pauses automation during viewer handoff", async () => {
    await native({ action: "load_html", params: { html: "<h1>Handoff</h1>" } });
    const session = getOasisNativeManager().get("extended-live", "default")!;
    session.paused = true;
    expect(await nativeFailure({ action: "eval", params: { expression: "1" } })).toContain("paused");
    expect((await native({ action: "status" })).paused).toBe(true);
    await native({ action: "viewer", params: { operation: "hide" } });
    expect(await evaluate("document.querySelector('h1').textContent")).toBe("Handoff");
  }, 30_000);

  it("terminates canceled sessions and prevents concurrent profile use", async () => {
    await native({
      action: "launch",
      params: { html: "<h1>Profile</h1>" },
      options: { profileDir: "profile" },
    });
    await nativeFailure({
      action: "launch",
      sessionId: "duplicate",
      params: { html: "<h1>Duplicate</h1>" },
      options: { profileDir: "profile" },
    });
    const session = getOasisNativeManager().get("extended-live", "default")! as any;
    const pid = session.child.pid as number;
    const controller = new AbortController();
    const pending = oasisNativeTool.execute({
      action: "eval",
      params: { expression: "while (true) {}" },
    }, ctxFor("extended-live", controller.signal));
    setTimeout(() => controller.abort(), 300);
    const result = await pending;
    expect(result.isError).toBe(true);
    expect(String(result.content)).toContain("aborted");
    await vi.waitFor(() => expect(alive(pid)).toBe(false), { timeout: 5000 });
    expect(getOasisNativeManager().get("extended-live", "default")).toBeUndefined();
  }, 30_000);

  it("rejects unsupported dialog filters and invalid scenario assertions", async () => {
    expect(await nativeFailure({
      action: "launch",
      params: { html: "<h1>Dialogs</h1>" },
      options: { dialog: { accept: true, type: "prompt" } },
    })).toContain("every dialog type");
    expect(getOasisNativeManager().get("extended-live", "default")).toBeUndefined();

    await native({ action: "launch", params: { html: "<h1>Dialogs</h1>" } });
    expect(await nativeFailure({
      action: "dialogs",
      params: { operation: "set", accept: true, type: "prompt" },
    })).toContain("every dialog type");
    expect(await evaluate("confirm('still dismissed')")).toBe(false);

    expect(await nativeFailure({
      action: "scenario",
      params: {
        steps: [
          { action: "load_html", params: { html: "<h1>Changed</h1>" } },
          { action: "assert", params: { count: 0 } },
        ],
      },
    })).toContain("require target");
    expect(await evaluate("document.querySelector('h1').textContent")).toBe("Dialogs");
  }, 30_000);

  it("preserves the current tab when creating another tab is canceled", async () => {
    const slow = createServer(() => {});
    const slowBase = await listen(slow);
    try {
      await native({ action: "launch", params: { html: "<h1>Original tab</h1>" } });
      const original = getOasisNativeManager().get("extended-live", "default")!;
      let received = false;
      slow.on("request", () => { received = true; });
      const controller = new AbortController();
      const pending = oasisNativeTool.execute({
        action: "tabs",
        url: `${slowBase}/`,
        params: { operation: "create", tab: "second" },
        options: { allowPrivateNetwork: true },
      } as never, ctxFor("extended-live", controller.signal));
      await vi.waitFor(() => expect(received).toBe(true), { timeout: 10_000 });
      const started = Date.now();
      controller.abort();
      const result = await pending;
      expect(Date.now() - started).toBeLessThan(10_000);
      expect(result.isError).toBe(true);
      expect(getOasisNativeManager().get("extended-live", "default")).toBe(original);
      expect(original.dead).toBe(false);
      expect(getOasisNativeManager().get("extended-live", "second")).toBeUndefined();
      expect(await evaluate("document.querySelector('h1').textContent")).toBe("Original tab");
    } finally {
      await stop(slow);
    }
  }, 30_000);

  it("reclaims crashed sessions and waits for concurrent closes", async () => {
    const config = getOasisToolConfig();
    const previous = config.maxNativeSessionsPerAgent;
    config.maxNativeSessionsPerAgent = 1;
    try {
      await native({ action: "launch", params: { html: "<h1>First</h1>" } });
      const manager = getOasisNativeManager();
      const first = manager.get("extended-live", "default")! as any;
      first.child.kill("SIGKILL");
      await vi.waitFor(() => expect(first.dead).toBe(true), { timeout: 5000 });
      await native({ action: "launch", sessionId: "replacement", params: { html: "<h1>Replacement</h1>" } });
      expect(manager.get("extended-live", "default")).toBeUndefined();
      await native({ action: "close", sessionId: "replacement" });
    } finally {
      config.maxNativeSessionsPerAgent = previous;
    }

    await native({ action: "launch", url: `${base}/next`, options: { backend: "serve", allowPrivateNetwork: true } });
    const served = getOasisNativeManager().get("extended-live", "default")! as any;
    const pid = served.child.pid as number;
    const firstClose = served.close();
    await served.close();
    expect(served.dead).toBe(true);
    expect(served.child).toBeNull();
    await firstClose;
    await vi.waitFor(() => expect(alive(pid)).toBe(false), { timeout: 5000 });
  }, 30_000);

  it("allows semantic actions to wait longer than the default action timeout", async () => {
    await native({ action: "launch", params: { html: "<button>Wait</button>" } });
    const session = getOasisNativeManager().get("extended-live", "default")! as any;
    const request = vi.spyOn(session, "_request");
    try {
      await session.invoke("act", { operation: "click", target: "BUTTON:Wait", wait: true, timeoutMs: 60_000 });
      expect(request.mock.calls[0]![1]).toBeGreaterThanOrEqual(65_000);
    } finally {
      request.mockRestore();
    }
  }, 30_000);

  it("closes an SDK session after its action timeout", async () => {
    const runtime = await loadOasisRuntime();
    const session = new runtime.SdkOasisSession({
      id: "timeout",
      agentKey: "timeout",
      cwd,
      config: { ...getOasisToolConfig(), actionTimeoutMs: 1500 },
      launchOptions: { html: "<h1>Timeout</h1>" },
    }) as any;
    await session.start();
    const pid = session.child.pid as number;
    await expect(session.invoke("eval", { expression: "new Promise(() => {})" })).rejects.toThrow();
    await session.close();
    await vi.waitFor(() => expect(alive(pid)).toBe(false), { timeout: 5000 });
  }, 30_000);
});

describe.skipIf(!available)("extended Oasis pooled work", () => {
  it("runs ordered batches, isolates storage, and reuses a warm pool", async () => {
    const first = await oasisBatchTool.execute({
      items: [
        { url: `${base}/state` },
        { html: "<title>Second</title><h1>Second item</h1>" },
        { url: `${base}/app` },
      ],
      formats: ["html", "pdf"],
      extract: [{ name: "headings", target: "css:h1" }],
      waits: [],
      options: { allowPrivateNetwork: true, diagnostics: true },
    }, ctxFor());
    expect(first.isError, String(first.content)).not.toBe(true);
    const text = decode(first).text as string;
    const results = JSON.parse(text.slice(text.indexOf("\n") + 1));
    expect(results.map((r: any) => r.index)).toEqual([0, 1, 2]);
    expect(results.every((r: any) => r.ok), text).toBe(true);
    expect(results[1].extracted[0].elements[0].text).toBe("Second item");
    expect(results[2].outputs[0].text).toContain("Rendered application");

    const pools = await poolStats();
    expect(pools).toHaveLength(1);
    const pid = pools[0].pid;

    const second = await oasisBatchTool.execute({
      items: [
        { url: `${base}/state` },
        { html: "<p>Never ready</p>" },
      ],
      formats: ["html"],
      options: { allowPrivateNetwork: true },
    }, ctxFor());
    expect(decode(second).text).toContain("previous=none;cookie=");
    expect((await poolStats())[0].pid).toBe(pid);

    const partial = await oasisBatchTool.execute({
      items: [{ html: "<h1>Ready</h1>" }, { html: "<p>Missing</p>" }],
      waits: [{ selector: "h1", timeoutMs: 300 }],
      extract: [{ target: "css:h1" }],
    }, ctxFor());
    expect(decode(partial)).toMatchObject({ succeeded: 1, failed: 1 });

    await closeOasisToolSessionsForAgent("extended-live");
    await vi.waitFor(() => expect(alive(pid)).toBe(false), { timeout: 5000 });
  }, 60_000);

  it("prints multiple formats and supports the fallback print worker", async () => {
    const multi = await oasisPrintTool.execute({
      html: "<h1>Multi</h1>",
      formats: ["pdf", "png", "html"],
      path: "multi",
      options: { preset: "report", diagnostics: true },
    }, ctxFor());
    expect(multi.isError, String(multi.content)).not.toBe(true);
    expect(await readFile(path.join(cwd, "multi", "page.html"), "utf8")).toContain("Multi");

    const fallback = await oasisPrintTool.execute({
      html: "<h1>Fallback</h1>",
      format: "html",
      options: { pool: false },
    }, ctxFor());
    expect(fallback.isError, String(fallback.content)).not.toBe(true);
    expect(String(fallback.content)).toContain("Fallback");

    const localized = await oasisPrintTool.execute({
      url: `${base}/next`,
      format: "sdl",
      options: { allowPrivateNetwork: true, locale: "fr-FR", timezone: "Europe/Paris" },
    }, ctxFor());
    expect(localized.isError, String(localized.content)).not.toBe(true);
    expect(String(localized.content)).toContain("Next page");
  }, 60_000);

  it("renders web pages only when requested and permitted", async () => {
    const config = getOasisToolConfig();
    const shell = await (await fetch(`${base}/app`)).text();
    let body: any = { kind: "html", content: shell };
    const web = {
      fetch: async () => ({ url: `${base}/app`, statusCode: 200, body, truncated: false }),
    } as unknown as WebRuntime;
    const tool = makeWebTools(web).find((t) => t.name === "web_fetch")!;
    const run = async (render?: string, ctx = ctxFor()) =>
      tool.execute({ url: `${base}/app`, ...(render ? { render } : {}) } as never, ctx);
    try {
      expect(JSON.parse(String((await run()).content)).rendered).toBeUndefined();
      expect((await run("oasis")).isError).toBe(true);
      config.allowPrivateNetwork = true;
      const rendered = JSON.parse(String((await run("auto")).content));
      expect(rendered.rendered).toBe("oasis");
      expect(rendered.body.content).toContain("<h1>Rendered application</h1>");

      const review = ctxFor();
      (review.session as any).getCollaborationMode = () => ({ kind: "review" });
      expect((await run("oasis", review)).isError).toBe(true);
      expect(JSON.parse(String((await run("auto", review)).content)).rendered).toBeUndefined();

      body = { kind: "text", content: "plain text" };
      expect(JSON.parse(String((await run("oasis")).content)).body).toEqual(body);
    } finally {
      config.allowPrivateNetwork = false;
    }
  }, 60_000);

  it("starts the optional official MCP server and reads its scene resource", async () => {
    const tools = new Map(makeOasisMcpTools().map((tool) => [tool.name, tool]));
    const ctx = ctxFor("mcp-live");
    const loaded = await tools.get("mcp__oasis__oasis_load_html")!.execute({
      html: "<!doctype html><title>MCP page</title><h1>Official MCP content</h1>",
    } as never, ctx);
    expect(loaded.isError, JSON.stringify(loaded.content)).not.toBe(true);
    const observed = await tools.get("mcp__oasis__oasis_observe")!.execute({} as never, ctx);
    expect(JSON.stringify(observed.content)).toContain("Official MCP content");
    const scene = await tools.get("mcp__oasis__oasis_scene")!.execute({} as never, ctx);
    expect(scene.isError, JSON.stringify(scene.content)).not.toBe(true);
    expect(JSON.stringify(scene.content)).toContain("Official MCP content");
    const pdf = await tools.get("mcp__oasis__oasis_pdf")!.execute({ outputPath: "mcp.pdf" } as never, ctx);
    expect(pdf.isError, JSON.stringify(pdf.content)).not.toBe(true);
    expect((await readFile(path.join(cwd, "mcp.pdf"))).subarray(0, 5).toString()).toBe("%PDF-");
  }, 60_000);
});

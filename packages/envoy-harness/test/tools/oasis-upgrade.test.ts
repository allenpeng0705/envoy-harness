/* eslint-disable @typescript-eslint/no-explicit-any */
import * as http from "node:http";
import * as net from "node:net";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import * as path from "node:path";
import { PassThrough } from "node:stream";
import { fileURLToPath, pathToFileURL } from "node:url";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { parseMcpArgs } from "../../src/cli/argv-parse-subcommands.js";
import { runExternalOasisMcpServer, type OasisExternalMode } from "../../src/mcp/oasis-external-server.js";
import { localDevelopmentUrl, startOasisLocalProxy } from "../../src/mcp/oasis-local-proxy.js";
import {
  closeOasisMcp,
  makeOasisMcpTools,
  registerOasisMcpTools,
  validateOasisMcpArgs,
} from "../../src/mcp/oasis-mcp.js";
import type { Session } from "../../src/session.js";
import {
  closeAllOasisToolSessions,
  oasisNativeTool,
  resetOasisToolManagersForTests,
} from "../../src/tools/builtin/browser/index.js";
import { getToolExposure } from "../../src/tools/deferred.js";
import type { Tool, ToolContext } from "../../src/tools/types.js";

const here = path.dirname(fileURLToPath(import.meta.url));
let root: string;
let cwd: string;
let cleanups: Array<() => Promise<void> | void>;

function context(id = "first", mode: OasisExternalMode = "workspace-write"): ToolContext {
  return {
    cwd,
    session: { id } as unknown as Session,
    abortSignal: new AbortController().signal,
    sandboxPolicy: {
      mode,
      approval: "on-request",
      backend: "none",
      writableRoots: [cwd],
      networkAccess: true,
      slashTmpWritable: true,
    },
  };
}

async function authStore(agentKey: string, scope: "session" | "workspace" = "session", dir = cwd): Promise<any> {
  const file = path.resolve(here, "../../src/tools/builtin/browser/oasis-runtime/auth-store.mjs");
  const { AuthStore } = await import(pathToFileURL(file).href);
  return new AuthStore({ cwd: dir, agentKey, scope });
}

async function serve(body: string): Promise<{ url: string; hits: () => number }> {
  let count = 0;
  const server = http.createServer((_req, res) => {
    count++;
    res.writeHead(200, { "content-type": "text/html" });
    res.end(`<!doctype html><html><body><h1>${body}</h1></body></html>`);
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  cleanups.push(async () => {
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });
  const address = server.address() as net.AddressInfo;
  return { url: `http://127.0.0.1:${address.port}/`, hits: () => count };
}

function proxyGet(proxy: string, url: string): Promise<{ status: number; body: string }> {
  return new Promise((resolve, reject) => {
    const request = http.request(proxy, { path: url, method: "GET", agent: false }, (response) => {
      let body = "";
      response.setEncoding("utf8");
      response.on("data", (chunk) => { body += chunk; });
      response.on("end", () => resolve({ status: response.statusCode ?? 0, body }));
    });
    request.on("error", reject);
    request.end();
  });
}

function tunnel(proxy: string, target: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const url = new URL(proxy);
    const socket = net.connect(Number(url.port), url.hostname, () => {
      socket.write(`CONNECT ${target} HTTP/1.1\r\nHost: ${target}\r\n\r\n`);
    });
    socket.once("data", (data) => {
      socket.destroy();
      resolve(data.toString().split("\r\n")[0]!);
    });
    socket.once("error", reject);
  });
}

function text(result: { content: unknown }): string {
  return typeof result.content === "string" ? result.content : JSON.stringify(result.content);
}

beforeEach(async () => {
  root = await mkdtemp(path.join(tmpdir(), "oasis-upgrade-"));
  cwd = path.join(root, "workspace");
  await mkdir(cwd);
  cleanups = [];
  vi.stubEnv("ENVOY_OASIS_AUTH_DIR", path.join(root, "auth"));
  resetOasisToolManagersForTests();
});

afterEach(async () => {
  await closeOasisMcp();
  await closeAllOasisToolSessions();
  for (const cleanup of cleanups.reverse()) await cleanup();
  vi.unstubAllEnvs();
  await rm(root, { recursive: true, force: true });
});

describe("shared Oasis logins", () => {
  const state = {
    cookies: [{ name: "sid", value: "secret", domain: "example.com", path: "/" }],
    origins: [],
  };

  it("keeps logins private unless explicitly shared within the same workspace", async () => {
    const first = await authStore("first");
    await first.save("login", state);
    const second = await authStore("second");
    await expect(second.load("login")).rejects.toThrow(/No saved/);

    const shared = await authStore("first", "workspace");
    await shared.save("login", state);
    expect(await second.loadForLaunch("workspace:login")).toEqual(state);

    const other = path.join(root, "other");
    await mkdir(other);
    await expect((await authStore("second", "workspace", other)).load("login")).rejects.toThrow(/No saved/);

    const listed = await oasisNativeTool.execute({ action: "auth", params: { operation: "list" } }, context("second"));
    expect(listed.isError, text(listed)).not.toBe(true);
    expect(text(listed)).toContain("shared");
    expect(text(listed)).not.toContain("secret");

    const deleted = await oasisNativeTool.execute({
      action: "auth",
      params: { operation: "delete", name: "login", scope: "workspace" },
    }, context("second"));
    expect(deleted.isError, text(deleted)).not.toBe(true);
    await expect(second.loadForLaunch("workspace:login")).rejects.toThrow(/No saved/);
    expect(await first.load("login")).toEqual(state);
  });
});

describe("Oasis local development proxy", () => {
  it("allows only explicitly selected loopback servers", async () => {
    const allowed = await serve("allowed");
    const denied = await serve("denied");
    const proxy = await startOasisLocalProxy(["blocked.example"]);
    cleanups.push(() => proxy.close());

    expect((await proxyGet(proxy.url, allowed.url)).status).toBe(403);
    proxy.allow(allowed.url);
    expect(await proxyGet(proxy.url, allowed.url)).toMatchObject({ status: 200 });
    expect((await proxyGet(proxy.url, denied.url)).status).toBe(403);
    expect(denied.hits()).toBe(0);

    for (const url of [
      "http://192.168.1.1/",
      "http://169.254.169.254/",
      "http://[::1]:1/",
      "http://[::ffff:127.0.0.1]/",
      "http://blocked.example/",
    ]) {
      expect((await proxyGet(proxy.url, url)).status, url).toBe(403);
    }
    expect(await tunnel(proxy.url, new URL(allowed.url).host)).toContain("200");
    expect(await tunnel(proxy.url, new URL(denied.url).host)).toContain("403");
    expect(() => proxy.allow("http://192.168.1.1/")).toThrow();
    expect(() => localDevelopmentUrl("http://user:pass@localhost:3000/")).toThrow();
    expect(() => localDevelopmentUrl("file:///tmp/index.html")).toThrow();
  });

  it("opens a selected development server and keeps separate browser sessions", async () => {
    const dev = await serve("Development server page");
    const other = await serve("Other private page");
    const tools = makeOasisMcpTools();
    const ctx = context();
    const run = (name: string, args: unknown, c = ctx) =>
      tools.find((tool) => tool.name === `mcp__oasis__${name}`)!.execute(args as never, c);

    expect((await run("oasis_navigate", { url: dev.url })).isError).toBe(true);
    expect(dev.hits()).toBe(0);
    expect((await run("oasis_navigate", { url: dev.url, allowLocalDevelopment: true }, context("ro", "read-only"))).isError).toBe(true);
    await expect(validateOasisMcpArgs("oasis_navigate", {
      url: "http://192.168.1.2/",
      allowLocalDevelopment: true,
    }, ctx)).rejects.toThrow();

    const initial = await run("oasis_load_html", { html: "<!doctype html><h1>Default browser page</h1>" });
    expect(initial.isError, text(initial)).not.toBe(true);

    const local = await run("oasis_navigate", { url: dev.url, allowLocalDevelopment: true });
    expect(local.isError, text(local)).not.toBe(true);
    const localTabs = await run("oasis_tabs", { action: "list" });
    const localId = /local-tab-\d+/u.exec(text(localTabs))?.[0];
    expect(localId, text(localTabs)).toBeDefined();

    const observed = await run("oasis_observe", { tabId: localId });
    expect(text(observed)).toContain("Development server page");
    const defaultPage = await run("oasis_observe", { tabId: "tab-1" });
    expect(text(defaultPage)).toContain("Default browser page");

    const blocked = await run("oasis_navigate", { url: other.url, tabId: localId });
    expect(blocked.isError).toBe(true);
    expect(other.hits()).toBe(0);
  }, 60_000);
});

describe("Oasis MCP session routing", () => {
  it("keeps unspecified HTML and new tabs in the default session and lists both sessions", async () => {
    const dev = await serve("Local page to preserve");
    const tools = makeOasisMcpTools();
    const ctx = context();
    const run = (name: string, args: unknown = {}, c = ctx) =>
      tools.find((tool) => tool.name === `mcp__oasis__${name}`)!.execute(args as never, c);
    const list = async (c = ctx): Promise<{ activeTabId: string | null; tabs: Array<{ tabId: string; active: boolean; title: string }> }> => {
      const result = await run("oasis_tabs", { action: "list" }, c);
      expect(result.isError, text(result)).not.toBe(true);
      return JSON.parse((result.content as { text: string }).text);
    };

    const local = await run("oasis_navigate", { url: dev.url, allowLocalDevelopment: true });
    expect(local.isError, text(local)).not.toBe(true);
    expect((await list()).tabs.map((tab) => tab.tabId)).toEqual(["local-tab-1"]);

    // An unprefixed ID must never close a local development tab.
    await run("oasis_tabs", { action: "close", tabId: "tab-1" });
    expect(text(await run("oasis_observe", { tabId: "local-tab-1" }))).toContain("Local page to preserve");

    const html = await run("oasis_load_html", { html: "<!doctype html><title>Default HTML</title><h1>Default HTML</h1>" });
    expect(html.isError, text(html)).not.toBe(true);
    expect(text(await run("oasis_observe"))).toContain("Default HTML");
    expect(text(await run("oasis_observe", { tabId: "local-tab-1" }))).toContain("Local page to preserve");

    const localList = await list(context("first", "read-only"));
    expect(localList.activeTabId).toBe("local-tab-1");
    expect(localList.tabs.filter((tab) => tab.active).map((tab) => tab.tabId)).toEqual(["local-tab-1"]);
    expect(localList.tabs.map((tab) => tab.title)).toContain("Default HTML");
    expect(localList.tabs.map((tab) => tab.tabId)).toContain("local-tab-1");

    const blank = await run("oasis_tabs", { action: "new" });
    expect(blank.isError, text(blank)).not.toBe(true);
    const blankId = JSON.parse((blank.content as { text: string }).text).tabId as string;
    expect(blankId).toMatch(/^tab-\d+$/u);
    const defaultList = await list();
    expect(defaultList.activeTabId).toBe(blankId);
    expect(defaultList.tabs.filter((tab) => tab.active).map((tab) => tab.tabId)).toEqual([blankId]);
    expect(defaultList.tabs.map((tab) => tab.tabId)).toContain("local-tab-1");

    const explicit = await run("oasis_load_html", {
      html: "<!doctype html><h1>Explicit local replacement</h1>",
      tabId: "local-tab-1",
    });
    expect(explicit.isError, text(explicit)).not.toBe(true);
    expect(text(await run("oasis_observe", { tabId: "local-tab-1" }))).toContain("Explicit local replacement");

    const based = await run("oasis_load_html", {
      html: "<!doctype html><h1>Local base URL</h1>",
      baseUrl: dev.url,
      tabId: "local-tab-1",
    });
    expect(based.isError, text(based)).not.toBe(true);
    expect(text(await run("oasis_observe"))).toContain("Local base URL");

    const [first, second] = await Promise.all([list(), list()]);
    expect(first).toEqual(second);
  }, 60_000);

  it.each(["oasis_load_html", "oasis_tabs"])("starts the default session for %s after only local browsing", async (name) => {
    const dev = await serve("Only local page");
    const tools = makeOasisMcpTools();
    const ctx = context();
    const run = (tool: string, args: unknown = {}) =>
      tools.find((candidate) => candidate.name === `mcp__oasis__${tool}`)!.execute(args as never, ctx);
    expect((await run("oasis_navigate", { url: dev.url, allowLocalDevelopment: true })).isError).not.toBe(true);
    const result = name === "oasis_load_html"
      ? await run(name, { html: "<!doctype html><h1>Separate HTML</h1>" })
      : await run(name, { action: "new" });
    expect(result.isError, text(result)).not.toBe(true);
    const listed = await run("oasis_tabs", { action: "list" });
    const tabs = JSON.parse((listed.content as { text: string }).text).tabs as Array<{ tabId: string }>;
    expect(tabs.map((tab) => tab.tabId).sort()).toEqual(["local-tab-1", "tab-1"]);
    expect(text(await run("oasis_observe", { tabId: "local-tab-1" }))).toContain("Only local page");
  }, 60_000);
});

describe("Oasis MCP discovery", () => {
  it("defers additional tools only when requested", () => {
    const collect = () => {
      const tools: Tool[] = [];
      registerOasisMcpTools({
        register: (tool) => { tools.push(tool); },
        has: (name) => tools.some((tool) => tool.name === name),
      });
      return tools;
    };
    vi.stubEnv("ENVOY_OASIS_MCP_DEFERRED", "0");
    expect(collect().every((tool) => getToolExposure(tool) === "always")).toBe(true);
    vi.stubEnv("ENVOY_OASIS_MCP_DEFERRED", "1");
    const deferred = collect();
    expect(deferred.length).toBe(makeOasisMcpTools().length);
    expect(deferred.every((tool) => getToolExposure(tool) === "deferred")).toBe(true);
  });
});

describe("Oasis MCP server for other agents", () => {
  async function connect(mode: OasisExternalMode) {
    const input = new PassThrough();
    const output = new PassThrough();
    const pending = new Map<number, (value: any) => void>();
    let buffer = "";
    output.on("data", (chunk) => {
      buffer += String(chunk);
      let index: number;
      while ((index = buffer.indexOf("\n")) >= 0) {
        const message = JSON.parse(buffer.slice(0, index));
        buffer = buffer.slice(index + 1);
        pending.get(message.id)?.(message);
        pending.delete(message.id);
      }
    });
    const done = runExternalOasisMcpServer({ cwd, mode, input, output });
    let id = 0;
    const request = (method: string, params: unknown = {}): Promise<any> =>
      new Promise((resolve) => {
        const current = ++id;
        pending.set(current, resolve);
        input.write(`${JSON.stringify({ jsonrpc: "2.0", id: current, method, params })}\n`);
      });
    cleanups.push(async () => {
      input.end();
      await done;
    });
    return request;
  }

  it("defaults to read-only and exposes only browser tools", async () => {
    expect(parseMcpArgs(["mcp", "--oasis"])).toMatchObject({ oasis: true });
    expect(() => parseMcpArgs(["mcp", "--sandbox", "workspace-write"])).toThrow();
    const request = await connect("read-only");
    expect((await request("tools/list")).error).toBeDefined();
    expect((await request("initialize", { protocolVersion: "2025-03-26" })).result.serverInfo.name).toBe("envoy-oasis");
    const listed = await request("tools/list");
    expect(listed.result.tools.length).toBe(makeOasisMcpTools().length);
    expect(listed.result.tools.every((tool: any) => tool.name.startsWith("oasis_"))).toBe(true);
    const denied = await request("tools/call", {
      name: "oasis_load_html",
      arguments: { html: "<h1>Denied</h1>" },
    });
    expect(denied.result.isError).toBe(true);
    expect((await request("tools/call", { name: "bash", arguments: {} })).error).toBeDefined();
  });

  it("renders pages and enforces network and workspace restrictions", async () => {
    const request = await connect("workspace-write");
    await request("initialize", {});
    const loaded = await request("tools/call", {
      name: "oasis_load_html",
      arguments: { html: "<!doctype html><h1>External agent page</h1>" },
    });
    expect(loaded.result.isError, JSON.stringify(loaded)).toBe(false);
    const observed = await request("tools/call", { name: "oasis_observe", arguments: {} });
    expect(JSON.stringify(observed)).toContain("External agent page");
    const blocked = await request("tools/call", {
      name: "oasis_navigate",
      arguments: { url: "http://127.0.0.1:9/" },
    });
    expect(blocked.result.isError).toBe(true);
    const upload = await request("tools/call", {
      name: "oasis_set_input_files",
      arguments: { target: "input", files: [path.join(root, "outside.txt")] },
    });
    expect(upload.result.isError).toBe(true);
  }, 60_000);
});

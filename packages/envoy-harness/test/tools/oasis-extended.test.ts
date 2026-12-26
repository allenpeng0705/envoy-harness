/* eslint-disable @typescript-eslint/no-explicit-any */
import { mkdir, mkdtemp, readdir, readFile, rm, stat, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import * as path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { closeOasisMcp, makeOasisMcpTools, validateOasisMcpArgs } from "../../src/mcp/oasis-mcp.js";
import { expandSandboxPolicyForDomainTool } from "../../src/permissions/domain-access.js";
import { collaborationModeBlockReason } from "../../src/plan/tool-policy.js";
import type { Session } from "../../src/session.js";
import {
  closeAllOasisToolSessions,
  configureOasisTools,
  oasisBatchTool,
  oasisNativeTool,
  resetOasisToolManagersForTests,
} from "../../src/tools/builtin/browser/index.js";
import { DEFAULT_OASIS_TOOL_CONFIG } from "../../src/tools/builtin/browser/oasis-config.js";
import { getOasisToolConfig } from "../../src/tools/builtin/browser/oasis-managers.js";
import { selectNativeBackend } from "../../src/tools/builtin/browser/oasis-native-extended.js";
import { nativePermissionError, scenarioPermissionError } from "../../src/tools/builtin/browser/oasis-permissions.js";
import { registerDomainBuiltinTools } from "../../src/tools/register-domain-tools.js";
import { ToolRegistry } from "../../src/tools/registry.js";
import type { ToolContext } from "../../src/tools/types.js";
import { isHtmlShell } from "../../src/web/tools.js";

const here = path.dirname(fileURLToPath(import.meta.url));
async function runtime(name: string): Promise<any> {
  const file = path.resolve(here, "../../src/tools/builtin/browser/oasis-runtime", `${name}.mjs`);
  return import(pathToFileURL(file).href);
}

let root: string;
let cwd: string;

function context(mode = "workspace-write", collaboration = "default"): ToolContext {
  return {
    cwd,
    session: {
      id: "extended-unit",
      getCollaborationMode: () => ({ kind: collaboration }),
    } as unknown as Session,
    abortSignal: new AbortController().signal,
    sandboxPolicy: {
      mode: mode as "workspace-write",
      approval: "on-request",
      backend: "none",
      writableRoots: [cwd],
      networkAccess: true,
      slashTmpWritable: true,
    },
  };
}

beforeEach(async () => {
  root = await mkdtemp(path.join(tmpdir(), "oasis-extended-"));
  cwd = path.join(root, "workspace");
  await mkdir(cwd);
  vi.stubEnv("ENVOY_OASIS_AUTH_DIR", path.join(root, "auth"));
  resetOasisToolManagersForTests();
});

afterEach(async () => {
  await closeAllOasisToolSessions();
  await closeOasisMcp();
  configureOasisTools({ nativeBackend: DEFAULT_OASIS_TOOL_CONFIG.nativeBackend ?? "sdk" });
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  await rm(root, { recursive: true, force: true });
});

describe("Oasis backend selection and host configuration", () => {
  it("selects SDK by default and serve for canvas and localization", () => {
    expect(selectNativeBackend({}, "sdk")).toBe("sdk");
    expect(selectNativeBackend({}, "serve")).toBe("serve");
    expect(selectNativeBackend({ backend: "serve" }, "sdk")).toBe("serve");
    expect(selectNativeBackend({ capability: "canvas" }, "sdk")).toBe("serve");
    expect(selectNativeBackend({ locale: "fr-FR" }, "sdk")).toBe("serve");
    expect(selectNativeBackend({ timezone: "Asia/Tokyo" }, "sdk")).toBe("serve");
    expect(selectNativeBackend({}, "serve", true)).toBe("sdk");
    expect(selectNativeBackend({ watchers: [{ target: "BUTTON:Save" }] }, "serve")).toBe("sdk");
  });

  it("rejects conflicting and unknown backend requirements", () => {
    expect(() => selectNativeBackend({ locale: "en-US", watchers: [{}] }, "sdk")).toThrow(/Conflicting/);
    expect(() => selectNativeBackend({ backend: "sdk", capability: "canvas" }, "sdk")).toThrow(/serve/);
    expect(() => selectNativeBackend({ backend: "serve" }, "sdk", true)).toThrow(/sdk/);
    expect(() => selectNativeBackend({ backend: "other" }, "sdk")).toThrow(/backend/);
  });

  it("validates host settings", () => {
    configureOasisTools({ nativeBackend: "serve" });
    expect(selectNativeBackend({})).toBe("serve");
    expect(() => configureOasisTools({ maxTotalNativeSessions: 0 })).toThrow(/positive integer/);
    expect(() => configureOasisTools({ idleSessionTimeoutMs: -1 })).toThrow(/non-negative/);
  });
});

describe("Oasis events and redaction", () => {
  it("redacts credentials while retaining safe cookie metadata", async () => {
    const { sanitize, browserEnvironment } = await runtime("events");
    const cyclic: Record<string, unknown> = {};
    cyclic.self = cyclic;
    const result = sanitize({
      headers: { Authorization: "Bearer abcdef", "set-cookie": "sid=private" },
      url: "https://user:pass@example.com/a?token=secret123&page=2",
      cookies: [{ name: "sid", value: "[redacted]", httpOnly: true }],
      nested: { cookies: [{ name: "sid", value: "private-cookie" }] },
      cyclic,
    });
    const text = JSON.stringify(result);
    for (const secret of ["abcdef", "secret123", "private-cookie", "sid=private"]) {
      expect(text).not.toContain(secret);
    }
    expect(result.cookies[0]).toMatchObject({ name: "sid", value: "[redacted]", httpOnly: true });
    expect(result.url).toContain("page=2");
    expect(result.cyclic.self).toBe("[circular]");

    vi.stubEnv("OASIS_ALLOW_PRIVATE_NETWORK", "1");
    expect(browserEnvironment({ OASIS_ALLOW_PRIVATE_NETWORK: "1" }).OASIS_ALLOW_PRIVATE_NETWORK).toBeUndefined();
  });

  it("bounds events, paginates with cursors, and reports dropped entries", async () => {
    const { EventBuffer } = await runtime("events");
    const buffer = new EventBuffer({ maxEvents: 3, maxBytes: 1000, maxEventBytes: 200 });
    buffer.push("navigate", { url: "https://example.com/" });
    buffer.push("console", { type: "error", text: "first" });
    buffer.push("console", { type: "log", text: "second" });
    buffer.push("response", { status: 500 });
    const first = buffer.read({ cursor: 0, limit: 1 });
    expect(first.dropped).toBe(true);
    expect(first.events.map((e: any) => e.data.text)).toEqual(["first"]);
    expect(first.hasMore).toBe(true);
    const rest = buffer.read({ cursor: first.cursor, types: ["response"] });
    expect(rest.events).toHaveLength(1);
    expect(rest.hasMore).toBe(false);
    expect(buffer.read({ types: ["console"], level: "error" }).events).toHaveLength(1);
    expect(buffer.summary()).toMatchObject({ consoleErrors: 1, httpErrors: 1 });
    expect(buffer.summary()).toBeNull();
    const large = buffer.push("console", { text: "x".repeat(1000) });
    expect(large.data.truncated).toBe(true);
    expect(buffer.events.length).toBeLessThanOrEqual(3);
    expect(buffer.bytes).toBeLessThanOrEqual(1000);
  });

  it("coalesces repeated scene changes and waits for events", async () => {
    const { EventBuffer } = await runtime("events");
    const buffer = new EventBuffer();
    buffer.push("changed", { revision: "a" });
    buffer.push("changed", { revision: "b" });
    expect(buffer.read().events).toHaveLength(1);
    const waiting = buffer.wait((e: any) => e.type === "download", { timeoutMs: 1000 });
    buffer.push("download", { name: "file.txt" });
    await expect(waiting).resolves.toMatchObject({ type: "download" });
    await expect(buffer.wait(() => false, { timeoutMs: 10 })).rejects.toThrow(/Timed out/);
  });

  it("preserves coalescing when forwarding events from a child process", async () => {
    const { EventBuffer } = await runtime("events");
    const parent = new EventBuffer({ maxEvents: 3 });
    const child = new EventBuffer();
    child.listeners.add((event: any) => parent.append(event));
    child.push("pageerror", { message: "important" });
    const now = vi.spyOn(Date, "now").mockReturnValue(1000);
    for (let i = 0; i < 10; i++) child.push("changed", { revision: String(i) });
    now.mockRestore();
    const events = parent.read().events;
    expect(events.map((e: any) => e.type)).toEqual(["pageerror", "changed"]);
    expect(events[1].data.revision).toBe("9");
    expect(parent.bytes).toBe(parent.events.reduce((sum: number, e: any) => sum + e.size, 0));
  });
});

describe("Oasis network rules", () => {
  it("applies mandatory restrictions before agent rules", async () => {
    const { NetworkController, prepareNetworkRules } = await runtime("network-rules");
    const rules = await prepareNetworkRules([
      { id: "private", url: "http://127.0.0.1/*", action: "fulfill", body: "mock" },
      { id: "blocked", contains: "blocked.example", action: "allow" },
      { id: "api", contains: "/api", method: "POST", action: "fulfill", status: 201, body: { ok: true } },
      { id: "deny", contains: "/ads", action: "deny" },
    ], { cwd });
    const controller = new NetworkController({ blockedHostnames: ["blocked.example"], rules });
    expect(controller.decide({ url: "http://127.0.0.1/a" })).toMatchObject({ action: "deny" });
    expect(controller.decide({ url: "https://blocked.example/" })).toMatchObject({ action: "deny" });
    expect(controller.decide({ url: "https://example.com/", resolvedAddresses: ["10.0.0.1"] })).toMatchObject({ action: "deny" });
    expect(controller.decide({ url: "file:///etc/passwd" })).toMatchObject({ action: "deny" });
    const mocked = controller.decide({ url: "https://example.com/api", method: "POST" });
    expect(mocked).toMatchObject({ action: "fulfill", status: 201 });
    expect(mocked.body.toString()).toBe('{"ok":true}');
    expect(controller.decide({ url: "https://example.com/api", method: "GET" })).toBe("allow");
    expect(controller.decide({ url: "https://example.com/ads" })).toMatchObject({ action: "deny" });
    controller.set([]);
    expect(controller.decide({ url: "https://example.com/ads" })).toBe("allow");
    expect(controller.decide({ url: "http://127.0.0.1/" })).toMatchObject({ action: "deny" });
  });

  it("scopes headers to an exact origin and hides them when listing", async () => {
    const { NetworkController, prepareNetworkRules } = await runtime("network-rules");
    const rules = await prepareNetworkRules([
      { action: "headers", origin: "https://example.com", headers: { Authorization: "Bearer private" } },
    ], { cwd });
    const controller = new NetworkController({ rules });
    expect(controller.decide({ url: "https://example.com/a" })).toEqual({
      action: "allow",
      headers: { Authorization: "Bearer private" },
    });
    expect(controller.decide({ url: "https://other.example.com/a" })).toBe("allow");
    expect(controller.decide({ url: "http://example.com/a" })).toBe("allow");
    expect(JSON.stringify(controller.list())).not.toContain("private");
    await expect(prepareNetworkRules([{ action: "headers", contains: "/a", headers: { A: "b" } }], { cwd }))
      .rejects.toThrow(/origin/);
    await expect(prepareNetworkRules([
      { action: "headers", origin: "https://example.com", headers: { A: "b\r\nC: d" } },
    ], { cwd })).rejects.toThrow(/invalid value/);
  });
});

describe("Oasis watchers and workspace files", () => {
  it("sets bounded defaults and validates watcher definitions", async () => {
    const { prepareWatchers } = await runtime("watchers");
    const [record, click] = await prepareWatchers([
      { id: "record", target: "css:#receipt" },
      { id: "close", target: { kind: "MODAL", name: "Newsletter" }, do: { action: "click", within: "BUTTON:Close" }, lifetime: "page" },
    ], { cwd });
    expect(record).toMatchObject({ on: "appear", maxRuns: 20, lifetime: "session", do: { action: "record" } });
    expect(click).toMatchObject({ maxRuns: 1, lifetime: "page" });
    await expect(prepareWatchers(Array.from({ length: 21 }, () => ({ target: "css:p" })), { cwd }))
      .rejects.toThrow(/20/);
    await expect(prepareWatchers([{ target: "css:p", do: { action: "eval" } }], { cwd }))
      .rejects.toThrow(/unsupported/);
    await expect(prepareWatchers([{ target: "css:p", on: "disappear", do: { action: "click" } }], { cwd }))
      .rejects.toThrow(/disappear/);
  });

  it("rejects uploads and mock files outside the workspace, including symlinks", async () => {
    const { prepareWatchers } = await runtime("watchers");
    const { prepareNetworkRules } = await runtime("network-rules");
    const outside = path.join(root, "outside.txt");
    await writeFile(outside, "outside");
    await writeFile(path.join(cwd, "inside.txt"), "inside");
    if (process.platform !== "win32") await symlink(outside, path.join(cwd, "link.txt"));
    const files = ["../outside.txt", ...(process.platform === "win32" ? [] : ["link.txt"])];
    for (const file of files) {
      await expect(prepareWatchers([
        { target: "css:input", do: { action: "upload", files: [file] } },
      ], { cwd })).rejects.toThrow();
      await expect(prepareNetworkRules([
        { action: "fulfill", contains: "/mock", bodyPath: file },
      ], { cwd })).rejects.toThrow();
      await expect(validateOasisMcpArgs("oasis_set_input_files", { handle: "@e1", files: [file] }, context()))
        .rejects.toThrow();
    }
    const ok = await prepareWatchers([
      { target: "css:input", do: { action: "upload", files: ["inside.txt"] } },
    ], { cwd });
    expect(path.isAbsolute(ok[0].do.files[0])).toBe(true);
  });

  it("builds PDF presets with explicit options taking precedence", async () => {
    const { buildPdfOptions, timelineOptions } = await runtime("pdf-options");
    expect(buildPdfOptions({ preset: "report", mediaType: "screen", paperFormat: "a4" }))
      .toMatchObject({ mediaType: "screen", layoutMode: "paged", format: "A4" });
    expect(buildPdfOptions({ preset: "scroll" })).toMatchObject({ layoutMode: "continuous" });
    expect(timelineOptions({ preset: "deck" })).toEqual({ frames: 8 });
    expect(timelineOptions({ preset: "deck", frames: 3, intervalMs: 100 })).toEqual({ frames: 3, intervalMs: 100 });
    expect(() => buildPdfOptions({ preset: "unknown" })).toThrow(/preset/);
    expect(() => timelineOptions({ frames: 121 })).toThrow(/frames/);
  });
});

describe("Oasis authentication storage", () => {
  const state = {
    cookies: [{ name: "sid", value: "private-session", domain: "example.com", path: "/", httpOnly: true }],
    origins: [{ origin: "https://example.com", localStorage: [{ name: "user", value: "alice" }] }],
  };

  it("stores private files scoped to the workspace and agent", async () => {
    const { AuthStore } = await runtime("auth-store");
    const store = new AuthStore({ cwd, agentKey: "one" });
    const saved = await store.save("login", state);
    expect(JSON.stringify(saved)).not.toContain("private-session");
    expect(await store.load("login")).toEqual(state);
    expect(await readdir(cwd)).toEqual([]);
    await expect(new AuthStore({ cwd, agentKey: "two" }).load("login")).rejects.toThrow(/No saved/);
    await expect(new AuthStore({ cwd: root, agentKey: "one" }).load("login")).rejects.toThrow(/No saved/);
    await expect(store.save("../escape", state)).rejects.toThrow(/auth name/);
    if (process.platform !== "win32") {
      const dir = await store.directory();
      expect((await stat(dir)).mode & 0o777).toBe(0o700);
      expect((await stat(path.join(dir, "login.json"))).mode & 0o777).toBe(0o600);
    }
    await store.delete("login");
    expect(await store.list()).toEqual([]);
  });

  it("removes expired authentication", async () => {
    const { AuthStore } = await runtime("auth-store");
    const store = new AuthStore({ cwd, agentKey: "one" });
    await store.save("login", state, 1);
    const file = path.join(await store.directory(), "login.json");
    const record = JSON.parse(await readFile(file, "utf8"));
    record.expiresAt = Date.now() - 1;
    await writeFile(file, JSON.stringify(record));
    await expect(store.load("login")).rejects.toThrow(/expired/);
    expect(await store.list()).toEqual([]);
  });
});

describe("Oasis permissions and optional MCP", () => {
  it("blocks mutations in read-only mode and all browser tools in review mode", async () => {
    const readOnly = context("read-only");
    expect(nativePermissionError(readOnly, "events", {})).toBeUndefined();
    expect(nativePermissionError(readOnly, "act", { operation: "extract" })).toBeUndefined();
    expect(nativePermissionError(readOnly, "act", { operation: "click" })).toMatch(/read-only/);
    expect(nativePermissionError(readOnly, "dialogs", { accept: true })).toMatch(/read-only/);
    expect(nativePermissionError(readOnly, "dialogs", {})).toBeUndefined();
    expect(nativePermissionError(readOnly, "auth", { operation: "save", name: "x" })).toMatch(/read-only/);
    expect(nativePermissionError(readOnly, "scenario", {
      steps: [{ action: "call", method: "Oasis.clickHandle", params: {} }],
    })).toMatch(/read-only/);
    expect(scenarioPermissionError(readOnly, "call", {}, "Oasis.clickHandle")).toMatch(/read-only/);

    for (const name of ["oasis_native", "oasis_batch", "mcp__oasis__oasis_navigate", "mcp__oasis__oasis_scene"]) {
      expect(collaborationModeBlockReason("review", name)).toMatch(/review/);
    }
    const review = context("workspace-write", "review");
    expect((await oasisNativeTool.execute({ action: "load_html", params: { html: "<p>x</p>" } }, review)).isError).toBe(true);
    const batch = await oasisBatchTool.execute({ items: [{ html: "<p>x</p>" }], formats: ["png"], directory: "out" }, review);
    expect(batch.isError).toBe(true);
    expect(await readdir(cwd)).toEqual([]);
    const mcp = makeOasisMcpTools().find((tool) => tool.name === "mcp__oasis__oasis_observe")!;
    expect((await mcp.execute({} as never, review)).isError).toBe(true);
  });

  it("registers official MCP tools only when enabled", () => {
    vi.stubEnv("ENVOY_OASIS_MCP", "0");
    const disabled = new ToolRegistry();
    registerDomainBuiltinTools(disabled, { browser: true });
    expect(disabled.has("oasis_batch")).toBe(true);
    expect(disabled.has("mcp__oasis__oasis_navigate")).toBe(false);

    vi.stubEnv("ENVOY_OASIS_MCP", "1");
    const enabled = new ToolRegistry();
    registerDomainBuiltinTools(enabled, { browser: true });
    registerDomainBuiltinTools(enabled, { browser: true });
    expect(enabled.has("mcp__oasis__oasis_navigate")).toBe(true);
    expect(enabled.has("mcp__oasis__oasis_scene")).toBe(true);
    expect(makeOasisMcpTools()).toHaveLength(25);
    const policy = { ...context().sandboxPolicy!, networkAccess: false };
    expect(expandSandboxPolicyForDomainTool(policy, "mcp__oasis__oasis_navigate", cwd).networkAccess).toBe(true);
  });

  it("validates official MCP arguments", async () => {
    const ctx = context();
    await expect(validateOasisMcpArgs("oasis_navigate", { url: "http://127.0.0.1/" }, ctx)).rejects.toThrow();
    await expect(validateOasisMcpArgs("oasis_pdf", { outputPath: "../outside.pdf" }, ctx)).rejects.toThrow();
    await expect(validateOasisMcpArgs("oasis_cookies", { action: "export_storage_state" }, ctx)).rejects.toThrow(/auth/);
    await expect(validateOasisMcpArgs("oasis_configure", { extraHeaders: { A: "b" } }, ctx)).rejects.toThrow(/Global headers/);
    const result = await validateOasisMcpArgs("oasis_screenshot", { outputPath: "shots/a.png" }, ctx);
    expect(path.basename(String(result.outputPath))).toBe("a.png");
    expect(getOasisToolConfig().allowPrivateNetwork).toBe(false);
  });

  it("detects JavaScript application shells", () => {
    expect(isHtmlShell('<html><head><title>App</title></head><body><div id="root"></div><script src="/app.js"></script></body></html>')).toBe(true);
    expect(isHtmlShell(`<html><body><p>${"content ".repeat(100)}</p><script src="/app.js"></script></body></html>`)).toBe(false);
    expect(isHtmlShell("<html><body><p>Static page</p></body></html>")).toBe(false);
  });
});

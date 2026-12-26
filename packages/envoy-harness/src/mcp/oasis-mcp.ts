import { spawn } from "node:child_process";
import { createRequire } from "node:module";
import * as path from "node:path";
import { z } from "zod";

import { requireBrowserAccess } from "../tools/builtin/browser/gate.js";
import { getOasisToolConfig } from "../tools/builtin/browser/oasis-managers.js";
import {
  collaborationKind,
  isOasisReadOnly,
} from "../tools/builtin/browser/oasis-permissions.js";
import { loadOasisRuntime } from "../tools/builtin/browser/oasis-runtime-loader.js";
import { asRecord } from "../tools/builtin/browser/oasis-tool-support.js";
import { multimodalToolOutput } from "../tools/contract.js";
import { withExposure } from "../tools/deferred.js";
import type { Tool, ToolContext, ToolResult } from "../tools/types.js";
import { mcpResultToMultimodal } from "./bridge.js";
import { OASIS_MCP_CATALOG } from "./oasis-mcp-catalog.js";
import { localDevelopmentUrl, startOasisLocalProxy, type OasisLocalProxy } from "./oasis-local-proxy.js";
import { DefaultMcpClientRegistry } from "./registry.js";
import { makeMcpResourceTools } from "./resources.js";
import { jsonSchemaToZod, StdioMcpClient } from "./stdio-client.js";

export const OASIS_MCP_SERVER_NAME = "oasis";

interface Entry {
  agentKey: string;
  cwd: string;
  client: Promise<StdioMcpClient>;
  queue: Promise<void>;
  proxy?: OasisLocalProxy;
  local: boolean;
  peer?: Entry;
  closed?: boolean;
}

const entries = new Map<string, Entry>();

const READ_ONLY = new Set([
  "oasis_observe", "oasis_diff", "oasis_find", "oasis_frames",
  "oasis_console", "oasis_network", "oasis_scene",
]);

export function isOasisMcpEnabled(): boolean {
  return process.env.ENVOY_OASIS_MCP === "1";
}

function installedOasisBinary(): string {
  const require = createRequire(import.meta.url);
  const packagePath = require.resolve("@oasiswww/browser/package.json");
  const pkg = require(packagePath) as { bin: string | { oasis: string } };
  const bin = typeof pkg.bin === "string" ? pkg.bin : pkg.bin.oasis;
  return path.resolve(path.dirname(packagePath), bin);
}

async function startClient(cwd: string, onExit: () => void, proxy?: OasisLocalProxy): Promise<StdioMcpClient> {
  const config = getOasisToolConfig();
  const args = [installedOasisBinary(), "mcp"];
  if (proxy) {
    args.push("--allow-private-network", `--proxy=${proxy.url}`);
  } else if (config.allowPrivateNetwork) {
    args.push("--allow-private-network");
  }
  const env: NodeJS.ProcessEnv = { ...process.env, NODE_NO_WARNINGS: "1" };
  delete env.OASIS_ALLOW_PRIVATE_NETWORK;
  const child = spawn(process.execPath, args, {
    cwd,
    env,
    stdio: ["pipe", "pipe", "pipe"],
  });
  child.stderr?.resume();
  child.stdin?.on("error", () => {});
  child.once("exit", onExit);
  if (!child.stdin || !child.stdout) throw new Error("Oasis MCP process has no stdio pipes");
  const client = new StdioMcpClient({
    serverName: OASIS_MCP_SERVER_NAME,
    requestTimeoutMs: 60_000,
    process: {
      stdin: child.stdin,
      stdout: child.stdout,
      kill(signal?: string) {
        child.kill(signal as NodeJS.Signals | undefined);
      },
    },
  });
  let onStartupExit: (() => void) | undefined;
  try {
    await new Promise<void>((resolve, reject) => {
      onStartupExit = () => reject(new Error("Oasis MCP process exited during startup"));
      child.once("error", reject);
      child.once("exit", onStartupExit);
      client.connect().then(resolve, reject);
    });
    return client;
  } catch (error) {
    child.kill();
    throw error;
  } finally {
    if (onStartupExit) child.off("exit", onStartupExit);
  }
}

function forgetEntry(entry: Entry): void {
  const peer = entry.peer;
  if (entries.get(entry.agentKey) === entry) {
    if (peer && !peer.closed) entries.set(entry.agentKey, peer);
    else entries.delete(entry.agentKey);
  }
  if (peer && peer.peer === entry) delete peer.peer;
  delete entry.peer;
  entry.closed = true;
}

function entryFor(ctx: ToolContext, local?: boolean): Entry {
  const key = ctx.session.id;
  const existing = entries.get(key);
  if (existing) {
    if (path.resolve(existing.cwd) !== path.resolve(ctx.cwd)) {
      throw new Error("The Oasis MCP session belongs to a different workspace.");
    }
    if (local === undefined || existing.local === local) return existing;
    if (existing.peer && !existing.peer.closed) {
      entries.set(key, existing.peer);
      return existing.peer;
    }
  }
  const onExit = (): void => {
    forgetEntry(entry);
    void entry.client.then((client) => client.close()).catch(() => undefined);
    void entry.proxy?.close();
  };
  const config = getOasisToolConfig();
  // Use Oasis directly for ordinary browsing: the current Oasis release fails
  // HTTPS requests through an HTTP proxy. Local development sessions use the
  // filtering proxy to restrict access to selected loopback servers.
  const client = !local || config.allowPrivateNetwork
    ? startClient(ctx.cwd, onExit)
    : startOasisLocalProxy(config.blockedHostnames).then((proxy) => {
        entry.proxy = proxy;
        return startClient(ctx.cwd, onExit, proxy);
      });
  const entry: Entry = {
    agentKey: key,
    cwd: ctx.cwd,
    client,
    queue: Promise.resolve(),
    local: local === true && !config.allowPrivateNetwork,
  };
  if (existing) {
    entry.peer = existing;
    existing.peer = entry;
  }
  entries.set(key, entry);
  entry.client.catch(() => {
    forgetEntry(entry);
    void entry.proxy?.close();
  });
  return entry;
}

async function closeEntry(entry: Entry): Promise<void> {
  forgetEntry(entry);
  try {
    const client = await entry.client.catch(() => undefined);
    await client?.close();
  } finally {
    await entry.proxy?.close();
  }
}

export async function closeOasisMcp(agentKey?: string): Promise<void> {
  const selected = new Set<Entry>();
  for (const entry of entries.values()) {
    if (agentKey !== undefined && entry.agentKey !== agentKey) continue;
    selected.add(entry);
    if (entry.peer) selected.add(entry.peer);
  }
  await Promise.allSettled([...selected].map(closeEntry));
}

const LOCAL_DEVELOPMENT_TOOLS = new Set(["oasis_navigate", "oasis_load_html", "oasis_tabs"]);

function localGrant(name: string, input: unknown, normalize: (value: string) => string): string | undefined {
  const args = asRecord(input);
  const requested = args.allowLocalDevelopment;
  if (requested === undefined || requested === false) return undefined;
  if (requested !== true) throw new Error("allowLocalDevelopment must be a boolean");
  if (!LOCAL_DEVELOPMENT_TOOLS.has(name)) {
    throw new Error(`${name} does not support allowLocalDevelopment`);
  }
  if (name === "oasis_tabs" && args.action !== "new") {
    throw new Error('allowLocalDevelopment requires oasis_tabs action "new"');
  }
  const target = name === "oasis_load_html" ? args.baseUrl : args.url;
  if (typeof target !== "string" || !target.trim()) {
    throw new Error("allowLocalDevelopment requires a local development URL");
  }
  return localDevelopmentUrl(normalize(target)).href;
}

function sameLocalOrigin(a: string, b: string): boolean {
  try {
    return localDevelopmentUrl(a).origin === localDevelopmentUrl(b).origin;
  } catch {
    return false;
  }
}

export async function validateOasisMcpArgs(
  name: string,
  input: unknown,
  ctx: ToolContext,
): Promise<Record<string, unknown>> {
  const runtime = await loadOasisRuntime();
  const config = getOasisToolConfig();
  const args = { ...asRecord(input) };
  const grant = localGrant(name, args, runtime.util.normalizeNavigableUrl);
  delete args.allowLocalDevelopment;
  const active = entries.get(ctx.session.id);
  const existing = active?.local ? active : active?.peer?.local ? active.peer : undefined;
  const checkUrl = (value: unknown): string => {
    if (typeof value !== "string") throw new Error("Oasis MCP URL must be a string");
    const url = runtime.util.normalizeNavigableUrl(value);
    const policy = {
      blockedHostnames: config.blockedHostnames,
    };
    const verdict = runtime.createOasisRequestPolicy({
      ...policy,
      allowPrivateNetwork: config.allowPrivateNetwork,
    })({ url });
    if (verdict === "allow") return url;
    if ((grant !== undefined && sameLocalOrigin(url, grant)) || existing?.proxy?.allows(url)) {
      const localVerdict = runtime.createOasisRequestPolicy({
        ...policy,
        allowPrivateNetwork: true,
      })({ url });
      if (localVerdict === "allow") return url;
    }
    const reason = typeof verdict === "object" ? verdict.reason : "URL blocked by policy";
    if (LOCAL_DEVELOPMENT_TOOLS.has(name) && reason.startsWith("private host refused")) {
      throw new Error(`${reason}. For a trusted localhost development server, set allowLocalDevelopment to true.`);
    }
    throw new Error(reason);
  };
  if (args.url !== undefined) args.url = checkUrl(args.url);
  if (args.baseUrl !== undefined) args.baseUrl = checkUrl(args.baseUrl);
  if (name === "oasis_set_input_files") {
    if (!Array.isArray(args.files)) throw new Error("oasis_set_input_files requires files");
    const files: string[] = [];
    for (const file of args.files) {
      if (typeof file !== "string") throw new Error("upload files must be paths");
      files.push(await runtime.util.resolveWorkspacePath(file, ctx.cwd, {
        allowOutside: config.allowOutsideWorkspace,
        mustExist: true,
        label: "MCP upload file",
      }));
    }
    args.files = files;
  }
  if (args.outputPath !== undefined) {
    if (typeof args.outputPath !== "string") throw new Error("outputPath must be a string");
    args.outputPath = await runtime.util.resolveWorkspacePath(args.outputPath, ctx.cwd, {
      allowOutside: config.allowOutsideWorkspace,
      ensureParent: true,
      label: "MCP output path",
    });
  }
  if (name === "oasis_cookies") {
    if (args.action === "export_storage_state" || args.action === "import_storage_state") {
      throw new Error('Use oasis_native action "auth" to save or restore portable authentication outside the workspace.');
    }
    if (args.cookies !== undefined) args.cookies = runtime.ext.validateCookies(args.cookies);
    if (Array.isArray(args.urls)) args.urls = args.urls.map(checkUrl);
  }
  if (name === "oasis_configure" && args.extraHeaders !== undefined) {
    throw new Error('Global headers are disabled for Oasis MCP. Use oasis_native action "network" to add origin-scoped headers.');
  }
  return args;
}

function redactCookieResult(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(redactCookieResult);
  if (!value || typeof value !== "object") return value;
  const out: Record<string, unknown> = {};
  for (const [key, item] of Object.entries(value as Record<string, unknown>)) {
    out[key] = key === "value" ? "[redacted]" : redactCookieResult(item);
  }
  return out;
}

async function listCombinedTabs(active: Entry, peer: Entry, ctx: ToolContext): Promise<ToolResult> {
  const sessions = [active, peer].sort((a, b) => Number(a.local) - Number(b.local));
  // Reserve both queues before waiting so concurrent listings cannot deadlock.
  const releases: Array<() => void> = [];
  const previous = sessions.map((entry) => {
    const pending = entry.queue;
    entry.queue = new Promise<void>((resolve) => { releases.push(resolve); });
    return pending;
  });
  const abort = () => {
    for (const entry of sessions) void closeEntry(entry).catch(() => undefined);
  };
  try {
    await Promise.all(previous);
    if (ctx.abortSignal?.aborted) throw new Error("Oasis MCP operation was aborted");
    ctx.abortSignal?.addEventListener("abort", abort, { once: true });
    const runtime = await loadOasisRuntime();
    // Hold both queues until every request finishes, including when one fails.
    const settled = await Promise.allSettled(sessions.map(async (entry) => {
      const client = await entry.client;
      return client.callTool("oasis_tabs", { action: "list" });
    }));
    if (ctx.abortSignal?.aborted) throw new Error("Oasis MCP operation was aborted");
    const results = settled.map((result) => {
      if (result.status === "rejected") throw result.reason;
      return result.value;
    });
    const failed = results.find((result) => result.isError);
    if (failed) {
      return {
        content: mcpResultToMultimodal({
          ...failed,
          content: failed.content.map((block) =>
            (block.type === "text" || (block.type === "resource" && typeof block.text === "string"))
              ? { ...block, text: String(runtime.ext.sanitize(block.text)) }
              : block),
        }),
        isError: true,
        meta: { mcp: { server: OASIS_MCP_SERVER_NAME, tool: "oasis_tabs" } },
      };
    }
    const current = entries.get(ctx.session.id) ?? active;
    let activeTabId: string | null = null;
    const tabs: Record<string, unknown>[] = [];
    for (const [index, entry] of sessions.entries()) {
      const text = mcpResultToMultimodal(results[index]!).text;
      let parsed: Record<string, unknown>;
      try {
        parsed = asRecord(JSON.parse(text));
      } catch {
        throw new Error("Oasis returned an unreadable tab list.");
      }
      if (!Array.isArray(parsed.tabs)) throw new Error("Oasis returned an unreadable tab list.");
      const identify = (id: string): string => entry.local ? `local-${id}` : id;
      if (entry === current && typeof parsed.activeTabId === "string") {
        activeTabId = identify(parsed.activeTabId);
      }
      for (const value of parsed.tabs) {
        const tab = asRecord(value);
        if (typeof tab.tabId !== "string") throw new Error("Oasis returned an unreadable tab list.");
        tabs.push({
          ...tab,
          tabId: identify(tab.tabId),
          active: entry === current && tab.active === true,
        });
      }
    }
    return {
      content: {
        text: String(runtime.ext.sanitize(JSON.stringify({ activeTabId, tabs }, null, 2))),
        images: [],
      },
      meta: { mcp: { server: OASIS_MCP_SERVER_NAME, tool: "oasis_tabs" } },
    };
  } finally {
    ctx.abortSignal?.removeEventListener("abort", abort);
    for (const release of releases) release();
  }
}

async function executeManaged(name: string, input: unknown, ctx: ToolContext): Promise<ToolResult> {
  const denied = requireBrowserAccess(ctx);
  if (denied) return denied;
  try {
    if (collaborationKind(ctx) === "review") {
      throw new Error(`blocked by collaboration mode (review): ${name} is not allowed`);
    }
    const args = name === "oasis_scene" ? {} : await validateOasisMcpArgs(name, input, ctx);
    if (isOasisReadOnly(ctx)) {
      const readOnly =
        (READ_ONLY.has(name) && args.clear !== true) ||
        (name === "oasis_cookies" && args.action === "get") ||
        (name === "oasis_tabs" && args.action === "list");
      if (!readOnly) throw new Error(`${name} is blocked in read-only mode`);
    }
    if (ctx.abortSignal?.aborted) throw new Error("Oasis MCP operation was aborted");
    const runtimeBefore = await loadOasisRuntime();
    const grant = name === "oasis_scene"
      ? undefined
      : localGrant(name, input, runtimeBefore.util.normalizeNavigableUrl);
    const active = entries.get(ctx.session.id);
    const localEntry = active?.local ? active : active?.peer?.local ? active.peer : undefined;
    if (name === "oasis_tabs" && args.action === "list" && active?.peer && !active.peer.closed) {
      entryFor(ctx); // Verify that the existing sessions belong to this workspace.
      return await listCombinedTabs(active, active.peer, ctx);
    }
    let selectLocal: boolean | undefined;
    if (!getOasisToolConfig().allowPrivateNetwork) {
      const target = name === "oasis_load_html" ? args.baseUrl : args.url;
      if (grant !== undefined) {
        selectLocal = true;
      } else if (
        (name === "oasis_navigate" || name === "oasis_load_html" || (name === "oasis_tabs" && args.action === "new")) &&
        typeof target === "string"
      ) {
        if (localEntry?.proxy?.allows(target)) selectLocal = true;
        else if (active?.local) selectLocal = false;
      } else if (
        active?.local &&
        (name === "oasis_load_html" || (name === "oasis_tabs" && args.action === "new"))
      ) {
        // Pages without a URL use the default session unless a tab is named.
        selectLocal = false;
      }
      if (typeof args.tabId === "string") {
        if (args.tabId.startsWith("local-")) {
          if (selectLocal === false && typeof target === "string") throw new Error("This local tab cannot open a public website through the local development connection. Open the website in a new tab.");
          selectLocal = true;
          args.tabId = args.tabId.slice("local-".length);
        } else if (selectLocal === true && active && !active.local && args.tabId) {
          throw new Error("Open the local development server in a new tab with oasis_tabs, or omit tabId.");
        } else if (selectLocal === undefined && active?.local) {
          // Unprefixed IDs belong to the default session, even when only the
          // local development session has been started.
          selectLocal = false;
        } else if (selectLocal === true && active?.local) {
          throw new Error(`Unknown local tabId "${args.tabId}". Use the local tab ID returned by the local development session.`);
        }
      }
    }
    const entry = entryFor(ctx, selectLocal);
    const previous = entry.queue;
    let release!: () => void;
    entry.queue = new Promise<void>((resolve) => { release = resolve; });
    await previous;
    const abort = () => { void closeEntry(entry).catch(() => undefined); };
    try {
      if (ctx.abortSignal?.aborted) throw new Error("Oasis MCP operation was aborted");
      ctx.abortSignal?.addEventListener("abort", abort, { once: true });
      const client = await entry.client;
      const runtime = await loadOasisRuntime();
      if (name !== "oasis_scene") {
        const grant = localGrant(name, input, runtime.util.normalizeNavigableUrl);
        if (grant !== undefined && !getOasisToolConfig().allowPrivateNetwork) {
          if (!entry.proxy) throw new Error("Local development access is unavailable in this Oasis MCP session.");
          entry.proxy.allow(grant);
        }
      }
      if (name === "oasis_scene") {
        const registry = new DefaultMcpClientRegistry();
        registry.register(client);
        const reader = makeMcpResourceTools(registry).find((tool) => tool.name === "read_mcp_resource")!;
        const result = await reader.execute({
          server: OASIS_MCP_SERVER_NAME,
          uri: "oasis://scene/current",
        }, ctx);
        return {
          content: { text: String(runtime.ext.sanitize(String(result.content))), images: [] },
          ...(result.isError ? { isError: true } : {}),
        };
      }
      const result = await client.callTool(name, args);
      const content = result.content.map((block) => {
        if (block.type !== "text" && !(block.type === "resource" && typeof block.text === "string")) return block;
        let text = String(block.text ?? "");
        if (name === "oasis_cookies") {
          try {
            text = JSON.stringify(redactCookieResult(JSON.parse(text)));
          } catch {
            // Avoid returning an unrecognized cookie response containing credentials.
            if (args.action === "get") text = "[Cookie response omitted because it could not be redacted.]";
          }
        }
        if (entry.local) {
          text = text.replace(
            /("(?:tabId|activeTabId|closedTabId)"\s*:\s*")(tab-\d+)(")/gu,
            "$1local-$2$3",
          );
        }
        return { ...block, text: String(runtime.ext.sanitize(text)) };
      });
      if (ctx.abortSignal?.aborted) throw new Error("Oasis MCP operation was aborted");
      if (entry.local && grant !== undefined) {
        content.push({
          type: "text",
          text: "Local development pages use a separate browser session. Public websites opened without allowLocalDevelopment use the default browser session.",
        });
      }
      return {
        content: mcpResultToMultimodal({ ...result, content }),
        ...(result.isError ? { isError: true } : {}),
        meta: { mcp: { server: OASIS_MCP_SERVER_NAME, tool: name } },
      };
    } finally {
      ctx.abortSignal?.removeEventListener("abort", abort);
      release();
    }
  } catch (error) {
    return { content: error instanceof Error ? error.message : String(error), isError: true };
  }
}

export function oasisMcpInputSchema(
  definition: (typeof OASIS_MCP_CATALOG)[number],
): Record<string, unknown> {
  if (!LOCAL_DEVELOPMENT_TOOLS.has(definition.name)) return definition.inputSchema;
  const properties = (definition.inputSchema.properties ?? {}) as Record<string, unknown>;
  return {
    ...definition.inputSchema,
    properties: {
      ...properties,
      allowLocalDevelopment: {
        type: "boolean",
        description:
          "Allow only the trusted localhost development server named by this call's URL or baseUrl. " +
          "Access lasts for this MCP browser session. Other local and private addresses remain blocked.",
      },
    },
  };
}

export function makeOasisMcpTools(): Tool[] {
  const tools: Tool[] = OASIS_MCP_CATALOG.map((definition) => ({
    name: `mcp__${OASIS_MCP_SERVER_NAME}__${definition.name}`,
    description: `Optional official Oasis MCP server. ${definition.description}`,
    parameters: jsonSchemaToZod(oasisMcpInputSchema(definition)),
    output: multimodalToolOutput,
    timeoutMs: 90_000,
    isConcurrencySafe: () => false,
    execute: (args, ctx) => executeManaged(definition.name, args, ctx),
  }));
  tools.push({
    name: `mcp__${OASIS_MCP_SERVER_NAME}__oasis_scene`,
    description: "Read the official Oasis MCP resource oasis://scene/current.",
    parameters: z.object({}).strict(),
    output: multimodalToolOutput,
    timeoutMs: 90_000,
    isConcurrencySafe: () => false,
    execute: (args, ctx) => executeManaged("oasis_scene", args, ctx),
  });
  return tools;
}

export function registerOasisMcpTools(tools: {
  register(tool: Tool): unknown;
  has(name: string): boolean;
}): void {
  for (const tool of makeOasisMcpTools()) {
    if (!tools.has(tool.name)) {
      tools.register(
        process.env.ENVOY_OASIS_MCP_DEFERRED === "1" ? withExposure(tool, "deferred") : tool,
      );
    }
  }
}

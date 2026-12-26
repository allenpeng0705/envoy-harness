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
import type { Tool, ToolContext, ToolResult } from "../tools/types.js";
import { mcpResultToMultimodal } from "./bridge.js";
import { OASIS_MCP_CATALOG } from "./oasis-mcp-catalog.js";
import { DefaultMcpClientRegistry } from "./registry.js";
import { makeMcpResourceTools } from "./resources.js";
import { jsonSchemaToZod, StdioMcpClient } from "./stdio-client.js";

export const OASIS_MCP_SERVER_NAME = "oasis";

interface Entry {
  agentKey: string;
  cwd: string;
  client: Promise<StdioMcpClient>;
  queue: Promise<void>;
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

async function startClient(cwd: string, onExit: () => void): Promise<StdioMcpClient> {
  const config = getOasisToolConfig();
  const args = [installedOasisBinary(), "mcp"];
  if (config.allowPrivateNetwork) args.push("--allow-private-network");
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

function entryFor(ctx: ToolContext): Entry {
  const key = ctx.session.id;
  const existing = entries.get(key);
  if (existing) {
    if (path.resolve(existing.cwd) !== path.resolve(ctx.cwd)) {
      throw new Error("The Oasis MCP session belongs to a different workspace.");
    }
    return existing;
  }
  const entry: Entry = {
    agentKey: key,
    cwd: ctx.cwd,
    client: startClient(ctx.cwd, () => {
      if (entries.get(key) === entry) entries.delete(key);
      void entry.client.then((client) => client.close()).catch(() => undefined);
    }),
    queue: Promise.resolve(),
  };
  entries.set(key, entry);
  entry.client.catch(() => {
    if (entries.get(key) === entry) entries.delete(key);
  });
  return entry;
}

async function closeEntry(entry: Entry): Promise<void> {
  if (entries.get(entry.agentKey) === entry) entries.delete(entry.agentKey);
  const client = await entry.client.catch(() => undefined);
  await client?.close();
}

export async function closeOasisMcp(agentKey?: string): Promise<void> {
  const selected = [...entries.values()].filter((entry) => agentKey === undefined || entry.agentKey === agentKey);
  await Promise.allSettled(selected.map(closeEntry));
}

export async function validateOasisMcpArgs(
  name: string,
  input: unknown,
  ctx: ToolContext,
): Promise<Record<string, unknown>> {
  const runtime = await loadOasisRuntime();
  const config = getOasisToolConfig();
  const args = { ...asRecord(input) };
  const checkUrl = (value: unknown): string => {
    if (typeof value !== "string") throw new Error("Oasis MCP URL must be a string");
    const url = runtime.util.normalizeNavigableUrl(value);
    const verdict = runtime.createOasisRequestPolicy({
      allowPrivateNetwork: config.allowPrivateNetwork,
      blockedHostnames: config.blockedHostnames,
    })({ url });
    if (verdict !== "allow") throw new Error(typeof verdict === "object" ? verdict.reason : "URL blocked by policy");
    return url;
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
    const entry = entryFor(ctx);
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
        return { ...block, text: String(runtime.ext.sanitize(text)) };
      });
      if (ctx.abortSignal?.aborted) throw new Error("Oasis MCP operation was aborted");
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

export function makeOasisMcpTools(): Tool[] {
  const tools: Tool[] = OASIS_MCP_CATALOG.map((definition) => ({
    name: `mcp__${OASIS_MCP_SERVER_NAME}__${definition.name}`,
    description: `Optional official Oasis MCP server. ${definition.description}`,
    parameters: jsonSchemaToZod(definition.inputSchema),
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
    if (!tools.has(tool.name)) tools.register(tool);
  }
}

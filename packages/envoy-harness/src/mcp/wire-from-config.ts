/**
 * Spawn stdio MCP servers from config and register bridge tools.
 */

import { spawn, type ChildProcess } from "node:child_process";

import type { ConfigLayer } from "../config/schema.js";
import type { ToolRegistry } from "../tools/registry.js";
import { registerMcpTools } from "./bridge.js";
import { DefaultMcpClientRegistry } from "./registry.js";
import { StdioMcpClient, type McpStdioProcess } from "./stdio-client.js";
import type { McpClientRegistry } from "./types.js";

export interface WiredMcpClients {
  registry: McpClientRegistry;
  dispose: () => Promise<void>;
}

function childToStdioProcess(child: ChildProcess): McpStdioProcess {
  const stdin = child.stdin;
  const stdout = child.stdout;
  if (stdin === null || stdout === null) {
    throw new Error("MCP child process missing stdin/stdout pipes");
  }
  return {
    stdin,
    stdout,
    kill(signal?: string) {
      child.kill(signal as NodeJS.Signals | undefined);
    },
  };
}

/**
 * Connect every configured MCP server, register tools on `tools`,
 * and return a registry the Agent should own via `mcpClients`.
 */
export async function wireMcpClientsFromConfig(
  servers: ConfigLayer["mcpServers"],
  tools: ToolRegistry,
  options?: { deferred?: boolean },
): Promise<WiredMcpClients | undefined> {
  if (servers === undefined || servers.length === 0) {
    return undefined;
  }

  const registry = new DefaultMcpClientRegistry();
  for (const spec of servers) {
    try {
      const child = spawn(spec.command, spec.args ?? [], {
        env: { ...process.env, ...(spec.env ?? {}) },
        stdio: ["pipe", "pipe", "pipe"],
      });
      const client = new StdioMcpClient({
        serverName: spec.name,
        process: childToStdioProcess(child),
      });
      await client.connect();
      registry.register(client);
    } catch (err) {
      // Per-server isolation: one bad server must not block others.
      console.warn(
        `envoy-harness: MCP server "${spec.name}" failed to start: ${
          err instanceof Error ? err.message : String(err)
        }`,
      );
    }
  }

  if (registry.list().length === 0) {
    await registry.closeAll();
    return undefined;
  }

  const bridge = await registerMcpTools(tools, registry, {
    ...(options?.deferred !== undefined ? { deferred: options.deferred } : {}),
  });
  for (const err of bridge.errors) {
    console.warn(
      `envoy-harness: MCP server "${err.server}" listTools failed: ${err.error}`,
    );
  }

  return {
    registry,
    dispose: () => registry.closeAll(),
  };
}

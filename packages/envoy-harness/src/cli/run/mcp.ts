/**
 * `--mcp` subcommand — run envoy-harness as an MCP stdio server.
 */

import {
  InMemorySession,
  runStdioMcpServer,
  ToolRegistry,
  VERSION,
} from "../../index.js";
import { policyFromMode } from "../../permissions/policy.js";
import type { ParsedArgs } from "../argv.js";
import { makeEmptyRunResult } from "./helpers.js";
import type { RunResult } from "./types.js";

export async function createMcpServerTools(): Promise<ToolRegistry> {
  const tools = new ToolRegistry();
  const { registerCliBuiltinTools } = await import(
    "./register-builtin-tools.js"
  );
  registerCliBuiltinTools(tools);
  const { defaultDomainPacks, registerDomainBuiltinTools } = await import(
    "../../tools/register-domain-tools.js"
  );
  registerDomainBuiltinTools(tools, defaultDomainPacks());
  const { registerDefaultSkillTools } = await import(
    "../../skills/default-tools.js"
  );
  registerDefaultSkillTools(tools);
  return tools;
}

export async function runMcpServerDispatch(
  parsed: Extract<ParsedArgs, { subcommand: "mcp" }>,
  stdout: NodeJS.WritableStream,
): Promise<RunResult> {
  if (parsed.oasis) {
    const { runExternalOasisMcpServer } = await import("../../mcp/oasis-external-server.js");
    await runExternalOasisMcpServer({
      cwd: parsed.cwd ?? process.cwd(),
      mode: parsed.sandbox ?? "read-only",
      output: stdout,
    });
    return makeEmptyRunResult();
  }
  const tools = await createMcpServerTools();
  const cwd = parsed.cwd ?? process.cwd();
  const session = new InMemorySession("mcp-server", {
    cwd,
    startedAt: new Date().toISOString(),
  });
  await runStdioMcpServer({
    tools,
    toolContext: {
      cwd,
      session,
      abortSignal: new AbortController().signal,
      sandboxPolicy: policyFromMode("danger-full-access", cwd),
    },
    input: process.stdin,
    output: stdout as import("node:stream").Writable,
    serverInfo: { name: "envoy-harness", version: VERSION },
  });
  return makeEmptyRunResult();
}

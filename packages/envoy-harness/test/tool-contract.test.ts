/**
 * Tool output contracts. Input checks already live on `parameters`;
 * these lock the matching check on the way out.
 */

import { describe, expect, it } from "vitest";
import { z } from "zod";

import {
  InMemorySession,
  ToolExecutor,
  ToolRegistry,
  newSessionId,
  type ContentBlock,
  type MeshSubmitter,
  type SubagentInput,
  type SubagentResult,
  type Tool,
  type ToolExecutorContext,
} from "../src/index.js";
import {
  acceptToolResult,
  jsonObjectOutput,
  textToolOutput,
} from "../src/tools/contract.js";

describe("acceptToolResult", () => {
  const tool = {
    name: "echo",
    output: textToolOutput,
  };

  it("keeps a string that matches the output schema", () => {
    const result = acceptToolResult(tool, { content: "hello" });
    expect(result.isError).toBeUndefined();
    expect(result.content).toBe("hello");
  });

  it("rejects a success payload that is not the declared shape", () => {
    const result = acceptToolResult(tool, { content: { n: 1 } });
    expect(result.isError).toBe(true);
    expect(result.content).toMatch(/invalid output from echo/);
  });

  it("does not apply the success schema to an error result", () => {
    const result = acceptToolResult(
      { name: "echo", output: jsonObjectOutput },
      { content: "disk full", isError: true },
    );
    expect(result).toEqual({ content: "disk full", isError: true });
  });

  it("rejects an error payload the model cannot read", () => {
    const result = acceptToolResult(tool, { content: 12, isError: true });
    expect(result.isError).toBe(true);
    expect(result.content).toMatch(/invalid error output/);
  });
});

describe("ToolExecutor output check", () => {
  it("does not run a tool with invalid arguments, and flags a bad success payload", async () => {
    const registry = new ToolRegistry();
    let ran = 0;
    const tool: Tool = {
      name: "echo",
      description: "echo",
      parameters: z.object({ text: z.string() }),
      output: z.object({ text: z.string() }),
      async execute(args) {
        ran += 1;
        const text = (args as { text: string }).text;
        return { content: text === "bad" ? 1 : { text } };
      },
    };
    registry.register(tool);
    const session = new InMemorySession(newSessionId(), {
      cwd: process.cwd(),
      permissionMode: "workspace-write",
      startedAt: new Date().toISOString(),
    });
    const ctx: ToolExecutorContext = {
      hooks: { fire: async () => ({ kind: "continue" }) as never },
      tools: registry,
      session,
      cwd: process.cwd(),
      getSandboxPolicy: () => ({
        mode: "read-only",
        approval: "on-request",
        backend: "none",
        writableRoots: [],
        networkAccess: false,
        slashTmpWritable: false,
      }),
      getSandboxExecutor: () => undefined,
      getAskHandler: () => undefined,
      getApproval: () => "on-request",
      abortSignal: new AbortController().signal,
      maxSubagents: 1,
      meshSubmitter: {
        async submit(_input: SubagentInput): Promise<SubagentResult> {
          throw new Error("not used");
        },
      } as MeshSubmitter,
      emit: () => {},
      noteToolCall: () => {},
    };
    const executor = new ToolExecutor(ctx);
    const badArgs: Extract<ContentBlock, { type: "tool_call" }> = {
      type: "tool_call",
      id: "a",
      name: "echo",
      args: { text: 1 },
    };
    await executor.execute(badArgs, 0);
    expect(ran).toBe(0);
    const badOut: Extract<ContentBlock, { type: "tool_call" }> = {
      type: "tool_call",
      id: "b",
      name: "echo",
      args: { text: "bad" },
    };
    await executor.execute(badOut, 0);
    expect(ran).toBe(1);
    const good: Extract<ContentBlock, { type: "tool_call" }> = {
      type: "tool_call",
      id: "c",
      name: "echo",
      args: { text: "ok" },
    };
    await executor.execute(good, 0);
    const texts = session.messages
      .filter((m) => m.role === "tool")
      .flatMap((m) => m.content)
      .filter((b) => b.type === "tool_result")
      .map((b) => (b.type === "tool_result" ? b : undefined))
      .filter((b) => b !== undefined);
    expect(texts[0]?.isError).toBe(true);
    expect(String(texts[0]?.content)).toMatch(/invalid arguments/);
    expect(texts[1]?.isError).toBe(true);
    expect(String(texts[1]?.content)).toMatch(/invalid output from echo/);
    expect(texts[2]?.isError).toBe(false);
    expect(texts[2]?.content).toEqual({ text: "ok" });
  });
});

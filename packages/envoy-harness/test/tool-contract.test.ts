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
  globToolOutput,
  grepToolOutput,
  jsonObjectOutput,
  lspDiagnosticsOutput,
  lspHoverOutput,
  lspLocationsOutput,
  subagentResultOutput,
  taskToolOutput,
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
    expect(result.content).toMatch(/^Error: invalid output from echo/);
    expect(result.content).toMatch(/already ran/);
    expect(result.meta?.failure).toEqual({ code: "invalid_output", ran: true });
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
    expect(result.content).toMatch(/^Error: invalid error output/);
    expect(result.meta?.failure).toEqual({ code: "execution", ran: true });
  });

  it("formats a classified argument error once", () => {
    const result = acceptToolResult(
      { name: "echo", output: textToolOutput },
      {
        content: "envoyhome.bad_params: path: Required",
        isError: true,
        meta: { failure: { code: "invalid_arguments", ran: false } },
      },
    );
    expect(result.content).toBe("Error: envoyhome.bad_params: path: Required");
    expect(result.meta?.failure).toEqual({ code: "invalid_arguments", ran: false });
  });

  it("names the field that failed", () => {
    const result = acceptToolResult(
      { name: "echo", output: z.object({ text: z.string() }) },
      { content: { text: 1 } },
    );
    expect(result.isError).toBe(true);
    expect(result.content).toMatch(/text:/);
  });
});

const foregroundTask = {
  status: "completed" as const,
  content: [{ type: "text" as const, text: "done" }],
  workerPeerId: "peer-1",
  workerRuntime: "local",
  costUsd: 0,
  durationMs: 4,
  verdict: { kind: "pass" as const, score: 1, confidence: "high" as const },
  signature: "sig",
};

describe("shaped tool outputs", () => {
  function judge(name: string, output: z.ZodTypeAny, content: unknown) {
    return acceptToolResult({ name, output }, { content });
  }

  it("accepts a glob listing and names a missing paths field", () => {
    const good = judge(
      "glob",
      globToolOutput,
      JSON.stringify({
        ok: true,
        count: 1,
        truncated: false,
        spilled: false,
        paths: ["src/a.ts"],
      }),
    );
    expect(good.isError).toBeUndefined();
    const bad = judge(
      "glob",
      globToolOutput,
      JSON.stringify({ ok: true, count: 1, truncated: false, spilled: false }),
    );
    expect(bad.isError).toBe(true);
    expect(bad.content).toMatch(/paths:/);
    const nullNote = judge(
      "glob",
      globToolOutput,
      JSON.stringify({
        ok: true,
        count: 1,
        truncated: false,
        spilled: false,
        paths: ["src/a.ts"],
        note: null,
      }),
    );
    expect(nullNote.isError).toBeUndefined();
    expect(nullNote.content).toContain('"note":null');
    const nullPaths = judge(
      "glob",
      globToolOutput,
      JSON.stringify({
        ok: true,
        count: 1,
        truncated: false,
        spilled: false,
        paths: null,
      }),
    );
    expect(nullPaths.isError).toBe(true);
    expect(String(nullPaths.content)).toMatch(/paths/);
  });

  it("accepts grep hits and rejects a hit that is not text", () => {
    const good = judge(
      "grep",
      grepToolOutput,
      JSON.stringify({
        ok: true,
        count: 1,
        truncated: false,
        spilled: false,
        hits: ["src/a.ts:3:hello"],
      }),
    );
    expect(good.isError).toBeUndefined();
    const bad = judge(
      "grep",
      grepToolOutput,
      JSON.stringify({
        ok: true,
        count: 1,
        truncated: false,
        spilled: false,
        hits: [3],
      }),
    );
    expect(bad.isError).toBe(true);
    expect(bad.content).toMatch(/hits/);
  });

  it("accepts LSP locations, hover, and diagnostics, and names the bad field", () => {
    const locations = judge("lsp", lspLocationsOutput, {
      locations: [{ file: "src/a.ts", line: 1, column: 2 }],
    });
    expect(locations.isError).toBeUndefined();
    const missingFile = judge("lsp", lspLocationsOutput, {
      locations: [{ line: 1, column: 2 }],
    });
    expect(missingFile.content).toMatch(/file:/);

    const hover = judge("lsp", lspHoverOutput, {
      hover: { contents: "a number", file: "src/a.ts", line: 1, column: 1 },
    });
    expect(hover.isError).toBeUndefined();
    const emptyHover = judge("lsp", lspHoverOutput, { hover: null });
    expect(emptyHover.isError).toBeUndefined();
    expect(emptyHover.content).toEqual({ hover: null });
    const openEnd = judge("lsp", lspLocationsOutput, {
      locations: [{ file: "src/a.ts", line: 1, column: 2, endLine: null }],
    });
    expect(openEnd.isError).toBeUndefined();
    expect(openEnd.content).toEqual({
      locations: [{ file: "src/a.ts", line: 1, column: 2, endLine: null }],
    });
    const hoverGap = judge("lsp", lspHoverOutput, {
      hover: { file: "src/a.ts", line: 1, column: 1 },
    });
    expect(hoverGap.content).toMatch(/contents:/);

    const diagnostics = judge("lsp", lspDiagnosticsOutput, {
      diagnostics: [
        { file: "src/a.ts", line: 1, column: 1, severity: "error", message: "no" },
      ],
    });
    expect(diagnostics.isError).toBeUndefined();
    const badSeverity = judge("lsp", lspDiagnosticsOutput, {
      diagnostics: [
        { file: "src/a.ts", line: 1, column: 1, severity: "fatal", message: "no" },
      ],
    });
    expect(badSeverity.content).toMatch(/severity/);
  });

  it("accepts a background task record and a finished task, and rejects prose", () => {
    const background = judge(
      "task",
      taskToolOutput,
      JSON.stringify({ mode: "background", hint: "poll wait_agents" }),
    );
    expect(background.isError).toBeUndefined();
    const finished = judge("task", taskToolOutput, foregroundTask);
    expect(finished.isError).toBeUndefined();
    expect(finished.content).toEqual(foregroundTask);
    const prose = judge("task", taskToolOutput, "done");
    expect(prose.isError).toBe(true);
    expect(prose.content).toMatch(/invalid output from task/);
    const missingStatus = judge("task", subagentResultOutput, {
      ...foregroundTask,
      status: undefined,
    });
    expect(missingStatus.content).toMatch(/status:/);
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
    expect(String(texts[0]?.content)).toMatch(/^Error: invalid arguments/);
    expect(texts[1]?.isError).toBe(true);
    expect(String(texts[1]?.content)).toMatch(/already ran/);
    expect(texts[2]?.isError).toBe(false);
    expect(texts[2]?.content).toEqual({ text: "ok" });
  });

  it("treats a null optional argument as omitted and still refuses a null required argument", async () => {
    const registry = new ToolRegistry();
    const seen: unknown[] = [];
    const tool: Tool = {
      name: "echo",
      description: "echo",
      parameters: z.object({
        text: z.string(),
        limit: z.number().optional(),
      }),
      output: z.object({ text: z.string() }),
      async execute(args) {
        seen.push(args);
        return { content: { text: (args as { text: string }).text } };
      },
    };
    registry.register(tool);
    const session = new InMemorySession(newSessionId(), {
      cwd: process.cwd(),
      permissionMode: "workspace-write",
      startedAt: new Date().toISOString(),
    });
    const executor = new ToolExecutor({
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
    });
    await executor.execute(
      { type: "tool_call", id: "opt", name: "echo", args: { text: "hi", limit: null } },
      0,
    );
    expect(seen).toEqual([{ text: "hi" }]);
    await executor.execute(
      { type: "tool_call", id: "req", name: "echo", args: { text: null, limit: 2 } },
      0,
    );
    expect(seen).toEqual([{ text: "hi" }]);
    const results = session.messages
      .filter((m) => m.role === "tool")
      .flatMap((m) => m.content)
      .filter((b) => b.type === "tool_result");
    expect(results[1]?.type === "tool_result" && results[1].isError).toBe(true);
    expect(results[1]?.type === "tool_result" ? String(results[1].content) : "").toMatch(
      /^Error: invalid arguments/,
    );
    expect(results[1]?.type === "tool_result" ? String(results[1].content) : "").toMatch(/text/);
  });
});

/**
 * Agent loop tests.
 *
 * The agent loop is the heart of envoy-harness. These tests
 * drive it with a `FakeModel` (in `test/fixtures/`) and verify
 * each branch of the loop:
 *
 * 1. Single-turn: model emits text, agent exits.
 * 2. Tool call: model emits a tool_call, agent executes, loop continues.
 * 3. Multi-step: model emits 2+ tool calls across turns, agent chains.
 * 4. Hook block: PreToolUse hook blocks, agent surfaces as tool result.
 * 5. Unknown tool: model emits a name not in the registry.
 * 6. Invalid args: model emits args that don't match the zod schema.
 * 7. Max iterations: agent throws after the bound.
 * 8. Abort: external signal stops the loop.
 * 9. Model error: model throws, agent surfaces in transcript.
 * 10. PostToolUse modify: hook rewrites the result before the model sees it.
 * 11. Tool execution error: tool throws, agent catches and reports.
 *
 * **Test isolation:** every test gets a fresh `Agent` + `Session`
 * + `ToolRegistry` + `FakeModel`. The `HookRegistry` is also
 * fresh to keep `use()` / `on()` registrations from leaking.
 */

import * as os from "node:os";

import { describe, expect, it } from "vitest";
import { z } from "zod";

import {
  Agent,
  HookRegistry,
  InMemorySession,
  newSessionId,
  ToolRegistry,
  installToolPermissionAskHook,
  type ModelAdapter,
  type ModelResponse,
  type Session,
  type SessionMetadata,
  type Tool,
} from "../src/index.js";

import {
  FakeModel,
  textResponse,
  toolCall,
} from "./fixtures/fake-model.js";
import { textToolOutput } from "../src/tools/contract.js";

function makeSession(): Session {
  const meta: SessionMetadata = {
    cwd: os.tmpdir(),
    permissionMode: "workspace-write",
    startedAt: new Date().toISOString(),
  };
  return new InMemorySession(newSessionId(), meta);
}

const echoTool: Tool<z.ZodObject<{ message: z.ZodString }>> = {
  name: "echo",
  description: "Echo a message.",
  parameters: z.object({ message: z.string() }),
  output: textToolOutput,
  async execute({ message }) {
    return { content: message };
  },
};

const failTool: Tool<z.ZodObject<{ reason: z.ZodString }>> = {
  name: "fail",
  description: "Always throws.",
  parameters: z.object({ reason: z.string() }),
  output: textToolOutput,
  async execute() {
    throw new Error("intentional failure");
  },
};

function makeAgent(
  model: ModelAdapter,
  opts: {
    tools?: Tool[];
    hooks?: HookRegistry;
    systemPrompt?: string;
    maxIterations?: number;
    maxContinuationPhases?: number;
    abortSignal?: AbortSignal;
  } = {},
): { agent: Agent; tools: ToolRegistry; session: Session; hooks: HookRegistry } {
  const tools = new ToolRegistry();
  for (const t of opts.tools ?? [echoTool]) tools.register(t);
  const session = makeSession();
  const hooks = opts.hooks ?? new HookRegistry();
  // exactOptionalPropertyTypes: true — only include fields that
  // are actually set. Passing `undefined` would be a type error.
  const agent = new Agent({
    model,
    tools,
    session,
    hooks,
    ...(opts.systemPrompt !== undefined ? { systemPrompt: opts.systemPrompt } : {}),
    ...(opts.maxIterations !== undefined ? { maxIterations: opts.maxIterations } : {}),
    ...(opts.maxContinuationPhases !== undefined
      ? { maxContinuationPhases: opts.maxContinuationPhases }
      : {}),
    ...(opts.abortSignal !== undefined ? { abortSignal: opts.abortSignal } : {}),
  });
  return { agent, tools, session, hooks };
}

describe("Agent: single-turn", () => {
  it("returns the model's text when there are no tool calls", async () => {
    const model = new FakeModel([textResponse("hello there")]);
    const { agent, session } = makeAgent(model);
    const result = await agent.run("hi");
    expect(result.stopReason).toBe("end_turn");
    expect(result.content[0]).toEqual({ type: "text", text: "hello there" });
    // Transcript: system? (no) + user + assistant.
    expect(session.messages.map((m) => m.role)).toEqual([
      "user",
      "assistant",
    ]);
  });

  it("passes the prompt and tools to the model", async () => {
    const model = new FakeModel([textResponse("ok")]);
    const { agent } = makeAgent(model);
    await agent.run("what time is it?");
    expect(model.calls[0]?.messages[0]?.role).toBe("user");
    expect(model.calls[0]?.messages[0]?.content[0]).toEqual({
      type: "text",
      text: "what time is it?",
    });
    // The model sees the tool list.
    expect(model.calls[0]?.tools.map((t) => t.name)).toContain("echo");
  });

  it("appends a system prompt at the start when provided", async () => {
    const model = new FakeModel([textResponse("ok")]);
    const { agent, session } = makeAgent(model, {
      systemPrompt: "you are envoy-harness",
    });
    await agent.run("hi");
    expect(session.messages[0]?.role).toBe("system");
    expect(session.messages[0]?.content[0]).toEqual({
      type: "text",
      text: "you are envoy-harness",
    });
  });

  it("wires assistantStreamSink to model onTextDelta", async () => {
    const model = new FakeModel([textResponse("streamed")]);
    const { agent } = makeAgent(model);
    const deltas: string[] = [];
    agent.assistantStreamSink = (delta) => deltas.push(delta);
    await agent.run("hi");
    expect(deltas.join("")).toBe("streamed");
    agent.assistantStreamSink = undefined;
  });
});

describe("Agent: tool call flow", () => {
  it("executes a tool call and feeds the result back to the model", async () => {
    const model = new FakeModel([
      // First call: model emits a tool call.
      { content: [toolCall("tc1", "echo", { message: "ping" })] },
      // Second call: model emits text (no tool calls) — done.
      textResponse("done"),
    ]);
    const { agent, session } = makeAgent(model);
    const result = await agent.run("please echo ping");
    expect(result.stopReason).toBe("end_turn");
    expect(result.content[0]).toEqual({ type: "text", text: "done" });
    // Transcript: user, assistant(tool_call), tool(result), assistant(text).
    expect(session.messages.map((m) => m.role)).toEqual([
      "user",
      "assistant",
      "tool",
      "assistant",
    ]);
    // The tool result message carries the echo output.
    const toolMsg = session.messages[2];
    expect(toolMsg?.content[0]).toEqual({
      type: "tool_result",
      toolCallId: "tc1",
      content: "ping",
      isError: false,
    });
  });

  it("chains multiple tool calls in a single response", async () => {
    const model = new FakeModel([
      {
        content: [
          toolCall("tc1", "echo", { message: "first" }),
          toolCall("tc2", "echo", { message: "second" }),
        ],
      },
      textResponse("all done"),
    ]);
    const { agent, session } = makeAgent(model);
    await agent.run("do both");
    // Expect: user, assistant(2 calls), tool(2 results), assistant(done).
    // Actually, our impl appends ONE tool message per call (each with
    // its own tool_result block). Verify by content shape.
    const toolMessages = session.messages.filter((m) => m.role === "tool");
    expect(toolMessages).toHaveLength(2);
    expect(toolMessages[0]?.content[0]).toMatchObject({
      type: "tool_result",
      toolCallId: "tc1",
      content: "first",
    });
    expect(toolMessages[1]?.content[0]).toMatchObject({
      type: "tool_result",
      toolCallId: "tc2",
      content: "second",
    });
  });

  it("handles an unknown tool name gracefully", async () => {
    const model = new FakeModel([
      { content: [toolCall("tc1", "no_such_tool", {})] },
      textResponse("recovered"),
    ]);
    const { agent, session } = makeAgent(model);
    const result = await agent.run("go");
    expect(result.stopReason).toBe("end_turn");
    // The tool result is an error, not a throw.
    const toolMsg = session.messages.find(
      (m) => m.role === "tool",
    );
    expect(toolMsg?.content[0]).toMatchObject({
      type: "tool_result",
      isError: true,
    });
    expect((toolMsg?.content[0] as { content: string }).content).toMatch(
      /unknown tool/,
    );
  });

  it("does NOT ask permission for an unknown tool (host noise regression)", async () => {
    let askCalls = 0;
    const hooks = new HookRegistry();
    installToolPermissionAskHook(hooks, { shouldAsk: () => true });
    const model = new FakeModel([
      { content: [toolCall("tc1", "no_such_tool", { x: 1 })] },
      textResponse("recovered"),
    ]);
    const { agent, session } = makeAgent(model, {
      hooks,
    });
    agent.setAskHandler(async () => {
      askCalls += 1;
      return { kind: "allow" };
    });
    const result = await agent.run("go");
    expect(result.stopReason).toBe("end_turn");
    expect(askCalls).toBe(0);
    const toolMsg = session.messages.find((m) => m.role === "tool");
    expect((toolMsg?.content[0] as { content: string }).content).toMatch(
      /unknown tool/,
    );
  });

  it("refuses a tool call with an empty name without asking (malformed model call)", async () => {
    let askCalls = 0;
    const hooks = new HookRegistry();
    installToolPermissionAskHook(hooks, { shouldAsk: () => true });
    const model = new FakeModel([
      { content: [toolCall("tc1", "", { command: "ls" })] },
      textResponse("recovered"),
    ]);
    const { agent, session } = makeAgent(model, {
      hooks,
    });
    agent.setAskHandler(async () => {
      askCalls += 1;
      return { kind: "allow" };
    });
    const result = await agent.run("go");
    expect(result.stopReason).toBe("end_turn");
    expect(askCalls).toBe(0);
    const toolMsg = session.messages.find((m) => m.role === "tool");
    expect((toolMsg?.content[0] as { content: string }).content).toMatch(
      /missing a tool name/,
    );
  });

  it("recovers a missing tool name when exactly one registered tool matches the args", async () => {
    let askToolNames: string[] = [];
    const hooks = new HookRegistry();
    installToolPermissionAskHook(hooks, { shouldAsk: () => true });
    const bash: Tool = {
      name: "bash",
      description: "run a shell command",
      parameters: z.object({ command: z.string() }),
      output: textToolOutput,
      async execute({ command }) {
        return { content: `ran: ${command}` };
      },
    };
    const model = new FakeModel([
      { content: [toolCall("tc1", "", { command: "ls -la" })] },
      textResponse("recovered"),
    ]);
    const { agent, session } = makeAgent(model, {
      tools: [echoTool, bash],
      hooks,
    });
    agent.setAskHandler(async (req) => {
      askToolNames.push(req.tool);
      return { kind: "allow" };
    });
    const result = await agent.run("go");
    expect(result.stopReason).toBe("end_turn");
    // The name was inferred to `bash` — the permission ask named bash,
    // and the tool executed.
    expect(askToolNames).toEqual(["bash"]);
    const bashMsg = session.messages.find(
      (m) => m.role === "tool" && (m.content[0] as { content?: string }).content === "ran: ls -la",
    );
    expect(bashMsg).toBeDefined();
  });

  it("normalizes empty tool_call ids so the provider never sees duplicates/empties", async () => {
    // MiniMax-style: the model emits tool calls with `id: ""`. The loop
    // must rewrite them to non-empty unique ids in BOTH the assistant
    // message and the tool results (otherwise the API rejects the turn
    // and the results are unattributable).
    const hooks = new HookRegistry();
    installToolPermissionAskHook(hooks, { shouldAsk: () => false });
    const bash: Tool = {
      name: "bash",
      description: "run a shell command",
      parameters: z.object({ command: z.string() }),
      output: textToolOutput,
      async execute({ command }) {
        return { content: `ran: ${command}` };
      },
    };
    const model = new FakeModel([
      {
        content: [
          toolCall("", "bash", { command: "ls" }),
          toolCall("", "read_file", { path: "README.md" }),
        ],
      },
      textResponse("done"),
    ]);
    const readFileTool: Tool = {
      name: "read_file",
      description: "read a file",
      parameters: z.object({ path: z.string() }),
      output: textToolOutput,
      async execute({ path }) {
        return { content: `file: ${path}` };
      },
    };
    const { agent, session } = makeAgent(model, {
      tools: [bash, readFileTool],
      hooks,
    });
    const result = await agent.run("go");
    expect(result.stopReason).toBe("end_turn");
    // The assistant tool calls now carry non-empty unique ids.
    const assistantMsg = session.messages.find((m) => m.role === "assistant");
    const toolCallIds = (assistantMsg?.content ?? [])
      .filter((b) => b.type === "tool_call")
      .map((b) => (b as { id: string }).id);
    expect(toolCallIds.length).toBe(2);
    expect(toolCallIds.every((id) => id.length > 0)).toBe(true);
    expect(new Set(toolCallIds).size).toBe(2);
    // The tool results reference the same normalized ids (not "").
    const toolResults = session.messages
      .filter((m) => m.role === "tool")
      .flatMap((m) =>
        m.content
          .filter((b) => b.type === "tool_result")
          .map((b) => (b as { toolCallId: string }).toolCallId),
      );
    expect(toolResults.every((id) => id.length > 0)).toBe(true);
    expect(toolResults.sort()).toEqual([...toolCallIds].sort());
  });

  it("refuses an empty-name call when multiple tools match the args (ambiguous)", async () => {
    const hooks = new HookRegistry();
    installToolPermissionAskHook(hooks, { shouldAsk: () => true });
    const toolA: Tool = {
      name: "tool_a",
      description: "a",
      parameters: z.object({ command: z.string() }),
      output: textToolOutput,
      async execute() {
        return { content: "a" };
      },
    };
    const toolB: Tool = {
      name: "tool_b",
      description: "b",
      parameters: z.object({ command: z.string() }),
      output: textToolOutput,
      async execute() {
        return { content: "b" };
      },
    };
    const model = new FakeModel([
      { content: [toolCall("tc1", "", { command: "ls" })] },
      textResponse("recovered"),
    ]);
    const { agent, session } = makeAgent(model, {
      tools: [toolA, toolB],
      hooks,
    });
    const result = await agent.run("go");
    expect(result.stopReason).toBe("end_turn");
    const toolMsg = session.messages.find((m) => m.role === "tool");
    expect((toolMsg?.content[0] as { content: string }).content).toMatch(
      /missing a tool name/,
    );
  });

  it("still asks permission for a known tool when the hook requests it", async () => {
    let askCalls = 0;
    const hooks = new HookRegistry();
    installToolPermissionAskHook(hooks, { shouldAsk: () => true });
    const model = new FakeModel([
      { content: [toolCall("tc1", "echo", { message: "hi" })] },
      textResponse("recovered"),
    ]);
    const { agent, session } = makeAgent(model, {
      hooks,
    });
    agent.setAskHandler(async () => {
      askCalls += 1;
      return { kind: "allow" };
    });
    const result = await agent.run("go");
    expect(result.stopReason).toBe("end_turn");
    expect(askCalls).toBe(1);
    const echoMsg = session.messages.find(
      (m) => m.role === "tool" && (m.content[0] as { content?: string }).content === "hi",
    );
    expect(echoMsg).toBeDefined();
  });

  it("injects a corrective hint when the model repeats the same failing tool call", async () => {
    const model = new FakeModel([
      { content: [toolCall("tc1", "fail", { reason: "boom" })] },
      { content: [toolCall("tc2", "fail", { reason: "boom" })] },
      textResponse("recovered after hint"),
    ]);
    const { agent, session } = makeAgent(model, {
      tools: [failTool],
    });
    const result = await agent.run("go");
    expect(result.stopReason).toBe("end_turn");
    // The corrective hint was injected after the 2nd identical failure.
    const hint = session.messages.find(
      (m) =>
        m.role === "user" &&
        m.content.some(
          (b) =>
            b.type === "text" &&
            b.text.includes("Do NOT repeat that exact call"),
        ),
    );
    expect(hint).toBeDefined();
    // The model then recovered with text.
    expect(
      session.messages.some(
        (m) =>
          m.role === "assistant" &&
          m.content.some(
            (b) => b.type === "text" && b.text === "recovered after hint",
          ),
      ),
    ).toBe(true);
  });

  it("retries an empty model response with a hint instead of ending empty", async () => {
    const model = new FakeModel([
      { content: [] },
      textResponse("here is the answer"),
    ]);
    const { agent, session } = makeAgent(model);
    const result = await agent.run("go");
    expect(result.stopReason).toBe("end_turn");
    expect(result.content[0]).toMatchObject({
      type: "text",
      text: "here is the answer",
    });
    const hint = session.messages.find(
      (m) =>
        m.role === "user" &&
        m.content.some(
          (b) =>
            b.type === "text" && b.text.includes("Your previous response was empty"),
        ),
    );
    expect(hint).toBeDefined();
  });

  it("retries a thinking-only end_turn so the user gets a real answer", async () => {
    const model = new FakeModel([
      {
        content: [
          {
            type: "text",
            text: "<think>I should write the summary now…</think>",
          },
        ],
        stopReason: "end_turn",
      },
      textResponse("## Agent loop\n\nHere is the detailed summary."),
    ]);
    const { agent, session } = makeAgent(model);
    const result = await agent.run("summarize the agent loop");
    expect(result.stopReason).toBe("end_turn");
    expect(result.content[0]).toMatchObject({
      type: "text",
      text: "## Agent loop\n\nHere is the detailed summary.",
    });
    const hint = session.messages.find(
      (m) =>
        m.role === "user" &&
        m.content.some(
          (b) =>
            b.type === "text" &&
            b.text.includes("no user-visible answer"),
        ),
    );
    expect(hint).toBeDefined();
  });

  it("handles invalid args gracefully (zod validation failure)", async () => {
    const model = new FakeModel([
      // echo expects { message: string }; pass a number.
      { content: [toolCall("tc1", "echo", { message: 123 })] },
      textResponse("recovered"),
    ]);
    const { agent, session } = makeAgent(model);
    await agent.run("go");
    const toolMsg = session.messages.find((m) => m.role === "tool");
    expect(toolMsg?.content[0]).toMatchObject({
      type: "tool_result",
      isError: true,
    });
    expect((toolMsg?.content[0] as { content: string }).content).toMatch(
      /invalid arguments/,
    );
  });

  it("captures a tool's exception and surfaces it as isError", async () => {
    const model = new FakeModel([
      { content: [toolCall("tc1", "fail", { reason: "x" })] },
      textResponse("recovered"),
    ]);
    const { agent, session } = makeAgent(model, { tools: [echoTool, failTool] });
    await agent.run("go");
    const toolMsg = session.messages.find((m) => m.role === "tool");
    expect(toolMsg?.content[0]).toMatchObject({
      type: "tool_result",
      isError: true,
    });
    expect((toolMsg?.content[0] as { content: string }).content).toMatch(
      /intentional failure/,
    );
  });
});

describe("Agent: hooks", () => {
  it("respects PreToolUse block — no tool execution, isError in transcript", async () => {
    const hooks = new HookRegistry();
    hooks.on("PreToolUse", async () => ({
      kind: "block",
      reason: "denied by test",
    }));
    const model = new FakeModel([
      { content: [toolCall("tc1", "echo", { message: "x" })] },
      textResponse("ok"),
    ]);
    const { agent, session } = makeAgent(model, { hooks });
    await agent.run("go");
    const toolMsg = session.messages.find((m) => m.role === "tool");
    expect(toolMsg?.content[0]).toMatchObject({
      type: "tool_result",
      isError: true,
    });
    expect((toolMsg?.content[0] as { content: string }).content).toMatch(
      /blocked by PreToolUse: denied by test/,
    );
  });

  it("honors PostToolUse modify — the model sees the modified result", async () => {
    const hooks = new HookRegistry();
    hooks.on("PostToolUse", async () => ({
      kind: "modify",
      modified: { content: "MODIFIED", isError: false },
    }));
    const model = new FakeModel([
      { content: [toolCall("tc1", "echo", { message: "x" })] },
      textResponse("ok"),
    ]);
    const { agent, session } = makeAgent(model, { hooks });
    await agent.run("go");
    const toolMsg = session.messages.find((m) => m.role === "tool");
    expect((toolMsg?.content[0] as { content: string }).content).toBe(
      "MODIFIED",
    );
  });

  it("honors PreToolUse modify — the tool receives the modified args", async () => {
    const hooks = new HookRegistry();
    hooks.on("PreToolUse", async () => ({
      kind: "modify",
      modified: { message: "MODIFIED-ARG" },
    }));
    const received: Array<{ message: string }> = [];
    const model = new FakeModel([
      {
        content: [
          { type: "tool_call", id: "tc1", name: "echo", args: { message: "x" } },
        ],
        stopReason: "tool_use",
      },
      textResponse("ok"),
    ]);
    const tools = new ToolRegistry();
    tools.register({
      name: "echo",
      description: "echo a message",
      parameters: z.object({ message: z.string() }),
      output: textToolOutput,
      async execute(args) {
        received.push(args);
        return { content: args.message };
      },
    });
    const session = new InMemorySession(newSessionId(), {
      cwd: process.cwd(),
      permissionMode: "workspace-write",
      startedAt: new Date().toISOString(),
    });
    const agent = new Agent({ model, tools, session, hooks });
    await agent.run("go");
    expect(received).toEqual([{ message: "MODIFIED-ARG" }]);
  });
});

describe("Agent.compactWithSummary", () => {
  it("inserts the summary as a USER message and preserves the system prompt", async () => {
    const model = new FakeModel([textResponse("ok"), textResponse("ok")]);
    const { agent, session } = makeAgent(model, { systemPrompt: "SYSTEM" });
    await agent.run("first"); // [system, user, assistant]
    await agent.compactWithSummary(1, async () => "SUMMARY");
    const roles = session.messages.map((m) => m.role);
    expect(roles[0]).toBe("system");
    expect(roles[1]).toBe("user"); // the summary block (not system!)
    expect(session.messages[1]?.content[0]).toMatchObject({
      type: "text",
      text: expect.stringContaining("SUMMARY"),
    });
    // The next run must NOT duplicate the real system prompt
    // (a system-role summary would have suppressed it).
    await agent.run("third");
    expect(session.messages.filter((m) => m.role === "system")).toHaveLength(1);
  });

  it("skips the summarizer when nothing would be dropped (system-message edge)", async () => {
    let called = false;
    const { agent, session } = makeAgent(new FakeModel([textResponse("ok")]), {
      systemPrompt: "SYSTEM",
    });
    await agent.run("first"); // [system, user, assistant]
    // keep=2: the non-system messages are exactly 2 — nothing to drop,
    // even though `messages.length` (3) exceeds `keep`.
    await agent.compactWithSummary(2, async () => {
      called = true;
      return "S";
    });
    expect(called).toBe(false);
    expect(session.messages).toHaveLength(3);
  });
});

describe("Agent: limits and abort", () => {
  it("returns max_iterations when the phase budget is exceeded", async () => {
    // Scripted: model always returns a tool call (never reaches end_turn).
    const script: ModelResponse[] = [];
    for (let i = 0; i < 10; i++) {
      script.push({
        content: [toolCall(`tc${i}`, "echo", { message: `m${i}` })],
        stopReason: "tool_use",
      });
    }
    const model = new FakeModel(script);
    const { agent } = makeAgent(model, { maxIterations: 3 });
    const result = await agent.run("loop forever");
    expect(result.stopReason).toBe("max_iterations");
    expect(result.iterations).toBe(3);
  });

  it("continues into a new phase then can finish with end_turn", async () => {
    // Two tool-only steps exhaust phase budget (2); continuation injects a
    // hint; the next scripted response is a plain answer.
    const script: ModelResponse[] = [
      {
        content: [toolCall("tc0", "echo", { message: "a" })],
        stopReason: "tool_use",
      },
      {
        content: [toolCall("tc1", "echo", { message: "b" })],
        stopReason: "tool_use",
      },
      { ...textResponse("done after continue"), stopReason: "end_turn" },
    ];
    const model = new FakeModel(script);
    const { agent, session } = makeAgent(model, {
      maxIterations: 2,
      maxContinuationPhases: 1,
    });
    const result = await agent.run("big task");
    expect(result.stopReason).toBe("end_turn");
    expect(result.iterations).toBe(3);
    const texts = session.messages
      .filter((m) => m.role === "user")
      .flatMap((m) =>
        m.content
          .filter((b): b is { type: "text"; text: string } => b.type === "text")
          .map((b) => b.text),
      );
    expect(texts.some((t) => t.includes("final continuation phase"))).toBe(
      true,
    );
  });

  it("aborts cleanly on external abort signal", async () => {
    const controller = new AbortController();
    const model = new FakeModel([textResponse("never reached")]);
    const { agent } = makeAgent(model, { abortSignal: controller.signal });
    // Abort before the first iteration.
    controller.abort();
    const result = await agent.run("hi");
    expect(result.stopReason).toBe("aborted");
    expect(
      result.content.some(
        (b) => b.type === "text" && b.text.includes("[aborted]"),
      ),
    ).toBe(true);
  });

  it("agent.abort() can be called from outside", async () => {
    const model = new FakeModel([textResponse("never reached")]);
    const { agent } = makeAgent(model);
    agent.abort("user-cancelled");
    const result = await agent.run("hi");
    expect(result.stopReason).toBe("aborted");
  });
});

describe("Agent: model errors", () => {
  it("surfaces a model error in the transcript and exits", async () => {
    const model = new FakeModel([{ error: new Error("API down") }]);
    const { agent, session } = makeAgent(model);
    const result = await agent.run("hi");
    expect(result.stopReason).toBe("aborted");
    expect(result.content[0]).toMatchObject({
      type: "text",
      text: /\[model error\] API down/,
    });
    // The transcript has the error as an assistant message.
    const last = session.lastMessage();
    expect(last?.role).toBe("assistant");
    expect((last?.content[0] as { text: string }).text).toMatch(/API down/);
  });
});

describe("Agent: stop-reason pass-through", () => {
  it("passes through max_tokens from the model", async () => {
    const model = new FakeModel([
      { content: [toolCall("tc1", "echo", { message: "x" })], stopReason: "max_tokens" },
      // Not reached — agent exits because max_tokens + tool call is end-of-turn.
    ]);
    const { agent } = makeAgent(model);
    const result = await agent.run("go");
    expect(result.stopReason).toBe("max_tokens");
  });

  it("counts iterations and toolCalls", async () => {
    const model = new FakeModel([
      {
        content: [
          toolCall("tc1", "echo", { message: "a" }),
          toolCall("tc2", "echo", { message: "b" }),
        ],
      },
      textResponse("done"),
    ]);
    const { agent } = makeAgent(model);
    const result = await agent.run("go");
    expect(result.iterations).toBe(2);
    expect(result.toolCalls).toBe(2);
  });
});

describe("Agent: ContentBlock typing smoke", () => {
  it("can build a transcript manually and pass it to the model", async () => {
    // This test doesn't use the loop — it just verifies the types
    // compose. The model receives the full transcript.
    const model = new FakeModel([textResponse("ok")]);
    const { agent, session } = makeAgent(model);
    // Pre-populate with a fake prior turn.
    session.appendMessage("user", [{ type: "text", text: "earlier" }]);
    session.appendMessage("assistant", [{ type: "text", text: "earlier-reply" }]);
    await agent.run("now");
    // The model saw: earlier-user, earlier-assistant, now-user.
    // The 4th message (assistant with "ok") is the response, not
    // the input — so it shouldn't be in `messages` (which is the
    // input to the model).
    const lastCall = model.calls[model.calls.length - 1];
    expect(lastCall?.messages.map((m) => m.role)).toEqual([
      "user",
      "assistant",
      "user",
    ]);
  });
});

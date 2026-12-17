/**
 * Auto-compact fires when the transcript estimate exceeds the threshold.
 */

import { describe, expect, it } from "vitest";

import {
  Agent,
  HookRegistry,
  InMemorySession,
  ToolRegistry,
  newSessionId,
  type Tool,
} from "../src/index.js";
import { FakeModel, textResponse, toolCall } from "./fixtures/fake-model.js";
import { z } from "zod";
import { SUMMARIZE_SYSTEM } from "../src/protocol/session-ops.js";
import { textToolOutput } from "../src/tools/contract.js";

describe("e2e: auto-compact on token threshold", () => {
  it("emits context_compact and continues the run", async () => {
    const bulky = "x".repeat(20_000);
    const dump: Tool = {
      name: "dump",
      description: "return a large string",
      parameters: z.object({}),
      output: textToolOutput,
      async execute() {
        return { content: bulky };
      },
    };
    const tools = new ToolRegistry();
    tools.register(dump);

    const events: Array<{ kind: string }> = [];
    const model = new FakeModel([
      { content: [toolCall("t1", "dump", {})] },
      { content: [toolCall("t2", "dump", {})] },
      { content: [toolCall("t3", "dump", {})] },
      textResponse("done after dumps"),
    ]);

    const agent = new Agent({
      model,
      tools,
      hooks: new HookRegistry(),
      session: new InMemorySession(newSessionId(), {
        cwd: "/tmp",
        permissionMode: "workspace-write",
        startedAt: new Date().toISOString(),
      }),
      cwd: "/tmp",
      // Force compact after the first large tool result lands.
      autoCompactThresholdTokens: 5_000,
      autoCompactKeepTokens: 2_000,
      tracer: {
        emit(e) {
          events.push({ kind: e.kind });
        },
      },
    });

    const result = await agent.run("fill context then finish");
    expect(result.stopReason).toBe("end_turn");
    expect(events.some((e) => e.kind === "context_compact")).toBe(true);
    expect(
      (result.content[0] as { text: string }).text,
    ).toMatch(/done after dumps/i);
  });

  it("escalates to LLM summarize when budget compact stays overBudget", async () => {
    const SUMMARY_MARKER = "CAUSAL-SUMMARY-MARKER: chose X because Y failed";
    // System fits under threshold (first calls proceed) but exceeds
    // keep-target → dry-run overBudget → LLM summary (not budget drop).
    // Two large dumps push total over threshold with rest.length > 4.
    const systemPrompt = "S".repeat(3_000); // ~750 tokens
    const bulky = "x".repeat(10_000); // ~2500 tokens each
    const dump: Tool = {
      name: "dump",
      description: "return a large string",
      parameters: z.object({}),
      output: textToolOutput,
      async execute() {
        return { content: bulky };
      },
    };
    const tools = new ToolRegistry();
    tools.register(dump);

    const events: Array<{ kind: string; strategy?: string }> = [];
    const model = new FakeModel([
      { content: [toolCall("t1", "dump", {})] },
      { content: [toolCall("t2", "dump", {})] },
      // Auto-compact summarizer before the next turn complete().
      {
        content: [{ type: "text", text: SUMMARY_MARKER }],
        usage: { inputTokens: 100, outputTokens: 50 },
        model: "deepseek-chat",
      },
      textResponse("done after summary"),
    ]);

    const agent = new Agent({
      model,
      tools,
      hooks: new HookRegistry(),
      session: new InMemorySession(newSessionId(), {
        cwd: "/tmp",
        permissionMode: "workspace-write",
        startedAt: new Date().toISOString(),
      }),
      cwd: "/tmp",
      systemPrompt,
      autoCompactThresholdTokens: 5_000,
      autoCompactKeepTokens: 100,
      tracer: {
        emit(e) {
          events.push({
            kind: e.kind,
            ...(e.kind === "context_compact"
              ? { strategy: e.strategy }
              : {}),
          });
        },
      },
    });

    const result = await agent.run("fill then finish");
    expect(result.stopReason).toBe("end_turn");

    // Summarizer request used the shared SUMMARIZE_SYSTEM prompt.
    const summarizeCall = model.calls.find((c) =>
      c.messages.some(
        (m) =>
          m.role === "system" &&
          m.content.some(
            (b) => b.type === "text" && b.text.includes("session summarizer"),
          ),
      ),
    );
    expect(summarizeCall).toBeDefined();
    expect(
      summarizeCall!.messages[0]?.content.find((b) => b.type === "text")?.text,
    ).toBe(SUMMARIZE_SYSTEM);

    const transcript = agent.session.messages
      .flatMap((m) => m.content)
      .filter((b) => b.type === "text")
      .map((b) => b.text)
      .join("\n");
    expect(transcript).toContain(SUMMARY_MARKER);
    expect(transcript).not.toMatch(/Prior turns compacted automatically/);

    expect(events.some((e) => e.kind === "context_compact" && e.strategy === "summary")).toBe(
      true,
    );
    expect(events.some((e) => e.kind === "cost_snapshot")).toBe(true);
    expect(agent.getCost().inputTokens).toBeGreaterThanOrEqual(100);
    expect(agent.getCost().outputTokens).toBeGreaterThanOrEqual(50);
    expect(agent.getCost().costUsd).toBeGreaterThan(0);
    expect(
      (result.content[0] as { text: string }).text,
    ).toMatch(/done after summary/i);
  });
});

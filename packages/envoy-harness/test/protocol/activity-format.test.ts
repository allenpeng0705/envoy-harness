/**
 * Activity formatting for protocol trace → TUI.
 */

import { describe, expect, it } from "vitest";

import { traceEventToActivity } from "../../src/protocol/activity-format.js";

describe("traceEventToActivity", () => {
  it("summarizes task tool as sub-agent spawn", () => {
    const a = traceEventToActivity({
      kind: "tool_call",
      ts: "2026-01-01T00:00:00.000Z",
      iteration: 1,
      call: {
        id: "c1",
        name: "task",
        args: {
          objective: "review the auth module",
          preferredRuntime: "openclaw",
        },
      },
    });
    expect(a.kind).toBe("tool_call");
    expect(a.summary).toContain("sub-agent");
    expect(a.summary).toContain("openclaw");
  });

  it("summarizes agent_end with cost", () => {
    const a = traceEventToActivity({
      kind: "agent_end",
      ts: "2026-01-01T00:00:00.000Z",
      stopReason: "end_turn",
      iterations: 3,
      toolCalls: 2,
      metrics: { inputTokens: 100, outputTokens: 50, costUsd: 0.0123 },
    });
    expect(a.summary).toContain("done");
    expect(a.costUsd).toBe(0.0123);
  });

  it("does not paste thinking into model_response summaries", () => {
    const a = traceEventToActivity({
      kind: "model_response",
      ts: "2026-01-01T00:00:00.000Z",
      iteration: 1,
      stopReason: "end_turn",
      content: [
        {
          type: "text",
          text: "<think>planning the answer…</think>",
        },
      ],
    });
    expect(a.summary).toBe("model responded (end_turn)");
    expect(a.summary).not.toContain("planning");
  });

  it("summarizes bash listings without dumping entries", () => {
    const listing = Array.from({ length: 12 }, (_, i) => `file-${i}.ts`).join(
      "\n",
    );
    const a = traceEventToActivity({
      kind: "tool_result",
      ts: "2026-01-01T00:00:00.000Z",
      iteration: 1,
      callId: "c1",
      toolName: "bash",
      durationMs: 10,
      result: { content: listing },
    });
    expect(a.summary).toBe("listed 12 entries");
    expect(a.resultPreview!.length).toBeLessThanOrEqual(240);
  });

  it("summarizes cost_snapshot with warn tag", () => {
    const a = traceEventToActivity({
      kind: "cost_snapshot",
      ts: "2026-01-01T00:00:00.000Z",
      spentUsd: 4.1,
      ceilingUsd: 5,
      warnAtUsd: 4,
      level: "warn",
      inputTokens: 1000,
      outputTokens: 200,
    });
    expect(a.kind).toBe("cost_snapshot");
    expect(a.summary).toContain("(warn)");
    expect(a.summary).toContain("4.1000");
    expect(a.costUsd).toBe(4.1);
  });

  it("summarizes context_compact", () => {
    const a = traceEventToActivity({
      kind: "context_compact",
      ts: "2026-01-01T00:00:00.000Z",
      strategy: "budget",
      beforeTokens: 120_000,
      afterTokens: 58_000,
      droppedCount: 40,
    });
    expect(a.kind).toBe("context_compact");
    expect(a.summary).toContain("budget");
    expect(a.summary).toContain("120000→58000");
  });

  it("marks hint errors distinctly", () => {
    const a = traceEventToActivity({
      kind: "error",
      ts: "2026-01-01T00:00:00.000Z",
      iteration: 1,
      message: "empty model response — retrying",
      severity: "hint",
    });
    expect(a.summary.startsWith("hint —")).toBe(true);
  });

  it("summarizes goal_physiology events", () => {
    const a = traceEventToActivity({
      kind: "goal_physiology",
      ts: "2026-01-01T00:00:00.000Z",
      phase: "sponsor",
      goalId: "goal_1",
      energy: 4.5,
      cost: 0.5,
      detail: "task",
    });
    expect(a.kind).toBe("goal_physiology");
    expect(a.summary).toContain("sponsor");
    expect(a.summary).toContain("goal_1");
    expect(a.summary).toContain("E=4.5");
  });
});

import { describe, expect, it } from "vitest";

import { Agent } from "../../src/agent.js";
import { InMemorySession } from "../../src/session.js";
import { ToolRegistry } from "../../src/tools/registry.js";
import { VerifySessionBudget } from "../../src/verifier/budget.js";
import type { ModelAdapter, ModelResponse } from "../../src/model.js";

const silentModel: ModelAdapter = {
  async complete(): Promise<ModelResponse> {
    return {
      content: [{ type: "text", text: "hello from worker" }],
      stopReason: "end_turn",
    };
  },
};

describe("Agent post-turn verify", () => {
  it("attaches verdict when verifyAfterTurn is enabled", async () => {
    const session = new InMemorySession("s1", {
      cwd: "/tmp",
      permissionMode: "read-only",
      startedAt: new Date().toISOString(),
    });
    const agent = new Agent({
      model: silentModel,
      tools: new ToolRegistry(),
      session,
      verifyAfterTurn: true,
      verifyBudget: new VerifySessionBudget({
        maxVerificationsPerSession: 5,
        scopeLabel: "test",
      }),
    });
    const result = await agent.run("say hello from worker please");
    expect(result.verdict).toBeDefined();
    expect(result.verdict!.kind).toMatch(/pass|partial|fail|disputed/);
    const diags = session.diagnostics();
    expect(diags.some((d) => d.kind === "verifier_fired")).toBe(true);
  });

  it("skips when budget exhausted", async () => {
    const session = new InMemorySession("s2", {
      cwd: "/tmp",
      permissionMode: "read-only",
      startedAt: new Date().toISOString(),
    });
    const budget = new VerifySessionBudget({
      maxVerificationsPerSession: 0,
      scopeLabel: "test",
    });
    const agent = new Agent({
      model: silentModel,
      tools: new ToolRegistry(),
      session,
      verifyAfterTurn: true,
      verifyBudget: budget,
    });
    const result = await agent.run("hello");
    expect(result.verdict).toBeUndefined();
    const diags = session.diagnostics();
    expect(
      diags.some(
        (d) =>
          d.kind === "verifier_fired" &&
          typeof d.detail === "string" &&
          d.detail.includes("skipped"),
      ),
    ).toBe(true);
  });
});

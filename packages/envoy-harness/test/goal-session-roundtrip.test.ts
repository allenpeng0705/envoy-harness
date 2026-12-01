/**
 * Host/ACP create path + ProtocolGoal wire shape for Objective spaces.
 */

import { describe, expect, it } from "vitest";
import {
  Agent,
  InMemorySession,
  ToolRegistry,
  newSessionId,
  OBJECTIVE_ENERGY_BIRTH,
  toProtocolGoal,
  type ModelAdapter,
} from "../src/index.js";
import { parseSessionGoalsParams } from "../src/protocol/acp-params.js";

function silentModel(): ModelAdapter {
  return {
    async complete() {
      return {
        content: [{ type: "text", text: "ok" }],
        stopReason: "end_turn",
      };
    },
  };
}

describe("session/goals Objective-space round-trip", () => {
  it("Agent.createGoal → toProtocolGoal exposes standing + energy", () => {
    const agent = new Agent({
      model: silentModel(),
      tools: new ToolRegistry(),
      session: new InMemorySession(newSessionId(), {
        cwd: "/tmp",
        permissionMode: "read-only",
        startedAt: new Date().toISOString(),
      }),
      enableGoals: true,
    });
    const created = agent.createGoal({
      title: "Roundtrip",
      detail: "wire fields",
      standing: "steward",
    });
    expect(created.energy).toBe(OBJECTIVE_ENERGY_BIRTH);

    const listed = agent.listGoals().map(toProtocolGoal);
    expect(listed).toHaveLength(1);
    expect(listed[0]!.standing).toBe("steward");
    expect(listed[0]!.energy).toBe(OBJECTIVE_ENERGY_BIRTH);
    expect(listed[0]!.detail).toBe("wire fields");
    expect(listed[0]!.title).toBe("Roundtrip");

    // Parsed ACP create params with anti-mitosis=false refuse on host path.
    const parsed = parseSessionGoalsParams({
      sessionId: "s1",
      action: "create",
      title: "Instrumental step",
      stillWantedIfParentGone: false,
    });
    expect(() =>
      agent.createGoal({
        title: parsed.title!,
        ...(parsed.stillWantedIfParentGone !== undefined
          ? { stillWantedIfParentGone: parsed.stillWantedIfParentGone }
          : {}),
      }),
    ).toThrow(/anti-mitosis/i);
  });
});

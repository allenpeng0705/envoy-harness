/**
 * Orchestration A+B enhancements: cost delta, provider continuable,
 * fan-out dynamic/background, team runWhen, verdict honesty, verify USD gate,
 * orchestration events, preferredProviderId.
 */

import { describe, expect, it } from "vitest";

import {
  createLocalJobRegistry,
  FanOutRegistry,
  parallel,
  parseTeamToml,
  resolveFanOutInputs,
  resolveVerdictHonestyPreset,
  spawnBackgroundSubagent,
  SubagentProviderRegistry,
  supportsContinuable,
  Team,
  VerifySessionBudget,
  type ContinuableSubagentHandle,
  type MeshSubmitter,
  type ModelAdapter,
  type ModelResponse,
  type SubagentInput,
  type SubagentResult,
  type Tracer,
  type TraceEvent,
} from "../src/index.js";

const base: SubagentInput = {
  capabilityTag: "research",
  costCeilingUsd: 1,
  deadlineMs: 5_000,
  objective: "do work",
};

function ok(text: string, costUsd = 0.01): SubagentResult {
  return {
    status: "completed",
    content: [{ type: "text", text }],
    workerPeerId: "local",
    workerRuntime: "envoy-harness",
    costUsd,
    durationMs: 1,
    verdict: { kind: "pass", score: 1, confidence: "high" },
    signature: "",
  };
}

function scriptedModel(responses: ReadonlyArray<string>): ModelAdapter {
  let i = 0;
  return {
    async complete(): Promise<ModelResponse> {
      const r = responses[i++];
      if (r === undefined) throw new Error(`scriptedModel exhausted (#${i})`);
      return {
        content: [{ type: "text", text: r }],
        stopReason: "end_turn",
      };
    },
  };
}

describe("A1 continuable cost delta", () => {
  it("folds only incremental costUsd into onResult", async () => {
    const jobs = createLocalJobRegistry();
    const costs: number[] = [];
    let turnCb: ((r: SubagentResult) => void) | undefined;
    const handle: ContinuableSubagentHandle = {
      id: "child-cost",
      sessionId: "child-cost",
      send: async () => undefined,
      interrupt: () => undefined,
      close: () => undefined,
      waitSettle: async () => {
        turnCb?.(ok("t1", 0.05));
        turnCb?.(ok("t2", 0.12));
        return ok("t2", 0.12);
      },
      output: () => "",
      status: () => ({
        sessionId: "child-cost",
        capabilityTag: "research",
        objective: "do work",
        startedAt: new Date().toISOString(),
        status: "running",
      }),
    };
    const submitter = {
      submitContinuable(
        _input: SubagentInput,
        options: { onTurn?: (r: SubagentResult) => void } = {},
      ) {
        turnCb = options.onTurn;
        return handle;
      },
      getHandle: () => handle,
      listSubagents: () => [],
      async submit() {
        throw new Error("unused");
      },
    };
    const spawned = spawnBackgroundSubagent({
      submitter: submitter as never,
      jobs,
      input: base,
      owner: "owner-1",
      onResult: (r) => costs.push(r.costUsd),
    });
    await jobs.wait(spawned.jobId, 5_000, "owner-1");
    expect(costs).toHaveLength(2);
    expect(costs[0]).toBeCloseTo(0.05, 5);
    expect(costs[1]).toBeCloseTo(0.07, 5);
    await jobs.dispose();
  });
});

describe("A2 provider registry continuable", () => {
  it("supportsContinuable is false when no provider is continuable", () => {
    const blocking: MeshSubmitter = {
      async submit() {
        return ok("x");
      },
    };
    const registry = new SubagentProviderRegistry();
    registry.register({ id: "local", kind: "local", submitter: blocking });
    // Registry defines submitContinuable, but capability must probe providers.
    expect(supportsContinuable(registry)).toBe(false);
  });

  it("supportsContinuable when a registered provider is continuable", () => {
    const local: MeshSubmitter & {
      submitContinuable: () => ContinuableSubagentHandle;
      getHandle: () => undefined;
    } = {
      async submit() {
        return ok("x");
      },
      submitContinuable() {
        throw new Error("not used");
      },
      getHandle() {
        return undefined;
      },
      listSubagents: () => [],
    };
    const registry = new SubagentProviderRegistry();
    registry.register({ id: "local", kind: "local", submitter: local });
    expect(supportsContinuable(registry)).toBe(true);
  });

  it("delegates submitContinuable to the preferred provider", () => {
    const seen: string[] = [];
    const make = (id: string) => {
      const handle: ContinuableSubagentHandle = {
        id,
        sessionId: id,
        send: async () => undefined,
        interrupt: () => undefined,
        close: () => undefined,
        waitSettle: async () => ok(id),
        output: () => "",
        status: () => ({
          sessionId: id,
          capabilityTag: "research",
          objective: "do work",
          startedAt: new Date().toISOString(),
          status: "running",
        }),
      };
      return {
        handle,
        submitter: {
          async submit() {
            return ok(id);
          },
          submitContinuable() {
            seen.push(id);
            return handle;
          },
          getHandle: () => handle,
          listSubagents: () => [],
        },
      };
    };
    const a = make("a");
    const b = make("b");
    const registry = new SubagentProviderRegistry();
    registry.register({ id: "a", kind: "local", submitter: a.submitter });
    registry.register({ id: "b", kind: "peer", submitter: b.submitter });
    const h = registry.submitContinuable({
      ...base,
      preferredProviderId: "b",
    });
    expect(h.id).toBe("b");
    expect(seen).toEqual(["b"]);
  });
});

describe("A3 team abort through peerExecutor", () => {
  it("passes the team signal into peerExecutor", async () => {
    const ac = new AbortController();
    let seen: AbortSignal | undefined;
    const team = new Team({
      config: {
        name: "peer-abort",
        agents: [
          {
            id: "p",
            role: "worker",
            systemPrompt: "sp",
            objective: "remote",
            dependsOn: [],
            host: "peer://p1",
          },
        ],
      },
      model: scriptedModel(["unused"]),
      signal: ac.signal,
      peerExecutor: async (_spec, _prompt, signal) => {
        seen = signal;
        ac.abort("stop");
        if (signal?.aborted) return "aborted-early";
        return "ok";
      },
    });
    await team.runOnce();
    expect(seen).toBe(ac.signal);
  });
});

describe("A4 verify spend gate", () => {
  it("skips verify when remaining USD is below the floor", () => {
    let remaining = 0.005;
    const budget = new VerifySessionBudget({
      maxVerificationsPerSession: 10,
      scopeLabel: "test",
    });
    budget.setSpendGate(0.01, () => remaining);
    expect(budget.tryReserve().allowed).toBe(false);
    remaining = 1;
    expect(budget.tryReserve().allowed).toBe(true);
  });
});

describe("A5 verdict honesty presets", () => {
  it("maps smoke / verify-after-execute / cross-verify", () => {
    expect(resolveVerdictHonestyPreset("smoke").verifyAfterExecute).toBe(false);
    expect(
      resolveVerdictHonestyPreset("verify-after-execute").verifyAfterExecute,
    ).toBe(true);
    expect(resolveVerdictHonestyPreset("cross-verify").preferCrossVerify).toBe(
      true,
    );
  });
});

describe("B6 preferredProviderId", () => {
  it("forwards preferredProviderId on parallel workflow tasks", async () => {
    const seen: Array<string | undefined> = [];
    const submitter: MeshSubmitter = {
      async submit(input: SubagentInput) {
        seen.push(input.preferredProviderId);
        return ok(input.objective);
      },
    };
    await parallel(submitter, [
      { ...base, objective: "a", preferredProviderId: "peer:default" },
    ]);
    expect(seen).toEqual(["peer:default"]);
  });
});

describe("B8 dynamic / multi-tier fan-out", () => {
  it("expands dynamic count and one nested tier", () => {
    const reg = new FanOutRegistry();
    reg.register({
      capabilityTag: "research",
      count: (input) => (input.objective.includes("wide") ? 3 : 1),
      nextCapabilityTag: "shard",
    });
    reg.register({
      capabilityTag: "shard",
      count: 2,
    });
    const leaves = resolveFanOutInputs(reg, {
      ...base,
      objective: "wide research",
    });
    expect(leaves).toHaveLength(6);
  });

  it("refuses NaN / non-positive count instead of silent fallback", () => {
    const reg = new FanOutRegistry();
    reg.register({
      capabilityTag: "research",
      count: () => Number.NaN,
    });
    expect(() => resolveFanOutInputs(reg, base)).toThrow(/invalid count/);
  });

  it("returns empty leaves for empty expand (no silent identity)", () => {
    const reg = new FanOutRegistry();
    reg.register({
      capabilityTag: "research",
      count: 1,
      expand: () => [],
    });
    expect(resolveFanOutInputs(reg, base)).toEqual([]);
  });
});

describe("B9 orchestration events", () => {
  it("emits team_start / team_agent_* / team_finish", async () => {
    const events: TraceEvent[] = [];
    const tracer: Tracer = {
      emit(event) {
        events.push(event);
      },
    };
    const team = new Team({
      config: {
        name: "trace",
        agents: [
          {
            id: "a",
            role: "a",
            systemPrompt: "sp",
            objective: "go",
            dependsOn: [],
          },
        ],
      },
      model: scriptedModel(["done"]),
      tracer,
    });
    await team.runOnce();
    const phases = events
      .filter((e) => e.kind === "orchestration")
      .map((e) => e.phase);
    expect(phases).toEqual([
      "team_start",
      "team_agent_start",
      "team_agent_finish",
      "team_finish",
    ]);
  });

  it("emits team_agent_start for skipped agents", async () => {
    const events: TraceEvent[] = [];
    const tracer: Tracer = {
      emit(event) {
        events.push(event);
      },
    };
    const model: ModelAdapter = {
      async complete(): Promise<ModelResponse> {
        throw new Error("boom");
      },
    };
    const team = new Team({
      config: {
        name: "skip-trace",
        agents: [
          {
            id: "a",
            role: "a",
            systemPrompt: "sp",
            objective: "x",
            dependsOn: [],
          },
          {
            id: "b",
            role: "b",
            systemPrompt: "sp",
            objective: "y",
            dependsOn: ["a"],
            runWhen: "deps_succeeded",
          },
        ],
      },
      model,
      parallel: false,
      maxRetries: 0,
      tracer,
    });
    await team.runOnce();
    const skipEvents = events.filter(
      (e) =>
        e.kind === "orchestration" &&
        e.agentId === "b" &&
        (e.phase === "team_agent_start" || e.phase === "team_agent_finish"),
    );
    expect(skipEvents.map((e) => e.phase)).toEqual([
      "team_agent_start",
      "team_agent_finish",
    ]);
    expect(skipEvents.every((e) => e.status === "skipped")).toBe(true);
  });
});

describe("B10 team runWhen", () => {
  it("skips deps_succeeded and runs deps_failed after upstream failure", async () => {
    const calls: string[] = [];
    const model: ModelAdapter = {
      async complete(input): Promise<ModelResponse> {
        const lastUser = [...input.messages]
          .reverse()
          .find((m) => m.role === "user");
        const block = lastUser?.content[0];
        const text =
          block && block.type === "text" ? block.text : "";
        if (text.includes("BOOM")) throw new Error("boom");
        calls.push(text.slice(0, 40));
        return {
          content: [{ type: "text", text: "ok" }],
          stopReason: "end_turn",
        };
      },
    };
    const team = new Team({
      config: {
        name: "branch",
        agents: [
          {
            id: "a",
            role: "a",
            systemPrompt: "sp",
            objective: "BOOM please",
            dependsOn: [],
          },
          {
            id: "b",
            role: "b",
            systemPrompt: "sp",
            objective: "only if a ok",
            dependsOn: ["a"],
            runWhen: "deps_succeeded",
          },
          {
            id: "c",
            role: "c",
            systemPrompt: "sp",
            objective: "repair path",
            dependsOn: ["a"],
            runWhen: "deps_failed",
          },
        ],
      },
      model,
      parallel: false,
      maxRetries: 0,
    });
    const result = await team.runOnce();
    expect(result.status).toBe("failed");
    expect(result.agents.find((a) => a.id === "b")?.stopReason).toBe("skipped");
    expect(result.agents.find((a) => a.id === "c")?.stopReason).toBe("end_turn");
    expect(calls.some((c) => c.includes("repair"))).toBe(true);
    expect(calls.some((c) => c.includes("only if a ok"))).toBe(false);
  });

  it("parses run_when from team TOML", () => {
    const config = parseTeamToml(`
name = "t"
[[agents]]
id = "a"
role = "r"
system_prompt = "sp"
objective = "o"
[[agents]]
id = "b"
role = "r"
system_prompt = "sp"
objective = "fix"
depends_on = ["a"]
run_when = "deps_failed"
`);
    expect(config.agents[1]?.runWhen).toBe("deps_failed");
  });

  it("does not treat skipped deps as deps_failed", async () => {
    let calls = 0;
    const model: ModelAdapter = {
      async complete(input): Promise<ModelResponse> {
        calls += 1;
        const lastUser = [...input.messages]
          .reverse()
          .find((m) => m.role === "user");
        const block = lastUser?.content[0];
        const text =
          block && block.type === "text" ? block.text : "";
        if (text.includes("BOOM")) throw new Error("boom");
        return {
          content: [{ type: "text", text: "ok" }],
          stopReason: "end_turn",
        };
      },
    };
    // a fails → b skipped (deps_succeeded) → c must NOT run (deps_failed
    // on skipped b), d runs (deps_failed on a).
    const team = new Team({
      config: {
        name: "skip-not-fail",
        agents: [
          {
            id: "a",
            role: "a",
            systemPrompt: "sp",
            objective: "BOOM",
            dependsOn: [],
          },
          {
            id: "b",
            role: "b",
            systemPrompt: "sp",
            objective: "success path",
            dependsOn: ["a"],
            runWhen: "deps_succeeded",
          },
          {
            id: "c",
            role: "c",
            systemPrompt: "sp",
            objective: "must not run on skip",
            dependsOn: ["b"],
            runWhen: "deps_failed",
          },
          {
            id: "d",
            role: "d",
            systemPrompt: "sp",
            objective: "repair a",
            dependsOn: ["a"],
            runWhen: "deps_failed",
          },
        ],
      },
      model,
      parallel: false,
      maxRetries: 0,
    });
    const result = await team.runOnce();
    expect(result.agents.find((x) => x.id === "b")?.stopReason).toBe("skipped");
    expect(result.agents.find((x) => x.id === "c")?.stopReason).toBe("skipped");
    expect(result.agents.find((x) => x.id === "d")?.stopReason).toBe("end_turn");
    expect(calls).toBe(2); // a (throw path) + d
  });
});

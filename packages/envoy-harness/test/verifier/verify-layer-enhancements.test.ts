/**
 * §12.4 / §13 verify-layer enhancements:
 * failure journal, escalate notify, cheap model resolution,
 * federated peer config, hypothesis task-failure prompt.
 */

import { promises as fs } from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import { wireVerifyLayer } from "../../src/cli/run/wire-verify-layer.js";
import {
  buildHypothesisPrompt,
  createDefaultFederatedPeerSource,
  createVerifyEscalateHandler,
  createVerifyFailureJournal,
  DEFAULT_RULES,
  DEFAULT_VERIFIER_MODELS,
  loadFederatedHttpPeerConfigs,
  resolveVerifyLlmModel,
} from "../../src/index.js";
import { ToolRegistry } from "../../src/tools/registry.js";

const dirs: string[] = [];

afterEach(async () => {
  for (const d of dirs.splice(0)) {
    await fs.rm(d, { recursive: true, force: true });
  }
});

async function tmp(): Promise<string> {
  const d = await fs.mkdtemp(path.join(os.tmpdir(), "envoy-verify-enh-"));
  dirs.push(d);
  return d;
}

describe("verify failure journal", () => {
  it("appends and lists fail/partial/disputed only", async () => {
    const dir = await tmp();
    const journal = createVerifyFailureJournal(dir);
    await journal.append({
      kind: "fail",
      objective: "do the thing",
      sources: ["rule"],
    });
    await journal.append({
      kind: "partial",
      objective: "please review the long objective ".repeat(20),
    });
    await journal.append({
      kind: "fail",
      objective: "use sk-abc123secret and ghp_aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
    });
    const listed = await journal.list({ limit: 10 });
    expect(listed).toHaveLength(3);
    expect(listed[0]?.kind).toBe("fail");
    expect(listed[1]?.objective.endsWith("…")).toBe(true);
    expect(listed[1]?.objective.length).toBeLessThanOrEqual(201);
    expect(listed[2]?.objective).toContain("[redacted]");
    expect(listed[2]?.objective).not.toContain("sk-abc");
  });
});

describe("verify escalate handler", () => {
  it("writes stderr + escalations jsonl", async () => {
    const dir = await tmp();
    const lines: string[] = [];
    const onEscalate = createVerifyEscalateHandler({
      stateDir: dir,
      sessionId: "s1",
      writeErr: (l) => lines.push(l),
    });
    onEscalate({
      kind: "disputed",
      needsHuman: true,
      signals: ["needs review"],
    });
    expect(lines.some((l) => l.includes("escalate"))).toBe(true);
    // allow async append
    await new Promise((r) => setTimeout(r, 50));
    const raw = await fs.readFile(
      path.join(dir, "verify-escalations.jsonl"),
      "utf8",
    );
    expect(raw).toContain("disputed");
    expect(raw).toContain("s1");
  });
});

describe("resolveVerifyLlmModel", () => {
  it("returns undefined when ENVOY_VERIFY_LLM is off", () => {
    expect(
      resolveVerifyLlmModel({
        env: {},
        workerModel: { async complete() { return { content: [], stopReason: "end_turn" }; } },
      }),
    ).toBeUndefined();
  });

  it("falls back to worker model when LLM=1 but no provider", () => {
    const worker = {
      async complete() {
        return { content: [], stopReason: "end_turn" as const };
      },
    };
    expect(
      resolveVerifyLlmModel({
        env: { ENVOY_VERIFY_LLM: "1" },
        workerModel: worker,
      }),
    ).toBe(worker);
  });

  it("exposes cheaper defaults than worker defaults", () => {
    expect(DEFAULT_VERIFIER_MODELS["anthropic"]).toMatch(/haiku/i);
    expect(DEFAULT_VERIFIER_MODELS["openai"]).toMatch(/mini/i);
  });
});

describe("federated HTTP peer config", () => {
  it("loads federated-peers.json + builds composite source", async () => {
    const dir = await tmp();
    await fs.mkdir(path.join(dir, "peers"), { recursive: true });
    await fs.writeFile(
      path.join(dir, "federated-peers.json"),
      JSON.stringify([
        {
          peerId: "remote-1",
          url: "https://example.test/scoreboard.yaml",
          publicKeyPem: "PEM",
        },
      ]),
      "utf8",
    );
    const configs = await loadFederatedHttpPeerConfigs(dir);
    expect(configs).toHaveLength(1);
    expect(configs[0]?.peerId).toBe("remote-1");

    const source = await createDefaultFederatedPeerSource(dir);
    // No peer YAML + HTTP will fail quietly → empty
    const boards = await source.fetchScoreboards();
    expect(Array.isArray(boards)).toBe(true);
  });
});

describe("buildHypothesisPrompt task failures", () => {
  it("includes recent task-level verify misses (sanitized)", () => {
    const prompt = buildHypothesisPrompt({
      currentRules: DEFAULT_RULES,
      recentFailures: [],
      recentTaskFailures: [
        {
          kind: "fail",
          objective: "ship the patch with sk-live-secret-token-xxxxx",
          ts: "2026-08-18T00:00:00.000Z",
          sources: ["rule"],
          detail: "should-not-appear-in-prompt",
        },
      ],
    });
    expect(prompt).toContain("task-level verify misses");
    expect(prompt).toContain("ship the patch");
    expect(prompt).toContain("[redacted]");
    expect(prompt).not.toContain("sk-live-secret");
    expect(prompt).not.toContain("should-not-appear-in-prompt");
    expect(prompt).not.toContain("benchmark");
  });
});

describe("wireVerifyLayer verifyAfterTurn", () => {
  it("lets explicit false win over ENVOY_VERIFY_AFTER_TURN=1", () => {
    const prev = process.env["ENVOY_VERIFY_AFTER_TURN"];
    process.env["ENVOY_VERIFY_AFTER_TURN"] = "1";
    try {
      const wired = wireVerifyLayer({
        tools: new ToolRegistry(),
        stateDir: "/tmp/envoy-wire-verify-test",
        verifyAfterTurn: false,
        skipFeedback: true,
        skipGuardian: true,
        skipEscalate: true,
      });
      expect(wired.agentOptions.verifyAfterTurn).toBeUndefined();
      expect(wired.agentOptions.verifyBudget).toBeUndefined();
    } finally {
      if (prev === undefined) delete process.env["ENVOY_VERIFY_AFTER_TURN"];
      else process.env["ENVOY_VERIFY_AFTER_TURN"] = prev;
    }
  });
});

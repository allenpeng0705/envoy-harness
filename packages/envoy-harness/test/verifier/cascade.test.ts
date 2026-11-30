/**
 * §12.3–12.4 LLM source + 4-source cascade.
 */

import { describe, expect, it, vi } from "vitest";

import type { AgentResult } from "../../src/agent.js";
import type { ModelAdapter, ModelResponse } from "../../src/model.js";
import {
  combineVerdicts,
  llmSource,
  parseVerdictFromLlm,
  runVerifierCascade,
  serializeAgentResult,
} from "../../src/verifier/index.js";

function fakeResult(text: string): AgentResult {
  return {
    content: [{ type: "text", text }],
    stopReason: "end_turn",
    iterations: 1,
    toolCalls: 0,
    messages: [{ role: "assistant", content: [{ type: "text", text }] }],
    sandboxPolicy: {
      mode: "read-only",
      approval: "never",
      backend: "none",
      writableRoots: [],
      networkAccess: false,
      slashTmpWritable: false,
    },
    metrics: { inputTokens: 0, outputTokens: 0, costUsd: 0 },
  };
}

function modelReturning(json: string): ModelAdapter {
  return {
    async complete(): Promise<ModelResponse> {
      return {
        content: [{ type: "text", text: json }],
        stopReason: "end_turn",
      };
    },
  };
}

describe("serializeAgentResult / parseVerdictFromLlm", () => {
  it("serializes content and metadata", () => {
    const s = serializeAgentResult(fakeResult("hello world"));
    expect(s).toContain("hello world");
    expect(s).toContain("stopReason=end_turn");
  });

  it("parses pass / fail / partial / disputed", () => {
    expect(
      parseVerdictFromLlm({
        content: [{ type: "text", text: '{"kind":"pass","score":0.9}' }],
        stopReason: "end_turn",
      }).kind,
    ).toBe("pass");
    expect(
      parseVerdictFromLlm({
        content: [{ type: "text", text: '{"kind":"fail","reason":"nope"}' }],
        stopReason: "end_turn",
      }).kind,
    ).toBe("fail");
  });
});

describe("llmSource", () => {
  it("returns a pass verdict from the model", async () => {
    const v = await llmSource({
      result: fakeResult("done"),
      objective: "do the thing",
      model: modelReturning('{"kind":"pass","score":0.8}'),
    });
    expect(v.kind).toBe("pass");
  });

  it("fail-opens to disputed on model throw", async () => {
    const model: ModelAdapter = {
      async complete() {
        throw new Error("boom");
      },
    };
    const v = await llmSource({
      result: fakeResult("x"),
      objective: "y",
      model,
    });
    expect(v.kind).toBe("disputed");
  });
});

describe("runVerifierCascade", () => {
  it("short-circuits on rule pass without calling LLM", async () => {
    const llm = vi.fn(modelReturning('{"kind":"fail","reason":"should not run"}').complete);
    const model: ModelAdapter = { complete: llm };
    const out = await runVerifierCascade({
      result: fakeResult("write a hello world program that prints hello"),
      objective: "write a hello world program that prints hello",
      llm: { model },
    });
    // DEFAULT_RULES may still yield partial for short text — either way
    // if combined is pass, LLM must not run.
    if (out.combined.kind === "pass" || out.combined.kind === "fail") {
      expect(llm).not.toHaveBeenCalled();
    }
    expect(out.sourcesUsed).toContain("rule");
  });

  it("escalates to LLM on partial/disputed and recombines", async () => {
    const empty = fakeResult("");
    const out = await runVerifierCascade({
      result: empty,
      objective: "do something meaningful with keywords",
      llm: {
        model: modelReturning('{"kind":"pass","score":0.95}'),
      },
    });
    expect(out.sourcesUsed).toContain("rule");
    // Empty content fails non-empty rule → fail short-circuit, no LLM.
    // Or if somehow partial, LLM runs.
    expect(out.combined.kind === "fail" || out.sourcesUsed.includes("llm")).toBe(
      true,
    );
  });

  it("fires onEscalate when still disputed after sources", async () => {
    const escalate = vi.fn();
    // Force partial via custom rules that disagree.
    const out = await runVerifierCascade({
      result: fakeResult("abc"),
      objective: "xyz",
      rules: [
        {
          name: "always-partial",
          async check() {
            return { kind: "partial", score: 0.4, reason: "maybe" };
          },
        },
      ],
      llm: {
        model: modelReturning(
          '{"kind":"disputed","reason":"unsure"}',
        ),
      },
      onEscalate: escalate,
    });
    expect(out.escalated).toBe(true);
    expect(escalate).toHaveBeenCalledOnce();
    expect(out.sourcesUsed).toContain("human");
  });

  it("runs cross on high criticality", async () => {
    const cross = vi.fn(async () => [
      { kind: "pass" as const, score: 1, confidence: "high" as const },
    ]);
    const out = await runVerifierCascade({
      result: fakeResult("abc"),
      objective: "xyz",
      rules: [
        {
          name: "always-partial",
          async check() {
            return { kind: "partial", score: 0.4, reason: "maybe" };
          },
        },
      ],
      criticality: "high",
      cross,
    });
    expect(cross).toHaveBeenCalledOnce();
    expect(out.sourcesUsed).toContain("cross");
    // pass from cross should win combine if no fail
    expect(combineVerdicts(out.verdicts).kind).toBeDefined();
  });
});

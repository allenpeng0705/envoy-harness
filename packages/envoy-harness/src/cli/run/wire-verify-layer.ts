/**
 * Default host wiring for the verification layer:
 * optional heuristic guardian, feedback_record tool,
 * optional post-turn verify + session budget + §12.4 cascade.
 *
 * Opt-in:
 * - ENVOY_HEURISTIC_GUARDIAN=1
 * - ENVOY_VERIFY_AFTER_TURN=1 (also read by Agent constructor)
 * - ENVOY_VERIFY_LLM=1 — post-turn cascade may escalate to LLM
 *   Prefer ENVOY_VERIFY_MODEL / ENVOY_VERIFY_PROVIDER for a
 *   cheaper verifier than the worker (§12.3).
 * - ENVOY_VERIFY_CROSS=1 — LLM second opinion when criticality=high
 * - ENVOY_PEER_VERDICT_HONESTY=cross-verify — same cross enablement
 *   as ENVOY_VERIFY_CROSS for host coordinators (plus peer-side
 *   verifyAfterExecute via peer serve)
 * - ENVOY_VERIFY_CRITICALITY=low|medium|high (default medium;
 *   forced to high when CROSS=1 unless explicitly set)
 * - ENVOY_MAX_VERIFICATIONS_PER_SESSION=<n> (default 20)
 *
 * Opt-out:
 * - ENVOY_FEEDBACK_TOOLS=0
 * - ENVOY_VERIFY_ESCALATE=0 — skip default human escalate notify
 */

import * as path from "node:path";

import type { AgentOptions } from "../../agent.js";
import type { ModelAdapter } from "../../model.js";
import { createFeedbackStore, registerFeedbackTools } from "../../feedback/index.js";
import { createHeuristicGuardian } from "../../guardian/index.js";
import type { ToolRegistry } from "../../tools/registry.js";
import { resolveVerdictHonestyPreset } from "../../peers/verdict-honesty.js";
import { VerifySessionBudget } from "../../verifier/budget.js";
import { llmCrossVerify } from "../../verifier/cross-llm.js";
import { createVerifyEscalateHandler } from "../../verifier/escalate.js";
import { createVerifyFailureJournal } from "../../verifier/failure-journal.js";
import { resolveVerifyLlmModel } from "../../verifier/resolve-verify-model.js";

export interface WireVerifyLayerOptions {
  tools: ToolRegistry;
  /** Session / agent-state root for feedback.jsonl + journals. */
  stateDir: string;
  /** Session id label for budget scope. */
  sessionId?: string;
  /**
   * When true, enable post-turn verify on the Agent.
   * When false, force off even if ENVOY_VERIFY_AFTER_TURN=1.
   * When omitted, defaults to ENVOY_VERIFY_AFTER_TURN === "1".
   */
  verifyAfterTurn?: boolean;
  /** Worker model (fallback verifier LLM + provider hint). */
  model?: ModelAdapter;
  /** CLI `--provider` — used to pick a cheaper verifier model. */
  workerProvider?: string;
  /** Explicit verifier LLM (wins over env resolution). */
  verifyLlmModel?: ModelAdapter;
  /** Skip heuristic guardian (tests). */
  skipGuardian?: boolean;
  /** Skip feedback tool registration. */
  skipFeedback?: boolean;
  /** Skip default escalate stderr/jsonl notify. */
  skipEscalate?: boolean;
}

export interface WiredVerifyLayer {
  /** Partial AgentOptions to merge. */
  agentOptions: Partial<AgentOptions>;
  /** Feedback store when registered (for self-evolve wiring). */
  feedbackStore?: ReturnType<typeof createFeedbackStore>;
  /** Task-level verify failure journal (same path self-evolve reads). */
  failureJournal?: ReturnType<typeof createVerifyFailureJournal>;
}

/**
 * Apply default verification-layer wiring for CLI hosts.
 */
export function wireVerifyLayer(
  opts: WireVerifyLayerOptions,
): WiredVerifyLayer {
  const agentOptions: Partial<AgentOptions> = {};
  let feedbackStore: ReturnType<typeof createFeedbackStore> | undefined;

  // Guardian is opt-in — previous default was NullGuardian.
  const guardianOn =
    opts.skipGuardian !== true &&
    process.env["ENVOY_HEURISTIC_GUARDIAN"] === "1";
  if (guardianOn) {
    agentOptions.guardian = createHeuristicGuardian();
  }

  const feedbackOff =
    opts.skipFeedback === true ||
    process.env["ENVOY_FEEDBACK_TOOLS"] === "0";
  if (!feedbackOff && opts.tools.get("feedback_record") === undefined) {
    feedbackStore = createFeedbackStore({
      dir: path.join(opts.stateDir, "feedback"),
    });
    registerFeedbackTools(opts.tools, feedbackStore);
  }

  const verifyAfter =
    opts.verifyAfterTurn !== false &&
    (opts.verifyAfterTurn === true ||
      process.env["ENVOY_VERIFY_AFTER_TURN"] === "1");

  let failureJournal: ReturnType<typeof createVerifyFailureJournal> | undefined;

  if (verifyAfter) {
    agentOptions.verifyAfterTurn = true;
    const maxRaw = process.env["ENVOY_MAX_VERIFICATIONS_PER_SESSION"];
    let max = 20;
    if (maxRaw !== undefined && maxRaw.length > 0) {
      const parsed = Number(maxRaw);
      if (Number.isFinite(parsed) && parsed >= 0) {
        max = parsed;
      }
      // Invalid env → keep default 20 (never leave verify unbounded).
    }
    agentOptions.verifyBudget = new VerifySessionBudget({
      maxVerificationsPerSession: max,
      scopeLabel:
        opts.sessionId !== undefined
          ? `session:${opts.sessionId}`
          : "cli",
    });

    const verifyLlm = resolveVerifyLlmModel({
      ...(opts.verifyLlmModel !== undefined
        ? { verifyLlmModel: opts.verifyLlmModel }
        : {}),
      ...(opts.model !== undefined ? { workerModel: opts.model } : {}),
      ...(opts.workerProvider !== undefined
        ? { workerProvider: opts.workerProvider }
        : {}),
    });
    if (verifyLlm !== undefined) {
      agentOptions.verifyLlmModel = verifyLlm;
    }

    const honesty = resolveVerdictHonestyPreset();
    const crossOn =
      process.env["ENVOY_VERIFY_CROSS"] === "1" || honesty.preferCrossVerify;
    const critRaw = process.env["ENVOY_VERIFY_CRITICALITY"]?.trim().toLowerCase();
    let criticality: "low" | "medium" | "high" = "medium";
    if (critRaw === "low" || critRaw === "medium" || critRaw === "high") {
      criticality = critRaw;
    } else if (crossOn) {
      criticality = "high";
    }
    agentOptions.verifyCriticality = criticality;

    if (crossOn) {
      const crossModel = verifyLlm ?? opts.model;
      if (crossModel !== undefined) {
        agentOptions.verifyCross = llmCrossVerify(crossModel);
      }
    }

    const escalateOff =
      opts.skipEscalate === true ||
      process.env["ENVOY_VERIFY_ESCALATE"] === "0";
    if (!escalateOff) {
      agentOptions.onVerifyEscalate = createVerifyEscalateHandler({
        stateDir: opts.stateDir,
        ...(opts.sessionId !== undefined
          ? { sessionId: opts.sessionId }
          : {}),
      });
    }

    failureJournal = createVerifyFailureJournal(opts.stateDir);
    agentOptions.verifyFailureJournal = failureJournal;
  }

  return {
    agentOptions,
    ...(feedbackStore !== undefined ? { feedbackStore } : {}),
    ...(failureJournal !== undefined ? { failureJournal } : {}),
  };
}

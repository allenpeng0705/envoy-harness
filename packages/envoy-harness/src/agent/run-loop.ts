/**
 * The agent's main turn loop, extracted from
 * `agent.ts` in T3.1.
 *
 * **What it does (per design §3.4):**
 * 1. Append the user's prompt to the session
 *    (with the system prompt, if any, as the
 *    first message).
 * 2. Emit `agent_start`.
 * 3. Loop (bounded by `maxIterations` per phase):
 *    a. Call the model.
 *    b. Attribute cost (F7.1).
 *    c. Check the cost cap (F7.5).
 *    d. Emit `model_response`.
 *    e. Append the assistant message.
 *    f. Extract tool calls; if none → return.
 *    g. Run the tool calls through `ToolExecutor`.
 *    h. If the model said `max_tokens` → return.
 * 4. On phase exhaustion: continue up to `maxContinuationPhases`
 *    with a decomposition / wrap-up hint, else return
 *    `stopReason: "max_iterations"` (never throw).
 *
 * **Why a top-level function, not a method:** the
 * loop body is ~180 lines and the only method
 * that needs to be reachable from a "run" handle
 * (a future `ReplAgentHandle`, a CLI subcommand,
 * the test harness). Extracting it makes the
 * Agent class a thin facade (its public API
 * stays the same; `run()` is now a 1-liner
 * delegating to `runAgentLoop`).
 *
 * **Why not a `RunState` class:** the per-`run`
 * state is just `iterations` + the in-flight
 * response + the in-flight content. A class
 * with those 3 fields and a single `run()`
 * method would be 200 lines of boilerplate
 * for no testability win — the loop reads
 * them from the loop-local `let`s and
 * passes them to `agent.makeResult` at the
 * exit. A free function is the right shape
 * ("testability wins on tie").
 *
 * **Pure refactor:** the loop body is moved
 * verbatim. The behavior is identical;
 * `Agent.run(prompt)` still returns the same
 * `AgentResult`.
 */
import * as path from "node:path";

import type { ContentBlock } from "../tools/index.js";
import type { ModelResponse } from "../model.js";
import type { Agent, AgentResult } from "../agent.js";
import { injectEphemeralUserContext } from "../context/ephemeral-user-context.js";
import { assembleTurnContext } from "../context/turn-context.js";
import {
  resolveIncumbentProfileId,
  resolveInputGuard,
  resolveModelRouter,
} from "../decision/index.js";
import { createProviderAdapter } from "../llm/index.js";
import { collaborationModeBlockReason } from "../plan/tool-policy.js";
import { stripThinking } from "../util/strip-thinking.js";
import {
  durabilityRefusalMessage,
  ensureDurable,
} from "./durability.js";
import {
  fireStop,
  fireUserPromptSubmit,
} from "../hooks/lifecycle.js";
import {
  captureStep,
  describeSnapshotChange,
  type StepSnapshot,
} from "./step-snapshot.js";
import {
  DEFAULT_RETRY_POLICY,
  withRetry,
  type RetryPolicy,
} from "../llm/retry.js";
import { totalTokens } from "../context/budget.js";
import { wouldExceedCostCeiling } from "../cost.js";
import { abortReasonText } from "./brake.js";
import { compactMessagesBudget } from "./compact.js";
import { summarizeDroppedMessages } from "../protocol/session-ops.js";
import { applySoftGoalPhysiology } from "../goal/loop-hooks.js";
import { repairDanglingToolCalls } from "../session/repair.js";

/**
 * Shared abort exit: classify brake + optional transcript note.
 * Hard brakes (cost / cancel / durability) stay distinct from soft Energy.
 */
function abortedResult(
  agent: Agent,
  iterations: number,
  reason: unknown,
  opts?: {
    content?: ContentBlock[];
    /** When false, skip session.append (startup must not poison resume). */
    appendTranscript?: boolean;
  },
): AgentResult {
  agent.noteBrake(reason);
  const existing = opts?.content;
  const alreadyNoted =
    existing !== undefined &&
    existing.some(
      (b) =>
        b.type === "text" &&
        (b.text.includes("[aborted]") ||
          b.text.includes("[blocked]") ||
          b.text.includes("[model error]")),
    );
  if (alreadyNoted && existing !== undefined) {
    if (opts?.appendTranscript !== false) {
      const last = existing[existing.length - 1];
      if (
        last !== undefined &&
        last.type === "text" &&
        (last.text.includes("[aborted]") ||
          last.text.includes("[blocked]") ||
          last.text.includes("[model error]"))
      ) {
        agent.session.appendMessage("assistant", [last]);
      }
    }
    return agent.makeResult(existing, "aborted", iterations);
  }
  const note: ContentBlock = {
    type: "text",
    text: `\n\n[aborted] ${abortReasonText(reason)}`,
  };
  const content = existing !== undefined ? [...existing, note] : [note];
  if (opts?.appendTranscript !== false) {
    agent.session.appendMessage("assistant", [note]);
  }
  return agent.makeResult(content, "aborted", iterations);
}

/** Injected when a phase has ≤2 iterations left. */
const NEAR_BUDGET_HINT =
  "[system] Iteration budget for this phase is nearly exhausted. Stop broad " +
  "exploration. Prefer the task tool for remaining independent slices, or " +
  "synthesize a complete answer from evidence so far. Do not restart from scratch.";

/** Injected when starting another phase after budget exhaustion. */
const CONTINUE_HINT =
  "[system] You hit the per-phase iteration budget mid-task. Continue from " +
  "where you left off — do not restart. Finish open plan items; prefer the " +
  "task tool for independent remaining slices; then deliver a complete answer when done.";

/** Injected when starting the last allowed continuation phase. */
const LAST_PHASE_HINT =
  "[system] This is the final continuation phase. Synthesize a complete answer " +
  "from evidence gathered so far. Use the task tool only if a short focused " +
  "slice is still required. Do not restart exploration of the whole tree.";

/**
 * When estimated transcript tokens exceed the auto-compact threshold,
 * shrink with budget compact (once per model call). Escalates to a
 * short summary compact if the system message alone is over budget.
 */
async function maybeAutoCompact(agent: Agent): Promise<void> {
  const threshold = agent.autoCompactThresholdTokens;
  if (threshold <= 0) return;
  const pressure = agent.measureTokenPressure({ elevatedAt: threshold });
  if (pressure.level === "ok") return;
  const beforeTokens = pressure.estimatedTokens;
  // Prefer pressure.estimatedTokens so chrome and compact agree.
  if (beforeTokens <= threshold) return;

  const keepTokens = Math.min(agent.autoCompactKeepTokens, threshold);
  // Dry-run first: if budget alone cannot fit (system over keep),
  // escalate to LLM summary WITHOUT applying the destructive budget
  // drop first (that would discard the causal context we need to summarize).
  const preview = compactMessagesBudget(agent.session.messages, keepTokens);
  if (!preview.overBudget) {
    if (preview.droppedCount === 0) return;
    let budgeted;
    try {
      // Budget + summarize dropped prefix (not silent drop-only).
      budgeted = await agent.compactWithBudget(keepTokens, (dropped) =>
        summarizeDroppedMessages(agent, dropped),
      );
    } catch (err) {
      agent.emit({
        kind: "error",
        ts: new Date().toISOString(),
        iteration: -1,
        message: `auto-compact budget refused: ${
          err instanceof Error ? err.message : String(err)
        }`,
        severity: "hint",
      });
      return;
    }
    if (budgeted.droppedCount > 0) {
      agent.emit({
        kind: "context_compact",
        ts: new Date().toISOString(),
        strategy: "budget",
        beforeTokens,
        afterTokens: budgeted.totalTokensAfter,
        droppedCount: budgeted.droppedCount,
      });
      agent.session.recordEvent?.({
        _kind: "event",
        kind: "compact",
        at: new Date().toISOString(),
        detail: `auto:budget+summary:keep=${keepTokens}:dropped=${budgeted.droppedCount}`,
      });
      // Durability barrier: model already saw the shorter context.
      // (compactWithBudget+summarize also flushes; this is belt-and-suspenders.)
      await agent.flushSession();
    }
    return;
  }

  const beforeSummary = totalTokens(agent.session.messages);
  // Keep a short recent window; summarize the dropped prefix.
  const summaryKeep = 4;
  try {
    await agent.compactWithSummary(summaryKeep, (dropped) =>
      summarizeDroppedMessages(agent, dropped),
    );
  } catch (err) {
    // Commit-or-discard: leave history unchanged; surface as a hint.
    agent.emit({
      kind: "error",
      ts: new Date().toISOString(),
      iteration: -1,
      message: `auto-compact summary refused: ${
        err instanceof Error ? err.message : String(err)
      }`,
      severity: "hint",
    });
    return;
  }
  const afterSummary = totalTokens(agent.session.messages);
  agent.emit({
    kind: "context_compact",
    ts: new Date().toISOString(),
    strategy: "summary",
    beforeTokens: beforeSummary,
    afterTokens: afterSummary,
    droppedCount: Math.max(0, beforeSummary - afterSummary),
  });
  agent.session.recordEvent?.({
    _kind: "event",
    kind: "compact",
    at: new Date().toISOString(),
    detail: `auto:summary:keep=${summaryKeep}`,
  });
  await agent.flushSession();
}

/**
 * Run the agent's turn loop. Reads from the
 * agent's public state (model, tools, session,
 * hooks, executor, etc.) and calls back into
 * `agent.emit` and `agent.makeResult` for the
 * trace + result builder.
 *
 * **Why take `agent` as an argument, not a
 * snapshot:** the loop reads live state on every
 * iteration (the REPL can swap the model via
 * `/model`; `/sandbox` mutates the policy; the
 * hooks registry can be replaced). A snapshot
 * would freeze the loop on construction.
 *
 * @param agent the owning Agent (public surface
 *             only; the loop calls `agent.emit`,
 *             `agent.makeResult`, `agent.executor`,
 *             etc.)
 * @param prompt the user's prompt for this turn (text or content blocks)
 */
export async function runAgentLoop(
  agent: Agent,
  prompt: string | ReadonlyArray<ContentBlock>,
): Promise<AgentResult> {
  // The turn's identity exists from the moment `run()` is called — not
  // from the first await — so a host can capture it immediately and a
  // late abort can be attributed correctly.
  const turnId = agent.beginTurn();
  try {
    const result = await runAgentTurn(agent, prompt, turnId);
    // `Stop`: the main agent stopped and the user may intervene. An
    // observer event — its decision is recorded by the registry but has
    // nothing to veto at this point.
    await fireStop(agent.hooks, {
      sessionId: agent.session.id,
      stopReason: result.stopReason,
      iterations: result.iterations,
    });
    return result;
  } finally {
    agent.endTurn(turnId);
  }
}

/**
 * One turn's body. Split from {@link runAgentLoop} so the turn-identity
 * lifecycle brackets the *whole* turn (including context assembly) in a
 * `finally` — a throw during assembly must not leave the agent
 * permanently "busy".
 */
async function runAgentTurn(
  agent: Agent,
  prompt: string | ReadonlyArray<ContentBlock>,
  turnId: string,
): Promise<AgentResult> {
  // Flush background sub-agent settlement notices before the new prompt
  // and again before each model call (mid-turn DeepSeek-style steer).
  agent.flushSettlementNotices();
  // Inbox wake: claim next-step + one next-turn as the turn's user input
  // instead of appending an empty host prompt.
  const skipHostPrompt = agent.consumeInboxWakeSkipPrompt();

  // System prompt goes first (idempotent: skip if a system
  // message is already present).
  if (
    agent.systemPrompt !== undefined &&
    !agent.session.messages.some((m) => m.role === "system")
  ) {
    agent.session.appendMessage("system", [
      { type: "text", text: agent.systemPrompt },
    ]);
  }

  // Setup + SessionStart once per logical session.
  // After system so hook context sits under the stable prefix.
  {
    const startup = await agent.ensureStartupHooks();
    if (startup.blocked !== undefined) {
      const note: ContentBlock = {
        type: "text",
        text: `[blocked] startup hook refused: ${startup.blocked}`,
      };
      agent.emit({
        kind: "error",
        ts: new Date().toISOString(),
        iteration: 0,
        message: `startup hook blocked the session: ${startup.blocked}`,
      });
      // Do not append to the transcript — a durable assistant note would
      // make the next run look like a resume and skip Setup forever.
      return abortedResult(agent, 0, `startup hook refused: ${startup.blocked}`, {
        content: [note],
        appendTranscript: false,
      });
    }
  }

  // DeepSeek/Codex: inject skill catalog + memory index + plan
  // as a user-role fragment before the actual user prompt.
  const plan =
    typeof agent.session.getPlan === "function"
      ? agent.session.getPlan()
      : undefined;
  const collaborationMode = agent.session.getCollaborationMode();
  const turnCtx = await assembleTurnContext({
    cwd: agent.cwd,
    signal: agent.abortSignal,
    messages: agent.session.messages,
    injectedCitationKeys: agent.injectedCitationKeys,
    ...(agent.memoryStore !== undefined
      ? { memoryStore: agent.memoryStore }
      : {}),
    ...(agent.skills !== undefined ? { skills: agent.skills } : {}),
    ...(agent.skillCatalogDigest !== undefined
      ? { skillCatalogDigest: agent.skillCatalogDigest }
      : {}),
    ...(plan !== undefined ? { plan } : {}),
    ...(agent.goalStore !== undefined
      ? { goals: agent.goalStore.list() }
      : {}),
    collaborationMode: collaborationMode.kind,
  });
  agent.skillCatalogDigest = turnCtx.skillCatalogDigest;
  // Do not persist turn context (skills / memory index / plan) — it is
  // model-only and would show up as a phantom user bubble above the real
  // human message in EH chat UIs.

  // `UserPromptSubmit` may veto the turn before the model ever sees it.
  const promptText =
    typeof prompt === "string"
      ? prompt
      : prompt
          .filter((b): b is Extract<ContentBlock, { type: "text" }> => b.type === "text")
          .map((b) => b.text)
          .join("\n");
  const userPromptSubmit = await fireUserPromptSubmit(agent.hooks, {
    sessionId: agent.session.id,
    prompt: promptText,
  });
  if (userPromptSubmit.blocked !== undefined) {
    const note: ContentBlock = {
      type: "text",
      text: `[blocked] UserPromptSubmit hook rejected this prompt: ${userPromptSubmit.blocked}`,
    };
    agent.emit({
      kind: "error",
      ts: new Date().toISOString(),
      iteration: 0,
      message: `UserPromptSubmit hook blocked the prompt: ${userPromptSubmit.blocked}`,
    });
    return abortedResult(
      agent,
      0,
      `UserPromptSubmit hook rejected this prompt: ${userPromptSubmit.blocked}`,
      { content: [note] },
    );
  }

  // Add-on F — input guard (next to UserPromptSubmit; fail-open).
  const decisionCfg = agent.decisionConfig;
  const decisionClient = agent.decisionClient;
  if (decisionCfg !== undefined && decisionClient !== undefined) {
    const guard = await resolveInputGuard({
      config: decisionCfg,
      client: decisionClient,
      prompt: promptText,
      cwd: path.basename(agent.cwd),
      ...(agent.decisionOnRecord !== undefined
        ? { onRecord: agent.decisionOnRecord }
        : {}),
    });
    if (guard.block) {
      const reason = guard.reason ?? "blocked by decision input guard";
      const note: ContentBlock = {
        type: "text",
        text: `[blocked] ${reason}`,
      };
      agent.emit({
        kind: "error",
        ts: new Date().toISOString(),
        iteration: 0,
        message: reason,
      });
      return abortedResult(agent, 0, reason, { content: [note] });
    }

    // Add-on B — model router (turn-start; skip when host locked model).
    if (
      decisionCfg.modelRouter.enabled &&
      !agent.decisionModelHostLocked &&
      decisionCfg.modelRouter.profiles.length > 0
    ) {
      const incumbent = resolveIncumbentProfileId(decisionCfg.modelRouter, {
        ...(agent.decisionModelProfileId !== undefined
          ? { profileId: agent.decisionModelProfileId }
          : {}),
        ...(agent.decisionIncumbentProvider !== undefined
          ? { provider: agent.decisionIncumbentProvider }
          : {}),
        ...(agent.decisionIncumbentModel !== undefined
          ? { model: agent.decisionIncumbentModel }
          : {}),
      });
      // Cache a successful match so later turns stay stable.
      if (agent.decisionModelProfileId === undefined) {
        agent.decisionModelProfileId = incumbent;
      }
      const routed = await resolveModelRouter({
        config: decisionCfg,
        client: decisionClient,
        prompt: promptText,
        incumbentProfileId: incumbent,
        ...(agent.getPermissionMode !== undefined
          ? { sandbox: agent.getPermissionMode() }
          : {}),
        ...(agent.decisionOnRecord !== undefined
          ? { onRecord: agent.decisionOnRecord }
          : {}),
      });
      agent.decisionModelRouterLastChosen = routed.record.chosenProfileId;
      if (routed.applied && routed.profile !== undefined) {
        try {
          const adapter = createProviderAdapter({
            provider: routed.profile.provider,
            model: routed.profile.model,
            ...(routed.profile.baseUrl !== undefined
              ? { baseUrl: routed.profile.baseUrl }
              : {}),
          });
          agent.setModelFromRouter(adapter, routed.profileId, {
            provider: routed.profile.provider,
            model: routed.profile.model,
          });
          agent.decisionOnRecord?.(routed.record);
        } catch (err) {
          // Keep incumbent adapter; record that apply failed.
          agent.decisionOnRecord?.({
            ...routed.record,
            applied: false,
            error:
              err instanceof Error ? err.message : String(err),
          });
        }
      }
    }
  }

  if (!skipHostPrompt) {
    if (typeof prompt === "string") {
      agent.session.appendMessage("user", [{ type: "text", text: prompt }]);
    } else {
      agent.session.appendMessage("user", [...prompt]);
    }
  }
  // Durable hook context after the human prompt (hidden from chat UI).
  if (userPromptSubmit.context.length > 0) {
    agent.session.appendMessage("user", [
      { type: "text", text: userPromptSubmit.context },
    ]);
  }
  // Admit pending followup/steer/inject (DeepSeek turn-start claim).
  agent.flushInbox("turn-start");

  agent.clearTurnHints();

  // Bridge MCP clients into ToolRegistry when the host only set
  // mcpClients (no ghost catalog stubs — real governed tools only).
  await agent.ensureMcpToolsBridged();

  // F9.4: emit agent_start. The model name is the best
  // guess we have (the agent doesn't know which model
  // the adapter will use until the first call returns
  // `usage.model`; for v0 we read it from the cost
  // tracker after each response — the start event uses
  // a placeholder "unknown" if unset).
  agent.emit({
    kind: "agent_start",
    ts: new Date().toISOString(),
    sessionId: agent.session.id,
    model: agent.costTracker.currentModel,
    cwd: agent.cwd,
    tools: agent.tools.list().map((t) => t.name),
  });

  void turnId;
  /** Model calls in the current phase (bounded by `maxIterations`). */
  let phaseIterations = 0;
  /** Model calls across all phases — reported on `AgentResult`. */
  let iterations = 0;
  let continuationsUsed = 0;
  let nearBudgetHinted = false;
  // Self-healing: track how many consecutive times the model attempted
  // the SAME failing tool call, so the loop can inject a corrective
  // message and break an error spiral (weak providers often repeat a
  // nameless/malformed call instead of adapting).
  const toolFailureCounts = new Map<
    string,
    { count: number; lastError: string }
  >();
  // Distinct from failure spiral: identical *successful* tool+args
  // repeats (DeepSeek-style reminder; do not hard-block).
  const toolSuccessCounts = new Map<string, number>();
  const REPEAT_SUCCESS_REMINDER_EVERY = 3;
  let emptyResponseHinted = false;
  let turnContextInjected = false;
  let previousStep: StepSnapshot | undefined;

  phaseLoop: for (;;) {
  while (phaseIterations < agent.maxIterations) {
    if (agent.abortController.signal.aborted) {
      return abortedResult(
        agent,
        iterations,
        agent.abortController.signal.reason ?? "aborted",
      );
    }
    phaseIterations++;
    iterations++;

    // Near the end of a phase: ask the model to wrap up or fan out via Task.
    if (
      !nearBudgetHinted &&
      agent.maxIterations - phaseIterations <= 1
    ) {
      nearBudgetHinted = true;
      agent.session.appendMessage("user", [
        { type: "text", text: NEAR_BUDGET_HINT },
      ]);
      agent.emit({
        kind: "error",
        ts: new Date().toISOString(),
        iteration: iterations,
        message: "iteration budget nearly exhausted — wrap-up hint injected",
      });
    }

    // Mid-turn settlement: children that finished during the previous
    // tool batch become visible before this model call.
    agent.flushSettlementNotices();
    // Mid-turn steer/inject: next-step inbox messages only.
    agent.flushInbox("step");

    // 1. Call the model.
    let response: ModelResponse;
    try {
      const messagesForModel =
        !turnContextInjected && turnCtx.text.length > 0
          ? injectEphemeralUserContext(
              agent.session.messages,
              turnCtx.text,
            )
          : agent.session.messages;
      if (!turnContextInjected) turnContextInjected = true;

      // IMMUTABLE PER-STEP SNAPSHOT. Everything this iteration uses —
      // model, tool list, sandbox policy, collaboration mode, retry
      // policy — is captured once here. A `/model` or `/sandbox` swap
      // that lands mid-iteration is adopted at the NEXT boundary, so one
      // request can never mix a pre-change model with a post-change
      // policy (a turn that is neither configuration, and not
      // replayable).
      const step = captureStep(agent, {
        turnId,
        iteration: iterations,
        filterTools: (tools) =>
          tools.filter((t) => {
            if (
              collaborationModeBlockReason(
                agent.session.getCollaborationMode().kind,
                t.name,
              ) !== undefined
            ) {
              return false;
            }
            // Wave 1: hide deferred tools until tool_search grants them.
            if (
              agent.toolSearchEnabled &&
              !agent.isToolVisibleToModel(t)
            ) {
              return false;
            }
            return true;
          }),
      });
      const changed = describeSnapshotChange(previousStep, step);
      if (changed !== undefined) {
        agent.emit({
          kind: "error",
          ts: new Date().toISOString(),
          iteration: iterations,
          message: `step configuration changed (${changed}); applying from this iteration`,
        });
      }
      previousStep = step;

      const toolsForModel = step.tools;
      // Token control: shrink oversized transcripts before the next
      // model call (at most once per iteration via threshold check).
      await maybeAutoCompact(agent);

      // DURABILITY BARRIER. Everything the model is about to see must be
      // on disk before it acts on it again: if we crash after this
      // request, a resume must replay the exact transcript the model was
      // given. Without this, a crash could leave a `tool_call` durably
      // logged with its result missing — for a tool that already ran.
      {
        const durable = await ensureDurable(agent.session);
        if (!durable.ok) {
          agent.emit({
            kind: "error",
            ts: new Date().toISOString(),
            iteration: iterations,
            message: `session persistence failed — refusing to continue: ${durable.message}`,
            severity: "failure",
          });
          const note: ContentBlock = {
            type: "text",
            text: durabilityRefusalMessage(durable.message),
          };
          return abortedResult(
            agent,
            iterations,
            `durability: ${durable.message}`,
            { content: [note] },
          );
        }
      }

      // Prefix-cache discipline (see `context/ephemeral-user-context.ts`):
      // 1. the transcript is append-only, so this request is a strict
      //    prefix-extension of the previous one;
      // 2. `promptCacheKey` pins the conversation (and every request in
      //    it) to one provider-side cache partition, so the cached
      //    prefix is actually reused instead of being re-billed.
      // Transient failures (429 / 5xx / dropped socket / timeout) are
      // the most common way a long run dies. Retry them with bounded
      // exponential backoff before surfacing an error to the user; a
      // non-transient failure (bad request, auth) is never retried.
      // Pre-call spend admission: refuse before complete() when the
      // ceiling is already hit or input-token cost alone would exceed it.
      if (agent.maxCostUsd !== undefined) {
        const spent = agent.costTracker.total();
        const inputEst = totalTokens(messagesForModel);
        if (
          wouldExceedCostCeiling({
            spentUsd: spent.costUsd,
            ceilingUsd: agent.maxCostUsd,
            model: agent.costTracker.currentModel,
            estimatedInputTokens: inputEst,
          })
        ) {
          const reason =
            `max-cost-usd pre-call refuse: $${spent.costUsd.toFixed(4)}` +
            ` (est. input ${inputEst} tok) would exceed $${agent.maxCostUsd}`;
          agent.emit({
            kind: "cost_snapshot",
            ts: new Date().toISOString(),
            spentUsd: spent.costUsd,
            ceilingUsd: agent.maxCostUsd,
            ...(agent.warnAtUsd !== undefined
              ? { warnAtUsd: agent.warnAtUsd }
              : {}),
            level: "exceeded",
            inputTokens: spent.inputTokens,
            outputTokens: spent.outputTokens,
            ...(spent.cacheReadTokens > 0
              ? { cacheReadTokens: spent.cacheReadTokens }
              : {}),
          });
          agent.abortController.abort(reason);
          const note: ContentBlock = {
            type: "text",
            text: `[aborted] ${reason}`,
          };
          return abortedResult(agent, iterations, reason, { content: [note] });
        }
      }

      const retryPolicy: RetryPolicy = step.retryPolicy ?? DEFAULT_RETRY_POLICY;
      response = await withRetry({
        signal: agent.abortController.signal,
        policy: retryPolicy,
        attempt: () =>
          step.model.complete({
            messages: messagesForModel,
            tools: toolsForModel,
            signal: agent.abortController.signal,
            promptCacheKey: agent.session.id,
            ...(agent.assistantStreamSink !== undefined
              ? { onTextDelta: agent.assistantStreamSink }
              : {}),
          }),
        onRetry: (decision, failure) => {
          agent.emit({
            kind: "error",
            ts: new Date().toISOString(),
            iteration: iterations,
            message:
              `transient model failure (${failure.class}); retry ` +
              `${decision.retryNumber}/${retryPolicy.maxRetries} in ${decision.delayMs}ms — ${decision.reason}`,
            severity: "hint",
          });
          // Durable: the trace above is disabled by default
          // (`NullTracer`), so without this a session that survived a
          // rate-limit storm looks identical to one that never hit
          // trouble when it is later resumed.
          agent.session.recordDiagnostic?.({
            kind: "retry",
            at: new Date().toISOString(),
            iteration: iterations,
            failureClass: failure.class,
            retryNumber: decision.retryNumber,
            delayMs: decision.delayMs,
            detail: decision.reason,
          });
        },
        onGiveUp: (refusal, failure) => {
          // Distinguish "we ran out of attempts" from "the turn was
          // cancelled mid-backoff": the first is a failure the user must
          // know about, the second is expected.
          const aborted = agent.abortController.signal.aborted;
          agent.session.recordDiagnostic?.({
            kind: aborted ? "retry-abandoned" : "retry-exhausted",
            at: new Date().toISOString(),
            iteration: iterations,
            failureClass: failure.class,
            detail: refusal.reason,
          });
        },
      });
    } catch (err) {
      if (agent.abortController.signal.aborted) {
        return abortedResult(
          agent,
          iterations,
          agent.abortController.signal.reason ?? "aborted",
        );
      }
      // A failure that survived retry (non-transient, or retries
      // exhausted) is surfaced as a synthetic assistant message so the
      // user sees it in the transcript and the loop exits cleanly.
      // Non-transient errors are deliberately NOT retried: retrying a
      // 400 or an auth failure only doubles the wait before the user
      // sees the real problem.
      const message = (err as Error).message ?? String(err);
      agent.emit({
        kind: "error",
        ts: new Date().toISOString(),
        iteration: iterations,
        message: `model error: ${message}`,
      });
      const note: ContentBlock = {
        type: "text",
        text: `[model error] ${message}`,
      };
      return abortedResult(agent, iterations, `model error: ${message}`, {
        content: [note],
      });
    }

    // Self-healing: an empty response (no text, no tools) is almost
    // always a provider hiccup. Hint the model once and continue
    // instead of ending the turn with nothing.
    if (response.content.length === 0 && !emptyResponseHinted) {
      emptyResponseHinted = true;
      const hint =
        "[system] Your previous response was empty. Please answer the user's request now — either reply directly or call a tool.";
      agent.session.appendMessage("user", [{ type: "text", text: hint }]);
      agent.emit({
        kind: "error",
        ts: new Date().toISOString(),
        iteration: iterations,
        message: "empty model response — retrying with a hint",
        severity: "hint",
      });
      continue;
    }

    // 1b. F7.1: cost attribution. The model reports usage; the
    // Agent attributes it to the right model (each model has
    // its own price). Unknown model + missing usage = 0 cost
    // (graceful default for FakeModel / local).
    if (agent.abortController.signal.aborted) {
      return abortedResult(
        agent,
        iterations,
        agent.abortController.signal.reason ?? "aborted",
        { content: [...response.content] },
      );
    }

    if (response.usage) {
      agent.costTracker.addUsage(
        {
          inputTokens: response.usage.inputTokens,
          outputTokens: response.usage.outputTokens,
          ...(response.usage.cacheReadTokens !== undefined
            ? { cacheReadTokens: response.usage.cacheReadTokens }
            : {}),
        },
        response.model,
      );
      const total = agent.costTracker.total();
      const level = agent.costTracker.snapshotLevel();
      agent.emit({
        kind: "cost_snapshot",
        ts: new Date().toISOString(),
        spentUsd: total.costUsd,
        ...(agent.maxCostUsd !== undefined
          ? { ceilingUsd: agent.maxCostUsd }
          : {}),
        ...(agent.warnAtUsd !== undefined ? { warnAtUsd: agent.warnAtUsd } : {}),
        level,
        inputTokens: total.inputTokens,
        outputTokens: total.outputTokens,
        ...(total.cacheReadTokens > 0
          ? { cacheReadTokens: total.cacheReadTokens }
          : {}),
      });
    }

    // 1c. F7.5: cost cap. After every usage attribution, check
    // against the cap. The cap is checked DURING the run, not
    // at the end — that's the whole point of a cap. Abort
    // cleanly; the result still has the cost up to this point.
    if (agent.maxCostUsd !== undefined) {
      const total = agent.costTracker.total();
      if (total.costUsd > agent.maxCostUsd) {
        const reason = `max-cost-usd exceeded: $${total.costUsd.toFixed(4)} > $${agent.maxCostUsd}`;
        agent.emit({
          kind: "cost_snapshot",
          ts: new Date().toISOString(),
          spentUsd: total.costUsd,
          ceilingUsd: agent.maxCostUsd,
          ...(agent.warnAtUsd !== undefined
            ? { warnAtUsd: agent.warnAtUsd }
            : {}),
          level: "exceeded",
          inputTokens: total.inputTokens,
          outputTokens: total.outputTokens,
          ...(total.cacheReadTokens > 0
            ? { cacheReadTokens: total.cacheReadTokens }
            : {}),
        });
        agent.abortController.abort(reason);
        // Surface the abort reason in the transcript AND the
        // result content so the model/user sees why the run
        // stopped (v0 omitted this — the user saw a silent
        // "aborted" stop reason with the last response text).
        return abortedResult(agent, iterations, reason, {
          content: [...response.content],
        });
      }
    }

    // F9.4: emit model_response (after cost attribution
    // so the event matches what the agent saw).
    agent.emit({
      kind: "model_response",
      ts: new Date().toISOString(),
      iteration: iterations,
      stopReason: response.stopReason,
      content: response.content,
      ...(response.usage ? { usage: response.usage } : {}),
    });

    // 2. Append the assistant message. Tool-call ids are normalized to
    //    non-empty unique values BEFORE storage: some providers (MiniMax,
    //    weaker local models) emit `id: ""` or reuse ids across turns,
    //    which the API rejects (`400 duplicate tool_call id` / invalid
    //    params) and which breaks tool_result attribution. Normalizing
    //    here keeps the session + wire formats consistent.
    const normalizedContent = normalizeToolCallIds(response.content);
    agent.session.appendMessage("assistant", normalizedContent);

    // 3. Extract tool calls.
    const toolCalls = normalizedContent.filter(
      (b): b is Extract<ContentBlock, { type: "tool_call" }> =>
        b.type === "tool_call",
    );

    // 4. No tool calls → done — unless the reply is thinking-only
    //    (models often end_turn inside `<think>` without writing the
    //    user-facing answer). Treat that like an empty response and
    //    ask once for a real reply. If it still won't produce visible
    //    text, return an explicit fallback so hosts don't show a blank
    //    bubble (and don't treat the turn as "success with no content").
    if (toolCalls.length === 0) {
      const visible = visibleTextFromContent(normalizedContent);
      if (visible.length === 0 && !emptyResponseHinted) {
        emptyResponseHinted = true;
        const hint =
          "[system] Your previous response had no user-visible answer (only private reasoning, or it was empty). Please answer the user's request now in plain text — do not put the answer only inside thinking tags.";
        agent.session.appendMessage("user", [{ type: "text", text: hint }]);
        agent.emit({
          kind: "error",
          ts: new Date().toISOString(),
          iteration: iterations,
          message: "thinking-only model response — retrying with a hint",
        });
        continue;
      }
      if (visible.length === 0) {
        const fallback: ContentBlock[] = [
          {
            type: "text",
            text: "(No visible reply was produced after retrying. Please try again or rephrase.)",
          },
        ];
        agent.session.appendMessage("assistant", fallback);
        return agent.makeResult(
          fallback,
          normalizeStopReason(response.stopReason),
          iterations,
        );
      }
      agent.maybeQueueGoalRound();
      return agent.makeResult(
        response.content,
        normalizeStopReason(response.stopReason),
        iterations,
      );
    }

    // 5. Execute the tool calls. F10.2: when
    // ALL the calls are `task` (sub-agents),
    // run them in parallel — each sub-agent
    // gets its own session with no shared
    // state, so there's nothing to order by.
    // Mixed iterations (some `task` + some
    // `bash`) stay serial (bash is
    // order-dependent). The model's pattern
    // is the driver; the host doesn't opt in.
    await agent.executor.executeMany(toolCalls, iterations);

    // Hard brake: sub-agent cost (or host cancel) may abort during tools.
    // Exit before another model call — do not wait for the next loop poll.
    if (agent.abortController.signal.aborted) {
      // Close any remaining dangling tool_calls (serial mid-execute gaps).
      const repaired = repairDanglingToolCalls(agent.session.messages);
      if (repaired.repaired > 0) {
        agent.session.replaceMessages(repaired.messages);
      }
      return abortedResult(
        agent,
        iterations,
        agent.abortController.signal.reason ?? "aborted",
      );
    }

    // 5b. Self-healing: detect repeated identical tool failures and
    // inject a corrective message so the model changes approach instead
    // of looping on the same error (e.g. a nameless bash call).
    // Also remind on identical *successful* repeats (separate streak).
    const successfulToolNames: string[] = [];
    for (const call of toolCalls) {
      const result = findToolResult(agent.session.messages, call.id);
      const signature = `${call.name}\u0000${JSON.stringify(call.args)}`;
      if (result === undefined) {
        continue;
      }
      if (result.isError === true) {
        toolSuccessCounts.delete(signature);
        const errorText =
          typeof result.content === "string"
            ? result.content
            : JSON.stringify(result.content);
        const prev = toolFailureCounts.get(signature);
        const count = (prev?.count ?? 0) + 1;
        toolFailureCounts.set(signature, { count, lastError: errorText });
        if (count % 2 === 0) {
          const corrective =
            `[system] You attempted tool \`${call.name}\` with the same arguments ${count} times and it failed each time with: ${errorText}. ` +
            `Do NOT repeat that exact call — change your approach (different arguments, a different tool, or answer directly).`;
          agent.session.appendMessage("user", [
            { type: "text", text: corrective },
          ]);
          agent.emit({
            kind: "error",
            ts: new Date().toISOString(),
            iteration: iterations,
            message: `tool call loop detected (${call.name}) — corrective hint injected`,
          });
        }
        continue;
      }
      successfulToolNames.push(call.name);
      // Success: reset failure streak; bump success streak.
      toolFailureCounts.delete(signature);
      const successCount = (toolSuccessCounts.get(signature) ?? 0) + 1;
      toolSuccessCounts.set(signature, successCount);
      if (
        successCount >= REPEAT_SUCCESS_REMINDER_EVERY &&
        successCount % REPEAT_SUCCESS_REMINDER_EVERY === 0
      ) {
        const reminder =
          `[system] You called tool \`${call.name}\` with the same arguments ${successCount} times successfully. ` +
          `If you already have what you need, stop repeating that call and continue with the next step or answer.`;
        agent.session.appendMessage("user", [{ type: "text", text: reminder }]);
      }
    }

    // Wave 11.2 — soft Objective Energy debit/recharge (never aborts the turn).
    if (agent.goalStore !== undefined) {
      const soft = applySoftGoalPhysiology({
        store: agent.goalStore,
        toolNames: toolCalls.map((c) => c.name),
        successfulToolNames,
        emit: (e) => {
          agent.emit({
            kind: "goal_physiology",
            ts: new Date().toISOString(),
            phase: e.phase,
            goalId: e.goalId,
            energy: e.energy,
            ...(e.detail !== undefined ? { detail: e.detail } : {}),
            ...(e.relevance !== undefined ? { relevance: e.relevance } : {}),
            ...(e.quiescence !== undefined
              ? { quiescence: e.quiescence }
              : {}),
            ...(e.quiescenceKind !== undefined
              ? { quiescenceKind: e.quiescenceKind }
              : {}),
            ...(e.cost !== undefined ? { cost: e.cost } : {}),
          });
        },
      });
      if (soft.hint !== undefined) {
        agent.session.appendMessage("user", [
          { type: "text", text: soft.hint },
        ]);
      }
    }

    // If model said "max_tokens" and we have tool calls, treat
    // as end-of-turn; the agent shouldn't loop on a truncated
    // response. The transcript still has the tool results, so
    // a follow-up `run()` would see them.
    if (response.stopReason === "max_tokens") {
      return agent.makeResult(response.content, "max_tokens", iterations);
    }
  }

  // Phase budget exhausted — continue with a fresh budget, or stop cleanly.
  if (continuationsUsed < agent.maxContinuationPhases) {
    continuationsUsed++;
    const lastPhase = continuationsUsed >= agent.maxContinuationPhases;
    const hint = lastPhase ? LAST_PHASE_HINT : CONTINUE_HINT;
    agent.session.appendMessage("user", [{ type: "text", text: hint }]);
    agent.emit({
      kind: "error",
      ts: new Date().toISOString(),
      iteration: iterations,
      message: lastPhase
        ? "iteration budget exhausted — final-phase synthesize hint injected"
        : `iteration budget exhausted — continuation ${continuationsUsed}/${agent.maxContinuationPhases} injected`,
    });
    phaseIterations = 0;
    nearBudgetHinted = false;
    continue phaseLoop;
  }

  return agent.makeResult([], "max_iterations", iterations);
  } // phaseLoop
}

/** Find the `tool_result` message for a tool call id (most recent first). */
function findToolResult(
  messages: ReadonlyArray<{ role: string; content: ReadonlyArray<ContentBlock> }>,
  callId: string,
): { content: unknown; isError: boolean } | undefined {
  for (let i = messages.length - 1; i >= 0; i -= 1) {
    const m = messages[i];
    if (m === undefined || m.role !== "tool") continue;
    for (const b of m.content) {
      if (
        b.type === "tool_result" &&
        b.toolCallId === callId
      ) {
        return { content: b.content, isError: b.isError };
      }
    }
  }
  return undefined;
}

/**
 * Normalize the model's `stopReason` into our
 * `AgentResult` union. `tool_use` from the model
 * means "I want to call a tool"; we keep that
 * semantic so callers can distinguish "I just
 * want to call one tool" from "I'm done talking".
 *
 * v0 is a no-op (the model's stopReason is already
 * a valid `AgentResult["stopReason"]`). The
 * indirection is here so a future normalization
 * (e.g. mapping `stop_sequence` to a richer set)
 * has a single chokepoint.
 */
function normalizeStopReason(
  modelReason: ModelResponse["stopReason"],
): AgentResult["stopReason"] {
  return modelReason;
}

/** Join text blocks and strip thinking wrappers → user-visible reply. */
function visibleTextFromContent(
  content: ReadonlyArray<ContentBlock>,
): string {
  const raw = content
    .filter((b): b is Extract<ContentBlock, { type: "text" }> => b.type === "text")
    .map((b) => b.text)
    .join("\n");
  return stripThinking(raw);
}

/**
 * Rewrite tool-call ids to be non-empty and unique within one assistant
 * message: empty ids become `call_N`, repeated ids become a fresh
 * `call_N`. Non-empty unique ids are preserved.
 */
function normalizeToolCallIds(
  content: ReadonlyArray<ContentBlock>,
): ContentBlock[] {
  const seen = new Set<string>();
  let generated = 0;
  return content.map((block) => {
    if (block.type !== "tool_call") return block;
    const rawId = typeof block.id === "string" ? block.id.trim() : "";
    if (rawId.length > 0 && !seen.has(rawId)) {
      seen.add(rawId);
      return block;
    }
    generated += 1;
    let candidate = `call_${generated}`;
    while (seen.has(candidate)) {
      generated += 1;
      candidate = `call_${generated}`;
    }
    seen.add(candidate);
    return { ...block, id: candidate };
  });
}

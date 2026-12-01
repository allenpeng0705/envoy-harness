/**
 * Shared session operations for protocol + REPL parity
 * (review, init, summarize, plan, memory formatting).
 */

import { promises as fs } from "node:fs";
import * as path from "node:path";

import type { Agent } from "../agent.js";
import type { MemoryStore } from "../memories/store.js";
import {
  applyTransition,
  createPlanState,
  PlanTransitionError,
  type PlanState,
  type PlanTransition,
} from "../plan/index.js";
import {
  createCollaborationModeState,
  type ModeKind,
} from "../plan/mode-kind.js";
import type { ContentBlock, Message } from "../tools/types.js";
import type { SubagentRecord } from "../subagent/types.js";
import type { Session } from "../session.js";
import { runGitDiff } from "./git-runner.js";

/**
 * The instruction every compaction summarizer uses.
 *
 * **This is the single source of truth.** It was previously duplicated: a
 * copy lived here and another inline in the REPL's `/compact --summarize`.
 * Two copies of a prompt drift, and the drift is invisible — the REPL and
 * the ACP host would silently summarize with different priorities.
 *
 * **Why it asks for causal content, not a fact list.** Compaction is
 * exactly where a session loses *how the present follows from the past*.
 * The dropped messages are the only record of why a decision was made,
 * what it depended on, and what it invalidated; a summary that keeps only
 * "what is true" preserves facts while severing the trajectory that gives
 * them meaning. A later reader (or the model itself after a resume) then
 * cannot tell a settled decision from a coincidence, or a superseded
 * approach from a live one.
 *
 * So the ordering below is deliberate: decisions and their reasons first,
 * facts third. Six sentences/bullets keeps the injected summary from
 * growing the very context compaction exists to shrink.
 */
export const SUMMARIZE_SYSTEM =
  "You are a session summarizer. Condense the dropped conversation below so " +
  "that a later reader can continue this work without it. Preserve, in this " +
  "order of importance: (1) decisions that were made and the reason for each " +
  "— what it depended on or responded to; (2) what those decisions " +
  "superseded, invalidated, or ruled out; (3) facts, file paths, and " +
  "constraints that remain true; (4) questions still open. Prefer causal " +
  "phrasing (\"chose X because Y failed\") over a flat list of facts: a " +
  "summary that says what is true but not how it came to be true is not " +
  "sufficient. Be concise — at most 6 sentences or 6 bullets. Output ONLY " +
  "the summary, with no preamble.";

const INIT_SYSTEM_PROMPT = `You are an AGENTS.md generator.
Examine the current working directory and write a concise AGENTS.md (max 200 lines) that captures:
- The project's purpose (what it does, in 1-2 sentences)
- The tech stack (language, framework, key dependencies)
- The build / test / lint commands
- Code style conventions (if you can infer them)
- Anything unusual about the project that an AI agent would need to know.

Output ONLY the AGENTS.md content (markdown). No preamble.`;

const INIT_USER_PROMPT =
  "Examine the current working directory and write an AGENTS.md.";

const REVIEW_SYSTEM_PROMPT = `You are a code reviewer for a software project.
Examine the provided git diff carefully and write a structured review with findings, missing tests, style notes, and an overall summary.
Be specific. Quote relevant code. Do NOT write preamble — start with findings.`;

const REVIEW_MAX_DIFF_CHARS = 200_000;

function extractText(content: ReadonlyArray<ContentBlock>): string {
  return content
    .filter((b) => b.type === "text")
    .map((b) => b.text)
    .join("\n")
    .trim();
}

/**
 * LLM summarizer for compact --summarize / auto-compact escalate.
 * Bills `usage` into the agent's CostTracker and emits `cost_snapshot`
 * so summarization cannot burn unbounded spend off the books.
 */
export async function summarizeDroppedMessages(
  agent: Agent,
  dropped: ReadonlyArray<Message>,
): Promise<string> {
  const { formatDroppedOutline, scoreCompactionSummary } = await import(
    "../agent/compact-quality.js"
  );
  const outline = formatDroppedOutline(dropped, agent.session.id);
  const body = dropped
    .map((m) => `${m.role}: ${JSON.stringify(m.content)}`)
    .join("\n");
  const text =
    outline.length > 0
      ? `${outline}\n\nDropped messages:\n${body}`
      : body;
  const result = await agent.getModel().complete({
    messages: [
      {
        role: "system",
        content: [{ type: "text", text: SUMMARIZE_SYSTEM }],
      },
      { role: "user", content: [{ type: "text", text }] },
    ],
    tools: [],
  });
  if (result.usage) {
    // Refuse billing that would push past the hard ceiling (same rule as
    // the run loop). Prefer failing compact over silently exceeding.
    if (agent.maxCostUsd !== undefined) {
      const projected = agent.costTracker.projectAddUsage(
        {
          inputTokens: result.usage.inputTokens,
          outputTokens: result.usage.outputTokens,
          ...(result.usage.cacheReadTokens !== undefined
            ? { cacheReadTokens: result.usage.cacheReadTokens }
            : {}),
        },
        result.model,
      );
      if (projected.costUsd > agent.maxCostUsd) {
        const actual = agent.costTracker.total();
        const reason =
          `max-cost-usd exceeded: compact summarize would reach ` +
          `$${projected.costUsd.toFixed(4)} > $${agent.maxCostUsd}`;
        agent.noteBrake(reason);
        agent.emit({
          kind: "cost_snapshot",
          ts: new Date().toISOString(),
          // Actual tracker spend — projection is separate.
          spentUsd: actual.costUsd,
          projectedUsd: projected.costUsd,
          ceilingUsd: agent.maxCostUsd,
          ...(agent.warnAtUsd !== undefined
            ? { warnAtUsd: agent.warnAtUsd }
            : {}),
          level: "exceeded",
          inputTokens: actual.inputTokens,
          outputTokens: actual.outputTokens,
          ...(actual.cacheReadTokens > 0
            ? { cacheReadTokens: actual.cacheReadTokens }
            : {}),
        });
        agent.abortController.abort(reason);
        throw new Error(reason);
      }
    }
    agent.costTracker.addUsage(
      {
        inputTokens: result.usage.inputTokens,
        outputTokens: result.usage.outputTokens,
        ...(result.usage.cacheReadTokens !== undefined
          ? { cacheReadTokens: result.usage.cacheReadTokens }
          : {}),
      },
      result.model,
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
  const summary = extractText(result.content);
  // Continuity gate: refuse empty-feeling summaries that drop distinctive tokens.
  if (summary.trim().length > 0 && dropped.length > 0) {
    const scored = scoreCompactionSummary(dropped, summary);
    if (!scored.ok) {
      throw new Error(
        `compaction summary failed quality gate ` +
          `(score=${scored.score.toFixed(3)}, ` +
          `covered=${scored.coveredTokens}/${scored.totalTokens})`,
      );
    }
    // Surface score for v3 forensic `recordCompaction` via #postCompact.
    agent.lastCompactionScore = scored.score;
  }
  return summary;
}

/** Model review of git diff (REPL /review parity). */
export async function runSessionReview(
  agent: Agent,
  cwd: string,
  staged: boolean,
): Promise<string> {
  const diff = runGitDiff(cwd, { staged });
  if (diff.stderr.length > 0 && diff.exitCode !== 0 && diff.exitCode !== 1) {
    throw new Error(diff.stderr.trim());
  }
  const stdout = diff.stdout.trim();
  if (stdout.length === 0) {
    return "no changes to review";
  }
  let diffText = stdout;
  if (diffText.length > REVIEW_MAX_DIFF_CHARS) {
    diffText =
      diffText.slice(0, REVIEW_MAX_DIFF_CHARS) +
      `\n\n[truncated to ${REVIEW_MAX_DIFF_CHARS} chars]`;
  }
  const result = await agent.getModel().complete({
    messages: [
      {
        role: "system",
        content: [{ type: "text", text: REVIEW_SYSTEM_PROMPT }],
      },
      {
        role: "user",
        content: [
          {
            type: "text",
            text: `Examine the following git diff and write the code review.\n\n${diffText}`,
          },
        ],
      },
    ],
    tools: [],
  });
  const review = extractText(result.content);
  if (review.length === 0) {
    throw new Error("model returned no review text");
  }
  return review;
}

/** Generate AGENTS.md (REPL /init parity). */
export async function runSessionInit(
  agent: Agent,
  cwd: string,
): Promise<{ path: string; lines: number; preview: string }> {
  if (agent.getPermissionMode() === "read-only") {
    throw new Error(
      "session is read-only (use /sandbox workspace-write first)",
    );
  }
  const target = path.join(cwd, "AGENTS.md");
  const result = await agent.getModel().complete({
    messages: [
      {
        role: "system",
        content: [{ type: "text", text: INIT_SYSTEM_PROMPT }],
      },
      { role: "user", content: [{ type: "text", text: INIT_USER_PROMPT }] },
    ],
    tools: [],
  });
  const text = extractText(result.content);
  if (text.length === 0) {
    throw new Error("model returned no text");
  }
  await fs.writeFile(target, text + "\n", "utf-8");
  const lines = text.split("\n").length;
  return {
    path: target,
    lines,
    preview: `wrote AGENTS.md: ${target} (${lines} lines)`,
  };
}

export type PlanAction =
  | "enter"
  | "show"
  | "edit"
  | "propose"
  | "approve"
  | "reject"
  | "exit";

/** Plan lifecycle (REPL /plan parity). */
export function runPlanAction(
  session: Session,
  action: PlanAction,
  text?: string,
  reason?: string,
): string {
  const current = session.getPlan() ?? createPlanState();
  try {
    switch (action) {
      case "enter": {
        const next = applyTransition(current, { kind: "enter" });
        session.setPlan(next);
        session.setCollaborationMode(createCollaborationModeState("plan"));
        return `plan mode: entered (status: ${next.reviewStatus})`;
      }
      case "show": {
        if (!current.active) {
          return "(no active plan; use /plan enter to start)";
        }
        if (current.planText.length === 0) {
          return `(plan is empty, status: ${current.reviewStatus}; use /plan edit <text>)`;
        }
        const rej = current.rejectionReason
          ? `, rejected: ${current.rejectionReason}`
          : "";
        return [
          `--- plan (${current.reviewStatus}, updated ${current.updatedAt}${rej}) ---`,
          current.planText,
          "---",
        ].join("\n");
      }
      case "edit": {
        if (text === undefined || text.length === 0) {
          throw new Error("usage: /plan edit <text>");
        }
        const next = applyTransition(current, {
          kind: "edit",
          planText: text,
        });
        session.setPlan(next);
        return `plan updated (${text.length} chars, status reverted to draft)`;
      }
      case "propose": {
        const next = applyTransition(current, { kind: "propose" });
        session.setPlan(next);
        return `plan proposed (status: ${next.reviewStatus})`;
      }
      case "approve": {
        const next = applyTransition(current, { kind: "approve" });
        session.setPlan(next);
        session.setCollaborationMode(createCollaborationModeState("default"));
        return "plan approved (injected on next model call; collaboration mode default)";
      }
      case "reject": {
        const transition: PlanTransition =
          reason !== undefined && reason.length > 0
            ? { kind: "reject", reason }
            : { kind: "reject" };
        const next = applyTransition(current, transition);
        session.setPlan(next);
        return reason !== undefined && reason.length > 0
          ? `plan rejected: ${reason}`
          : "plan rejected";
      }
      case "exit": {
        const next = applyTransition(current, { kind: "exit" });
        session.setPlan(next);
        session.setCollaborationMode(createCollaborationModeState("default"));
        return "plan mode: exited (plan preserved for audit)";
      }
      default:
        throw new Error(`unknown plan action: ${action}`);
    }
  } catch (err) {
    if (err instanceof PlanTransitionError) {
      throw new Error(err.message);
    }
    throw err;
  }
}

/** R4.6 — collaboration mode switch (Plan / Default / Review). */
export function runCollaborationModeAction(
  session: Session,
  kind?: ModeKind | string,
): string {
  if (kind === undefined || kind.length === 0) {
    const current = session.getCollaborationMode();
    return `collaboration mode: ${current.kind} (updated ${current.updatedAt})`;
  }
  if (kind !== "default" && kind !== "plan" && kind !== "review") {
    throw new Error("usage: /mode <default|plan|review>");
  }
  session.setCollaborationMode(createCollaborationModeState(kind));
  if (kind === "plan") {
    const plan = session.getPlan() ?? createPlanState();
    if (!plan.active) {
      session.setPlan(applyTransition(plan, { kind: "enter" }));
    }
  } else if (kind === "default" || kind === "review") {
    // Leaving plan collaboration mode does not clear PlanState —
    // use /plan exit for that. Review is tool-policy only.
  }
  return `collaboration mode: ${kind}`;
}

/** Ensure plan document is active without resetting collaboration mode. */
export function ensurePlanDocumentActive(session: Session): void {
  const plan = session.getPlan() ?? createPlanState();
  if (!plan.active) {
    session.setPlan(applyTransition(plan, { kind: "enter" }));
  }
}

export function formatSubagentRecords(
  records: ReadonlyArray<SubagentRecord>,
): string {
  if (records.length === 0) {
    return "no sub-agents spawned in this session";
  }
  const running = records.filter((r) => r.status === "running").length;
  const lines = [
    `sub-agents: ${records.length} (${running} running)`,
    ...records.map((r) => {
      const icon =
        r.status === "running"
          ? "▶"
          : r.status === "completed"
            ? "✓"
            : r.status === "failed"
              ? "✗"
              : "?";
      const short =
        r.sessionId.length > 8
          ? `${r.sessionId.slice(0, 8)}…`
          : r.sessionId;
      const cost =
        r.costUsd !== undefined ? ` $${r.costUsd.toFixed(4)}` : "";
      const dur =
        r.durationMs !== undefined ? ` ${(r.durationMs / 1000).toFixed(1)}s` : "";
      const obj =
        r.objective.length > 50
          ? `${r.objective.slice(0, 50)}…`
          : r.objective;
      return `  ${icon}  ${r.capabilityTag}  ${short}${cost}${dur}  ${obj}`;
    }),
  ];
  return lines.join("\n");
}

/**
 * Wire-friendly projection of the sub-agent records.
 *
 * **Why this exists alongside the formatted text.** `formatSubagentRecords`
 * shortens the id (`abcd1234…`) because it is meant for a human reading a
 * terminal. But the id is the handle the control methods
 * (`session/agent_message` / `session/agent_interrupt`) require, so a UI
 * that only had the text could never recover it and every steering call
 * would miss. This returns the full id — plus the fields a UI needs to
 * render and enable/disable controls — so no client has to parse prose to
 * find an identifier.
 */
export function subagentRecordsToWire(
  records: ReadonlyArray<SubagentRecord>,
  resolve: (id: string) => { steerable: boolean; outputPreview?: string },
): Array<{
  id: string;
  capabilityTag: string;
  objective: string;
  status: SubagentRecord["status"];
  startedAt: string;
  completedAt?: string;
  costUsd?: number;
  durationMs?: number;
  /** True when a control call for this id would currently reach a handle. */
  steerable: boolean;
  /** Tail of the child's live output, when it is still running and has any. */
  outputPreview?: string;
}> {
  return records.map((r) => {
    const { steerable, outputPreview } = resolve(r.sessionId);
    return {
      id: r.sessionId,
      capabilityTag: r.capabilityTag,
      objective: r.objective,
      status: r.status,
      startedAt: r.startedAt,
      ...(r.completedAt !== undefined ? { completedAt: r.completedAt } : {}),
      ...(r.costUsd !== undefined ? { costUsd: r.costUsd } : {}),
      ...(r.durationMs !== undefined ? { durationMs: r.durationMs } : {}),
      steerable,
      ...(outputPreview !== undefined ? { outputPreview } : {}),
    };
  });
}

export async function runMemoryOp(
  store: MemoryStore,
  op: "list" | "read" | "add" | "consolidate" | "pin" | "off",
  name?: string,
  body?: string,
  agent?: Agent,
): Promise<string> {
  switch (op) {
    case "list": {
      const list = await store.list();
      if (list.length === 0) return "(no memories)";
      return list
        .map((m) => {
          const tags = m.tags.length > 0 ? ` [${m.tags.join(", ")}]` : "";
          return `- ${m.name}${tags} — ${m.title}`;
        })
        .join("\n");
    }
    case "read": {
      if (name === undefined) throw new Error("usage: /memory read <name>");
      const mem = await store.read(name);
      if (mem === undefined) throw new Error(`memory not found: ${name}`);
      return `# ${mem.title}\n\n${mem.body}`;
    }
    case "add": {
      if (name === undefined || body === undefined || body.length === 0) {
        throw new Error("usage: /memory add <name> <body>");
      }
      const title = name
        .replace(/[-_]+/g, " ")
        .replace(/\b\w/g, (c) => c.toUpperCase());
      await store.write({
        name,
        title,
        tags: [],
        created: new Date().toISOString().slice(0, 10),
        body,
      });
      return `added: ${name}`;
    }
    case "off": {
      if (agent === undefined) {
        throw new Error("off requires a live agent");
      }
      agent.consolidateMemoriesOnEnd = false;
      return "memory consolidation disabled for this session";
    }
    case "pin": {
      if (agent === undefined) {
        throw new Error("pin requires a live agent");
      }
      const r = await agent.promoteRetainedToMemory(
        name !== undefined ? { id: name } : undefined,
      );
      if (r.promoted.length === 0) return "(no retained fragments to pin)";
      return `pinned: ${r.promoted.join(", ")}`;
    }
    case "consolidate": {
      if (agent === undefined) {
        throw new Error("consolidate requires a live agent");
      }
      const { consolidateMemories, extractMemoriesWithModel } = await import(
        "../memories/index.js"
      );
      agent.memoriesConsolidated = false;
      const r = await consolidateMemories(store, agent.session.messages, {
        extract: (msgs) =>
          extractMemoriesWithModel(agent, msgs as ReadonlyArray<Message>),
      });
      agent.memoriesConsolidated = true;
      return (
        `consolidated: added ${r.added.length}, ` +
        `duplicates ${r.duplicates.length}, rejected ${r.rejected.length}`
      );
    }
    default:
      throw new Error(`unknown memory op: ${op}`);
  }
}

export function formatPlanState(plan: PlanState | undefined): string {
  if (plan === undefined || !plan.active) {
    return "(no active plan)";
  }
  return `plan: ${plan.reviewStatus}, ${plan.planText.length} chars`;
}

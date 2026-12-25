/**
 * Host-bridged permission + user-question wiring for the agent session
 * backend (R4.1 review extraction).
 */

import type { Agent } from "../agent.js";
import { HookRegistry } from "../hooks/index.js";
import {
  createUserQuestionService,
  type UserQuestionAnswer,
  type UserQuestionService,
} from "../interaction/user-questions.js";
import { createHostBridgeUserQuestionProvider } from "../interaction/providers/host-bridge.js";
import {
  createDecisionClient,
  resolveSafeAutoAsk,
  type DecisionClient,
  type DecisionConfig,
  type InputGuardRecord,
  type ModelRouterRecord,
  type SafeAutoRecord,
} from "../decision/index.js";
import {
  shouldAskUnderAutoRun,
  type AutoRunPolicy,
} from "../permissions/auto-run.js";
import { SessionInitGuard } from "../session/lease-guard.js";
import type { PersistedSession } from "../session/persisted-session.js";
import type { AskHandler } from "../types.js";
import { installToolPermissionAskHook } from "./permission-hook.js";

/** Audit records from safe-auto / input-guard / model-router. */
export type DecisionAuditRecord =
  | SafeAutoRecord
  | InputGuardRecord
  | ModelRouterRecord;

/** Mutable decision-gate handle shared across sessions. */
export interface DecisionGateHandle {
  config: DecisionConfig;
  client: DecisionClient;
  onRecord?: (record: DecisionAuditRecord) => void;
}

export interface LiveSession {
  agent: Agent;
  abort: AbortController | undefined;
  /** Resolves pending host permission waits so cancel can unblock. */
  permissionWait:
    | {
        resolve: (decision: "allow" | "deny") => void;
      }
    | undefined;
  requestPermission:
    | ((req: {
        sessionId: string;
        toolName: string;
        description: string;
        args: unknown;
      }) => Promise<"allow" | "deny">)
    | undefined;
  /**
   * R4.1 — pending user-question waiters (questionId → resolve).
   * Cancel / abort resolves all with a cancelled answer.
   */
  userQuestionWaits: Map<
    string,
    { resolve: (answer: UserQuestionAnswer) => void }
  >;
  requestUserQuestion:
    | ((req: {
        sessionId: string;
        questionId: string;
        prompt: string;
        options?: ReadonlyArray<string>;
        recommendedIndex?: number;
        multiline?: boolean;
        multiple?: boolean;
      }) => Promise<UserQuestionAnswer>)
    | undefined;
  createdAt: number;
  modelLabel?: string;
  providerLabel?: string;
  /**
   * Session-level API base URL override.
   * `undefined` = inherit from host `getConfig` / CLI;
   * `null` = cleared via `set_model` (use env defaults);
   * string = explicit override.
   */
  baseUrlLabel?: string | null;
  /** Session-level auto-run permission policy (TUI / ACP hosts). */
  autoRun?: AutoRunPolicy;
  /** Optional System One decision gate (Laya / Jev). */
  decisionConfig?: DecisionConfig;
  decisionClient?: DecisionClient;
}

export function cancelPendingUserQuestions(live: LiveSession): void {
  for (const [, waiter] of live.userQuestionWaits) {
    waiter.resolve({
      value: "",
      cancelled: true,
      cancelledReason: "aborted",
    });
  }
  live.userQuestionWaits.clear();
}

/**
 * Mid-turn steer that does **not** cancel pending ask_user / permission
 * waits (Codex `preserveOnSteer`). Use this instead of aborting the turn
 * when the host delivers a follow-up while a verification prompt is open.
 */
export function steerPreservingAsks(
  live: LiveSession,
  content: string | ReadonlyArray<import("../tools/types.js").ContentBlock>,
): void {
  live.agent.steer(content);
}

/**
 * Cancel the in-flight turn without disposing the agent.
 * Prefer {@link Agent.cancelTurn}; fall back to `abort` for minimal
 * protocol test doubles that only stub teardown.
 */
export function cancelLiveTurn(live: LiveSession, reason: string): void {
  const agent = live.agent as {
    cancelTurn?: (reason?: unknown) => void;
    abort?: (reason?: unknown) => void;
  };
  if (typeof agent.cancelTurn === "function") {
    agent.cancelTurn(reason);
    return;
  }
  agent.abort?.(reason);
}

export function abortAsUserQuestionCancel(
  signal: AbortSignal,
): Promise<UserQuestionAnswer> {
  return new Promise((resolve) => {
    if (signal.aborted) {
      resolve({ value: "", cancelled: true, cancelledReason: "aborted" });
      return;
    }
    signal.addEventListener(
      "abort",
      () =>
        resolve({ value: "", cancelled: true, cancelledReason: "aborted" }),
      { once: true },
    );
  });
}

export function abortAsDeny(signal: AbortSignal): Promise<"deny"> {
  return new Promise((resolve) => {
    if (signal.aborted) {
      resolve("deny");
      return;
    }
    signal.addEventListener("abort", () => resolve("deny"), { once: true });
  });
}

export function wireHostUserQuestions(
  live: LiveSession,
  sessionId: string,
): UserQuestionService {
  const userQuestions = createUserQuestionService();
  userQuestions.registerProvider(
    createHostBridgeUserQuestionProvider({
      name: "acp-host",
      getSessionId: () => sessionId,
      getHostAsk: () => {
        const host = live.requestUserQuestion;
        if (host === undefined) return undefined;
        return async (req) => {
          if (live.abort?.signal.aborted) {
            return {
              value: "",
              cancelled: true,
              cancelledReason: "aborted",
            };
          }
          const hostPromise = host(req);
          const wrapped = new Promise<UserQuestionAnswer>((resolve) => {
            live.userQuestionWaits.set(req.questionId, { resolve });
            void hostPromise.then(
              (answer) => {
                live.userQuestionWaits.delete(req.questionId);
                resolve(answer);
              },
              () => {
                live.userQuestionWaits.delete(req.questionId);
                resolve({
                  value: "",
                  cancelled: true,
                  cancelledReason: "aborted",
                });
              },
            );
          });
          const signal = live.abort?.signal;
          if (signal === undefined) return await wrapped;
          return await Promise.race([
            wrapped,
            abortAsUserQuestionCancel(signal),
          ]);
        };
      },
    }),
  );
  return userQuestions;
}

export function createHostAskHandler(
  live: LiveSession,
  sessionId: string,
): AskHandler {
  return async (req) => {
    if (req.signal.aborted) {
      return { kind: "deny", reason: "cancelled" };
    }
    const hostAsk =
      live.requestPermission?.({
        sessionId,
        toolName: req.tool,
        description: req.question,
        args: req.args,
      }) ?? Promise.resolve<"deny">("deny");

    const wrappedHost = new Promise<"allow" | "deny">((resolve) => {
      live.permissionWait = { resolve };
      void hostAsk.then(
        (d) => {
          live.permissionWait = undefined;
          resolve(d);
        },
        () => {
          live.permissionWait = undefined;
          resolve("deny");
        },
      );
    });

    const decision = await Promise.race([
      wrappedHost,
      abortAsDeny(req.signal),
    ]);
    live.permissionWait = undefined;
    if (req.signal.aborted || decision !== "allow") {
      return {
        kind: "deny",
        reason: req.signal.aborted ? "cancelled" : "host denied",
      };
    }
    return { kind: "allow" };
  };
}

export function emptyLiveSession(): LiveSession {
  return {
    agent: undefined as unknown as Agent,
    abort: undefined,
    permissionWait: undefined,
    requestPermission: undefined,
    userQuestionWaits: new Map(),
    requestUserQuestion: undefined,
    createdAt: Date.now(),
  };
}

/** Install permission ask hook after the agent is created. */
export function installLivePermissionHook(
  live: LiveSession,
  shouldAskTool: ((toolName: string, args?: unknown) => boolean) | undefined,
  gate?: DecisionGateHandle,
): void {
  const hooks = live.agent.hooks ?? new HookRegistry();
  if (gate !== undefined) {
    live.decisionConfig = gate.config;
    live.decisionClient = gate.client;
    live.agent.decisionConfig = gate.config;
    live.agent.decisionClient = gate.client;
    if (gate.onRecord !== undefined) {
      live.agent.decisionOnRecord = gate.onRecord;
    }
  }
  installToolPermissionAskHook(hooks, {
    shouldAsk: async (toolName, args) => {
      const autoRun = shouldAskUnderAutoRun(live.autoRun, toolName, args, {
        workspaceRoot: live.agent.cwd,
      });
      const incumbentAsk =
        autoRun !== undefined
          ? autoRun
          : (shouldAskTool?.(toolName, args) ?? true);
      const cfg = live.decisionConfig ?? gate?.config;
      const client = live.decisionClient ?? gate?.client;
      if (cfg === undefined || client === undefined || cfg.mode === "off") {
        return incumbentAsk;
      }
      const resolved = await resolveSafeAutoAsk({
        config: cfg,
        client,
        incumbentAsk,
        tool: toolName,
        args,
        stateExtras: {
          ...(live.autoRun !== undefined ? { autoRun: live.autoRun } : {}),
          ...(live.agent.getPermissionMode !== undefined
            ? { permissionMode: live.agent.getPermissionMode() }
            : {}),
        },
        ...(gate?.onRecord !== undefined ? { onRecord: gate.onRecord } : {}),
      });
      // Phase 3b: honorDeny → hard block (not a human ask).
      if (resolved.deny) return "deny";
      return resolved.shouldAsk;
    },
  });
}

/** Rebuild client after a config patch (session/set_decision). */
export function applyDecisionGateConfig(
  gate: DecisionGateHandle,
  next: DecisionConfig,
): DecisionGateHandle {
  gate.config = next;
  gate.client = createDecisionClient(next);
  return gate;
}

/** Push gate state onto a live session + its agent (run-loop reads Agent). */
export function syncDecisionGateToLive(
  live: LiveSession,
  gate: DecisionGateHandle,
): void {
  live.decisionConfig = gate.config;
  live.decisionClient = gate.client;
  live.agent.decisionConfig = gate.config;
  live.agent.decisionClient = gate.client;
  if (gate.onRecord !== undefined) {
    live.agent.decisionOnRecord = gate.onRecord;
  }
}


/** Default bound on session acquisition. `0` disables it. */
export const DEFAULT_SESSION_ACQUIRE_TIMEOUT_MS = 30_000;

/**
 * Resolve `true` when `promise` settles within `ms`.
 *
 * Never rejects: the caller still awaits the original promise, so a
 * rejection is reported once, by the real await.
 */
export async function settledWithin<T>(
  promise: Promise<T>,
  ms: number,
): Promise<boolean> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      promise.then(
        () => false,
        () => false,
      ),
      new Promise<boolean>((resolve) => {
        timer = setTimeout(() => resolve(true), ms);
      }),
    ]);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

/**
 * Acquire a persisted session under a bounded wait, without leaking the
 * write lease when the wait expires.
 *
 * **The leak this prevents.** On timeout the naive move is to abandon the
 * acquisition and report failure. But the acquisition is still running,
 * and it will install a write lease on the session file when it finishes —
 * a lease nobody holds a reference to and nobody releases. The next
 * process to `--resume` that session then gets `SessionFileBusyError`
 * until the stale-PID heuristic reclaims it.
 *
 * `SessionInitGuard` exists exactly for this: `discard()` **awaits** the
 * in-flight acquisition and then closes whatever it produced. The guard is
 * kept alive (rather than dropped) precisely so the release still happens
 * after we have returned failure to the caller.
 */
export async function acquirePersistedSession(
  factory: () => Promise<PersistedSession>,
  timeoutMs: number,
): Promise<PersistedSession> {
  const guard = new SessionInitGuard();
  const acquiring = guard.acquire(factory);
  if (timeoutMs > 0) {
    const timedOut = await settledWithin(acquiring, timeoutMs);
    if (timedOut) {
      // Deliberately not awaited: the caller must fail fast, while the
      // guard keeps the release path alive in the background.
      void guard.discard();
      throw new Error(`session acquisition timed out after ${timeoutMs}ms`);
    }
  }
  const session = await acquiring;
  guard.commit();
  return session;
}

/**
 * Stop using a live session and release what it holds.
 *
 * Aborting alone is not enough for a persisted session: `Agent` keeps a
 * `PersistedSession`, which holds an **exclusive write lease** on its
 * JSONL file plus a pending batch-write timer. Dropping the reference
 * without `close()` leaves the file locked for the life of the host
 * process, so a later `--resume` (or another ACP client) fails with
 * `SessionFileBusyError` until the stale-PID heuristic reclaims it. The
 * ACP host is long-lived and evicts on a size cap, so the leak is
 * guaranteed to fire, not hypothetical.
 *
 * `close()` flushes first, so the evicted session's transcript is still
 * durable. Failures are swallowed: the caller is already tearing the
 * session down and has no meaningful recovery.
 */
/**
 * Stop a live session. Returns a promise that resolves once the
 * exclusive write lease is released (callers that need to re-open the
 * same file — `loadSession` replace — must await it). Consolidation /
 * spill purge continue in the background after the lease drops.
 */
export function retireLiveSession(
  doomed: LiveSession | undefined,
  reason: string,
): Promise<void> {
  if (doomed === undefined) return Promise.resolve();
  doomed.abort?.abort();
  doomed.permissionWait?.resolve("deny");
  cancelPendingUserQuestions(doomed);
  doomed.agent.abort(reason);
  // Best-effort: drop any Oasis page keyed to this session so ACP
  // eviction / delete does not leak a browser child across session churn.
  if (
    typeof doomed.agent.cwd === "string" &&
    typeof doomed.agent.getSession === "function"
  ) {
    try {
      const session = doomed.agent.getSession();
      if (session !== undefined && typeof session.id === "string") {
        const key = `${doomed.agent.cwd}::${session.id}`;
        void import("../tools/builtin/browser/session.js")
          .then((mod) => mod.getBrowserSessionManager().close(key))
          .catch(() => undefined);
        void import("../tools/builtin/browser/oasis-managers.js")
          .then((mod) => mod.closeOasisToolSessionsForAgent(session.id))
          .catch(() => undefined);
      }
    } catch {
      // ignore — tests may pass minimal agent doubles
    }
  }
  // `createAgent` is host-supplied and tests pass minimal doubles, so
  // probe rather than assume the full `Agent` surface.
  if (typeof doomed.agent.getSession !== "function") {
    return Promise.resolve();
  }
  // Release the exclusive write lease FIRST so eviction/replace cannot
  // leave a lock on disk while slower session-end work (dynamic import,
  // consolidate, spill purge) is still running. Messages stay in memory
  // on the Agent for consolidate after close.
  const leaseReleased = (async () => {
    try {
      const session = doomed.agent.getSession();
      if (session.close !== undefined) {
        await session.close();
      }
    } catch {
      // ignore
    }
  })();
  void leaseReleased.then(async () => {
    try {
      const { maybeConsolidateSessionMemories } = await import(
        "../memories/session-end.js"
      );
      await maybeConsolidateSessionMemories(doomed.agent as never);
    } catch {
      // ignore
    }
    try {
      const spill = (
        doomed.agent as {
          spillStore?: { purgeOwner: (id: string) => Promise<unknown> };
        }
      ).spillStore;
      if (spill !== undefined) {
        const sid = doomed.agent.getSession().id;
        await spill.purgeOwner(sid);
      }
    } catch {
      // ignore
    }
  });
  return leaseReleased;
}

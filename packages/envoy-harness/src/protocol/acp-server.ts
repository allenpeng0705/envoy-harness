/**
 * Phase E / Item 10 — ACP server dialect.
 */

import type { JsonRpcConnection } from "./connection.js";
import type { ProtocolSessionBackend } from "./session-backend.js";
import { JsonRpcError, JsonRpcErrorCode } from "./types.js";
import {
  requestHostPermission,
  requestHostUserQuestion,
} from "./host-request.js";
import {
  assertInitialized,
  parseConnectPeerInput,
  parseGitDiffParams,
  parsePromptParams,
  parseRouteInput,
  parseSessionCompactParams,
  parseSessionGoalsParams,
  parseSessionMemoryParams,
  parseSessionPlanParams,
  parseSessionReviewParams,
  parseSessionScheduleParams,
  parseSessionSetModeParams,
  parseSetDecisionParams,
  parseSetModelParams,
  parseSetPolicyParams,
  parseTerminalWriteParams,
  readOptionalCwd,
  readSessionId,
} from "./acp-params.js";
import { dispatchSessionControl } from "./session-control-dispatch.js";
import { notifyAcpAvailableCommands } from "./slash-dispatch.js";
import { VERSION } from "../version.js";

export const ACP_PROTOCOL_VERSION = 1;

export interface AcpServerOptions {
  connection: JsonRpcConnection;
  backend: ProtocolSessionBackend;
  serverInfo?: { name: string; version: string };
}

interface SessionState {
  abort: AbortController | undefined;
  busy: boolean;
}

/** Attach ACP handlers to a JSON-RPC connection. */
export function attachAcpServer(options: AcpServerOptions): () => void {
  const { connection, backend } = options;
  const serverInfo = options.serverInfo ?? {
    name: "envoy-harness",
    version: VERSION,
  };
  const sessions = new Map<string, SessionState>();
  let discoveryUnsubscribe: (() => void) | undefined;
  let initialized = false;

  connection.setRequestHandler(async (method, params) => {
    switch (method) {
      case "initialize":
        initialized = true;
        // ACP capability shape (schema-correct).
        //
        // The legacy flat form envoy shipped (`{capabilities: {loadSession,
        // promptCapabilities, mcpServers}}`) is not what a standard client
        // reads: `loadSession` belongs on `agentCapabilities`, `serverInfo`
        // is spelled `agentInfo`, and the three session methods are
        // advertised as OBJECT-valued markers under `sessionCapabilities`.
        // The old shape made every capability query return undefined.
        return {
          protocolVersion: ACP_PROTOCOL_VERSION,
          agentInfo: serverInfo,
          agentCapabilities: {
            loadSession: backend.loadSession !== undefined,
            promptCapabilities: {
              image: true,
              audio: false,
              embeddedContext: false,
            },
            mcpCapabilities: { http: false, sse: false },
            sessionCapabilities: {
              // `{}` means "supported"; the key's presence is the signal.
              ...(backend.listSessions !== undefined ? { list: {} } : {}),
              ...(backend.listSessions !== undefined ? { resume: {} } : {}),
              ...(backend.openTerminal !== undefined ? { terminal: {} } : {}),
            },
          },
          authMethods: [],
        };

      case "authenticate":
        return { authenticated: true };

      case "session/new": {
        assertInitialized(initialized);
        const cwd = readOptionalCwd(params);
        const { sessionId } = await backend.createSession(
          cwd !== undefined ? { cwd } : undefined,
        );
        sessions.set(sessionId, { busy: false, abort: undefined });
        await notifyAcpAvailableCommands(
          (method, note) => connection.notify(method, note),
          sessionId,
        );
        return { sessionId };
      }

      case "session/load":
      // EnvoyDev (and the ACP resume capability we advertise) call
      // `session/resume`. The harness's own clients historically used
      // `session/load` for the same backend hook. One body, both names —
      // without this alias, a host that sends `resume: true` fails with
      // "method not found: session/resume" even though we claimed resume.
      case "session/resume": {
        assertInitialized(initialized);
        if (backend.loadSession === undefined) {
          throw new JsonRpcError(
            "session/load not supported",
            JsonRpcErrorCode.METHOD_NOT_FOUND,
          );
        }
        const sessionId = readSessionId(params);
        const cwd = readOptionalCwd(params);
        const loaded = await backend.loadSession({
          sessionId,
          ...(cwd !== undefined ? { cwd } : {}),
        });
        sessions.set(loaded.sessionId, { busy: false, abort: undefined });
        await notifyAcpAvailableCommands(
          (method, note) => connection.notify(method, note),
          loaded.sessionId,
        );
        return {
          sessionId: loaded.sessionId,
          ...(loaded.cwd !== undefined ? { cwd: loaded.cwd } : {}),
          ...(loaded.messages !== undefined ? { messages: loaded.messages } : {}),
        };
      }

      // The ACP spec method is `session/list`; `sessions/list` is kept as
      // an alias for envoy's own older client.
      case "session/list":
      case "sessions/list": {
        assertInitialized(initialized);
        if (backend.listSessions === undefined) {
          throw new JsonRpcError(
            "session/list not supported",
            JsonRpcErrorCode.METHOD_NOT_FOUND,
          );
        }
        const sessions = await backend.listSessions();
        // Spec core: sessionId (+ cwd). Envoy also forwards title /
        // mtimeMs / messageCount so web/TUI pickers are not title-blind.
        return {
          sessions: sessions.map((entry) =>
            typeof entry === "string"
              ? { sessionId: entry, id: entry, messageCount: 0, mtimeMs: 0 }
              : {
                  sessionId: entry.id,
                  id: entry.id,
                  messageCount: entry.messageCount,
                  mtimeMs: entry.mtimeMs,
                  ...(entry.cwd !== undefined ? { cwd: entry.cwd } : {}),
                  ...(entry.title !== undefined ? { title: entry.title } : {}),
                  ...(entry.startedAt !== undefined
                    ? { startedAt: entry.startedAt }
                    : {}),
                },
          ),
        };
      }

      case "session/delete": {
        assertInitialized(initialized);
        if (backend.deleteSession === undefined) {
          throw new JsonRpcError(
            "session/delete not supported",
            JsonRpcErrorCode.METHOD_NOT_FOUND,
          );
        }
        const p = params as { sessionId?: string };
        if (typeof p?.sessionId !== "string" || p.sessionId.length === 0) {
          throw new JsonRpcError(
            "session/delete requires sessionId",
            JsonRpcErrorCode.INVALID_PARAMS,
          );
        }
        return await backend.deleteSession(p.sessionId);
      }

      case "session/prompt": {
        assertInitialized(initialized);
        const p = parsePromptParams(params);
        const state = sessions.get(p.sessionId);
        if (state === undefined) {
          throw new JsonRpcError(
            `unknown session: ${p.sessionId}`,
            JsonRpcErrorCode.SESSION_ERROR,
          );
        }
        if (state.busy) {
          throw new JsonRpcError(
            `session busy: ${p.sessionId}`,
            JsonRpcErrorCode.SESSION_ERROR,
          );
        }
        state.busy = true;
        const ac = new AbortController();
        state.abort = ac;
        try {
          return await backend.prompt({
            sessionId: p.sessionId,
            prompt: p.prompt,
            signal: ac.signal,
            requestPermission: (req) => requestHostPermission(connection, req),
            requestUserQuestion: (req) =>
              requestHostUserQuestion(connection, req),
            onUpdate: (msg) => {
              connection.notify("session/update", {
                sessionId: p.sessionId,
                message: msg,
              });
            },
            onActivity: (activity) => {
              connection.notify("session/activity", {
                sessionId: p.sessionId,
                activity,
              });
            },
            onToken: (token) => {
              connection.notify("session/token", {
                sessionId: p.sessionId,
                token,
              });
            },
            onSessionUpdate: (update) => {
              connection.notify("session/update", {
                sessionId: p.sessionId,
                update,
              });
            },
          });
        } finally {
          state.busy = false;
          state.abort = undefined;
        }
      }

      case "session/cancel": {
        assertInitialized(initialized);
        const sessionId = readSessionId(params);
        const state = sessions.get(sessionId);
        if (state === undefined) {
          throw new JsonRpcError(
            `unknown session: ${sessionId}`,
            JsonRpcErrorCode.SESSION_ERROR,
          );
        }
        backend.cancel(sessionId);
        state.abort?.abort();
        return { cancelled: true };
      }

      case "session/steer": {
        assertInitialized(initialized);
        if (backend.steer === undefined) {
          throw new JsonRpcError(
            "session/steer is not supported by this backend",
            JsonRpcErrorCode.METHOD_NOT_FOUND,
          );
        }
        const sessionId = readSessionId(params);
        const content =
          typeof (params as { content?: unknown }).content === "string"
            ? (params as { content: string }).content
            : typeof (params as { text?: unknown }).text === "string"
              ? (params as { text: string }).text
              : undefined;
        if (content === undefined || content.length === 0) {
          throw new JsonRpcError(
            "session/steer requires non-empty content or text",
            JsonRpcErrorCode.INVALID_PARAMS,
          );
        }
        return backend.steer({ sessionId, content });
      }

      case "peers/list": {
        assertInitialized(initialized);
        return { peers: backend.listPeers?.() ?? [] };
      }

      case "cluster/status": {
        assertInitialized(initialized);
        return {
          cluster: (await backend.clusterStatus?.()) ?? {
            peers: [],
            connected: 0,
            failed: 0,
          },
        };
      }

      case "team/jobs": {
        assertInitialized(initialized);
        return { jobs: backend.teamJobs?.() ?? [] };
      }

      case "scoreboard/summary": {
        assertInitialized(initialized);
        return { entries: backend.scoreboardSummary?.() ?? [] };
      }

      case "verifier/scoreboard": {
        assertInitialized(initialized);
        const entries = (await backend.verifierScoreboard?.()) ?? [];
        return { entries };
      }

      case "self-evolve/run": {
        assertInitialized(initialized);
        if (backend.runSelfEvolve === undefined) {
          throw new JsonRpcError(
            "self-evolve/run is not available on this host",
            JsonRpcErrorCode.METHOD_NOT_FOUND,
          );
        }
        const p =
          params !== null && typeof params === "object"
            ? (params as Record<string, unknown>)
            : {};
        return backend.runSelfEvolve({
          ...(typeof p["commit"] === "boolean" ? { commit: p["commit"] } : {}),
          ...(typeof p["pull"] === "boolean" ? { pull: p["pull"] } : {}),
          ...(typeof p["peerId"] === "string" ? { peerId: p["peerId"] } : {}),
        });
      }

      case "discovery/subscribe": {
        assertInitialized(initialized);
        if (backend.subscribeDiscovery === undefined) {
          return { subscribed: false };
        }
        discoveryUnsubscribe?.();
        const unsub = backend.subscribeDiscovery((event) => {
          connection.notify("discovery/event", { event });
        });
        discoveryUnsubscribe =
          typeof unsub === "function" ? unsub : undefined;
        return { subscribed: true };
      }

      case "cluster/route": {
        assertInitialized(initialized);
        const input = parseRouteInput(params);
        return {
          peer: backend.routePeer?.(input) ?? null,
        };
      }

      case "cluster/connect": {
        assertInitialized(initialized);
        if (backend.connectPeer === undefined) {
          throw new JsonRpcError(
            "cluster/connect not supported",
            JsonRpcErrorCode.METHOD_NOT_FOUND,
          );
        }
        const input = parseConnectPeerInput(params);
        return await backend.connectPeer(input);
      }

      case "config/get": {
        assertInitialized(initialized);
        return backend.getConfig?.() ?? {};
      }

      case "tools/list": {
        assertInitialized(initialized);
        return { tools: backend.listTools?.() ?? [] };
      }

      case "session/compact": {
        assertInitialized(initialized);
        if (backend.compact === undefined) {
          throw new JsonRpcError(
            "session/compact not supported",
            JsonRpcErrorCode.METHOD_NOT_FOUND,
          );
        }
        const p = parseSessionCompactParams(params);
        return { result: await backend.compact(p) };
      }

      case "session/set_model": {
        assertInitialized(initialized);
        if (backend.setModel === undefined) {
          throw new JsonRpcError(
            "session/set_model not supported",
            JsonRpcErrorCode.METHOD_NOT_FOUND,
          );
        }
        const p = parseSetModelParams(params);
        return { result: await backend.setModel(p) };
      }

      case "session/set_policy": {
        assertInitialized(initialized);
        if (backend.setPolicy === undefined) {
          throw new JsonRpcError(
            "session/set_policy not supported",
            JsonRpcErrorCode.METHOD_NOT_FOUND,
          );
        }
        const p = parseSetPolicyParams(params);
        return { result: await backend.setPolicy(p) };
      }

      case "session/set_decision": {
        assertInitialized(initialized);
        if (backend.setDecision === undefined) {
          throw new JsonRpcError(
            "session/set_decision not supported",
            JsonRpcErrorCode.METHOD_NOT_FOUND,
          );
        }
        const p = parseSetDecisionParams(params);
        return { result: await backend.setDecision(p) };
      }

      case "session/get_policy": {
        assertInitialized(initialized);
        if (backend.getPolicy === undefined) {
          throw new JsonRpcError(
            "session/get_policy not supported",
            JsonRpcErrorCode.METHOD_NOT_FOUND,
          );
        }
        const sessionId = readSessionId(params);
        return { result: await backend.getPolicy({ sessionId }) };
      }

      case "git/diff": {
        assertInitialized(initialized);
        if (backend.gitDiff === undefined) {
          throw new JsonRpcError(
            "git/diff not supported",
            JsonRpcErrorCode.METHOD_NOT_FOUND,
          );
        }
        const p = parseGitDiffParams(params);
        return await backend.gitDiff(p);
      }

      case "git/status": {
        assertInitialized(initialized);
        if (backend.gitStatus === undefined) {
          throw new JsonRpcError(
            "git/status not supported",
            JsonRpcErrorCode.METHOD_NOT_FOUND,
          );
        }
        const sessionId = readSessionId(params);
        return await backend.gitStatus({ sessionId });
      }

      case "session/context": {
        assertInitialized(initialized);
        if (backend.getSessionContext === undefined) {
          throw new JsonRpcError(
            "session/context not supported",
            JsonRpcErrorCode.METHOD_NOT_FOUND,
          );
        }
        return await backend.getSessionContext({
          sessionId: readSessionId(params),
        });
      }

      case "session/outline": {
        assertInitialized(initialized);
        if (backend.getTurnOutline === undefined) {
          throw new JsonRpcError(
            "session/outline not supported",
            JsonRpcErrorCode.METHOD_NOT_FOUND,
          );
        }
        return await backend.getTurnOutline({
          sessionId: readSessionId(params),
        });
      }

      case "session/hooks": {
        assertInitialized(initialized);
        if (backend.listSessionHooks === undefined) {
          throw new JsonRpcError(
            "session/hooks not supported",
            JsonRpcErrorCode.METHOD_NOT_FOUND,
          );
        }
        const res = await backend.listSessionHooks({
          sessionId: readSessionId(params),
        });
        return res;
      }

      case "session/mcp": {
        assertInitialized(initialized);
        if (backend.listSessionMcp === undefined) {
          throw new JsonRpcError(
            "session/mcp not supported",
            JsonRpcErrorCode.METHOD_NOT_FOUND,
          );
        }
        return await backend.listSessionMcp({
          sessionId: readSessionId(params),
        });
      }

      case "session/agents":
      case "session/agent_message":
      case "session/agent_interrupt":
      case "workspace/list":
      case "workspace/add":
      case "workspace/remove":
      case "workspace/fs/list":
      case "workspace/fs/read":
      case "workspace/attach":
      case "session/terminal/open":
      case "session/terminal/read":
      case "session/terminal/list":
      case "session/terminal/close": {
        // Shared with the SDK dialect; ACP additionally requires `initialize`.
        assertInitialized(initialized);
        return await dispatchSessionControl(backend, method, params);
      }

      case "session/terminal/write": {
        assertInitialized(initialized);
        if (backend.writeTerminal === undefined) {
          throw new JsonRpcError(
            "session/terminal/write not supported",
            JsonRpcErrorCode.METHOD_NOT_FOUND,
          );
        }
        const p = parseTerminalWriteParams(params);
        return await backend.writeTerminal({
          ...p,
          onDelta: (delta) => {
            connection.notify("session/terminal/output", {
              sessionId: p.sessionId,
              terminalId: p.terminalId,
              data: delta,
            });
          },
        });
      }

      case "session/plan": {
        assertInitialized(initialized);
        if (backend.sessionPlan === undefined) {
          throw new JsonRpcError(
            "session/plan not supported",
            JsonRpcErrorCode.METHOD_NOT_FOUND,
          );
        }
        return await backend.sessionPlan(parseSessionPlanParams(params));
      }

      case "session/set_mode": {
        assertInitialized(initialized);
        if (backend.setCollaborationMode === undefined) {
          throw new JsonRpcError(
            "session/set_mode not supported",
            JsonRpcErrorCode.METHOD_NOT_FOUND,
          );
        }
        return await backend.setCollaborationMode(
          parseSessionSetModeParams(params),
        );
      }

      case "session/memory": {
        assertInitialized(initialized);
        if (backend.sessionMemory === undefined) {
          throw new JsonRpcError(
            "session/memory not supported",
            JsonRpcErrorCode.METHOD_NOT_FOUND,
          );
        }
        return await backend.sessionMemory(parseSessionMemoryParams(params));
      }

      case "session/review": {
        assertInitialized(initialized);
        if (backend.sessionReview === undefined) {
          throw new JsonRpcError(
            "session/review not supported",
            JsonRpcErrorCode.METHOD_NOT_FOUND,
          );
        }
        const p = parseSessionReviewParams(params);
        return await backend.sessionReview(p);
      }

      case "session/init": {
        assertInitialized(initialized);
        if (backend.sessionInit === undefined) {
          throw new JsonRpcError(
            "session/init not supported",
            JsonRpcErrorCode.METHOD_NOT_FOUND,
          );
        }
        return await backend.sessionInit({
          sessionId: readSessionId(params),
        });
      }

      case "session/schedule": {
        assertInitialized(initialized);
        if (backend.sessionSchedule === undefined) {
          throw new JsonRpcError(
            "session/schedule not supported",
            JsonRpcErrorCode.METHOD_NOT_FOUND,
          );
        }
        return await backend.sessionSchedule(
          parseSessionScheduleParams(params),
        );
      }

      case "session/goals": {
        assertInitialized(initialized);
        if (backend.sessionGoals === undefined) {
          throw new JsonRpcError(
            "session/goals not supported",
            JsonRpcErrorCode.METHOD_NOT_FOUND,
          );
        }
        return await backend.sessionGoals(parseSessionGoalsParams(params));
      }

      default:
        throw new JsonRpcError(
          `method not found: ${method}`,
          JsonRpcErrorCode.METHOD_NOT_FOUND,
        );
    }
  });

  return () => {
    for (const [, state] of sessions) state.abort?.abort();
    sessions.clear();
    discoveryUnsubscribe?.();
    discoveryUnsubscribe = undefined;
  };
}

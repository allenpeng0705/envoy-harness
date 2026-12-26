/**
 * Per-agent Oasis bridge and native CDP session managers
 * (DSH dsh-oasis-browser SessionManager / NativeOasisManager).
 */

import { mkdir } from "node:fs/promises";
import * as path from "node:path";

import {
  DEFAULT_OASIS_TOOL_CONFIG,
  LAUNCH_OPTION_KEYS,
  type OasisToolConfig,
} from "./oasis-config.js";
import {
  loadOasisBridgeSession,
  loadOasisRuntime,
  type OasisBridgeSession,
  type OasisNativeSession,
  type OasisUtil,
} from "./oasis-runtime-loader.js";

export type { OasisBridgeSession, OasisNativeSession };

interface LaunchBuildInput {
  cwd: string;
  agentKey: string;
  sessionId: string;
  options: Record<string, unknown>;
  config: OasisToolConfig;
}

export async function buildLaunchOptions(
  input: LaunchBuildInput,
): Promise<Record<string, unknown>> {
  const runtime = await loadOasisRuntime();
  const util = runtime.util;
  const { options, cwd, config, agentKey, sessionId } = input;
  const viewport = validateViewport(util, options.viewport, config.defaultViewport);
  const headless =
    util.optionalBoolean(options.headless, "options.headless") ?? config.headless;
  const allowPrivateNetwork =
    util.optionalBoolean(options.allowPrivateNetwork, "options.allowPrivateNetwork") ??
    config.allowPrivateNetwork;
  const strict = util.optionalBoolean(options.strict, "options.strict") === true;
  const colorScheme = options.colorScheme;
  if (colorScheme !== undefined && !["light", "dark"].includes(String(colorScheme))) {
    throw new Error('options.colorScheme must be "light" or "dark"');
  }
  const userAgent = options.userAgent;
  if (userAgent !== undefined && typeof userAgent !== "string") {
    throw new Error("options.userAgent must be a string");
  }
  const proxy = options.proxy;
  if (proxy !== undefined && typeof proxy !== "string") {
    throw new Error("options.proxy must be a string");
  }

  let profileDir: string | undefined;
  if (options.profileDir !== undefined) {
    profileDir = await util.resolveWorkspaceDirectory(String(options.profileDir), cwd, {
      allowOutside: config.allowOutsideWorkspace,
      label: "options.profileDir",
    });
  }
  let downloadsDir: string | undefined;
  if (options.downloadsDir !== undefined) {
    downloadsDir = await util.resolveWorkspaceDirectory(
      String(options.downloadsDir),
      cwd,
      {
        allowOutside: config.allowOutsideWorkspace,
        label: "options.downloadsDir",
      },
    );
  } else {
    downloadsDir = path.join(
      cwd,
      ".oasis",
      "sessions",
      util.safeFileStem(agentKey),
      util.safeFileStem(sessionId),
      "downloads",
    );
    await mkdir(downloadsDir, { recursive: true });
  }
  let cookiesFile: string | undefined;
  if (options.cookiesFile !== undefined) {
    cookiesFile = await util.resolveWorkspacePath(String(options.cookiesFile), cwd, {
      allowOutside: config.allowOutsideWorkspace,
      ensureParent: true,
      label: "options.cookiesFile",
    });
  }
  return {
    viewport,
    headless,
    allowPrivateNetwork,
    strict,
    ...(colorScheme === undefined ? {} : { colorScheme }),
    ...(userAgent === undefined ? {} : { userAgent }),
    ...(proxy === undefined ? {} : { proxy }),
    ...(profileDir === undefined ? {} : { profileDir }),
    downloadsDir,
    ...(cookiesFile === undefined ? {} : { cookiesFile }),
  };
}

function validateViewport(
  util: OasisUtil,
  value: unknown,
  fallback: { width: number; height: number },
): { width: number; height: number } {
  if (value === undefined) return { ...fallback };
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw new Error("viewport must be an object with width and height");
  }
  const rec = value as Record<string, unknown>;
  const width = util.optionalNumber(rec.width, "viewport.width", {
    integer: true,
    min: 1,
  });
  const height = util.optionalNumber(rec.height, "viewport.height", {
    integer: true,
    min: 1,
  });
  if (width === undefined || height === undefined) {
    throw new Error("viewport requires width and height");
  }
  return { width, height };
}

class SessionManager {
  private readonly sessions = new Map<string, OasisBridgeSession>();
  private readonly byAgent = new Map<string, Set<string>>();
  private readonly creating = new Map<string, Promise<OasisBridgeSession>>();
  private closed = false;
  private readonly closingAgents = new Set<string>();

  constructor(private readonly config: OasisToolConfig) {}

  private key(agentKey: string, sessionId: string): string {
    return `${agentKey}\u0000${sessionId}`;
  }

  get(agentKey: string, sessionId: string): OasisBridgeSession | undefined {
    return this.sessions.get(this.key(agentKey, sessionId));
  }

  async getOrCreate(opts: {
    agentKey: string;
    cwd: string;
    sessionId: string;
    launchOptions: Record<string, unknown>;
  }): Promise<OasisBridgeSession> {
    if (this.closed) throw new Error("The Oasis browser plugin is shutting down.");
    if (this.closingAgents.has(opts.agentKey)) {
      throw new Error("This agent is shutting down.");
    }
    const key = this.key(opts.agentKey, opts.sessionId);
    const existing = this.sessions.get(key);
    if (existing) return existing;
    const pending = this.creating.get(key);
    if (pending) return pending;
    const promise = this.create({ key, ...opts }).finally(() =>
      this.creating.delete(key),
    );
    this.creating.set(key, promise);
    return promise;
  }

  private async create(opts: {
    key: string;
    agentKey: string;
    cwd: string;
    sessionId: string;
    launchOptions: Record<string, unknown>;
  }): Promise<OasisBridgeSession> {
    const owned = this.byAgent.get(opts.agentKey) ?? new Set();
    if (owned.size >= this.config.maxSessionsPerAgent) {
      throw new Error(
        `This agent already has ${owned.size} active Oasis session(s); close one or raise maxSessionsPerAgent.`,
      );
    }
    const BridgeBrowserSession = await loadOasisBridgeSession();
    const session = new BridgeBrowserSession({
      id: opts.sessionId,
      agentKey: opts.agentKey,
      cwd: opts.cwd,
      config: this.config,
      launchOptions: opts.launchOptions,
      logger: null,
    });
    await session.start();
    if (this.closed || this.closingAgents.has(opts.agentKey)) {
      await session.stop();
      throw new Error("Oasis browser session was closed during startup.");
    }
    this.sessions.set(opts.key, session);
    if (!this.byAgent.has(opts.agentKey)) this.byAgent.set(opts.agentKey, new Set());
    this.byAgent.get(opts.agentKey)!.add(opts.key);
    return session;
  }

  private remove(agentKey: string, sessionId: string): void {
    const key = this.key(agentKey, sessionId);
    this.sessions.delete(key);
    const owned = this.byAgent.get(agentKey);
    if (owned) {
      owned.delete(key);
      if (owned.size === 0) this.byAgent.delete(agentKey);
    }
  }

  async close(agentKey: string, sessionId: string): Promise<Record<string, unknown>> {
    const key = this.key(agentKey, sessionId);
    const pending = this.creating.get(key);
    if (pending) {
      try {
        await pending;
      } catch {
        /* ignore */
      }
    }
    const session = this.sessions.get(key);
    if (!session) {
      return { ok: true, text: `No active Oasis session "${sessionId}".` };
    }
    let result: Record<string, unknown> = {
      ok: true,
      text: `Closed Oasis browser session "${sessionId}".`,
    };
    try {
      result = (await session.runExclusive(() => session.close())) as Record<
        string,
        unknown
      >;
    } finally {
      this.remove(agentKey, sessionId);
    }
    return result;
  }

  async closeAgent(agentKey: string): Promise<void> {
    this.closingAgents.add(agentKey);
    try {
      const pending = [...this.creating.entries()]
        .filter(([key]) => key.startsWith(`${agentKey}\u0000`))
        .map(([, promise]) => promise);
      await Promise.allSettled(pending);
      const keys = [...(this.byAgent.get(agentKey) ?? [])];
      await Promise.allSettled(
        keys.map(async (key) => {
          const session = this.sessions.get(key);
          if (session) await session.stop();
          this.sessions.delete(key);
        }),
      );
      this.byAgent.delete(agentKey);
    } finally {
      this.closingAgents.delete(agentKey);
    }
  }

  async closeAll(): Promise<void> {
    this.closed = true;
    await Promise.allSettled([...this.creating.values()]);
    const sessions = [...this.sessions.values()];
    this.sessions.clear();
    this.byAgent.clear();
    await Promise.allSettled(sessions.map((session) => session.stop()));
    this.closed = false;
  }
}

class NativeOasisManager {
  private readonly sessions = new Map<string, OasisNativeSession>();
  private readonly byAgent = new Map<string, Set<string>>();
  private readonly creating = new Map<string, Promise<OasisNativeSession>>();
  private closed = false;
  private readonly closingAgents = new Set<string>();

  constructor(private readonly config: OasisToolConfig) {}

  private key(agentKey: string, sessionId: string): string {
    return `${agentKey}\u0000${sessionId}`;
  }

  get(agentKey: string, sessionId: string): OasisNativeSession | undefined {
    return this.sessions.get(this.key(agentKey, sessionId));
  }

  async getOrCreate(opts: {
    agentKey: string;
    cwd: string;
    sessionId: string;
    launchOptions: Record<string, unknown>;
  }): Promise<OasisNativeSession> {
    if (this.closed) throw new Error("The native Oasis plugin is shutting down.");
    if (this.closingAgents.has(opts.agentKey)) {
      throw new Error("This agent is shutting down.");
    }
    const key = this.key(opts.agentKey, opts.sessionId);
    const existing = this.sessions.get(key);
    if (existing) return existing;
    const pending = this.creating.get(key);
    if (pending) return pending;
    const owned =
      [...this.sessions.values()].filter(
        (session) => (session as OasisNativeSession & { agentKey?: string }).agentKey === opts.agentKey,
      ).length +
      [...this.creating.keys()].filter((k) => k.startsWith(`${opts.agentKey}\u0000`))
        .length;
    if (owned >= this.config.maxNativeSessionsPerAgent) {
      throw new Error(
        `This agent already has ${owned} active native Oasis session(s); close one or raise maxNativeSessionsPerAgent.`,
      );
    }
    const promise = this.create({ key, ...opts }).finally(() =>
      this.creating.delete(key),
    );
    this.creating.set(key, promise);
    return promise;
  }

  private async create(opts: {
    key: string;
    agentKey: string;
    cwd: string;
    sessionId: string;
    launchOptions: Record<string, unknown>;
  }): Promise<OasisNativeSession> {
    const runtime = await loadOasisRuntime();
    const session = new runtime.NativeOasisSession({
      id: opts.sessionId,
      agentKey: opts.agentKey,
      cwd: opts.cwd,
      config: this.config,
      launchOptions: opts.launchOptions,
      logger: null,
    });
    await session.start();
    if (this.closed || this.closingAgents.has(opts.agentKey)) {
      await session.close();
      throw new Error("Native Oasis session was closed during startup.");
    }
    this.sessions.set(opts.key, session);
    if (!this.byAgent.has(opts.agentKey)) this.byAgent.set(opts.agentKey, new Set());
    this.byAgent.get(opts.agentKey)!.add(opts.key);
    return session;
  }

  async closeAgent(agentKey: string): Promise<void> {
    this.closingAgents.add(agentKey);
    try {
      const pending = [...this.creating.entries()]
        .filter(([key]) => key.startsWith(`${agentKey}\u0000`))
        .map(([, promise]) => promise);
      await Promise.allSettled(pending);
      const keys = [...(this.byAgent.get(agentKey) ?? [])];
      await Promise.allSettled(
        keys.map(async (key) => {
          const session = this.sessions.get(key);
          if (session) await session.close();
          this.sessions.delete(key);
        }),
      );
      this.byAgent.delete(agentKey);
    } finally {
      this.closingAgents.delete(agentKey);
    }
  }

  async close(agentKey: string, sessionId: string): Promise<Record<string, unknown>> {
    const key = this.key(agentKey, sessionId);
    const pending = this.creating.get(key);
    if (pending) {
      try {
        await pending;
      } catch {
        /* ignore */
      }
    }
    const session = this.sessions.get(key);
    if (!session) {
      return {
        ok: true,
        active: false,
        text: `No active native Oasis session "${sessionId}".`,
      };
    }
    await session.close();
    this.sessions.delete(key);
    this.byAgent.get(agentKey)?.delete(key);
    if (this.byAgent.get(agentKey)?.size === 0) this.byAgent.delete(agentKey);
    return {
      ok: true,
      active: false,
      text: `Closed native Oasis session "${sessionId}".`,
    };
  }

  async closeAll(): Promise<void> {
    this.closed = true;
    await Promise.allSettled([...this.creating.values()]);
    const sessions = [...this.sessions.values()];
    this.sessions.clear();
    this.byAgent.clear();
    await Promise.allSettled(sessions.map((session) => session.close()));
    this.closed = false;
  }
}

const config: OasisToolConfig = { ...DEFAULT_OASIS_TOOL_CONFIG };
let browserManager = new SessionManager(config);
let nativeManager = new NativeOasisManager(config);

export function getOasisToolConfig(): OasisToolConfig {
  return config;
}

export function getOasisBrowserManager(): SessionManager {
  return browserManager;
}

export function getOasisNativeManager(): NativeOasisManager {
  return nativeManager;
}

export async function closeAllOasisToolSessions(): Promise<void> {
  await Promise.all([browserManager.closeAll(), nativeManager.closeAll()]);
}

export async function closeOasisToolSessionsForAgent(
  agentKey: string,
): Promise<void> {
  await Promise.all([
    browserManager.closeAgent(agentKey),
    nativeManager.closeAgent(agentKey),
  ]);
}

export function resetOasisToolManagersForTests(): void {
  browserManager = new SessionManager(config);
  nativeManager = new NativeOasisManager(config);
}

export { LAUNCH_OPTION_KEYS };

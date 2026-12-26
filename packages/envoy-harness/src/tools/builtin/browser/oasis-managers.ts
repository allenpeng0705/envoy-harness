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
  const locale = options.locale;
  if (locale !== undefined) {
    if (typeof locale !== "string" || !/^[A-Za-z]{2,8}(-[A-Za-z0-9]{1,8})*$/u.test(locale)) {
      throw new Error("options.locale must be a language tag such as en-US");
    }
  }
  const timezone = options.timezone;
  if (timezone !== undefined) {
    if (typeof timezone !== "string") throw new Error("options.timezone must be an IANA timezone");
    try {
      new Intl.DateTimeFormat("en-US", { timeZone: timezone });
    } catch {
      throw new Error("options.timezone must be an IANA timezone");
    }
  }
  const useEnvProxy = util.optionalBoolean(options.useEnvProxy, "options.useEnvProxy");

  return {
    ...(locale === undefined ? {} : { locale }),
    ...(timezone === undefined ? {} : { timezone }),
    ...(useEnvProxy === undefined ? {} : { useEnvProxy }),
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

  count(): number {
    return this.sessions.size + this.creating.size;
  }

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
    if ([...this.sessions.values()].some((session) => session.dead)) {
      await this.reapDead();
      return this.getOrCreate(opts);
    }
    const totalLimit = this.config.maxTotalNativeSessions ?? 16;
    if (this.count() + nativeManager.count() >= totalLimit) {
      await nativeManager.reapDead();
      if (this.sessions.has(key) || this.creating.has(key)) return this.getOrCreate(opts);
      if (this.closed) throw new Error("The Oasis browser plugin is shutting down.");
      if (this.closingAgents.has(opts.agentKey)) throw new Error("This agent is shutting down.");
    }
    if (this.count() + nativeManager.count() >= totalLimit) {
      throw new Error(`The harness already has ${totalLimit} active Oasis sessions; close one before opening another.`);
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

  hasDead(): boolean {
    return [...this.sessions.values()].some((session) => session.dead);
  }

  async reapDead(): Promise<void> {
    const dead = [...this.sessions.entries()].filter(([, session]) => session.dead);
    await Promise.allSettled(dead.map(async ([key, session]) => {
      try {
        await session.stop();
      } finally {
        if (this.sessions.get(key) === session) {
          const separator = key.indexOf("\u0000");
          this.remove(key.slice(0, separator), key.slice(separator + 1));
        }
      }
    }));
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
    signal?: AbortSignal;
  }): Promise<OasisNativeSession> {
    if (opts.signal?.aborted) throw new Error("Oasis operation was aborted");
    if (this.closed) throw new Error("The native Oasis plugin is shutting down.");
    if (this.closingAgents.has(opts.agentKey)) {
      throw new Error("This agent is shutting down.");
    }
    const key = this.key(opts.agentKey, opts.sessionId);
    const existing = this.sessions.get(key);
    if (existing) return existing;
    const pending = this.creating.get(key);
    if (pending) return pending;
    if ([...this.sessions.values()].some((session) => session.dead)) {
      await this.reapDead();
      return this.getOrCreate(opts);
    }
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
    const totalLimit = this.config.maxTotalNativeSessions ?? 16;
    if (this.count() + browserManager.count() >= totalLimit && browserManager.hasDead()) {
      await browserManager.reapDead();
      return this.getOrCreate(opts);
    }
    if (this.count() + browserManager.count() >= totalLimit) {
      throw new Error(`The harness already has ${totalLimit} active Oasis sessions; close one before opening another.`);
    }
    const profile = opts.launchOptions.profileDir;
    if (typeof profile === "string") {
      for (const existing of this.sessions.values()) {
        if (!existing.dead && existing.launchOptions?.profileDir === profile) {
          throw new Error(`Oasis profile ${profile} is already in use by another native session.`);
        }
      }
      for (const pendingProfile of this.creatingProfiles.values()) {
        if (pendingProfile === profile) {
          throw new Error(`Oasis profile ${profile} is already in use by another native session.`);
        }
      }
      this.creatingProfiles.set(key, profile);
    }
    const startup: { session?: OasisNativeSession; canceled: boolean } = { canceled: false };
    this.starting.set(key, startup);
    const promise = this.create({ key, ...opts }, startup).finally(() => {
      this.creating.delete(key);
      this.creatingProfiles.delete(key);
      this.starting.delete(key);
    });
    this.creating.set(key, promise);
    return promise;
  }

  private readonly starting = new Map<string, { session?: OasisNativeSession; canceled: boolean }>();

  async cancel(agentKey: string, sessionId: string): Promise<void> {
    const key = this.key(agentKey, sessionId);
    const startup = this.starting.get(key);
    if (startup) {
      startup.canceled = true;
      await startup.session?.close();
      await this.creating.get(key)?.catch(() => undefined);
      return;
    }
    await this.close(agentKey, sessionId);
  }

  async reapDead(): Promise<void> {
    const dead = [...this.sessions.entries()].filter(([, session]) => session.dead);
    await Promise.allSettled(dead.map(async ([key, session]) => {
      const separator = key.indexOf("\u0000");
      const agent = key.slice(0, separator);
      try {
        await this.closeSession(agent, key.slice(separator + 1), session);
      } finally {
        if (this.sessions.get(key) === session) {
          this.sessions.delete(key);
          this.byAgent.get(agent)?.delete(key);
          if (this.byAgent.get(agent)?.size === 0) this.byAgent.delete(agent);
        }
      }
    }));
  }

  private async closeSession(agentKey: string, sessionId: string, expected: OasisNativeSession): Promise<void> {
    await expected.close();
    const key = this.key(agentKey, sessionId);
    if (this.sessions.get(key) !== expected) return;
    this.sessions.delete(key);
    this.byAgent.get(agentKey)?.delete(key);
    if (this.byAgent.get(agentKey)?.size === 0) this.byAgent.delete(agentKey);
  }

  private readonly creatingProfiles = new Map<string, string>();
  private idleTimer: ReturnType<typeof setInterval> | undefined;

  count(): number {
    return this.sessions.size + this.creating.size;
  }

  list(agentKey: string): OasisNativeSession[] {
    return [...this.sessions.values()].filter(
      (session) => (session as OasisNativeSession & { agentKey?: string }).agentKey === agentKey,
    );
  }

  private ensureIdleTimer(): void {
    if (this.idleTimer) return;
    this.idleTimer = setInterval(() => {
      const now = Date.now();
      const timeout = this.config.idleSessionTimeoutMs ?? 0;
      for (const [key, session] of this.sessions) {
        if (timeout <= 0 || session.paused) continue;
        const last = session.lastUsedAt ?? session.startedAt ?? now;
        if (now - last < timeout) continue;
        const separator = key.indexOf("\u0000");
        void this.close(key.slice(0, separator), key.slice(separator + 1)).catch(() => undefined);
      }
      if (this.sessions.size === 0 && this.idleTimer) {
        clearInterval(this.idleTimer);
        this.idleTimer = undefined;
      }
    }, Math.max(10, Math.min(this.config.idleSessionTimeoutMs || 60_000, 60_000)));
    this.idleTimer.unref?.();
  }

  private async create(opts: {
    key: string;
    agentKey: string;
    cwd: string;
    sessionId: string;
    launchOptions: Record<string, unknown>;
  }, startup: { session?: OasisNativeSession; canceled: boolean }): Promise<OasisNativeSession> {
    const runtime = await loadOasisRuntime();
    if (startup.canceled) throw new Error("Native Oasis session was closed during startup.");
    const Constructor =
      opts.launchOptions.backend === "sdk"
        ? runtime.SdkOasisSession
        : runtime.NativeOasisSession;
    const session = new Constructor({
      id: opts.sessionId,
      agentKey: opts.agentKey,
      cwd: opts.cwd,
      config: this.config,
      launchOptions: opts.launchOptions,
      logger: null,
    });
    startup.session = session;
    await session.start();
    if (startup.canceled || this.closed || this.closingAgents.has(opts.agentKey)) {
      await session.close();
      throw new Error("Native Oasis session was closed during startup.");
    }
    session.lastUsedAt = Date.now();
    this.sessions.set(opts.key, session);
    if (!this.byAgent.has(opts.agentKey)) this.byAgent.set(opts.agentKey, new Set());
    this.byAgent.get(opts.agentKey)!.add(opts.key);
    this.ensureIdleTimer();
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
    await this.closeSession(agentKey, sessionId, session);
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

/** Update host-level Oasis settings. Existing sessions retain their backend. */
export function configureOasisTools(
  settings: Partial<Pick<
    OasisToolConfig,
    | "nativeBackend"
    | "maxTotalNativeSessions"
    | "maxNativeSessionsPerAgent"
    | "idleSessionTimeoutMs"
    | "allowPlaywrightServer"
  >>,
): void {
  if (settings.nativeBackend !== undefined && settings.nativeBackend !== "sdk" && settings.nativeBackend !== "serve") {
    throw new Error('nativeBackend must be "sdk" or "serve"');
  }
  for (const key of ["maxTotalNativeSessions", "maxNativeSessionsPerAgent"] as const) {
    const value = settings[key];
    if (value !== undefined && (!Number.isInteger(value) || value < 1)) {
      throw new Error(`${key} must be a positive integer`);
    }
  }
  if (
    settings.idleSessionTimeoutMs !== undefined &&
    (!Number.isFinite(settings.idleSessionTimeoutMs) || settings.idleSessionTimeoutMs < 0)
  ) {
    throw new Error("idleSessionTimeoutMs must be a non-negative number");
  }
  for (const [key, value] of Object.entries(settings)) {
    if (value !== undefined) Object.assign(config, { [key]: value });
  }
}

export function getOasisBrowserManager(): SessionManager {
  return browserManager;
}

export function getOasisNativeManager(): NativeOasisManager {
  return nativeManager;
}

export async function closeAllOasisToolSessions(): Promise<void> {
  const runtime = await loadOasisRuntime();
  const { closeOasisMcp } = await import("../../../mcp/oasis-mcp.js");
  await Promise.all([
    browserManager.closeAll(),
    nativeManager.closeAll(),
    runtime.ext.closeOasisPools(),
    closeOasisMcp(),
  ]);
}

export async function closeOasisToolSessionsForAgent(
  agentKey: string,
): Promise<void> {
  const runtime = await loadOasisRuntime();
  const { closeOasisMcp } = await import("../../../mcp/oasis-mcp.js");
  await Promise.all([
    browserManager.closeAgent(agentKey),
    nativeManager.closeAgent(agentKey),
    runtime.ext.closeOasisPools(agentKey),
    closeOasisMcp(agentKey),
  ]);
}

export function resetOasisToolManagersForTests(): void {
  browserManager = new SessionManager(config);
  nativeManager = new NativeOasisManager(config);
}

export { LAUNCH_OPTION_KEYS };

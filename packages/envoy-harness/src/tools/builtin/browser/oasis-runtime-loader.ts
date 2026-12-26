/**
 * Load the copied DSH Oasis JS runtime (bridge session, native CDP,
 * print worker, visual diff, markdown). Files are `.mjs` so the
 * TypeScript build does not compile them; `copy-oasis-bridge.mjs`
 * copies them into dist next to the compiled tools.
 */

import { existsSync } from "node:fs";
import * as path from "node:path";
import { pathToFileURL } from "node:url";
import { fileURLToPath } from "node:url";

function runtimeHref(file: string): string {
  const here = path.dirname(fileURLToPath(import.meta.url));
  const candidates = [
    path.join(here, "oasis-runtime", file),
    path.join(
      here,
      "..",
      "..",
      "..",
      "..",
      "src",
      "tools",
      "builtin",
      "browser",
      "oasis-runtime",
      file,
    ),
  ];
  for (const candidate of candidates) {
    if (existsSync(candidate)) return pathToFileURL(candidate).href;
  }
  throw new Error(
    `Oasis runtime file is missing: ${file} (looked in ${candidates.join(", ")})`,
  );
}

export interface OasisBridgeSession {
  id: string;
  dead: boolean;
  lastRevision: string | null;
  launchOptions?: Record<string, unknown>;
  page: { url(): string; title(): Promise<string> } | null;
  start(): Promise<void>;
  stop(): Promise<void>;
  close(): Promise<OasisActionResult>;
  status(): Promise<OasisActionResult>;
  execute(action: string, params?: Record<string, unknown>): Promise<OasisActionResult>;
  runExclusive<T>(fn: () => Promise<T>): Promise<T>;
}

export interface OasisEventBuffer {
  sequence: number;
  read(options?: Record<string, unknown>): Record<string, unknown>;
  summary(): Record<string, unknown> | null;
  push(type: string, data?: unknown): unknown;
}

export interface OasisNativeSession {
  id: string;
  dead: boolean;
  backend?: "sdk" | "serve";
  paused?: boolean;
  agentKey?: string;
  cwd?: string;
  startedAt?: number;
  lastUsedAt?: number;
  events?: OasisEventBuffer;
  launchOptions?: Record<string, unknown>;
  ws: { readyState: number } | null;
  isActive?(): boolean;
  start(): Promise<void>;
  send(method: string, params?: Record<string, unknown>): Promise<unknown>;
  invoke?(action: string, params?: Record<string, unknown>): Promise<unknown>;
  setReadOnly?(readOnly: boolean): void;
  close(): Promise<void>;
}

export interface OasisActionResult {
  ok?: boolean;
  text?: string;
  reason?: string;
  [key: string]: unknown;
}

export interface OasisUtil {
  DEFAULT_VIEWPORT: { width: number; height: number };
  isPlainObject(value: unknown): value is Record<string, unknown>;
  normalizeNavigableUrl(input: string): string;
  optionalBoolean(value: unknown, name: string): boolean | undefined;
  optionalNumber(
    value: unknown,
    name: string,
    opts?: { integer?: boolean; min?: number; max?: number },
  ): number | undefined;
  resolveWorkspacePath(
    raw: string,
    cwd: string,
    opts?: {
      allowOutside?: boolean;
      mustExist?: boolean;
      ensureParent?: boolean;
      label?: string;
    },
  ): Promise<string>;
  resolveWorkspaceDirectory(
    raw: string,
    cwd: string,
    opts?: { allowOutside?: boolean; create?: boolean; label?: string },
  ): Promise<string>;
  defaultExportPath(cwd: string, prefix: string, extension: string): string;
  safeFileStem(value: string): string;
  sanitizeSessionId(value: unknown): string;
  truncateText(text: unknown, maxChars?: number): string;
  safeJsonValue(value: unknown, maxChars?: number): unknown;
  cleanJson(value: unknown): unknown;
}

export type OasisBridgeSessionConstructor = new (
  opts: Record<string, unknown>,
) => OasisBridgeSession;

export interface OasisRuntime {
  /** Available after {@link loadOasisBridgeSession} has loaded the optional bridge. */
  BridgeBrowserSession?: OasisBridgeSessionConstructor;
  NativeOasisSession: new (opts: Record<string, unknown>) => OasisNativeSession;
  SdkOasisSession: new (opts: Record<string, unknown>) => OasisNativeSession;
  // Shared JavaScript runtime modules are copied unchanged into dist.
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  ext: OasisExtensions;
  runPrint(opts: {
    request: Record<string, unknown>;
    cwd: string;
    config: Record<string, unknown>;
    signal?: AbortSignal;
  }): Promise<Record<string, unknown>>;
  comparePngFiles(opts: {
    baselinePath: string;
    currentPath: string;
    diffPath?: string;
    threshold?: number;
    includeAA?: boolean;
  }): Promise<Record<string, unknown>>;
  markdownToHtml(markdown: string, opts?: { title?: string }): string;
  isSensitiveSceneNode(node: unknown): boolean;
  redactOasisResult(value: unknown): unknown;
  createOasisRequestPolicy(opts?: {
    allowPrivateNetwork?: boolean;
    blockedHostnames?: ReadonlyArray<string>;
  }): (request: { url: string }) => "allow" | { action: "deny"; reason: string };
  util: OasisUtil;
}

/* eslint-disable @typescript-eslint/no-explicit-any */
export interface OasisAuthStore {
  loadForLaunch(value: unknown): Promise<{ cookies: Record<string, unknown>[]; origins: unknown[] }>;
  save(name: string, state: unknown, ttlHours?: number): Promise<Record<string, unknown>>;
  load(name: string): Promise<{ cookies: Record<string, unknown>[]; origins: unknown[] }>;
  list(): Promise<Record<string, unknown>[]>;
  delete(name: string): Promise<Record<string, unknown>>;
}

export interface OasisExtensions {
  AuthStore: new (opts: { cwd: string; agentKey: string; scope?: "session" | "workspace" }) => OasisAuthStore;
  cookieMetadata(cookies?: unknown[]): unknown[];
  validateCookies(cookies: unknown): Record<string, unknown>[];
  prepareNetworkRules(rules: unknown, opts: { cwd: string; allowOutside?: boolean }): Promise<Record<string, unknown>[]>;
  validateHeaders(headers: unknown, label?: string): Record<string, string>;
  prepareWatchers(watchers: unknown, opts: { cwd: string; allowOutside?: boolean }): Promise<Record<string, unknown>[]>;
  validateTarget(target: unknown, label?: string): unknown;
  sanitize(value: unknown): unknown;
  sanitizeDiff(diff: unknown, snapshots?: unknown[]): unknown;
  buildPdfOptions(options?: Record<string, unknown>): Record<string, unknown>;
  timelineOptions(options?: Record<string, unknown>): Record<string, unknown> | undefined;
  runPooledPrint(opts: {
    request: Record<string, unknown>;
    cwd: string;
    config: Record<string, unknown>;
    signal?: AbortSignal;
    agentKey: string;
  }): Promise<Record<string, unknown>>;
  closeOasisPools(agentKey?: string): Promise<void>;
}
/* eslint-enable @typescript-eslint/no-explicit-any */

let cached: Promise<OasisRuntime> | undefined;

export function loadOasisRuntime(): Promise<OasisRuntime> {
  if (cached === undefined) {
    cached = (async () => {
        const [native, print, visual, markdown, redact, policy, util, sdk, auth, network, watchers, events, pdf, pool] =
          await Promise.all([
          import(runtimeHref("native-oasis.mjs")),
          import(runtimeHref("print.mjs")),
          import(runtimeHref("visual-diff.mjs")),
          import(runtimeHref("markdown.mjs")),
          import(runtimeHref("redact.mjs")),
          import(runtimeHref("request-policy.mjs")),
            import(runtimeHref("util.mjs")),
            import(runtimeHref("sdk-oasis.mjs")),
            import(runtimeHref("auth-store.mjs")),
            import(runtimeHref("network-rules.mjs")),
            import(runtimeHref("watchers.mjs")),
            import(runtimeHref("events.mjs")),
            import(runtimeHref("pdf-options.mjs")),
            import(runtimeHref("pool.mjs")),
          ]);
        return {
          NativeOasisSession: native.NativeOasisSession,
          SdkOasisSession: sdk.SdkOasisSession,
          ext: {
            AuthStore: auth.AuthStore,
            cookieMetadata: auth.cookieMetadata,
            validateCookies: auth.validateCookies,
            prepareNetworkRules: network.prepareNetworkRules,
            validateHeaders: network.validateHeaders,
            prepareWatchers: watchers.prepareWatchers,
            validateTarget: watchers.validateTarget,
            sanitize: events.sanitize,
            sanitizeDiff: events.sanitizeDiff,
            buildPdfOptions: pdf.buildPdfOptions,
            timelineOptions: pdf.timelineOptions,
            runPooledPrint: pool.runPooledPrint,
            closeOasisPools: pool.closeOasisPools,
          },
        runPrint: print.runPrint,
        comparePngFiles: visual.comparePngFiles,
        markdownToHtml: markdown.markdownToHtml,
        isSensitiveSceneNode: redact.isSensitiveSceneNode,
        redactOasisResult: redact.redactOasisResult,
        createOasisRequestPolicy: policy.createOasisRequestPolicy,
        util: util as OasisUtil,
      };
    })();
  }
  return cached;
}

/**
 * Playwright is optional. Load its bridge only when a compatibility tool
 * starts a session, so native Oasis tools work without those packages.
 * Failed loads are not cached here; the shared runtime stays usable.
 */
export async function loadOasisBridgeSession(): Promise<OasisBridgeSessionConstructor> {
  const href = runtimeHref("browser.mjs");
  // Check both packages: browser.mjs imports playwright-core, while its
  // child process imports @oasiswww/playwright.
  for (const name of ["playwright-core", "@oasiswww/playwright"]) {
    try {
      await import(name);
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      const message = error instanceof Error ? error.message : String(error);
      if (
        (code === "MODULE_NOT_FOUND" || code === "ERR_MODULE_NOT_FOUND") &&
        message.includes(`'${name}'`)
      ) {
        throw new Error(
          `Playwright compatibility needs the optional package ${name}. ` +
            "Install @oasiswww/playwright and playwright-core, or use oasis_native.",
          { cause: error },
        );
      }
      throw error;
    }
  }
  const browser = await import(href);
  const runtime = await loadOasisRuntime();
  runtime.BridgeBrowserSession = browser.BridgeBrowserSession;
  return browser.BridgeBrowserSession;
}

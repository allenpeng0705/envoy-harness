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

export interface OasisNativeSession {
  id: string;
  dead: boolean;
  launchOptions?: Record<string, unknown>;
  ws: { readyState: number } | null;
  start(): Promise<void>;
  send(method: string, params?: Record<string, unknown>): Promise<unknown>;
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

let cached: Promise<OasisRuntime> | undefined;

export function loadOasisRuntime(): Promise<OasisRuntime> {
  if (cached === undefined) {
    cached = (async () => {
      const [native, print, visual, markdown, redact, policy, util] =
        await Promise.all([
          import(runtimeHref("native-oasis.mjs")),
          import(runtimeHref("print.mjs")),
          import(runtimeHref("visual-diff.mjs")),
          import(runtimeHref("markdown.mjs")),
          import(runtimeHref("redact.mjs")),
          import(runtimeHref("request-policy.mjs")),
          import(runtimeHref("util.mjs")),
        ]);
      return {
        NativeOasisSession: native.NativeOasisSession,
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

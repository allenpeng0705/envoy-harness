/**
 * Defaults and option allow-lists for DSH-parity Oasis tools.
 */

export const OASIS_BROWSER_ACTIONS = [
  "launch",
  "open",
  "observe",
  "find",
  "diff",
  "resolve",
  "click",
  "type",
  "fill",
  "press",
  "scroll",
  "scroll_to",
  "hover",
  "select",
  "drag",
  "screenshot",
  "pdf",
  "eval",
  "html",
  "wait",
  "back",
  "forward",
  "reload",
  "playwright",
  "cdp",
  "downloads",
  "status",
  "close",
  "accessibility",
  "locator",
  "network",
  "dialogs",
  "events",
  "auth",
  "emulate",
  "pages",
  "server",
] as const;

export type OasisBrowserAction = (typeof OASIS_BROWSER_ACTIONS)[number];

export const OASIS_PRINT_FORMATS = [
  "pdf",
  "png",
  "sdl",
  "sdl-json",
  "html",
] as const;

export type OasisPrintFormat = (typeof OASIS_PRINT_FORMATS)[number];

export const OASIS_NATIVE_ACTIONS = [
  "launch",
  "open",
  "observe",
  "find",
  "capture",
  "call",
  "status",
  "close",
  "load_html",
  "history",
  "events",
  "watch",
  "wait",
  "act",
  "frames",
  "eval",
  "html",
  "configure",
  "network",
  "dialogs",
  "auth",
  "export",
  "tabs",
  "viewer",
  "scenario",
  "visual_qa",
] as const;

export type OasisNativeAction = (typeof OASIS_NATIVE_ACTIONS)[number];

export const OASIS_NATIVE_METHODS = [
  "Oasis.back",
  "Oasis.captureViewportImage",
  "Oasis.clickHandle",
  "Oasis.clickPoint",
  "Oasis.diffSpatialScene",
  "Oasis.drag",
  "Oasis.fillForm",
  "Oasis.findInScene",
  "Oasis.forward",
  "Oasis.hoverHandle",
  "Oasis.listDownloads",
  "Oasis.observeSpatialScene",
  "Oasis.pressKey",
  "Oasis.resolveSceneHandle",
  "Oasis.scroll",
  "Oasis.scrollToHandle",
  "Oasis.selectOption",
  "Oasis.setDownloadBehavior",
  "Oasis.setInputFiles",
  "Oasis.stroke",
  "Oasis.strokeBatch",
  "Oasis.typeIntoHandle",
] as const;

export const LAUNCH_OPTION_KEYS = new Set([
  "viewport",
  "headless",
  "colorScheme",
  "allowPrivateNetwork",
  "profileDir",
  "downloadsDir",
  "cookiesFile",
  "userAgent",
  "proxy",
  "strict",
]);

export const NATIVE_LAUNCH_OPTION_KEYS = new Set([
  ...LAUNCH_OPTION_KEYS,
  "backend",
  "locale",
  "timezone",
  "useEnvProxy",
  "watchers",
  "networkRules",
  "dialog",
  "auth",
  "observe",
  "capability",
]);

export const PDF_OPTION_KEYS = new Set([
  "format",
  "paperFormat",
  "pageSize",
  "paperWidth",
  "paperHeight",
  "landscape",
  "scale",
  "printBackground",
  "mediaType",
  "layoutMode",
  "layoutWidth",
  "shrinkToFit",
  "wrapScrollableCodeBlocks",
  "pageRanges",
  "compress",
  "title",
  "margins",
  "marginTop",
  "marginRight",
  "marginBottom",
  "marginLeft",
]);

export const BROWSER_OPTION_KEYS: Record<OasisBrowserAction, ReadonlySet<string>> =
  {
    launch: new Set([...LAUNCH_OPTION_KEYS, "locale", "timezone", "useEnvProxy", "auth"]),
    open: new Set([...LAUNCH_OPTION_KEYS, "locale", "timezone", "useEnvProxy", "auth"]),
    observe: new Set([
      "mode",
      "camera",
      "handle",
      "maxBytes",
      "includeSnapshot",
      "includeOffscreenSummary",
      "includeUnpainted",
      "includeNestedFrames",
      "settle",
      "pageIndex",
      "compact",
      "compactMaxNodes",
    ]),
    find: new Set([
      "maxResults",
      "settle",
      "within",
      "rect",
      "visibleOnly",
      "minWidth",
      "minHeight",
    ]),
    diff: new Set([
      "sinceRevision",
      "mode",
      "handle",
      "camera",
      "maxBytes",
      "includeSnapshot",
      "includeOffscreenSummary",
      "includeUnpainted",
      "includeNestedFrames",
      "settle",
      "pageIndex",
    ]),
    resolve: new Set(),
    click: new Set([
      "button",
      "clickCount",
      "modifiers",
      "ratioX",
      "ratioY",
      "offsetX",
      "offsetY",
    ]),
    type: new Set(["clear", "keystrokes", "submit"]),
    fill: new Set(["fields", "submit"]),
    press: new Set(["repeat", "modifiers"]),
    scroll: new Set(["x", "y", "deltaX", "deltaY"]),
    scroll_to: new Set(["align"]),
    hover: new Set(),
    select: new Set(["value", "label", "index"]),
    drag: new Set([
      "fromHandle",
      "toHandle",
      "from",
      "to",
      "path",
      "steps",
      "deltaX",
      "deltaY",
    ]),
    screenshot: new Set([
      "handle",
      "revision",
      "padding",
      "rect",
      "fullDocument",
      "scale",
    ]),
    pdf: PDF_OPTION_KEYS,
    eval: new Set(["expression", "timeoutMs"]),
    html: new Set(),
    wait: new Set(["ms", "selector", "script", "timeoutMs"]),
    back: new Set(),
    forward: new Set(),
    reload: new Set(),
    playwright: new Set(["code", "file", "timeoutMs"]),
    cdp: new Set(["method", "params", "refresh"]),
    downloads: new Set(),
    status: new Set(),
    close: new Set(),
    accessibility: new Set(["locator"]),
    locator: new Set(["locator", "operation", "limit", "value", "files", "state", "timeoutMs"]),
    network: new Set(["operation", "rules", "id"]),
    dialogs: new Set(["operation", "accept", "promptText", "once", "type"]),
    events: new Set(["cursor", "types", "level", "contains", "limit", "clear"]),
    auth: new Set(["operation", "name", "cookies", "urls", "ttlHours", "scope"]),
    emulate: new Set(["viewport", "colorScheme", "media", "reducedMotion", "timezone", "locale", "userAgent"]),
    pages: new Set(["operation", "page", "context"]),
    server: new Set(["operation"]),
  };

export const PRINT_OPTION_KEYS = new Set([
  ...[...LAUNCH_OPTION_KEYS].filter((key) => key !== "headless"),
  ...PDF_OPTION_KEYS,
  "waitSelector",
  "waitScript",
  "waitMs",
  "timeoutMs",
  "fullDocument",
  "maxBytes",
  "frames",
  "intervalMs",
  "startMs",
  "preset",
  "locale",
  "timezone",
  "useEnvProxy",
  "networkRules",
  "watchers",
  "dialog",
  "auth",
  "diagnostics",
  "pool",
]);

export interface OasisToolConfig {
  defaultViewport: { width: number; height: number };
  allowPrivateNetwork: boolean;
  blockedHostnames: string[];
  allowOutsideWorkspace: boolean;
  revisionPolicy: "strict" | "recent";
  maxSessionsPerAgent: number;
  maxNativeSessionsPerAgent: number;
  actionTimeoutMs: number;
  scriptTimeoutMs: number;
  printTimeoutMs: number;
  startupTimeoutMs: number;
  maxOutputChars: number;
  headless: boolean;
  nativeBackend?: "sdk" | "serve";
  maxTotalNativeSessions?: number;
  idleSessionTimeoutMs?: number;
  allowPlaywrightServer?: boolean;
}

export const DEFAULT_OASIS_TOOL_CONFIG: OasisToolConfig = {
  defaultViewport: { width: 1280, height: 800 },
  allowPrivateNetwork: false,
  blockedHostnames: [],
  allowOutsideWorkspace: false,
  revisionPolicy: "strict",
  maxSessionsPerAgent: 2,
  maxNativeSessionsPerAgent: 4,
  nativeBackend: process.env.ENVOY_OASIS_NATIVE_BACKEND === "serve" ? "serve" : "sdk",
  maxTotalNativeSessions: 16,
  idleSessionTimeoutMs: 30 * 60 * 1000,
  actionTimeoutMs: 30_000,
  scriptTimeoutMs: 120_000,
  printTimeoutMs: 120_000,
  startupTimeoutMs: 30_000,
  maxOutputChars: 24_000,
  headless: true,
};

export function validateOptionKeys(
  label: string,
  options: Record<string, unknown>,
  allowed: ReadonlySet<string>,
): void {
  const unknown = Object.keys(options).filter((key) => !allowed.has(key));
  if (unknown.length === 0) return;
  const allowedText = allowed.size === 0 ? "(none)" : [...allowed].join(", ");
  throw new Error(
    `options.${unknown[0]} is not supported for ${label}. Allowed options: ${allowedText}`,
  );
}

export function getOptions(args: { options?: unknown }): Record<string, unknown> {
  if (args.options === undefined) return {};
  if (
    typeof args.options !== "object" ||
    args.options === null ||
    Array.isArray(args.options)
  ) {
    throw new Error("options must be a JSON object");
  }
  return args.options as Record<string, unknown>;
}

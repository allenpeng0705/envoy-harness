import type { ToolContext } from "../../types.js";
import { isWebBrowserAccessAllowed } from "../../../permissions/webdev-roots.js";

type Rec = Record<string, unknown>;

export function collaborationKind(ctx: ToolContext): string {
  const session = ctx.session as ToolContext["session"] | undefined;
  return typeof session?.getCollaborationMode === "function"
    ? session.getCollaborationMode().kind
    : "default";
}

export function isOasisReadOnly(ctx: ToolContext): boolean {
  const kind = collaborationKind(ctx);
  return (
    kind === "plan" ||
    kind === "review" ||
    ctx.sandboxPolicy?.mode === "read-only" ||
    !isWebBrowserAccessAllowed(ctx.sandboxPolicy)
  );
}

const READ_ONLY_CALLS = new Set([
  "Oasis.observeSpatialScene",
  "Oasis.findInScene",
  "Oasis.diffSpatialScene",
  "Oasis.resolveSceneHandle",
  "Oasis.listDownloads",
]);

function watcherMutates(watchers: unknown): boolean {
  if (!Array.isArray(watchers)) return false;
  return watchers.some((w) => {
    const action = (w as { do?: { action?: string } } | null)?.do?.action ?? "record";
    return !["record", "extract", "finish"].includes(action);
  });
}

/** Classify native actions. Existing browsing actions retain their previous behavior. */
export function isNativeMutation(
  action: string,
  params: Rec = {},
  options: Rec = {},
  method?: string,
  filePath?: string,
): boolean {
  const op = params.operation;
  switch (action) {
    case "launch":
    case "open":
      return (
        watcherMutates(options.watchers) ||
        options.auth !== undefined ||
        options.networkRules !== undefined ||
        options.dialog !== undefined
      );
    case "observe":
    case "find":
    case "status":
    case "close":
    case "capture":
      // Existing capture behavior is retained for compatibility.
      return false;
    case "call":
      return method !== undefined && !READ_ONLY_CALLS.has(method);
    case "events":
      return params.clear === true;
    case "html":
      return filePath !== undefined;
    case "wait":
      return params.script !== undefined;
    case "act":
      return op !== undefined && op !== "extract";
    case "frames":
      return op !== undefined && !["list", "observe", "find", "extract"].includes(String(op));
    case "watch":
      return op === "add" && watcherMutates(params.watchers);
    case "network":
      return op !== undefined && op !== "list";
    case "dialogs":
      return op === undefined
        ? params.accept !== undefined
        : op !== "list";
    case "auth":
      return !["list", "cookies"].includes(String(op ?? "list"));
    case "tabs":
      return op !== undefined && !["list", "switch"].includes(String(op));
    case "scenario": {
      if (!Array.isArray(params.steps)) return false;
      return params.steps.some((step) => {
        if (!step || typeof step !== "object") return false;
        const s = step as Rec;
        if (s.action === "assert") return false;
        return isNativeMutation(
          String(s.action),
          (s.params && typeof s.params === "object" ? s.params : {}) as Rec,
          {},
          typeof s.method === "string" ? s.method : undefined,
          typeof s.path === "string" ? s.path : undefined,
        );
      });
    }
    case "history":
    case "load_html":
    case "eval":
    case "configure":
    case "export":
    case "viewer":
    case "visual_qa":
      return true;
    default:
      return true;
  }
}

export function scenarioPermissionError(
  ctx: ToolContext,
  action: string,
  params: Rec,
  method?: string,
  filePath?: string,
): string | undefined {
  const denied = nativePermissionError(ctx, action, params, {}, method, filePath);
  if (denied) return denied;
  if (action === "call" && isOasisReadOnly(ctx) && isNativeMutation(action, params, {}, method, filePath)) {
    return 'oasis_native scenario action "call" changes browser state and is blocked in read-only mode';
  }
  return undefined;
}

export function nativePermissionError(
  ctx: ToolContext,
  action: string,
  params: Rec = {},
  options: Rec = {},
  method?: string,
  filePath?: string,
): string | undefined {
  if (collaborationKind(ctx) === "review") {
    return "blocked by collaboration mode (review): oasis_native is not allowed";
  }
  if (!isOasisReadOnly(ctx)) return undefined;
  // Preserve the original browsing actions; enforce read-only behavior for new capabilities.
  if (action === "call") return undefined;
  if (isNativeMutation(action, params, options, method, filePath)) {
    return `oasis_native action "${action}" changes browser or workspace state and is blocked in read-only mode`;
  }
  return undefined;
}

/**
 * Gate `browser_*` / `oasis_*` tools behind the live sandbox policy.
 */

import { isWebBrowserAccessAllowed } from "../../../permissions/webdev-roots.js";
import type { ToolContext, ToolResult } from "../../types.js";

export function browserAccessDeniedResult(): ToolResult<string> {
  return {
    content:
      "browser_* / oasis_* tools need a sandbox policy " +
      "(read-only, workspace-write, or danger-full-access) or ENVOY_WEB_TOOLS=1.",
    isError: true,
  };
}

export function requireBrowserAccess(
  ctx: ToolContext,
): ToolResult<string> | undefined {
  if (isWebBrowserAccessAllowed(ctx.sandboxPolicy)) return undefined;
  return browserAccessDeniedResult();
}

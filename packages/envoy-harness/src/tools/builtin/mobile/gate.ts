/**
 * Gate `device_*` tools behind the live sandbox policy.
 */

import { isMobileDeviceAccessAllowed } from "../../../permissions/mobile-roots.js";
import type { ToolContext, ToolResult } from "../../types.js";

export function mobileAccessDeniedResult(): ToolResult<string> {
  return {
    content:
      "device_* tools need a sandbox policy " +
      "(read-only, workspace-write, or danger-full-access) or ENVOY_MOBILE_TOOLS=1.",
    isError: true,
  };
}

export function requireMobileAccess(
  ctx: ToolContext,
): ToolResult<string> | undefined {
  if (isMobileDeviceAccessAllowed(ctx.sandboxPolicy)) return undefined;
  return mobileAccessDeniedResult();
}

/**
 * Domain packs (`oasis_*` / `browser_*` / `device_*`) are registered on
 * the default catalog so the model can select them. Hosts may still
 * re-sync after `set_policy` / `/preset`; packs are never removed
 * mid-process because ACP builds the registry once at process start.
 */

import type { SandboxPolicy } from "../types.js";
import type { ToolRegistry } from "./registry.js";
import { BROWSER_TOOLS, MOBILE_DEVICE_TOOLS } from "./builtin/index.js";
import { isWebBrowserAccessAllowed } from "../permissions/webdev-roots.js";
import { isMobileDeviceAccessAllowed } from "../permissions/mobile-roots.js";
import { isOasisMcpEnabled, registerOasisMcpTools } from "../mcp/oasis-mcp.js";

/**
 * Register browser_* / oasis_* / device_* when requested.
 * Already-registered names are skipped so a later sync can
 * add missing packs without throwing DuplicateToolError.
 */
export function registerDomainBuiltinTools(
  tools: ToolRegistry,
  opts: { browser?: boolean; mobile?: boolean },
): void {
  if (opts.browser) {
    for (const t of BROWSER_TOOLS) {
      if (!tools.has(t.name)) tools.register(t);
    }
    if (isOasisMcpEnabled()) registerOasisMcpTools(tools);
  }
  if (opts.mobile) {
    for (const t of MOBILE_DEVICE_TOOLS) {
      if (!tools.has(t.name)) tools.register(t);
    }
  }
}

/** Derive domain pack flags from the resolved sandbox policy + env. */
export function domainPacksFromPolicy(policy: SandboxPolicy): {
  browser: boolean;
  mobile: boolean;
} {
  return {
    browser: isWebBrowserAccessAllowed(policy),
    mobile: isMobileDeviceAccessAllowed(policy),
  };
}

/** Default domain packs: the model chooses `oasis_*` / `browser_*` / `device_*`. */
export function defaultDomainPacks(): { browser: boolean; mobile: boolean } {
  return { browser: true, mobile: true };
}

/**
 * Keep domain tools on the agent's registry.
 * Packs are never removed mid-process; ACP sessions share one catalog.
 */
export function syncDomainBuiltinToolsForAgent(agent: {
  tools?: ToolRegistry;
  sandboxPolicy?: SandboxPolicy;
}): void {
  if (agent.tools === undefined) return;
  registerDomainBuiltinTools(agent.tools, defaultDomainPacks());
}

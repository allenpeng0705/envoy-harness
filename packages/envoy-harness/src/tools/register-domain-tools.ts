/**
 * Domain packs (`oasis_*` / `browser_*` / `device_*`) stay out of the
 * default catalog until the live sandbox policy (or env) unlocks them.
 * Hosts must re-sync after `set_policy` / `/preset` because ACP builds
 * the registry once at process start.
 */

import type { SandboxPolicy } from "../types.js";
import type { ToolRegistry } from "./registry.js";
import { BROWSER_TOOLS, MOBILE_DEVICE_TOOLS } from "./builtin/index.js";
import { isWebBrowserAccessAllowed } from "../permissions/webdev-roots.js";
import { isMobileDeviceAccessAllowed } from "../permissions/mobile-roots.js";

/**
 * Register browser_* / oasis_* / device_* only when requested.
 * Already-registered names are skipped so a later policy unlock can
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

/**
 * Add newly unlocked domain tools to the agent's registry.
 * Packs are never removed mid-process: execute-time gates still
 * follow the live policy, and ACP sessions share one catalog.
 */
export function syncDomainBuiltinToolsForAgent(agent: {
  tools?: ToolRegistry;
  sandboxPolicy?: SandboxPolicy;
}): void {
  if (agent.tools === undefined || agent.sandboxPolicy === undefined) return;
  registerDomainBuiltinTools(agent.tools, domainPacksFromPolicy(agent.sandboxPolicy));
}

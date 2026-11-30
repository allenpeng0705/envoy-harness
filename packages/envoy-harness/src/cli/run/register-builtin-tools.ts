/**
 * Register built-in tools for CLI / ACP hosts with spill enabled
 * for glob/grep/bash (oversized results land under the state spill dir,
 * session-scoped at write time via ctx.session.id), plus optional
 * `session_query` over the persisted session directory.
 */

import * as path from "node:path";

import {
  BROWSER_TOOLS,
  CODING_BUILTIN_TOOLS,
  MOBILE_DEVICE_TOOLS,
} from "../../tools/builtin/index.js";
import {
  createSessionQueryService,
  createSpillStore,
  makeBashTool,
  makeGlobTool,
  makeGrepTool,
  makeSpillReadTool,
  registerSessionQueryTool,
  type SandboxPolicy,
  type ToolRegistry,
} from "../../index.js";
import { isWebBrowserAccessAllowed } from "../../permissions/webdev-roots.js";
import { isMobileDeviceAccessAllowed } from "../../permissions/mobile-roots.js";
import { resolveWritableEnvoyStateRoot } from "../../paths/state-root.js";

export function registerCliBuiltinTools(
  tools: ToolRegistry,
  opts?: { spillRoot?: string; sessionDir?: string },
): { spill: ReturnType<typeof createSpillStore> } {
  for (const t of CODING_BUILTIN_TOOLS) {
    if (t.name === "glob" || t.name === "grep" || t.name === "bash") continue;
    tools.register(t);
  }
  const root =
    opts?.spillRoot ??
    path.join(resolveWritableEnvoyStateRoot(), "spill");
  const spill = createSpillStore({
    root,
    // Default lifecycle: 7d TTL, 512 MiB cap.
    defaultMaxAgeMs: 7 * 24 * 60 * 60 * 1000,
    defaultMaxTotalBytes: 512 * 1024 * 1024,
  });
  tools.register(makeBashTool({ spill }));
  tools.register(makeGlobTool({ spill }));
  tools.register(makeGrepTool({ spill }));
  tools.register(makeSpillReadTool(spill));
  // Opportunistic GC — best-effort, never blocks registration.
  void spill.gc().catch(() => undefined);

  if (opts?.sessionDir !== undefined && opts.sessionDir.length > 0) {
    const service = createSessionQueryService({ dir: opts.sessionDir });
    // Warm the index in the background; the tool can also reindex on demand.
    void service.reindex().catch(() => undefined);
    registerSessionQueryTool(tools, service);
  }
  return { spill };
}

/**
 * Register browser_* / device_* only when the sandbox policy (or env)
 * unlocks them — keeps them out of the default model catalog.
 */
export function registerDomainBuiltinTools(
  tools: ToolRegistry,
  opts: { browser?: boolean; mobile?: boolean },
): void {
  if (opts.browser) {
    for (const t of BROWSER_TOOLS) tools.register(t);
  }
  if (opts.mobile) {
    for (const t of MOBILE_DEVICE_TOOLS) tools.register(t);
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

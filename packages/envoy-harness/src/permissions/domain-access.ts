/**
 * Domain tools (`oasis_*` / `browser_*` / `device_*`) are model-selected.
 * Hosts register them on the default catalog; execute-time access follows
 * the live sandbox mode. The matching writable roots and network bit
 * expand only in the context of the domain tool call itself.
 */

import type { SandboxPolicy } from "../types.js";
import { sandboxModeAllowsDomainTools } from "./domain-mode.js";
import { mobileWritableRoots } from "./mobile-roots.js";
import { webdevWritableRoots } from "./webdev-roots.js";

export { sandboxModeAllowsDomainTools };

export function isBrowserDomainTool(name: string): boolean {
  return name.startsWith("oasis_") || name.startsWith("browser_") || name.startsWith("mcp__oasis__");
}

export function isMobileDomainTool(name: string): boolean {
  return name.startsWith("device_");
}

/**
 * Return a policy with expanded writable roots + network for a domain tool.
 * Named `webdev` / `mobile` presets still apply the same roots at session
 * start; this path covers default workspace-write / plan read-only.
 */
export function expandSandboxPolicyForDomainTool(
  policy: SandboxPolicy,
  toolName: string,
  cwd: string,
): SandboxPolicy {
  const browser = isBrowserDomainTool(toolName);
  const mobile = isMobileDomainTool(toolName);
  if (!browser && !mobile) return policy;

  const extra = [
    ...(browser ? webdevWritableRoots({ cwd }) : []),
    ...(mobile ? mobileWritableRoots({ cwd }) : []),
  ];
  const roots = [...policy.writableRoots];
  let changed = policy.networkAccess !== true;
  for (const root of extra) {
    if (!roots.includes(root)) {
      roots.push(root);
      changed = true;
    }
  }
  if (!changed) return policy;
  return {
    ...policy,
    writableRoots: roots,
    networkAccess: true,
  };
}

/**
 * Shared PreToolUse ask wiring for CLI hosts (one-shot, REPL).
 * Mirrors ACP's installLivePermissionHook so `--approval` / presets
 * actually drive asks instead of sitting inert on Agent.approval.
 */

import type { Agent } from "../../agent.js";
import type { AskForApproval } from "../../types.js";
import {
  shouldAskUnderAutoRun,
  type AutoRunPolicy,
} from "../../permissions/auto-run.js";
import {
  installToolPermissionAskHook,
  type ToolPermissionAskResult,
} from "../../protocol/permission-hook.js";

export interface InstallCliPermissionAskOptions {
  /**
   * When true (headless defaultAskHandler that always denies), map
   * `on-request` / `granular` to safe-only so reads still run; only
   * risky tools hit ask→deny. Interactive hosts pass false.
   */
  headlessDenyHandler?: boolean;
}

/**
 * Whether this tool call should pause on askHandler under CLI policy.
 * Returns `false` (auto-allow), `true` (ask host), or `"deny"` (hard block).
 */
export function shouldAskForCliTool(
  opts: {
    autoRun?: AutoRunPolicy;
    approval?: AskForApproval;
    toolName: string;
    args?: unknown;
    workspaceRoot?: string;
    headlessDenyHandler?: boolean;
  },
): ToolPermissionAskResult {
  const workspaceOpt =
    opts.workspaceRoot !== undefined
      ? { workspaceRoot: opts.workspaceRoot }
      : undefined;
  const fromAuto = shouldAskUnderAutoRun(
    opts.autoRun,
    opts.toolName,
    opts.args,
    workspaceOpt,
  );
  if (fromAuto !== undefined) return fromAuto;

  const approval = opts.approval ?? "on-request";
  if (approval === "never") return false;

  if (
    approval === "unless-trusted" ||
    (opts.headlessDenyHandler === true &&
      (approval === "on-request" || approval === "granular"))
  ) {
    const needAsk =
      shouldAskUnderAutoRun(
        "safe-only",
        opts.toolName,
        opts.args,
        workspaceOpt,
      ) ?? true;
    // Safe tools: auto-allow. Risky tools: interactive ask, or hard-deny
    // in headless mode (REPL still has a stdin ask shim via userQuestions —
    // returning `true` here would hang tests / non-TTY runs waiting for input).
    if (!needAsk) return false;
    return opts.headlessDenyHandler === true ? "deny" : true;
  }

  // Interactive on-request / granular: ask for every tool.
  return true;
}

/** Install PreToolUse ask hook on the agent's hook registry. */
export function installCliPermissionAskHook(
  agent: Agent,
  options?: InstallCliPermissionAskOptions,
): () => void {
  return installToolPermissionAskHook(agent.hooks, {
    shouldAsk: (toolName, args) =>
      shouldAskForCliTool({
        ...(agent.autoRun !== undefined ? { autoRun: agent.autoRun } : {}),
        approval: agent.approval,
        toolName,
        args,
        workspaceRoot: agent.cwd,
        ...(options?.headlessDenyHandler !== undefined
          ? { headlessDenyHandler: options.headlessDenyHandler }
          : {}),
      }),
  });
}

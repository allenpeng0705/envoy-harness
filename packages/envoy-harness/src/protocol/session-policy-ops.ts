/**
 * ACP/SDK session/set_policy and session/get_policy.
 *
 * Kept out of agent-backend.ts so that file stays nearer the module-size
 * cap. Domain tools stay on the catalog after set_policy because ACP
 * builds the registry once at process start.
 */

import type { AutoRunPolicy } from "../permissions/auto-run.js";
import { matchPermissionPreset } from "../permissions/presets.js";
import { syncDomainBuiltinToolsForAgent } from "../tools/register-domain-tools.js";
import type { LiveSession } from "./agent-backend-host.js";

function assertSessionIdle(live: LiveSession): void {
  if (live.abort !== undefined) {
    throw new Error("session busy");
  }
}

export async function setSessionPolicy(
  live: LiveSession,
  params: {
    preset?: "safe" | "ask-all" | "approve-all" | "mobile" | "webdev";
    sandbox?: "read-only" | "workspace-write" | "danger-full-access";
    approval?: "unless-trusted" | "on-request" | "granular" | "never";
    autoRun?: AutoRunPolicy;
  },
): Promise<{
  sandbox?: string;
  approval?: string;
  autoRun?: string;
  preset?: string;
}> {
  // autoRun alone is a flag the next shouldAsk reads — safe while a turn is
  // blocked on a permission ask (hosts offer "don't ask again" on that card).
  // Sandbox / approval / preset still need an idle session.
  const onlyAutoRun =
    params.autoRun !== undefined &&
    params.preset === undefined &&
    params.sandbox === undefined &&
    params.approval === undefined;
  if (!onlyAutoRun) assertSessionIdle(live);
  const out: {
    sandbox?: string;
    approval?: string;
    autoRun?: string;
    preset?: string;
  } = {};
  if (params.preset !== undefined) {
    // Use Agent.setPermissionPreset so mobile (and future presets)
    // also expand networkAccess + writableRoots — not just mode/approval.
    const preset = live.agent.setPermissionPreset(params.preset);
    live.autoRun = preset.autoRun;
    out.preset = preset.name;
    out.sandbox = preset.permissionMode;
    out.approval = preset.askForApproval;
    out.autoRun = preset.autoRun;
  }
  // Co-sent axes apply on top of the preset (one-knob first, then tweaks).
  if (params.sandbox !== undefined) {
    live.agent.setPermissionMode(params.sandbox);
    out.sandbox = params.sandbox;
  }
  if (params.approval !== undefined) {
    live.agent.setApprovalPolicy(params.approval);
    out.approval = params.approval;
  }
  if (params.autoRun !== undefined) {
    live.autoRun = params.autoRun;
    // Keep Agent.autoRun in sync so getPermissionPreset() / get_policy
    // do not report a stale named preset with a different auto-run axis.
    live.agent.autoRun = params.autoRun;
    out.autoRun = params.autoRun;
  }
  // After axis overrides, refresh the reported named preset (may clear).
  if (
    params.preset !== undefined &&
    (params.sandbox !== undefined ||
      params.approval !== undefined ||
      params.autoRun !== undefined)
  ) {
    const matched = live.agent.getPermissionPreset();
    if (matched !== undefined) out.preset = matched;
    else delete out.preset;
  }
  syncDomainBuiltinToolsForAgent(live.agent);
  return out;
}

export function getSessionPolicy(live: LiveSession): {
  sandbox: string;
  approval: string;
  autoRun?: string;
  preset?: string;
} {
  const sandbox = live.agent.getPermissionMode();
  const approval = live.agent.getApprovalPolicy();
  // Prefer the named preset on the agent (mobile vs webdev share axes).
  const preset =
    live.agent.getPermissionPreset() ??
    matchPermissionPreset({
      permissionMode: sandbox,
      askForApproval: approval,
      ...(live.autoRun !== undefined ? { autoRun: live.autoRun } : {}),
    });
  return {
    sandbox,
    approval,
    ...(live.autoRun !== undefined ? { autoRun: live.autoRun } : {}),
    ...(preset !== undefined ? { preset } : {}),
  };
}

/**
 * Canonical host tool wiring for one-shot / REPL / ACP / MCP server.
 *
 * Coding core (+ spill) → domain packs when unlocked → environment
 * (jobs/web/terminal/skills) → MCP bridge (deferred) → optional Cordis.
 */

import type { ConfigLayer } from "../../config/schema.js";
import { resolveAgentRuntimeConfig } from "../../config/apply.js";
import { wireEnvironmentTools } from "../../environment/index.js";
import { wireMcpClientsFromConfig } from "../../mcp/index.js";
import type { PermissionMode, SandboxPolicy } from "../../types.js";
import type { PermissionPresetName } from "../../permissions/presets.js";
import type { ToolRegistry } from "../../tools/registry.js";
import { withExposure } from "../../tools/deferred.js";
import { wireCordisExtensions } from "../../cordis/wire-from-config.js";
import type { SkillRegistry } from "../../skills/index.js";

import { registerCliBuiltinTools } from "./register-builtin-tools.js";
import {
  domainPacksFromPolicy,
  registerDomainBuiltinTools,
} from "../../tools/register-domain-tools.js";

export interface WireDefaultToolsOptions {
  tools: ToolRegistry;
  cwd: string;
  configLayer: ConfigLayer;
  /**
   * CLI/sandbox overrides fed into resolveAgentRuntimeConfig
   * (permissionMode, askForApproval).
   */
  runtimeDefaults?: {
    permissionMode?: PermissionMode;
    askForApproval?: SandboxPolicy["approval"];
  };
  /** Override spill root (tests). */
  spillRoot?: string;
  /**
   * Persisted session directory for `session_query`. When set,
   * the model-facing search tool is registered on the default surface.
   */
  sessionDir?: string;
  /** Pin skill discovery (tests / hosts). */
  skills?: SkillRegistry;
  /** Skip Cordis plugin load. */
  skipCordis?: boolean;
  /**
   * When false, skip MCP wiring. Default true.
   */
  wireMcp?: boolean;
}

export interface WiredDefaultTools {
  sandboxPolicy: SandboxPolicy;
  permissionMode: PermissionMode;
  askForApproval: SandboxPolicy["approval"];
  autoRun?: import("../../permissions/auto-run.js").AutoRunPolicy;
  permissionPreset?: PermissionPresetName;
  environment: ReturnType<typeof wireEnvironmentTools>;
  mcpWire: Awaited<ReturnType<typeof wireMcpClientsFromConfig>>;
  jobRegistry: ReturnType<typeof wireEnvironmentTools>["jobs"];
  cordisDispose?: () => Promise<void>;
  /** Domain packs that were registered. */
  domain: { browser: boolean; mobile: boolean };
  /** Shared spill store (bash/glob/grep) for session-end purge. */
  spill: import("../../spill/store.js").SpillStore;
}

/**
 * Full default tool stack for CLI hosts. Enables deferred web_search /
 * web_fetch so tool_search can grant them when enableToolSearch is on.
 */
export async function wireDefaultTools(
  opts: WireDefaultToolsOptions,
): Promise<WiredDefaultTools> {
  const { tools, cwd, configLayer } = opts;

  const { spill } = registerCliBuiltinTools(tools, {
    ...(opts.spillRoot !== undefined ? { spillRoot: opts.spillRoot } : {}),
    ...(opts.sessionDir !== undefined ? { sessionDir: opts.sessionDir } : {}),
  });

  const runtime = resolveAgentRuntimeConfig(cwd, configLayer, {
    ...(opts.runtimeDefaults?.permissionMode !== undefined
      ? { permissionMode: opts.runtimeDefaults.permissionMode }
      : {}),
    ...(opts.runtimeDefaults?.askForApproval !== undefined
      ? { askForApproval: opts.runtimeDefaults.askForApproval }
      : {}),
  });

  const domain = domainPacksFromPolicy(runtime.sandboxPolicy);
  registerDomainBuiltinTools(tools, domain);

  const mcpWire =
    opts.wireMcp === false
      ? undefined
      : await wireMcpClientsFromConfig(configLayer.mcpServers, tools, {
          deferred: true,
        });

  const environment = wireEnvironmentTools(tools, {
    ...(opts.skills !== undefined ? { skills: opts.skills } : {}),
  });
  // Rare network tools stay deferred until tool_search grants them.
  for (const name of ["web_search", "web_fetch"] as const) {
    const t = tools.get(name);
    if (t !== undefined) withExposure(t, "deferred");
  }

  let cordisDispose: (() => Promise<void>) | undefined;
  let jobRegistry = environment.jobs;
  if (opts.skipCordis !== true) {
    const cordisWire = await wireCordisExtensions({
      plugins: configLayer.cordisPlugins,
      cwd,
      tools,
      environment,
    });
    jobRegistry = cordisWire.jobs;
    if (cordisWire.cordisDispose !== undefined) {
      cordisDispose = cordisWire.cordisDispose;
    }
  }

  return {
    sandboxPolicy: runtime.sandboxPolicy,
    permissionMode: runtime.permissionMode,
    askForApproval: runtime.askForApproval,
    ...(runtime.autoRun !== undefined ? { autoRun: runtime.autoRun } : {}),
    ...(runtime.permissionPreset !== undefined
      ? { permissionPreset: runtime.permissionPreset }
      : {}),
    environment,
    mcpWire,
    jobRegistry,
    ...(cordisDispose !== undefined ? { cordisDispose } : {}),
    domain,
    spill,
  };
}

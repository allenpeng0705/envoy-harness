/**
 * Phase F — pick SandboxExecutor from policy + platform.
 *
 * **Resolver contract (post-review):**
 * 1. The kernel-level sandbox is **opt-in**. A policy with
 *    `backend: "none"` always resolves to a noop executor,
 *    regardless of platform.
 * 2. `force: "landlock" | "seatbelt" | "noop"` overrides the
 *    policy (used by tests and explicit CLI flags).
 * 3. When the policy says `backend: "linux-landlock"`:
 *    - on Linux → `LandlockSandboxExecutor`
 *    - on any other platform → **noop** (do NOT silently swap
 *      to seatbelt; the user asked for landlock, so we honor
 *      the noop fallback when their chosen backend is
 *      unavailable on this host). This is the
 *      hermeticity-preserving choice: never requires a real
 *      kernel unless explicitly asked.
 * 4. `backend: "process-fs-namespace"` is reserved (no
 *    implementation in v0); resolves to noop.
 *
 * The Agent passes `force: "noop"` only when its
 * `sandboxExecutor` option is the noop executor, and the CLI
 * `--sandbox-executor <name>` flag is the user-facing opt-in.
 */

import type { SandboxBackend, SandboxPolicy } from "../types.js";
import { LandlockSandboxExecutor } from "./backends/landlock.js";
import { SeatbeltSandboxExecutor } from "./backends/seatbelt.js";
import {
  WindowsJobSandboxExecutor,
  type WindowsJobSandboxExecutorOptions,
} from "./backends/windows-job.js";
import {
  WindowsSidecarSandboxExecutor,
  isWindowsSidecarAvailable,
  type WindowsSidecarSandboxExecutorOptions,
} from "./backends/windows-sidecar.js";
import { NoopSandboxExecutor, type SandboxExecutor } from "./types.js";

/**
 * Map `auto` to the platform kernel backend. Unknown platforms → `none`.
 */
export function defaultSandboxBackendForPlatform(
  platform: NodeJS.Platform = process.platform,
): Exclude<SandboxBackend, "auto"> {
  switch (platform) {
    case "linux":
      return "linux-landlock";
    case "darwin":
      return "darwin-sandbox";
    case "win32":
      return "windows-sandbox";
    default:
      return "none";
  }
}

export interface ResolveSandboxExecutorOptions {
  policy: SandboxPolicy;
  platform?: NodeJS.Platform;
  force?: "landlock" | "seatbelt" | "windows-sandbox" | "noop";
  landlock?: ConstructorParameters<typeof LandlockSandboxExecutor>[0];
  seatbelt?: ConstructorParameters<typeof SeatbeltSandboxExecutor>[0];
  windowsJob?: WindowsJobSandboxExecutorOptions;
  windowsSidecar?: WindowsSidecarSandboxExecutorOptions;
  /**
   * Explicit Windows executor choice. When set, overrides the
   * ambient sidecar-availability check (`isWindowsSidecarAvailable`
   * reads the environment + installed package, which is not
   * deterministic for tests and hosts). Hosts with a broken or
   * unwanted sidecar can force `"job"`.
   */
  windowsMode?: "sidecar" | "job";
}

/**
 * Pick the Windows executor: explicit `windowsMode` wins, then the
 * ambient sidecar check, then the Job-object fallback.
 */
function resolveWindowsExecutor(
  options: ResolveSandboxExecutorOptions,
): SandboxExecutor {
  if (options.windowsMode === "job") {
    return new WindowsJobSandboxExecutor(options.windowsJob);
  }
  if (options.windowsMode === "sidecar" || isWindowsSidecarAvailable()) {
    return new WindowsSidecarSandboxExecutor(options.windowsSidecar);
  }
  return new WindowsJobSandboxExecutor(options.windowsJob);
}

export function resolveSandboxExecutor(
  options: ResolveSandboxExecutorOptions,
): SandboxExecutor {
  // Explicit `force` wins.
  if (options.force === "noop") {
    return new NoopSandboxExecutor();
  }
  if (options.force === "landlock") {
    return new LandlockSandboxExecutor(options.landlock);
  }
  if (options.force === "seatbelt") {
    return new SeatbeltSandboxExecutor(options.seatbelt);
  }
  if (options.force === "windows-sandbox") {
    return resolveWindowsExecutor(options);
  }

  const platform = options.platform ?? process.platform;

  const backend: Exclude<SandboxBackend, "auto"> =
    options.policy.backend === "auto"
      ? defaultSandboxBackendForPlatform(platform)
      : options.policy.backend;

  // Soft degrade when resolved from `auto` so missing native
  // addons do not fail-closed every bash in CI / bare hosts.
  const autoDegrade =
    options.policy.backend === "auto"
      ? ({ onUnusable: "noop" as const })
      : undefined;

  // Policy-driven resolution. Explicit `none` = validators only.
  if (backend === "linux-landlock") {
    if (platform === "linux") {
      return new LandlockSandboxExecutor({
        ...options.landlock,
        ...autoDegrade,
      });
    }
    // Linux-only backend requested on a non-Linux host: fall
    // back to noop rather than silently swap. The Agent can
    // still inject a `SandboxExecutor` via its constructor.
    return new NoopSandboxExecutor();
  }
  if (backend === "darwin-sandbox") {
    if (platform === "darwin") {
      return new SeatbeltSandboxExecutor({
        ...options.seatbelt,
        ...autoDegrade,
      });
    }
    return new NoopSandboxExecutor();
  }
  if (backend === "windows-sandbox") {
    if (platform === "win32") {
      return resolveWindowsExecutor({
        ...options,
        ...(autoDegrade !== undefined
          ? {
              windowsJob: { ...options.windowsJob, ...autoDegrade },
              windowsSidecar: { ...options.windowsSidecar, ...autoDegrade },
            }
          : {}),
      });
    }
    return new NoopSandboxExecutor();
  }
  // `backend: "none"` and any unknown / unimplemented value:
  // noop. The 6 bash validators are the v1 enforcement layer.
  return new NoopSandboxExecutor();
}

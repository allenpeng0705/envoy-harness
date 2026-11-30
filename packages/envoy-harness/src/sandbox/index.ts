/**
 * OS sandbox — public API.
 *
 * Phase F adds landlock + seatbelt backends on top of the
 * T3.4 seam (`SandboxExecutor` + `NoopSandboxExecutor`).
 */
export {
  OUTPUT_SNIPPET_MAX_CHARS,
  SANDBOX_LAUNCHER_FAILURE_EXIT,
  classifySandboxFailure,
  describeSandboxDenial,
  describeSandboxInfrastructureFailure,
  extractDeniedPath,
  formatSandboxFailure,
  isSandboxDenial,
  policyToViolationBackend,
  type DenialReason,
  type SandboxDenial,
  type SandboxFailure,
  type SandboxInfrastructureFailure,
  type SandboxViolationBackend,
} from "./classify.js";

export {
  canEscalate,
  describeSandboxEscalation,
  describeWidening,
  rootsCover,
  widenSandboxPolicy,
  writableRootFor,
  type SandboxEscalationDecision,
  type SandboxEscalationHandler,
  type SandboxEscalationOutcome,
  type SandboxEscalationRequest,
} from "./escalation.js";

export {
  NoopSandboxExecutor,
  type SandboxContext,
  type SandboxExecutor,
  type SandboxResult,
} from "./types.js";

export {
  policyToLandlockGrants,
  policyToSeatbeltProfile,
  type LandlockGrants,
} from "./policy.js";

export {
  LandlockSandboxExecutor,
  type LandlockLauncherApi,
  type LandlockSandboxExecutorOptions,
} from "./backends/landlock.js";

export {
  SeatbeltSandboxExecutor,
  type SeatbeltSandboxExecutorOptions,
} from "./backends/seatbelt.js";

export {
  WindowsJobSandboxExecutor,
  isWindowsSandboxAvailable,
  type WindowsJobSandboxExecutorOptions,
} from "./backends/windows-job.js";

export {
  WindowsSidecarSandboxExecutor,
  isWindowsSidecarAvailable,
  resolveWindowsSidecarBin,
  type WindowsSidecarSandboxExecutorOptions,
} from "./backends/windows-sidecar.js";

export {
  resolveSandboxExecutor,
  defaultSandboxBackendForPlatform,
  type ResolveSandboxExecutorOptions,
} from "./resolve.js";

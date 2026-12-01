/**
 * Sub-agent public API (F10.1, §10.3 of the design).
 *
 * **What this module exports:** the type surface +
 * the default implementations (no-op + local) +
 * the default sub-agent factory + the `task` tool
 * + the F10.3.1 `SubagentResultSigner` seam.
 *
 * **Exports:**
 * - Types: `SubagentInput`, `SubagentResult`,
 *   `MeshSubmitter`, `SubagentResultSigner` (F10.3.1).
 * - `NoopMeshSubmitter` (default error) +
 *   `NOOP_MESH_SUBMITTER_ERROR` (the documented
 *   message).
 * - `LocalMeshSubmitter` (the "real workable"
 *   default) + `defaultBuildSubagentFactory` (the
 *   default factory for fresh local sessions).
 *
 * **Stability:** the public surface is the union of
 * the above. Additive; new fields on the input /
 * result types are additive; new submitter classes
 * are additive.
 */

export type {
  MeshSubmitter,
  RoutingHint,
  SubagentInput,
  SubagentRecord,
  SubagentResult,
} from "./types.js";

export type { SubagentResultSigner } from "./signer.js";

export {
  NoopMeshSubmitter,
  NOOP_MESH_SUBMITTER_ERROR,
} from "./noop-submitter.js";

export {
  LocalMeshSubmitter,
  defaultBuildSubagentFactory,
  type DefaultBuildSubagentFactoryOptions,
  type LocalMeshSubmitterOptions,
} from "./local-mesh-submitter.js";

export {
  ContinuableSubagentRegistry,
  type ContinuableSendDelivery,
  type ContinuableSubagentHandle,
  type ContinuableSubmitter,
  type SubagentHandleId,
  type SubmitContinuableOptions,
} from "./continuable.js";

export {
  makeSubagentControlTools,
  makeWaitAgentsTool,
  spawnBackgroundSubagent,
  supportsContinuable,
  type SpawnBackgroundOptions,
  type SpawnBackgroundResult,
  type SteerableSubmitter,
  type SubagentBackgroundMode,
} from "./background.js";

export { mapBoundedParallel } from "./bounded-parallel.js";

export {
  formatJobSettlementNotice,
  formatSettlementNotice,
  JOB_SETTLEMENT_NOTICE_PREFIX,
} from "./settlement-notice.js";

export {
  TaskInputObjectSchema,
  TaskInputSchema,
  makeTaskTool,
  VERDICT_IS_PREDICTION,
  type MakeTaskToolOptions,
  type TaskInput,
  type TaskResult,
} from "./tools.js";

export {
  FanOutRegistry,
  aggregateFanOutResults,
  resolveFanOutInputs,
  estimateFanOutChildren,
  type FanOutSpec,
  type FanOutCount,
} from "./fan-out.js";

export {
  makeWorkflowTool,
  type MakeWorkflowToolOptions,
} from "./workflow-tool.js";

export {
  makeCollaborationAliasTools,
  type MakeCollaborationAliasToolsOptions,
} from "./collaboration-aliases.js";

export {
  parallel,
  pipeline,
  type WorkflowParallelResult,
  type WorkflowRunOptions,
  type WorkflowTask,
} from "./workflow.js";

export {
  SubagentProviderRegistry,
  SubagentProviderError,
  type SubagentProvider,
  type SubagentProviderKind,
  type SubagentProviderRegistryOptions,
} from "./provider-registry.js";

export {
  FakeExternalWorkerTransport,
  createExternalAgentWorker,
  createExternalWorkerSubmitter,
  registerExternalWorker,
  type ExternalAgentWorker,
  type ExternalWorkerKind,
  type ExternalWorkerSubmitterOptions,
  type ExternalWorkerTransport,
} from "./external-worker.js";

export {
  DEADLINE_NOT_ENFORCED_MESSAGE,
  DEADLINE_UNKNOWN_WARNING,
  deadlineEnforcement,
  deadlineEnforcementForInput,
  type DeadlineEnforcement,
} from "./deadline.js";

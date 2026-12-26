/**
 * Public API re-exports (core surface).
 * Split from index.ts for the module-size hard cap.
 */

// Re-export the type system (§5 of the design doc)
export {
  AGENTS_MD_FILENAME,
  AGENTS_OVERRIDE_FILENAME,
  AgentRuntimeSchema,
  AskForApprovalSchema,
  DEFAULT_PROJECT_DOC_MAX_BYTES,
  DEFAULT_PROJECT_ROOT_MARKERS,
  ENVOY_HARNESS_LOCAL_VERSION,
  HookEventNameSchema,
  PermissionModeSchema,
  PermissionProfileNameSchema,
  SandboxBackendSchema,
  SkillIdSchema,
  VerdictEntrySchema,
  VerdictSchema,
  VerifierSourceSchema,
} from "./types.js";

export type {
  AgentRuntime,
  AskDecision,
  AskForApproval,
  AskHandler,
  AskRequest,
  BashValidationInput,
  BashValidator,
  BashVerdict,
  DiscoveredAgentsDoc,
  HookDecision,
  HookEvent,
  HookEventName,
  HookFn,
  HookHandler,
  LoadedAgentsMd,
  PermissionMode,
  PermissionProfileName,
  ProfileRef,
  SandboxBackend,
  SandboxPolicy,
  SkillId,
  VerdictEntry,
  VerifierSource,
} from "./types.js";

// Re-export the bash safety composition (§6.2 of the design doc)
export {
  ALL_VALIDATORS,
  commandSemanticsValidation,
  destructiveCommandWarning,
  modeValidation,
  pathValidation,
  readOnlyValidation,
  sedValidation,
  validateBash,
} from "./permissions/bash/index.js";

export { hasUnbalancedQuotes, containsBackticks } from "./permissions/bash/semantics.js";

export {
  validatePowerShell,
  tokenizePowerShellCommand,
  POWERSHELL_VALIDATORS,
} from "./permissions/powershell/index.js";
export { validateShellCommand } from "./permissions/shell.js";

export {
  AUTO_RUN_SAFE_TOOLS,
  AUTO_RUN_WORKSPACE_MUTATION_TOOLS,
  applyPatchPathsFromArgs,
  isAutoRunSafeBashCommand,
  isPathInsideWorkspace,
  mutationPathsForTool,
  shouldAskUnderAutoRun,
  policyFromMode,
  readOnlyPolicyPreservingDomainRoots,
  isDomainGatedWritableRoot,
  expandSandboxPolicyForDomainTool,
  isBrowserDomainTool,
  isMobileDomainTool,
  sandboxModeAllowsDomainTools,
  PERMISSION_PRESETS,
  PermissionPresetNameSchema,
  isPermissionPresetName,
  matchPermissionPreset,
  permissionPresetToConfigFields,
  resolvePermissionPreset,
  resolvePresetWritableRoots,
  ENVOY_MOBILE_TOOLS_ENV,
  isMobileDeviceAccessAllowed,
  isMobileWritableRoot,
  mobileWritableRoots,
  ENVOY_WEB_TOOLS_ENV,
  isWebBrowserAccessAllowed,
  isWebdevWritableRoot,
  webdevWritableRoots,
  type AutoRunPolicy,
  type ShouldAskUnderAutoRunOptions,
  type PermissionPresetName,
  type PermissionPresetResolved,
} from "./permissions/index.js";

// Re-export AGENTS.md discovery (§9 of the design doc)
export { discoverAgentsMd, type DiscoveryOptions } from "./agents-md/index.js";

// Re-export the hook system (§8.2 of the design doc)
export {
  HookRegistry,
  defaultRegistry,
  mergeHookDecisions,
  registerHooksFromConfig,
  runModuleHandler,
  runShellHandler,
  type HookMiddleware,
} from "./hooks/index.js";

// Lifecycle hook fire sites (the 12 declared events). Ten of these had
// no fire site until now; the helpers define each payload shape once.
export {
  HOOK_CONTEXT_PREFIX,
  fireNotification,
  firePermissionRequest,
  firePostCompact,
  firePreCompact,
  fireSessionEnd,
  collectStartupHookContexts,
  fireSessionStart,
  fireSetup,
  fireStop,
  fireSubagentStop,
  fireUserPromptSubmit,
  isHookContextText,
  renderHookContext,
  type HookFirer,
} from "./hooks/index.js";

// Re-export the tool system (§10 of the design doc)
export {
  DuplicateToolError,
  ToolRegistry,
  acceptToolResult,
  toolFailureMessage,
  jsonObjectOutput,
  jsonTextOutput,
  multimodalToolOutput,
  textToolOutput,
  type ContentBlock,
  type Message,
  type Role,
  type Tool,
  type ToolCall,
  type ToolContext,
  type ToolFailureCode,
  type ToolResult,
} from "./tools/index.js";

// Re-export the model adapter (§3.4 of the design doc)
export type {
  CompleteInput,
  ModelAdapter,
  ModelResponse,
} from "./model.js";

// Re-export the session (§3.2 of the design doc)
export {
  InMemorySession,
  MAX_SESSION_DIAGNOSTICS,
  appendDiagnostic,
  newSessionId,
  type Session,
  type SessionDiagnosticEvent,
  type SessionDiagnosticKind,
  type SessionMetadata,
  type SessionProvenance,
  type PendingInboxSnapshot,
  type PendingInboxStoredEntry,
  type PendingChildSnapshot,
} from "./session.js";

// F14.1: re-export the persistence layer (PersistedSession
// + SessionStore). Hosts wire these via `Agent(session: ...)`
// or via the CLI's --resume / --fork / --persist flags.
export {
  PersistedSession,
  type PersistedSessionCreateOptions,
  SessionStore,
  type SessionStoreOptions,
  createSessionQueryService,
  makeSessionQueryTool,
  registerSessionQueryTool,
  indexSessionDirectory,
  indexSessionFile,
  isPathInside,
  migrateSessionFile,
  migrateSessionFileToLatest,
  SessionFileBusyError,
  PERSISTED_SESSION_FORMAT_VERSION,
  buildSessionCompactionRecord,
  buildSessionEvent,
  isSessionCompactionRecord,
  isSessionEventRecord,
  type CompactionStrategy,
  type SessionCompactionRecord,
  type SessionEventKind,
  type SessionEventRecord,
  DurableLineWriter,
  EMPTY_REPAIR_REPORT,
  SessionInitGuard,
  UNKNOWN_OUTCOME_NOTICE,
  buildForkMetadata,
  mergeResumePermissions,
  nodeDurableFileSystem,
  repairDanglingToolCalls,
  type ExplicitPermissionOverrides,
  type ResumePermissionMode,
  resetWriteLeaseProvider,
  setWriteLeaseProvider,
  withSessionInitGuard,
  repairLoadedTranscript,
  splitCompleteLines,
  // Orphaned rewrite-temp cleanup (crash litter).
  DEFAULT_REAP_MIN_AGE_MS,
  REWRITE_TEMP_INFIX,
  reapStaleRewriteTemps,
  rewriteTempPath,
  rewriteTempPid,
  TurnOutlineRegistry,
  buildTurnOutlineFromMessages,
  type DurableFileHandle,
  type DurableFileSystem,
  type DurableLineWriterOptions,
  type SessionRepairReport,
  type SessionWriteLease,
  type WriteLeaseProvider,
  loadTurnOutlineFromFile,
  type SessionIndexEntry,
  type SessionIndexerOptions,
  type SessionQueryHit,
  type SessionQueryRequest,
  type SessionQueryService,
  type SessionQueryServiceOptions,
  type TurnOutline,
  type TurnOutlineEntry,
  type ReapRewriteTempsOptions,
  type ReapRewriteTempsResult,
} from "./session/index.js";

// Re-export the agent loop (§3.4 of the design doc)
export {
  Agent,
  DEFAULT_MAX_ITERATIONS,
  DEFAULT_MAX_CONTINUATION_PHASES,
  type AgentOptions,
  type AgentResult,
} from "./agent.js";
export { ActionJournal, type UndoEntry } from "./action-journal.js";

// The per-tool-call execution seam. Exported because the design doc
// (§3.4) makes it an explicit host-facing seam: a host may wrap or
// replace the executor without forking `Agent`, and it is the unit that
// owns tool-call ordering, hooks, approval and UTF-8-safe output bounds.
export {
  DEFAULT_MAX_PARALLEL_TOOL_CALLS,
  ToolExecutor,
  inferToolNameFromArgs,
  type ToolExecutorContext,
  type ToolResultSink,
} from "./agent/tool-executor.js";
export {
  AgentInbox,
  inboxContentToBlocks,
  makeWaitInboxActivityTool,
  type InboxActivityEvent,
  type InboxContent,
  type InboxEntry,
  type InboxTarget,
} from "./agent/inbox.js";
export {
  DEFAULT_TOOL_TIMEOUT_MS,
  TOOL_TIMEOUT_GRACE_MS,
  ToolTimeoutError,
  isToolTimeout,
  runWithToolTimeout,
  type ToolTimeoutOutcome,
} from "./agent/tool-timeout.js";

// Re-export built-in tools (§10 of the design doc)
export {
  BUILTIN_TOOLS,
  CODING_BUILTIN_TOOLS,
  ALL_BUILTIN_TOOLS,
  BROWSER_TOOLS,
  BROWSER_TOOL_NAMES,
  BROWSER_LOOP_TOOLS,
  OASIS_TOOLS,
  MOBILE_DEVICE_TOOLS,
  MOBILE_DEVICE_TOOL_NAMES,
  bashTool,
  makeBashTool,
  readFileTool,
  writeTool,
  editTool,
  applyPatchTool,
  gitTool,
  makeGlobTool,
  makeGrepTool,
  makeSpillReadTool,
  type MakeBashToolOptions,
  type MakeGlobGrepToolsOptions,
} from "./tools/builtin/index.js";
export {
  createSpillStore,
  safeSpillSessionDir,
  type SpillStore,
  type CreateSpillStoreOptions,
} from "./spill/store.js";

// Re-export cost tracking (§14 of the design doc, F7.1)
export {
  CostTracker,
  DEFAULT_PRICING,
  DEFAULT_WARN_AT_FRACTION,
  computeCost,
  wouldExceedCostCeiling,
  type RunCost,
  type TokenPrice,
  type Usage,
} from "./cost.js";

export {
  abortReasonText,
  classifyBrake,
  type BrakeInfo,
  type BrakeKind,
} from "./agent/brake.js";

// Re-export the LLM adapters + provider dispatch (§14 of the design doc, F7)
export {
  AnthropicAdapter,
  DeepSeekAdapter,
  FakeHttpClient,
  FetchHttpClient,
  OpenAIAdapter,
  createProviderAdapter,
  DEFAULT_PROVIDER_MODELS,
  isAnthropic2xx,
  isOpenAI2xx,
  messagesToAnthropic,
  messagesToOpenAI,
  parseAnthropicError,
  parseChatResponse,
  parseMessagesResponse,
  DEFAULT_RETRY_POLICY,
  DEFAULT_RETRYABLE_CLASSES,
  backoffDelayMs,
  cancellableDelay,
  classifyFailure,
  decideRetry,
  isRetryable,
  openAiUsage,
  parseOpenAIError,
  parseRetryAfterMs,
  withRetry,
  type ClassifiedFailure,
  type RetryDecision,
  type RetryPolicy,
  type RetryRefusal,
  type RetryableClass,
  splitSystemAndMessages,
  toolsToAnthropic,
  toolsToOpenAI,
  zodToJsonSchema,
  SUPPORTED_PROVIDERS,
  type AnthropicAdapterOptions,
  type AnthropicToolDefinition,
  type DeepSeekAdapterOptions,
  type HttpClient,
  type HttpRequest,
  type HttpResponse,
  type OpenAIAdapterOptions,
  type OpenAIMessage,
  type OpenAIToolCall,
  type OpenAIToolDefinition,
  type ProviderConfig,
  type SupportedProvider,
} from "./llm/index.js";

// Re-export the CLI (§19 of the design doc)
export {
  ArgvError,
  CliError,
  EXIT_DATAERR,
  EXIT_ERROR,
  EXIT_NOINPUT,
  EXIT_OK,
  EXIT_USAGE,
  BUILTIN_COMMANDS,
  BUILTIN_INFO_COMMANDS,
  BUILTIN_TIER2_BATCH2_COMMANDS,
  BUILTIN_TIER2_BATCH3_COMMANDS,
  BUILTIN_TIER2_BATCH4_COMMANDS,
  BUILTIN_TIER2_COMMANDS,
  ReplCommandRegistry,
  RUNNER_SEPARATOR,
  defaultAskHandler,
  dispatchCommand,
  formatHelp,
  parseArgs,
  parseCommandLine,
  run,
  runRepl,
  stripRunnerSeparators,
  type DispatchResult,
  type ExitCode,
  type LineReader,
  type ParsedArgs,
  type ReplCommand,
  type ReplContext,
  type ReplOptions,
  type ReplProfile,
  type ReplProfileLoader,
  type ReplResult,
  type SubagentRegistry,
  type RunOptions,
  type RunResult,
  type RunParsedArgs,
  type SelfEvolveParsedArgs,
  type CliRunResult,
  type SelfEvolveRunResult,
} from "./cli/index.js";

// Re-export the verifier (§12 of the design doc)
export {
  DEFAULT_RULES,
  approvalRespectedRule,
  combineVerdicts,
  concatText,
  costReasonableForWorkRule,
  createVerifyEscalateHandler,
  createVerifyFailureJournal,
  sanitizeObjectiveForHypothesize,
  DEFAULT_VERIFIER_MODELS,
  extractKeywords,
  llmCrossVerify,
  llmSource,
  meshTaskShapeRule,
  nonEmptyContentRule,
  objectiveFromPrompt,
  outputMatchesObjectiveRule,
  parseVerdictFromLlm,
  resolveVerifyLlmModel,
  runVerifierCascade,
  runVerifierRules,
  sandboxRespectedRule,
  serializeAgentResult,
  verifyAfterTurn,
  VerifySessionBudget,
  type CrossVerifyFn,
  type EscalateNotifyOptions,
  type LlmSourceInput,
  type PostTurnVerifyOptions,
  type PostTurnVerifyOutcome,
  type ResolveVerifyLlmModelOptions,
  type RunVerifierCascadeOptions,
  type Verdict,
  type VerifierCascadeResult,
  type VerifierCascadeSource,
  type VerifierRule,
  type VerifyBudgetDecision,
  type VerifyBudgetSkip,
  type VerifyFailureJournal,
  type VerifyFailureKind,
  type VerifyFailureRecord,
  type VerifySessionBudgetOptions,
} from "./verifier/index.js";

// Re-export the LSP integration (F9.2, §22 Phase 4)
export {
  FakeStdio,
  MockLspClient,
  NoopLspClient,
  StaticLspManager,
  StdioLspClient,
  frameLspMessage,
  makeLspTools,
  type LspClient,
  type LspClientMap,
  type LspDiagnostic,
  type LspHover,
  type LspLocation,
  type LspManager,
  type LspProcess,
  type MockLspCall,
  type MockLspResponseTable,
  type StdioLspClientOptions,
} from "./lsp/index.js";

// Re-export the trace layer (F9.4, §19 of the design doc)
export {
  JsonLinesTracer,
  NullTracer,
  VerboseTracer,
  formatVerbose,
  createJsonlTelemetrySink,
  createNullTelemetrySink,
  wrapTracerAsTelemetrySink,
  assertRedactionInvariant,
  assertTraceEventShape,
  InvariantError,
  type AgentEndEvent,
  type AgentStartEvent,
  type ErrorEvent,
  type CostSnapshotEvent,
  type ContextCompactEvent,
  type ModelResponseEvent,
  type ToolCallEvent,
  type ToolResultEvent,
  type TraceEvent,
  type Tracer,
  type WritableStream,
  type TelemetryCounters,
  type TelemetrySink,
  type JsonlTelemetrySinkOptions,
  type InvariantKind,
  type RedactionInvariantOptions,
} from "./trace/index.js";

// Re-export the team layer (F9.3, §22 of the design doc)
export {
  TomlParseError,
  parseTeamToml,
  Team,
  makeTeamTools,
  type AgentRunResult,
  type AgentSpec,
  type MakeTeamToolsOptions,
  type ScheduleSpec,
  type TeamConfig,
  type TeamOptions,
  type TeamResult,
} from "./team/index.js";

export {
  NullGuardian,
  createHeuristicGuardian,
  createModelGuardian,
  stripReasoningForGuardian,
  type GuardianDecision,
  type GuardianReviewResult,
  type GuardianReviewer,
  type GuardianToolCall,
  type ModelGuardianOptions,
} from "./guardian/index.js";

export { makeRunCodeTool, type MakeRunCodeToolOptions } from "./tools/run-code.js";
export {
  makeCodeModeTools,
  createInMemoryCodeModeGrantStore,
  type CodeModeGrantStore,
  type MakeCodeModeToolsOptions,
} from "./tools/code-mode/index.js";
export {
  createDeferredGrantStore,
  getToolExposure,
  listModelFacingTools,
  withExposure,
  type DeferredGrantStore,
  type ToolExposure,
  type ToolWithExposure,
} from "./tools/deferred.js";
export {
  makeToolSearchTool,
  type MakeToolSearchToolOptions,
} from "./tools/tool-search.js";
export { AgentMailbox, type MailboxMessage } from "./agent/mailbox.js";
export {
  createScheduleStore,
  type ScheduleStore,
  type ScheduleTask,
  type ScheduleRecurrence,
} from "./schedule/store.js";
export { makeScheduleTools } from "./schedule/tools.js";
export {
  createGoalStore,
  type Goal,
  type GoalCreateInput,
  type GoalStatus,
  type GoalStore,
  type GoalUpdatePatch,
  type FreshRelevance,
  type QuiescenceReason,
  type SemanticEquilibriumKind,
  type StandingKind,
} from "./goal/store.js";
export {
  ANTI_MITOSIS_MESSAGE,
  OBJECTIVE_ENERGY_BIRTH,
  OBJECTIVE_ENERGY_EPSILON,
  OBJECTIVE_ENERGY_MAX,
  applyEnergyStep,
  clampEnergy,
  defaultStatusForQuiescence,
  maxFundedInterventions,
  rechargeAmount,
  warrantsIndependentObjective,
} from "./goal/physiology.js";
export { makeGoalTools } from "./goal/tools.js";
export { toProtocolGoal } from "./goal/wire.js";
export {
  hydrateGoal,
  toGoalView,
  type GoalView,
} from "./goal/view.js";
export { buildGoalsFragment, GOALS_FRAGMENT_PRIORITY } from "./goal/inject.js";
export {
  GOAL_ROUND_MARKER,
  MAX_SAME_BLOCKER_ROUNDS,
  armGoalRounds,
  createGoalRoundDriverState,
  decideGoalRound,
  disarmGoalRounds,
  type GoalRoundDecision,
  type GoalRoundDriverState,
} from "./goal/round-driver.js";
export {
  measureTokenPressure,
  type ContextPressureLevel,
  type MeasureTokenPressureOptions,
  type TokenPressureSnapshot,
} from "./context/token-pressure.js";
export {
  CREDENTIAL_PATH_DENY,
  bashCredentialPathDeny,
  credentialPathDenyMessage,
  isCredentialPathDenied,
} from "./sandbox/credential-deny.js";
export {
  debitSponsor,
  mitosisWarning,
  refundSponsor,
  spawnEnergyCost,
} from "./goal/sponsor.js";
export {
  applySoftGoalPhysiology,
  pickPrimaryObjective,
  EXPENSIVE_GOAL_TOOLS,
  FACT_GOAL_TOOLS,
} from "./goal/loop-hooks.js";
export {
  makePresentTool,
  type PresentedDeliverable,
} from "./deliverables/present.js";
export {
  makeMcpResourceTools,
  isMcpResourceClient,
  type McpResource,
  type McpPrompt,
  type McpResourceClient,
  type McpElicitationHandler,
} from "./mcp/resources.js";
export {
  withHandshakeBackoff,
  type HandshakeBackoffOptions,
} from "./util/handshake-backoff.js";
export { createLoopbackRemoteJobTransport } from "./jobs/loopback-remote.js";

// Re-export the sub-agent types + default implementations (F10.1, §10.3)
export {
  LocalMeshSubmitter,
  NOOP_MESH_SUBMITTER_ERROR,
  NoopMeshSubmitter,
  TaskInputObjectSchema,
  TaskInputSchema,
  defaultBuildSubagentFactory,
  makeTaskTool,
  makeWorkflowTool,
  makeCollaborationAliasTools,
  makeSubagentControlTools,
  makeWaitAgentsTool,
  mapBoundedParallel,
  formatSettlementNotice,
  spawnBackgroundSubagent,
  supportsContinuable,
  VERDICT_IS_PREDICTION,
  FanOutRegistry,
  aggregateFanOutResults,
  resolveFanOutInputs,
  estimateFanOutChildren,
  parallel,
  pipeline,
  SubagentProviderRegistry,
  SubagentProviderError,
  FakeExternalWorkerTransport,
  createExternalAgentWorker,
  createExternalWorkerSubmitter,
  registerExternalWorker,
  DEADLINE_NOT_ENFORCED_MESSAGE,
  DEADLINE_UNKNOWN_WARNING,
  deadlineEnforcement,
  deadlineEnforcementForInput,
  type DefaultBuildSubagentFactoryOptions,
  type FanOutCount,
  type FanOutSpec,
  type LocalMeshSubmitterOptions,
  type MakeTaskToolOptions,
  type MakeWorkflowToolOptions,
  type MakeCollaborationAliasToolsOptions,
  type MeshSubmitter,
  type RoutingHint,
  type ContinuableSubagentHandle,
  type ContinuableSubmitter,
  type SpawnBackgroundOptions,
  type SpawnBackgroundResult,
  type SteerableSubmitter,
  type SubagentBackgroundMode,
  type SubagentHandleId,
  type SubmitContinuableOptions,
  type SubagentInput,
  type SubagentProvider,
  type SubagentProviderKind,
  type SubagentProviderRegistryOptions,
  type ExternalAgentWorker,
  type ExternalWorkerKind,
  type ExternalWorkerSubmitterOptions,
  type ExternalWorkerTransport,
  type DeadlineEnforcement,
  type SubagentRecord,
  type SubagentResult,
  type SubagentResultSigner,
  type TaskInput,
  type TaskResult,
  type WorkflowParallelResult,
  type WorkflowRunOptions,
  type WorkflowTask,
} from "./subagent/index.js";

// Workspace (project) registry — the durable list behind "open a project"
export {
  WORKSPACE_FILE_FORMAT_VERSION,
  WorkspaceEntrySchema,
  WorkspaceError,
  WorkspaceFileSchema,
  createFileWorkspaceRegistry,
  defaultWorkspacesFilePath,
  isWithinRoots,
  normalizeWorkspacePath,
  workspaceRootsFromEnv,
  type FileWorkspaceRegistryOptions,
  type WorkspaceEntry,
  type WorkspaceFile,
  type WorkspaceRegistry,
} from "./workspace/index.js";

// Re-export the scoreboard (§13 of the design doc)
export {
  BenchmarkAgentResultSchema,
  BenchmarkContentBlockSchema,
  BenchmarkMessageSchema,
  BenchmarkSandboxPolicySchema,
  BenchmarkSchema,
  DefaultBenchmarkRunner,
  analyzeBenchmark,
  matchesGold,
  normalizeForGold,
  sharedBenchmarkPath,
  FederatedAdoptionRecordSchema,
  FederatedAdoptionsSchema,
  CompositePeerSource,
  FederatedScoreboard,
  FileSystemPeerSource,
  HttpPeerSource,
  LocalPeerSource,
  createDefaultFederatedPeerSource,
  loadFederatedHttpPeerConfigs,
  resolveRuleNames,
  generateOwnerKeyPair,
  runSelfEvolveCycle,
  defaultSelfEvolvePaths,
  ModelHypothesisProvider,
  ScoreboardEntrySchema,
  ScoreboardSchema,
  SelfEvolve,
  appendAdoption,
  appendEntry,
  buildHypothesisPrompt,
  hashRuleset,
  loadRulesetFromFile,
  parseHypothesisFromLlm,
  readAdoptions,
  readBenchmark,
  readScoreboard,
  signEntry,
  verifyEntrySignature,
  writeBenchmark,
  writeScoreboard,
  type AdoptedCandidate,
  type AdoptResult,
  type Benchmark,
  type BenchmarkDiscrimination,
  type BenchmarkResult,
  type BenchmarkRunner,
  type BenchmarkTask,
  type FederatedAdoptionRecord,
  type FederatedAdoptions,
  type FederatedHttpPeerConfig,
  type Hypothesis,
  type HypothesisProvider,
  type PeerScoreboard,
  type PeerSource,
  type PullOptions,
  type PullResult,
  type RuleDiscrimination,
  type OwnerKeyPair,
  type RunOneCycleResult,
  type RunSelfEvolveCycleInput,
  type RunSelfEvolveCycleResult,
  type Scoreboard,
  type ScoreboardEntry,
  type ScoreboardSignOptions,
  type SelfEvolveOptions,
  type SelfEvolvePaths,
  type SelfEvolveTaskFailure,
  type TaskDiscrimination,
  type TaskFailureProvider,
  type VerifierRuleset,
} from "./scoreboard/index.js";

export {
  ED25519_SIG_PREFIX,
  publicKeyFromPrivate,
  resolveOwnerPrivateKeyPem,
  resolveOwnerPublicKeyPem,
  signEd25519,
  verifyEd25519,
  canonicalEntryPayload,
  parseScoreboardYaml,
} from "./scoreboard/index.js";

// Re-export the bounded context fragments (Phase 8 / v2.1,
// the Codex ContextualUserFragment rule, ported)
export {
  assembleFragments,
  createBoundedFragment,
  DEFAULT_ASSEMBLY_TOKEN_BUDGET,
  DEFAULT_FRAGMENT_TOKEN_CAP,
  type AssembledContext,
  type BoundedFragmentOptions,
  type ContextualUserFragment,
} from "./context/fragment.js";

// T2.2: re-export the config loader (TOML). Closes
// §2.5 row #1 in the implementation plan.
//
// Phase B / Item 15: also re-export the codex + deepseek
// config importers + the import-format helpers +
// `HookHandlerSpec` (the config-layer hook shape).
// Chunk 15.1 ships the codex importer; chunk 15.2 adds
// the deepseek `cordis.yml` importer + the CC hooks.json
// bridge. The hook-protocol JSON-RPC bridge is folded
// into `runShellHandler` (deepseek codec extensions).
export {
  ConfigLayerSchema,
  ConfigLoadError,
  DEFAULT_CONFIG_PATH,
  HookHandlerSpecSchema,
  importCodexConfig,
  importDeepseekConfig,
  isImportFormat,
  loadConfig,
  loadConfigFile,
  loadConfigStack,
  loadConfigWithImport,
  mergeConfigLayers,
  parseClaudeCodeHooks,
  PROJECT_LOCAL_DENYLIST,
  isProjectTrusted,
  listTrustedProjects,
  projectConfigWarning,
  sanitizeProjectLayer,
  trustProject,
  trustedProjectsPath,
  untrustProject,
  resolveAgentRuntimeConfig,
  resolveConfigPath,
  applyShellEnvironmentPolicy,
  ShellEnvironmentPolicySchema,
  systemPromptOptionsFromConfig,
  SUPPORTED_IMPORT_FORMATS,
  type ConfigLayer,
  type CodexImportResult,
  type CodexImportWarning,
  type DeepseekImportResult,
  type DeepseekImportWarning,
  type HookHandlerSpec,
  type ImportCodexOptions,
  type ImportDeepseekOptions,
  type ImportFormat,
  type LoadConfigStackOptions,
  type LoadedConfigStack,
  type SanitizedProjectLayer,
  type ParseClaudeCodeHooksOptions,
  type ParseClaudeCodeHooksResult,
  type ResolvedAgentRuntimeConfig,
  type ShellEnvironmentPolicy,
  type SkippedCcHook,
} from "./config/index.js";

// Phase B / Item 3.1: the plugin system. The
// capability-module seam + the built-in `audit-log`
// sample + the curated whitelist.
export {
  auditLogPlugin,
  AuditLogConfigSchema,
  CalculatorError,
  calculatorPlugin,
  CalculatorConfigSchema,
  confirmToolPlugin,
  ConfirmToolConfigSchema,
  evaluateExpression,
  getBuiltinPlugin,
  isBuiltinPlugin,
  isWhitelistedPlugin,
  loadPlugin,
  mergePluginConfigs,
  parsePluginConfigEntry,
  PLUGIN_WHITELIST,
  PluginConfigError,
  PluginConfigParseError,
  PluginLoadError,
  PluginRegistry,
  resolvePluginAllowList,
  isAllowedPlugin,
  validatePluginConfig,
  type AuditLogConfig,
  type CalculatorConfig,
  type CapabilityContext,
  type CapabilityModule,
  type ConfirmToolConfig,
  type Disposable,
  type LoadPluginOptions,
  type PluginConfigEntry,
  type PluginLogger,
  type ResolvedPluginAllowList,
  type ResolvePluginAllowListOptions,
  type ZodIssueLike,
} from "./plugins/index.js";

// T3.3: re-export the MCP (Model Context Protocol)
// type seam. Closes §2.5 row #2 (the type side;
// the stdio transport is a follow-up sub-chunk).
export {
  MCP_TOOL_PREFIX,
  DefaultMcpClientRegistry,
  mcpToolName,
  parseMcpToolName,
  type McpClient,
  type McpClientRegistry,
  type McpCallToolResult,
  type McpTool,
  formatMcpResult,
  mcpResultToMultimodal,
  registerMcpTools,
  wireMcpClientsFromConfig,
  runStdioMcpServer,
  MCP_SERVER_PROTOCOL_VERSION,
  type McpToolBridgeResult,
  type WiredMcpClients,
} from "./mcp/index.js";

// T3.4: re-export the OS sandbox executor interface
// + the no-op default. Closes §2.5 row #3 (the
// seam side; landlock / process-fs-namespace
// backends land in T3.4.1 / T3.4.2 with a Linux
// test environment).
export {
  NoopSandboxExecutor,
  LandlockSandboxExecutor,
  SeatbeltSandboxExecutor,
  resolveSandboxExecutor,
  defaultSandboxBackendForPlatform,
  policyToLandlockGrants,
  policyToSeatbeltProfile,
  // Failure classification: denial vs program error vs infrastructure.
  OUTPUT_SNIPPET_MAX_CHARS,
  SANDBOX_LAUNCHER_FAILURE_EXIT,
  classifySandboxFailure,
  describeSandboxDenial,
  describeSandboxInfrastructureFailure,
  extractDeniedPath,
  formatSandboxFailure,
  isSandboxDenial,
  policyToViolationBackend,
  // Escalation: turning a denial into a user-widenable decision.
  canEscalate,
  describeSandboxEscalation,
  describeWidening,
  rootsCover,
  widenSandboxPolicy,
  writableRootFor,
  type DenialReason,
  type SandboxContext,
  type SandboxDenial,
  type SandboxEscalationDecision,
  type SandboxEscalationHandler,
  type SandboxEscalationOutcome,
  type SandboxEscalationRequest,
  type SandboxExecutor,
  type SandboxFailure,
  type SandboxInfrastructureFailure,
  type SandboxResult,
  type SandboxViolationBackend,
  type LandlockGrants,
  type LandlockLauncherApi,
  type LandlockSandboxExecutorOptions,
  type SeatbeltSandboxExecutorOptions,
  type ResolveSandboxExecutorOptions,
} from "./sandbox/index.js";

export {
  captureChildIdentity,
  reapChild,
  type ReapChildOptions,
} from "./process/reaper.js";

export { killProcessTree } from "./process/kill-tree.js";

export { DEFAULT_REAP_SETTLE_MS } from "@envoymesh/envoy-process";


/**
 * @envoymesh/envoy-harness — verifier module.
 *
 * Public API:
 * - `runVerifierRules` / `combineVerdicts` — rule engine.
 * - `llmSource` / `runVerifierCascade` — §12.3–12.4 cascade.
 * - `verifyAfterTurn` — Agent.run post-turn hook.
 * - `DEFAULT_RULES` + individual rules.
 *
 * **Stability:** rule names are stable identifiers. Adding
 * new rules is additive; removing is a major version bump.
 */

export {
  combineVerdicts,
  concatText,
  runVerifierRules,
  type Verdict,
  type VerifierRule,
} from "./types.js";

export {
  DEFAULT_RULES,
  approvalRespectedRule,
  costReasonableForWorkRule,
  extractKeywords,
  meshTaskShapeRule,
  nonEmptyContentRule,
  outputMatchesObjectiveRule,
  sandboxRespectedRule,
} from "./rules/index.js";

export {
  VerifySessionBudget,
  type VerifyBudgetDecision,
  type VerifyBudgetSkip,
  type VerifySessionBudgetOptions,
} from "./budget.js";

export {
  llmSource,
  parseVerdictFromLlm,
  serializeAgentResult,
  DEFAULT_LLM_VERIFIER_SYSTEM,
  type LlmSourceInput,
} from "./source-llm.js";

export {
  runVerifierCascade,
  type CrossVerifyFn,
  type RunVerifierCascadeOptions,
  type VerifierCascadeResult,
  type VerifierCascadeSource,
} from "./cascade.js";

export {
  verifyAfterTurn,
  objectiveFromPrompt,
  type PostTurnVerifyOptions,
  type PostTurnVerifyOutcome,
} from "./post-turn.js";

export {
  createVerifyFailureJournal,
  sanitizeObjectiveForHypothesize,
  type VerifyFailureJournal,
  type VerifyFailureKind,
  type VerifyFailureRecord,
} from "./failure-journal.js";

export {
  createVerifyEscalateHandler,
  type EscalateNotifyOptions,
} from "./escalate.js";

export { llmCrossVerify } from "./cross-llm.js";

export {
  resolveVerifyLlmModel,
  DEFAULT_VERIFIER_MODELS,
  type ResolveVerifyLlmModelOptions,
} from "./resolve-verify-model.js";

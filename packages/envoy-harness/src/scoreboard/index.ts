/**
 * @envoymesh/envoy-harness — scoreboard module.
 *
 * **Phase 3 (self-evolution) data layer.** The scoreboard is the
 * append-only log of every self-evolution cycle's outcome.
 *
 * Public API:
 * - `readScoreboard`, `writeScoreboard`, `appendEntry` — file I/O.
 * - `readBenchmark`, `writeBenchmark` — benchmark file I/O.
 * - `hashRuleset` — SHA-256 over rule names + summaries.
 * - `signEntry` — Ed25519 when owner key present; else SHA-256 legacy.
 * - All schemas and types.
 *
 * **The 5-step protocol** itself lives in
 * `src/scoreboard/self-evolve.ts` (Chunk 5b). This module is
 * pure data + I/O.
 *
 * **Stability:** on-disk format is YAML; schema changes go
 * through `ScoreboardEntrySchema` (zod). New optional fields
 * are additive.
 */

export {
  BenchmarkAgentResultSchema,
  BenchmarkContentBlockSchema,
  BenchmarkMessageSchema,
  BenchmarkSandboxPolicySchema,
  BenchmarkSchema,
  FederatedAdoptionRecordSchema,
  FederatedAdoptionsSchema,
  ScoreboardEntrySchema,
  ScoreboardSchema,
  type Benchmark,
  type BenchmarkResult,
  type BenchmarkTask,
  type FederatedAdoptionRecord,
  type FederatedAdoptions,
  type Scoreboard,
  type ScoreboardEntry,
  type VerifierRuleset,
} from "./types.js";

export {
  appendAdoption,
  appendEntry,
  canonicalEntryPayload,
  hashRuleset,
  parseScoreboardYaml,
  readAdoptions,
  readBenchmark,
  readScoreboard,
  signEntry,
  verifyEntrySignature,
  writeBenchmark,
  writeScoreboard,
  type ScoreboardSignOptions,
} from "./storage.js";

export {
  ED25519_SIG_PREFIX,
  generateOwnerKeyPair,
  publicKeyFromPrivate,
  resolveOwnerPrivateKeyPem,
  resolveOwnerPublicKeyPem,
  signEd25519,
  verifyEd25519,
  type OwnerKeyPair,
} from "./owner-key.js";

export {
  DefaultBenchmarkRunner,
  matchesGold,
  normalizeForGold,
  ModelHypothesisProvider,
  SelfEvolve,
  buildHypothesisPrompt,
  loadRulesetFromFile,
  parseHypothesisFromLlm,
  type BenchmarkRunner,
  type Hypothesis,
  type HypothesisProvider,
  type RunOneCycleResult,
  type SelfEvolveOptions,
  type SelfEvolvePaths,
  type SelfEvolveTaskFailure,
  type TaskFailureProvider,
} from "./self-evolve.js";

export {
  defaultSelfEvolvePaths,
  runSelfEvolveCycle,
  type RunSelfEvolveCycleInput,
  type RunSelfEvolveCycleResult,
} from "./run-cycle.js";

export {
  CompositePeerSource,
  FederatedScoreboard,
  FileSystemPeerSource,
  HttpPeerSource,
  LocalPeerSource,
  createDefaultFederatedPeerSource,
  loadFederatedHttpPeerConfigs,
  resolveRuleNames,
  type AdoptedCandidate,
  type AdoptResult,
  type FederatedHttpPeerConfig,
  type PeerScoreboard,
  type PeerSource,
  type PullOptions,
  type PullResult,
  type ResolveRuleNamesResult,
  type ValidatedCandidate,
} from "./federated.js";

export {
  analyzeBenchmark,
  type BenchmarkDiscrimination,
  type RuleDiscrimination,
  type TaskDiscrimination,
} from "./discrimination.js";

export { sharedBenchmarkPath } from "./shared-benchmark.js";

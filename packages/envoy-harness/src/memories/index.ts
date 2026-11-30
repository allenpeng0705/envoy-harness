/**
 * Phase A / Item 2 — public surface for the memory
 * subsystem. Re-exported by the package entry point.
 */

export {
  LocalMemoryStore,
  estimateMemoryTokens,
  parseMemoryFile,
  serializeMemoryFile,
  type LocalMemoryStoreOptions,
  type Memory,
  type MemoryMeta,
  type MemoryStore,
} from "./store.js";

export {
  parseCitation,
  renderCitation,
  slugify,
  type MemoryCitation,
} from "./citations.js";

export {
  buildMemoryIndex,
  buildIndexFragment,
  buildMemoryFragment,
} from "./inject.js";

export {
  citationKey,
  collectRecentCitations,
  materializeCitation,
  resolveCitedMemories,
  type ResolveCitedMemoriesOptions,
  type ResolveCitedMemoriesResult,
} from "./resolve.js";

export {
  consolidateMemories,
  hashMemoryBody,
  jaccardSimilarity,
  memoryBodyTokens,
  writeMemoryHandbook,
  type ConsolidateOptions,
  type ConsolidateResult,
} from "./consolidate.js";

export {
  extractMemoriesWithModel,
  maybeConsolidateSessionMemories,
  parseMemoryCandidates,
} from "./session-end.js";

export {
  MemoryStoreBusyError,
  acquireMemoryWriteLease,
  defaultMemoryWriteLeaseProvider,
  resetMemoryWriteLeaseProvider,
  setMemoryWriteLeaseProvider,
  withMemoryWriteLease,
  type MemoryWriteLease,
  type MemoryWriteLeaseProvider,
} from "./write-lease.js";

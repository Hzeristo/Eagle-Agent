export {
  MEMORY_ERROR_CODES,
  MEMORY_SEARCH_SCOPES,
  MemorySandboxError,
  type MemoryErrorCode,
  type MemorySearchScope,
} from "./errors.js";

export {
  countLines,
  createMemorySnapshotBackup,
  normalizeNewlines,
  resolveContainedSandboxPath,
  resolveMemoryFileTarget,
  restoreMemorySnapshotBackup,
  writeTextAtomically,
  writeTextExclusiveNew,
  type ManagedMemoryLayer,
  type MemorySnapshotMetadata,
  type ResolvedMemoryTarget,
} from "./sandbox-fs.js";

export {
  extractMarkdownHeadings,
  extractRelatedEntityRefs,
  formatInboxNoteMarkdown,
  INBOX_CATEGORIES,
  MAX_INBOX_NOTE_CHARS,
  MAX_MEMORY_INDEX_BYTES,
  MAX_MEMORY_INDEX_LINE_CHARS,
  MAX_MEMORY_INDEX_LINES,
  MAX_TOPIC_SUMMARY_CHARS,
  parseInboxNoteDocument,
  parseTopicDocument,
  parseTopicDocumentLenient,
  sanitizeNoteSlug,
  TOPIC_KINDS,
  validateNeutralMemoryIndex,
  type InboxCategory,
  type ParsedInboxNoteMetadata,
  type ParsedTopicMetadata,
  type TopicKind,
} from "./frontmatter.js";

export {
  MemoryIndexDb,
  type IndexedMemoryDocument,
  type IndexedMemoryKind,
  type MemoryLineMatch,
  type MemorySearchPanoramaCard,
} from "./memory-index-db.js";

export {
  createTranscriptSearchPort,
  MemoryStore,
  type InboxIndexEntry,
  type MemoryIndexOverview,
  type MemoryRecallTelemetryEvent,
  type MemoryStoreOptions,
  type TopicIndexEntry,
  type TranscriptSearchCard,
  type TranscriptSearchPort,
} from "./memory-store.js";

export { buildBoardDeltaFromDocs } from "./board-delta.js";

export {
  MAX_BOARD_BYTES,
  MAX_BOARD_LINES,
  mergeParsedBoardThreeWay,
  parseBoardMarkdown,
  serializeBoardDocument,
  slugifyBoardHeading,
  validateBoardCapacity,
  type BoardSection,
  type BoardSectionConflict,
  type BoardThreeWayMergeResult,
  type ParsedBoardDocument,
} from "./board-merge.js";

export {
  BoardStore,
  MAX_RETAINED_BOARD_REVISIONS,
  type BoardArchiveOutcome,
  type BoardMutationEvent,
  type BoardPatchOutcome,
  type BoardRevisionBackend,
  type BoardRevisionEntry,
  type BoardRevisionState,
  type BoardSnapshot,
  type BoardStoreOptions,
} from "./board-store.js";

export { MEMORY_TOOL_SPECS } from "./memory-tool-specs.js";

export {
  createMemoryToolPack,
  memoryToolDefinition,
  memoryToolOperations,
} from "./memory-tool-pack.js";

export {
  boardToolDefinition,
  boardToolOperations,
  createBoardToolPack,
} from "./board-tool-pack.js";

export type CanonicalRole = 'system' | 'user' | 'assistant' | 'tool';

export type MessageKind =
  | 'system'
  | 'human_intent'
  | 'platform_envelope'
  | 'host_summary'
  | 'assistant_text'
  | 'assistant_reasoning'
  | 'tool_call'
  | 'tool_observation'
  | 'folded_block';

export interface TextPart {
  type: 'text';
  text: string;
  /** Preserves vendor-specific fields (e.g. Anthropic cache_control or opaque block types). */
  rawVendor?: Record<string, unknown>;
}

export interface ReasoningPart {
  type: 'reasoning';
  text: string;
  /** Vendor opaque signature (e.g. Gemini thoughtSignature, OpenAI encrypted reasoning). */
  signature?: string;
  rawVendor?: Record<string, unknown>;
}

export interface ImagePart {
  type: 'image';
  mimeType: string;
  /** Base64 payload when inline, omitted once offloaded to blob store. */
  dataBase64?: string;
  /** File path or URI if already externalized. */
  uri?: string;
  /** Cold-archive blob handle once offloaded. */
  blobRef?: string;
  sizeBytes?: number;
  width?: number;
  height?: number;
  /** Preserves vendor-specific fields (e.g. Anthropic cache_control or URL/file source). */
  rawVendor?: Record<string, unknown>;
}

export interface ToolCallPart {
  type: 'tool_call';
  callId: string;
  name: string;
  argsJson: string;
  /** Vendor opaque fields (e.g. Gemini thoughtSignature on functionCall part). */
  rawVendor?: Record<string, unknown>;
}

export interface ToolResultPart {
  type: 'tool_result';
  callId: string;
  name: string;
  content: string;
  isError?: boolean;
  /** Inline images returned by a tool (e.g. screenshots). */
  images?: ImagePart[];
  /** Set when Tier-1 observation masking has replaced `content` with a compact stub. */
  maskedObsId?: string;
  originalTokens?: number;
  rawVendor?: Record<string, unknown>;
}

export type CanonicalPart =
  | TextPart
  | ReasoningPart
  | ImagePart
  | ToolCallPart
  | ToolResultPart;

export interface CanonicalMessage {
  /** Stable identifier (from host entry id or content-addressed). */
  id: string;
  /** 1-based monotonic sequence within the canonical turn list. */
  seq: number;
  role: CanonicalRole;
  kind?: MessageKind;
  timestamp?: string;
  parts: CanonicalPart[];
  tokenEstimate?: number;
  /** Messages marked protected cannot be silently dropped (e.g. active unfulfilled user turn). */
  protected?: boolean;
  /** Preserves vendor-specific fields needed for lossless round-trip serialization. */
  rawVendor?: Record<string, unknown>;
}

export type LedgerKind = 'objective' | 'decision' | 'artifact' | 'constraint';
export type LedgerStatus = 'open' | 'done' | 'superseded';

export interface LedgerEntry {
  id: string;
  sessionId: string;
  kind: LedgerKind;
  status: LedgerStatus;
  text: string;
  sourceRef?: string;
  updatedAt: number;
}

export interface ArchivedObservation {
  obsId: string;
  sessionId: string;
  msgSeq: number;
  toolName: string;
  callId: string;
  summaryLine: string;
  contentText: string;
  originalTokens: number;
  stubTokens: number;
  blobPath?: string;
  createdAt: number;
}

export interface FoldedBlock {
  blockId: string;
  sessionId: string;
  startSeq: number;
  endSeq: number;
  topic: string;
  summaryMarkdown: string;
  originalMessagesJson: string;
  originalTokens: number;
  summaryTokens: number;
  spillFilePath?: string;
  tier: number;
  createdAt: number;
  /** Defaults to true when undefined; false once deactivated (still queryable via getBlock/search). */
  active?: boolean;
  /** Optional persisted full-span SHA-256 fingerprint of the folded messages. */
  spanHash?: string;
}

export interface FoldRangeInput {
  startSeq: number;
  endSeq: number;
  topic?: string;
  summary: string;
  /** Optional explicit task card fields (Factory.ai anchored structure). */
  filesChanged?: string[];
  decisions?: string[];
  openObjectives?: string[];
}

export interface FoldRangeOutcome {
  status: 'committed' | 'skipped';
  blockId?: string;
  startSeq: number;
  endSeq: number;
  tokensSaved?: number;
  spillFilePath?: string;
  reason?: string;
}

export interface FoldBatchResult {
  committed: FoldRangeOutcome[];
  skipped: FoldRangeOutcome[];
  totalTokensSaved: number;
}

export interface SanitizerReport {
  synthesizedToolResults: number;
  droppedOrphanToolResults: number;
  mergedConsecutiveRoles: number;
  repairedCallIds: string[];
}

export interface MaskEpochResult {
  triggered: boolean;
  reason: 'below_threshold' | 'epoch_savings_threshold' | 'soft_watermark' | 'forced';
  maskedCount: number;
  tokensSaved: number;
  obsIds: string[];
  /** Newly archived count/savings in this turn's new epoch (excludes already-archived steady-state stubs). */
  newlyMaskedCount?: number;
  newlyTokensSaved?: number;
  newlyMaskedSummaries?: string[];
}

export interface CacheEvent {
  sessionId: string;
  requestSeq: number;
  inputTokens: number;
  cachedTokens: number;
  outputTokens: number;
  prefixHash: string;
  missReason: 'cold_start' | 'cache_hit' | 'new_tail_only' | 'epoch_mask_repay' | 'fold_repay' | 'upstream_ttl_or_rewrite';
  repayTokens: number;
  createdAt: number;
}

export interface CacheSummary {
  totalRequests: number;
  totalInputTokens: number;
  totalCachedTokens: number;
  totalOutputTokens: number;
  hitRate: number;
  epochMaskRepayTokens: number;
  foldRepayTokens: number;
  upstreamMissCount: number;
}

export interface ContextLoomConfig {
  /** Base directory for SQLite DB and cold blobs. Defaults to ~/.context-loom. */
  dataDir: string;
  /** Model context window in tokens (e.g. 200_000, 400_000, 1_000_000). */
  contextWindowTokens: number;
  /** Soft watermark ratio (0..1) where proactive epoch masking triggers before host cutoff. */
  softWatermarkRatio: number;
  /** Hard watermark ratio (0..1) where aggressive masking + auto-fold advisory triggers. */
  hardWatermarkRatio: number;
  /** Number of most recent user turns whose tool outputs stay unmasked. */
  keepRecentTurns: number;
  /** Minimum number of most recent tool results always kept verbatim. */
  keepRecentToolResults: number;
  /** Minimum token size of an individual tool result to be eligible for masking. */
  minMaskObservationTokens: number;
  /** Minimum cumulative stale observation savings required to start a new cache epoch (protects KV-cache!). */
  epochMinSavingsTokens: number;
  /** Max characters for a single fold summary before spilling excess to cold file (never fails batch). */
  maxSummaryChars: number;
  /** Max active open/recent ledger entries injected into system/context preamble. */
  maxActiveLedgerEntries: number;
  /** Whether to auto-extract human intent objectives into the anchored ledger. */
  autoTrackObjectives: boolean;
  /** Whether to offload inline base64 images older than keepRecentTurns into blob store. */
  offloadStaleImages: boolean;
  /** Optional tool names exempt from Tier-1 observation masking (e.g. write/edit/ctx_*). */
  exemptMaskTools?: string[];
  /** Minimum ratio of current tokens that a soft-watermark masking epoch must save to beat KV-cache repay cost. */
  softEpochMinSavingsRatio?: number;
}

export const DEFAULT_CONFIG: ContextLoomConfig = {
  dataDir: '',
  contextWindowTokens: 200_000,
  softWatermarkRatio: 0.60,
  hardWatermarkRatio: 0.75,
  keepRecentTurns: 6,
  keepRecentToolResults: 12,
  minMaskObservationTokens: 1_200,
  epochMinSavingsTokens: 20_000,
  softEpochMinSavingsRatio: 0.12,
  exemptMaskTools: [
    'write_file',
    'write',
    'edit_file',
    'edit',
    'multiedit',
    'notebookedit',
    'todowrite',
    'ctx_status',
    'ctx_fold',
    'ctx_search',
    'ctx_restore',
    'ctx_ledger',
    'ctx_cache',
  ],
  maxSummaryChars: 6_000,
  maxActiveLedgerEntries: 24,
  autoTrackObjectives: true,
  offloadStaleImages: true,
};

export interface MaterializeOptions {
  agent?: string;
  model?: string;
  workspace?: string;
  forceMask?: boolean;
  contextWindowOverride?: number;
  /** When true, performs a strictly read-only projection without mutating store, ledger, blobs, or cache tracker. */
  dryRun?: boolean;
  /** Per-call config overrides merged onto the engine's base config. */
  configOverride?: Partial<ContextLoomConfig>;
  /** When true (e.g. OpenAI Responses previous_response_id incremental turns), do not drop orphan tool_results. */
  skipOrphanToolResultDrop?: boolean;
}

export interface MaterializeResult {
  messages: CanonicalMessage[];
  sanitizer: SanitizerReport;
  masking: MaskEpochResult;
  originalTokens: number;
  materializedTokens: number;
  tokensSaved: number;
  watermarkRatio: number;
  advisory?: string;
  prefixHash: string;
}

export interface SearchHit {
  refId: string;
  refType: 'observation' | 'block' | 'ledger';
  title: string;
  snippet: string;
  tokens?: number;
}

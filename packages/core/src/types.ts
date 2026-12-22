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
  /** Optional stable verbatim preview text (used by first-time command log offload for byte-identical replay). */
  stubText?: string;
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
  synthesizedCallIds: string[];
}

export type NoiseTag = 'stale' | 'log' | 'other' | 'code' | 'skill';

export interface PruneItemInput {
  seq?: number;
  /** Exact target reference: "7" (single result), "7#2" (2nd tool_result in seq 7), or callId. */
  ref?: string;
  /** Exact tool callId to offload without affecting sibling tool results in the same message. */
  callId?: string;
  /** Optional concise distilled takeaway kept verbatim in place of the archived output (DCP extract style). */
  note?: string;
}

export interface PruneRequest {
  /** Exact message seq numbers of tool outputs to archive and replace with compact stubs. */
  seqs?: number[];
  /** Targeted tool output references ("7#2", "7", or callId) to offload without affecting sibling outputs. */
  refs?: string[];
  /** Exact tool callIds to offload without affecting sibling outputs in the same message. */
  callIds?: string[];
  /** Targeted tool outputs with optional 1-line distilled notes kept inline in context. */
  items?: PruneItemInput[];
  /** Optional bulk sweep: prune all eligible non-exempt tool outputs with seq <= throughSeq (excluding keep*). */
  throughSeq?: number;
  /** Seq numbers to keep verbatim when using throughSeq. */
  keepSeqs?: number[];
  /** Exact references ("7#2", "7", or callId) to keep verbatim when using throughSeq. */
  keepRefs?: string[];
  /** Exact tool callIds to keep verbatim when using throughSeq. */
  keepCallIds?: string[];
  /** Optional reason label (e.g. 'completed', 'noise', 'superseded'). */
  reason?: string;
}

export interface PruneEntryResult {
  status: 'queued' | 'pruned' | 'skipped';
  seq: number;
  ref?: string;
  callId?: string;
  slot?: number;
  obsId?: string;
  toolName?: string;
  target?: string;
  tokensSaved?: number;
  note?: string;
  reason?: string;
}

export interface PruneResult {
  queued?: PruneEntryResult[];
  pruned: PruneEntryResult[];
  skipped: PruneEntryResult[];
  totalTokensSaved: number;
  discardCount?: number;
  extractCount?: number;
  skippedTinyCount?: number;
}

export interface PrunableOutputMeta {
  seq: number;
  callId: string;
  slot: number;
  siblingCount: number;
  ref: string;
  noiseTag: NoiseTag;
  toolName: string;
  target?: string;
  tokens: number;
  isError?: boolean;
}

export type AutoMaskMode = 'manual' | 'emergency' | 'auto';

export interface MaskEpochResult {
  triggered: boolean;
  reason: 'cold_cache_sweep' | 'below_threshold' | 'epoch_savings_threshold' | 'soft_watermark' | 'forced';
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
  missReason: 'cold_cache_sweep' | 'cold_start' | 'cache_hit' | 'new_tail_only' | 'epoch_mask_repay' | 'fold_repay' | 'upstream_ttl_or_rewrite';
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
  coldAfterSec?: number | Record<string, number>;
  /**
   * Automatic Tier-1 observation masking mode:
   * - 'emergency' (default): archive stale outputs at the emergency threshold or on cold starts.
   * - 'manual': 100% model-driven; never auto-evicts even at >= 88%.
   * - 'auto': proactive cache-aware epoch masking above minMaskContextRatio with cooldown and path exemptions.
   */
  autoMaskMode?: AutoMaskMode;
  /** Optional tool names exempt from Tier-1 observation masking (e.g. write/edit/ctx_*). */
  exemptMaskTools?: string[];
  /** File path regex patterns (case-insensitive) whose read outputs are permanently exempt from auto-masking. */
  exemptMaskPathPatterns?: string[];
  /** File path regex patterns identifying skills with a temporary hot-protection window. */
  skillPathPatterns?: string[];
  /** Number of recent messages for which the latest read of a skill stays protected. */
  skillHotWindowMessages?: number;
  /** Minimum ratio of current tokens that a masking epoch must save to beat KV-cache repay cost. */
  softEpochMinSavingsRatio?: number;
  /** Do not open automatic masking epochs while context usage is below this ratio of the model window (default 0.35). */
  minMaskContextRatio?: number;
  /** Minimum absolute context tokens before automatic masking starts (capped at soft watermark; default 110_000). */
  minMaskContextTokens?: number;
  /** Minimum newly aged-out tool outputs required between consecutive automatic masking epochs (default 10). */
  minToolsBetweenEpochs?: number;
  /** Emergency cliff ratio (default 0.88) where cooldown is bypassed to prevent hard host overflow. */
  emergencyWatermarkRatio?: number;
  /**
   * Compressible/prunable token mass threshold that triggers a structured cleanup nudge
   * even before softWatermarkRatio (e.g. 100_000 for 512K models, 60_000 for 200K-272K models).
   */
  nudgeCompressibleTokens?: number;
  /**
   * Minimum new token growth since the last nudge before sending another non-urgent reminder
   * (prevents nagging while context size is flat).
   */
  nudgeGrowthTokens?: number;
  /**
   * Relative billing weight of cached input tokens compared to uncached input tokens (default 0.1).
   * Used by the cache-aware net economics calculator (gross savings vs prefix-repay penalty).
   */
  cachedInputWeight?: number;
  /**
   * Estimated host native compaction trigger ratio of the context window (default 0.80).
   * Used to distinguish ordinary in-window recalls from recalls rescued beyond native compaction.
   */
  nativeCompactionRatio?: number;
  /**
   * Estimated fraction of context window retained in the recent hot tail after native compaction (default 0.25).
   */
  nativeCompactionTailRatio?: number;
  /**
   * Archive oversized command/terminal outputs BEFORE they enter the model prefix for the first time,
   * emitting a byte-stable head+tail preview that never mutates historical prefixes (default true).
   */
  firstTimeOffloadEnabled?: boolean;
  /** Minimum tokens for a fresh command/terminal output to trigger first-time offload (default 16_000). */
  firstTimeOffloadMinTokens?: number;
  /** Number of leading lines kept verbatim in first-time offload preview (default 40). */
  firstTimeOffloadHeadLines?: number;
  /** Number of trailing lines kept verbatim in first-time offload preview (default 60). */
  firstTimeOffloadTailLines?: number;
  /** Maximum characters for first-time offload preview text (default 8_000). */
  firstTimeOffloadMaxPreviewChars?: number;
}

export const DEFAULT_CONFIG: ContextLoomConfig = {
  dataDir: '',
  contextWindowTokens: 200_000,
  autoMaskMode: 'emergency',
  softWatermarkRatio: 0.55,
  hardWatermarkRatio: 0.75,
  emergencyWatermarkRatio: 0.88,
  nudgeCompressibleTokens: 75_000,
  nudgeGrowthTokens: 40_000,
  cachedInputWeight: 0.1,
  nativeCompactionRatio: 0.80,
  nativeCompactionTailRatio: 0.25,
  firstTimeOffloadEnabled: true,
  firstTimeOffloadMinTokens: 16_000,
  firstTimeOffloadHeadLines: 40,
  firstTimeOffloadTailLines: 60,
  firstTimeOffloadMaxPreviewChars: 8_000,
  minMaskContextRatio: 0.35,
  minMaskContextTokens: 110_000,
  minToolsBetweenEpochs: 10,
  keepRecentTurns: 6,
  keepRecentToolResults: 12,
  minMaskObservationTokens: 1_200,
  epochMinSavingsTokens: 32_000,
  softEpochMinSavingsRatio: 0.18,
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
  exemptMaskPathPatterns: [
    '(^|[/\\\\])(AGENTS|CLAUDE|SOUL|MEMORY|GEMINI|README|CONTRIBUTING)\\.md$',
    '(^|[/\\\\])(rules|memory)[/\\\\].+\\.md$',
    '(^|[/\\\\])hooks[/\\\\]bootstrap[^/\\\\]*\\.md$',
  ],
  skillPathPatterns: ['(^|[/\\\\])SKILL\\.md$', '(^|[/\\\\])skills[/\\\\].+\\.md$'],
  skillHotWindowMessages: 18,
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
  /** When true (e.g. internal tool-loop follow-up or non-tool passthrough route), skip generating a nudge advisory. */
  suppressAdvisory?: boolean;
}

export interface FoldableSpan {
  startSeq: number;
  endSeq: number;
  tokens: number;
  toolObsCount: number;
  preview: string;
}

export interface MaterializeResult {
  messages: CanonicalMessage[];
  sanitizer: SanitizerReport;
  masking: MaskEpochResult;
  originalTokens: number;
  materializedTokens: number;
  /** Total prompt tokens including calibrated system-prompt + tool-schema overhead from real upstream usage. */
  calibratedTokens: number;
  /** Estimated compressible/prunable token mass currently available for model cleanup. */
  compressibleTokens: number;
  tokensSaved: number;
  watermarkRatio: number;
  advisory?: string;
  advisoryTier?: 'mass' | 'soft' | 'hard';
  prefixHash: string;
  materializeMs?: number;
  /** Number of brand-new trailing command outputs offloaded before first entering the model prefix. */
  firstTimeOffloadCount: number;
  /** Tokens saved by first-time command log offload (zero prefix breakage, zero repay penalty). */
  firstTimeOffloadTokensSaved: number;
}

export type LoomEventKind =
  | 'nudge_injected'
  | 'tool_ctx_status'
  | 'tool_ctx_prune'
  | 'tool_ctx_fold'
  | 'tool_ctx_search'
  | 'tool_ctx_restore'
  | 'tool_ctx_ledger'
  | 'tool_ctx_cache'
  | 'slow_materialize'
  | 'cold_cache_sweep'
  | 'pending_prune_flush'
  | 'emergency_mask'
  | 'first_time_offload'
  | 'redundant_reread'
  | 'host_summary_detected';

export interface SessionRecord {
  sessionId: string;
  agent?: string;
  model?: string;
  workspace?: string;
  createdAt: number;
  updatedAt: number;
}

export interface BlockMeta {
  blockId: string;
  sessionId: string;
  startSeq: number;
  endSeq: number;
  topic: string;
  originalTokens: number;
  summaryTokens: number;
  tier: number;
  createdAt: number;
  active: boolean;
}

export interface TurnMetric {
  id?: number;
  sessionId: string;
  requestSeq: number;
  agent?: string;
  model?: string;
  originalTokens: number;
  materializedTokens: number;
  calibratedTokens: number;
  savedTokens: number;
  compressibleTokens: number;
  watermarkRatio: number;
  inputTokens: number;
  cachedTokens: number;
  outputTokens: number;
  prefixHash: string;
  prefixMutated: boolean;
  mutationReason?: string;
  repayTokens: number;
  materializeMs: number;
  synthesizedToolResults: number;
  droppedOrphanToolResults: number;
  retryCount: number;
  hostSummaryCount: number;
  redundantRereadCount: number;
  contextWindowTokens?: number;
  createdAt: number;
}

export type MetricsWindowKey = '24h' | '7d' | '30d' | 'all';
export type MetricsGroupBy = 'session' | 'model' | 'agent';
export type MetricsDataQuality = 'exact' | 'estimated_legacy' | 'mixed';
export type SessionRoiStatus = 'profitable' | 'negative' | 'neutral' | 'inactive';

export interface RecallClassification {
  id: string;
  classification: 'rescued' | 'in_window';
  reason: 'beyond_threshold' | 'crossed_host_summary' | 'both' | 'in_window';
  tokensBehindHead: number;
  currentOriginalTokens: number;
  archivedOriginalTokens: number;
  contextWindowTokens: number;
  archivedSeq: number;
  recalledChars: number;
  recalledTokens: number;
  crossedHostSummary: boolean;
}

import type { CurrencyDisplay, FxRateInfo, ModelPricing } from './pricing.js';

export interface MetricsReportOptions {
  since?: MetricsWindowKey;
  sinceMs?: number;
  untilMs?: number;
  sessionId?: string;
  cachedInputWeight?: number;
  nativeCompactionRatio?: number;
  nativeCompactionTailRatio?: number;
  currency?: CurrencyDisplay;
  pricingFile?: string;
  fxRate?: number;
  localCatalogPath?: string | false;
  localFxPath?: string | false;
  nowMs?: number;
}

export interface MetricsCostSummary {
  pricedSessions: number;
  unpricedSessions: number;
  actualInputUsd: number;
  actualOutputUsd: number;
  actualTotalUsd: number;
  baselineInputUsd: number;
  baselineTotalUsd: number;
  grossSavedUsd: number;
  tierAvoidanceUsd: number;
  repayPenaltyUsd: number;
  netSavedUsd: number;
  netSavedCny: number;
  actualTotalCny: number;
  baselineTotalCny: number;
  netSavingsRate: number;
  netInputSavingsRate: number;
}

export interface MetricsPricingMeta {
  currency: CurrencyDisplay;
  fx: FxRateInfo;
  customFile?: string;
  localCatalogFile?: string;
  builtinCount: number;
  overrideCount: number;
  localCatalogCount: number;
  autoCacheWeightUsed: boolean;
}

export interface CacheHealthSummary {
  /** Global weighted cache hit rate = cachedTokens / (inputTokens + cachedTokens). */
  cacheHitRate: number;
  /** Warm steady-state cache hit rate excluding cold starts (requestSeq === 1 / cold_start). */
  warmCacheHitRate: number;
  /** Fraction of warm requests that hit the prompt cache cleanly (hitRequestCount / warmRequestCount). */
  cacheHitRequestRate: number;
  warmRequestCount: number;
  hitRequestCount: number;
  coldStartCount: number;
  coldStartTokens: number;
  proactiveRepayCount: number;
  proactiveRepayTokens: number;
  upstreamMissCount: number;
  upstreamRepayTokens: number;
}

export interface DailyMetricPoint {
  /** Local calendar date (YYYY-MM-DD). */
  date: string;
  requests: number;
  sessions: number;
  inputTokens: number;
  cachedTokens: number;
  warmRequests: number;
  hitRequests: number;
  warmInputTokens: number;
  warmCachedTokens: number;
  cacheHitRate: number;
  warmCacheHitRate: number;
  cacheHitRequestRate: number;
  actualTotalUsd: number;
  netSavedUsd: number;
  repayPenaltyUsd: number;
  rescuedRecallCount: number;
  redundantRereadCount: number;
}

export interface MetricsEconomicsSummary {
  totalRequests: number;
  totalInputTokens: number;
  totalCachedTokens: number;
  totalOutputTokens: number;
  hitRate: number;
  warmCacheHitRate: number;
  cacheHitRequestRate: number;
  warmRequestCount: number;
  hitRequestCount: number;
  warmInputTokens: number;
  warmCachedTokens: number;
  coldStartCount: number;
  coldStartTokens: number;
  proactiveRepayCount: number;
  rawSavedTokens: number;
  grossSavedEquivTokens: number;
  epochMaskRepayTokens: number;
  foldRepayTokens: number;
  proactiveRepayTokens: number;
  repayPenaltyEquivTokens: number;
  netSavedEquivTokens: number;
  actualEquivInputTokens: number;
  baselineEquivInputTokens: number;
  netSavingsRate: number;
  upstreamMissCount: number;
  upstreamRepayTokens: number;
  profitableSessions: number;
  negativeRoiSessions: number;
  neutralSessions: number;
  inactiveSessions: number;
  profitableSessionRate: number;
}

export interface MetricsMemorySummary {
  redundantRereadCount: number;
  archivedObservationsCount: number;
  archivedBlocksCount: number;
  totalArchivedCount: number;
  searchCalls: number;
  searchHits: number;
  searchHitRate: number;
  restoreCalls: number;
  restoreSuccessCalls: number;
  restoreRate: number;
  emergencyMaskCount: number;
  hostSummaryCount: number;
  avgPostMutationTurns: number;
  mutationCountWithFollowup: number;
  inWindowRecallCount: number;
  rescuedRecallCount: number;
  rescuedRecallChars: number;
  rescuedRecallTokens: number;
  maxRecallSpanTokens: number;
  avgRecallSpanTokens: number;
  estimatedNativeCompactionsAvoided: number;
}

export interface MetricsAgencySummary {
  nudgesInjected: number;
  harvestedNudges: number;
  harvestRate: number;
  avgHarvestLagTurns: number;
  harvestLagSamples: number;
  prune: {
    calls: number;
    tokensSaved: number;
    discardCalls: number;
    extractCalls: number;
    mixedCalls: number;
    unspecifiedCalls: number;
    discardItems: number;
    extractItems: number;
  };
  fold: {
    calls: number;
    tokensSaved: number;
  };
  emergencyMask: {
    calls: number;
    tokensSaved: number;
  };
  firstTimeOffloadCount: number;
  firstTimeOffloadTokensSaved: number;
  statusCalls: number;
  statusDetourCount: number;
  directCleanupCount: number;
  directCleanupRate: number;
}

export interface MetricsReliabilitySummary {
  materializeSamples: number;
  materializeAvgMs: number;
  materializeP50Ms: number;
  materializeP95Ms: number;
  synthesizedToolResults: number;
  droppedOrphanToolResults: number;
  retryCount: number;
  watermarkSamples: number;
  avgWatermarkRatio: number;
  peakWatermarkRatio: number;
}

export interface MetricsGroupRow {
  key: string;
  sessionCount: number;
  totalRequests: number;
  totalInputTokens: number;
  totalCachedTokens: number;
  warmInputTokens: number;
  warmCachedTokens: number;
  hitRate: number;
  warmCacheHitRate: number;
  cacheHitRequestRate: number;
  warmRequestCount: number;
  hitRequestCount: number;
  coldStartCount: number;
  coldStartTokens: number;
  proactiveRepayCount: number;
  proactiveRepayTokens: number;
  upstreamMissCount: number;
  upstreamRepayTokens: number;
  grossSavedEquivTokens: number;
  repayPenaltyEquivTokens: number;
  netSavedEquivTokens: number;
  actualEquivInputTokens: number;
  baselineEquivInputTokens: number;
  netSavingsRate: number;
  redundantRereadCount: number;
  hostSummaryCount: number;
  nudgesInjected: number;
  harvestedNudges: number;
  harvestRate: number;
  peakWatermarkRatio: number;
  avgWatermarkRatio: number;
  profitableSessions: number;
  negativeRoiSessions: number;
  priced: boolean;
  pricedSessions: number;
  unpricedSessions: number;
  normalizedModel?: string;
  pricingSource?: ModelPricing['source'];
  priceLabel?: string;
  effectiveCacheReadWeight?: number;
  actualInputUsd: number;
  actualOutputUsd: number;
  actualTotalUsd: number;
  baselineInputUsd: number;
  baselineTotalUsd: number;
  grossSavedUsd: number;
  tierAvoidanceUsd: number;
  repayPenaltyUsd: number;
  netSavedUsd: number;
  netSavedCny: number;
  actualTotalCny: number;
  netCostSavingsRate: number;
  netInputCostSavingsRate: number;
}

export interface MetricsSessionRow {
  sessionId: string;
  agent: string;
  model: string;
  updatedAt: number;
  dataQuality: 'exact' | 'estimated_legacy';
  totalRequests: number;
  totalInputTokens: number;
  totalCachedTokens: number;
  totalOutputTokens: number;
  warmInputTokens: number;
  warmCachedTokens: number;
  hitRate: number;
  warmCacheHitRate: number;
  recentWarmCacheHitRate: number;
  cacheHitRequestRate: number;
  warmRequestCount: number;
  hitRequestCount: number;
  coldStartCount: number;
  coldStartTokens: number;
  proactiveRepayCount: number;
  proactiveRepayTokens: number;
  upstreamRepayTokens: number;
  grossSavedEquivTokens: number;
  repayPenaltyEquivTokens: number;
  netSavedEquivTokens: number;
  actualEquivInputTokens: number;
  baselineEquivInputTokens: number;
  netSavingsRate: number;
  roiStatus: SessionRoiStatus;
  archivedCount: number;
  restoreSuccessCalls: number;
  inWindowRecallCount: number;
  rescuedRecallCount: number;
  rescuedRecallTokens: number;
  maxRecallSpanTokens: number;
  estimatedNativeCompactionsAvoided: number;
  redundantRereadCount: number;
  hostSummaryCount: number;
  emergencyMaskCount: number;
  nudgesInjected: number;
  harvestedNudges: number;
  harvestRate: number;
  avgPostMutationTurns: number;
  avgWatermarkRatio: number;
  peakWatermarkRatio: number;
  upstreamMissCount: number;
  priced: boolean;
  normalizedModel?: string;
  pricingSource?: ModelPricing['source'];
  priceLabel?: string;
  effectiveCacheReadWeight: number;
  actualInputUsd: number;
  actualOutputUsd: number;
  actualTotalUsd: number;
  baselineInputUsd: number;
  baselineTotalUsd: number;
  grossSavedUsd: number;
  tierAvoidanceUsd: number;
  repayPenaltyUsd: number;
  netSavedUsd: number;
  netSavedCny: number;
  actualTotalCny: number;
  netCostSavingsRate: number;
}

export interface MetricsReport {
  generatedAt: number;
  window: {
    since: MetricsWindowKey;
    sinceMs?: number;
    untilMs: number;
    sessionId?: string;
  };
  config: {
    cachedInputWeight: number;
    nativeCompactionRatio: number;
    nativeCompactionTailRatio: number;
  };
  pricing: MetricsPricingMeta;
  cost: MetricsCostSummary;
  dataQuality: MetricsDataQuality;
  notes: string[];
  sessionCount: number;
  economics: MetricsEconomicsSummary;
  cacheHealth: CacheHealthSummary;
  dailyTrend: DailyMetricPoint[];
  memory: MetricsMemorySummary;
  agency: MetricsAgencySummary;
  reliability: MetricsReliabilitySummary;
  byModel: MetricsGroupRow[];
  byAgent: MetricsGroupRow[];
  bySession: MetricsSessionRow[];
  highlights: {
    negativeRoiSessions: MetricsSessionRow[];
    amnesiaSessions: MetricsSessionRow[];
    topSavingSessions: MetricsSessionRow[];
  };
}

export interface LoomEvent {
  id?: number;
  sessionId: string;
  kind: LoomEventKind;
  tokensBefore?: number;
  tokensSaved?: number;
  itemsAffected?: number;
  detail?: string;
  createdAt: number;
}

export interface LoomObservabilitySummary {
  sessionId?: string;
  nudgesInjected: number;
  harvestedNudges: number;
  /** Ratio of nudges followed by a ctx_prune or ctx_fold within the same session (0..1). */
  harvestRate: number;
  pruneCalls: number;
  foldCalls: number;
  statusCalls: number;
  searchCalls: number;
  restoreCalls: number;
  ledgerCalls: number;
  cacheCalls: number;
  emergencyMasks: number;
  totalTokensSavedByPrune: number;
  totalTokensSavedByFold: number;
  totalTokensSavedByEmergency: number;
}

export interface SearchHit {
  refId: string;
  refType: 'observation' | 'block' | 'ledger';
  title: string;
  snippet: string;
  tokens?: number;
}

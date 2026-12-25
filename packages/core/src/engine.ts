import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { performance } from 'node:perf_hooks';
import { CacheTracker, computePrefixHash } from './cache_tracker.js';
import { classifyMessage } from './classifier.js';
import {
  applyFoldedBlocks,
  commitFoldBatch,
  renderFoldedMessagesReadable,
  substituteBlocks,
} from './folder.js';
import {
  applyEpochObservationMasking,
  applyFirstTimeCommandOffload,
  listTopPrunableOutputs,
  pruneObservations,
} from './masker.js';
import { activePriceCliff, isPrefixSensitiveReasoningModel } from './pricing.js';
import {
  computeMetricsReport,
  computeToolCallSignature,
  extractMutatedFilePaths,
  extractSignatureFilePath,
  extractSignatureFromSummaryLine,
} from './metrics.js';
import { computeAtomicGroups, sanitizeProtocol, snapRangeToAtomicBounds } from './sanitizer.js';
import type { LoomStore } from './store.js';
import { FOLD_GUIDANCE } from './tools.js';
import {
  estimateConversationTokens,
  estimateMessageTokens,
  formatTokenCount,
} from './tokens.js';
import {
  DEFAULT_CONFIG,
  type CacheEvent,
  type CanonicalMessage,
  type ContextLoomConfig,
  type FoldBatchResult,
  type FoldRangeInput,
  type FoldableSpan,
  type FoldedBlock,
  type LoomEvent,
  type LoomObservabilitySummary,
  type MaterializeOptions,
  type MaterializeResult,
  type MetricsReport,
  type MetricsReportOptions,
  type PrunableOutputMeta,
  type PruneEntryResult,
  type PruneRequest,
  type PruneResult,
  type RecallClassification,
  type SearchHit,
} from './types.js';

const PRUNE_PRESSURE = 0.82;
const POST_EPOCH_TURNS = 8;
const MAX_ANALYSIS_CHARS = 8_000_000;

function pruneThreshold(active: number, window: number, cooling: boolean): number {
  if (active >= window * PRUNE_PRESSURE) return 0;
  return cooling ? Infinity : Math.max(40_000, active * 0.20);
}

interface SessionNudgeState {
  lastNudgeMsgCount: number;
  lastNudgeTokens: number;
  preferredFold?: boolean;
  unansweredCount: number;
}

interface PendingTurnContext {
  agent?: string;
  model?: string;
  originalTokens: number;
  materializedTokens: number;
  calibratedTokens: number;
  savedTokens: number;
  compressibleTokens: number;
  watermarkRatio: number;
  contextWindowTokens: number;
  materializeMs: number;
  synthesizedToolResults: number;
  droppedOrphanToolResults: number;
  hostSummaryCount: number;
  redundantRereadCount: number;
  retryCount: number;
  prefixHash: string;
}

interface ArchivedSigEntry {
  sig: string;
  archivedSeq: number;
  refId: string;
  filePath?: string;
}

interface SessionMemoryTracker {
  hydrated: boolean;
  repairedCalls: Set<string>;
  pendingPrunes: PruneEntryResult[];
  cooling: number;
  turn: number;
  deferPrunesThrough: number;
  lastRequest?: { createdAt: number; model?: string };
  archivedCallIds: Set<string>;
  archivedSignatures: Map<string, ArchivedSigEntry>;
  archivedOriginalTokens: Map<string, number>;
  restoredIds: Set<string>;
  detectedRereadCallIds: Set<string>;
  detectedHostSummaryKeys: Set<string>;
  hostSummarySeqs: number[];
  hostSummaryTimestamps: number[];
  earlyRestoreCount: number;
  lastEarlyRestoreMsgSeq: number;
}

function summarizeSpanPreview(slice: readonly CanonicalMessage[]): string {
  for (const m of slice) {
    if (m.kind === 'human_intent' || m.kind === 'platform_envelope' || m.role === 'user') {
      const text = m.parts
        .filter((p): p is Extract<typeof p, { type: 'text' }> => p.type === 'text')
        .map((p) => p.text)
        .join(' ')
        .replace(/\s+/g, ' ')
        .trim();
      if (text) return text.slice(0, 72);
    }
  }
  const toolLabels: string[] = [];
  for (const m of slice) {
    for (const p of m.parts) {
      if (p.type === 'tool_call') {
        let target = '';
        try {
          const args = JSON.parse(p.argsJson) as Record<string, unknown>;
          const raw =
            args.Path ?? args.path ?? args.file_path ?? args.CommandLine ?? args.command ?? args.query ?? '';
          if (typeof raw === 'string' && raw.trim()) {
            const clean = raw.trim().replace(/\s+/g, ' ');
            const parts = clean.split('/');
            target = clean.includes('/') ? parts.slice(-2).join('/') : clean.slice(0, 28);
          }
        } catch {
          // ignore non-JSON args
        }
        const label = target ? `${p.name}(${target.slice(0, 28)})` : p.name;
        if (!toolLabels.includes(label)) {
          toolLabels.push(label);
          if (toolLabels.length >= 3) break;
        }
      }
    }
    if (toolLabels.length >= 3) break;
  }
  if (toolLabels.length > 0) {
    return toolLabels.join(', ').slice(0, 72);
  }
  for (const m of slice) {
    const text = m.parts
      .filter((p): p is Extract<typeof p, { type: 'text' }> => p.type === 'text')
      .map((p) => p.text)
      .join(' ')
      .replace(/\s+/g, ' ')
      .trim();
    if (text) return text.slice(0, 72);
  }
  return `[${slice[0]?.kind ?? 'span'}]`;
}

/**
 * Find non-overlapping, atomically valid foldable spans across BOTH multi-turn conversations
 * and single-turn deep tool loops.
 * - Messages strictly before the latest protected human turn are eligible turn-by-turn.
 * - Messages after the latest protected turn (e.g., 1-turn workers running dozens of tools)
 *   are also eligible except for the hot tail (`keepTailMessages`), chunked into clean atomic spans.
 */
export function findFoldableSpans(
  messages: readonly CanonicalMessage[],
  options?: { minTokens?: number; keepTailMessages?: number; maxChunkMessages?: number; maxChunkTokens?: number },
): FoldableSpan[] {
  const minTokens = options?.minTokens ?? 800;
  const keepTailMessages = options?.keepTailMessages ?? 4;
  const maxChunkMessages = options?.maxChunkMessages ?? 20;
  const maxChunkTokens = options?.maxChunkTokens ?? 50_000;

  let lastProtectedIdx = -1;
  for (let i = messages.length - 1; i >= 0; i--) {
    if (messages[i]!.protected) {
      lastProtectedIdx = i;
      break;
    }
  }

  // Messages strictly before lastProtectedIdx belong to completed earlier turns;
  // messages after lastProtectedIdx stay hot for the final `keepTailMessages` entries.
  const tailCutoffIdx = Math.max(0, messages.length - keepTailMessages);
  const isEligible = (idx: number): boolean => {
    const m = messages[idx]!;
    if (m.protected || m.kind === 'folded_block' || m.role === 'system') return false;
    if (lastProtectedIdx >= 0 && idx < lastProtectedIdx) return true;
    return idx < tailCutoffIdx;
  };

  // 1. Collect contiguous runs of eligible messages, splitting on human_intent/platform_envelope turns
  //    or when a continuous tool-loop run exceeds maxChunkMessages / maxChunkTokens.
  const rawChunks: Array<{ startIdx: number; endIdx: number }> = [];
  let curStart = -1;
  let curEnd = -1;
  let curTokens = 0;

  const flush = () => {
    if (curStart >= 0 && curEnd >= curStart) {
      rawChunks.push({ startIdx: curStart, endIdx: curEnd });
    }
    curStart = -1;
    curEnd = -1;
    curTokens = 0;
  };

  for (let i = 0; i < messages.length; i++) {
    if (!isEligible(i)) {
      flush();
      continue;
    }
    const m = messages[i]!;
    const tok = m.tokenEstimate ?? estimateMessageTokens(m);
    const isTurnBoundary = m.kind === 'human_intent' || m.kind === 'platform_envelope';
    const exceedsChunk =
      curStart >= 0 &&
      (i - curStart >= maxChunkMessages || (curTokens >= maxChunkTokens && m.role === 'assistant'));

    if (curStart < 0) {
      curStart = i;
      curEnd = i;
      curTokens = tok;
    } else if (isTurnBoundary || exceedsChunk) {
      flush();
      curStart = i;
      curEnd = i;
      curTokens = tok;
    } else {
      curEnd = i;
      curTokens += tok;
    }
  }
  flush();

  // 2. Snap each chunk to atomic tool_call ↔ tool_result boundaries, ensuring no overlap or protected leak
  const spans: FoldableSpan[] = [];
  let minNextIdx = 0;

  for (const chunk of rawChunks) {
    const startIdx = Math.max(chunk.startIdx, minNextIdx);
    if (startIdx > chunk.endIdx) continue;
    const startSeq = messages[startIdx]!.seq;
    const endSeq = messages[chunk.endIdx]!.seq;
    const snapped = snapRangeToAtomicBounds(messages, startSeq, endSeq);
    if (!snapped) continue;
    if (snapped.startIdx < minNextIdx) continue;

    // Validate snapped slice does not include protected/folded/system or spill into active tail
    const slice = messages.slice(snapped.startIdx, snapped.endIdx + 1);
    let valid = true;
    for (let j = snapped.startIdx; j <= snapped.endIdx; j++) {
      if (!isEligible(j)) {
        valid = false;
        break;
      }
    }
    if (!valid || slice.length === 0) continue;

    let tokens = 0;
    let toolObsCount = 0;
    for (const m of slice) {
      tokens += m.tokenEstimate ?? estimateMessageTokens(m);
      if (m.kind === 'tool_observation') toolObsCount++;
    }

    minNextIdx = snapped.endIdx + 1;
    if (tokens < minTokens) continue;

    spans.push({
      startSeq: snapped.startSeq,
      endSeq: snapped.endSeq,
      tokens,
      toolObsCount,
      preview: summarizeSpanPreview(slice),
    });
  }

  return spans;
}

function formatFoldBatch(spans: readonly FoldableSpan[]): string[] {
  const groups: FoldableSpan[] = [];
  let total = 0;
  for (const span of spans) {
    total += span.tokens;
    const prev = groups.at(-1);
    if (prev && prev.endSeq + 1 === span.startSeq) {
      prev.endSeq = span.endSeq;
      prev.tokens += span.tokens;
      prev.toolObsCount += span.toolObsCount;
    } else {
      groups.push({ ...span });
    }
  }

  const ranges = groups.map(g => `${g.startSeq}-${g.endSeq}`);
  const example = `${ranges[0]} Topic\\nOutcome or answer with supporting facts.`;
  return [
    `  Eligible seq ${ranges.join(', ')} (~${formatTokenCount(total)} across ${spans.length} ${spans.length === 1 ? 'span' : 'spans'}).`,
    ...groups.map(g => `  - seq ${g.startSeq}-${g.endSeq} (~${formatTokenCount(g.tokens)}, ${g.toolObsCount} tool obs): ${g.preview}`),
    `  ${FOLD_GUIDANCE}`,
    `  Format only, repeat per finished topic: ctx_fold({ content: "${example}" })`,
  ];
}

function visibleBlocks(messages: readonly CanonicalMessage[], blocks: readonly FoldedBlock[]): FoldedBlock[] {
  // Materialization has already checked the original spans. Avoid hashing them again for status.
  const ids = new Set(messages.filter(m => m.kind === 'folded_block').map(m => m.id));
  return blocks.filter(b => b.active !== false && ids.has(`fold_${b.blockId}`));
}

function findRefoldableGroup(blocks: readonly FoldedBlock[]) {
  if (blocks.length < 4 || (blocks.length < 12 && blocks.reduce((sum, b) => sum + b.summaryTokens, 0) < 15_000)) {
    return undefined;
  }
  const limit = blocks.length - 2;
  for (let start = 0; start < limit; start++) {
    let end = start;
    while (end + 1 < limit && blocks[end]!.endSeq + 1 === blocks[end + 1]!.startSeq) end++;
    if (end === start) continue;
    const group = blocks.slice(start, end + 1);
    const tokens = group.reduce((sum, b) => sum + b.summaryTokens, 0);
    const tier = group.reduce((max, b) => Math.max(max, b.tier), 0) + 1;
    const range = `${blocks[start]!.startSeq}-${blocks[end]!.endSeq}`;
    return {
      tokens,
      hint: `Refoldable Block Groups: ctx_fold seq ${range} by topic into T${tier} (up to ~${formatTokenCount(tokens)} summary tokens before replacement). Keep the newest 2 blocks. Children remain available via ctx_restore.`,
    };
  }
}

function buildStructuredAdvisory(params: {
  tier: 'mass' | 'soft' | 'hard';
  watermarkRatio: number;
  calibratedTokens: number;
  contextWindowTokens: number;
  compressibleTokens: number;
  topPrunable: readonly PrunableOutputMeta[];
  foldableSpans: readonly FoldableSpan[];
  prefixSensitive?: boolean;
  preferFold: boolean;
}): string {
  const {
    tier,
    watermarkRatio,
    calibratedTokens,
    contextWindowTokens,
    compressibleTokens,
    topPrunable,
    foldableSpans,
    prefixSensitive,
    preferFold,
  } = params;
  const pct = (watermarkRatio * 100).toFixed(0);
  const header = preferFold
    ? `Context is at ${pct}%. Prefer ctx_fold for all finished old tasks in one call. Keep active work intact.`
    : tier === 'hard'
      ? `URGENT Cleanup Required — Context is at ${pct}% (${formatTokenCount(calibratedTokens)} / ${formatTokenCount(contextWindowTokens)}; ~${formatTokenCount(compressibleTokens)} compressible). Offload consumed outputs with ctx_prune first (or fold thoroughly finished spans with ctx_fold) NOW before hitting >=88% emergency archival / host compaction.`
      : `Cleanup Recommended — Context is at ${pct}% (${formatTokenCount(calibratedTokens)} / ${formatTokenCount(contextWindowTokens)}; ~${formatTokenCount(compressibleTokens)} compressible). Prefer ctx_prune first (extract a 1-line note or discard stale/noisy outputs) to keep your reasoning intact; reserve ctx_fold for thoroughly finished old sub-tasks even under pressure. Everything archived stays verbatim in SQLite (ctx_search / ctx_restore).`;

  const lines: string[] = [header];

  if (!preferFold && topPrunable.length > 0) {
    lines.push('\n1) Preferred — Heavy prunable tool outputs (ctx_prune, ordered by noise/staleness × size):');
    const shown = topPrunable.slice(0, 6);
    for (const h of shown) {
      lines.push(
        `  - ref ${h.ref} [${h.noiseTag}] ${h.toolName}${h.target ? `(${h.target})` : ''}${h.isError ? ' [ERR]' : ''} ~${formatTokenCount(h.tokens)}`,
      );
    }
    const first = shown[0]!;
    const hasParallel = shown.some((x) => x.siblingCount > 1);
    const restItems = shown.slice(1, 4);
    if (hasParallel) {
      if (restItems.length > 0) {
        lines.push(
          `  Example: ctx_prune({ items: [{ ref: "${first.ref}", note: "<1-line takeaway>" }], refs: [${restItems.map((x) => `"${x.ref}"`).join(', ')}] })`,
        );
      } else {
        lines.push(`  Example: ctx_prune({ items: [{ ref: "${first.ref}", note: "<1-line takeaway>" }] })`);
      }
    } else {
      const restSeqs = restItems.map((x) => x.seq);
      if (restSeqs.length > 0) {
        lines.push(
          `  Example: ctx_prune({ items: [{ seq: ${first.seq}, note: "<1-line takeaway>" }], seqs: [${restSeqs.join(', ')}] })`,
        );
      } else {
        lines.push(`  Example: ctx_prune({ items: [{ seq: ${first.seq}, note: "<1-line takeaway>" }] })`);
      }
    }
  }

  if (foldableSpans.length > 0) {
    lines.push(
      preferFold ? '\nCandidates only. Fold after reaching concrete conclusions:' : '\n2) Optional — Foldable completed spans (ctx_fold only after reaching concrete conclusions):',
    );
    lines.push(...formatFoldBatch(foldableSpans));
  }

  if (preferFold) return lines.join('\n');

  lines.push(
    '\nSkip anything actively needed for the current step; [stale] copies and [log] outputs are safest to prune first. AGENTS.md, SOUL.md, MEMORY.md, and rules/*.md are permanently exempt. Active SKILL.md files are hot-protected, while stale duplicate reads and older skills may be unloaded as [stale] or [skill].',
  );

  if (prefixSensitive) {
    lines.push(
      'Note: This model drops cached prefixes and subsequent reasoning items when history changes — batch cleanup into one pass before the tier cliff rather than pruning piecemeal.',
    );
  }

  return lines.join('\n');
}

export class ContextLoomEngine {
  readonly config: ContextLoomConfig;
  readonly cache: CacheTracker;
  // Keep only large, immutable strings and derived values, never whole messages or vendor payloads.
  private readonly messageAnalysis = new Map<string, {
    text: string;
    role: CanonicalMessage['role'];
    type: CanonicalMessage['parts'][number]['type'];
    name?: string;
    kind: NonNullable<CanonicalMessage['kind']>;
    tokens: number;
  }>();
  private analysisChars = 0;
  private readonly sessionContextWindow = new Map<string, number>();
  private readonly sessionNudgeState = new Map<string, SessionNudgeState>();
  private readonly lastMaterializedTokens = new Map<string, number>();
  private readonly lastOriginalTokens = new Map<string, number>();
  private readonly sessionOverheadTokens = new Map<string, number>();
  private readonly pendingTurnContext = new Map<string, PendingTurnContext>();
  private readonly sessionMemoryTrackers = new Map<string, SessionMemoryTracker>();

  constructor(
    readonly store: LoomStore,
    partialConfig: Partial<ContextLoomConfig> = {},
  ) {
    this.config = {
      ...DEFAULT_CONFIG,
      dataDir: store.dataDir,
      ...partialConfig,
    };
    this.cache = new CacheTracker(
      store,
      (sid, totalPromptTokens) => {
        this.recordObservedPromptTokens(sid, totalPromptTokens);
      },
      (event) => {
        this.recordTurnMetricFromCacheEvent(event);
      },
    );
  }

  private getOrCreateMemoryTracker(sessionId: string): SessionMemoryTracker {
    let tracker = this.sessionMemoryTrackers.get(sessionId);
    if (!tracker) {
      tracker = {
        hydrated: false,
        repairedCalls: new Set(),
        pendingPrunes: [],
        cooling: 0,
        turn: 0,
        deferPrunesThrough: -1,
        lastRequest: this.store.getLastRequest(sessionId),
        archivedCallIds: new Set(),
        archivedSignatures: new Map(),
        archivedOriginalTokens: new Map(),
        restoredIds: new Set(),
        detectedRereadCallIds: new Set(),
        detectedHostSummaryKeys: new Set(),
        hostSummarySeqs: [],
        hostSummaryTimestamps: [],
        earlyRestoreCount: 0,
        lastEarlyRestoreMsgSeq: 0,
      };
      this.sessionMemoryTrackers.set(sessionId, tracker);
    }
    if (!tracker.hydrated) {
      tracker.hydrated = true;
      try {
        for (const obs of this.store.listObservationMetas(sessionId)) {
          if (obs.callId) tracker.archivedCallIds.add(obs.callId);
          const sig = extractSignatureFromSummaryLine(obs.toolName, obs.summaryLine);
          if (sig) {
            const prev = tracker.archivedSignatures.get(sig);
            if (!prev || obs.msgSeq > prev.archivedSeq) {
              tracker.archivedSignatures.set(sig, {
                sig,
                archivedSeq: obs.msgSeq,
                refId: obs.obsId,
                filePath: extractSignatureFilePath(sig),
              });
            }
          }
        }
        for (const ev of this.store.listLoomEvents({ sessionId })) {
          if (ev.kind === 'tool_ctx_restore' && ev.itemsAffected && ev.detail) {
            const idMatch = /^((?:obs|blk)_[a-zA-Z0-9_-]+)/.exec(ev.detail) ?? /(?:^|;)id=((?:obs|blk)_[a-zA-Z0-9_-]+)/.exec(ev.detail);
            if (idMatch?.[1]) tracker.restoredIds.add(idMatch[1]);
          } else if (ev.kind === 'host_summary_detected') {
            tracker.hostSummaryTimestamps.push(ev.createdAt);
          }
        }
      } catch {
        // Ignore hydration errors on older/readonly schemas
      }
    }
    return tracker;
  }

  private recordTurnMetricFromCacheEvent(event: CacheEvent): void {
    const pending = this.pendingTurnContext.get(event.sessionId);
    const tracker = this.getOrCreateMemoryTracker(event.sessionId);
    if (event.missReason === 'upstream_ttl_or_rewrite') tracker.cooling = 4;
    if (event.missReason === 'epoch_mask_repay') tracker.deferPrunesThrough = tracker.turn + POST_EPOCH_TURNS;
    tracker.lastRequest = { createdAt: event.createdAt, model: pending?.model };
    // Only proactive Context Loom mutations count toward prefix-repay penalty.
    // Upstream TTL expiry / server-side rewrites are tracked separately.
    const prefixMutated =
      event.missReason === 'epoch_mask_repay' ||
      event.missReason === 'fold_repay';
    const ctxWin =
      pending?.contextWindowTokens ??
      this.sessionContextWindow.get(event.sessionId) ??
      this.config.contextWindowTokens;
    this.store.recordTurnMetric({
      sessionId: event.sessionId,
      requestSeq: event.requestSeq,
      agent: pending?.agent,
      model: pending?.model,
      originalTokens: pending?.originalTokens ?? 0,
      materializedTokens: pending?.materializedTokens ?? 0,
      calibratedTokens: pending?.calibratedTokens ?? 0,
      savedTokens: pending?.savedTokens ?? 0,
      compressibleTokens: pending?.compressibleTokens ?? 0,
      watermarkRatio: pending?.watermarkRatio ?? 0,
      inputTokens: event.inputTokens,
      cachedTokens: event.cachedTokens,
      outputTokens: event.outputTokens,
      prefixHash: event.prefixHash || pending?.prefixHash || 'init',
      prefixMutated,
      mutationReason: event.missReason,
      repayTokens: event.repayTokens,
      materializeMs: pending?.materializeMs ?? 0,
      synthesizedToolResults: pending?.synthesizedToolResults ?? 0,
      droppedOrphanToolResults: pending?.droppedOrphanToolResults ?? 0,
      retryCount: pending?.retryCount ?? 0,
      hostSummaryCount: pending?.hostSummaryCount ?? 0,
      redundantRereadCount: pending?.redundantRereadCount ?? 0,
      contextWindowTokens: ctxWin,
      createdAt: event.createdAt,
    });
    if (pending) {
      pending.retryCount = 0;
      pending.synthesizedToolResults = 0;
      pending.hostSummaryCount = 0;
      pending.redundantRereadCount = 0;
    }
  }

  recordRetry(sessionId: string, count = 1): void {
    if (!sessionId || count <= 0) return;
    const pending = this.pendingTurnContext.get(sessionId);
    if (pending) {
      pending.retryCount += count;
    } else {
      this.pendingTurnContext.set(sessionId, {
        originalTokens: 0,
        materializedTokens: 0,
        calibratedTokens: 0,
        savedTokens: 0,
        compressibleTokens: 0,
        watermarkRatio: 0,
        contextWindowTokens: this.sessionContextWindow.get(sessionId) ?? this.config.contextWindowTokens,
        materializeMs: 0,
        synthesizedToolResults: 0,
        droppedOrphanToolResults: 0,
        hostSummaryCount: 0,
        redundantRereadCount: 0,
        retryCount: count,
        prefixHash: 'init',
      });
    }
  }

  getMetricsReport(options?: MetricsReportOptions): MetricsReport {
    return computeMetricsReport(this.store, {
      cachedInputWeight: this.config.cachedInputWeight,
      nativeCompactionRatio: this.config.nativeCompactionRatio,
      nativeCompactionTailRatio: this.config.nativeCompactionTailRatio,
      ...options,
    });
  }

  /**
   * Register tool calls belonging to archived messages so subsequent un-restored identical
   * calls can be detected as suspected amnesia (`redundant_reread`).
   */
  private registerArchivedCalls(
    sessionId: string,
    messages: readonly CanonicalMessage[],
    archivedBySeq: ReadonlyMap<number, string>,
    archivedOriginalTokensAtCall?: number,
    archivedByCallId?: ReadonlyMap<string, string>,
  ): void {
    const tracker = this.getOrCreateMemoryTracker(sessionId);
    const callLookup = new Map<string, { name: string; argsJson: string; seq: number }>();
    for (const msg of messages) {
      for (const p of msg.parts) {
        if (p.type === 'tool_call' && p.callId) {
          callLookup.set(p.callId, { name: p.name, argsJson: p.argsJson, seq: msg.seq });
        }
      }
    }
    const registerSig = (name: string, argsJson: string, seq: number, refId: string): void => {
      const sig = computeToolCallSignature(name, argsJson);
      if (!sig) return;
      const prev = tracker.archivedSignatures.get(sig);
      if (!prev || seq > prev.archivedSeq) {
        tracker.archivedSignatures.set(sig, {
          sig,
          archivedSeq: seq,
          refId,
          filePath: extractSignatureFilePath(sig),
        });
      }
    };
    for (const msg of messages) {
      const seqRefId = archivedBySeq.get(msg.seq);
      if (seqRefId && archivedOriginalTokensAtCall !== undefined) {
        tracker.archivedOriginalTokens.set(seqRefId, archivedOriginalTokensAtCall);
      }
      for (const p of msg.parts) {
        if (p.type === 'tool_call' && p.callId) {
          const refId = archivedByCallId?.get(p.callId) ?? seqRefId;
          if (!refId) continue;
          if (archivedOriginalTokensAtCall !== undefined) {
            tracker.archivedOriginalTokens.set(refId, archivedOriginalTokensAtCall);
          }
          tracker.archivedCallIds.add(p.callId);
          registerSig(p.name, p.argsJson, msg.seq, refId);
        } else if (p.type === 'tool_result' && p.callId) {
          const refId = archivedByCallId?.get(p.callId) ?? seqRefId;
          if (!refId) continue;
          if (archivedOriginalTokensAtCall !== undefined) {
            tracker.archivedOriginalTokens.set(refId, archivedOriginalTokensAtCall);
          }
          tracker.archivedCallIds.add(p.callId);
          const call = callLookup.get(p.callId);
          if (call) {
            registerSig(call.name, call.argsJson, msg.seq, refId);
          }
        }
      }
    }
  }

  /**
   * Classify a recall (`ctx_restore` or hitting `ctx_search` reference) as either:
   * - `in_window`: host native window likely still held the original verbatim
   * - `rescued`: recovered past the host native compaction line or after a host_summary compaction
   */
  classifyRecall(
    sessionId: string,
    refId: string,
    messages: readonly CanonicalMessage[],
    recalledChars: number,
    recalledTokens: number,
    options?: { markRestored?: boolean },
  ): RecallClassification {
    const markRestored = options?.markRestored !== false;
    const tracker = this.getOrCreateMemoryTracker(sessionId);
    const contextWindowTokens = this.sessionContextWindow.get(sessionId) ?? this.config.contextWindowTokens;
    const nativeRatio = this.config.nativeCompactionRatio ?? 0.80;
    const tailRatio = this.config.nativeCompactionTailRatio ?? 0.25;

    let archivedSeq = 0;
    let archivedCallId: string | undefined;
    let archivedCreatedAt = 0;
    let archivedOrigTok = tracker.archivedOriginalTokens.get(refId) ?? 0;

    if (refId.startsWith('obs_')) {
      const obs = this.store.getObservation(sessionId, refId);
      if (obs) {
        archivedSeq = obs.msgSeq;
        archivedCallId = obs.callId;
        archivedCreatedAt = obs.createdAt;
      }
    } else if (refId.startsWith('blk_')) {
      const blk = this.store.getBlock(sessionId, refId);
      if (blk) {
        archivedSeq = blk.endSeq;
        archivedCreatedAt = blk.createdAt;
      }
    }

    // Calculate cumulative original tokens from the live message list (plus any archived obs/block deltas)
    const classified = messages.length > 0 ? this.classifyAndProtectMessages(sessionId, messages) : [];
    let currentOriginalTokens = Math.max(
      this.lastOriginalTokens.get(sessionId) ?? 0,
      estimateConversationTokens(classified),
    );

    if (classified.length > 0) {
      let running = 0;
      let prefixBeforeArchived = 0;
      let sawHostSummaryAfter = false;
      const truncatedReset = archivedSeq > 0 && classified.length < archivedSeq;
      const archivedAnchorPresent =
        archivedSeq > 0 &&
        classified.some((m) => {
          if (m.seq !== archivedSeq || m.kind === 'host_summary') return false;
          if (archivedCallId) {
            return m.parts.some((p) => p.type === 'tool_result' && p.callId === archivedCallId);
          }
          return true;
        });

      for (const m of classified) {
        const tok = m.tokenEstimate ?? estimateMessageTokens(m);
        running += tok;
        if (archivedSeq > 0 && m.seq <= archivedSeq) {
          prefixBeforeArchived = running;
        }
        if (
          archivedSeq > 0 &&
          m.kind === 'host_summary' &&
          (m.seq > archivedSeq || truncatedReset || (m.seq < archivedSeq && !archivedAnchorPresent))
        ) {
          sawHostSummaryAfter = true;
        }
      }
      if (running > currentOriginalTokens) currentOriginalTokens = running;
      if (archivedOrigTok === 0 && prefixBeforeArchived > 0 && !truncatedReset && archivedAnchorPresent) {
        archivedOrigTok = prefixBeforeArchived;
      }
      if (sawHostSummaryAfter) {
        if (markRestored) tracker.restoredIds.add(refId);
        return {
          id: refId,
          classification: 'rescued',
          reason:
            currentOriginalTokens >= contextWindowTokens * nativeRatio &&
            Math.max(0, currentOriginalTokens - archivedOrigTok) >= contextWindowTokens * tailRatio
              ? 'both'
              : 'crossed_host_summary',
          tokensBehindHead: Math.max(0, currentOriginalTokens - archivedOrigTok),
          currentOriginalTokens,
          archivedOriginalTokens: archivedOrigTok,
          contextWindowTokens,
          archivedSeq,
          recalledChars,
          recalledTokens,
          crossedHostSummary: true,
        };
      }
    }

    const crossedHostSummary =
      (archivedSeq > 0 && tracker.hostSummarySeqs.some((seq) => seq > archivedSeq)) ||
      (archivedCreatedAt > 0 && tracker.hostSummaryTimestamps.some((ts) => ts >= archivedCreatedAt));

    const tokensBehindHead = Math.max(0, currentOriginalTokens - archivedOrigTok);
    const thresholdTokens = contextWindowTokens * nativeRatio;
    const tailTokens = contextWindowTokens * tailRatio;
    const beyondThreshold =
      currentOriginalTokens >= thresholdTokens && tokensBehindHead >= tailTokens;

    let classification: 'rescued' | 'in_window' = 'in_window';
    let reason: RecallClassification['reason'] = 'in_window';
    if (beyondThreshold && crossedHostSummary) {
      classification = 'rescued';
      reason = 'both';
    } else if (beyondThreshold) {
      classification = 'rescued';
      reason = 'beyond_threshold';
    } else if (crossedHostSummary) {
      classification = 'rescued';
      reason = 'crossed_host_summary';
    }

    if (markRestored) {
      tracker.restoredIds.add(refId);
      if (
        classification === 'in_window' &&
        (refId.startsWith('obs_') || refId.startsWith('blk_')) &&
        classified.length > 0 &&
        (archivedSeq > 0 || archivedOrigTok > 0)
      ) {
        const maxSeq = classified[classified.length - 1]!.seq;
        const msgGapSinceArchive = archivedSeq > 0 ? Math.max(0, maxSeq - archivedSeq) : Number.POSITIVE_INFINITY;
        const isEarlyRestore =
          msgGapSinceArchive <= 16 || tokensBehindHead < contextWindowTokens * 0.25;
        if (isEarlyRestore) {
          tracker.earlyRestoreCount += 1;
          tracker.lastEarlyRestoreMsgSeq = maxSeq;
        }
      }
    }
    return {
      id: refId,
      classification,
      reason,
      tokensBehindHead,
      currentOriginalTokens,
      archivedOriginalTokens: archivedOrigTok,
      contextWindowTokens,
      archivedSeq,
      recalledChars,
      recalledTokens,
      crossedHostSummary,
    };
  }

  private detectMemorySignals(
    sessionId: string,
    classified: readonly CanonicalMessage[],
  ): { hostSummaryDelta: number; redundantRereadDelta: number } {
    const tracker = this.getOrCreateMemoryTracker(sessionId);
    let hostSummaryDelta = 0;
    let redundantRereadDelta = 0;

    for (const msg of classified) {
      if (msg.kind === 'host_summary') {
        const text = msg.parts
          .filter((p): p is Extract<typeof p, { type: 'text' }> => p.type === 'text')
          .map((p) => p.text)
          .join('\n')
          .slice(0, 2000);
        const key = createHash('sha256').update(`${msg.seq}:${text}`).digest('hex').slice(0, 16);
        if (!tracker.detectedHostSummaryKeys.has(key)) {
          tracker.detectedHostSummaryKeys.add(key);
          tracker.hostSummarySeqs.push(msg.seq);
          tracker.hostSummaryTimestamps.push(Date.now());
          hostSummaryDelta++;
          this.recordEvent(sessionId, {
            kind: 'host_summary_detected',
            itemsAffected: 1,
            detail: `seq=${msg.seq}`,
          });
        }
      }

      if (tracker.archivedSignatures.size === 0) continue;

      // First invalidate archived read entries for any file mutated in this message
      // when the read was archived strictly before this edit message.
      for (const p of msg.parts) {
        if (p.type !== 'tool_call') continue;
        const mutatedPaths = extractMutatedFilePaths(p.name, p.argsJson);
        if (mutatedPaths.length === 0) continue;
        const mutatedSet = new Set(mutatedPaths);
        for (const [sig, entry] of tracker.archivedSignatures) {
          if (entry.filePath && entry.archivedSeq < msg.seq && mutatedSet.has(entry.filePath)) {
            tracker.archivedSignatures.delete(sig);
          }
        }
      }

      if (tracker.archivedSignatures.size === 0) continue;
      for (const p of msg.parts) {
        if (p.type !== 'tool_call') continue;
        const callKey = p.callId || `seq:${msg.seq}:${p.name}:${p.argsJson.slice(0, 48)}`;
        if (tracker.archivedCallIds.has(callKey) || tracker.detectedRereadCallIds.has(callKey)) continue;
        const sig = computeToolCallSignature(p.name, p.argsJson);
        if (!sig) continue;
        const archived = tracker.archivedSignatures.get(sig);
        if (!archived) continue;
        if (msg.seq <= archived.archivedSeq) continue;
        if (tracker.restoredIds.has(archived.refId)) continue;
        tracker.detectedRereadCallIds.add(callKey);
        redundantRereadDelta++;
        this.recordEvent(sessionId, {
          kind: 'redundant_reread',
          itemsAffected: 1,
          detail: `${sig}|archived=${archived.refId}`,
        });
      }
    }

    return { hostSummaryDelta, redundantRereadDelta };
  }

  /**
   * Calibrate non-message prompt overhead (system instructions + tool declarations + tokenizer skew)
   * using real upstream billing totals, so watermark % and >=88% emergency archival stay accurate.
   */
  recordObservedPromptTokens(sessionId: string, totalPromptTokens: number): void {
    if (!Number.isFinite(totalPromptTokens) || totalPromptTokens < 2_000) return;
    const lastMat = this.lastMaterializedTokens.get(sessionId);
    if (lastMat === undefined) return;
    // Ignore tiny side-channel probes (e.g. title generation) that don't match the main conversation payload
    if (totalPromptTokens < lastMat * 0.7) return;
    const win = this.sessionContextWindow.get(sessionId) ?? this.config.contextWindowTokens;
    const rawOverhead = Math.max(0, totalPromptTokens - lastMat);
    const maxOverhead = Math.min(140_000, Math.floor(win * 0.35));
    this.sessionOverheadTokens.set(sessionId, Math.min(rawOverhead, maxOverhead));
  }

  getCalibratedOverhead(sessionId: string): number {
    return this.sessionOverheadTokens.get(sessionId) ?? 0;
  }

  resetSessionNudge(sessionId: string): void {
    this.sessionNudgeState.delete(sessionId);
  }

  recordEvent(sessionId: string, event: Omit<LoomEvent, 'sessionId' | 'createdAt'> & { createdAt?: number }): void {
    try {
      this.store.recordLoomEvent({
        sessionId,
        kind: event.kind,
        tokensBefore: event.tokensBefore,
        tokensSaved: event.tokensSaved,
        itemsAffected: event.itemsAffected,
        detail: event.detail,
        createdAt: event.createdAt ?? Date.now(),
      });
    } catch {
      // Never fail request processing on observability write errors
    }
  }

  getObservabilitySummary(options?: { sessionId?: string; sinceMs?: number }): LoomObservabilitySummary {
    return this.store.getObservabilitySummary(options);
  }

  private analyzeMessage(sessionId: string, seq: number, msg: CanonicalMessage) {
    const part = msg.parts.length === 1 ? msg.parts[0] : undefined;
    // Compound, attachment-bearing and preclassified messages go through the normal path.
    const text = part?.type === 'tool_result' && !part.images?.length ? part.content
      : part?.type === 'tool_call' ? part.argsJson
      : part?.type === 'reasoning' || (part?.type === 'text' && !part.rawVendor) ? part.text
      : undefined;
    if (!part || !text || text.length < 2_048 || text.length > MAX_ANALYSIS_CHARS || msg.kind || msg.tokenEstimate != null) {
      return { kind: msg.kind ?? classifyMessage(msg), tokens: msg.tokenEstimate ?? estimateMessageTokens(msg) };
    }
    const key = `${sessionId}:${seq}`;
    const name = 'name' in part ? part.name : undefined;
    const prev = this.messageAnalysis.get(key);
    if (prev && prev.role === msg.role && prev.type === part.type && prev.name === name && prev.text === text) {
      return prev;
    }
    const entry = {
      text, role: msg.role, type: part.type, name,
      kind: classifyMessage(msg), tokens: estimateMessageTokens(msg),
    };
    this.analysisChars += text.length - (prev?.text.length ?? 0);
    this.messageAnalysis.set(key, entry);
    while (this.analysisChars > MAX_ANALYSIS_CHARS) {
      const [oldest, removed] = this.messageAnalysis.entries().next().value!;
      this.analysisChars -= removed.text.length;
      this.messageAnalysis.delete(oldest);
    }
    return entry;
  }

  /**
   * Shared message classification + token estimation + latest-human-turn protection.
   * Used identically by `materialize()`, `fold()`, and `formatStatus()` so folding rules
   * always respect the exact same protected tail turn as materialization.
   */
  private classifyAndProtectMessages(sessionId: string, rawMessages: readonly CanonicalMessage[]): CanonicalMessage[] {
    let lastHumanIdx = -1;
    const classified: CanonicalMessage[] = rawMessages.map((msg, idx) => {
      const seq = msg.seq || idx + 1;
      const { kind, tokens } = this.analyzeMessage(sessionId, seq, msg);
      if (kind === 'human_intent') lastHumanIdx = idx;
      return {
        ...msg,
        seq,
        kind,
        tokenEstimate: tokens,
      };
    });

    if (lastHumanIdx >= 0) {
      classified[lastHumanIdx] = { ...classified[lastHumanIdx]!, protected: true };
    }

    return classified;
  }

  private exportRestoredPayload(
    id: string,
    payload: string,
    toFile: string,
  ): { text: string; isError?: boolean } {
    const dest = path.resolve(toFile);
    try {
      fs.mkdirSync(path.dirname(dest), { recursive: true });
      fs.writeFileSync(dest, payload, { encoding: 'utf8', flag: 'wx' });
      return { text: `Restored ${id} (${payload.length} chars) to ${dest}.` };
    } catch (err) {
      const code = (err as NodeJS.ErrnoException)?.code;
      if (code === 'EEXIST') {
        try {
          if (fs.statSync(dest).isDirectory()) {
            return {
              text: `Failed to export ${id} to "${dest}": target path is an existing directory.`,
              isError: true,
            };
          }
        } catch {
          // fall through to existing-file message
        }
        return {
          text: `Refused to overwrite existing file "${dest}". Specify a new file path to export ${id}.`,
          isError: true,
        };
      }
      const message = err instanceof Error ? err.message : String(err);
      return {
        text: `Failed to export ${id} to "${dest}": ${message}`,
        isError: true,
      };
    }
  }

  /**
   * Run the full deterministic context pipeline before sending a turn to an LLM:
   * 1. Classify messages (human_intent vs platform_envelope vs host_summary vs tool_observation)
   * 2. Detect memory signals
   * 3. Apply already-committed Tier-2 folded blocks
   * 4. Run Protocol Integrity Sanitizer (guarantees 0 orphan tool_calls / 0 400 errors)
   * 5. Run Tier-1 Cache-Aware Epoch Observation Masking
   * 6. Compute watermark status & prefix hash
   */
  materialize(
    sessionId: string,
    rawMessages: readonly CanonicalMessage[],
    options?: MaterializeOptions,
  ): MaterializeResult {
    const startMs = performance.now();
    const cpuStart = process.cpuUsage();
    const dryRun = Boolean(options?.dryRun);

    if (!dryRun) {
      this.store.ensureSession(sessionId, {
        agent: options?.agent,
        model: options?.model,
        workspace: options?.workspace,
      });
    }

    const sessionReady = performance.now();
    const cleanedOverride: Partial<ContextLoomConfig> = {};
    if (options?.configOverride) {
      for (const [key, value] of Object.entries(options.configOverride)) {
        if (value !== undefined) {
          (cleanedOverride as Record<string, unknown>)[key] = value;
        }
      }
    }

    const explicitWindow =
      options?.contextWindowOverride && options.contextWindowOverride > 0
        ? options.contextWindowOverride
        : cleanedOverride.contextWindowTokens && cleanedOverride.contextWindowTokens > 0
          ? cleanedOverride.contextWindowTokens
          : undefined;

    if (!dryRun && explicitWindow) {
      this.sessionContextWindow.set(sessionId, explicitWindow);
    }

    const prefixSensitive = isPrefixSensitiveReasoningModel(options?.model);
    const prefixDefaults: Partial<ContextLoomConfig> = prefixSensitive
      ? {
          ...(this.config.softWatermarkRatio === DEFAULT_CONFIG.softWatermarkRatio &&
          cleanedOverride.softWatermarkRatio === undefined
            ? { softWatermarkRatio: 0.72 }
            : {}),
          ...(this.config.nudgeCompressibleTokens === DEFAULT_CONFIG.nudgeCompressibleTokens &&
          cleanedOverride.nudgeCompressibleTokens === undefined
            ? { nudgeCompressibleTokens: 115_000 }
            : {}),
          ...(this.config.nudgeGrowthTokens === DEFAULT_CONFIG.nudgeGrowthTokens &&
          cleanedOverride.nudgeGrowthTokens === undefined
            ? { nudgeGrowthTokens: 70_000 }
            : {}),
        }
      : {};

    const effectiveWindow =
      explicitWindow ?? this.sessionContextWindow.get(sessionId) ?? this.config.contextWindowTokens;
    const effectiveConfig: ContextLoomConfig = {
      ...this.config,
      ...prefixDefaults,
      ...cleanedOverride,
      contextWindowTokens: effectiveWindow,
    };

    const tracker = dryRun ? this.sessionMemoryTrackers.get(sessionId) : this.getOrCreateMemoryTracker(sessionId);
    const last = tracker?.lastRequest;
    const model = options?.model ?? last?.model;
    const idleSec = last ? (Date.now() - last.createdAt) / 1000 : 0;
    const cold = !dryRun && !!last && last.model === model && (idleSec >= 30 || !!effectiveConfig.coldAfterSec) &&
      idleSec >= this.cache.lifetime(model ?? '', effectiveConfig.coldAfterSec).estimatedTtlSec;
    const cooling = (tracker?.cooling ?? 0) > 0;
    // A tool call after the eighth response still belongs to that turn.
    if (!dryRun && tracker) tracker.turn++;
    const epochCooling = !!tracker && tracker.turn <= tracker.deferPrunesThrough;

    const historyReady = performance.now();
    // 1. Classify + compute token estimates + protect the latest human turn
    const classified = this.classifyAndProtectMessages(sessionId, rawMessages);
    const originalTokens = estimateConversationTokens(classified);
    if (!dryRun) {
      this.lastOriginalTokens.set(sessionId, originalTokens);
    }

    // 1b. Track host compaction summaries & redundant rereads (amnesia signals)
    const memorySignals = dryRun
      ? { hostSummaryDelta: 0, redundantRereadDelta: 0 }
      : this.detectMemorySignals(sessionId, classified);

    const classifiedAt = performance.now();
    // 3. Substitute previously folded active blocks matching the current timeline
    let blocks = this.store.listBlocks(sessionId, { metadataOnly: true });
    const blocksRead = performance.now();
    const afterFold = applyFoldedBlocks(classified, blocks, {
      resolveBlock: (blockId) => this.store.getBlock(sessionId, blockId),
    });
    const foldedAt = performance.now();

    // 4. Sanitize protocol invariants (tool_call ↔ tool_result)
    const { messages: sanitized, report: sanitizer } = sanitizeProtocol(afterFold, {
      skipOrphanToolResultDrop: options?.skipOrphanToolResultDrop,
    });

    // 4b. First-Time Command Log Offload (strictly trailing outputs before first entering prefix;
    //     never mutates historical prefixes and never calls cache.markPrefixMutated).
    const currentBeforeOffload = estimateConversationTokens(sanitized);
    const { messages: afterOffload, result: firstTimeOffload } = applyFirstTimeCommandOffload(
      sessionId,
      sanitized,
      this.store,
      effectiveConfig,
      { dryRun },
    );
    if (!dryRun && firstTimeOffload.count > 0) {
      this.recordEvent(sessionId, {
        kind: 'first_time_offload',
        tokensBefore: currentBeforeOffload,
        tokensSaved: firstTimeOffload.tokensSaved,
        itemsAffected: firstTimeOffload.count,
        detail: firstTimeOffload.summaries.join('; '),
      });
    }

    // 5. Tier-1 Cache-Aware Epoch Observation Masking (calibrated with real upstream system/tools overhead)
    const overheadTokens = this.sessionOverheadTokens.get(sessionId) ?? 0;
    const currentBeforeMask = afterOffload === sanitized ? currentBeforeOffload : estimateConversationTokens(afterOffload);
    const offloadedAt = performance.now();
    let flushed = 0;
    const { messages: maskedOutputs, result: masking } = applyEpochObservationMasking(
      sessionId,
      afterOffload,
      this.store,
      effectiveConfig,
      {
        force: options?.forceMask, currentTotalTokens: currentBeforeMask + overheadTokens, dryRun, coldSweep: cold,
        flushPending: active => {
          if (dryRun || !tracker?.pendingPrunes.length) return false;
          const threshold = cold || options?.forceMask ? 0 : pruneThreshold(active, effectiveWindow, epochCooling);
          if (tracker.pendingPrunes.reduce((sum, p) => sum + (p.tokensSaved ?? 0), 0) < threshold) return false;
          flushed = this.flushPrunes(sessionId, classified, threshold);
          return flushed > 0;
        },
      },
    );

    // Some long agent loops exceed the budget in call arguments alone. Archive only complete
    // historical tool groups whose outputs are already offloaded, retaining their restore refs.
    let masked = maskedOutputs;
    const remaining = estimateConversationTokens(maskedOutputs) + overheadTokens;
    if (!dryRun && effectiveConfig.autoMaskMode !== 'manual' &&
        remaining > effectiveWindow * 0.85 &&
        (masking.triggered || remaining >= effectiveWindow * (effectiveConfig.emergencyWatermarkRatio ?? 0.88))) {
      const ranges: FoldRangeInput[] = [];
      let excess = remaining - effectiveWindow * 0.85;
      for (const group of computeAtomicGroups(maskedOutputs)) {
        if (excess <= 0 || group.endIdx >= maskedOutputs.length - 4) break;
        if (!group.hasToolCalls || group.endIdx === group.startIdx) continue;
        const slice = maskedOutputs.slice(group.startIdx, group.endIdx + 1);
        if (slice.some(m => m.protected || m.role === 'system' || m.kind === 'human_intent' ||
          m.parts.some(p => p.type !== 'tool_call' && p.type !== 'reasoning' &&
            !(p.type === 'tool_result' && p.maskedObsId)))) continue;
        const results = slice.flatMap(m => m.parts.flatMap(p =>
          p.type === 'tool_result' ? [`${p.name} ${p.maskedObsId}`] : []));
        if (results.length !== group.callIds.length) continue;
        const savings = estimateConversationTokens(slice) - 100;
        if (savings <= 0) continue;
        const prior = ranges.at(-1);
        if (prior && prior.endSeq + 1 === slice[0]!.seq) {
          prior.endSeq = slice.at(-1)!.seq;
          prior.summary += ', ' + results.join(', ');
        } else {
          ranges.push({
            startSeq: slice[0]!.seq, endSeq: slice.at(-1)!.seq,
            topic: 'Archived tool calls', summary: results.join(', '),
          });
        }
        excess -= savings;
      }
      if (ranges.length) {
        const batch = this.store.runInTransaction(() =>
          commitFoldBatch(sessionId, classified, ranges, this.store, effectiveConfig));
        if (batch.committed.length) {
          const committed = new Set(batch.committed.map(r => r.blockId));
          blocks = this.store.listBlocks(sessionId, { metadataOnly: true });
          masked = substituteBlocks(maskedOutputs, blocks.filter(b => committed.has(b.blockId)));
          this.cache.markPrefixMutated(sessionId, cold ? 'cold_cache_sweep' : 'epoch_mask_repay');
          this.recordEvent(sessionId, {
            kind: 'emergency_mask', tokensBefore: remaining, itemsAffected: batch.committed.length,
            tokensSaved: remaining - overheadTokens - estimateConversationTokens(masked), detail: 'archived tool groups',
          });
        }
      }
    }

    if (cold) {
      if (this.cache.hasPendingMutation(sessionId)) this.cache.markPrefixMutated(sessionId, 'cold_cache_sweep');
      this.recordEvent(sessionId, {
        kind: 'cold_cache_sweep', tokensBefore: currentBeforeMask + overheadTokens,
        tokensSaved: (masking.newlyTokensSaved ?? 0) + flushed,
        itemsAffected: masking.newlyMaskedCount, detail: `idle=${Math.floor(idleSec)}s`,
      });
    }
    if (!dryRun && (masking.triggered || flushed)) {
      this.cache.markPrefixMutated(sessionId, cold ? 'cold_cache_sweep' : 'epoch_mask_repay');
      if (masking.newlyMaskedCount) {
        const tracker = this.getOrCreateMemoryTracker(sessionId);
        const archivedBySeq = new Map<number, string>();
        for (const obs of this.store.listObservationMetas(sessionId)) {
          if (!tracker.archivedOriginalTokens.has(obs.obsId)) {
            archivedBySeq.set(obs.msgSeq, obs.obsId);
          }
        }
        if (archivedBySeq.size > 0) {
          this.registerArchivedCalls(sessionId, sanitized, archivedBySeq, originalTokens);
        }
        if (!cold) this.recordEvent(sessionId, {
          kind: 'emergency_mask',
          tokensBefore: currentBeforeMask + overheadTokens,
          tokensSaved: masking.newlyTokensSaved,
          itemsAffected: masking.newlyMaskedCount,
          detail: `mode=${effectiveConfig.autoMaskMode ?? 'emergency'}`,
        });
      }
    }

    const materializedTokens = estimateConversationTokens(masked);
    if (!dryRun) {
      this.lastMaterializedTokens.set(sessionId, materializedTokens);
    }
    const calibratedTokens = materializedTokens + overheadTokens;
    const watermarkRatio =
      effectiveConfig.contextWindowTokens > 0
        ? calibratedTokens / effectiveConfig.contextWindowTokens
        : 0;

    const maskedAt = performance.now();
    // 6. Dual-track structured cleanup nudge (mass-driven like billion-context + watermark-driven)
    const topPrunableAll = listTopPrunableOutputs(sessionId, masked, this.store, effectiveConfig, Infinity, 800, tracker?.pendingPrunes);
    const foldableSpans = findFoldableSpans(masked, { minTokens: 800 });
    const prunableTokens = topPrunableAll.reduce((sum, item) => sum + item.tokens, 0);
    const foldableTokens = foldableSpans.reduce((sum, span) => sum + span.tokens, 0);
    const refold = blocks.length >= 4 ? findRefoldableGroup(visibleBlocks(masked, blocks)) : undefined;
    const compressibleTokens = Math.max(foldableTokens, prunableTokens) + (refold?.tokens ?? 0);
    const hasTargets = topPrunableAll.length > 0 || foldableSpans.length > 0 || !!refold;

    const hasCustomNudgeMass =
      cleanedOverride.nudgeCompressibleTokens !== undefined ||
      prefixDefaults.nudgeCompressibleTokens !== undefined ||
      this.config.nudgeCompressibleTokens !== DEFAULT_CONFIG.nudgeCompressibleTokens;
    const nudgeMassThreshold = hasCustomNudgeMass
      ? (effectiveConfig.nudgeCompressibleTokens ?? 75_000)
      : Math.min(effectiveConfig.nudgeCompressibleTokens ?? 75_000, Math.max(40_000, Math.floor(effectiveWindow * 0.25)));
    const nudgeGrowthFloor =
      effectiveConfig.nudgeGrowthTokens ?? Math.max(25_000, Math.floor(nudgeMassThreshold * 0.45));

    let advisoryTier: 'mass' | 'soft' | 'hard' | undefined;
    const highWaterFold = watermarkRatio >= 0.72 && watermarkRatio < PRUNE_PRESSURE && foldableSpans.length > 0;
    const largeFold = foldableTokens >= 80_000;
    const cliff = foldableTokens >= 12_000 ? activePriceCliff(model, calibratedTokens) : undefined;
    const tierFold = cliff !== undefined && (largeFold || calibratedTokens - foldableTokens <= cliff);
    const coldFold = cold && largeFold;
    const promoteFold = watermarkRatio < PRUNE_PRESSURE &&
      (coldFold || (prunableTokens < 20_000 && (tierFold || (largeFold && watermarkRatio >= 0.55))));
    const preferFold = highWaterFold || promoteFold;
    if (!options?.suppressAdvisory &&
        (watermarkRatio >= PRUNE_PRESSURE || (!cooling && (!epochCooling || highWaterFold)))) {
      if (watermarkRatio >= effectiveConfig.hardWatermarkRatio) {
        advisoryTier = 'hard';
      } else if (promoteFold) {
        advisoryTier = 'mass';
      } else if (hasTargets && compressibleTokens >= nudgeMassThreshold && calibratedTokens >= nudgeMassThreshold) {
        advisoryTier = 'mass';
      } else if (hasTargets && watermarkRatio >= effectiveConfig.softWatermarkRatio &&
                 (compressibleTokens >= 12_000 || (refold && watermarkRatio >= 0.72))) {
        advisoryTier = 'soft';
      }
    }

    let advisory: string | undefined;
    if (advisoryTier) {
      let allowEmit = true;
      if (!dryRun) {
        const memTracker = this.sessionMemoryTrackers.get(sessionId);
        if (memTracker && memTracker.earlyRestoreCount > 0 && classified.length > 0) {
          const maxSeq = classified[classified.length - 1]!.seq;
          if (memTracker.lastEarlyRestoreMsgSeq > 0 && maxSeq - memTracker.lastEarlyRestoreMsgSeq >= 40) {
            memTracker.earlyRestoreCount = Math.max(0, memTracker.earlyRestoreCount - 1);
            memTracker.lastEarlyRestoreMsgSeq = maxSeq;
          }
        }
        const earlyRestoreCount = memTracker?.earlyRestoreCount ?? 0;
        const brakeMultiplier = earlyRestoreCount >= 4 ? 2.5 : earlyRestoreCount >= 2 ? 1.75 : 1.0;
        const effectiveGrowthFloor = Math.ceil(nudgeGrowthFloor * brakeMultiplier);

        const prev = this.sessionNudgeState.get(sessionId);
        // A stale prune reminder should not suppress the first actionable fold.
        const upgrade = promoteFold && prev && prev.unansweredCount > 0 && !prev.preferredFold;
        if (prev && !upgrade) {
          const msgGap = classified.length - prev.lastNudgeMsgCount;
          const tokenGrowth = calibratedTokens - prev.lastNudgeTokens;
          if (advisoryTier === 'hard') {
            const minGap = prev.unansweredCount >= 3 ? 16 : 8;
            if (msgGap < minGap) allowEmit = false;
          } else {
            // Self-heal backoff when repeated non-urgent nudges go unanswered or recent restores were premature
            if (prev.unansweredCount >= 4 && tokenGrowth < effectiveGrowthFloor * 2) {
              allowEmit = false;
            } else {
              const baseMinGap = prefixSensitive
                ? prev.unansweredCount >= 2
                  ? 26
                  : prev.unansweredCount >= 1
                    ? 22
                    : 16
                : prev.unansweredCount >= 2
                  ? 18
                  : prev.unansweredCount >= 1
                    ? 14
                    : 10;
              const minGap = Math.ceil(baseMinGap * brakeMultiplier);
              if (msgGap < minGap || tokenGrowth < effectiveGrowthFloor) {
                allowEmit = false;
              }
            }
          }
        }
        if (allowEmit) {
          this.sessionNudgeState.set(sessionId, {
            lastNudgeMsgCount: classified.length,
            lastNudgeTokens: calibratedTokens,
            preferredFold: preferFold,
            unansweredCount: (prev?.unansweredCount ?? 0) + 1,
          });
        }
      }

      if (allowEmit) {
        advisory = buildStructuredAdvisory({
          tier: advisoryTier,
          watermarkRatio,
          calibratedTokens,
          contextWindowTokens: effectiveConfig.contextWindowTokens,
          compressibleTokens,
          topPrunable: topPrunableAll,
          foldableSpans,
          preferFold,
          prefixSensitive,
        });
        if (refold) advisory += `\n${refold.hint}`;
        if (promoteFold) {
          const reason = coldFold ? 'Cold cache sweep complete. ' :
            tierFold ? `Above the ${formatTokenCount(cliff)} pricing tier threshold. ` : '';
          advisory = reason + `Up to ~${formatTokenCount(foldableTokens)} recoverable before summaries. ` + advisory;
        }
      } else {
        advisoryTier = undefined;
      }
    }

    const prefixHash = computePrefixHash(masked);
    const materializeMs = Number(Math.max(0, performance.now() - startMs).toFixed(2));
    if (!dryRun && materializeMs >= 1000) {
      const cpu = process.cpuUsage(cpuStart);
      this.recordEvent(sessionId, {
        kind: 'slow_materialize',
        detail: JSON.stringify({
          totalMs: materializeMs, processCpuMs: Math.round((cpu.user + cpu.system) / 1000),
          sessionWriteMs: Math.round(sessionReady - startMs), historyMs: Math.round(historyReady - sessionReady),
          classifyMs: Math.round(classifiedAt - historyReady), readBlocksMs: Math.round(blocksRead - classifiedAt),
          applyBlocksMs: Math.round(foldedAt - blocksRead), sanitizeAndOffloadMs: Math.round(offloadedAt - foldedAt),
          maskingMs: Math.round(maskedAt - offloadedAt), advisoryAndHashMs: Math.round(performance.now() - maskedAt),
        }),
      });
    }
    const tokensSaved = Math.max(0, originalTokens - materializedTokens);

    if (!dryRun) {
      const state = this.getOrCreateMemoryTracker(sessionId);
      if (cooling) state.cooling--;
      state.lastRequest = { createdAt: Date.now(), model };
      const prevPending = this.pendingTurnContext.get(sessionId);
      this.pendingTurnContext.set(sessionId, {
        agent: options?.agent ?? prevPending?.agent,
        model,
        originalTokens,
        materializedTokens,
        calibratedTokens,
        savedTokens: tokensSaved,
        compressibleTokens,
        watermarkRatio,
        contextWindowTokens: effectiveConfig.contextWindowTokens,
        materializeMs,
        synthesizedToolResults: (prevPending?.synthesizedToolResults ?? 0) + sanitizer.synthesizedCallIds.filter(id => {
          if (state.repairedCalls.has(id)) return false;
          state.repairedCalls.add(id);
          return true;
        }).length,
        droppedOrphanToolResults: sanitizer.droppedOrphanToolResults,
        hostSummaryCount: memorySignals.hostSummaryDelta,
        redundantRereadCount: memorySignals.redundantRereadDelta,
        retryCount: prevPending?.retryCount ?? 0,
        prefixHash,
      });
    }

    return {
      messages: masked,
      sanitizer,
      masking,
      originalTokens,
      materializedTokens,
      calibratedTokens,
      compressibleTokens,
      tokensSaved,
      watermarkRatio,
      advisory,
      advisoryTier,
      prefixHash,
      materializeMs,
      firstTimeOffloadCount: firstTimeOffload.count,
      firstTimeOffloadTokensSaved: firstTimeOffload.tokensSaved,
    };
  }

  fold(sessionId: string, messages: readonly CanonicalMessage[], ranges: readonly FoldRangeInput[]): FoldBatchResult {
    const classified = this.classifyAndProtectMessages(sessionId, messages);
    const origAtArchive = Math.max(
      this.lastOriginalTokens.get(sessionId) ?? 0,
      estimateConversationTokens(classified),
    );
    const res = commitFoldBatch(sessionId, classified, ranges, this.store, this.config);
    if (res.committed.length > 0) {
      const archivedBySeq = new Map<number, string>();
      for (const c of res.committed) {
        if (!c.blockId) continue;
        for (const m of classified) {
          if (m.seq >= c.startSeq && m.seq <= c.endSeq) {
            archivedBySeq.set(m.seq, c.blockId);
          }
        }
      }
      this.registerArchivedCalls(sessionId, classified, archivedBySeq, origAtArchive);
      // The block already archives these outputs, including any snapped tool pairs.
      const tracker = this.getOrCreateMemoryTracker(sessionId);
      tracker.pendingPrunes = tracker.pendingPrunes.filter(p => !archivedBySeq.has(p.seq));
      this.flushPrunes(sessionId, classified);
      this.cache.markPrefixMutated(sessionId, 'fold_repay');
      const postTokens =
        Math.max(0, (this.lastMaterializedTokens.get(sessionId) ?? estimateConversationTokens(classified)) - res.totalTokensSaved) +
        this.getCalibratedOverhead(sessionId);
      this.sessionNudgeState.set(sessionId, {
        lastNudgeMsgCount: classified.length,
        lastNudgeTokens: postTokens,
        unansweredCount: 0,
      });
    }
    return res;
  }

  prune(sessionId: string, messages: readonly CanonicalMessage[], req: PruneRequest): PruneResult {
    this.store.ensureSession(sessionId);
    const classified = this.classifyAndProtectMessages(sessionId, messages);
    const origAtArchive = Math.max(
      this.lastOriginalTokens.get(sessionId) ?? 0,
      estimateConversationTokens(classified),
    );
    const tracker = this.getOrCreateMemoryTracker(sessionId);
    const active = (this.lastMaterializedTokens.get(sessionId) ?? 0) + this.getCalibratedOverhead(sessionId);
    const window = this.sessionContextWindow.get(sessionId) ?? this.config.contextWindowTokens;
    const epochCooling = tracker.turn <= tracker.deferPrunesThrough;
    const defer = epochCooling || ((tracker.lastRequest?.model || this.cache.hasUsage(sessionId)) &&
      !this.cache.hasPendingMutation(sessionId));
    const res = pruneObservations(sessionId, classified, req, this.store, this.config, {
      pending: tracker.pendingPrunes,
      deferBelow: defer ? pruneThreshold(active, window, epochCooling) : 0,
    });
    tracker.pendingPrunes = res.queued ?? [];
    this.trackPrunes(sessionId, classified, origAtArchive, res);
    if (res.pruned.length) this.cache.markPrefixMutated(sessionId, 'epoch_mask_repay');
    return res;
  }

  private flushPrunes(sessionId: string, classified: readonly CanonicalMessage[], deferBelow = 0): number {
    const tracker = this.getOrCreateMemoryTracker(sessionId);
    if (!tracker.pendingPrunes.length) return 0;
    const res = pruneObservations(sessionId, classified, {}, this.store, this.config, { pending: tracker.pendingPrunes, deferBelow });
    tracker.pendingPrunes = res.queued ?? [];
    this.trackPrunes(sessionId, classified, this.lastOriginalTokens.get(sessionId) ?? 0, res);
    if (res.pruned.length) this.recordEvent(sessionId, {
      kind: 'pending_prune_flush', tokensSaved: res.totalTokensSaved, itemsAffected: res.pruned.length,
    });
    return res.totalTokensSaved;
  }

  private trackPrunes(sessionId: string, classified: readonly CanonicalMessage[], origAtArchive: number, res: PruneResult): void {
    if (res.pruned.length > 0) {
      const archivedBySeq = new Map<number, string>();
      const archivedByCallId = new Map<string, string>();
      for (const p of res.pruned) {
        if (!p.obsId) continue;
        if (p.callId) {
          archivedByCallId.set(p.callId, p.obsId);
        } else {
          archivedBySeq.set(p.seq, p.obsId);
        }
      }
      this.registerArchivedCalls(sessionId, classified, archivedBySeq, origAtArchive, archivedByCallId);
      const postTokens =
        Math.max(0, (this.lastMaterializedTokens.get(sessionId) ?? estimateConversationTokens(classified)) - res.totalTokensSaved) +
        this.getCalibratedOverhead(sessionId);
      this.sessionNudgeState.set(sessionId, {
        lastNudgeMsgCount: classified.length,
        lastNudgeTokens: postTokens,
        unansweredCount: 0,
      });
    }
  }

  formatCacheLifetime(sessionId: string): string {
    const state = this.sessionMemoryTrackers.get(sessionId);
    const model = (state?.lastRequest ?? this.store.getLastRequest(sessionId))?.model ?? '';
    const ttl = this.cache.lifetime(model, this.config.coldAfterSec);
    return `- Cache TTL (${model || 'unknown'}): ${ttl.estimatedTtlSec}s (${ttl.source}, ${ttl.samples} samples), pending=${state?.pendingPrunes.length ?? 0}`;
  }

  search(sessionId: string, query: string, limit = 8): SearchHit[] {
    return this.store.search(sessionId, query, limit);
  }

  private sliceOrFilterRestored(
    id: string,
    payload: string,
    maxChars: number,
    options?: { offset?: number; query?: string; blobPath?: string },
  ): { text: string; isError?: boolean } {
    if (options?.query && options.query.trim()) {
      const needle = options.query.trim();
      const lines = payload.split(/\r?\n/);
      let re: RegExp | null = null;
      try {
        re = new RegExp(needle, 'i');
      } catch {
        re = null;
      }
      const lower = needle.toLowerCase();
      const matchIndices: number[] = [];
      for (let i = 0; i < lines.length; i++) {
        const line = lines[i]!;
        if (re ? re.test(line) : line.toLowerCase().includes(lower)) {
          matchIndices.push(i);
        }
      }
      if (matchIndices.length === 0) {
        return { text: `No lines matching "${needle}" inside ${id} (${payload.length} chars).` };
      }
      const matchSet = new Set(matchIndices);
      const included = new Set<number>();
      for (const idx of matchIndices) {
        for (let k = Math.max(0, idx - 2); k <= Math.min(lines.length - 1, idx + 2); k++) {
          included.add(k);
        }
      }
      const sorted = [...included].sort((a, b) => a - b);
      const out: string[] = [`# Filtered restore ${id} (query="${needle}", ${matchIndices.length} matching line(s))`];
      let prev = -2;
      for (const idx of sorted) {
        if (idx > prev + 1 && prev >= 0) out.push('...');
        const rawLine = lines[idx]!;
        const displayLine =
          !matchSet.has(idx) && rawLine.length > 400
            ? `${rawLine.slice(0, 400)} … [context line truncated: ${rawLine.length} chars]`
            : rawLine;
        out.push(`${idx + 1}: ${displayLine}`);
        prev = idx;
      }
      const filtered = out.join('\n');
      return {
        text:
          filtered.length > maxChars
            ? `${filtered.slice(0, maxChars)}\n\n[Filtered output truncated at ${maxChars} of ${filtered.length} chars]`
            : filtered,
      };
    }

    const offset = Math.max(0, Math.floor(options?.offset ?? 0));
    if (offset >= payload.length) {
      return { text: `[Offset ${offset} is past end of ${id} (${payload.length} chars).]` };
    }
    const slice = payload.slice(offset, offset + maxChars);
    const endPos = offset + slice.length;
    if (endPos < payload.length) {
      return {
        text: `${slice}\n\n[Showing chars ${offset}-${endPos} of ${payload.length}; pass offset=${endPos}, query="<keyword>", or toFile="<path>"${options?.blobPath ? ` (or read ${options.blobPath})` : ''} for more.]`,
      };
    }
    return { text: slice };
  }

  restore(
    sessionId: string,
    id: string,
    options?: { maxChars?: number; offset?: number; query?: string; toFile?: string },
  ): { text: string; isError?: boolean } {
    const maxChars = options?.maxChars ?? 24_000;

    if (id.startsWith('obs_')) {
      const obs = this.store.getObservation(sessionId, id);
      if (!obs) return { text: `Observation "${id}" not found in session archive.`, isError: true };

      let full = obs.contentText;
      let missingBlobWarning = '';
      if (obs.blobPath) {
        const buf = this.store.readBlob(obs.blobPath);
        if (buf) {
          full = buf.toString('utf8');
        } else {
          missingBlobWarning =
            '[Warning: archived blob file missing on disk; returning truncated inline preview.]\n\n';
        }
      }

      const finalPayload = missingBlobWarning ? `${missingBlobWarning}${full}` : full;

      if (options?.toFile) {
        return this.exportRestoredPayload(id, finalPayload, options.toFile);
      }

      return this.sliceOrFilterRestored(id, finalPayload, maxChars, {
        offset: options?.offset,
        query: options?.query,
        blobPath: obs.blobPath,
      });
    }

    if (id.startsWith('blk_')) {
      const blk = this.store.getBlock(sessionId, id);
      if (!blk) return { text: `Folded block "${id}" not found in session archive.`, isError: true };

      let summaryText = blk.summaryMarkdown;
      let spillMissingWarning = '';
      if (blk.spillFilePath) {
        const spilled = this.store.readBlob(blk.spillFilePath);
        if (spilled) {
          summaryText = spilled.toString('utf8');
        } else {
          spillMissingWarning =
            '[Warning: spilled summary file missing on disk; returning truncated inline summary.]';
        }
      }

      const readableOriginals = renderFoldedMessagesReadable(blk.originalMessagesJson);
      const sections = [
        `# Block ${blk.blockId} (seq ${blk.startSeq}-${blk.endSeq}): ${blk.topic}`,
        ...(spillMissingWarning ? [spillMissingWarning] : []),
        summaryText,
        '--- ARCHIVED MESSAGES ---',
        readableOriginals,
      ];
      const payload = sections.join('\n\n');

      if (options?.toFile) {
        return this.exportRestoredPayload(id, payload, options.toFile);
      }

      return this.sliceOrFilterRestored(id, payload, maxChars, {
        offset: options?.offset,
        query: options?.query,
      });
    }

    return { text: `Unrecognized ID "${id}". Expected obs_... or blk_....`, isError: true };
  }

  /**
   * Build an emergency local compaction summary when a host (e.g. Pi `session_before_compact`)
   * requires a checkpoint with links to archived content.
   */
  buildAnchoredCompactionSummary(sessionId: string, messages: readonly CanonicalMessage[]): string {
    const blocks = this.store.listBlocks(sessionId, { metadataOnly: true });
    const observations = this.store.listObservationMetas(sessionId);

    const lines: string[] = [
      '# ContextLoom Anchored Session Checkpoint',
      `Messages archived: ${messages.length} | Folded blocks: ${blocks.length} | Masked observations: ${observations.length}`,
      '',
    ];

    if (blocks.length > 0) {
      lines.push('## Completed Folded Spans');
      for (const b of blocks.slice(-12)) {
        lines.push(`- **${b.blockId}** (seq ${b.startSeq}-${b.endSeq}, ${b.topic}): ${b.summaryMarkdown.split('\n')[0]}`);
      }
      lines.push('');
    }

    lines.push(
      'All original tool outputs and folded spans remain verbatim in the local SQLite FTS5 archive; call `ctx_search` or `ctx_restore` if exact lines are needed.',
    );

    return lines.join('\n');
  }

  formatStatus(sessionId: string, messages: readonly CanonicalMessage[], verbose = false): string {
    const effectiveWindow = this.sessionContextWindow.get(sessionId) ?? this.config.contextWindowTokens;
    const mat = this.materialize(sessionId, messages, { contextWindowOverride: effectiveWindow, dryRun: true });
    const allBlocks = this.store.listBlocks(sessionId, { includeInactive: true, metadataOnly: true });
    const matchingBlocks = visibleBlocks(mat.messages, allBlocks);
    const historicalArchiveCount = allBlocks.length - matchingBlocks.length;
    const obs = this.store.listObservationMetas(sessionId);
    const cacheSum = this.cache.getSummary(sessionId);
    const obsSum = this.getObservabilitySummary({ sessionId });
    const overhead = this.getCalibratedOverhead(sessionId);

    const tiers = new Map<number, number>();
    let summaryTokens = 0;
    for (const b of matchingBlocks) {
      tiers.set(b.tier, (tiers.get(b.tier) ?? 0) + 1);
      summaryTokens += b.summaryTokens;
    }
    const distribution = [...tiers].sort(([a], [b]) => a - b).map(([tier, count]) => `T${tier}: ${count}`);
    const blockSummaryCount = matchingBlocks.length
      ? `${matchingBlocks.length} (${distribution.join(', ')}, ~${formatTokenCount(summaryTokens)} summaries)`
      : historicalArchiveCount ? `0 active (+${historicalArchiveCount} historical archive)` : '0';

    const overheadNote = overhead > 0 ? ` (msgs ${formatTokenCount(mat.materializedTokens)} + sys/tools ~${formatTokenCount(overhead)})` : '';
    const lines: string[] = [
      `ContextLoom Status (session=${sessionId}, backend=${this.store.backend}, mode=${this.config.autoMaskMode ?? 'emergency'})`,
      `- Active tokens: ${formatTokenCount(mat.calibratedTokens)} / ${formatTokenCount(effectiveWindow)} (${(mat.watermarkRatio * 100).toFixed(1)}%)${overheadNote}`,
      `- Raw msg tokens: ${formatTokenCount(mat.originalTokens)} | Compressible: ~${formatTokenCount(mat.compressibleTokens)} | Saved: ${formatTokenCount(mat.tokensSaved)}`,
      `- Archived observations: ${obs.length} | Folded blocks: ${blockSummaryCount}`,
      this.formatCacheLifetime(sessionId),
      `- Prompt cache: ${(cacheSum.hitRate * 100).toFixed(1)}% hit (${cacheSum.totalRequests} reqs)`,
    ];

    if (verbose) {
      lines.push(
        `- Cache tokens: cached=${formatTokenCount(cacheSum.totalCachedTokens)}, uncached_in=${formatTokenCount(cacheSum.totalInputTokens)}, out=${formatTokenCount(cacheSum.totalOutputTokens)}`,
        `- Cache repay: epoch masking=${formatTokenCount(cacheSum.epochMaskRepayTokens)} tok, folding=${formatTokenCount(cacheSum.foldRepayTokens)} tok | Upstream TTL/rewrite misses: ${cacheSum.upstreamMissCount}`,
      );
    }

    if (obsSum.nudgesInjected > 0 || obsSum.pruneCalls > 0 || obsSum.foldCalls > 0 || obsSum.emergencyMasks > 0) {
      lines.push(
        `- Cleanup telemetry: nudges=${obsSum.nudgesInjected} (harvest ${(obsSum.harvestRate * 100).toFixed(0)}%) | ctx_prune=${obsSum.pruneCalls} (-${formatTokenCount(obsSum.totalTokensSavedByPrune)}) | ctx_fold=${obsSum.foldCalls} (-${formatTokenCount(obsSum.totalTokensSavedByFold)}) | emergency=${obsSum.emergencyMasks}`,
      );
    }

    if (mat.advisory) {
      lines.push(`- Advisory: ${mat.advisory.split('\n')[0]}`);
    }

    const topPrunable = listTopPrunableOutputs(
      sessionId,
      mat.messages,
      this.store,
      this.config,
      verbose ? 15 : 8,
      verbose ? 400 : 800,
      this.sessionMemoryTrackers.get(sessionId)?.pendingPrunes,
    );
    if (topPrunable.length > 0) {
      lines.push('\nPrunable Heavy Tool Outputs (prefer ctx_prune — pass refs like "7#2", callIds, seqs, or items=[{ref, note}]):');
      for (const p of topPrunable) {
        lines.push(
          `  ref ${p.ref} [${p.noiseTag}] | ${p.toolName}${p.target ? ` (${p.target})` : ''}${p.isError ? ' [ERR]' : ''}: ~${formatTokenCount(p.tokens)} tok`,
        );
      }
    }

    const foldable = findFoldableSpans(mat.messages, { minTokens: verbose ? 0 : 800 });
    if (foldable.length > 0) {
      lines.push('\nFoldable Spans (ctx_fold — use only for thoroughly finished old sub-tasks even under pressure):');
      lines.push(...formatFoldBatch(foldable));
    }

    const refold = findRefoldableGroup(matchingBlocks);
    if (refold) lines.push(`\n${refold.hint}`);
    if (matchingBlocks.length > 0) {
      lines.push('\nCommitted Folded Blocks:');
      for (const b of matchingBlocks.slice(-10)) {
        lines.push(`  ${b.blockId} (seq ${b.startSeq}-${b.endSeq}): ${b.topic} [saved ~${formatTokenCount(Math.max(0, b.originalTokens - b.summaryTokens))}]`);
      }
    }
    if (historicalArchiveCount > 0) {
      lines.push(
        `\nHistorical Archived Blocks: ${historicalArchiveCount} (inactive or from prior timeline; queryable via ctx_search / ctx_restore)`,
      );
    }

    return lines.join('\n');
  }
}

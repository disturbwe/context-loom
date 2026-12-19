import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { performance } from 'node:perf_hooks';
import { CacheTracker, computePrefixHash } from './cache_tracker.js';
import { classifyMessage } from './classifier.js';
import {
  applyFoldedBlocks,
  commitFoldBatch,
  doesBlockMatchTimeline,
  renderFoldedMessagesReadable,
} from './folder.js';
import { AnchoredLedger } from './ledger.js';
import {
  applyEpochObservationMasking,
  applyFirstTimeCommandOffload,
  listTopPrunableOutputs,
  pruneObservations,
} from './masker.js';
import { isPrefixSensitiveReasoningModel } from './pricing.js';
import {
  computeMetricsReport,
  computeToolCallSignature,
  extractMutatedFilePaths,
  extractSignatureFilePath,
  extractSignatureFromSummaryLine,
} from './metrics.js';
import { sanitizeProtocol, snapRangeToAtomicBounds } from './sanitizer.js';
import type { LoomStore } from './store.js';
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
  type LoomEvent,
  type LoomObservabilitySummary,
  type MaterializeOptions,
  type MaterializeResult,
  type MetricsReport,
  type MetricsReportOptions,
  type PrunableOutputMeta,
  type PruneRequest,
  type PruneResult,
  type RecallClassification,
  type SearchHit,
} from './types.js';

interface SessionNudgeState {
  lastNudgeMsgCount: number;
  lastNudgeTokens: number;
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

function buildStructuredAdvisory(params: {
  tier: 'mass' | 'soft' | 'hard';
  watermarkRatio: number;
  calibratedTokens: number;
  contextWindowTokens: number;
  compressibleTokens: number;
  topPrunable: readonly PrunableOutputMeta[];
  foldableSpans: readonly FoldableSpan[];
  prefixSensitive?: boolean;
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
  } = params;
  const pct = (watermarkRatio * 100).toFixed(0);
  const header =
    tier === 'hard'
      ? `URGENT Cleanup Required — Context is at ${pct}% (${formatTokenCount(calibratedTokens)} / ${formatTokenCount(contextWindowTokens)}; ~${formatTokenCount(compressibleTokens)} compressible). Offload consumed outputs with ctx_prune first (or fold thoroughly finished spans with ctx_fold) NOW before hitting >=88% emergency archival / host compaction.`
      : `Cleanup Recommended — Context is at ${pct}% (${formatTokenCount(calibratedTokens)} / ${formatTokenCount(contextWindowTokens)}; ~${formatTokenCount(compressibleTokens)} compressible). Prefer ctx_prune first (extract a 1-line note or discard stale/noisy outputs) to keep your reasoning intact; reserve ctx_fold for thoroughly finished old sub-tasks or high-watermark / tier-cliff pressure. Everything archived stays verbatim in SQLite (ctx_search / ctx_restore).`;

  const lines: string[] = [header];

  if (topPrunable.length > 0) {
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
      '\n2) Optional — Foldable completed spans (ctx_fold ONLY for thoroughly finished old sub-tasks or near high watermark / tier cliff; keep reasoning intact for active work):',
    );
    const shown = foldableSpans.slice(0, 6);
    for (const s of shown) {
      lines.push(
        `  - seq ${s.startSeq}-${s.endSeq} (~${formatTokenCount(s.tokens)}, ${s.toolObsCount} tool obs): ${s.preview}`,
      );
    }
    const first = shown[0]!;
    lines.push(
      `  Example: ctx_fold({ content: "${first.startSeq}-${first.endSeq} <topic>\\n<self-contained summary with exact paths, symbols, decisions>" })`,
    );
  }

  lines.push(
    '\nSkip anything actively needed for the current step; [stale] copies and [log] outputs are safest to prune first, and guidance/rules files (AGENTS.md, SOUL.md, MEMORY.md, SKILL.md) are automatically exempt from bulk prune.',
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
  readonly ledger: AnchoredLedger;
  readonly cache: CacheTracker;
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
    this.ledger = new AnchoredLedger(store);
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
    const classified = messages.length > 0 ? this.classifyAndProtectMessages(messages) : [];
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

  /**
   * Shared message classification + token estimation + latest-human-turn protection.
   * Used identically by `materialize()`, `fold()`, and `formatStatus()` so folding rules
   * always respect the exact same protected tail turn as materialization.
   */
  private classifyAndProtectMessages(rawMessages: readonly CanonicalMessage[]): CanonicalMessage[] {
    let lastHumanIdx = -1;
    const classified: CanonicalMessage[] = rawMessages.map((msg, idx) => {
      const kind = msg.kind ?? classifyMessage(msg);
      if (kind === 'human_intent') lastHumanIdx = idx;
      return {
        ...msg,
        seq: msg.seq || idx + 1,
        kind,
        tokenEstimate: msg.tokenEstimate ?? estimateMessageTokens(msg),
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
   * 2. Ingest genuine human intents into the bounded Anchored Ledger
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
    const dryRun = Boolean(options?.dryRun);

    if (!dryRun) {
      this.store.ensureSession(sessionId, {
        agent: options?.agent,
        model: options?.model,
        workspace: options?.workspace,
      });
    }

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

    // 1. Classify + compute token estimates + protect the latest human turn
    const classified = this.classifyAndProtectMessages(rawMessages);
    const originalTokens = estimateConversationTokens(classified);
    if (!dryRun) {
      this.lastOriginalTokens.set(sessionId, originalTokens);
    }

    // 1b. Track host compaction summaries & redundant rereads (amnesia signals)
    const memorySignals = dryRun
      ? { hostSummaryDelta: 0, redundantRereadDelta: 0 }
      : this.detectMemorySignals(sessionId, classified);

    // 2. Track real human intents into the bounded Anchored Ledger (ignoring envelopes & host summaries)
    if (!dryRun && effectiveConfig.autoTrackObjectives) {
      this.ledger.ingestMessages(sessionId, classified);
    }

    // 3. Substitute previously folded active blocks matching the current timeline
    const blocks = this.store.listBlocks(sessionId);
    const afterFold = applyFoldedBlocks(classified, blocks);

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
    const currentBeforeMask = estimateConversationTokens(afterOffload);
    const { messages: masked, result: masking } = applyEpochObservationMasking(
      sessionId,
      afterOffload,
      this.store,
      effectiveConfig,
      { force: options?.forceMask, currentTotalTokens: currentBeforeMask + overheadTokens, dryRun },
    );

    if (!dryRun && masking.triggered) {
      this.cache.markPrefixMutated(sessionId, 'epoch_mask_repay');
      if (masking.maskedCount > 0) {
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
        this.recordEvent(sessionId, {
          kind: 'emergency_mask',
          tokensBefore: currentBeforeMask + overheadTokens,
          tokensSaved: masking.tokensSaved,
          itemsAffected: masking.maskedCount,
          detail: `mode=${effectiveConfig.autoMaskMode ?? 'emergency'}`,
        });
      }
    }

    // Re-sanitize if anything mutated (defensive zero-cost guarantee)
    const materializedTokens = estimateConversationTokens(masked);
    if (!dryRun) {
      this.lastMaterializedTokens.set(sessionId, materializedTokens);
    }
    const calibratedTokens = materializedTokens + overheadTokens;
    const watermarkRatio =
      effectiveConfig.contextWindowTokens > 0
        ? calibratedTokens / effectiveConfig.contextWindowTokens
        : 0;

    // 6. Dual-track structured cleanup nudge (mass-driven like billion-context + watermark-driven)
    const topPrunableAll = listTopPrunableOutputs(sessionId, masked, this.store, effectiveConfig, 20, 800);
    const foldableSpans = findFoldableSpans(masked, { minTokens: 800 });
    const prunableTokens = topPrunableAll.reduce((sum, item) => sum + item.tokens, 0);
    const foldableTokens = foldableSpans.reduce((sum, span) => sum + span.tokens, 0);
    const compressibleTokens = Math.max(foldableTokens, prunableTokens);
    const hasTargets = topPrunableAll.length > 0 || foldableSpans.length > 0;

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
    if (!options?.suppressAdvisory) {
      if (watermarkRatio >= effectiveConfig.hardWatermarkRatio) {
        advisoryTier = 'hard';
      } else if (hasTargets && compressibleTokens >= nudgeMassThreshold && calibratedTokens >= nudgeMassThreshold) {
        advisoryTier = 'mass';
      } else if (hasTargets && watermarkRatio >= effectiveConfig.softWatermarkRatio && compressibleTokens >= 12_000) {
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
        if (prev) {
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
          prefixSensitive,
        });
      } else {
        advisoryTier = undefined;
      }
    }

    const prefixHash = computePrefixHash(masked);
    const materializeMs = Number(Math.max(0, performance.now() - startMs).toFixed(2));
    const tokensSaved = Math.max(0, originalTokens - materializedTokens);

    if (!dryRun) {
      const prevPending = this.pendingTurnContext.get(sessionId);
      this.pendingTurnContext.set(sessionId, {
        agent: options?.agent ?? prevPending?.agent,
        model: options?.model ?? prevPending?.model,
        originalTokens,
        materializedTokens,
        calibratedTokens,
        savedTokens: tokensSaved,
        compressibleTokens,
        watermarkRatio,
        contextWindowTokens: effectiveConfig.contextWindowTokens,
        materializeMs,
        synthesizedToolResults: sanitizer.synthesizedToolResults,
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
    const classified = this.classifyAndProtectMessages(messages);
    const origAtArchive = Math.max(
      this.lastOriginalTokens.get(sessionId) ?? 0,
      estimateConversationTokens(classified),
    );
    const res = commitFoldBatch(sessionId, classified, ranges, this.store, this.ledger, this.config);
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
    const classified = this.classifyAndProtectMessages(messages);
    const origAtArchive = Math.max(
      this.lastOriginalTokens.get(sessionId) ?? 0,
      estimateConversationTokens(classified),
    );
    const res = pruneObservations(sessionId, classified, req, this.store, this.config);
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
      this.cache.markPrefixMutated(sessionId, 'epoch_mask_repay');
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
   * requires an anchored summary without losing objectives, files, or decisions.
   */
  buildAnchoredCompactionSummary(sessionId: string, messages: readonly CanonicalMessage[]): string {
    const ledgerView = this.ledger.renderActiveSummary(sessionId, this.config.maxActiveLedgerEntries);
    const blocks = this.store.listBlocks(sessionId);
    const observations = this.store.listObservations(sessionId);

    const lines: string[] = [
      '# ContextLoom Anchored Session Checkpoint',
      `Messages archived: ${messages.length} | Folded blocks: ${blocks.length} | Masked observations: ${observations.length}`,
      '',
    ];

    if (ledgerView) {
      lines.push(ledgerView, '');
    }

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
    const classified = this.classifyAndProtectMessages(messages);
    const allBlocks = this.store.listBlocks(sessionId, { includeInactive: true });
    const matchingBlocks = allBlocks.filter((b) => b.active !== false && doesBlockMatchTimeline(classified, b));
    const historicalArchiveCount = allBlocks.length - matchingBlocks.length;
    const obs = this.store.listObservationMetas(sessionId);
    const openObjs = this.ledger.list(sessionId, { kind: 'objective', status: 'open' });
    const cacheSum = this.cache.getSummary(sessionId);
    const obsSum = this.getObservabilitySummary({ sessionId });
    const overhead = this.getCalibratedOverhead(sessionId);

    const blockSummaryCount =
      historicalArchiveCount > 0
        ? `${matchingBlocks.length} active (+${historicalArchiveCount} historical archive)`
        : String(matchingBlocks.length);

    const overheadNote = overhead > 0 ? ` (msgs ${formatTokenCount(mat.materializedTokens)} + sys/tools ~${formatTokenCount(overhead)})` : '';
    const lines: string[] = [
      `ContextLoom Status (session=${sessionId}, backend=${this.store.backend}, mode=${this.config.autoMaskMode ?? 'emergency'})`,
      `- Active tokens: ${formatTokenCount(mat.calibratedTokens)} / ${formatTokenCount(effectiveWindow)} (${(mat.watermarkRatio * 100).toFixed(1)}%)${overheadNote}`,
      `- Raw msg tokens: ${formatTokenCount(mat.originalTokens)} | Compressible: ~${formatTokenCount(mat.compressibleTokens)} | Saved: ${formatTokenCount(mat.tokensSaved)}`,
      `- Archived observations: ${obs.length} | Folded blocks: ${blockSummaryCount} | Open objectives: ${openObjs.length}`,
      `- Prompt cache: ${(cacheSum.hitRate * 100).toFixed(1)}% hit (${cacheSum.totalRequests} reqs)`,
    ];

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
      lines.push('\nFoldable Spans (ctx_fold — use only for thoroughly finished old sub-tasks or high-watermark / tier-cliff pressure):');
      for (const s of foldable.slice(0, verbose ? 30 : 12)) {
        lines.push(
          `  seq ${s.startSeq}-${s.endSeq} (~${formatTokenCount(s.tokens)} tok, ${s.toolObsCount} tool obs): ${s.preview}`,
        );
      }
    }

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

import fs from 'node:fs';
import path from 'node:path';
import { CacheTracker, computePrefixHash } from './cache_tracker.js';
import { classifyMessage } from './classifier.js';
import {
  applyFoldedBlocks,
  commitFoldBatch,
  doesBlockMatchTimeline,
  renderFoldedMessagesReadable,
} from './folder.js';
import { AnchoredLedger } from './ledger.js';
import { applyEpochObservationMasking, listTopPrunableOutputs, pruneObservations } from './masker.js';
import { sanitizeProtocol, snapRangeToAtomicBounds } from './sanitizer.js';
import type { LoomStore } from './store.js';
import { estimateConversationTokens, estimateMessageTokens, formatTokenCount } from './tokens.js';
import {
  DEFAULT_CONFIG,
  type CanonicalMessage,
  type ContextLoomConfig,
  type FoldBatchResult,
  type FoldRangeInput,
  type FoldableSpan,
  type LoomEvent,
  type LoomObservabilitySummary,
  type MaterializeOptions,
  type MaterializeResult,
  type PrunableOutputMeta,
  type PruneRequest,
  type PruneResult,
  type SearchHit,
} from './types.js';

interface SessionNudgeState {
  lastNudgeMsgCount: number;
  lastNudgeTokens: number;
  unansweredCount: number;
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
}): string {
  const { tier, watermarkRatio, calibratedTokens, contextWindowTokens, compressibleTokens, topPrunable, foldableSpans } =
    params;
  const pct = (watermarkRatio * 100).toFixed(0);
  const header =
    tier === 'hard'
      ? `URGENT Cleanup Required — Context is at ${pct}% (${formatTokenCount(calibratedTokens)} / ${formatTokenCount(contextWindowTokens)}; ~${formatTokenCount(compressibleTokens)} compressible). Offload consumed outputs with ctx_prune or fold completed spans with ctx_fold NOW before hitting >=88% emergency archival / host compaction.`
      : `Cleanup Recommended — Context is at ${pct}% (${formatTokenCount(calibratedTokens)} / ${formatTokenCount(contextWindowTokens)}; ~${formatTokenCount(compressibleTokens)} compressible). Cleaning up consumed outputs now keeps attention sharp, saves tokens, and prevents irreversible host compaction later. Everything pruned or folded is archived verbatim in SQLite (recoverable via ctx_search / ctx_restore).`;

  const lines: string[] = [header];

  if (topPrunable.length > 0) {
    lines.push('\nHeavy prunable tool outputs (fast, no summary needed — call ctx_prune):');
    const shown = topPrunable.slice(0, 6);
    for (const h of shown) {
      lines.push(
        `  - seq ${h.seq} ${h.toolName}${h.target ? `(${h.target})` : ''}${h.isError ? ' [ERR]' : ''} ~${formatTokenCount(h.tokens)}`,
      );
    }
    const first = shown[0]!;
    const restSeqs = shown.slice(1, 4).map((x) => x.seq);
    if (restSeqs.length > 0) {
      lines.push(
        `  Example: ctx_prune({ items: [{ seq: ${first.seq}, note: "<1-line takeaway>" }], seqs: [${restSeqs.join(', ')}] })`,
      );
    } else {
      lines.push(`  Example: ctx_prune({ items: [{ seq: ${first.seq}, note: "<1-line takeaway>" }] })`);
    }
  }

  if (foldableSpans.length > 0) {
    lines.push(
      '\nFoldable completed spans (call ctx_fold in ONE call; keep exact file paths:lines, symbols, values & decisions verbatim):',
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
    '\nSkip anything actively needed for the current step; guidance/rules files (AGENTS.md, SOUL.md, MEMORY.md, SKILL.md) are automatically exempt from bulk prune.',
  );

  return lines.join('\n');
}

export class ContextLoomEngine {
  readonly config: ContextLoomConfig;
  readonly ledger: AnchoredLedger;
  readonly cache: CacheTracker;
  private readonly sessionContextWindow = new Map<string, number>();
  private readonly sessionNudgeState = new Map<string, SessionNudgeState>();
  private readonly lastMaterializedTokens = new Map<string, number>();
  private readonly sessionOverheadTokens = new Map<string, number>();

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
    this.cache = new CacheTracker(store, (sid, totalPromptTokens) => {
      this.recordObservedPromptTokens(sid, totalPromptTokens);
    });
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

    const effectiveWindow =
      explicitWindow ?? this.sessionContextWindow.get(sessionId) ?? this.config.contextWindowTokens;
    const effectiveConfig: ContextLoomConfig = {
      ...this.config,
      ...cleanedOverride,
      contextWindowTokens: effectiveWindow,
    };

    // 1. Classify + compute token estimates + protect the latest human turn
    const classified = this.classifyAndProtectMessages(rawMessages);
    const originalTokens = estimateConversationTokens(classified);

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

    // 5. Tier-1 Cache-Aware Epoch Observation Masking (calibrated with real upstream system/tools overhead)
    const overheadTokens = this.sessionOverheadTokens.get(sessionId) ?? 0;
    const currentBeforeMask = estimateConversationTokens(sanitized);
    const { messages: masked, result: masking } = applyEpochObservationMasking(
      sessionId,
      sanitized,
      this.store,
      effectiveConfig,
      { force: options?.forceMask, currentTotalTokens: currentBeforeMask + overheadTokens, dryRun },
    );

    if (!dryRun && masking.triggered) {
      this.cache.markPrefixMutated(sessionId, 'epoch_mask_repay');
      if (masking.maskedCount > 0) {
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
        const prev = this.sessionNudgeState.get(sessionId);
        if (prev) {
          const msgGap = classified.length - prev.lastNudgeMsgCount;
          const tokenGrowth = calibratedTokens - prev.lastNudgeTokens;
          if (advisoryTier === 'hard') {
            const minGap = prev.unansweredCount >= 3 ? 16 : 8;
            if (msgGap < minGap) allowEmit = false;
          } else {
            // Self-heal backoff when repeated non-urgent nudges go unanswered
            if (prev.unansweredCount >= 4 && tokenGrowth < nudgeGrowthFloor * 2) {
              allowEmit = false;
            } else {
              const minGap = prev.unansweredCount >= 2 ? 18 : prev.unansweredCount >= 1 ? 14 : 10;
              if (msgGap < minGap || tokenGrowth < nudgeGrowthFloor) {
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
        });
      } else {
        advisoryTier = undefined;
      }
    }

    const prefixHash = computePrefixHash(masked);

    return {
      messages: masked,
      sanitizer,
      masking,
      originalTokens,
      materializedTokens,
      calibratedTokens,
      compressibleTokens,
      tokensSaved: Math.max(0, originalTokens - materializedTokens),
      watermarkRatio,
      advisory,
      advisoryTier,
      prefixHash,
    };
  }

  fold(sessionId: string, messages: readonly CanonicalMessage[], ranges: readonly FoldRangeInput[]): FoldBatchResult {
    const classified = this.classifyAndProtectMessages(messages);
    const res = commitFoldBatch(sessionId, classified, ranges, this.store, this.ledger, this.config);
    if (res.committed.length > 0) {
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
    const res = pruneObservations(sessionId, classified, req, this.store, this.config);
    if (res.pruned.length > 0) {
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
      lines.push('\nPrunable Heavy Tool Outputs (pass seqs or items=[{seq, note}] to ctx_prune):');
      for (const p of topPrunable) {
        lines.push(
          `  seq ${p.seq} | ${p.toolName}${p.target ? ` (${p.target})` : ''}${p.isError ? ' [ERR]' : ''}: ~${formatTokenCount(p.tokens)} tok`,
        );
      }
    }

    const foldable = findFoldableSpans(mat.messages, { minTokens: verbose ? 0 : 800 });
    if (foldable.length > 0) {
      lines.push('\nFoldable Spans (pass seq ranges to ctx_fold):');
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

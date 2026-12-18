import fs from 'node:fs';
import path from 'node:path';
import { CacheTracker, computePrefixHash } from './cache_tracker.js';
import { classifyMessage } from './classifier.js';
import { applyFoldedBlocks, commitFoldBatch, doesBlockMatchTimeline, renderFoldedMessagesReadable } from './folder.js';
import { AnchoredLedger } from './ledger.js';
import { applyEpochObservationMasking, listTopPrunableOutputs, pruneObservations } from './masker.js';
import { sanitizeProtocol } from './sanitizer.js';
import type { LoomStore } from './store.js';
import { estimateConversationTokens, estimateMessageTokens, formatTokenCount } from './tokens.js';
import {
  DEFAULT_CONFIG,
  type CanonicalMessage,
  type ContextLoomConfig,
  type FoldBatchResult,
  type FoldRangeInput,
  type MaterializeOptions,
  type MaterializeResult,
  type PruneRequest,
  type PruneResult,
  type SearchHit,
} from './types.js';

export class ContextLoomEngine {
  readonly config: ContextLoomConfig;
  readonly ledger: AnchoredLedger;
  readonly cache: CacheTracker;
  private readonly sessionContextWindow = new Map<string, number>();
  private readonly lastAdvisoryMsgCount = new Map<string, number>();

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
    this.cache = new CacheTracker(store);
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

    // 5. Tier-1 Cache-Aware Epoch Observation Masking
    const currentBeforeMask = estimateConversationTokens(sanitized);
    const { messages: masked, result: masking } = applyEpochObservationMasking(
      sessionId,
      sanitized,
      this.store,
      effectiveConfig,
      { force: options?.forceMask, currentTotalTokens: currentBeforeMask, dryRun },
    );

    if (!dryRun && masking.triggered) {
      this.cache.markPrefixMutated(sessionId, 'epoch_mask_repay');
    }

    // Re-sanitize if anything mutated (defensive zero-cost guarantee)
    const materializedTokens = estimateConversationTokens(masked);
    const watermarkRatio =
      effectiveConfig.contextWindowTokens > 0
        ? materializedTokens / effectiveConfig.contextWindowTokens
        : 0;

    let advisory: string | undefined;
    if (watermarkRatio >= effectiveConfig.hardWatermarkRatio) {
      const topHeavy = listTopPrunableOutputs(sessionId, masked, this.store, effectiveConfig, 5, 1_000);
      const heavyHint =
        topHeavy.length > 0
          ? ` Heavy outputs: ${topHeavy.map((h) => `seq ${h.seq} ${h.toolName}${h.target ? `(${h.target})` : ''} ${formatTokenCount(h.tokens)}`).join(', ')}.`
          : '';
      advisory = `Context at ${(watermarkRatio * 100).toFixed(0)}% (${formatTokenCount(materializedTokens)} / ${formatTokenCount(effectiveConfig.contextWindowTokens)}). Call ctx_prune (seqs or items with optional 1-line note) to offload finished outputs or ctx_fold on completed spans to avoid host truncation.${heavyHint}`;
    } else if (watermarkRatio >= effectiveConfig.softWatermarkRatio) {
      const topHeavy = listTopPrunableOutputs(sessionId, masked, this.store, effectiveConfig, 5, 1_200);
      const heavySum = topHeavy.reduce((acc, h) => acc + h.tokens, 0);
      if (heavySum >= 8_000) {
        const heavyHint = topHeavy
          .map((h) => `seq ${h.seq} ${h.toolName}${h.target ? `(${h.target})` : ''} ${formatTokenCount(h.tokens)}`)
          .join(', ');
        advisory = `Context at ${(watermarkRatio * 100).toFixed(0)}% (${formatTokenCount(materializedTokens)} / ${formatTokenCount(effectiveConfig.contextWindowTokens)}). Optional cleanup: ctx_prune heavy outputs (${heavyHint}) or ctx_fold completed spans.`;
      }
    }

    // Apply per-session advisory cooldown on live materialize calls so models are not nagged on every tool step
    if (advisory && !options?.dryRun) {
      const lastCount = this.lastAdvisoryMsgCount.get(sessionId) ?? -999;
      const minGap = watermarkRatio >= effectiveConfig.hardWatermarkRatio ? 8 : 14;
      if (classified.length - lastCount < minGap) {
        advisory = undefined;
      } else {
        this.lastAdvisoryMsgCount.set(sessionId, classified.length);
      }
    }

    const prefixHash = computePrefixHash(masked);

    return {
      messages: masked,
      sanitizer,
      masking,
      originalTokens,
      materializedTokens,
      tokensSaved: Math.max(0, originalTokens - materializedTokens),
      watermarkRatio,
      advisory,
      prefixHash,
    };
  }

  fold(sessionId: string, messages: readonly CanonicalMessage[], ranges: readonly FoldRangeInput[]): FoldBatchResult {
    const classified = this.classifyAndProtectMessages(messages);
    const res = commitFoldBatch(sessionId, classified, ranges, this.store, this.ledger, this.config);
    if (res.committed.length > 0) {
      this.cache.markPrefixMutated(sessionId, 'fold_repay');
      this.lastAdvisoryMsgCount.delete(sessionId);
    }
    return res;
  }

  prune(sessionId: string, messages: readonly CanonicalMessage[], req: PruneRequest): PruneResult {
    this.store.ensureSession(sessionId);
    const classified = this.classifyAndProtectMessages(messages);
    const res = pruneObservations(sessionId, classified, req, this.store, this.config);
    if (res.pruned.length > 0) {
      this.cache.markPrefixMutated(sessionId, 'epoch_mask_repay');
      this.lastAdvisoryMsgCount.delete(sessionId);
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

    const blockSummaryCount =
      historicalArchiveCount > 0
        ? `${matchingBlocks.length} active (+${historicalArchiveCount} historical archive)`
        : String(matchingBlocks.length);

    const lines: string[] = [
      `ContextLoom Status (session=${sessionId}, backend=${this.store.backend}, mode=${this.config.autoMaskMode ?? 'emergency'})`,
      `- Active tokens: ${formatTokenCount(mat.materializedTokens)} / ${formatTokenCount(effectiveWindow)} (${(mat.watermarkRatio * 100).toFixed(1)}%)`,
      `- Raw tokens: ${formatTokenCount(mat.originalTokens)} | Saved: ${formatTokenCount(mat.tokensSaved)}`,
      `- Archived observations: ${obs.length} | Folded blocks: ${blockSummaryCount} | Open objectives: ${openObjs.length}`,
      `- Prompt cache: ${(cacheSum.hitRate * 100).toFixed(1)}% hit (${cacheSum.totalRequests} reqs)`,
    ];

    if (mat.advisory) {
      lines.push(`- Advisory: ${mat.advisory}`);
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

    // Group uncompressed non-folded messages into readable turn spans so the main model can pick exact fold ranges in 1 shot
    interface SpanBucket {
      startSeq: number;
      endSeq: number;
      tokens: number;
      toolObsCount: number;
      preview: string;
      hasProtected: boolean;
    }

    const spans: SpanBucket[] = [];
    let current: SpanBucket | null = null;
    for (const m of mat.messages) {
      if (m.kind === 'folded_block' || m.role === 'system') {
        if (current) {
          spans.push(current);
          current = null;
        }
        continue;
      }
      const tok = m.tokenEstimate ?? estimateMessageTokens(m);
      const isNewTurn = m.kind === 'human_intent' || m.kind === 'platform_envelope';
      if (isNewTurn || !current) {
        if (current) spans.push(current);
        const text = m.parts
          .filter((p): p is Extract<typeof p, { type: 'text' }> => p.type === 'text')
          .map((p) => p.text)
          .join(' ')
          .replace(/\s+/g, ' ')
          .trim();
        current = {
          startSeq: m.seq,
          endSeq: m.seq,
          tokens: tok,
          toolObsCount: m.kind === 'tool_observation' ? 1 : 0,
          preview: text ? text.slice(0, 72) : `[${m.kind}]`,
          hasProtected: Boolean(m.protected),
        };
      } else {
        current.endSeq = m.seq;
        current.tokens += tok;
        if (m.kind === 'tool_observation') current.toolObsCount++;
        if (m.protected) current.hasProtected = true;
      }
    }
    if (current) spans.push(current);

    const foldable = spans.filter((s) => !s.hasProtected && (verbose || s.tokens >= 800));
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

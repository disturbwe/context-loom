import fs from 'node:fs';
import path from 'node:path';
import { CacheTracker, computePrefixHash } from './cache_tracker.js';
import { classifyMessage } from './classifier.js';
import { applyFoldedBlocks, commitFoldBatch } from './folder.js';
import { AnchoredLedger } from './ledger.js';
import { applyEpochObservationMasking } from './masker.js';
import { sanitizeProtocol } from './sanitizer.js';
import type { LoomStore } from './store.js';
import { estimateConversationTokens, estimateMessageTokens, formatTokenCount } from './tokens.js';
import {
  DEFAULT_CONFIG,
  type CanonicalMessage,
  type ContextLoomConfig,
  type FoldBatchResult,
  type FoldRangeInput,
  type MaterializeResult,
  type SearchHit,
} from './types.js';

export class ContextLoomEngine {
  readonly config: ContextLoomConfig;
  readonly ledger: AnchoredLedger;
  readonly cache: CacheTracker;
  private readonly sessionContextWindow = new Map<string, number>();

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
    options?: {
      agent?: string;
      model?: string;
      workspace?: string;
      forceMask?: boolean;
      contextWindowOverride?: number;
    },
  ): MaterializeResult {
    this.store.ensureSession(sessionId, {
      agent: options?.agent,
      model: options?.model,
      workspace: options?.workspace,
    });

    if (options?.contextWindowOverride && options.contextWindowOverride > 0) {
      this.sessionContextWindow.set(sessionId, options.contextWindowOverride);
    }

    const effectiveWindow =
      options?.contextWindowOverride ?? this.sessionContextWindow.get(sessionId) ?? this.config.contextWindowTokens;
    const effectiveConfig: ContextLoomConfig = { ...this.config, contextWindowTokens: effectiveWindow };

    // 1. Classify + compute token estimates + protect the latest human turn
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

    const originalTokens = estimateConversationTokens(classified);

    // 2. Track real human intents into the bounded Anchored Ledger (ignoring envelopes & host summaries)
    if (effectiveConfig.autoTrackObjectives) {
      this.ledger.ingestMessages(sessionId, classified);
    }

    // 3. Substitute previously folded blocks
    const blocks = this.store.listBlocks(sessionId);
    const afterFold = applyFoldedBlocks(classified, blocks);

    // 4. Sanitize protocol invariants (tool_call ↔ tool_result)
    const { messages: sanitized, report: sanitizer } = sanitizeProtocol(afterFold);

    // 5. Tier-1 Cache-Aware Epoch Observation Masking
    const currentBeforeMask = estimateConversationTokens(sanitized);
    const { messages: masked, result: masking } = applyEpochObservationMasking(
      sessionId,
      sanitized,
      this.store,
      effectiveConfig,
      { force: options?.forceMask, currentTotalTokens: currentBeforeMask },
    );

    if (masking.triggered) {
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
      advisory = `Context at ${(watermarkRatio * 100).toFixed(0)}% (${formatTokenCount(materializedTokens)} / ${formatTokenCount(effectiveConfig.contextWindowTokens)}). Call ctx_status and ctx_fold on completed spans to avoid host truncation.`;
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
    const classified = messages.map((m, idx) => ({
      ...m,
      seq: m.seq || idx + 1,
      kind: m.kind ?? classifyMessage(m),
      tokenEstimate: m.tokenEstimate ?? estimateMessageTokens(m),
    }));
    const res = commitFoldBatch(sessionId, classified, ranges, this.store, this.ledger, this.config);
    if (res.committed.length > 0) {
      this.cache.markPrefixMutated(sessionId, 'fold_repay');
    }
    return res;
  }

  search(sessionId: string, query: string, limit = 8): SearchHit[] {
    return this.store.search(sessionId, query, limit);
  }

  restore(
    sessionId: string,
    id: string,
    options?: { maxChars?: number; toFile?: string },
  ): { text: string; isError?: boolean } {
    const maxChars = options?.maxChars ?? 16_000;

    if (id.startsWith('obs_')) {
      const obs = this.store.getObservation(sessionId, id);
      if (!obs) return { text: `Observation "${id}" not found in session archive.`, isError: true };

      let full = obs.contentText;
      if (obs.blobPath) {
        const buf = this.store.readBlob(obs.blobPath);
        if (buf) full = buf.toString('utf8');
      }

      if (options?.toFile) {
        const dest = path.resolve(options.toFile);
        fs.mkdirSync(path.dirname(dest), { recursive: true });
        fs.writeFileSync(dest, full, 'utf8');
        return { text: `Restored ${id} (${full.length} chars) to ${dest}.` };
      }

      if (full.length > maxChars) {
        return {
          text: `${full.slice(0, maxChars)}\n\n[Truncated at ${maxChars} of ${full.length} chars; pass toFile or read ${obs.blobPath ?? 'archive'} for full content.]`,
        };
      }
      return { text: full };
    }

    if (id.startsWith('blk_')) {
      const blk = this.store.getBlock(sessionId, id);
      if (!blk) return { text: `Folded block "${id}" not found in session archive.`, isError: true };

      const payload = [
        `# Block ${blk.blockId} (seq ${blk.startSeq}-${blk.endSeq}): ${blk.topic}`,
        blk.summaryMarkdown,
        '--- ORIGINAL MESSAGES JSON ---',
        blk.originalMessagesJson,
      ].join('\n\n');

      if (options?.toFile) {
        const dest = path.resolve(options.toFile);
        fs.mkdirSync(path.dirname(dest), { recursive: true });
        fs.writeFileSync(dest, payload, 'utf8');
        return { text: `Restored ${id} (${payload.length} chars) to ${dest}.` };
      }

      if (payload.length > maxChars) {
        return {
          text: `${payload.slice(0, maxChars)}\n\n[Truncated at ${maxChars} of ${payload.length} chars; pass toFile to export all original messages.]`,
        };
      }
      return { text: payload };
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
    const mat = this.materialize(sessionId, messages, { contextWindowOverride: effectiveWindow });
    const blocks = this.store.listBlocks(sessionId);
    const obs = this.store.listObservationMetas(sessionId);
    const openObjs = this.ledger.list(sessionId, { kind: 'objective', status: 'open' });
    const cacheSum = this.cache.getSummary(sessionId);

    const lines: string[] = [
      `ContextLoom Status (session=${sessionId}, backend=${this.store.backend})`,
      `- Active tokens: ${formatTokenCount(mat.materializedTokens)} / ${formatTokenCount(effectiveWindow)} (${(mat.watermarkRatio * 100).toFixed(1)}%)`,
      `- Raw tokens: ${formatTokenCount(mat.originalTokens)} | Saved: ${formatTokenCount(mat.tokensSaved)}`,
      `- Archived observations: ${obs.length} | Folded blocks: ${blocks.length} | Open objectives: ${openObjs.length}`,
      `- Prompt cache: ${(cacheSum.hitRate * 100).toFixed(1)}% hit (${cacheSum.totalRequests} reqs)`,
    ];

    if (mat.advisory) {
      lines.push(`- Advisory: ${mat.advisory}`);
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

    if (blocks.length > 0) {
      lines.push('\nCommitted Folded Blocks:');
      for (const b of blocks.slice(-10)) {
        lines.push(`  ${b.blockId} (seq ${b.startSeq}-${b.endSeq}): ${b.topic} [saved ~${formatTokenCount(Math.max(0, b.originalTokens - b.summaryTokens))}]`);
      }
    }

    return lines.join('\n');
  }
}

import { createHash } from 'node:crypto';
import type { CacheHistoryRow, LoomStore } from './store.js';
import type { CacheEvent, CacheSummary, CanonicalMessage } from './types.js';

/**
 * Compute a deterministic prefix hash over the stable portion of the conversation
 * (first 75% of messages, normalized deterministically) to detect whether a cache miss was caused by
 * our own masking/folding vs upstream TTL expiry or client rewrite.
 */
export function computePrefixHash(messages: readonly CanonicalMessage[]): string {
  const cutoff = Math.max(1, Math.floor(messages.length * 0.75));
  const h = createHash('sha256');
  for (let i = 0; i < Math.min(cutoff, messages.length); i++) {
    const m = messages[i]!;
    h.update(`${m.role}|`);
    for (const p of m.parts) {
      if (p.type === 'text') h.update(`t:${p.text.length}:${p.text.slice(0, 128)}|`);
      else if (p.type === 'tool_call') h.update(`tc:${p.callId}:${p.name}|`);
      else if (p.type === 'tool_result') h.update(`tr:${p.callId}:${p.maskedObsId ?? p.content.length}|`);
      else if (p.type === 'image') h.update(`img:${p.blobRef ?? p.sizeBytes ?? 0}|`);
      else if (p.type === 'reasoning') h.update(`r:${p.text.length}|`);
    }
  }
  return h.digest('hex').slice(0, 16);
}

const IDLE_BUCKETS = [30, 90, 180, 300, 600, 1200, 2400, 4500, 7200];

export interface CacheLifetime {
  estimatedTtlSec: number;
  samples: number;
  source: 'dynamic' | 'fallback' | 'config';
}

export function estimateCacheLifetimes(rows: CacheHistoryRow[], now: number): Map<string, CacheLifetime> {
  const previous = new Map<string, CacheHistoryRow>();
  const models = new Map<string, { gap: number; weight: number; hit: boolean }[]>();
  for (const row of rows) {
    const prev = previous.get(row.sessionId);
    previous.set(row.sessionId, row);
    if (!row.model || prev?.model !== row.model) continue;
    if (['epoch_mask_repay', 'fold_repay', 'cold_cache_sweep'].includes(row.missReason)) continue;
    const prompt = prev.inputTokens + prev.cachedTokens;
    const gap = (row.createdAt - prev.createdAt) / 1000;
    if (prompt < 10_000 || gap < 30) continue;
    const ratio = row.cachedTokens / prompt;
    if (ratio > 0.15 && ratio < 0.5) continue;
    const samples = models.get(row.model) ?? [];
    samples.push({ gap, weight: 0.5 ** ((now - row.createdAt) / (48 * 3600_000)), hit: ratio >= 0.5 });
    if (samples.length > 200) samples.shift();
    models.set(row.model, samples);
  }

  const result = new Map<string, CacheLifetime>();
  for (const [model, samples] of models) {
    const buckets = IDLE_BUCKETS.map(lower => ({ lower, total: 0, hits: 0 }));
    for (const sample of samples) {
      const bucket = buckets.findLast(b => sample.gap >= b.lower)!;
      bucket.total += sample.weight;
      if (sample.hit) bucket.hits += sample.weight;
    }
    const expired = buckets.find(b => b.total >= 3 && b.hits < b.total / 2);
    // Avoid sweeping at 10 minutes if the provider demonstrably retains longer prefixes.
    const lastHot = buckets.findLastIndex(b => b.total >= 3 && b.hits >= b.total / 2);
    const lowerBound = lastHot >= 0 ? IDLE_BUCKETS[lastHot + 1] ?? 7200 : 0;
    result.set(model, {
      estimatedTtlSec: expired?.lower ?? Math.max(600, lowerBound),
      samples: samples.length,
      source: expired || lowerBound > 600 ? 'dynamic' : 'fallback',
    });
  }
  return result;
}

export class CacheTracker {
  private lifetimes = new Map<string, CacheLifetime>();
  private refreshAt = 0;
  private lastPrefixHash = new Map<string, string>();
  private lastRequestSeq = new Map<string, number>();
  private pendingChangeReason = new Map<string, 'epoch_mask_repay' | 'fold_repay' | 'cold_cache_sweep'>();

  constructor(
    private readonly store: LoomStore,
    private readonly onUsageRecorded?: (sessionId: string, totalPromptTokens: number) => void,
    private readonly onCacheEventRecorded?: (event: CacheEvent) => void,
  ) {}

  lifetime(model: string, override?: number | Record<string, number>): CacheLifetime {
    const now = Date.now();
    if (now >= this.refreshAt) {
      this.lifetimes = estimateCacheLifetimes(this.store.listCacheHistory(now - 7 * 86400_000), now);
      this.refreshAt = now + 300_000;
    }
    const estimate = this.lifetimes.get(model) ?? { estimatedTtlSec: 600, samples: 0, source: 'fallback' as const };
    const configured = typeof override === 'number' ? override : override?.[model];
    return configured && configured > 0 && Number.isFinite(configured)
      ? { ...estimate, estimatedTtlSec: configured, source: 'config' }
      : estimate;
  }

  hasUsage(sessionId: string): boolean {
    return this.lastRequestSeq.has(sessionId);
  }

  hasPendingMutation(sessionId: string): boolean {
    return this.pendingChangeReason.has(sessionId);
  }

  markPrefixMutated(sessionId: string, reason: 'epoch_mask_repay' | 'fold_repay' | 'cold_cache_sweep'): void {
    if (reason === 'epoch_mask_repay' && this.hasPendingMutation(sessionId)) return;
    this.pendingChangeReason.set(sessionId, reason);
  }

  recordUsage(
    sessionId: string,
    usage: { inputTokens: number; cachedTokens: number; outputTokens: number },
    prefixHash: string,
  ): CacheEvent {
    const seq = (this.lastRequestSeq.get(sessionId) ?? 0) + 1;
    this.lastRequestSeq.set(sessionId, seq);

    const prevHash = this.lastPrefixHash.get(sessionId);
    const pendingMutation = this.pendingChangeReason.get(sessionId);
    this.pendingChangeReason.delete(sessionId);
    this.lastPrefixHash.set(sessionId, prefixHash);

    let missReason: CacheEvent['missReason'];
    let repayTokens = 0;

    if (pendingMutation === 'cold_cache_sweep') {
      missReason = pendingMutation;
    } else if (!prevHash) {
      missReason = 'cold_start';
    } else if (pendingMutation) {
      missReason = pendingMutation;
      repayTokens = usage.inputTokens;
    } else if (usage.cachedTokens > 0 && usage.cachedTokens >= usage.inputTokens * 2) {
      missReason = 'cache_hit';
    } else if (prevHash === prefixHash && usage.cachedTokens === 0 && usage.inputTokens > 4_000) {
      missReason = 'upstream_ttl_or_rewrite';
      repayTokens = usage.inputTokens;
    } else {
      missReason = 'new_tail_only';
    }

    const event: CacheEvent = {
      sessionId,
      requestSeq: seq,
      inputTokens: usage.inputTokens,
      cachedTokens: usage.cachedTokens,
      outputTokens: usage.outputTokens,
      prefixHash,
      missReason,
      repayTokens,
      createdAt: Date.now(),
    };
    this.store.recordCacheEvent(event);
    const totalPromptTokens = usage.inputTokens + usage.cachedTokens;
    if (totalPromptTokens > 0 && this.onUsageRecorded) {
      this.onUsageRecorded(sessionId, totalPromptTokens);
    }
    if (this.onCacheEventRecorded) {
      try {
        this.onCacheEventRecorded(event);
      } catch {
        // Never fail usage tracking on metrics sink error
      }
    }
    return event;
  }

  getSummary(sessionId: string): CacheSummary {
    return this.store.getCacheSummary(sessionId);
  }
}

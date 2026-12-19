import { createHash } from 'node:crypto';
import type { LoomStore } from './store.js';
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

export class CacheTracker {
  private lastPrefixHash = new Map<string, string>();
  private lastRequestSeq = new Map<string, number>();
  private pendingChangeReason = new Map<string, 'epoch_mask_repay' | 'fold_repay'>();

  constructor(
    private readonly store: LoomStore,
    private readonly onUsageRecorded?: (sessionId: string, totalPromptTokens: number) => void,
    private readonly onCacheEventRecorded?: (event: CacheEvent) => void,
  ) {}

  markPrefixMutated(sessionId: string, reason: 'epoch_mask_repay' | 'fold_repay'): void {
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

    if (!prevHash) {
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

import net from 'node:net';
import path from 'node:path';
import type { MaskEpochResult } from '@context-loom/core';

export interface ActivityChannel {
  kind: 'loom' | 't3_bili';
  nonce: string;
  /** Host ACP/conversation UUID used to route events accurately when multiple chats share one host process. */
  hostSessionId?: string;
}

export type LoomActivityKind =
  | 'mask'
  | 'first_time_offload'
  | 'prune'
  | 'fold'
  | 'restore'
  | 'search'
  | 'ledger'
  | 'status'
  | 'cache';

export interface LoomActivityEvent {
  kind: LoomActivityKind;
  failed: boolean;
  /** Number of items affected (archived obs count, committed fold blocks, search hits, etc.) */
  count?: number;
  /** Estimated tokens saved (for mask / fold) */
  estimatedSaved?: number;
  /** Compact seq ranges, e.g. ["seq 2–18"] or ["m2–m18"] */
  ranges?: string[];
  /** Target identifier, e.g. obs_xxx, blk_xxx, search query, or ledger action */
  target?: string;
  /** Optional short summary override */
  summary?: string;
  /** Optional multi-line detail body shown when expanding the card */
  detail?: string;
  /** Optional failure or partial reason */
  reason?: string;
}

const NONCE_RE = /^[a-f0-9]{32}$/;

export function isValidActivityNonce(nonce: string): boolean {
  return NONCE_RE.test(nonce);
}

function resolveActivitySocketPath(channel: ActivityChannel): string | null {
  if (!isValidActivityNonce(channel.nonce)) return null;
  const uid = typeof process.getuid === 'function' ? process.getuid() : 0;
  if (channel.kind === 'loom') {
    const dir = process.env.CONTEXT_LOOM_ACTIVITY_DIR || `/tmp/context-loom-act-${uid}`;
    return path.join(dir, `${channel.nonce}.sock`);
  }
  const dir = process.env.CONTEXT_LOOM_LEGACY_ACTIVITY_DIR || `/tmp/t3-bili-${uid}`;
  return path.join(dir, `${channel.nonce}.sock`);
}

function toLegacyT3BiliPayload(ev: LoomActivityEvent): string | null {
  // Legacy agy-with-activity.mjs strictly validates:
  // body.length <= 512, safe integer blocks >= 0, boolean failed, (failed || blocks > 0),
  // and ranges matching /^[mb]\d{1,12}–[mb]\d{1,12}$/ (U+2013 en-dash).
  if (ev.kind !== 'mask' && ev.kind !== 'prune' && ev.kind !== 'fold') {
    return null;
  }
  const blocks = Math.max(0, Math.floor(ev.count ?? 0));
  if (!ev.failed && blocks === 0) return null;
  const ranges = (ev.ranges ?? [])
    .map((r) => {
      const m = /(?:seq\s*)?(\d+)\s*[-–—]\s*(\d+)/i.exec(r);
      return m ? `m${m[1]}\u2013m${m[2]}` : null;
    })
    .filter((r): r is string => Boolean(r))
    .slice(0, 3);
  const payload: Record<string, unknown> = {
    blocks,
    failed: Boolean(ev.failed),
  };
  if (Number.isSafeInteger(ev.estimatedSaved) && (ev.estimatedSaved ?? 0) > 0) {
    payload.estimatedSaved = ev.estimatedSaved;
  }
  if (ranges.length > 0) {
    payload.ranges = ranges;
  }
  if (ev.failed && ev.reason) {
    payload.reason = ev.reason.slice(0, 64);
  }
  const serialized = JSON.stringify(payload);
  return Buffer.byteLength(serialized, 'utf8') <= 500 ? serialized : null;
}

function parseFormattedSavedTokens(text: string): number {
  const m = /~([\d.,]+)(K|M)?\s+tokens\s+saved/i.exec(text);
  if (!m?.[1]) return 0;
  const rawNum = Number.parseFloat(m[1].replaceAll(',', ''));
  if (!Number.isFinite(rawNum) || rawNum <= 0) return 0;
  const unit = m[2]?.toUpperCase();
  return Math.round(rawNum * (unit === 'M' ? 1_000_000 : unit === 'K' ? 1_000 : 1));
}

function toLoomActivityPayload(ev: LoomActivityEvent, hostSessionId?: string): string {
  const safeDetail = ev.detail && ev.detail.length > 2400 ? `${ev.detail.slice(0, 2400)}\n…` : ev.detail;
  const payload = {
    v: 1,
    kind: ev.kind,
    failed: Boolean(ev.failed),
    ...(hostSessionId ? { sessionId: hostSessionId.slice(0, 128) } : {}),
    ...(Number.isSafeInteger(ev.count) ? { count: ev.count } : {}),
    ...(Number.isSafeInteger(ev.estimatedSaved) && (ev.estimatedSaved ?? 0) > 0
      ? { estimatedSaved: ev.estimatedSaved }
      : {}),
    ...(ev.ranges && ev.ranges.length > 0 ? { ranges: ev.ranges.slice(0, 4) } : {}),
    ...(ev.target ? { target: ev.target.slice(0, 120) } : {}),
    ...(ev.summary ? { summary: ev.summary.slice(0, 140) } : {}),
    ...(safeDetail ? { detail: safeDetail } : {}),
    ...(ev.reason ? { reason: ev.reason.slice(0, 120) } : {}),
  };
  const serialized = JSON.stringify(payload);
  if (Buffer.byteLength(serialized, 'utf8') <= 7600) return serialized;
  return JSON.stringify({ ...payload, detail: safeDetail?.slice(0, 800) });
}

/**
 * Fire-and-forget Unix Domain Socket emitter for local UI activity adapters (e.g. Orca ACP).
 * Strictly non-blocking with short timeout and unref'd socket so proxy latency is never impacted.
 */
export function emitLoomActivity(channel: ActivityChannel | undefined, event: LoomActivityEvent): void {
  if (!channel) return;
  const sockPath = resolveActivitySocketPath(channel);
  if (!sockPath) return;

  const body =
    channel.kind === 'loom'
      ? toLoomActivityPayload(event, channel.hostSessionId)
      : toLegacyT3BiliPayload(event);
  if (!body) return;

  try {
    const sock = net.createConnection({ path: sockPath });
    sock.setTimeout(300, () => sock.destroy());
    sock.unref();
    sock.on('error', () => {
      // Missing/closed listener socket is expected when no UI activity wrapper is attached
    });
    sock.on('connect', () => {
      sock.end(body, 'utf8');
    });
  } catch {
    // Never propagate local IPC errors into proxy request flow
  }
}

export function buildMaskActivityEvent(masking: MaskEpochResult): LoomActivityEvent | null {
  const newCount = masking.newlyMaskedCount ?? 0;
  const newSaved = masking.newlyTokensSaved ?? 0;
  if (!masking.triggered || newCount <= 0 || newSaved <= 0) {
    return null;
  }
  const detailLines = [
    `自动归档 ${newCount} 条过期工具输出（约省 ${newSaved.toLocaleString('en-US')} tokens）`,
    ...(masking.newlyMaskedSummaries && masking.newlyMaskedSummaries.length > 0
      ? ['', ...masking.newlyMaskedSummaries.map((s) => `- ${s}`)]
      : []),
  ];
  return {
    kind: 'mask',
    failed: false,
    count: newCount,
    estimatedSaved: newSaved,
    detail: detailLines.join('\n'),
  };
}

export function buildFirstTimeOffloadActivityEvent(
  count: number,
  tokensSaved: number,
): LoomActivityEvent | null {
  if (count <= 0 || tokensSaved <= 0) return null;
  const summary = `首次直存 ${count} 条大日志 · 零破前缀 · 省 ${tokensSaved.toLocaleString('en-US')} tokens`;
  return {
    kind: 'first_time_offload',
    failed: false,
    count,
    estimatedSaved: tokensSaved,
    summary,
    detail: summary,
  };
}

export function buildToolActivityEvent(
  toolName: string,
  args: Record<string, unknown>,
  resultText: string,
  isError: boolean,
): LoomActivityEvent | null {
  switch (toolName) {
    case 'ctx_prune': {
      const prunedMatch = /(\d+)\s+pruned/i.exec(resultText);
      const skippedMatch = /(\d+)\s+skipped/i.exec(resultText);
      const prunedCount = prunedMatch ? Number.parseInt(prunedMatch[1]!, 10) : 0;
      const skippedCount = skippedMatch ? Number.parseInt(skippedMatch[1]!, 10) : 0;
      const saved = parseFormattedSavedTokens(resultText);
      const seqs: string[] = [];
      for (const m of resultText.matchAll(/\+\s+seq\s+(\d+)\s+->/gi)) {
        const label = `seq ${m[1]}`;
        if (!seqs.includes(label)) seqs.push(label);
      }
      const queued = Number(/(\d+)\s+queued/i.exec(resultText)?.[1] ?? 0);
      const failed = isError || (prunedCount === 0 && queued === 0);
      return {
        kind: 'prune',
        failed,
        count: prunedCount,
        estimatedSaved: saved > 0 ? saved : undefined,
        ranges: seqs.slice(0, 4),
        reason: queued ? `待合并 ${queued} 条` : failed
          ? resultText.split('\n')[0]?.trim().slice(0, 80)
          : skippedCount > 0
            ? `${skippedCount} 条跳过`
            : undefined,
        detail: resultText.slice(0, 1200),
      };
    }

    case 'ctx_fold': {
      const committedMatch = /(\d+)\s+committed/i.exec(resultText);
      const skippedMatch = /(\d+)\s+skipped/i.exec(resultText);
      const committed = committedMatch ? Number.parseInt(committedMatch[1]!, 10) : 0;
      const skipped = skippedMatch ? Number.parseInt(skippedMatch[1]!, 10) : 0;
      const saved = parseFormattedSavedTokens(resultText);
      const ranges: string[] = [];
      for (const m of resultText.matchAll(/seq\s+(\d+)\s*[-–]\s*(\d+)/gi)) {
        const span = `seq ${m[1]}\u2013${m[2]}`;
        if (!ranges.includes(span)) ranges.push(span);
      }
      const failed = isError || committed === 0;
      const reason = failed
        ? resultText.split('\n')[0]?.trim().slice(0, 80)
        : skipped > 0
          ? `${skipped} 段跳过`
          : undefined;
      return {
        kind: 'fold',
        failed,
        count: committed,
        estimatedSaved: saved > 0 ? saved : undefined,
        ranges: ranges.slice(0, 3),
        reason,
        detail: resultText.slice(0, 1200),
      };
    }

    case 'ctx_restore': {
      const id = typeof args.id === 'string' ? args.id.trim() : '';
      const query = typeof args.query === 'string' && args.query.trim() ? args.query.trim() : undefined;
      const offset = typeof args.offset === 'number' && args.offset > 0 ? args.offset : undefined;
      const suffix = query ? ` · "${query.slice(0, 24)}"` : offset ? ` · offset=${offset}` : '';
      return {
        kind: 'restore',
        failed: isError,
        target: `${id || 'unknown'}${suffix}`,
        count: resultText.length,
        detail: isError
          ? resultText.slice(0, 400)
          : `已恢复 ${id}${suffix}（返回 ${resultText.length.toLocaleString('en-US')} 字符）\n\n${resultText.slice(0, 600)}`,
      };
    }

    case 'ctx_search': {
      const query = typeof args.query === 'string' ? args.query.trim() : '';
      const noHit = /No archive hits/i.test(resultText);
      const hitMatches = [...resultText.matchAll(/^\s*-\s+\[(obs|blk|ledger)/gim)];
      const count = noHit ? 0 : hitMatches.length;
      return {
        kind: 'search',
        failed: isError,
        target: query.slice(0, 40),
        count,
        detail: resultText.slice(0, 1000),
      };
    }

    case 'ctx_ledger': {
      const action = typeof args.action === 'string' ? args.action.trim() : 'list';
      const kind = typeof args.kind === 'string' ? args.kind.trim() : '';
      const kindLabel: Record<string, string> = {
        objective: '目标',
        decision: '决定',
        constraint: '约束',
        artifact: '产出',
      };
      const label = kindLabel[kind] || kind;
      const text = typeof args.text === 'string' ? args.text.trim().slice(0, 40) : '';
      const id = typeof args.id === 'string' ? args.id.trim() : '';
      const target =
        action === 'add'
          ? `新增${label ? ` ${label}` : ''}${text ? ` · ${text}` : ''}`
          : action === 'complete'
            ? `完成 ${id}`.trim()
            : action === 'supersede'
              ? `替换 ${id}`.trim()
              : '查看';
      return {
        kind: 'ledger',
        failed: isError,
        target,
        detail: resultText.slice(0, 1000),
      };
    }

    case 'ctx_status': {
      const pctMatch = /\((\d+(?:\.\d+)?)%\)/.exec(resultText);
      const tokMatch = /Active context:\s*([^\n]+)/i.exec(resultText);
      return {
        kind: 'status',
        failed: isError,
        target: pctMatch ? `${pctMatch[1]}%` : tokMatch?.[1]?.trim().slice(0, 40),
        detail: resultText.slice(0, 1200),
      };
    }

    case 'ctx_cache': {
      const hitMatch = /hit rate:\s*([\d.]+%)/i.exec(resultText);
      return {
        kind: 'cache',
        failed: isError,
        target: hitMatch?.[1],
        detail: resultText.slice(0, 800),
      };
    }

    default:
      return null;
  }
}

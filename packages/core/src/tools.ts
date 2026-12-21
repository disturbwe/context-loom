import type { ContextLoomEngine } from './engine.js';
import { parseFoldInput } from './folder.js';
import { estimateTextTokens, formatTokenCount } from './tokens.js';
import type { CanonicalMessage, FoldRangeInput, LedgerKind, LedgerStatus, PruneItemInput } from './types.js';

export interface ToolSchemaDefinition {
  name: string;
  description: string;
  parameters: {
    type: 'object';
    properties: Record<string, unknown>;
    required?: string[];
  };
}

export const LOOM_TOOL_NAMES = new Set([
  'ctx_status',
  'ctx_prune',
  'ctx_fold',
  'ctx_search',
  'ctx_restore',
  'ctx_ledger',
  'ctx_cache',
]);

export function getLoomToolSchemas(): ToolSchemaDefinition[] {
  return [
    {
      name: 'ctx_status',
      description:
        'Show current Context Loom token usage, watermark ratio, heaviest prunable tool outputs (for ctx_prune), foldable spans (for ctx_fold), and active ledger count.',
      parameters: {
        type: 'object',
        properties: {
          verbose: { type: 'boolean', description: 'Include per-span sequence breakdown and more prunable outputs.' },
        },
      },
    },
    {
      name: 'ctx_prune',
      description:
        'Lightweight model-driven tool-output offloading (discard or 1-line extract). Supports exact parallel-result targeting via `refs` (e.g. "7#2") or `callIds`, keeping sibling outputs untouched. Archives verbatim tool outputs into SQLite FTS5 and skips tiny outputs (<200 tok or stub >= original). Preferred over ctx_fold for routine cleanup.',
      parameters: {
        type: 'object',
        properties: {
          seqs: {
            type: 'array',
            items: { type: 'integer' },
            description: 'Exact seq numbers of finished/noisy tool output messages to offload.',
          },
          refs: {
            type: 'array',
            items: { type: 'string' },
            description: 'Exact tool output refs ("7#2" for 2nd parallel output in seq 7, "7", or callId).',
          },
          callIds: {
            type: 'array',
            items: { type: 'string' },
            description: 'Exact tool callIds to offload without affecting sibling outputs in the same message.',
          },
          items: {
            type: 'array',
            description:
              'Targeted tool outputs to offload with an optional 1-line distilled takeaway kept inline (extract style). Specify `ref`, `callId`, or `seq`.',
            items: {
              type: 'object',
              properties: {
                seq: { type: 'integer', description: 'Message seq number (if targeting whole message).' },
                ref: { type: 'string', description: 'Exact ref such as "7#2", "7", or callId.' },
                callId: { type: 'string', description: 'Exact tool callId.' },
                note: { type: 'string', description: 'Concise 1-line key finding to preserve inline.' },
              },
            },
          },
          throughSeq: {
            type: 'integer',
            description:
              'Optional bulk sweep: offload all eligible non-exempt tool outputs with seq <= throughSeq (automatically skips guidance/memory/skill files, tiny outputs, and keep* filters).',
          },
          keepSeqs: {
            type: 'array',
            items: { type: 'integer' },
            description: 'Optional seq numbers to keep verbatim when using throughSeq.',
          },
          keepRefs: {
            type: 'array',
            items: { type: 'string' },
            description: 'Optional refs ("7#2", "7", or callId) to keep verbatim when using throughSeq.',
          },
          keepCallIds: {
            type: 'array',
            items: { type: 'string' },
            description: 'Optional tool callIds to keep verbatim when using throughSeq.',
          },
          reason: {
            type: 'string',
            description: 'Optional short reason (e.g. "completed", "noise", "superseded").',
          },
        },
      },
    },
    {
      name: 'ctx_fold',
      description:
        'Fold one or more completed conversation ranges (by seq numbers from ctx_status) into structured summaries archived in SQLite FTS5. Uses partial commit: valid ranges commit even if another range is skipped; oversized summaries spill safely to cold files.',
      parameters: {
        type: 'object',
        properties: {
          ranges: {
            type: 'array',
            description: 'Ranges to fold.',
            items: {
              type: 'object',
              properties: {
                startSeq: { type: 'integer' },
                endSeq: { type: 'integer' },
                topic: { type: 'string' },
                summary: { type: 'string' },
                filesChanged: { type: 'array', items: { type: 'string' } },
                decisions: { type: 'array', items: { type: 'string' } },
                openObjectives: { type: 'array', items: { type: 'string' } },
              },
              required: ['startSeq', 'endSeq', 'summary'],
            },
          },
          content: {
            type: 'string',
            description:
              'Alternative compact string format: each block starts with "12-45 Topic" followed by summary lines.',
          },
        },
      },
    },
    {
      name: 'ctx_search',
      description:
        'Full-text search across archived observations, folded blocks, and ledger items in the current session.',
      parameters: {
        type: 'object',
        properties: {
          query: { type: 'string', description: 'Keywords, file path, error message, or identifier.' },
          limit: { type: 'integer', description: 'Maximum hits to return (default 8).' },
        },
        required: ['query'],
      },
    },
    {
      name: 'ctx_restore',
      description:
        'Restore verbatim content of an archived observation (obs_...) or folded block (blk_...), optionally slicing lines or writing to a local file instead of inflating context.',
      parameters: {
        type: 'object',
        properties: {
          id: { type: 'string', description: 'Observation ID (obs_...) or Block ID (blk_...).' },
          maxChars: { type: 'integer', description: 'Optional max characters to return inline (default 24000).' },
          offset: { type: 'integer', description: 'Optional character offset to paginate through large archived observations or folded blocks.' },
          query: { type: 'string', description: 'Optional keyword or regex to return only matching lines (with +/-2 lines context) from the archived item.' },
          toFile: {
            type: 'string',
            description: 'Optional new file path to write full restored content to disk (refuses to overwrite existing files).',
          },
        },
        required: ['id'],
      },
    },
    {
      name: 'ctx_ledger',
      description:
        'Inspect or update the session Anchored Ledger (objectives, decisions, constraints, artifacts). Mark completed objectives done so they never bloat future context.',
      parameters: {
        type: 'object',
        properties: {
          action: { type: 'string', enum: ['list', 'add', 'complete', 'supersede'] },
          kind: { type: 'string', enum: ['objective', 'decision', 'artifact', 'constraint'] },
          id: { type: 'string', description: 'Existing ledger entry ID for complete/supersede.' },
          text: { type: 'string', description: 'Concise item text for add.' },
        },
        required: ['action'],
      },
    },
    {
      name: 'ctx_cache',
      description: 'Inspect prompt-cache hit rate and prefix-repay economics for this session.',
      parameters: {
        type: 'object',
        properties: {},
      },
    },
  ];
}

export function executeLoomTool(
  engine: ContextLoomEngine,
  sessionId: string,
  messages: readonly CanonicalMessage[],
  toolName: string,
  args: Record<string, unknown>,
): { text: string; isError?: boolean } {
  switch (toolName) {
    case 'ctx_status': {
      const verbose = Boolean(args.verbose);
      engine.recordEvent(sessionId, { kind: 'tool_ctx_status', detail: verbose ? 'verbose' : 'brief' });
      return { text: engine.formatStatus(sessionId, messages, verbose) };
    }

    case 'ctx_prune': {
      const seqs = Array.isArray(args.seqs)
        ? args.seqs.filter((n): n is number => typeof n === 'number' && Number.isInteger(n))
        : undefined;
      const refs = Array.isArray(args.refs)
        ? args.refs.filter((s): s is string => typeof s === 'string' && Boolean(s.trim()))
        : undefined;
      const callIds = Array.isArray(args.callIds)
        ? args.callIds.filter((s): s is string => typeof s === 'string' && Boolean(s.trim()))
        : undefined;
      const items = Array.isArray(args.items)
        ? (args.items
            .filter((x): x is Record<string, unknown> => {
              if (!x || typeof x !== 'object') return false;
              const rec = x as Record<string, unknown>;
              return (
                typeof rec.seq === 'number' ||
                (typeof rec.ref === 'string' && Boolean(rec.ref.trim())) ||
                (typeof rec.callId === 'string' && Boolean(rec.callId.trim()))
              );
            })
            .map((x) => ({
              seq: typeof x.seq === 'number' && Number.isInteger(x.seq) ? x.seq : undefined,
              ref: typeof x.ref === 'string' && x.ref.trim() ? x.ref.trim() : undefined,
              callId: typeof x.callId === 'string' && x.callId.trim() ? x.callId.trim() : undefined,
              note: typeof x.note === 'string' ? x.note : undefined,
            })) as PruneItemInput[])
        : undefined;
      const throughSeq =
        typeof args.throughSeq === 'number' && Number.isInteger(args.throughSeq)
          ? args.throughSeq
          : undefined;
      const keepSeqs = Array.isArray(args.keepSeqs)
        ? args.keepSeqs.filter((n): n is number => typeof n === 'number' && Number.isInteger(n))
        : undefined;
      const keepRefs = Array.isArray(args.keepRefs)
        ? args.keepRefs.filter((s): s is string => typeof s === 'string' && Boolean(s.trim()))
        : undefined;
      const keepCallIds = Array.isArray(args.keepCallIds)
        ? args.keepCallIds.filter((s): s is string => typeof s === 'string' && Boolean(s.trim()))
        : undefined;
      const reason = typeof args.reason === 'string' ? args.reason : undefined;

      if (
        (!seqs || seqs.length === 0) &&
        (!refs || refs.length === 0) &&
        (!callIds || callIds.length === 0) &&
        (!items || items.length === 0) &&
        throughSeq === undefined
      ) {
        return {
          text: 'No prune targets provided. Pass `refs` (e.g. ["7#2"]), `callIds`, `seqs` (e.g. [3, 5]), `items` ([{ref, note}]), or `throughSeq`.',
          isError: true,
        };
      }

      const res = engine.prune(sessionId, messages, {
        seqs,
        refs,
        callIds,
        items,
        throughSeq,
        keepSeqs,
        keepRefs,
        keepCallIds,
        reason,
      });
      const discardCount = res.discardCount ?? res.pruned.filter((p) => !p.note).length;
      const extractCount = res.extractCount ?? res.pruned.filter((p) => Boolean(p.note)).length;
      const modeTag =
        res.pruned.length === 0
          ? ''
          : discardCount > 0 && extractCount > 0
            ? 'mixed'
            : extractCount > 0
              ? 'extract'
              : 'discard';
      const detailParts: string[] = [];
      if (res.queued?.length) detailParts.push(`queued=${res.queued.length}`);
      if (modeTag) detailParts.push(`mode=${modeTag}`, `discard=${discardCount}`, `extract=${extractCount}`);
      if (reason) detailParts.push(`reason=${reason.slice(0, 80)}`);
      else if (res.pruned.length > 0) detailParts.push(`refs=${res.pruned.map((p) => p.ref ?? p.seq).join(',')}`);
      else if (!res.queued?.length) detailParts.push('skipped');
      engine.recordEvent(sessionId, {
        kind: 'tool_ctx_prune',
        tokensSaved: res.totalTokensSaved,
        itemsAffected: res.pruned.length,
        detail: detailParts.join(';'),
      });
      const tinyNote =
        res.skippedTinyCount && res.skippedTinyCount > 0
          ? ` (${res.skippedTinyCount} tiny/negative-savings skipped)`
          : '';
      const lines: string[] = [
        res.queued?.length
          ? `Prune deferred: ${res.queued.length} queued to preserve the hot cache. Prefix unchanged until batch commit, fold, pressure or cold start. ${res.skipped.length} skipped.`
          : `Prune complete: ${res.pruned.length} pruned, ${res.skipped.length} skipped${tinyNote}, ~${formatTokenCount(res.totalTokensSaved)} tokens saved.`,
      ];
      for (const p of res.queued ?? []) lines.push(`  + queued ref ${p.ref} (${p.toolName})`);
      for (const p of res.pruned) {
        const label = p.ref ? `ref ${p.ref}` : `seq ${p.seq}`;
        lines.push(
          `  + ${label} -> ${p.obsId} (${p.toolName}${p.target ? ` ${p.target}` : ''}): saved ~${formatTokenCount(p.tokensSaved ?? 0)} tok${p.note ? ` | note: ${p.note}` : ''}`,
        );
      }
      for (const s of res.skipped) {
        const label = s.ref ? `ref ${s.ref}` : s.callId ? `callId ${s.callId}` : `seq ${s.seq}`;
        lines.push(`  - skipped ${label}: ${s.reason}`);
      }
      return { text: lines.join('\n'), isError: res.pruned.length === 0 && !res.queued?.length };
    }

    case 'ctx_fold': {
      let ranges: FoldRangeInput[] = [];
      if (Array.isArray(args.ranges) && args.ranges.length > 0) {
        ranges = args.ranges as FoldRangeInput[];
      } else if (typeof args.content === 'string' && args.content.trim().length > 0) {
        ranges = parseFoldInput(args.content);
      }
      if (ranges.length === 0) {
        return { text: 'No valid fold ranges provided. Pass `ranges` array or `content` string.', isError: true };
      }
      const res = engine.fold(sessionId, messages, ranges);
      engine.recordEvent(sessionId, {
        kind: 'tool_ctx_fold',
        tokensSaved: res.totalTokensSaved,
        itemsAffected: res.committed.length,
        detail:
          res.committed.length > 0
            ? res.committed.map((c) => `${c.startSeq}-${c.endSeq}`).join(',')
            : 'skipped',
      });
      const lines: string[] = [
        `Fold complete: ${res.committed.length} committed, ${res.skipped.length} skipped, ~${formatTokenCount(res.totalTokensSaved)} tokens saved.`,
      ];
      for (const c of res.committed) {
        lines.push(
          `  + ${c.blockId} (seq ${c.startSeq}-${c.endSeq}): saved ~${formatTokenCount(c.tokensSaved ?? 0)} tok${c.spillFilePath ? ` [full summary: ${c.spillFilePath}]` : ''}`,
        );
      }
      for (const s of res.skipped) {
        lines.push(`  - skipped seq ${s.startSeq}-${s.endSeq}: ${s.reason}`);
      }
      return { text: lines.join('\n'), isError: res.committed.length === 0 };
    }

    case 'ctx_search': {
      const query = typeof args.query === 'string' ? args.query : '';
      const limit = typeof args.limit === 'number' ? Math.max(1, Math.min(25, args.limit)) : 8;
      const hits = engine.search(sessionId, query, limit);
      let searchDetail = query.slice(0, 120);
      if (hits.length > 0) {
        let maxSpan = 0;
        let rescuedHits = 0;
        for (const h of hits) {
          if (h.refType === 'observation' || h.refType === 'block') {
            const rc = engine.classifyRecall(
              sessionId,
              h.refId,
              messages,
              h.snippet.length,
              estimateTextTokens(h.snippet),
              { markRestored: false },
            );
            if (rc.classification === 'rescued') rescuedHits++;
            if (rc.tokensBehindHead > maxSpan) maxSpan = rc.tokensBehindHead;
          }
        }
        searchDetail = `q=${query.slice(0, 60)};rescued_hits=${rescuedHits};max_span=${maxSpan}`;
      }
      engine.recordEvent(sessionId, {
        kind: 'tool_ctx_search',
        itemsAffected: hits.length,
        detail: searchDetail,
      });
      if (hits.length === 0) {
        return { text: `No archive matches for "${query}".` };
      }
      const lines = [`Found ${hits.length} match(es) for "${query}":`];
      for (const h of hits) {
        lines.push(`- [${h.refType}] ${h.refId} | ${h.title}\n  ${h.snippet}`);
      }
      return { text: lines.join('\n') };
    }

    case 'ctx_restore': {
      const id = typeof args.id === 'string' ? args.id.trim() : '';
      const maxChars =
        typeof args.maxChars === 'number' && Number.isFinite(args.maxChars) && args.maxChars > 0
          ? args.maxChars
          : 24_000;
      const offset =
        typeof args.offset === 'number' && Number.isFinite(args.offset) && args.offset >= 0
          ? args.offset
          : undefined;
      const query = typeof args.query === 'string' && args.query.trim() ? args.query.trim() : undefined;
      const toFile = typeof args.toFile === 'string' && args.toFile.trim() ? args.toFile.trim() : undefined;
      const out = engine.restore(sessionId, id, { maxChars, offset, query, toFile });
      let restoreDetail = id;
      if (!out.isError && (id.startsWith('obs_') || id.startsWith('blk_'))) {
        const recalledTokens = estimateTextTokens(out.text);
        const rc = engine.classifyRecall(sessionId, id, messages, out.text.length, recalledTokens);
        restoreDetail = [
          `id=${id}`,
          `class=${rc.classification}`,
          `reason=${rc.reason}`,
          `span=${rc.tokensBehindHead}`,
          `orig=${rc.currentOriginalTokens}`,
          `win=${rc.contextWindowTokens}`,
          `chars=${rc.recalledChars}`,
          `tokens=${rc.recalledTokens}`,
          `archive_orig=${rc.archivedOriginalTokens}`,
          `archive_seq=${rc.archivedSeq}`,
        ].join(';');
      }
      engine.recordEvent(sessionId, {
        kind: 'tool_ctx_restore',
        itemsAffected: out.isError ? 0 : 1,
        detail: restoreDetail,
      });
      return out;
    }

    case 'ctx_ledger': {
      const action = String(args.action || 'list');
      engine.recordEvent(sessionId, { kind: 'tool_ctx_ledger', detail: action });
      if (action === 'list') {
        const rendered = engine.ledger.renderActiveSummary(sessionId, 40);
        return { text: rendered || 'Active ledger is empty.' };
      }
      if (action === 'add') {
        const kind = (args.kind as LedgerKind) || 'objective';
        const text = typeof args.text === 'string' ? args.text : '';
        if (!text.trim()) return { text: '`text` is required for action="add".', isError: true };
        const entry = engine.ledger.upsert(sessionId, kind, text);
        return { text: `Added ${entry.kind} ${entry.id}: ${entry.text}` };
      }
      if (action === 'complete' || action === 'supersede') {
        const id = typeof args.id === 'string' ? args.id : '';
        const status: LedgerStatus = action === 'complete' ? 'done' : 'superseded';
        const updated = engine.ledger.setStatus(sessionId, id, status);
        if (!updated) return { text: `Ledger item "${id}" not found.`, isError: true };
        return { text: `Marked ${updated.id} as ${updated.status}: ${updated.text}` };
      }
      return { text: `Unknown ledger action "${action}".`, isError: true };
    }

    case 'ctx_cache': {
      const summary = engine.cache.getSummary(sessionId);
      const obs = engine.getObservabilitySummary({ sessionId });
      engine.recordEvent(sessionId, { kind: 'tool_ctx_cache' });
      return {
        text: [
          `Prompt Cache Ledger (${summary.totalRequests} requests):`,
          engine.formatCacheLifetime(sessionId),
          `- Hit rate: ${(summary.hitRate * 100).toFixed(1)}% (cached=${formatTokenCount(summary.totalCachedTokens)}, uncached_in=${formatTokenCount(summary.totalInputTokens)}, out=${formatTokenCount(summary.totalOutputTokens)})`,
          `- Repay from epoch masking: ${formatTokenCount(summary.epochMaskRepayTokens)} tok`,
          `- Repay from manual folding: ${formatTokenCount(summary.foldRepayTokens)} tok`,
          `- Unattributed upstream TTL/rewrite misses: ${summary.upstreamMissCount}`,
          `- Cleanup actions: nudges=${obs.nudgesInjected} (harvest ${(obs.harvestRate * 100).toFixed(0)}%), ctx_prune=${obs.pruneCalls} (-${formatTokenCount(obs.totalTokensSavedByPrune)}), ctx_fold=${obs.foldCalls} (-${formatTokenCount(obs.totalTokensSavedByFold)}), emergency=${obs.emergencyMasks}`,
        ].join('\n'),
      };
    }

    default:
      return { text: `Unknown ContextLoom tool: ${toolName}`, isError: true };
  }
}

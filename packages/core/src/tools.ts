import type { ContextLoomEngine } from './engine.js';
import { parseFoldInput } from './folder.js';
import { formatTokenCount } from './tokens.js';
import type { CanonicalMessage, FoldRangeInput, LedgerKind, LedgerStatus } from './types.js';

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
        'Show current Context Loom token usage, watermark ratio, masked observations, folded blocks, and active ledger count.',
      parameters: {
        type: 'object',
        properties: {
          verbose: { type: 'boolean', description: 'Include per-span sequence breakdown.' },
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
      return { text: engine.formatStatus(sessionId, messages, verbose) };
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
      return engine.restore(sessionId, id, { maxChars, offset, query, toFile });
    }

    case 'ctx_ledger': {
      const action = String(args.action || 'list');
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
      return {
        text: [
          `Prompt Cache Ledger (${summary.totalRequests} requests):`,
          `- Hit rate: ${(summary.hitRate * 100).toFixed(1)}% (cached=${formatTokenCount(summary.totalCachedTokens)}, uncached_in=${formatTokenCount(summary.totalInputTokens)}, out=${formatTokenCount(summary.totalOutputTokens)})`,
          `- Repay from epoch masking: ${formatTokenCount(summary.epochMaskRepayTokens)} tok`,
          `- Repay from manual folding: ${formatTokenCount(summary.foldRepayTokens)} tok`,
          `- Unattributed upstream TTL/rewrite misses: ${summary.upstreamMissCount}`,
        ].join('\n'),
      };
    }

    default:
      return { text: `Unknown ContextLoom tool: ${toolName}`, isError: true };
  }
}

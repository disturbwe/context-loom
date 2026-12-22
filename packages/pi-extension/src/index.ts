import { randomBytes } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  computeSpanHash,
  ContextLoomEngine,
  createLoomStore,
  estimateConversationTokens,
  estimateTextTokens,
  executeLoomTool,
  getDefaultPricingCatalog,
  getLoomToolSchemas,
  resolveDefaultDataDir,
  type CanonicalMessage,
  type ContextLoomConfig,
  type LoomStore,
} from '@context-loom/core';
import {
  decodePiMessages,
  encodePiMessages,
  isPiSpecialRole,
  type PiAgentMessageLike,
} from '@context-loom/codecs';

/**
 * Resolve the shared Context Loom data directory for Pi:
 * explicit option > config.json `dataDir` (under CONTEXT_LOOM_DIR or ~/.context-loom) > default dir.
 * Keeps Pi, proxy, and MCP pointed at the exact same SQLite database.
 */
function readPiConfig() {
  try {
    return JSON.parse(fs.readFileSync(path.join(resolveDefaultDataDir(), 'config.json'), 'utf8')) as {
      dataDir?: string; engine?: Partial<ContextLoomConfig>;
    };
  } catch {
    return {};
  }
}

export function resolvePiDataDir(explicitDataDir?: string, config = readPiConfig()): string {
  if (explicitDataDir && explicitDataDir.trim()) {
    return explicitDataDir.trim();
  }
  const raw = typeof config?.dataDir === 'string' ? config.dataDir.trim() : '';
  if (!raw) return resolveDefaultDataDir();
  return raw.startsWith('~/') ? path.join(os.homedir(), raw.slice(2)) : raw;
}

/**
 * Minimal structural typing for Pi 1.10.0+ ExtensionAPI so @context-loom/pi-extension
 * has zero build-time coupling to a specific Pi release or SHA-256 hash.
 */
export interface PiExtensionContextLike {
  cwd?: string;
  model?: { id?: string; provider?: string; contextWindow?: number };
  sessionManager?: {
    getSessionId?: () => string;
    getSessionFile?: () => string | undefined;
  };
  ui?: {
    notify?: (message: string, level?: 'info' | 'warning' | 'error') => void;
    setStatus?: (key: string, text: string | undefined) => void;
  };
}

export interface PiExtensionAPILike {
  on(event: string, handler: (event: any, ctx: PiExtensionContextLike) => unknown): unknown;
  registerTool(def: {
    name: string;
    label: string;
    description: string;
    promptSnippet?: string;
    promptGuidelines?: string[];
    parameters: Record<string, unknown>;
    execute: (
      toolCallId: string,
      params: Record<string, unknown>,
      signal: AbortSignal | undefined,
      onUpdate: unknown,
      ctx: PiExtensionContextLike,
    ) => Promise<{ content: Array<{ type: 'text'; text: string }>; isError?: boolean; details?: unknown }>;
  }): void;
  registerCommand?: (
    name: string,
    def: {
      description: string;
      handler: (args: string, ctx: PiExtensionContextLike) => Promise<void> | void;
    },
  ) => void;
}

export interface PiExtensionOptions {
  dataDir?: string;
  config?: Partial<ContextLoomConfig>;
  store?: LoomStore;
}

const TOOL_SNIPPETS: Record<string, string> = {
  ctx_status: 'Inspect context token budget, noise-ranked prunable tool outputs (ctx_prune), foldable seq ranges (ctx_fold), and ledger status.',
  ctx_prune: 'Preferred routine cleanup: offload finished/noisy tool outputs by ref ("7#2"), callId, or seq (discard or keep a 1-line distilled note inline; verbatim archived in SQLite).',
  ctx_fold: 'Fold thoroughly finished old sub-task seq ranges into structured SQLite-backed summaries (use sparingly; prefer ctx_prune for routine cleanup).',
  ctx_search: 'Full-text search archived tool outputs, folded blocks, and ledger entries.',
  ctx_restore: 'Restore verbatim archived observation (obs_...) or folded block (blk_...) inline or to a file.',
  ctx_ledger: 'Inspect or update active objectives/decisions/artifacts/constraints; mark completed objectives done.',
  ctx_cache: 'Inspect prompt-cache hit rate and prefix-repay economics.',
};

const FOLD_GUIDELINES = [
  'Context Loom batches small ctx_prune requests to preserve a hot prefix. Stale outputs can be archived when the cache expires or context pressure is high. Queued requests need no repetition.',
  'Act promptly when you see a `[ContextLoom Note: Cleanup Recommended / URGENT ...]` at the end of a turn (or after finishing a large exploration/sub-task): prefer `ctx_prune` FIRST (1-line `note` extract or discard `[stale]`/`[log]` outputs via exact `ref` like `"7#2"` or `seq`) so your reasoning stays intact. Reserve `ctx_fold` only for thoroughly finished old sub-tasks or high-watermark / tier-cliff pressure. Skip only items actively needed for the current step.',
  'Never prune AGENTS.md, SOUL.md, MEMORY.md, or rules/*.md. Active SKILL.md files are hot-protected. Stale duplicate reads and older skills may be unloaded as [stale] / [skill] when they are no longer needed.',
  'When folding with `ctx_fold`, preserve exact file paths with line numbers, function/type signatures, key numbers/error codes, decisions, and open objectives verbatim.',
  'Everything pruned or folded is archived verbatim in SQLite FTS5; use `ctx_search` before `ctx_restore` whenever you need exact archived details.',
];

export function createPiExtension(options: PiExtensionOptions = {}) {
  return async function contextLoomPiExtension(pi: PiExtensionAPILike): Promise<{
    engine: ContextLoomEngine;
    getLastCanonical: (sessionId: string) => CanonicalMessage[];
  }> {
    const config = readPiConfig();
    const resolvedDataDir = resolvePiDataDir(options.dataDir, config);
    const store = options.store ?? (await createLoomStore(resolvedDataDir));
    const engine = new ContextLoomEngine(store, { coldAfterSec: config?.engine?.coldAfterSec, ...options.config });

    const latestCanonicalBySession = new Map<string, CanonicalMessage[]>();
    const lastPrefixHashBySession = new Map<string, string>();

    const resolveSessionId = (ctx?: PiExtensionContextLike): string => {
      return ctx?.sessionManager?.getSessionId?.() || 'pi-default-session';
    };

    // 1. Register all 6 Context Loom tools natively in Pi with promptSnippet + promptGuidelines
    for (const schema of getLoomToolSchemas()) {
      pi.registerTool({
        name: schema.name,
        label: schema.name,
        description: schema.description,
        promptSnippet: TOOL_SNIPPETS[schema.name] ?? schema.description,
        promptGuidelines: schema.name === 'ctx_fold' ? FOLD_GUIDELINES : undefined,
        parameters: schema.parameters,
        async execute(_toolCallId, params, _signal, _onUpdate, ctx) {
          const sid = resolveSessionId(ctx);
          const msgs = latestCanonicalBySession.get(sid) ?? [];
          const res = executeLoomTool(engine, sid, msgs, schema.name, params ?? {});
          return {
            content: [{ type: 'text', text: res.text }],
            details: { tool: schema.name, sessionId: sid },
            isError: res.isError,
          };
        },
      });
    }

    // 2. Native `context` hook — runs IN-PROCESS before every LLM call (zero HTTP proxy!)
    pi.on('context', (event: { messages: PiAgentMessageLike[] }, ctx) => {
      const sid = resolveSessionId(ctx);
      const rawPiMessages = Array.isArray(event?.messages) ? event.messages : [];
      const canonical = decodePiMessages(rawPiMessages);
      latestCanonicalBySession.set(sid, canonical);

      const rawContextWindow =
        typeof ctx?.model?.contextWindow === 'number' && ctx.model.contextWindow > 0
          ? ctx.model.contextWindow
          : undefined;

      // Guard against long-context pricing cliffs (e.g. codex/gpt-6.3-astra reporting 1.05M
      // window when pricing doubles after 272K) unless caller explicitly overrode contextWindowTokens.
      let contextWindow = rawContextWindow;
      if (
        rawContextWindow !== undefined &&
        options.config?.contextWindowTokens === undefined &&
        ctx?.model?.id
      ) {
        const resolvedPrice = getDefaultPricingCatalog().resolve(ctx.model.id);
        const firstTier = resolvedPrice?.pricing.tiers?.[0];
        if (firstTier && firstTier.minPromptTokens > 0 && rawContextWindow > firstTier.minPromptTokens) {
          contextWindow = Math.min(rawContextWindow, firstTier.minPromptTokens);
        }
      }

      const mat = engine.materialize(sid, canonical, {
        agent: 'pi',
        model: ctx?.model?.id,
        workspace: ctx?.cwd,
        contextWindowOverride: contextWindow,
      });

      lastPrefixHashBySession.set(sid, mat.prefixHash);

      if (ctx?.ui?.setStatus) {
        const pct = (mat.watermarkRatio * 100).toFixed(0);
        const saved = mat.tokensSaved > 0 ? ` (-${Math.round(mat.tokensSaved / 1000)}K)` : '';
        ctx.ui.setStatus('context-loom', `loom:${pct}%${saved}`);
      }

      const outMessages = [...mat.messages];

      // Tail-only structured cleanup nudge (zero prefix cache invalidation; cooldown/backoff managed by engine).
      // In Pi tool loops, the tail message is usually `role: 'tool'` (`toolResult`), so support
      // attaching to genuine `user` turns AND `toolResult` turns, while NEVER mutating Pi special
      // host messages (`bashExecution`, `compactionSummary`, `branchSummary`, `custom`).
      if (mat.advisory) {
        const tailIdx = outMessages.length - 1;
        const tail = outMessages[tailIdx];
        const tailOrig = tail?.rawVendor?.piMessage as PiAgentMessageLike | undefined;
        const noteText = `\n\n[ContextLoom Note: ${mat.advisory}]`;
        let delivered = false;

        const isGenuineUserTail = Boolean(
          tail &&
            tail.role === 'user' &&
            tail.kind !== 'folded_block' &&
            (!tailOrig || !isPiSpecialRole(tailOrig.role)),
        );

        if (isGenuineUserTail && tail) {
          outMessages[tailIdx] = {
            ...tail,
            parts: [...tail.parts, { type: 'text', text: noteText }],
            rawVendor: undefined, // force re-encode of genuine user tail message only
          };
          delivered = true;
        } else if (tail && tail.role === 'tool') {
          const nextParts = [...tail.parts];
          for (let pIdx = nextParts.length - 1; pIdx >= 0; pIdx--) {
            const part = nextParts[pIdx]!;
            if (part.type === 'tool_result') {
              nextParts[pIdx] = {
                ...part,
                content: `${part.content}${noteText}`,
                rawVendor: undefined,
              };
              outMessages[tailIdx] = {
                ...tail,
                parts: nextParts,
              };
              delivered = true;
              break;
            }
          }
        }

        if (delivered) {
          engine.recordEvent(sid, {
            kind: 'nudge_injected',
            tokensBefore: mat.calibratedTokens,
            detail: `tier=${mat.advisoryTier ?? 'unknown'};compressible=${mat.compressibleTokens}`,
          });
        }
      }

      const nextMessages = encodePiMessages(outMessages);
      return { messages: nextMessages };
    });

    // 3. Intercept Pi's built-in compaction cleanly (single-writer: eliminates dual-compaction conflict!)
    pi.on(
      'session_before_compact',
      (
        event: {
          preparation?: {
            firstKeptEntryId?: string;
            tokensBefore?: number;
            messagesToSummarize?: PiAgentMessageLike[];
            turnPrefixMessages?: PiAgentMessageLike[];
            previousSummary?: string;
          };
        },
        ctx,
      ) => {
        const prep = event?.preparation;
        const firstKeptEntryId = prep?.firstKeptEntryId;
        if (!firstKeptEntryId) return undefined;

        // Never hijack compaction when backed by a non-persistent in-memory store:
        // archived blocks/observations would vanish on restart despite checkpoint claims.
        if (store.backend !== 'sqlite') {
          return undefined;
        }

        const sid = resolveSessionId(ctx);
        const prepToSummarize = Array.isArray(prep?.messagesToSummarize) ? prep.messagesToSummarize : [];
        const prepTurnPrefix = Array.isArray(prep?.turnPrefixMessages) ? prep.turnPrefixMessages : [];
        const prepRaw = [...prepToSummarize, ...prepTurnPrefix];
        const snapshotCanonical = latestCanonicalBySession.get(sid) ?? [];

        // If both Pi's preparation range AND our in-memory snapshot are empty (e.g. cold-reopened session
        // compacting before any context turn), hand compaction back to Pi's native compactor instead of
        // emitting a bogus `Messages archived: 0` checkpoint.
        if (prepRaw.length === 0 && snapshotCanonical.length === 0) {
          return undefined;
        }

        const canonical = prepRaw.length > 0 ? decodePiMessages(prepRaw) : snapshotCanonical;

        engine.materialize(sid, canonical, {
          agent: 'pi',
          model: ctx?.model?.id,
          workspace: ctx?.cwd,
          forceMask: true,
          suppressAdvisory: true,
        });

        const baseSummary = engine.buildAnchoredCompactionSummary(sid, canonical);
        const prevSummary = typeof prep?.previousSummary === 'string' ? prep.previousSummary.trim() : '';

        const turnHighlights: string[] = [];
        for (const msg of canonical) {
          if (msg.role !== 'user' && msg.role !== 'assistant') continue;
          if (msg.kind === 'host_summary' || msg.kind === 'folded_block') continue;
          const text = msg.parts
            .filter((p): p is Extract<typeof p, { type: 'text' }> => p.type === 'text')
            .map((p) => p.text.trim())
            .filter(Boolean)
            .join(' ')
            .replace(/\s+/g, ' ')
            .trim();
          if (!text) continue;
          const label = msg.role === 'user' ? 'User' : 'Assistant';
          turnHighlights.push(`- [${label} seq ${msg.seq}]: ${text.slice(0, 180)}`);
        }

        const sections: string[] = [baseSummary];
        if (prevSummary) {
          sections.push(`## Prior Compaction Summary\n${prevSummary}`);
        }
        if (turnHighlights.length > 0) {
          sections.push(`## Summarized Messages\n${turnHighlights.slice(-16).join('\n')}`);
        }

        // Archive the verbatim compacted span as an inactive block so un-folded messages remain
        // permanently searchable via ctx_search and restorable via ctx_restore(id="blk_...").
        const compactStartSeq = canonical[0]?.seq ?? 1;
        const compactEndSeq = canonical[canonical.length - 1]?.seq ?? canonical.length;
        const compactBlockId = `blk_compact_${compactStartSeq}_${compactEndSeq}_${randomBytes(3).toString('hex')}`;
        const preArchiveSummary = sections.join('\n\n');
        store.saveBlock({
          blockId: compactBlockId,
          sessionId: sid,
          startSeq: compactStartSeq,
          endSeq: compactEndSeq,
          topic: 'Pi Compaction Archive',
          summaryMarkdown: preArchiveSummary,
          originalMessagesJson: JSON.stringify(canonical),
          originalTokens: estimateConversationTokens(canonical),
          summaryTokens: estimateTextTokens(preArchiveSummary),
          tier: 1,
          createdAt: Date.now(),
          active: false,
          spanHash: computeSpanHash(canonical),
        });
        sections.push(
          `Verbatim compacted span archived as \`${compactBlockId}\` (restore via \`ctx_restore(id="${compactBlockId}")\`).`,
        );

        const summary = sections.join('\n\n');
        const tokensBefore =
          prep?.tokensBefore ??
          canonical.reduce((acc, m) => acc + (m.tokenEstimate ?? 0), 0);

        // Pi is about to rewrite the session prefix and renumber post-compaction messages from seq 1.
        // Deactivate (NEVER delete!) pre-compaction blocks so old seq ranges never auto-substitute on
        // the new timeline while every historical block stays permanently restorable & searchable.
        store.deactivateBlocks(sid);
        engine.resetSessionNudge(sid);

        return {
          compaction: {
            summary,
            firstKeptEntryId,
            tokensBefore,
            estimatedTokensAfter: estimateTextTokens(summary),
            details: { managedBy: 'context-loom', backend: store.backend, compactBlockId },
          },
        };
      },
    );

    // 4. Track real provider usage for accurate prompt-cache hit rate reconciliation
    pi.on('message_end', (event: { message?: { role?: string; usage?: Record<string, unknown> } }, ctx) => {
      const msg = event?.message;
      if (!msg || msg.role !== 'assistant' || !msg.usage || typeof msg.usage !== 'object') return;
      const usage = msg.usage;
      const num = (key: string): number | undefined => {
        const v = usage[key];
        return typeof v === 'number' && Number.isFinite(v) ? v : undefined;
      };
      const rawInput = num('input') ?? num('input_tokens') ?? 0;
      const cacheWrite = num('cacheWrite') ?? num('cache_creation_input_tokens') ?? 0;
      const cacheRead = num('cacheRead') ?? num('cache_read_input_tokens') ?? 0;
      const output = num('output') ?? num('output_tokens') ?? 0;

      // Include cacheWrite in uncached billable input tokens (matching Anthropic & CacheTracker semantics)
      const inputTokens = Math.max(0, rawInput + cacheWrite);
      const cachedTokens = Math.max(0, cacheRead);
      const outputTokens = Math.max(0, output);
      if (inputTokens === 0 && cachedTokens === 0 && outputTokens === 0) return;

      const sid = resolveSessionId(ctx);
      const prefixHash = lastPrefixHashBySession.get(sid) ?? 'init';
      engine.cache.recordUsage(
        sid,
        {
          inputTokens,
          cachedTokens,
          outputTokens,
        },
        prefixHash,
      );
    });

    // 5. Clean ephemeral caches on session shutdown
    pi.on('session_shutdown', () => {
      latestCanonicalBySession.clear();
    });

    // 6. Interactive `/ctx` slash command
    if (pi.registerCommand) {
      pi.registerCommand('ctx', {
        description: 'Inspect Context Loom status, cache hit rate, ledger, or force observation masking',
        handler(args, ctx) {
          const sid = resolveSessionId(ctx);
          const msgs = latestCanonicalBySession.get(sid) ?? [];
          const sub = (args || '').trim().toLowerCase();
          let out: string;
          if (sub === 'cache') {
            out = executeLoomTool(engine, sid, msgs, 'ctx_cache', {}).text;
          } else if (sub === 'ledger') {
            out = executeLoomTool(engine, sid, msgs, 'ctx_ledger', { action: 'list' }).text;
          } else if (sub === 'mask') {
            const mat = engine.materialize(sid, msgs, { forceMask: true });
            out = `Forced observation masking: ${mat.masking.maskedCount} observations masked, ${mat.masking.tokensSaved} tokens saved.`;
          } else {
            out = engine.formatStatus(sid, msgs, sub === 'verbose');
          }
          ctx?.ui?.notify?.(out, 'info');
        },
      });
    }

    return {
      engine,
      getLastCanonical: (sid: string) => latestCanonicalBySession.get(sid) ?? [],
    };
  };
}

export default createPiExtension();

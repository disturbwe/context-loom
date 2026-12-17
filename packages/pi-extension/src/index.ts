import {
  ContextLoomEngine,
  createLoomStore,
  estimateTextTokens,
  executeLoomTool,
  getLoomToolSchemas,
  type CanonicalMessage,
  type ContextLoomConfig,
  type LoomStore,
} from '@context-loom/core';
import {
  decodePiMessages,
  encodePiMessages,
  type PiAgentMessageLike,
} from '@context-loom/codecs';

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
  ctx_status: 'Inspect context token budget, foldable seq ranges, archived observations, and ledger status.',
  ctx_fold: 'Fold completed conversation seq ranges into structured SQLite-backed summaries (partial commit, never all-or-nothing).',
  ctx_search: 'Full-text search archived tool outputs, folded blocks, and ledger entries.',
  ctx_restore: 'Restore verbatim archived observation (obs_...) or folded block (blk_...) inline or to a file.',
  ctx_ledger: 'Inspect or update active objectives/decisions/artifacts/constraints; mark completed objectives done.',
  ctx_cache: 'Inspect prompt-cache hit rate and prefix-repay economics.',
};

const FOLD_GUIDELINES = [
  'Stale large tool outputs outside the hot window are archived automatically by Context Loom on cache-aware epoch boundaries into restorable obs_... stubs.',
  'When a sub-task is completely done or context usage approaches the watermark, call ctx_status to see foldable seq ranges and ctx_fold to summarize completed spans while preserving exact file paths, signatures, decisions, and open objectives.',
  'Use ctx_search before ctx_restore when you need exact details from archived observations or folded blocks.',
];

export function createPiExtension(options: PiExtensionOptions = {}) {
  return async function contextLoomPiExtension(pi: PiExtensionAPILike): Promise<{
    engine: ContextLoomEngine;
    getLastCanonical: (sessionId: string) => CanonicalMessage[];
  }> {
    const store = options.store ?? (await createLoomStore(options.dataDir));
    const engine = new ContextLoomEngine(store, options.config);

    const latestCanonicalBySession = new Map<string, CanonicalMessage[]>();
    const lastPrefixHashBySession = new Map<string, string>();
    const lastAdvisoryTurnBySession = new Map<string, number>();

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

      const contextWindow =
        typeof ctx?.model?.contextWindow === 'number' && ctx.model.contextWindow > 0
          ? ctx.model.contextWindow
          : undefined;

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

      // Tail-only advisory when crossing hard watermark (zero prefix cache invalidation!).
      // In Pi tool loops, the tail message is usually `role: 'tool'` (`toolResult`), so support
      // attaching to both user turns AND toolResult turns, and only burn cooldown when delivered.
      if (mat.advisory) {
        const lastAdvCount = lastAdvisoryTurnBySession.get(sid) ?? -999;
        if (canonical.length - lastAdvCount >= 6) {
          const tailIdx = outMessages.length - 1;
          const tail = outMessages[tailIdx];
          const noteText = `\n\n[ContextLoom Note: ${mat.advisory}]`;
          let delivered = false;

          if (tail && tail.role === 'user') {
            outMessages[tailIdx] = {
              ...tail,
              parts: [...tail.parts, { type: 'text', text: noteText }],
              rawVendor: undefined, // force re-encode of tail message only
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
            lastAdvisoryTurnBySession.set(sid, canonical.length);
          }
        }
      }

      const nextMessages = encodePiMessages(outMessages);
      return { messages: nextMessages };
    });

    // 3. Intercept Pi's built-in compaction cleanly (single-writer: eliminates dual-compaction conflict!)
    pi.on(
      'session_before_compact',
      (event: { preparation?: { firstKeptEntryId?: string; tokensBefore?: number } }, ctx) => {
        const firstKeptEntryId = event?.preparation?.firstKeptEntryId;
        if (!firstKeptEntryId) return undefined;

        const sid = resolveSessionId(ctx);
        const canonical = latestCanonicalBySession.get(sid) ?? [];

        engine.materialize(sid, canonical, {
          agent: 'pi',
          model: ctx?.model?.id,
          workspace: ctx?.cwd,
          forceMask: true,
        });

        const summary = engine.buildAnchoredCompactionSummary(sid, canonical);
        const tokensBefore =
          event?.preparation?.tokensBefore ??
          canonical.reduce((acc, m) => acc + (m.tokenEstimate ?? 0), 0);

        // Pi is about to rewrite the session prefix and renumber post-compaction messages from seq 1.
        // Clear pre-compaction folded blocks (their summaries are already embedded in `summary`)
        // so old seq ranges can never collide with post-compaction turns.
        for (const blk of store.listBlocks(sid)) {
          store.deleteBlock(sid, blk.blockId);
        }
        lastAdvisoryTurnBySession.delete(sid);

        return {
          compaction: {
            summary,
            firstKeptEntryId,
            tokensBefore,
            estimatedTokensAfter: estimateTextTokens(summary),
            details: { managedBy: 'context-loom', backend: store.backend },
          },
        };
      },
    );

    // 4. Track real provider usage for accurate prompt-cache hit rate reconciliation
    pi.on('message_end', (event: { message?: { role?: string; usage?: Record<string, number> } }, ctx) => {
      const msg = event?.message;
      if (!msg || msg.role !== 'assistant' || !msg.usage) return;
      const sid = resolveSessionId(ctx);
      const prefixHash = lastPrefixHashBySession.get(sid) ?? 'init';
      engine.cache.recordUsage(
        sid,
        {
          inputTokens: Number(msg.usage.input ?? 0),
          cachedTokens: Number(msg.usage.cacheRead ?? 0),
          outputTokens: Number(msg.usage.output ?? 0),
        },
        prefixHash,
      );
    });

    // 5. Clean ephemeral caches on session shutdown
    pi.on('session_shutdown', () => {
      latestCanonicalBySession.clear();
      lastAdvisoryTurnBySession.clear();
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

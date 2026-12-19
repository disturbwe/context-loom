import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { createPiExtension, resolvePiDataDir, type PiExtensionAPILike } from '@context-loom/pi-extension';

const tempDirs: string[] = [];

afterEach(() => {
  while (tempDirs.length) fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
});

describe('Native Pi Extension (In-Process, Zero HTTP Proxy)', () => {
  it('registers tools, masks stale tool outputs in context hook, and owns session_before_compact', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'loom-pi-ext-'));
    tempDirs.push(dir);

    const handlers = new Map<string, (ev: any, ctx: any) => any>();
    const tools = new Map<string, any>();
    const commands = new Map<string, any>();
    const statuses: string[] = [];

    const mockPi: PiExtensionAPILike = {
      on(event, handler) {
        handlers.set(event, handler);
      },
      registerTool(def) {
        tools.set(def.name, def);
      },
      registerCommand(name, def) {
        commands.set(name, def);
      },
    };

    const ext = createPiExtension({
      dataDir: dir,
      config: {
        autoMaskMode: 'auto',
        minMaskContextRatio: 0,
        minMaskContextTokens: 0,
        minToolsBetweenEpochs: 0,
        contextWindowTokens: 50_000,
        keepRecentTurns: 1,
        keepRecentToolResults: 1,
        minMaskObservationTokens: 100,
        epochMinSavingsTokens: 500,
      },
    });
    const { engine } = await ext(mockPi);

    expect([...tools.keys()].sort()).toEqual([
      'ctx_cache',
      'ctx_fold',
      'ctx_ledger',
      'ctx_prune',
      'ctx_restore',
      'ctx_search',
      'ctx_status',
    ]);
    expect(commands.has('ctx')).toBe(true);

    const mockCtx = {
      cwd: '/repo',
      model: { id: 'codex/gpt-6.3-astra', provider: 'magpie', contextWindow: 50_000 },
      sessionManager: { getSessionId: () => 'pi_sess_001' },
      ui: {
        setStatus: (_k: string, t: string | undefined) => {
          if (t) statuses.push(t);
        },
        notify: () => {},
      },
    };

    const bigOutput = Array.from({ length: 80 }, (_, i) => `line_${i}: OrderServiceImpl.java:420 price mismatch`).join('\n');
    const contextHandler = handlers.get('context')!;
    const out = contextHandler(
      {
        messages: [
          { role: 'user', content: [{ type: 'text', text: 'Investigate order price mismatch' }], timestamp: 1 },
          { role: 'assistant', content: [{ type: 'toolCall', id: 'tc1', name: 'bash', arguments: { command: 'rg' } }], timestamp: 2 },
          { role: 'toolResult', toolCallId: 'tc1', toolName: 'bash', content: [{ type: 'text', text: bigOutput }], isError: false, timestamp: 3 },
          { role: 'assistant', content: [{ type: 'text', text: 'Checked.' }], timestamp: 4 },
          { role: 'user', content: [{ type: 'text', text: 'Now write the fix' }], timestamp: 5 },
          { role: 'assistant', content: [{ type: 'toolCall', id: 'tc2', name: 'read', arguments: {} }], timestamp: 6 },
          { role: 'toolResult', toolCallId: 'tc2', toolName: 'read', content: [{ type: 'text', text: 'recent file' }], isError: false, timestamp: 7 },
        ],
      },
      mockCtx,
    );

    // Older toolResult tc1 masked to 1-line stub; recent toolResult tc2 preserved verbatim
    expect(out.messages[2].content[0].text).toContain('[ContextLoom archived obs_');
    expect(out.messages[6].content[0].text).toBe('recent file');
    expect(statuses.length).toBe(1);

    // Model calls ctx_search and finds archived line_42
    const searchRes = await tools.get('ctx_search').execute('call_s', { query: 'line_42' }, undefined, undefined, mockCtx);
    expect(searchRes.content[0].text).toContain('obs_');

    // session_before_compact returns anchored summary
    const compactRes = handlers.get('session_before_compact')!({ preparation: { firstKeptEntryId: 'e_last' } }, mockCtx);
    expect(compactRes.compaction.summary).toContain('ContextLoom Anchored Session Checkpoint');
    expect(compactRes.compaction.summary).toContain('Investigate order price mismatch');

    // message_end records cache telemetry
    handlers.get('message_end')!(
      { message: { role: 'assistant', usage: { input: 2000, cacheRead: 18000, output: 300 } } },
      mockCtx,
    );
    const cacheSum = engine.cache.getSummary('pi_sess_001');
    expect(cacheSum.totalCachedTokens).toBe(18000);
    expect(cacheSum.hitRate).toBeCloseTo(0.9, 2);

    // Regression: when hard watermark (>=75%) is crossed inside a tool loop where tail is `toolResult`
    // (NOT `user`), advisory MUST be injected into the tail toolResult content!
    const hugeUserContext = 'context_padding_block '.repeat(7_500); // ~41K tok on 50K window (>80%)
    const highWatermarkOut = contextHandler(
      {
        messages: [
          { role: 'user', content: [{ type: 'text', text: hugeUserContext }], timestamp: 10 },
          { role: 'assistant', content: [{ type: 'toolCall', id: 'tc_adv', name: 'read', arguments: {} }], timestamp: 11 },
          { role: 'toolResult', toolCallId: 'tc_adv', toolName: 'read', content: [{ type: 'text', text: 'file contents' }], isError: false, timestamp: 12 },
        ],
      },
      mockCtx,
    );
    expect(highWatermarkOut.messages[2].role).toBe('toolResult');
    expect(highWatermarkOut.messages[2].content[0].text).toContain('file contents');
    expect(highWatermarkOut.messages[2].content[0].text).toContain('[ContextLoom Note:');
    expect(highWatermarkOut.messages[2].content[0].text).toContain('ctx_fold');

    // Regression: session_before_compact deactivates (NEVER deletes) pre-compaction blocks so post-compaction
    // seq 1..N never collide while ctx_restore and ctx_search permanently remain usable
    const foldRes = engine.fold('pi_sess_001', [
      { id: 'm1', seq: 1, role: 'user', parts: [{ type: 'text', text: 'old turn 1 unique_token_alpha' }] },
      { id: 'm2', seq: 2, role: 'assistant', parts: [{ type: 'text', text: 'old reply 1' }] },
      { id: 'm3', seq: 3, role: 'user', parts: [{ type: 'text', text: 'old turn 2' }] },
    ], [{ startSeq: 1, endSeq: 2, topic: 'Pre-compact span', summary: 'Old summary' }]);
    const oldBlkId = foldRes.committed[0]!.blockId;
    expect(engine.store.listBlocks('pi_sess_001').length).toBe(1);
    handlers.get('session_before_compact')!({ preparation: { firstKeptEntryId: 'e_post' } }, mockCtx);
    expect(engine.store.listBlocks('pi_sess_001').length).toBe(0);
    const restoredOld = await tools.get('ctx_restore').execute('call_r', { id: oldBlkId }, undefined, undefined, mockCtx);
    expect(restoredOld.isError).toBeFalsy();
    expect(restoredOld.content[0].text).toContain('old turn 1 unique_token_alpha');
    const searchOld = await tools.get('ctx_search').execute('call_s2', { query: 'unique_token_alpha' }, undefined, undefined, mockCtx);
    expect(searchOld.content[0].text).toContain(oldBlkId);

    engine.store.close();
  });

  it('returns undefined on cold empty compaction, consumes preparation messages + previousSummary, protects special tail roles, accounts for cacheWrite, and aligns dataDir via config.json', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'loom-pi-ext-fixes-'));
    const sharedDir = fs.mkdtempSync(path.join(os.tmpdir(), 'loom-pi-shared-'));
    tempDirs.push(dir, sharedDir);

    // P2-11: resolvePiDataDir reads config.json under CONTEXT_LOOM_DIR when explicit dataDir is omitted
    const prevEnvDir = process.env.CONTEXT_LOOM_DIR;
    try {
      fs.writeFileSync(path.join(dir, 'config.json'), JSON.stringify({ dataDir: sharedDir }), 'utf8');
      process.env.CONTEXT_LOOM_DIR = dir;
      expect(resolvePiDataDir()).toBe(sharedDir);
      expect(resolvePiDataDir('/explicit/override')).toBe('/explicit/override');
    } finally {
      if (prevEnvDir === undefined) delete process.env.CONTEXT_LOOM_DIR;
      else process.env.CONTEXT_LOOM_DIR = prevEnvDir;
    }

    const handlers = new Map<string, (ev: any, ctx: any) => any>();
    const tools = new Map<string, any>();
    const mockPi: PiExtensionAPILike = {
      on(event, handler) {
        handlers.set(event, handler);
      },
      registerTool(def) {
        tools.set(def.name, def);
      },
    };

    const ext = createPiExtension({
      dataDir: sharedDir,
      config: {
        contextWindowTokens: 50_000,
        keepRecentTurns: 1,
        keepRecentToolResults: 1,
      },
    });
    const { engine } = await ext(mockPi);

    const coldCtx = {
      cwd: '/repo',
      model: { id: 'claude-sonnet-4-6', provider: 'anthropic', contextWindow: 50_000 },
      sessionManager: { getSessionId: () => 'pi_cold_sess' },
    };

    // P0-01: Cold-reopened session compacting with no preparation messages and no snapshot returns undefined
    const coldCompact = handlers.get('session_before_compact')!(
      { preparation: { firstKeptEntryId: 'e_cold', messagesToSummarize: [] } },
      coldCtx,
    );
    expect(coldCompact).toBeUndefined();

    // P0-01: When Pi passes preparation.messagesToSummarize, turnPrefixMessages, and previousSummary on a cold session,
    // consume all three, preserve previousSummary, and archive verbatim compacted span restorable via ctx_restore
    const prepCompact = handlers.get('session_before_compact')!(
      {
        preparation: {
          firstKeptEntryId: 'e_kept_10',
          tokensBefore: 32_000,
          previousSummary: 'Earlier compaction resolved tax rounding bug.',
          messagesToSummarize: [
            { role: 'user', content: [{ type: 'text', text: 'Investigate checkout webhook retry storm' }], timestamp: 100 },
            { role: 'assistant', content: [{ type: 'text', text: 'Found missing idempotency key in WebhookHandler.ts' }], timestamp: 101 },
          ],
          turnPrefixMessages: [
            { role: 'user', content: [{ type: 'text', text: 'Add idempotency key and unit test' }], timestamp: 102 },
          ],
        },
      },
      coldCtx,
    );
    expect(prepCompact).toBeDefined();
    expect(prepCompact.compaction.summary).toContain('Earlier compaction resolved tax rounding bug.');
    expect(prepCompact.compaction.summary).toContain('WebhookHandler.ts');
    const compactBlkId = prepCompact.compaction.details.compactBlockId as string;
    expect(compactBlkId.startsWith('blk_compact_')).toBe(true);
    const restoredCompact = await tools.get('ctx_restore').execute('call_rc', { id: compactBlkId }, undefined, undefined, coldCtx);
    expect(restoredCompact.isError).toBeFalsy();
    expect(restoredCompact.content[0].text).toContain('Investigate checkout webhook retry storm');

    // P2-01: message_end includes cacheWrite in uncached input tokens (~10.0% hit rate, NOT fake 99.0%)
    handlers.get('message_end')!(
      {
        message: {
          role: 'assistant',
          usage: { input: 10, cacheRead: 1000, cacheWrite: 9000, output: 50 },
        },
      },
      coldCtx,
    );
    const cacheSum = engine.cache.getSummary('pi_cold_sess');
    expect(cacheSum.totalInputTokens).toBe(9010);
    expect(cacheSum.totalCachedTokens).toBe(1000);
    expect(cacheSum.hitRate).toBeCloseTo(1000 / 10010, 3);

    // P1-20: High watermark (>=75%) advisory must NEVER mutate a Pi special-role tail message (bashExecution)
    const hugePrompt = 'padding_word '.repeat(12_000); // > 40K tokens on 50K window (>80%)
    const bashTail = {
      role: 'bashExecution',
      command: 'git status -s',
      output: 'M packages/codecs/src/pi_messages.ts',
      exitCode: 0,
      timestamp: 200,
    };
    const compMsg = {
      role: 'compactionSummary',
      summary: 'Summary of earlier work',
      tokensBefore: 20000,
      timestamp: 199,
    };
    const contextOut = handlers.get('context')!(
      {
        messages: [
          compMsg,
          { role: 'user', content: [{ type: 'text', text: hugePrompt }], timestamp: 198 },
          bashTail,
        ],
      },
      coldCtx,
    );
    expect(contextOut.messages[0]).toEqual(compMsg);
    expect(contextOut.messages[2]).toEqual(bashTail);
    expect(contextOut.messages[2].role).toBe('bashExecution');
    expect(contextOut.messages[2].command).toBe('git status -s');

    // P0-01: Non-persistent memory store MUST return undefined from session_before_compact (hand back to Pi native compactor)
    const { createMemoryStore } = await import('@context-loom/core');
    const memStore = createMemoryStore();
    const memHandlers = new Map<string, (ev: any, ctx: any) => any>();
    await createPiExtension({ store: memStore })({
      on(event, fn) {
        memHandlers.set(event, fn);
      },
      registerTool() {},
      registerCommand() {},
    });
    const memCompact = memHandlers.get('session_before_compact')!(
      {
        preparation: {
          firstKeptEntryId: 'e_mem_1',
          messagesToSummarize: [{ role: 'user', content: [{ type: 'text', text: 'Hello' }], timestamp: 1 }],
        },
      },
      { sessionManager: { getSessionId: () => 'pi_mem_sess' } },
    );
    expect(memCompact).toBeUndefined();
    memStore.close();

    engine.store.close();
  });

  it('caps Pi contextWindow for codex/gpt-6.3-astra at its 272K pricing cliff unless explicitly overridden', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'loom-pi-tier-cap-'));
    tempDirs.push(dir);
    const handlers = new Map<string, (ev: any, ctx: any) => any>();
    const ext = createPiExtension({ dataDir: dir });
    const { engine } = await ext({
      on(event, fn) {
        handlers.set(event, fn);
      },
      registerTool() {},
      registerCommand() {},
    });

    const astraCtx = {
      cwd: '/repo',
      model: { id: 'codex/gpt-6.3-astra', provider: 'openai', contextWindow: 1_050_000 },
      sessionManager: { getSessionId: () => 'pi_astra_cap' },
    };

    // ~65K compressible tokens must stay silent under large-batch strategy while window caps at 272K
    const chunk = 'payload token data line\n'.repeat(3_500);
    const out = handlers.get('context')!(
      {
        messages: [
          { role: 'user', content: [{ type: 'text', text: 'Check logs' }], timestamp: 1 },
          { role: 'assistant', content: [{ type: 'toolCall', id: 'c1', name: 'read_file', arguments: { Path: '/repo/a.ts' } }], timestamp: 2 },
          { role: 'toolResult', toolCallId: 'c1', toolName: 'read_file', content: [{ type: 'text', text: chunk }], timestamp: 3 },
          { role: 'user', content: [{ type: 'text', text: 'Next' }], timestamp: 4 },
        ],
      },
      astraCtx,
    );
    expect(out.messages.length).toBe(4);
    const report = engine.getMetricsReport({ since: 'all' });
    // Session recorded without error and no premature nudge injected
    expect(report.agency.nudgesInjected).toBe(0);
    // Verify effective window stored on engine via formatStatus
    const status = engine.formatStatus('pi_astra_cap', []);
    expect(status).toContain('/ 272.0K');
    engine.store.close();
  });
});

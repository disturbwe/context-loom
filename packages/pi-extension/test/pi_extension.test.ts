import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { createPiExtension, type PiExtensionAPILike } from '@context-loom/pi-extension';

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

    // Regression: session_before_compact clears pre-compaction blocks so post-compaction seq 1..N never collide
    engine.fold('pi_sess_001', [
      { id: 'm1', seq: 1, role: 'user', parts: [{ type: 'text', text: 'old turn 1' }] },
      { id: 'm2', seq: 2, role: 'assistant', parts: [{ type: 'text', text: 'old reply 1' }] },
      { id: 'm3', seq: 3, role: 'user', parts: [{ type: 'text', text: 'old turn 2' }] },
    ], [{ startSeq: 1, endSeq: 2, topic: 'Pre-compact span', summary: 'Old summary' }]);
    expect(engine.store.listBlocks('pi_sess_001').length).toBe(1);
    handlers.get('session_before_compact')!({ preparation: { firstKeptEntryId: 'e_post' } }, mockCtx);
    expect(engine.store.listBlocks('pi_sess_001').length).toBe(0);

    engine.store.close();
  });
});

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  ContextLoomEngine,
  DEFAULT_CONFIG,
  computeMetricsReport,
  computeToolCallSignature,
  createLoomStore,
  executeLoomTool,
  formatMetricsReport,
  listTopPrunableOutputs,
  openReadOnlyLoomStore,
  pruneObservations,
  type CanonicalMessage,
} from '../src/index.js';

const tempDirs: string[] = [];

function makeTempDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'loom-metrics-test-'));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe('Metrics & Evaluation System', () => {
  it('computes exact cache-aware net economics for profitable and negative-ROI sessions', async () => {
    const store = await createLoomStore(makeTempDir());
    const now = Date.now();
    const w = 0.1;

    // Session A: Negative ROI (10 turns, saves 40k on turns 5-10, breaks cache on turn 5 for 60k)
    // grossSaved = 6 * 40k * 0.1 = 24k
    // repayPenalty = 60k * 0.9 = 54k
    // netSaved = 24k - 54k = -30k
    // actual = 100k + 3*(100k*0.1) + 60k + 5*(60k*0.1) = 220k
    // baseline = 220k + (-30k) = 190k
    for (let i = 1; i <= 10; i++) {
      const isCold = i === 1;
      const isBreak = i === 5;
      const saved = i >= 5 ? 40_000 : 0;
      const input = isCold ? 100_000 : isBreak ? 60_000 : 0;
      const cached = isCold || isBreak ? 0 : i < 5 ? 100_000 : 60_000;
      store.recordTurnMetric({
        sessionId: 'sess-neg',
        requestSeq: i,
        agent: 'agent-a',
        model: 'model-x',
        originalTokens: 100_000,
        materializedTokens: 100_000 - saved,
        calibratedTokens: 100_000 - saved,
        savedTokens: saved,
        compressibleTokens: 40_000,
        watermarkRatio: (100_000 - saved) / 200_000,
        inputTokens: input,
        cachedTokens: cached,
        outputTokens: 500,
        prefixHash: isBreak ? 'h2' : 'h1',
        prefixMutated: isBreak,
        mutationReason: isCold ? 'cold_start' : isBreak ? 'epoch_mask_repay' : 'cache_hit',
        repayTokens: isBreak ? 60_000 : 0,
        materializeMs: i * 2,
        synthesizedToolResults: i === 2 ? 1 : 0,
        droppedOrphanToolResults: i === 3 ? 2 : 0,
        retryCount: i === 4 ? 1 : 0,
        hostSummaryCount: 0,
        redundantRereadCount: 0,
        contextWindowTokens: 200_000,
        createdAt: now - (30 - i) * 1000,
      });
    }

    // Session B: Profitable ROI (25 turns, saves 40k on turns 5-25, breaks cache on turn 5 for 60k)
    // grossSaved = 21 * 40k * 0.1 = 84k
    // repayPenalty = 60k * 0.9 = 54k
    // netSaved = 84k - 54k = +30k
    // actual = 100k + 30k + 60k + 20*6k = 310k
    // baseline = 310k + 30k = 340k
    for (let i = 1; i <= 25; i++) {
      const isCold = i === 1;
      const isBreak = i === 5;
      const saved = i >= 5 ? 40_000 : 0;
      const input = isCold ? 100_000 : isBreak ? 60_000 : 0;
      const cached = isCold || isBreak ? 0 : i < 5 ? 100_000 : 60_000;
      store.recordTurnMetric({
        sessionId: 'sess-pos',
        requestSeq: i,
        agent: 'agent-b',
        model: 'model-y',
        originalTokens: 100_000,
        materializedTokens: 100_000 - saved,
        calibratedTokens: 100_000 - saved,
        savedTokens: saved,
        compressibleTokens: 40_000,
        watermarkRatio: (100_000 - saved) / 200_000,
        inputTokens: input,
        cachedTokens: cached,
        outputTokens: 300,
        prefixHash: isBreak ? 'p2' : 'p1',
        prefixMutated: isBreak,
        mutationReason: isCold ? 'cold_start' : isBreak ? 'fold_repay' : 'cache_hit',
        repayTokens: isBreak ? 60_000 : 0,
        materializeMs: 5,
        synthesizedToolResults: 0,
        droppedOrphanToolResults: 0,
        retryCount: 0,
        hostSummaryCount: 0,
        redundantRereadCount: 0,
        contextWindowTokens: 200_000,
        createdAt: now - (30 - i) * 1000,
      });
    }

    const report = computeMetricsReport(store, { since: '24h', cachedInputWeight: w, nowMs: now });
    expect(report.dataQuality).toBe('exact');
    expect(report.economics.profitableSessions).toBe(1);
    expect(report.economics.negativeRoiSessions).toBe(1);
    expect(report.economics.profitableSessionRate).toBeCloseTo(0.5, 4);

    const neg = report.bySession.find((s) => s.sessionId === 'sess-neg')!;
    expect(neg.roiStatus).toBe('negative');
    expect(neg.grossSavedEquivTokens).toBe(24_000);
    expect(neg.repayPenaltyEquivTokens).toBe(54_000);
    expect(neg.netSavedEquivTokens).toBe(-30_000);
    expect(neg.actualEquivInputTokens).toBe(220_000);
    expect(neg.baselineEquivInputTokens).toBe(190_000);
    expect(neg.netSavingsRate).toBeCloseTo(-30_000 / 190_000, 4);

    const pos = report.bySession.find((s) => s.sessionId === 'sess-pos')!;
    expect(pos.roiStatus).toBe('profitable');
    expect(pos.grossSavedEquivTokens).toBe(84_000);
    expect(pos.repayPenaltyEquivTokens).toBe(54_000);
    expect(pos.netSavedEquivTokens).toBe(30_000);
    expect(pos.actualEquivInputTokens).toBe(310_000);
    expect(pos.baselineEquivInputTokens).toBe(340_000);
    expect(pos.netSavingsRate).toBeCloseTo(30_000 / 340_000, 4);

    expect(report.highlights.negativeRoiSessions.map((s) => s.sessionId)).toEqual(['sess-neg']);
    expect(report.highlights.topSavingSessions.map((s) => s.sessionId)).toEqual(['sess-pos']);

    expect(report.reliability.synthesizedToolResults).toBe(1);
    expect(report.reliability.droppedOrphanToolResults).toBe(2);
    expect(report.reliability.retryCount).toBe(1);
    expect(report.reliability.materializeP50Ms).toBeGreaterThan(0);
    expect(report.reliability.materializeP95Ms).toBeGreaterThanOrEqual(report.reliability.materializeP50Ms);
    expect(report.byModel).toHaveLength(2);
    expect(report.byAgent).toHaveLength(2);
    store.close();
  });

  it('detects redundant_reread after prune without ctx_restore, and ignores rereads after ctx_restore', async () => {
    const store = await createLoomStore(makeTempDir());
    const engine = new ContextLoomEngine(store, { autoMaskMode: 'manual' });
    const bigBody = 'alpha line content\n'.repeat(250);

    const baseMessages: CanonicalMessage[] = [
      { id: 'm1', seq: 1, role: 'user', kind: 'human_intent', protected: true, parts: [{ type: 'text', text: 'Inspect config' }] },
      {
        id: 'm2',
        seq: 2,
        role: 'assistant',
        kind: 'tool_call',
        protected: false,
        parts: [{ type: 'tool_call', callId: 'c1', name: 'read_file', argsJson: '{"Path":"/repo/a.ts"}' }],
      },
      {
        id: 'm3',
        seq: 3,
        role: 'tool',
        kind: 'tool_observation',
        protected: false,
        parts: [{ type: 'tool_result', callId: 'c1', name: 'read_file', content: bigBody }],
      },
      {
        id: 'm4',
        seq: 4,
        role: 'assistant',
        kind: 'tool_call',
        protected: false,
        parts: [{ type: 'tool_call', callId: 'c2', name: 'read_file', argsJson: '{"Path":"/repo/b.ts"}' }],
      },
      {
        id: 'm5',
        seq: 5,
        role: 'tool',
        kind: 'tool_observation',
        protected: false,
        parts: [{ type: 'tool_result', callId: 'c2', name: 'read_file', content: bigBody }],
      },
      { id: 'm6', seq: 6, role: 'user', kind: 'human_intent', protected: true, parts: [{ type: 'text', text: 'Continue' }] },
    ];

    engine.materialize('s-reread', baseMessages);
    const pruneRes = engine.prune('s-reread', baseMessages, {
      items: [
        { seq: 3 },
        { seq: 5, note: 'Checked b.ts' },
      ],
    });
    expect(pruneRes.pruned).toHaveLength(2);
    expect(pruneRes.discardCount).toBe(1);
    expect(pruneRes.extractCount).toBe(1);

    const obsB = pruneRes.pruned.find((p) => p.seq === 5)!.obsId!;
    executeLoomTool(engine, 's-reread', baseMessages, 'ctx_restore', { id: obsB });

    const afterMessages: CanonicalMessage[] = [
      ...baseMessages,
      {
        id: 'm7',
        seq: 7,
        role: 'assistant',
        kind: 'tool_call',
        protected: false,
        parts: [
          { type: 'tool_call', callId: 'c3', name: 'read_file', argsJson: '{"Path":"/repo/a.ts"}' },
          { type: 'tool_call', callId: 'c4', name: 'read_file', argsJson: '{"Path":"/repo/b.ts"}' },
        ],
      },
      {
        id: 'm8',
        seq: 8,
        role: 'tool',
        kind: 'tool_observation',
        protected: false,
        parts: [
          { type: 'tool_result', callId: 'c3', name: 'read_file', content: bigBody },
          { type: 'tool_result', callId: 'c4', name: 'read_file', content: bigBody },
        ],
      },
    ];

    engine.materialize('s-reread', afterMessages);
    engine.materialize('s-reread', afterMessages);

    const report = engine.getMetricsReport({ since: 'all' });
    expect(report.memory.redundantRereadCount).toBe(1);
    expect(report.memory.restoreSuccessCalls).toBe(1);
    expect(report.highlights.amnesiaSessions[0]?.sessionId).toBe('s-reread');
    expect(computeToolCallSignature('Read', '{"file_path":"/repo/a.ts","StartLine":1,"EndLine":20}')).toBe(
      'read_file:/repo/a.ts#1-20',
    );
    store.close();
  });

  it('distinguishes in-window recalls from recalls rescued beyond native compaction and after host_summary', async () => {
    const store = await createLoomStore(makeTempDir());
    const engine = new ContextLoomEngine(store, {
      contextWindowTokens: 512_000,
      nativeCompactionRatio: 0.80,
      nativeCompactionTailRatio: 0.25,
      autoMaskMode: 'manual',
    });

    const chunk20k = 'x'.repeat(80_000);

    // Case 1: Ordinary in-window restore (total ~20K << 512K * 0.80 = 409.6K)
    const smallMsgs: CanonicalMessage[] = [
      { id: 'sm_1', seq: 1, role: 'user', kind: 'human_intent', protected: true, parts: [{ type: 'text', text: 'Start small' }] },
      { id: 'sm_2', seq: 2, role: 'assistant', kind: 'tool_call', protected: false, parts: [{ type: 'tool_call', callId: 'sm1', name: 'read_file', argsJson: '{"Path":"/small.ts"}' }] },
      { id: 'sm_3', seq: 3, role: 'tool', kind: 'tool_observation', protected: false, parts: [{ type: 'tool_result', callId: 'sm1', name: 'read_file', content: chunk20k }] },
      { id: 'sm_4', seq: 4, role: 'user', kind: 'human_intent', protected: true, parts: [{ type: 'text', text: 'Next' }] },
    ];
    engine.materialize('s-inwin', smallMsgs);
    const smallPrune = engine.prune('s-inwin', smallMsgs, { seqs: [3] });
    const smallObsId = smallPrune.pruned[0]!.obsId!;
    executeLoomTool(engine, 's-inwin', smallMsgs, 'ctx_restore', { id: smallObsId });

    // Case 2: Rescued beyond native compaction threshold (512K window, original ~480K+, span > 200K)
    const largeMsgs: CanonicalMessage[] = [
      { id: 'lg_1', seq: 1, role: 'user', kind: 'human_intent', protected: true, parts: [{ type: 'text', text: 'Start large' }] },
      { id: 'lg_2', seq: 2, role: 'assistant', kind: 'tool_call', protected: false, parts: [{ type: 'tool_call', callId: 'lg1', name: 'read_file', argsJson: '{"Path":"/early.ts"}' }] },
      { id: 'lg_3', seq: 3, role: 'tool', kind: 'tool_observation', protected: false, parts: [{ type: 'tool_result', callId: 'lg1', name: 'read_file', content: chunk20k }] },
    ];
    engine.materialize('s-rescued', largeMsgs);
    const largePrune = engine.prune('s-rescued', largeMsgs, { seqs: [3] });
    const largeObsId = largePrune.pruned[0]!.obsId!;

    const grownMsgs: CanonicalMessage[] = [...largeMsgs];
    for (let i = 1; i <= 24; i++) {
      grownMsgs.push({
        id: `pad_${i}`,
        seq: 3 + i,
        role: 'tool',
        kind: 'tool_observation',
        protected: false,
        parts: [{ type: 'tool_result', callId: `pad_${i}`, name: 'run_command', content: chunk20k }],
      });
    }
    grownMsgs.push({
      id: 'lg_end',
      seq: 30,
      role: 'user',
      kind: 'human_intent',
      protected: true,
      parts: [{ type: 'text', text: 'Recall early.ts' }],
    });
    engine.materialize('s-rescued', grownMsgs);
    executeLoomTool(engine, 's-rescued', grownMsgs, 'ctx_restore', { id: largeObsId });

    // Case 3: Rescued across host_summary (<CONTEXT_SUMMARY>) even in a small conversation
    const hostMsgs: CanonicalMessage[] = [
      { id: 'hs_1', seq: 1, role: 'user', kind: 'human_intent', protected: true, parts: [{ type: 'text', text: 'Start host' }] },
      { id: 'hs_2', seq: 2, role: 'tool', kind: 'tool_observation', protected: false, parts: [{ type: 'tool_result', callId: 'hs1', name: 'read_file', content: chunk20k }] },
    ];
    engine.materialize('s-hostsum', hostMsgs);
    const hsPrune = engine.prune('s-hostsum', hostMsgs, { seqs: [2] });
    const hsObsId = hsPrune.pruned[0]!.obsId!;
    const afterHostMsgs: CanonicalMessage[] = [
      ...hostMsgs,
      {
        id: 'hs_3',
        seq: 3,
        role: 'user',
        kind: 'host_summary',
        protected: true,
        parts: [{ type: 'text', text: '<CONTEXT_SUMMARY>\nOld turns summarized\n</CONTEXT_SUMMARY>' }],
      },
    ];
    engine.materialize('s-hostsum', afterHostMsgs);
    executeLoomTool(engine, 's-hostsum', afterHostMsgs, 'ctx_restore', { id: hsObsId });

    const report = engine.getMetricsReport({ since: 'all' });
    expect(report.memory.inWindowRecallCount).toBe(1);
    expect(report.memory.rescuedRecallCount).toBe(2);
    // Default ctx_restore inline page size is 24,000 chars per call (+ header)
    expect(report.memory.rescuedRecallChars).toBeGreaterThan(48_000);
    expect(report.memory.rescuedRecallTokens).toBeGreaterThan(10_000);
    expect(report.memory.maxRecallSpanTokens).toBeGreaterThan(200_000);
    expect(report.memory.hostSummaryCount).toBe(1);
    expect(report.memory.estimatedNativeCompactionsAvoided).toBeGreaterThanOrEqual(1);

    const rendered = formatMetricsReport(report);
    expect(rendered).toContain('rescued_beyond_native_compaction=2');
    expect(rendered).toContain('in_window=1');
    store.close();
  });

  it('tracks nudge harvest rate, lag turns, prune mode breakdown, and status detours', async () => {
    const store = await createLoomStore(makeTempDir());
    const now = Date.now();
    store.recordTurnMetric({
      sessionId: 's-ag',
      requestSeq: 1,
      originalTokens: 50_000,
      materializedTokens: 50_000,
      calibratedTokens: 50_000,
      savedTokens: 0,
      compressibleTokens: 20_000,
      watermarkRatio: 0.25,
      inputTokens: 50_000,
      cachedTokens: 0,
      outputTokens: 100,
      prefixHash: 'a1',
      prefixMutated: false,
      mutationReason: 'cold_start',
      repayTokens: 0,
      materializeMs: 3,
      synthesizedToolResults: 0,
      droppedOrphanToolResults: 0,
      retryCount: 0,
      hostSummaryCount: 0,
      redundantRereadCount: 0,
      contextWindowTokens: 200_000,
      createdAt: now - 10_000,
    });
    store.recordLoomEvent({ sessionId: 's-ag', kind: 'nudge_injected', itemsAffected: 1, createdAt: now - 9_000 });
    store.recordTurnMetric({
      sessionId: 's-ag',
      requestSeq: 2,
      originalTokens: 55_000,
      materializedTokens: 55_000,
      calibratedTokens: 55_000,
      savedTokens: 0,
      compressibleTokens: 25_000,
      watermarkRatio: 0.28,
      inputTokens: 5_000,
      cachedTokens: 50_000,
      outputTokens: 100,
      prefixHash: 'a1',
      prefixMutated: false,
      mutationReason: 'cache_hit',
      repayTokens: 0,
      materializeMs: 4,
      synthesizedToolResults: 0,
      droppedOrphanToolResults: 0,
      retryCount: 0,
      hostSummaryCount: 0,
      redundantRereadCount: 0,
      contextWindowTokens: 200_000,
      createdAt: now - 8_000,
    });
    store.recordLoomEvent({ sessionId: 's-ag', kind: 'tool_ctx_status', itemsAffected: 0, createdAt: now - 7_000 });
    store.recordLoomEvent({
      sessionId: 's-ag',
      kind: 'tool_ctx_prune',
      tokensSaved: 10_000,
      itemsAffected: 2,
      detail: 'mode=mixed;discard=1;extract=1',
      createdAt: now - 6_000,
    });
    store.recordLoomEvent({ sessionId: 's-ag', kind: 'nudge_injected', itemsAffected: 1, createdAt: now - 5_000 });

    const report = computeMetricsReport(store, { since: '24h', nowMs: now });
    expect(report.agency.nudgesInjected).toBe(2);
    expect(report.agency.harvestedNudges).toBe(1);
    expect(report.agency.harvestRate).toBeCloseTo(0.5, 4);
    expect(report.agency.avgHarvestLagTurns).toBeCloseTo(1, 4);
    expect(report.agency.prune.mixedCalls).toBe(1);
    expect(report.agency.prune.discardItems).toBe(1);
    expect(report.agency.prune.extractItems).toBe(1);
    expect(report.agency.statusDetourCount).toBe(1);
    expect(report.agency.directCleanupCount).toBe(0);
    store.close();
  });

  it('reads legacy SQLite DB strictly read-only with fallback estimation and migrates idempotently on writable open', async () => {
    const dir = makeTempDir();
    const dbPath = path.join(dir, 'loom.sqlite');
    const sqliteMod = (await import('node:sqlite')) as { DatabaseSync: new (p: string) => any };
    const legacy = new sqliteMod.DatabaseSync(dbPath);
    const now = Date.now();

    legacy.exec(`
      CREATE TABLE sessions (
        session_id TEXT PRIMARY KEY,
        agent TEXT,
        model TEXT,
        workspace TEXT,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
      );
      CREATE TABLE observations (
        obs_id TEXT NOT NULL,
        session_id TEXT NOT NULL,
        msg_seq INTEGER NOT NULL,
        tool_name TEXT NOT NULL,
        call_id TEXT NOT NULL,
        summary_line TEXT NOT NULL,
        content_text TEXT NOT NULL,
        original_tokens INTEGER NOT NULL,
        stub_tokens INTEGER NOT NULL,
        blob_path TEXT,
        created_at INTEGER NOT NULL,
        PRIMARY KEY (session_id, obs_id)
      );
      CREATE TABLE blocks (
        block_id TEXT NOT NULL,
        session_id TEXT NOT NULL,
        start_seq INTEGER NOT NULL,
        end_seq INTEGER NOT NULL,
        topic TEXT NOT NULL,
        summary_text TEXT NOT NULL,
        original_messages_json TEXT NOT NULL,
        original_tokens INTEGER NOT NULL,
        summary_tokens INTEGER NOT NULL,
        tier INTEGER NOT NULL DEFAULT 1,
        created_at INTEGER NOT NULL,
        PRIMARY KEY (session_id, block_id)
      );
      CREATE TABLE cache_events (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        session_id TEXT NOT NULL,
        request_seq INTEGER NOT NULL,
        input_tokens INTEGER NOT NULL,
        cached_tokens INTEGER NOT NULL,
        output_tokens INTEGER NOT NULL,
        prefix_hash TEXT NOT NULL,
        miss_reason TEXT NOT NULL,
        repay_tokens INTEGER NOT NULL DEFAULT 0,
        created_at INTEGER NOT NULL
      );
    `);
    legacy
      .prepare(`INSERT INTO sessions VALUES (?, ?, ?, ?, ?, ?)`)
      .run('legacy-1', 'codex', 'legacy-model', '/ws', now - 10_000, now - 1_000);
    legacy
      .prepare(`INSERT INTO observations VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
      .run('obs_old1', 'legacy-1', 2, 'read_file', 'c1', 'read_file[OK, 200L]', 'hello', 20_000, 100, null, now - 9_000);
    legacy
      .prepare(`INSERT INTO cache_events (session_id, request_seq, input_tokens, cached_tokens, output_tokens, prefix_hash, miss_reason, repay_tokens, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`)
      .run('legacy-1', 1, 50_000, 0, 200, 'h1', 'cold_start', 0, now - 8_000);
    legacy
      .prepare(`INSERT INTO cache_events (session_id, request_seq, input_tokens, cached_tokens, output_tokens, prefix_hash, miss_reason, repay_tokens, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`)
      .run('legacy-1', 2, 2_000, 48_000, 200, 'h1', 'cache_hit', 0, now - 7_000);
    legacy.close();

    const mtimeBefore = fs.statSync(dbPath).mtimeMs;
    const roStore = await openReadOnlyLoomStore(dir);
    expect(roStore).not.toBeNull();
    const roReport = computeMetricsReport(roStore!, { since: 'all', nowMs: now });
    expect(roReport.dataQuality).toBe('estimated_legacy');
    expect(roReport.economics.totalRequests).toBe(2);
    expect(roReport.economics.grossSavedEquivTokens).toBeGreaterThan(0);
    expect(roReport.memory.archivedObservationsCount).toBe(1);
    roStore!.close();

    expect(fs.statSync(dbPath).mtimeMs).toBe(mtimeBefore);

    const rwStore = await createLoomStore(dir);
    expect(rwStore.listCacheEvents({ sessionId: 'legacy-1' })).toHaveLength(2);
    rwStore.recordTurnMetric({
      sessionId: 'legacy-1',
      requestSeq: 3,
      originalTokens: 60_000,
      materializedTokens: 40_000,
      calibratedTokens: 40_000,
      savedTokens: 20_000,
      compressibleTokens: 10_000,
      watermarkRatio: 0.2,
      inputTokens: 1_000,
      cachedTokens: 39_000,
      outputTokens: 100,
      prefixHash: 'h1',
      prefixMutated: false,
      mutationReason: 'cache_hit',
      repayTokens: 0,
      materializeMs: 2.5,
      synthesizedToolResults: 0,
      droppedOrphanToolResults: 0,
      retryCount: 0,
      hostSummaryCount: 0,
      redundantRereadCount: 0,
      contextWindowTokens: 200_000,
      createdAt: now - 5_000,
    });
    expect(rwStore.listTurnMetrics({ sessionId: 'legacy-1' })).toHaveLength(1);
    rwStore.close();

    const rwStore2 = await createLoomStore(dir);
    expect(rwStore2.listTurnMetrics({ sessionId: 'legacy-1' })).toHaveLength(1);
    rwStore2.close();
  });

  it('excludes upstream_ttl_or_rewrite from Context Loom repay penalty (both engine and report)', async () => {
    const store = await createLoomStore(makeTempDir());
    const engine = new ContextLoomEngine(store);
    const now = Date.now();

    // 1. Direct exact turn_metrics row (even if prefixMutated=true from older rows)
    store.recordTurnMetric({
      sessionId: 's-ttl',
      requestSeq: 1,
      agent: 'claude-code',
      model: 'test-model',
      originalTokens: 50_000,
      materializedTokens: 50_000,
      calibratedTokens: 50_000,
      savedTokens: 0,
      compressibleTokens: 0,
      watermarkRatio: 0.25,
      inputTokens: 50_000,
      cachedTokens: 0,
      outputTokens: 100,
      prefixHash: 'h-ttl',
      prefixMutated: true,
      mutationReason: 'upstream_ttl_or_rewrite',
      repayTokens: 50_000,
      materializeMs: 2,
      synthesizedToolResults: 0,
      droppedOrphanToolResults: 0,
      retryCount: 0,
      hostSummaryCount: 0,
      redundantRereadCount: 0,
      contextWindowTokens: 200_000,
      createdAt: now - 1_000,
    });

    const report = computeMetricsReport(store, { since: '24h', nowMs: now });
    expect(report.economics.upstreamMissCount).toBe(1);
    expect(report.economics.upstreamRepayTokens).toBe(50_000);
    expect(report.economics.repayPenaltyEquivTokens).toBe(0);
    expect(report.economics.epochMaskRepayTokens).toBe(0);

    // 2. Via live engine.cache.recordUsage with upstream TTL miss -> prefixMutated stored as false
    engine.cache.recordUsage(
      's-ttl-live',
      { inputTokens: 40_000, cachedTokens: 0, outputTokens: 100 },
      'same-hash',
    );
    engine.cache.recordUsage(
      's-ttl-live',
      { inputTokens: 40_000, cachedTokens: 0, outputTokens: 100 },
      'same-hash',
    );
    const liveMetrics = store.listTurnMetrics({ sessionId: 's-ttl-live' });
    const ttlRow = liveMetrics.find((m) => m.mutationReason === 'upstream_ttl_or_rewrite');
    expect(ttlRow).toBeDefined();
    expect(ttlRow!.prefixMutated).toBe(false);

    store.close();
  });

  it('classifies recall as rescued (crossed_host_summary) after host compaction truncates and resets seq across restart', async () => {
    const dir = makeTempDir();
    const store1 = await createLoomStore(dir);
    store1.ensureSession('s-reset');
    store1.saveObservation({
      obsId: 'obs_pre_compaction',
      sessionId: 's-reset',
      msgSeq: 45,
      toolName: 'read_file',
      callId: 'call_45',
      summaryLine: 'read_file[OK, 300L] (/repo/core.ts)',
      contentText: 'important pre-compaction source code\n'.repeat(100),
      originalTokens: 4_000,
      stubTokens: 120,
      createdAt: Date.now() - 60_000,
    });
    store1.close();

    // Simulate fresh process restart: brand-new store handle & engine with empty in-memory tracker
    const store2 = await createLoomStore(dir);
    const engine2 = new ContextLoomEngine(store2, { autoMaskMode: 'manual' });

    const resetMsgs: CanonicalMessage[] = [
      {
        id: 'hs_reset_1',
        seq: 1,
        role: 'user',
        kind: 'host_summary',
        protected: true,
        parts: [{ type: 'text', text: '<CONTEXT_SUMMARY>\nPrevious 45 turns compacted\n</CONTEXT_SUMMARY>' }],
      },
      {
        id: 'usr_reset_2',
        seq: 2,
        role: 'user',
        kind: 'human_intent',
        protected: true,
        parts: [{ type: 'text', text: 'Restore obs_pre_compaction' }],
      },
    ];

    const out = executeLoomTool(engine2, 's-reset', resetMsgs, 'ctx_restore', { id: 'obs_pre_compaction' });
    expect(out.isError).toBeUndefined();

    const restoreEv = store2
      .listLoomEvents({ sessionId: 's-reset' })
      .find((e) => e.kind === 'tool_ctx_restore');
    expect(restoreEv).toBeDefined();
    expect(restoreEv!.detail).toContain('class=rescued');
    expect(restoreEv!.detail).toContain('reason=crossed_host_summary');

    const report = engine2.getMetricsReport({ since: 'all' });
    expect(report.memory.rescuedRecallCount).toBe(1);
    expect(report.memory.inWindowRecallCount).toBe(0);

    store2.close();
  });

  it('deduplicates overlapping observations and active blocks in legacy savings fallback', async () => {
    const store = await createLoomStore(makeTempDir());
    const t0 = Date.now() - 100_000;
    store.ensureSession('s-legacy-dedup', {
      agent: 'codex',
      model: 'codex/gpt-6.3-astra',
    });

    // t0+1s: obs seq=5 saved 40K (inside future block [1,10])
    store.saveObservation({
      obsId: 'obs_inside_before',
      sessionId: 's-legacy-dedup',
      msgSeq: 5,
      toolName: 'read_file',
      callId: 'c1',
      summaryLine: 'read_file[OK] (/a.ts)',
      contentText: 'x'.repeat(200),
      originalTokens: 40_500,
      stubTokens: 500,
      createdAt: t0 + 1_000,
    });
    // t0+1s: obs seq=25 saved 10K (outside all blocks -> always kept)
    store.saveObservation({
      obsId: 'obs_outside',
      sessionId: 's-legacy-dedup',
      msgSeq: 25,
      toolName: 'read_file',
      callId: 'c2',
      summaryLine: 'read_file[OK] (/b.ts)',
      contentText: 'y'.repeat(200),
      originalTokens: 10_500,
      stubTokens: 500,
      createdAt: t0 + 1_000,
    });
    // Req 1 at t0+2s: before block exists, runningSaved = 40K + 10K = 50K
    store.recordCacheEvent({
      sessionId: 's-legacy-dedup',
      requestSeq: 1,
      inputTokens: 50_000,
      cachedTokens: 0,
      outputTokens: 0,
      prefixHash: 'lh1',
      missReason: 'cold_start',
      repayTokens: 0,
      createdAt: t0 + 2_000,
    });

    // t0+3s: active block [1,10] saved 60K -> must emit delta (60K - 40K) = 20K, NOT +60K
    store.saveBlock({
      blockId: 'blk_1_10_dedup',
      sessionId: 's-legacy-dedup',
      startSeq: 1,
      endSeq: 10,
      topic: 'early exploration',
      summaryMarkdown: 'summary',
      originalMessagesJson: '[]',
      originalTokens: 61_000,
      summaryTokens: 1_000,
      tier: 1,
      createdAt: t0 + 3_000,
      active: true,
    });
    // t0+3.5s: inactive block [11,20] must be ignored completely
    store.saveBlock({
      blockId: 'blk_11_20_inactive',
      sessionId: 's-legacy-dedup',
      startSeq: 11,
      endSeq: 20,
      topic: 'superseded block',
      summaryMarkdown: 'old',
      originalMessagesJson: '[]',
      originalTokens: 90_000,
      summaryTokens: 1_000,
      tier: 1,
      createdAt: t0 + 3_500,
      active: false,
    });
    // t0+4s: overlapping sub-block [2,8] inside [1,10] must be ignored (0 delta)
    store.saveBlock({
      blockId: 'blk_2_8_overlap',
      sessionId: 's-legacy-dedup',
      startSeq: 2,
      endSeq: 8,
      topic: 'duplicate sub-block',
      summaryMarkdown: 'dup',
      originalMessagesJson: '[]',
      originalTokens: 30_000,
      summaryTokens: 500,
      tier: 1,
      createdAt: t0 + 4_000,
      active: true,
    });
    // t0+4.5s: late obs seq=7 inside covered block [1,10] must be ignored
    store.saveObservation({
      obsId: 'obs_inside_after',
      sessionId: 's-legacy-dedup',
      msgSeq: 7,
      toolName: 'read_file',
      callId: 'c3',
      summaryLine: 'read_file[OK] (/c.ts)',
      contentText: 'z'.repeat(200),
      originalTokens: 25_500,
      stubTokens: 500,
      createdAt: t0 + 4_500,
    });
    // Req 2 at t0+5s (warm): runningSaved must be exactly 60K (block [1,10]) + 10K (obs seq=25) = 70K
    store.recordCacheEvent({
      sessionId: 's-legacy-dedup',
      requestSeq: 2,
      inputTokens: 10_000,
      cachedTokens: 90_000,
      outputTokens: 0,
      prefixHash: 'lh1',
      missReason: 'cache_hit',
      repayTokens: 0,
      createdAt: t0 + 5_000,
    });

    const report = computeMetricsReport(store, {
      since: 'all',
      cachedInputWeight: 0.1,
      localCatalogPath: false,
      localFxPath: false,
      fxRate: 7.0,
    });

    // Req 1 (cold): 50K * 1.0 = 50K; Req 2 (warm): 70K * 0.1 = 7K => gross = 57K equiv tok
    expect(report.dataQuality).toBe('estimated_legacy');
    expect(report.economics.rawSavedTokens).toBe(120_000);
    expect(report.economics.grossSavedEquivTokens).toBe(57_000);
    // Exact USD for gpt-6.3-astra (base tier: $8 in, $0.4 cache_read):
    // Req 1 cold: 50K * $8 / 1e6 = $0.40; Req 2 warm: 70K * $0.4 / 1e6 = $0.028 => $0.428 total
    expect(report.cost.grossSavedUsd).toBeCloseTo(0.428, 6);
    expect(report.cost.tierAvoidanceUsd).toBe(0);
    store.close();
  });

  it('computes dual cache hit rates, cacheHealth miss breakdown, recentWarmCacheHitRate, and dailyTrend', async () => {
    const store = await createLoomStore(makeTempDir());
    const day1 = new Date(2026, 11, 17, 10, 0, 0).getTime();
    const day2 = new Date(2026, 11, 18, 14, 0, 0).getTime();

    store.ensureSession('s-cache-trend', { agent: 'codex', model: 'codex/gpt-6.3-astra' });

    // Day 1 req 1: cold start (100K input, 0 cached)
    store.recordTurnMetric({
      sessionId: 's-cache-trend',
      requestSeq: 1,
      agent: 'codex',
      model: 'codex/gpt-6.3-astra',
      originalTokens: 100_000,
      materializedTokens: 100_000,
      calibratedTokens: 100_000,
      savedTokens: 0,
      compressibleTokens: 0,
      watermarkRatio: 0.25,
      inputTokens: 100_000,
      cachedTokens: 0,
      outputTokens: 500,
      prefixHash: 'h1',
      prefixMutated: false,
      mutationReason: 'cold_start',
      repayTokens: 0,
      materializeMs: 4,
      synthesizedToolResults: 0,
      droppedOrphanToolResults: 0,
      retryCount: 0,
      hostSummaryCount: 0,
      redundantRereadCount: 0,
      createdAt: day1,
    });
    // Day 1 req 2: clean warm hit (10K input, 90K cached)
    store.recordTurnMetric({
      sessionId: 's-cache-trend',
      requestSeq: 2,
      agent: 'codex',
      model: 'codex/gpt-6.3-astra',
      originalTokens: 120_000,
      materializedTokens: 100_000,
      calibratedTokens: 100_000,
      savedTokens: 20_000,
      compressibleTokens: 0,
      watermarkRatio: 0.25,
      inputTokens: 10_000,
      cachedTokens: 90_000,
      outputTokens: 400,
      prefixHash: 'h1',
      prefixMutated: false,
      mutationReason: 'cache_hit',
      repayTokens: 0,
      materializeMs: 5,
      synthesizedToolResults: 0,
      droppedOrphanToolResults: 0,
      retryCount: 0,
      hostSummaryCount: 0,
      redundantRereadCount: 0,
      createdAt: day1 + 60_000,
    });
    // Day 2 req 3: proactive fold repay (30K input, 70K cached, repay 20K)
    store.recordTurnMetric({
      sessionId: 's-cache-trend',
      requestSeq: 3,
      agent: 'codex',
      model: 'codex/gpt-6.3-astra',
      originalTokens: 140_000,
      materializedTokens: 100_000,
      calibratedTokens: 100_000,
      savedTokens: 40_000,
      compressibleTokens: 0,
      watermarkRatio: 0.25,
      inputTokens: 30_000,
      cachedTokens: 70_000,
      outputTokens: 400,
      prefixHash: 'h2',
      prefixMutated: true,
      mutationReason: 'fold_repay',
      repayTokens: 20_000,
      materializeMs: 6,
      synthesizedToolResults: 0,
      droppedOrphanToolResults: 0,
      retryCount: 0,
      hostSummaryCount: 0,
      redundantRereadCount: 1,
      createdAt: day2,
    });
    // Day 2 req 4: upstream TTL miss (100K input, 0 cached, repay 50K, $0 penalty)
    store.recordTurnMetric({
      sessionId: 's-cache-trend',
      requestSeq: 4,
      agent: 'codex',
      model: 'codex/gpt-6.3-astra',
      originalTokens: 140_000,
      materializedTokens: 100_000,
      calibratedTokens: 100_000,
      savedTokens: 40_000,
      compressibleTokens: 0,
      watermarkRatio: 0.25,
      inputTokens: 100_000,
      cachedTokens: 0,
      outputTokens: 400,
      prefixHash: 'h2',
      prefixMutated: false,
      mutationReason: 'upstream_ttl_or_rewrite',
      repayTokens: 50_000,
      materializeMs: 6,
      synthesizedToolResults: 0,
      droppedOrphanToolResults: 0,
      retryCount: 0,
      hostSummaryCount: 0,
      redundantRereadCount: 0,
      createdAt: day2 + 60_000,
    });
    store.recordLoomEvent({
      sessionId: 's-cache-trend',
      kind: 'tool_ctx_restore',
      itemsAffected: 1,
      detail: 'id=obs_1;class=rescued;reason=beyond_threshold;span=110000;orig=200000;win=200000;chars=4000;tokens=1000',
      createdAt: day2 + 120_000,
    });

    const report = computeMetricsReport(store, {
      since: 'all',
      localCatalogPath: false,
      localFxPath: false,
      fxRate: 7.0,
    });

    // Global: cached = 160K, input = 240K => 160/400 = 0.40
    expect(report.cacheHealth.cacheHitRate).toBeCloseTo(0.4, 5);
    expect(report.economics.hitRate).toBeCloseTo(0.4, 5);
    // Warm (excl seq=1): cached = 160K, input = 140K => 160/300 = 0.53333...
    expect(report.cacheHealth.warmCacheHitRate).toBeCloseTo(160 / 300, 5);
    expect(report.economics.warmCacheHitRate).toBeCloseTo(160 / 300, 5);
    // Warm requests = 3 (seq 2, 3, 4); clean hits = 1 (seq 2)
    expect(report.cacheHealth.warmRequestCount).toBe(3);
    expect(report.cacheHealth.hitRequestCount).toBe(1);
    expect(report.cacheHealth.cacheHitRequestRate).toBeCloseTo(1 / 3, 5);
    expect(report.cacheHealth.coldStartCount).toBe(1);
    expect(report.cacheHealth.coldStartTokens).toBe(100_000);
    expect(report.cacheHealth.proactiveRepayCount).toBe(1);
    expect(report.cacheHealth.proactiveRepayTokens).toBe(20_000);
    expect(report.cacheHealth.upstreamMissCount).toBe(1);
    expect(report.cacheHealth.upstreamRepayTokens).toBe(50_000);

    // byModel & bySession carry dual cache metrics
    expect(report.byModel[0]!.warmCacheHitRate).toBeCloseTo(160 / 300, 5);
    expect(report.bySession[0]!.recentWarmCacheHitRate).toBeCloseTo(160 / 300, 5);

    // dailyTrend has 2 local dates sorted ascending
    expect(report.dailyTrend).toHaveLength(2);
    expect(report.dailyTrend[0]!.date).toBe('2026-12-17');
    expect(report.dailyTrend[0]!.requests).toBe(2);
    expect(report.dailyTrend[0]!.sessions).toBe(1);
    expect(report.dailyTrend[0]!.cacheHitRate).toBeCloseTo(90 / 200, 5);
    expect(report.dailyTrend[0]!.warmCacheHitRate).toBeCloseTo(90 / 100, 5);
    expect(report.dailyTrend[1]!.date).toBe('2026-12-18');
    expect(report.dailyTrend[1]!.requests).toBe(2);
    expect(report.dailyTrend[1]!.warmCacheHitRate).toBeCloseTo(70 / 200, 5);
    expect(report.dailyTrend[1]!.rescuedRecallCount).toBe(1);
    expect(report.dailyTrend[1]!.redundantRereadCount).toBe(1);

    const formatted = formatMetricsReport(report, { by: 'model' });
    expect(formatted).toContain('warm hit');
    expect(formatted).toContain('Daily Cache & Savings Trend:');
    expect(formatted).toContain('2026-12-17');
    expect(formatted).toContain('2026-12-18');

    store.close();
  });

  it('classifies priced sessions by netSavedUsd when tier avoidance flips negative equiv tokens positive', async () => {
    const store = await createLoomStore(makeTempDir());
    const now = Date.now();
    store.ensureSession('s-tier-flip', { agent: 'codex', model: 'codex/gpt-6.3-astra' });

    // Actual prompt = 250K (stays in base tier <=272K: $8 in / $0.4 cache_read),
    // savedTokens = 60K => baseline prompt = 310K (>272K 2x tier: $16 in / $0.8 cache_read).
    // Repay penalty of 20K in base tier costs 20K * ($8 - $0.4)/1M = $0.152.
    // Equiv tokens: gross = 60K * 0.05 = 3K, repay = 20K * 0.95 = 19K => netEquiv = -16K (negative!)
    // Real USD: gross = 60K * $0.8/1M = $0.048, tierAvoid = (50K*8 + 200K*0.4)/1M = $0.48, repay = $0.152
    //           => netSavedUsd = +$0.376 (POSITIVE!)
    store.recordTurnMetric({
      sessionId: 's-tier-flip',
      requestSeq: 2,
      agent: 'codex',
      model: 'codex/gpt-6.3-astra',
      originalTokens: 310_000,
      materializedTokens: 250_000,
      calibratedTokens: 250_000,
      savedTokens: 60_000,
      compressibleTokens: 0,
      watermarkRatio: 0.62,
      inputTokens: 50_000,
      cachedTokens: 200_000,
      outputTokens: 0,
      prefixHash: 'h-tier',
      prefixMutated: true,
      mutationReason: 'fold_repay',
      repayTokens: 20_000,
      materializeMs: 5,
      synthesizedToolResults: 0,
      droppedOrphanToolResults: 0,
      retryCount: 0,
      hostSummaryCount: 0,
      redundantRereadCount: 0,
      createdAt: now - 5_000,
    });

    const report = computeMetricsReport(store, {
      since: 'all',
      localCatalogPath: false,
      localFxPath: false,
      fxRate: 7.0,
    });
    const row = report.bySession.find((s) => s.sessionId === 's-tier-flip')!;
    expect(row.priced).toBe(true);
    expect(row.netSavedEquivTokens).toBeLessThan(0);
    expect(row.netSavedUsd).toBeGreaterThan(0);
    expect(row.roiStatus).toBe('profitable');
    expect(report.economics.profitableSessions).toBe(1);
    expect(report.economics.negativeRoiSessions).toBe(0);
    expect(report.highlights.negativeRoiSessions).toHaveLength(0);
    expect(report.highlights.topSavingSessions[0]?.sessionId).toBe('s-tier-flip');
    expect(report.byModel[0]?.profitableSessions).toBe(1);
    expect(report.byModel[0]?.negativeRoiSessions).toBe(0);
    store.close();
  });

  it('ignores repeated run_command and edit_file calls when detecting redundant_reread', async () => {
    const store = await createLoomStore(makeTempDir());
    const engine = new ContextLoomEngine(store, { autoMaskMode: 'manual' });
    const bigBody = 'test output line\n'.repeat(250);

    const baseMessages: CanonicalMessage[] = [
      { id: 'm1', seq: 1, role: 'user', kind: 'human_intent', protected: true, parts: [{ type: 'text', text: 'Run checks and edit' }] },
      {
        id: 'm2',
        seq: 2,
        role: 'assistant',
        kind: 'tool_call',
        protected: false,
        parts: [{ type: 'tool_call', callId: 'c1', name: 'run_command', argsJson: '{"CommandLine":"npm run build && npm test"}' }],
      },
      {
        id: 'm3',
        seq: 3,
        role: 'tool',
        kind: 'tool_observation',
        protected: false,
        parts: [{ type: 'tool_result', callId: 'c1', name: 'run_command', content: bigBody }],
      },
      {
        id: 'm4',
        seq: 4,
        role: 'assistant',
        kind: 'tool_call',
        protected: false,
        parts: [{ type: 'tool_call', callId: 'c2', name: 'edit_file', argsJson: '{"Path":"/repo/a.ts","Target":"x","Replacement":"y"}' }],
      },
      {
        id: 'm5',
        seq: 5,
        role: 'tool',
        kind: 'tool_observation',
        protected: false,
        parts: [{ type: 'tool_result', callId: 'c2', name: 'edit_file', content: bigBody }],
      },
      { id: 'm6', seq: 6, role: 'user', kind: 'human_intent', protected: true, parts: [{ type: 'text', text: 'Verify again' }] },
    ];

    engine.materialize('s-side-effect', baseMessages);
    engine.prune('s-side-effect', baseMessages, { items: [{ seq: 3 }, { seq: 5 }] });

    const afterMessages: CanonicalMessage[] = [
      ...baseMessages,
      {
        id: 'm7',
        seq: 7,
        role: 'assistant',
        kind: 'tool_call',
        protected: false,
        parts: [
          { type: 'tool_call', callId: 'c3', name: 'run_command', argsJson: '{"CommandLine":"npm run build && npm test"}' },
          { type: 'tool_call', callId: 'c4', name: 'edit_file', argsJson: '{"Path":"/repo/a.ts","Target":"y","Replacement":"z"}' },
        ],
      },
      {
        id: 'm8',
        seq: 8,
        role: 'tool',
        kind: 'tool_observation',
        protected: false,
        parts: [
          { type: 'tool_result', callId: 'c3', name: 'run_command', content: bigBody },
          { type: 'tool_result', callId: 'c4', name: 'edit_file', content: bigBody },
        ],
      },
    ];

    engine.materialize('s-side-effect', afterMessages);

    const report = engine.getMetricsReport({ since: 'all' });
    expect(report.memory.redundantRereadCount).toBe(0);
    expect(computeToolCallSignature('run_command', '{"CommandLine":"npm test"}')).toBeNull();
    expect(computeToolCallSignature('bash', '{"command":"ls -la"}')).toBeNull();
    expect(computeToolCallSignature('edit_file', '{"Path":"/repo/a.ts"}')).toBeNull();
    expect(computeToolCallSignature('write_file', '{"Path":"/repo/a.ts"}')).toBeNull();
    expect(computeToolCallSignature('apply_patch', '{"patch":"*** Update File: /repo/a.ts"}')).toBeNull();
    store.close();
  });

  it('invalidates archived read_file records after editing the same file', async () => {
    const store = await createLoomStore(makeTempDir());
    const engine = new ContextLoomEngine(store, { autoMaskMode: 'manual' });
    const bigBody = 'source code line\n'.repeat(250);

    const baseMessages: CanonicalMessage[] = [
      { id: 'm1', seq: 1, role: 'user', kind: 'human_intent', protected: true, parts: [{ type: 'text', text: 'Update a.ts' }] },
      {
        id: 'm2',
        seq: 2,
        role: 'assistant',
        kind: 'tool_call',
        protected: false,
        parts: [{ type: 'tool_call', callId: 'c1', name: 'read_file', argsJson: '{"Path":"/repo/a.ts","StartLine":1,"EndLine":40}' }],
      },
      {
        id: 'm3',
        seq: 3,
        role: 'tool',
        kind: 'tool_observation',
        protected: false,
        parts: [{ type: 'tool_result', callId: 'c1', name: 'read_file', content: bigBody }],
      },
      { id: 'm4', seq: 4, role: 'user', kind: 'human_intent', protected: true, parts: [{ type: 'text', text: 'Apply fix' }] },
    ];

    engine.materialize('s-edit-invalidate', baseMessages);
    const pruneRes = engine.prune('s-edit-invalidate', baseMessages, { items: [{ seq: 3 }] });
    expect(pruneRes.pruned).toHaveLength(1);

    const afterMessages: CanonicalMessage[] = [
      ...baseMessages,
      {
        id: 'm5',
        seq: 5,
        role: 'assistant',
        kind: 'tool_call',
        protected: false,
        parts: [{ type: 'tool_call', callId: 'c2', name: 'edit_file', argsJson: '{"TargetFile":"/repo/a.ts"}' }],
      },
      {
        id: 'm6',
        seq: 6,
        role: 'tool',
        kind: 'tool_observation',
        protected: false,
        parts: [{ type: 'tool_result', callId: 'c2', name: 'edit_file', content: 'ok' }],
      },
      {
        id: 'm7',
        seq: 7,
        role: 'assistant',
        kind: 'tool_call',
        protected: false,
        parts: [{ type: 'tool_call', callId: 'c3', name: 'read_file', argsJson: '{"Path":"/repo/a.ts","StartLine":1,"EndLine":40}' }],
      },
      {
        id: 'm8',
        seq: 8,
        role: 'tool',
        kind: 'tool_observation',
        protected: false,
        parts: [{ type: 'tool_result', callId: 'c3', name: 'read_file', content: bigBody }],
      },
    ];

    engine.materialize('s-edit-invalidate', afterMessages);

    const report = engine.getMetricsReport({ since: 'all' });
    expect(report.memory.redundantRereadCount).toBe(0);
    store.close();
  });

  it('flags redundant_reread when re-reading the same archived line range without edit or ctx_restore', async () => {
    const store = await createLoomStore(makeTempDir());
    const engine = new ContextLoomEngine(store, { autoMaskMode: 'manual' });
    const bigBody = 'source code line\n'.repeat(250);

    const baseMessages: CanonicalMessage[] = [
      { id: 'm1', seq: 1, role: 'user', kind: 'human_intent', protected: true, parts: [{ type: 'text', text: 'Inspect a.ts' }] },
      {
        id: 'm2',
        seq: 2,
        role: 'assistant',
        kind: 'tool_call',
        protected: false,
        parts: [{ type: 'tool_call', callId: 'c1', name: 'read_file', argsJson: '{"Path":"/repo/a.ts","StartLine":10,"EndLine":50}' }],
      },
      {
        id: 'm3',
        seq: 3,
        role: 'tool',
        kind: 'tool_observation',
        protected: false,
        parts: [{ type: 'tool_result', callId: 'c1', name: 'read_file', content: bigBody }],
      },
      { id: 'm4', seq: 4, role: 'user', kind: 'human_intent', protected: true, parts: [{ type: 'text', text: 'Continue' }] },
    ];

    engine.materialize('s-same-range', baseMessages);
    const pruneRes = engine.prune('s-same-range', baseMessages, { items: [{ seq: 3 }] });
    expect(pruneRes.pruned).toHaveLength(1);

    const afterMessages: CanonicalMessage[] = [
      ...baseMessages,
      {
        id: 'm5',
        seq: 5,
        role: 'assistant',
        kind: 'tool_call',
        protected: false,
        parts: [{ type: 'tool_call', callId: 'c2', name: 'read_file', argsJson: '{"Path":"/repo/a.ts","StartLine":10,"EndLine":50}' }],
      },
      {
        id: 'm6',
        seq: 6,
        role: 'tool',
        kind: 'tool_observation',
        protected: false,
        parts: [{ type: 'tool_result', callId: 'c2', name: 'read_file', content: bigBody }],
      },
    ];

    engine.materialize('s-same-range', afterMessages);

    const report = engine.getMetricsReport({ since: 'all' });
    expect(report.memory.redundantRereadCount).toBe(1);
    store.close();
  });

  it('prunes a single parallel tool result by ref (7#2) or callId without touching siblings', async () => {
    const store = await createLoomStore(makeTempDir());
    const engine = new ContextLoomEngine(store, { autoMaskMode: 'manual' });
    const body1 = 'file alpha line\n'.repeat(180);
    const body2 = 'file beta line\n'.repeat(180);
    const body3 = 'file gamma line\n'.repeat(180);

    const messages: CanonicalMessage[] = [
      { id: 'm1', seq: 1, role: 'user', kind: 'human_intent', protected: true, parts: [{ type: 'text', text: 'Read 3 files' }] },
      {
        id: 'm6',
        seq: 6,
        role: 'assistant',
        kind: 'tool_call',
        protected: false,
        parts: [
          { type: 'tool_call', callId: 'c1', name: 'read_file', argsJson: '{"Path":"/repo/alpha.ts"}' },
          { type: 'tool_call', callId: 'c2', name: 'read_file', argsJson: '{"Path":"/repo/beta.ts"}' },
          { type: 'tool_call', callId: 'c3', name: 'read_file', argsJson: '{"Path":"/repo/gamma.ts"}' },
        ],
      },
      {
        id: 'm7',
        seq: 7,
        role: 'tool',
        kind: 'tool_observation',
        protected: false,
        parts: [
          { type: 'tool_result', callId: 'c1', name: 'read_file', content: body1 },
          { type: 'tool_result', callId: 'c2', name: 'read_file', content: body2 },
          { type: 'tool_result', callId: 'c3', name: 'read_file', content: body3 },
        ],
      },
      { id: 'm8', seq: 8, role: 'user', kind: 'human_intent', protected: true, parts: [{ type: 'text', text: 'Keep working' }] },
    ];

    const res = engine.prune('s-parallel', messages, { items: [{ ref: '7#2', note: 'beta summary' }] });
    expect(res.pruned).toHaveLength(1);
    expect(res.pruned[0]?.ref).toBe('7#2');
    expect(res.pruned[0]?.callId).toBe('c2');
    expect(res.pruned[0]?.slot).toBe(2);

    const mat = engine.materialize('s-parallel', messages);
    const toolMsg = mat.messages.find((m) => m.seq === 7)!;
    const results = toolMsg.parts.filter((p): p is Extract<typeof p, { type: 'tool_result' }> => p.type === 'tool_result');
    expect(results[0]?.maskedObsId).toBeUndefined();
    expect(results[0]?.content).toBe(body1);
    expect(results[1]?.maskedObsId).toBe(res.pruned[0]?.obsId);
    expect(results[1]?.content).toContain('beta summary');
    expect(results[2]?.maskedObsId).toBeUndefined();
    expect(results[2]?.content).toBe(body3);

    // Pruning by callId targets only c3 and keeps c1 intact
    const resByCallId = pruneObservations('s-parallel', mat.messages, { callIds: ['c3'] }, store, DEFAULT_CONFIG);
    expect(resByCallId.pruned).toHaveLength(1);
    expect(resByCallId.pruned[0]?.callId).toBe('c3');
    expect(resByCallId.pruned[0]?.ref).toBe('7#3');
    const mat2 = engine.materialize('s-parallel', messages);
    const results2 = mat2.messages
      .find((m) => m.seq === 7)!
      .parts.filter((p): p is Extract<typeof p, { type: 'tool_result' }> => p.type === 'tool_result');
    expect(results2[0]?.maskedObsId).toBeUndefined();
    expect(results2[1]?.maskedObsId).toBe(res.pruned[0]?.obsId);
    expect(results2[2]?.maskedObsId).toBe(resByCallId.pruned[0]?.obsId);
    store.close();
  });

  it('skips tiny tool outputs (<200 tok or stub >= original) to prevent negative-savings stubs', async () => {
    const store = await createLoomStore(makeTempDir());
    const engine = new ContextLoomEngine(store, { autoMaskMode: 'manual' });
    const messages: CanonicalMessage[] = [
      { id: 'm1', seq: 1, role: 'user', kind: 'human_intent', protected: true, parts: [{ type: 'text', text: 'Track steps' }] },
      {
        id: 'm2',
        seq: 2,
        role: 'assistant',
        kind: 'tool_call',
        protected: false,
        parts: [{ type: 'tool_call', callId: 'c1', name: 'update_steps', argsJson: '{"steps":[]}' }],
      },
      {
        id: 'm3',
        seq: 3,
        role: 'tool',
        kind: 'tool_observation',
        protected: false,
        parts: [{ type: 'tool_result', callId: 'c1', name: 'update_steps', content: 'OK' }],
      },
      {
        id: 'm4',
        seq: 4,
        role: 'assistant',
        kind: 'tool_call',
        protected: false,
        parts: [{ type: 'tool_call', callId: 'c2', name: 'read_file', argsJson: '{"Path":"/repo/tiny.ts"}' }],
      },
      {
        id: 'm5',
        seq: 5,
        role: 'tool',
        kind: 'tool_observation',
        protected: false,
        parts: [{ type: 'tool_result', callId: 'c2', name: 'read_file', content: 'export const x = 1;\n'.repeat(12) }],
      },
      { id: 'm6', seq: 6, role: 'user', kind: 'human_intent', protected: true, parts: [{ type: 'text', text: 'Done' }] },
    ];

    const res = engine.prune('s-tiny', messages, { seqs: [3, 5] });
    expect(res.pruned).toHaveLength(0);
    expect(res.skippedTinyCount).toBe(2);
    expect(res.totalTokensSaved).toBe(0);
    expect(store.listObservationMetas('s-tiny')).toHaveLength(0);
    store.close();
  });

  it('tags prunable outputs with stale/log/code and sorts by noise weight x size', async () => {
    const store = await createLoomStore(makeTempDir());
    const sameSizeBody = 'line content value\n'.repeat(180);
    const slightlyBiggerActive = 'active source line\n'.repeat(210);
    const messages: CanonicalMessage[] = [
      { id: 'm1', seq: 1, role: 'user', kind: 'human_intent', protected: true, parts: [{ type: 'text', text: 'Debug' }] },
      {
        id: 'm2',
        seq: 2,
        role: 'assistant',
        kind: 'tool_call',
        protected: false,
        parts: [
          { type: 'tool_call', callId: 'c_stale', name: 'read_file', argsJson: '{"Path":"/repo/old.ts"}' },
          { type: 'tool_call', callId: 'c_log', name: 'run_command', argsJson: '{"CommandLine":"npm test"}' },
          { type: 'tool_call', callId: 'c_code', name: 'read_file', argsJson: '{"Path":"/repo/active.ts"}' },
        ],
      },
      {
        id: 'm3',
        seq: 3,
        role: 'tool',
        kind: 'tool_observation',
        protected: false,
        parts: [
          { type: 'tool_result', callId: 'c_stale', name: 'read_file', content: sameSizeBody },
          { type: 'tool_result', callId: 'c_log', name: 'run_command', content: sameSizeBody },
          { type: 'tool_result', callId: 'c_code', name: 'read_file', content: slightlyBiggerActive },
        ],
      },
      {
        id: 'm4',
        seq: 4,
        role: 'assistant',
        kind: 'tool_call',
        protected: false,
        parts: [{ type: 'tool_call', callId: 'c_edit', name: 'edit_file', argsJson: '{"Path":"/repo/old.ts","Target":"a","Replacement":"b"}' }],
      },
      {
        id: 'm5',
        seq: 5,
        role: 'tool',
        kind: 'tool_observation',
        protected: false,
        parts: [{ type: 'tool_result', callId: 'c_edit', name: 'edit_file', content: 'edited' }],
      },
      { id: 'm6', seq: 6, role: 'user', kind: 'human_intent', protected: true, parts: [{ type: 'text', text: 'Continue' }] },
    ];

    const ranked = listTopPrunableOutputs('s-noise', messages, store, DEFAULT_CONFIG, 10, 200);
    expect(ranked).toHaveLength(3);
    expect(ranked[0]?.callId).toBe('c_stale');
    expect(ranked[0]?.noiseTag).toBe('stale');
    expect(ranked[0]?.ref).toBe('3#1');
    expect(ranked[1]?.callId).toBe('c_log');
    expect(ranked[1]?.noiseTag).toBe('log');
    expect(ranked[1]?.ref).toBe('3#2');
    expect(ranked[2]?.callId).toBe('c_code');
    expect(ranked[2]?.noiseTag).toBe('code');
    expect(ranked[2]?.ref).toBe('3#3');
    store.close();
  });

  it('applies adaptive cooldown brake to non-urgent nudges after repeated recent in_window restores', async () => {
    const store = await createLoomStore(makeTempDir());
    const engine = new ContextLoomEngine(store, {
      autoMaskMode: 'emergency',
      contextWindowTokens: 200_000,
      nudgeCompressibleTokens: 25_000,
      nudgeGrowthTokens: 10_000,
      softWatermarkRatio: 0.40,
      hardWatermarkRatio: 0.85,
    });
    const bigBlock = 'data row for testing context growth\n'.repeat(2_000); // ~18K tok each
    const msgs: CanonicalMessage[] = [
      { id: 'm1', seq: 1, role: 'user', kind: 'human_intent', protected: true, parts: [{ type: 'text', text: 'Start' }] },
      { id: 'm2', seq: 2, role: 'assistant', kind: 'tool_call', protected: false, parts: [{ type: 'tool_call', callId: 'c1', name: 'read_file', argsJson: '{"Path":"/repo/1.ts"}' }] },
      { id: 'm3', seq: 3, role: 'tool', kind: 'tool_observation', protected: false, parts: [{ type: 'tool_result', callId: 'c1', name: 'read_file', content: bigBlock }] },
      { id: 'm4', seq: 4, role: 'assistant', kind: 'tool_call', protected: false, parts: [{ type: 'tool_call', callId: 'c2', name: 'read_file', argsJson: '{"Path":"/repo/2.ts"}' }] },
      { id: 'm5', seq: 5, role: 'tool', kind: 'tool_observation', protected: false, parts: [{ type: 'tool_result', callId: 'c2', name: 'read_file', content: bigBlock }] },
      { id: 'm6', seq: 6, role: 'user', kind: 'human_intent', protected: true, parts: [{ type: 'text', text: 'Next' }] },
    ];

    // Trigger first nudge (prefers ctx_prune over ctx_fold)
    const first = engine.materialize('s-brake', msgs);
    expect(first.advisoryTier).toBe('mass');
    expect(first.advisory).toContain('Prefer ctx_prune first');
    expect(first.advisory).toContain('reserve ctx_fold');

    // Prune both observations, then immediately restore both (2 recent in_window restores -> 1.75x brake)
    const pruned = engine.prune('s-brake', msgs, { seqs: [3, 5] });
    expect(pruned.pruned).toHaveLength(2);
    const r1 = engine.classifyRecall('s-brake', pruned.pruned[0]!.obsId!, msgs, 1000, 250, { markRestored: true });
    const r2 = engine.classifyRecall('s-brake', pruned.pruned[1]!.obsId!, msgs, 1000, 250, { markRestored: true });
    expect(r1.classification).toBe('in_window');
    expect(r2.classification).toBe('in_window');

    // Grow by 12 messages and ~18K tokens (would pass normal minGap=10 & growth=10K, blocked by 1.75x -> minGap=18 & growth=17.5K)
    const filler: CanonicalMessage[] = [];
    for (let i = 7; i <= 16; i++) {
      filler.push({
        id: `m${i}`,
        seq: i,
        role: i % 2 === 0 ? 'assistant' : 'user',
        kind: i % 2 === 0 ? 'assistant_text' : 'platform_envelope',
        protected: false,
        parts: [{ type: 'text', text: `step ${i}` }],
      });
    }
    const grown: CanonicalMessage[] = [
      ...msgs.slice(0, 5),
      ...filler,
      { id: 'm17', seq: 17, role: 'assistant', kind: 'tool_call', protected: false, parts: [{ type: 'tool_call', callId: 'c3', name: 'read_file', argsJson: '{"Path":"/repo/3.ts"}' }] },
      { id: 'm18', seq: 18, role: 'tool', kind: 'tool_observation', protected: false, parts: [{ type: 'tool_result', callId: 'c3', name: 'read_file', content: bigBlock }] },
      { id: 'm19', seq: 19, role: 'assistant', kind: 'tool_call', protected: false, parts: [{ type: 'tool_call', callId: 'c4', name: 'read_file', argsJson: '{"Path":"/repo/4.ts"}' }] },
      { id: 'm20', seq: 20, role: 'tool', kind: 'tool_observation', protected: false, parts: [{ type: 'tool_result', callId: 'c4', name: 'read_file', content: bigBlock }] },
      { id: 'm21', seq: 21, role: 'user', kind: 'human_intent', protected: true, parts: [{ type: 'text', text: 'Continue' }] },
    ];
    const braked = engine.materialize('s-brake', grown);
    expect(braked.advisoryTier).toBeUndefined();
    store.close();
  });
});

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  ContextLoomEngine,
  classifyMessage,
  createLoomStore,
  executeLoomTool,
  extractCleanHumanIntent,
  parseFoldInput,
  sanitizeProtocol,
  snapRangeToAtomicBounds,
  type CanonicalMessage,
  type LoomStore,
} from '@context-loom/core';

const tempDirs: string[] = [];
const stores: LoomStore[] = [];

async function makeTempEngine(overrides = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'loom-core-test-'));
  tempDirs.push(dir);
  const store = await createLoomStore(dir);
  stores.push(store);
  const engine = new ContextLoomEngine(store, overrides);
  return { dir, store, engine };
}

afterEach(() => {
  while (stores.length) stores.pop()?.close();
  while (tempDirs.length) fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
});

describe('Message Classifier & Envelope Isolation', () => {
  it('isolates Orca envelopes and host summaries from genuine human intents', () => {
    const orcaMail: CanonicalMessage = {
      id: 'm1',
      seq: 1,
      role: 'user',
      parts: [
        {
          type: 'text',
          text: '──── From: STRUCTWORKER_123 (worker_done) ────\nSubject: Done\nAll tests passed.\n[Agent mail. Status never wakes...]',
        },
      ],
    };
    const agySummary: CanonicalMessage = {
      id: 'm2',
      seq: 2,
      role: 'user',
      parts: [
        {
          type: 'text',
          text: '<CONTEXT_SUMMARY>\nThe following is a summary of the conversation history that has been truncated...\n</CONTEXT_SUMMARY>',
        },
      ],
    };
    const soulPlusHuman: CanonicalMessage = {
      id: 'm3',
      seq: 3,
      role: 'user',
      parts: [
        {
          type: 'text',
          text: '[Your SOUL.md was updated]\n# Bot\nRules...\n<<<\n# Memory\n>>>\n[Orca: check items]\n\n帮我排查订单详情为什么少了折扣行',
        },
      ],
    };

    expect(classifyMessage(orcaMail)).toBe('platform_envelope');
    expect(classifyMessage(agySummary)).toBe('host_summary');
    expect(classifyMessage(soulPlusHuman)).toBe('human_intent');
    expect(extractCleanHumanIntent(soulPlusHuman.parts[0]!.type === 'text' ? soulPlusHuman.parts[0]!.text : '')).toBe(
      '帮我排查订单详情为什么少了折扣行',
    );
  });
});

describe('Protocol Integrity Sanitizer', () => {
  it('synthesizes missing tool_result for orphan tool_calls and drops orphan tool_results', () => {
    const broken: CanonicalMessage[] = [
      { id: 'u1', seq: 1, role: 'user', parts: [{ type: 'text', text: 'Check logs' }] },
      {
        id: 'a1',
        seq: 2,
        role: 'assistant',
        parts: [{ type: 'tool_call', callId: 'call_lost_502', name: 'bash', argsJson: '{"command":"ls"}' }],
      },
      // Missing tool_result for call_lost_502 (simulates 502 drop mid-turn)
      {
        id: 't_orphan',
        seq: 3,
        role: 'tool',
        parts: [{ type: 'tool_result', callId: 'call_never_existed', name: 'read', content: 'stale' }],
      },
      { id: 'u2', seq: 4, role: 'user', parts: [{ type: 'text', text: '?' }] },
    ];

    const { messages, report } = sanitizeProtocol(broken);
    expect(report.synthesizedToolResults).toBe(1);
    expect(report.droppedOrphanToolResults).toBe(1);
    expect(report.repairedCallIds).toContain('call_lost_502');
    expect(report.repairedCallIds).toContain('call_never_existed');

    // Verify synthetic tool_result immediately follows assistant tool_call
    expect(messages[1]!.role).toBe('assistant');
    expect(messages[2]!.role).toBe('tool');
    expect(messages[2]!.parts[0]!.type).toBe('tool_result');
    if (messages[2]!.parts[0]!.type === 'tool_result') {
      expect(messages[2]!.parts[0]!.callId).toBe('call_lost_502');
      expect(messages[2]!.parts[0]!.isError).toBe(true);
    }
  });

  it('snaps fold ranges to atomic tool_call/tool_result group boundaries', () => {
    const msgs: CanonicalMessage[] = [
      { id: 'u1', seq: 1, role: 'user', parts: [{ type: 'text', text: 'start' }] },
      {
        id: 'a1',
        seq: 2,
        role: 'assistant',
        parts: [{ type: 'tool_call', callId: 'c1', name: 'read', argsJson: '{}' }],
      },
      {
        id: 't1',
        seq: 3,
        role: 'tool',
        parts: [{ type: 'tool_result', callId: 'c1', name: 'read', content: 'body' }],
      },
      { id: 'a2', seq: 4, role: 'assistant', parts: [{ type: 'text', text: 'done' }] },
    ];

    // User asks to fold seq 1-2 (cutting right between call c1 and its result at seq 3)
    const snapped = snapRangeToAtomicBounds(msgs, 1, 2);
    expect(snapped).not.toBeNull();
    expect(snapped!.startSeq).toBe(1);
    expect(snapped!.endSeq).toBe(3); // Expanded atomically to include tool_result at seq 3
  });
});

describe('Tier-1 Cache-Aware Epoch Observation Masking + SQLite FTS5', () => {
  it('preserves prefix below epoch threshold, batch-masks above threshold, and restores verbatim', async () => {
    const { engine, store } = await makeTempEngine({
      contextWindowTokens: 100_000,
      keepRecentTurns: 2,
      keepRecentToolResults: 1,
      minMaskObservationTokens: 200,
      epochMinSavingsTokens: 1_500,
    });

    const bigLog = Array.from({ length: 180 }, (_, i) => `ERROR_MARKER_${i}: database timeout on shard ${i} while executing batch order query`).join('\n');
    const msgs: CanonicalMessage[] = [
      { id: 'u1', seq: 1, role: 'user', parts: [{ type: 'text', text: 'Inspect shard errors' }] },
      { id: 'a1', seq: 2, role: 'assistant', parts: [{ type: 'tool_call', callId: 'c1', name: 'bash', argsJson: '{}' }] },
      { id: 't1', seq: 3, role: 'tool', parts: [{ type: 'tool_result', callId: 'c1', name: 'bash', content: bigLog }] },
      { id: 'a2', seq: 4, role: 'assistant', parts: [{ type: 'text', text: 'Found timeout.' }] },
      { id: 'u2', seq: 5, role: 'user', parts: [{ type: 'text', text: 'Check second file' }] },
      { id: 'a2b', seq: 6, role: 'assistant', parts: [{ type: 'tool_call', callId: 'c2', name: 'read', argsJson: '{}' }] },
      { id: 't2', seq: 7, role: 'tool', parts: [{ type: 'tool_result', callId: 'c2', name: 'read', content: 'recent hot tool output' }] },
      { id: 'a3', seq: 8, role: 'assistant', parts: [{ type: 'text', text: 'Checked.' }] },
      { id: 'u3', seq: 9, role: 'user', parts: [{ type: 'text', text: 'Now summarize findings' }] },
    ];

    // Below epoch threshold (1500 tok) if we set threshold very high first -> does NOT churn cache
    const engineHigh = new ContextLoomEngine(store, {
      contextWindowTokens: 1_000_000,
      keepRecentTurns: 2,
      keepRecentToolResults: 1,
      minMaskObservationTokens: 200,
      epochMinSavingsTokens: 50_000,
    });
    const skipped = engineHigh.materialize('s_cache', msgs);
    expect(skipped.masking.triggered).toBe(false);
    expect(skipped.masking.maskedCount).toBe(0);

    // Now with epochMinSavingsTokens = 1000 -> batch masks c1 and archives into SQLite FTS5
    const masked1 = engine.materialize('s_mask', msgs);
    expect(masked1.masking.triggered).toBe(true);
    expect(masked1.masking.maskedCount).toBe(1);
    expect(masked1.tokensSaved).toBeGreaterThan(1_000);

    const obsId = masked1.masking.obsIds[0]!;
    expect(obsId).toMatch(/^obs_/);

    // Calling materialize again on next turn produces byte-identical stub and does NOT trigger new epoch
    const nextTurnMsgs: CanonicalMessage[] = [
      ...msgs,
      { id: 'a4', seq: 8, role: 'assistant', parts: [{ type: 'text', text: 'Summary ready.' }] },
    ];
    const masked2 = engine.materialize('s_mask', nextTurnMsgs);
    expect(masked2.masking.triggered).toBe(false);
    expect(masked2.messages[2]!.parts[0]).toEqual(masked1.messages[2]!.parts[0]);

    // FTS5 search & verbatim restore
    const hits = engine.search('s_mask', 'ERROR_MARKER_77');
    expect(hits.length).toBeGreaterThan(0);
    expect(hits[0]!.refId).toBe(obsId);

    const restored = engine.restore('s_mask', obsId);
    expect(restored.isError).toBeFalsy();
    expect(restored.text).toContain('ERROR_MARKER_77: database timeout on shard 77');
  });

  it('offloads stale inline base64 images to blob files outside hot window', async () => {
    const { engine } = await makeTempEngine({ keepRecentTurns: 1, offloadStaleImages: true });
    const fakePng = Buffer.from('fake-png-bytes-1234567890').toString('base64');
    const msgs: CanonicalMessage[] = [
      {
        id: 'u1',
        seq: 1,
        role: 'user',
        parts: [
          { type: 'text', text: 'Look at this screenshot' },
          { type: 'image', mimeType: 'image/png', dataBase64: fakePng },
        ],
      },
      { id: 'a1', seq: 2, role: 'assistant', parts: [{ type: 'text', text: 'I see it.' }] },
      { id: 'u2', seq: 3, role: 'user', parts: [{ type: 'text', text: 'Move to next task' }] },
    ];

    const mat = engine.materialize('s_img', msgs);
    const imgPart = mat.messages[0]!.parts[1]!;
    expect(imgPart.type).toBe('image');
    if (imgPart.type === 'image') {
      expect(imgPart.dataBase64).toBeUndefined();
      expect(imgPart.blobRef).toBeTruthy();
      expect(fs.existsSync(imgPart.blobRef!)).toBe(true);
    }
  });

  it('masks stale tool outputs inside a 1-turn deep loop, exempts edit/write/ctx_*, shows head+tail, and respects 12% cache breakeven', async () => {
    const { engine } = await makeTempEngine({
      contextWindowTokens: 100_000,
      softWatermarkRatio: 0.50,
      hardWatermarkRatio: 0.85,
      keepRecentTurns: 6,
      keepRecentToolResults: 2,
      minMaskObservationTokens: 500,
      epochMinSavingsTokens: 1_500,
      softEpochMinSavingsRatio: 0.12,
    });

    const bigCmdOut = [
      'Now using node v22.19.0',
      ...Array.from({ length: 180 }, (_, i) => `step_${i}: checking module bundle ${i} verification status ok`),
      'FAIL packages/foo/bar.test.ts: expected 200 received 500',
    ].join('\n');

    // ONLY 1 user prompt, followed by 4 tool calls (simulates Neon Workbench single-turn 50-tool run!)
    const singleTurn: CanonicalMessage[] = [
      { id: 'u1', seq: 1, role: 'user', parts: [{ type: 'text', text: 'Implement full plugin refactor' }] },
      { id: 'a1', seq: 2, role: 'assistant', parts: [{ type: 'tool_call', callId: 'c_cmd', name: 'run_command', argsJson: '{}' }] },
      { id: 't1', seq: 3, role: 'tool', parts: [{ type: 'tool_result', callId: 'c_cmd', name: 'run_command', content: bigCmdOut, isError: true }] },
      { id: 'a2', seq: 4, role: 'assistant', parts: [{ type: 'tool_call', callId: 'c_edit', name: 'edit_file', argsJson: '{}' }] },
      { id: 't2', seq: 5, role: 'tool', parts: [{ type: 'tool_result', callId: 'c_edit', name: 'edit_file', content: bigCmdOut }] },
      { id: 'a3', seq: 6, role: 'assistant', parts: [{ type: 'tool_call', callId: 'c_hot1', name: 'read_file', argsJson: '{}' }] },
      { id: 't3', seq: 7, role: 'tool', parts: [{ type: 'tool_result', callId: 'c_hot1', name: 'read_file', content: 'hot file 1' }] },
      { id: 'a4', seq: 8, role: 'assistant', parts: [{ type: 'tool_call', callId: 'c_hot2', name: 'read_file', argsJson: '{}' }] },
      { id: 't4', seq: 9, role: 'tool', parts: [{ type: 'tool_result', callId: 'c_hot2', name: 'read_file', content: 'hot file 2' }] },
    ];

    const mat = engine.materialize('s_single_turn', singleTurn);
    expect(mat.masking.triggered).toBe(true);
    expect(mat.masking.maskedCount).toBe(1);

    // t1 (run_command) masked with head+tail showing the actual bottom error line!
    const t1Part = mat.messages[2]!.parts[0]!;
    expect(t1Part.type).toBe('tool_result');
    if (t1Part.type === 'tool_result') {
      expect(t1Part.content).toContain('[ContextLoom archived obs_');
      expect(t1Part.content).toContain('Now using node v22.19.0');
      expect(t1Part.content).toContain('FAIL packages/foo/bar.test.ts: expected 200 received 500');
    }

    // t2 (edit_file) exempted from masking even though outside keepRecentToolResults!
    const t2Part = mat.messages[4]!.parts[0]!;
    if (t2Part.type === 'tool_result') {
      expect(t2Part.maskedObsId).toBeUndefined();
      expect(t2Part.content).toBe(bigCmdOut);
    }

    // Dynamic 12% breakeven: at 65K tokens (above 50K soft watermark), 2K savings (< 12% * 65K = 7.8K) must NOT bust cache!
    const hugeBaseText = 'x'.repeat(240_000); // ~64.8K tokens
    const aboveSoft: CanonicalMessage[] = [
      { id: 'u1', seq: 1, role: 'user', parts: [{ type: 'text', text: hugeBaseText }] },
      { id: 'a1', seq: 2, role: 'assistant', parts: [{ type: 'tool_call', callId: 'c_small', name: 'bash', argsJson: '{}' }] },
      { id: 't1', seq: 3, role: 'tool', parts: [{ type: 'tool_result', callId: 'c_small', name: 'bash', content: bigCmdOut }] },
      { id: 'a2', seq: 4, role: 'assistant', parts: [{ type: 'tool_call', callId: 'c_h1', name: 'read', argsJson: '{}' }] },
      { id: 't2', seq: 5, role: 'tool', parts: [{ type: 'tool_result', callId: 'c_h1', name: 'read', content: 'ok1' }] },
      { id: 'a3', seq: 6, role: 'assistant', parts: [{ type: 'tool_call', callId: 'c_h2', name: 'read', argsJson: '{}' }] },
      { id: 't3', seq: 7, role: 'tool', parts: [{ type: 'tool_result', callId: 'c_h2', name: 'read', content: 'ok2' }] },
    ];
    const noBust = engine.materialize('s_breakeven', aboveSoft);
    expect(noBust.masking.triggered).toBe(false);
    expect(noBust.masking.maskedCount).toBe(0);
  });
});

describe('Tier-2 Partial-Commit Folding + Oversized Spill + Bounded Ledger', () => {
  it('commits valid ranges while skipping invalid ones and spills oversized summaries to disk', async () => {
    const { engine } = await makeTempEngine({ maxSummaryChars: 600 });
    const msgs: CanonicalMessage[] = [
      { id: 'u1', seq: 1, role: 'user', parts: [{ type: 'text', text: 'Fix order price bug in POS' }] },
      { id: 'a1', seq: 2, role: 'assistant', parts: [{ type: 'text', text: 'x'.repeat(2500) }] },
      { id: 'u2', seq: 3, role: 'user', parts: [{ type: 'text', text: 'Active unfinished request' }], protected: true },
    ];

    const hugeSummary = 'Detailed fix findings: ' + 'A'.repeat(1200);
    const res = engine.fold('s_fold', msgs, [
      {
        startSeq: 1,
        endSeq: 2,
        topic: 'POS Price Fix',
        summary: hugeSummary,
        filesChanged: ['render/pages/dinin/utils/cartOperations.ts:232'],
        decisions: ['Disable merge for WEIGHT and WEIGHT_ADDON'],
      },
      {
        startSeq: 3,
        endSeq: 3,
        topic: 'Protected turn should skip',
        summary: 'Should not fold active user turn',
      },
      {
        startSeq: 99,
        endSeq: 105,
        topic: 'Out of range',
        summary: 'Missing range',
      },
    ]);

    // Partial commit: valid range committed, invalid/protected ranges skipped cleanly!
    expect(res.committed.length).toBe(1);
    expect(res.skipped.length).toBe(2);
    expect(res.committed[0]!.spillFilePath).toBeTruthy();
    expect(fs.existsSync(res.committed[0]!.spillFilePath!)).toBe(true);

    // Materialize applies folded block without <acp> XML tags
    const mat = engine.materialize('s_fold', msgs);
    expect(mat.messages[0]!.kind).toBe('folded_block');
    const foldedText = mat.messages[0]!.parts[0]!.type === 'text' ? mat.messages[0]!.parts[0]!.text : '';
    expect(foldedText).toContain('[ContextLoom Block');
    expect(foldedText).not.toContain('<acp');

    // Ledger tracks artifacts & decisions and allows marking objectives complete
    const ledgerTool = executeLoomTool(engine, 's_fold', msgs, 'ctx_ledger', { action: 'list' });
    expect(ledgerTool.text).toContain('cartOperations.ts:232');
    expect(ledgerTool.text).toContain('Disable merge for WEIGHT and WEIGHT_ADDON');

    const parsedCompact = parseFoldInput('seq 1-2 Auth\nFixed token refresh\n10-15 Deploy\nRolled out');
    expect(parsedCompact.length).toBe(2);
    expect(parsedCompact[0]!.topic).toBe('Auth');
    expect(parsedCompact[1]!.startSeq).toBe(10);

    // Regression: OpenAI strict schemas send both `content` and empty `ranges: []` together
    const strictSchemaFold = executeLoomTool(engine, 's_fold_strict', msgs, 'ctx_fold', {
      ranges: [],
      content: '1-2 Strict schema fallback\nSummary passed via content while ranges is empty array',
    });
    expect(strictSchemaFold.isError).toBeFalsy();
    expect(strictSchemaFold.text).toContain('1 committed');
  });

  it('subtracts already-archived tokens from dynamic breakeven and sweeps 500-1200 tok outputs above hard watermark', async () => {
    const { engine } = await makeTempEngine({
      contextWindowTokens: 40_000,
      softWatermarkRatio: 0.50,
      hardWatermarkRatio: 0.75, // 30_000
      keepRecentTurns: 4,
      keepRecentToolResults: 2,
      minMaskObservationTokens: 1_200,
      epochMinSavingsTokens: 2_000,
      softEpochMinSavingsRatio: 0.12,
    });

    // 1. Archive 10 huge outputs (~50K raw tokens total!) in turn 1
    const hugeOut = 'archived_huge_line_content_padding '.repeat(550); // ~5.2K tok each
    const base: CanonicalMessage[] = [
      { id: 'u1', seq: 1, role: 'user', parts: [{ type: 'text', text: 'Run big scan' }] },
    ];
    let seq = 2;
    for (let i = 0; i < 10; i++) {
      base.push({ id: `ah${i}`, seq: seq++, role: 'assistant', parts: [{ type: 'tool_call', callId: `ch${i}`, name: 'bash', argsJson: '{}' }] });
      base.push({ id: `th${i}`, seq: seq++, role: 'tool', parts: [{ type: 'tool_result', callId: `ch${i}`, name: 'bash', content: `${i}:${hugeOut}` }] });
    }
    base.push({ id: 'ah_hot1', seq: seq++, role: 'assistant', parts: [{ type: 'tool_call', callId: 'ch_h1', name: 'read', argsJson: '{}' }] });
    base.push({ id: 'th_hot1', seq: seq++, role: 'tool', parts: [{ type: 'tool_result', callId: 'ch_h1', name: 'read', content: 'hot1' }] });
    base.push({ id: 'ah_hot2', seq: seq++, role: 'assistant', parts: [{ type: 'tool_call', callId: 'ch_h2', name: 'read', argsJson: '{}' }] });
    base.push({ id: 'th_hot2', seq: seq++, role: 'tool', parts: [{ type: 'tool_result', callId: 'ch_h2', name: 'read', content: 'hot2' }] });

    const first = engine.materialize('s_adaptive', base);
    expect(first.masking.maskedCount).toBe(10);

    // 2. Add 8 medium (750 tok) tool outputs + big assistant prose pushing effective tokens > 75% (30K).
    // Even though 10 previously-archived outputs total ~52K raw tokens, effective tokens stay accurate
    // AND under hard pressure (>=75%) the 750-tok outputs (<1200 normal threshold) MUST be swept!
    const medOut = 'medium_tool_output_entry_status_ok '.repeat(80); // ~750 tok
    const next: CanonicalMessage[] = [...base];
    next.push({ id: 'u2', seq: seq++, role: 'user', parts: [{ type: 'text', text: 'x'.repeat(110_000) }] }); // ~29K tok
    for (let i = 0; i < 8; i++) {
      next.push({ id: `am${i}`, seq: seq++, role: 'assistant', parts: [{ type: 'tool_call', callId: `cm${i}`, name: 'bash', argsJson: '{}' }] });
      next.push({ id: `tm${i}`, seq: seq++, role: 'tool', parts: [{ type: 'tool_result', callId: `cm${i}`, name: 'bash', content: `med_${i}:${medOut}` }] });
    }
    next.push({ id: 'am_hot1', seq: seq++, role: 'assistant', parts: [{ type: 'tool_call', callId: 'cm_h1', name: 'read', argsJson: '{}' }] });
    next.push({ id: 'tm_hot1', seq: seq++, role: 'tool', parts: [{ type: 'tool_result', callId: 'cm_h1', name: 'read', content: 'latest1' }] });
    next.push({ id: 'am_hot2', seq: seq++, role: 'assistant', parts: [{ type: 'tool_call', callId: 'cm_h2', name: 'read', argsJson: '{}' }] });
    next.push({ id: 'tm_hot2', seq: seq++, role: 'tool', parts: [{ type: 'tool_result', callId: 'cm_h2', name: 'read', content: 'latest2' }] });

    const second = engine.materialize('s_adaptive', next);
    expect(second.masking.triggered).toBe(true);
    // 10 previously archived + 8 newly swept medium (750 tok) outputs = 18 masked total!
    expect(second.masking.maskedCount).toBe(18);
  });

  it('never swallows post-compaction messages with stale pre-compaction folded blocks', async () => {
    const { engine } = await makeTempEngine();
    const preCompaction: CanonicalMessage[] = [
      { id: 'old1', seq: 1, role: 'user', parts: [{ type: 'text', text: 'Old task phase 1' }] },
      { id: 'old2', seq: 2, role: 'assistant', parts: [{ type: 'text', text: 'Finished old phase 1' }] },
      { id: 'old3', seq: 3, role: 'user', parts: [{ type: 'text', text: 'Old task phase 2' }] },
      { id: 'old4', seq: 4, role: 'assistant', parts: [{ type: 'text', text: 'Finished old phase 2' }] },
      { id: 'old5', seq: 5, role: 'user', parts: [{ type: 'text', text: 'Current active prompt' }] },
    ];

    const foldRes = engine.fold('s_compact_reset', preCompaction, [
      { startSeq: 1, endSeq: 4, topic: 'Old pre-compaction work', summary: 'Summary of old work' },
    ]);
    expect(foldRes.committed.length).toBe(1);

    // Confirm block applies on the original matching timeline
    const beforeReset = engine.materialize('s_compact_reset', preCompaction);
    expect(beforeReset.messages[0]!.kind).toBe('folded_block');

    // Simulate host compaction resetting seq back to 1..4 with brand-new messages!
    const postCompaction: CanonicalMessage[] = [
      { id: 'new1', seq: 1, role: 'user', parts: [{ type: 'text', text: '[Compaction summary]' }] },
      { id: 'new2', seq: 2, role: 'user', parts: [{ type: 'text', text: 'Stop old work, fix the diff report now!' }] },
      { id: 'new3', seq: 3, role: 'assistant', parts: [{ type: 'text', text: 'Checking diff report...' }] },
      { id: 'new4', seq: 4, role: 'user', parts: [{ type: 'text', text: 'Can you hear me?!' }] },
    ];

    const afterReset = engine.materialize('s_compact_reset', postCompaction);
    // ZERO new messages may be swallowed by the stale pre-compaction seq 1-4 block!
    expect(afterReset.messages.some((m) => m.kind === 'folded_block')).toBe(false);
    expect(afterReset.messages.length).toBe(4);
    const texts = afterReset.messages.map((m) => (m.parts[0]?.type === 'text' ? m.parts[0].text : ''));
    expect(texts).toContain('Stop old work, fix the diff report now!');
    expect(texts).toContain('Can you hear me?!');

    // Also verify new folds on the post-compaction timeline are NOT blocked by stale overlap!
    const newFold = engine.fold('s_compact_reset', postCompaction, [
      { startSeq: 1, endSeq: 3, topic: 'Post-compaction span', summary: 'Fresh post-compaction summary' },
    ]);
    expect(newFold.committed.length).toBe(1);
    const afterNewFold = engine.materialize('s_compact_reset', postCompaction);
    expect(afterNewFold.messages[0]!.kind).toBe('folded_block');
    expect(afterNewFold.messages[1]!.parts[0]!.type === 'text' ? afterNewFold.messages[1]!.parts[0]!.text : '').toBe('Can you hear me?!');
  });
});

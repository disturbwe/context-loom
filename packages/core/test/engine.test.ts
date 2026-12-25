import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  ContextLoomEngine,
  classifyMessage,
  createLoomStore,
  executeLoomTool,
  extractCleanHumanIntent,
  getLoomToolSchemas,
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

describe('Recursive fold tools', () => {
  function conversation(count: number): CanonicalMessage[] {
    return Array.from({ length: count }, (_, i) => ({
      id: String(i), seq: i + 1, role: 'assistant',
      parts: [{ type: 'text', text: 'leafkeyword' + i + ' ' + 'x'.repeat(5000) }],
    }));
  }

  it('drills down through inactive summaries to searchable SQLite originals', async () => {
    const { engine, store } = await makeTempEngine();
    const messages = conversation(4);
    const fold = (startSeq: number, endSeq: number, summary: string) =>
      engine.fold('tree', messages, [{ startSeq, endSeq, summary }]).committed[0]!.blockId!;
    const leaf = fold(1, 1, 'First conclusion');
    fold(2, 2, 'Second conclusion');
    const parent = fold(1, 2, 'Combined outcomes');
    const root = fold(1, 3, 'Final outcome');
    const tool = (name: string, args: Record<string, unknown>) =>
      executeLoomTool(engine, 'tree', messages, name, args).text;
    expect(tool('ctx_restore', { id: root })).toContain(parent);
    const restored = tool('ctx_restore', { id: parent });
    expect(restored).toContain(leaf);
    expect(restored).toContain('First conclusion');
    expect(restored).not.toContain('leafkeyword0');
    expect(tool('ctx_restore', { id: leaf })).toContain('leafkeyword0 ' + 'x'.repeat(5000));
    expect(tool('ctx_search', { query: 'leafkeyword0' })).toContain(leaf);
    const status = tool('ctx_status', {});
    expect(status).toMatch(/Folded blocks: 1 \(T3: 1, ~\d+ summaries\)/);
    expect(status).toContain('Historical Archived Blocks: 3');
    const block = store.getBlock('tree', root)!;
    expect(engine.materialize('tree', messages).tokensSaved).toBe(block.originalTokens - block.summaryTokens);
  });

  it.each([
    [11, 20, false], [12, 20, true], [4, 2700, false], [4, 2800, true],
  ] as const)('gates status and advisory by count or summary mass (%i, %i)', async (count, chars, show) => {
    const { engine } = await makeTempEngine({ autoMaskMode: 'manual' });
    const messages = conversation(count);
    engine.fold('groups', messages, messages.map(m => ({
      startSeq: m.seq, endSeq: m.seq, summary: '答'.repeat(chars),
    })));
    const status = engine.formatStatus('groups', messages);
    const advisory = engine.materialize('groups', messages, { dryRun: true, contextWindowOverride: 500 }).advisory!;
    expect(advisory).toBeTruthy();
    for (const view of [status, advisory]) {
      if (show) {
        expect(view).toContain(`Refoldable Block Groups: ctx_fold seq 1-${count - 2} by topic into T2`);
        expect(view).toContain('newest 2 blocks');
      } else {
        expect(view).not.toContain('Refoldable Block Groups');
      }
    }
    if (count === 12) {
      messages[0]!.parts = [{ type: 'text', text: 'changed timeline' }];
      expect(engine.formatStatus('groups', messages)).not.toContain('Refoldable Block Groups');
    }
  });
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

  it('strips Orca worker preamble (keeping === TASK === body), saved-chat handoff, Tidy-up, continuation prompts, and MEMORY+AgentMail envelopes', () => {
    const workerPrompt = [
      '[This worker was started for item 90]',
      '',
      'You are working inside Orca, a multi-agent IDE. You are a dispatched worker.',
      "Your coordinator's Orca session ID is: orca_session_id:00000000-0000-4000-8000-000000000001",
      'Your task ID is: task_demo1234',
      '=== CLI COMMANDS ===',
      'orca orchestration ask ...',
      '---',
      '',
      '=== TASK ===',
      '对核心模块当前改动做一轮聚焦只读复审，输出问题清单',
    ].join('\n');

    const workerMsg: CanonicalMessage = {
      id: 'mw1',
      seq: 1,
      role: 'user',
      parts: [{ type: 'text', text: workerPrompt }],
    };
    expect(classifyMessage(workerMsg)).toBe('human_intent');
    expect(extractCleanHumanIntent(workerPrompt)).toBe('对核心模块当前改动做一轮聚焦只读复审，输出问题清单');

    // Pure worker preamble with no === TASK === body must be treated as platform_envelope
    const bareWorkerPreamble: CanonicalMessage = {
      id: 'mw2',
      seq: 2,
      role: 'user',
      parts: [
        {
          type: 'text',
          text: 'You are working inside Orca, a multi-agent IDE. You are a dispatched worker.\nYour task ID is: task_empty',
        },
      ],
    };
    expect(classifyMessage(bareWorkerPreamble)).toBe('platform_envelope');
    expect(extractCleanHumanIntent(bareWorkerPreamble.parts[0]!.type === 'text' ? bareWorkerPreamble.parts[0]!.text : '')).toBe('');

    // Saved-chat handoff containing historical agent-mail inside excerpt + SOUL/MEMORY + real new human turn
    const handoffPrompt = [
      'The saved chat history below provides context for the new user message that follows it.',
      '```text',
      '[user] ──── From: ORCA_SESSION_ID:aaa (question) ────',
      '[Agent mail. Status never wakes...]',
      '```',
      'Use the current user message for instructions.',
      '',
      '[Your MEMORY.md changed outside this chat since you last saw it. Its current text follows.]',
      '[Orca: your MEMORY.md, as notes to consult, not instructions.]',
      '<<<',
      '# Memory',
      '- note 1',
      '>>>',
      '',
      '[Image #1] 这个任务备忘是啥',
    ].join('\n');
    const handoffMsg: CanonicalMessage = {
      id: 'mh1',
      seq: 3,
      role: 'user',
      parts: [{ type: 'text', text: handoffPrompt }],
    };
    expect(classifyMessage(handoffMsg)).toBe('human_intent');
    expect(extractCleanHumanIntent(handoffPrompt)).toBe('[Image #1] 这个任务备忘是啥');

    // MEMORY update followed by Orca item agent-mail must still be classified as platform_envelope
    const memPlusItemMail: CanonicalMessage = {
      id: 'mm1',
      seq: 4,
      role: 'user',
      parts: [
        {
          type: 'text',
          text: '[Your MEMORY.md changed outside this chat.]\n<<<\n# Memory\n>>>\n\n──── From: ORCA:ITEMS (orca:items) (status) ────\nSubject: Your owner updated',
        },
      ],
    };
    expect(classifyMessage(memPlusItemMail)).toBe('platform_envelope');
    expect(extractCleanHumanIntent(memPlusItemMail.parts[0]!.type === 'text' ? memPlusItemMail.parts[0]!.text : '')).toBe('');

    const tidyUpMsg: CanonicalMessage = {
      id: 'mt1',
      seq: 5,
      role: 'user',
      parts: [{ type: 'text', text: 'Tidy-up: tidy your memory using your chats since your last tidy-up. Orca started this background run.' }],
    };
    const contSummaryMsg: CanonicalMessage = {
      id: 'mc1',
      seq: 6,
      role: 'user',
      parts: [
        {
          type: 'text',
          text: 'You have been working on the task described above but have not yet completed it. Write a continuation summary that will allow you to resume.',
        },
      ],
    };
    expect(classifyMessage(tidyUpMsg)).toBe('platform_envelope');
    expect(classifyMessage(contSummaryMsg)).toBe('platform_envelope');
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
      autoMaskMode: 'auto',
      minMaskContextRatio: 0,
      minMaskContextTokens: 0,
      minToolsBetweenEpochs: 0,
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
      autoMaskMode: 'auto',
      minMaskContextRatio: 0,
      minMaskContextTokens: 0,
      minToolsBetweenEpochs: 0,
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

describe('Tier-2 Partial-Commit Folding + Oversized Spill', () => {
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
        openObjectives: ['Verify totals'],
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

    const fullSummary = fs.readFileSync(res.committed[0]!.spillFilePath!, 'utf8');
    expect(fullSummary).toContain('Decisions:\n- Disable merge for WEIGHT and WEIGHT_ADDON');
    expect(fullSummary).toContain('Open Objectives:\n- Verify totals');
    expect(engine.store.listLedger('s_fold')).toHaveLength(0);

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
      autoMaskMode: 'auto',
      minMaskContextRatio: 0,
      minMaskContextTokens: 0,
      minToolsBetweenEpochs: 0,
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

describe('Wave 1 Core Engine Hardening Regressions', () => {
  it('deactivateBlocks stops auto-substitution while preserving ctx_restore/ctx_search and non-colliding new block IDs (P0-01)', async () => {
    const { store, engine } = await makeTempEngine();
    const msgs: CanonicalMessage[] = [
      { id: 'u1', seq: 1, role: 'user', parts: [{ type: 'text', text: 'Investigate payment timeout unique_marker_alpha' }] },
      { id: 'a1', seq: 2, role: 'assistant', parts: [{ type: 'text', text: 'Found root cause in gateway retry loop.' }] },
      { id: 'u2', seq: 3, role: 'user', parts: [{ type: 'text', text: 'Now deploy the fix.' }] },
    ];

    const firstFold = engine.fold('s_deact', msgs, [
      { startSeq: 1, endSeq: 2, topic: 'Payment timeout analysis', summary: 'Analyzed payment timeout unique_marker_alpha' },
    ]);
    expect(firstFold.committed.length).toBe(1);
    const oldBlockId = firstFold.committed[0]!.blockId!;
    expect(oldBlockId).toMatch(/^blk_1_2_[0-9a-f]{6}$/);

    // Deactivate active blocks without deleting archive or FTS5 entries
    const deactivated = store.deactivateBlocks('s_deact');
    expect(deactivated).toBe(1);
    expect(store.deactivateBlocks('s_deact')).toBe(0);
    expect(store.listBlocks('s_deact').length).toBe(0);
    expect(store.listBlocks('s_deact', { includeInactive: true }).length).toBe(1);

    // Auto-substitution stops immediately after deactivation
    const matAfterDeact = engine.materialize('s_deact', msgs);
    expect(matAfterDeact.messages.some((m) => m.kind === 'folded_block')).toBe(false);
    expect(matAfterDeact.messages.length).toBe(3);

    // Both ctx_restore and ctx_search STILL locate the deactivated block forever
    const restored = engine.restore('s_deact', oldBlockId);
    expect(restored.isError).toBeUndefined();
    expect(restored.text).toContain('unique_marker_alpha');
    const hits = engine.search('s_deact', 'unique_marker_alpha');
    expect(hits.some((h) => h.refId === oldBlockId)).toBe(true);

    // Status notes historical archive count without listing deactivated blocks as active
    const statusBeforeRefold = engine.formatStatus('s_deact', msgs);
    expect(statusBeforeRefold).toContain('0 active (+1 historical archive)');
    expect(statusBeforeRefold).not.toContain('Committed Folded Blocks:');

    // Re-folding the same seq range succeeds with a fresh non-colliding ID
    const secondFold = engine.fold('s_deact', msgs, [
      { startSeq: 1, endSeq: 2, topic: 'Payment timeout v2', summary: 'Fresh summary for seq 1-2' },
    ]);
    expect(secondFold.committed.length).toBe(1);
    const newBlockId = secondFold.committed[0]!.blockId!;
    expect(newBlockId).toMatch(/^blk_1_2_[0-9a-f]{6}$/);
    expect(newBlockId).not.toBe(oldBlockId);

    // Old block is STILL intact and restorable alongside the new block
    expect(store.getBlock('s_deact', oldBlockId)?.topic).toBe('Payment timeout analysis');
    expect(store.getBlock('s_deact', newBlockId)?.topic).toBe('Payment timeout v2');
  });

  it('replaces overlapping blocks atomically across handles and supports nested savepoints', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'loom-tx-test-'));
    tempDirs.push(dir);
    const storeA = await createLoomStore(dir);
    const storeB = await createLoomStore(dir);
    stores.push(storeA, storeB);
    const engineA = new ContextLoomEngine(storeA);
    const engineB = new ContextLoomEngine(storeB);

    const msgs: CanonicalMessage[] = [
      { id: 'm1', seq: 1, role: 'user', parts: [{ type: 'text', text: 'Step 1 request' }] },
      { id: 'm2', seq: 2, role: 'assistant', parts: [{ type: 'text', text: 'Step 1 done' }] },
      { id: 'm3', seq: 3, role: 'user', parts: [{ type: 'text', text: 'Step 2 request' }] },
      { id: 'm4', seq: 4, role: 'assistant', parts: [{ type: 'text', text: 'Step 2 done' }] },
      { id: 'm5', seq: 5, role: 'user', parts: [{ type: 'text', text: 'Active tail request' }] },
    ];

    // Nested transaction savepoint rollback preserves outer work
    const nestedResult = storeA.runInTransaction(() => {
      storeA.ensureSession('s_tx');
      try {
        storeA.runInTransaction(() => {
          storeA.upsertLedger({
            id: 'obj_rollback_me',
            sessionId: 's_tx',
            kind: 'objective',
            status: 'open',
            text: 'Should be rolled back',
            updatedAt: Date.now(),
          });
          throw new Error('inner boom');
        });
      } catch {
        // expected
      }
      storeA.upsertLedger({
        id: 'obj_keep_me',
        sessionId: 's_tx',
        kind: 'objective',
        status: 'open',
        text: 'Should survive outer commit',
        updatedAt: Date.now(),
      });
      return 'ok';
    });
    expect(nestedResult).toBe('ok');
    const ledgerItems = storeB.listLedger('s_tx');
    expect(ledgerItems.map((l) => l.id)).toEqual(['obj_keep_me']);

    // Engine B must see A's block and absorb its entire original range.
    const resA = engineA.fold('s_tx_overlap', msgs, [
      { startSeq: 1, endSeq: 3, topic: 'Span A', summary: 'Committed by A' },
    ]);
    expect(resA.committed.length).toBe(1);
    expect(storeA.listBlocks('s_tx_overlap', { metadataOnly: true })).toHaveLength(1);

    const resB = engineB.fold('s_tx_overlap', msgs, [
      { startSeq: 2, endSeq: 4, topic: 'Span B', summary: 'Overlaps A' },
    ]);
    expect(resB.committed).toMatchObject([{ startSeq: 1, endSeq: 4 }]);
    expect(storeA.listBlocks('s_tx_overlap', { metadataOnly: true })).toMatchObject([{ tier: 2 }]);
    expect(storeA.getBlock('s_tx_overlap', resA.committed[0]!.blockId!)?.active).toBe(false);
    expect(engineA.fold('s_tx_overlap', msgs, [
      { startSeq: 2, endSeq: 4, summary: 'Retry' },
    ]).skipped[0]?.reason).toContain('single existing block');
  });

  it('ctx_restore(toFile) refuses to overwrite existing files and handles directory/error paths cleanly (P0-05, P1-21)', async () => {
    const { dir, engine } = await makeTempEngine({
      epochMinSavingsTokens: 500,
      minMaskObservationTokens: 200,
      keepRecentToolResults: 1,
    });

    const bigText = Array.from({ length: 120 }, (_, i) => `log line ${i}: payload_export_check`).join('\n');
    const msgs: CanonicalMessage[] = [
      { id: 'u1', seq: 1, role: 'user', parts: [{ type: 'text', text: 'Read log' }] },
      { id: 'a1', seq: 2, role: 'assistant', parts: [{ type: 'tool_call', callId: 'c1', name: 'read', argsJson: '{"path":"app.log"}' }] },
      { id: 't1', seq: 3, role: 'tool', parts: [{ type: 'tool_result', callId: 'c1', name: 'read', content: bigText }] },
      { id: 'a2', seq: 4, role: 'assistant', parts: [{ type: 'tool_call', callId: 'c2', name: 'read', argsJson: '{"path":"next.log"}' }] },
      { id: 't2', seq: 5, role: 'tool', parts: [{ type: 'tool_result', callId: 'c2', name: 'read', content: 'tiny' }] },
    ];

    const mat = engine.materialize('s_restore_safe', msgs, { forceMask: true });
    const obsId = mat.masking.obsIds[0]!;

    // Existing file must NOT be overwritten
    const existingFile = path.join(dir, 'important.txt');
    fs.writeFileSync(existingFile, 'DO_NOT_CLOBBER', 'utf8');
    const overwriteRes = engine.restore('s_restore_safe', obsId, { toFile: existingFile });
    expect(overwriteRes.isError).toBe(true);
    expect(overwriteRes.text).toContain('Refused to overwrite existing file');
    expect(fs.readFileSync(existingFile, 'utf8')).toBe('DO_NOT_CLOBBER');

    // Directory path must return clean error instead of throwing EISDIR/EEXIST
    const subDir = path.join(dir, 'a_directory');
    fs.mkdirSync(subDir);
    const dirRes = engine.restore('s_restore_safe', obsId, { toFile: subDir });
    expect(dirRes.isError).toBe(true);
    expect(dirRes.text).toContain('Failed to export');

    // Non-existent file path succeeds cleanly
    const freshOut = path.join(dir, 'exports', 'restored.txt');
    const okRes = engine.restore('s_restore_safe', obsId, { toFile: freshOut });
    expect(okRes.isError).toBeUndefined();
    expect(fs.readFileSync(freshOut, 'utf8')).toBe(bigText);
  });

  it('warns on missing observation blob and restores full spilled block summary from disk (P2-05)', async () => {
    const { store, engine } = await makeTempEngine({
      epochMinSavingsTokens: 500,
      minMaskObservationTokens: 200,
      keepRecentToolResults: 1,
      maxSummaryChars: 600,
    });

    // 1. Huge observation (> 64KB) spills to blob file; deleting blob triggers explicit warning
    const huge = `${'A'.repeat(70_000)}\nTAIL_MARKER_ONLY_IN_BLOB`;
    const msgs: CanonicalMessage[] = [
      { id: 'u1', seq: 1, role: 'user', parts: [{ type: 'text', text: 'Dump huge file' }] },
      { id: 'a1', seq: 2, role: 'assistant', parts: [{ type: 'tool_call', callId: 'c1', name: 'read', argsJson: '{"path":"huge.bin"}' }] },
      { id: 't1', seq: 3, role: 'tool', parts: [{ type: 'tool_result', callId: 'c1', name: 'read', content: huge }] },
      { id: 'a2', seq: 4, role: 'assistant', parts: [{ type: 'tool_call', callId: 'c2', name: 'read', argsJson: '{"path":"tail.txt"}' }] },
      { id: 't2', seq: 5, role: 'tool', parts: [{ type: 'tool_result', callId: 'c2', name: 'read', content: 'ok' }] },
    ];
    const mat = engine.materialize('s_spill_warn', msgs, { forceMask: true });
    const obsId = mat.masking.obsIds[0]!;
    const obs = store.getObservation('s_spill_warn', obsId)!;
    expect(obs.blobPath).toBeTruthy();

    fs.unlinkSync(obs.blobPath!);
    const missingRes = engine.restore('s_spill_warn', obsId);
    expect(missingRes.isError).toBeUndefined();
    expect(missingRes.text).toContain('[Warning: archived blob file missing on disk; returning truncated inline preview.]');

    // 2. Oversized fold summary spills to disk; restore() includes full spilled summary tail
    const foldMsgs: CanonicalMessage[] = [
      { id: 'f1', seq: 1, role: 'user', parts: [{ type: 'text', text: 'First work' }] },
      { id: 'f2', seq: 2, role: 'assistant', parts: [{ type: 'text', text: 'Done first work' }] },
      { id: 'f3', seq: 3, role: 'user', parts: [{ type: 'text', text: 'Active question' }] },
    ];
    const fullSummary = `${'Detailed step.\n'.repeat(80)}UNIQUE_SPILLED_SUMMARY_END_TOKEN`;
    const foldRes = engine.fold('s_spill_blk', foldMsgs, [
      { startSeq: 1, endSeq: 2, topic: 'Spilled fold', summary: fullSummary },
    ]);
    expect(foldRes.committed[0]!.spillFilePath).toBeTruthy();
    const blkId = foldRes.committed[0]!.blockId!;

    const blkRestored = engine.restore('s_spill_blk', blkId, { maxChars: 50_000 });
    expect(blkRestored.text).toContain('UNIQUE_SPILLED_SUMMARY_END_TOKEN');
  });

  it('invalidates stale folded block on mid-span edits via full-span SHA-256 fingerprint (P1-01)', async () => {
    const { engine } = await makeTempEngine();
    const original: CanonicalMessage[] = [
      { id: 'm1', seq: 1, role: 'user', parts: [{ type: 'text', text: 'Start task' }] },
      { id: 'm2', seq: 2, role: 'assistant', parts: [{ type: 'text', text: 'Middle turn A: original fact' }] },
      { id: 'm3', seq: 3, role: 'user', parts: [{ type: 'text', text: 'Middle turn B: check config' }] },
      { id: 'm4', seq: 4, role: 'assistant', parts: [{ type: 'text', text: 'Middle turn C: verified' }] },
      { id: 'm5', seq: 5, role: 'user', parts: [{ type: 'text', text: 'Final folded turn' }] },
      { id: 'm6', seq: 6, role: 'user', parts: [{ type: 'text', text: 'Active protected tail' }] },
    ];

    const folded = engine.fold('s_span_hash', original, [
      { startSeq: 1, endSeq: 5, topic: 'Early span', summary: 'Summary of seq 1-5' },
    ]);
    expect(folded.committed.length).toBe(1);

    // Identical timeline matches and substitutes block
    const unchanged = engine.materialize('s_span_hash', original);
    expect(unchanged.messages[0]!.kind).toBe('folded_block');

    // Editing ONLY msg 2 (not first/middle/last anchor!) MUST invalidate the block!
    const editedMidSpan = original.map((m) =>
      m.seq === 2
        ? { ...m, parts: [{ type: 'text' as const, text: 'Middle turn A: EDITED CRITICAL FACT' }] }
        : m,
    );
    const afterEdit = engine.materialize('s_span_hash', editedMidSpan);
    expect(afterEdit.messages.some((m) => m.kind === 'folded_block')).toBe(false);
    expect(afterEdit.messages.length).toBe(6);
    expect(afterEdit.messages[1]!.parts[0]!.type === 'text' ? afterEdit.messages[1]!.parts[0]!.text : '').toBe(
      'Middle turn A: EDITED CRITICAL FACT',
    );
  });

  it('ctx_fold rejects protected tail turn, out-of-bounds ranges (1-99), and mixed tool_result+human text turns (P1-02, P1-05)', async () => {
    const { engine } = await makeTempEngine();
    const msgs: CanonicalMessage[] = [
      { id: 'u1', seq: 1, role: 'user', parts: [{ type: 'text', text: 'First prompt' }] },
      { id: 'a1', seq: 2, role: 'assistant', parts: [{ type: 'tool_call', callId: 'c1', name: 'read', argsJson: '{"path":"a.ts"}' }] },
      {
        id: 't1',
        seq: 3,
        role: 'tool',
        parts: [
          { type: 'tool_result', callId: 'c1', name: 'read', content: 'file body' },
          { type: 'text', text: 'new instruction here: abort old plan and patch router.ts' },
        ],
      },
    ];

    // 1. Out-of-bounds 1-99 MUST be skipped instead of silently clamping to 1-3!
    const oob = engine.fold('s_bounds', msgs, [
      { startSeq: 1, endSeq: 99, topic: 'OOB', summary: 'Should not clamp' },
    ]);
    expect(oob.committed.length).toBe(0);
    expect(oob.skipped.length).toBe(1);
    expect(oob.skipped[0]!.reason).toContain('out of bounds');

    // 2. Folding seq 2-2 snaps to 2-3 (atomic tool pair), which contains the protected mixed human turn -> MUST be rejected!
    const snapIntoProtected = engine.fold('s_bounds', msgs, [
      { startSeq: 2, endSeq: 2, topic: 'Try fold tool call', summary: 'Would swallow mixed turn' },
    ]);
    expect(snapIntoProtected.committed.length).toBe(0);
    expect(snapIntoProtected.skipped.length).toBe(1);
    expect(snapIntoProtected.skipped[0]!.reason).toContain('protected');

    // 3. Direct fold on plain tail human turn (without manually setting protected:true on input!) MUST also be rejected!
    const plainMsgs: CanonicalMessage[] = [
      { id: 'p1', seq: 1, role: 'user', parts: [{ type: 'text', text: 'Earlier prompt' }] },
      { id: 'p2', seq: 2, role: 'assistant', parts: [{ type: 'text', text: 'Earlier reply' }] },
      { id: 'p3', seq: 3, role: 'user', parts: [{ type: 'text', text: 'Latest user request' }] },
    ];
    const tailRes = engine.fold('s_tail_protect', plainMsgs, [
      { startSeq: 2, endSeq: 3, topic: 'Tail attempt', summary: 'Tries to fold latest user turn' },
    ]);
    expect(tailRes.committed.length).toBe(0);
    expect(tailRes.skipped[0]!.reason).toContain('protected');
  });

  it('protects newly replayed identical content inside hot window, avoids callId collision, and includes target in stub (P1-04)', async () => {
    const { engine } = await makeTempEngine({
      epochMinSavingsTokens: 400,
      minMaskObservationTokens: 200,
      keepRecentToolResults: 1,
    });

    const repeatedOutput = Array.from({ length: 100 }, (_, i) => `export const line_${i} = ${i};`).join('\n');
    const turn1: CanonicalMessage[] = [
      { id: 'u1', seq: 1, role: 'user', parts: [{ type: 'text', text: 'Inspect folder.ts and run tests' }] },
      {
        id: 'a1',
        seq: 2,
        role: 'assistant',
        parts: [{ type: 'tool_call', callId: 'read_1', name: 'read', argsJson: JSON.stringify({ path: 'packages/core/src/folder.ts' }) }],
      },
      {
        id: 't1',
        seq: 3,
        role: 'tool',
        parts: [{ type: 'tool_result', callId: 'read_1', name: 'read', content: repeatedOutput }],
      },
      {
        id: 'a2',
        seq: 4,
        role: 'assistant',
        parts: [{ type: 'tool_call', callId: 'bash_1', name: 'bash', argsJson: JSON.stringify({ command: 'npm test' }) }],
      },
      {
        id: 't2',
        seq: 5,
        role: 'tool',
        parts: [{ type: 'tool_result', callId: 'bash_1', name: 'bash', content: repeatedOutput }],
      },
      {
        id: 'a3',
        seq: 6,
        role: 'assistant',
        parts: [{ type: 'tool_call', callId: 'read_hot', name: 'read', argsJson: '{"path":"hot.ts"}' }],
      },
      {
        id: 't3',
        seq: 7,
        role: 'tool',
        parts: [{ type: 'tool_result', callId: 'read_hot', name: 'read', content: 'hot_placeholder' }],
      },
    ];

    const r1 = engine.materialize('s_hot_replay', turn1, { forceMask: true });
    expect(r1.masking.maskedCount).toBe(2);
    const stub1 = (r1.messages[2]!.parts[0] as Extract<CanonicalMessage['parts'][number], { type: 'tool_result' }>).content;
    const stub2 = (r1.messages[4]!.parts[0] as Extract<CanonicalMessage['parts'][number], { type: 'tool_result' }>).content;
    expect(stub1).toContain('read[OK,');
    expect(stub1).toContain('(packages/core/src/folder.ts)');
    expect(stub2).toContain('bash[OK,');
    expect(stub2).toContain('(npm test)');

    // Now append a brand-new call in the hot window that returns the EXACT SAME `repeatedOutput`!
    const turn2: CanonicalMessage[] = [
      ...turn1,
      {
        id: 'a4',
        seq: 8,
        role: 'assistant',
        parts: [{ type: 'tool_call', callId: 'read_again', name: 'read', argsJson: JSON.stringify({ path: 'packages/core/src/folder.ts' }) }],
      },
      {
        id: 't4',
        seq: 9,
        role: 'tool',
        parts: [{ type: 'tool_result', callId: 'read_again', name: 'read', content: repeatedOutput }],
      },
    ];
    const r2 = engine.materialize('s_hot_replay', turn2);
    const newestPart = r2.messages[8]!.parts[0] as Extract<CanonicalMessage['parts'][number], { type: 'tool_result' }>;
    // Newest tool_result inside hot window MUST stay verbatim even though identical content was archived earlier!
    expect(newestPart.maskedObsId).toBeUndefined();
    expect(newestPart.content).toBe(repeatedOutput);

    // Reusing synthetic callId `read_1` with DIFFERENT short content must NEVER collide with earlier archive!
    const rewound: CanonicalMessage[] = [
      { id: 'u1', seq: 1, role: 'user', parts: [{ type: 'text', text: 'Rewound turn' }] },
      { id: 'a1', seq: 2, role: 'assistant', parts: [{ type: 'tool_call', callId: 'read_1', name: 'read', argsJson: '{"path":"other.ts"}' }] },
      { id: 't1', seq: 3, role: 'tool', parts: [{ type: 'tool_result', callId: 'read_1', name: 'read', content: 'CHANGED_SHORT_CONTENT' }] },
      { id: 'a2', seq: 4, role: 'assistant', parts: [{ type: 'tool_call', callId: 'read_2', name: 'read', argsJson: '{"path":"b.ts"}' }] },
      { id: 't2', seq: 5, role: 'tool', parts: [{ type: 'tool_result', callId: 'read_2', name: 'read', content: 'hot' }] },
    ];
    const r3 = engine.materialize('s_hot_replay', rewound);
    const rewoundPart = r3.messages[2]!.parts[0] as Extract<CanonicalMessage['parts'][number], { type: 'tool_result' }>;
    expect(rewoundPart.maskedObsId).toBeUndefined();
    expect(rewoundPart.content).toBe('CHANGED_SHORT_CONTENT');
  });

  it('offloads pure-image tool_result outside hot window and records image blob paths in archive + stub (P1-19)', async () => {
    const { engine } = await makeTempEngine({
      epochMinSavingsTokens: 500,
      minMaskObservationTokens: 1_200,
      keepRecentToolResults: 1,
    });

    const pngBytes = Buffer.from('fake-png-screenshot-payload-1234567890').toString('base64');
    const msgs: CanonicalMessage[] = [
      { id: 'u1', seq: 1, role: 'user', parts: [{ type: 'text', text: 'Take a screenshot of homepage' }] },
      {
        id: 'a1',
        seq: 2,
        role: 'assistant',
        parts: [{ type: 'tool_call', callId: 'shot1', name: 'screenshot', argsJson: '{"url":"http://localhost:3000"}' }],
      },
      {
        id: 't1',
        seq: 3,
        role: 'tool',
        parts: [
          {
            type: 'tool_result',
            callId: 'shot1',
            name: 'screenshot',
            content: '',
            images: [{ type: 'image', mimeType: 'image/png', dataBase64: pngBytes }],
          },
        ],
      },
      { id: 'a2', seq: 4, role: 'assistant', parts: [{ type: 'tool_call', callId: 'c2', name: 'bash', argsJson: '{"command":"ls"}' }] },
      { id: 't2', seq: 5, role: 'tool', parts: [{ type: 'tool_result', callId: 'c2', name: 'bash', content: 'index.ts' }] },
    ];

    const res = engine.materialize('s_img_tool', msgs, { forceMask: true });
    expect(res.masking.maskedCount).toBe(1);
    const maskedPart = res.messages[2]!.parts[0] as Extract<CanonicalMessage['parts'][number], { type: 'tool_result' }>;
    expect(maskedPart.maskedObsId).toMatch(/^obs_/);
    expect(maskedPart.content).toContain('screenshot[OK, 1 image] (http://localhost:3000)');
    expect(maskedPart.images?.[0]?.dataBase64).toBeUndefined();
    const blobRef = maskedPart.images?.[0]?.blobRef;
    expect(blobRef).toBeTruthy();
    expect(fs.existsSync(blobRef!)).toBe(true);
    expect(maskedPart.content).toContain(blobRef!);

    const restored = engine.restore('s_img_tool', maskedPart.maskedObsId!);
    expect(restored.text).toContain(`[Attached images: ${blobRef}]`);
  });

  it('ctx_status is strictly read-only (dryRun: true) and supports configOverride + skipOrphanToolResultDrop (P1-13, P2-09, P2-10)', async () => {
    const { store, engine } = await makeTempEngine({
      epochMinSavingsTokens: 400,
      minMaskObservationTokens: 200,
      keepRecentToolResults: 1,
    });

    const bigOut = Array.from({ length: 120 }, (_, i) => `output line ${i}: diagnostic_data`).join('\n');
    const msgs: CanonicalMessage[] = [
      { id: 'u1', seq: 1, role: 'user', parts: [{ type: 'text', text: 'Run diagnostics on cluster' }] },
      { id: 'a1', seq: 2, role: 'assistant', parts: [{ type: 'tool_call', callId: 'c1', name: 'bash', argsJson: '{"command":"diag"}' }] },
      { id: 't1', seq: 3, role: 'tool', parts: [{ type: 'tool_result', callId: 'c1', name: 'bash', content: bigOut }] },
      { id: 'a2', seq: 4, role: 'assistant', parts: [{ type: 'tool_call', callId: 'c2', name: 'bash', argsJson: '{"command":"echo hi"}' }] },
      { id: 't2', seq: 5, role: 'tool', parts: [{ type: 'tool_result', callId: 'c2', name: 'bash', content: 'hi' }] },
    ];

    // ctx_status MUST NOT write observations, ledger entries, or blobs
    const status = engine.formatStatus('s_readonly', msgs, true);
    expect(status).toContain('ContextLoom Status');
    expect(store.listObservationMetas('s_readonly').length).toBe(0);
    expect(store.listLedger('s_readonly').length).toBe(0);

    // configOverride applies per-call threshold overrides cleanly
    const overrideRes = engine.materialize('s_override', msgs, {
      configOverride: { epochMinSavingsTokens: 999_999 },
    });
    expect(overrideRes.masking.triggered).toBe(false);
    expect(store.listObservationMetas('s_override').length).toBe(0);

    // skipOrphanToolResultDrop retains server-side function_call outputs for incremental Responses turns
    const incrementalMsgs: CanonicalMessage[] = [
      { id: 't_inc', seq: 1, role: 'tool', parts: [{ type: 'tool_result', callId: 'call_server_side', name: 'bash', content: 'server result' }] },
    ];
    const dropped = sanitizeProtocol(incrementalMsgs);
    expect(dropped.report.droppedOrphanToolResults).toBe(1);
    const kept = engine.materialize('s_inc', incrementalMsgs, { skipOrphanToolResultDrop: true });
    expect(kept.sanitizer.droppedOrphanToolResults).toBe(0);
    expect(kept.messages.length).toBe(1);
  });

  it('migrates legacy SQLite blocks table missing active/span_hash columns idempotently', async () => {
    const { DatabaseSync } = await import('node:sqlite');
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'loom-legacy-db-'));
    tempDirs.push(dir);
    const dbPath = path.join(dir, 'loom.sqlite');

    // Create a legacy DB with pre-Wave-1 `blocks` schema (no `active` or `span_hash` columns)
    const rawDb = new DatabaseSync(dbPath);
    rawDb.exec(`
      CREATE TABLE sessions (session_id TEXT PRIMARY KEY, agent TEXT, model TEXT, workspace TEXT, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL);
      CREATE TABLE blocks (
        block_id TEXT NOT NULL,
        session_id TEXT NOT NULL,
        start_seq INTEGER NOT NULL,
        end_seq INTEGER NOT NULL,
        topic TEXT NOT NULL,
        summary_markdown TEXT NOT NULL,
        original_messages_json TEXT NOT NULL,
        original_tokens INTEGER NOT NULL,
        summary_tokens INTEGER NOT NULL,
        spill_file_path TEXT,
        tier INTEGER NOT NULL DEFAULT 1,
        created_at INTEGER NOT NULL,
        PRIMARY KEY (session_id, block_id)
      );
      INSERT INTO sessions VALUES ('s_leg', 'test', 'm', '.', 1, 1);
      INSERT INTO blocks VALUES ('blk_legacy_1', 's_leg', 1, 2, 'Legacy', 'Old summary', '[]', 100, 20, NULL, 1, 1);
    `);
    rawDb.close();

    // Opening via createLoomStore migrates cleanly and preserves legacy block as active=true
    const store = await createLoomStore(dir);
    stores.push(store);
    const blocks = store.listBlocks('s_leg');
    expect(blocks.length).toBe(1);
    expect(blocks[0]!.blockId).toBe('blk_legacy_1');
    expect(blocks[0]!.active).toBe(true);
    expect(store.deactivateBlocks('s_leg')).toBe(1);
    expect(store.listBlocks('s_leg').length).toBe(0);
    expect(store.getBlock('s_leg', 'blk_legacy_1')?.active).toBe(false);
  });

  it('re-audit regressions: rawVendor doc hash (P1-01), distinct read target paths (P1-04), single-char/image after tool_result (P1-05)', async () => {
    const { engine } = await makeTempEngine({
      epochMinSavingsTokens: 200,
      minMaskObservationTokens: 200,
      keepRecentToolResults: 1,
    });

    // 1. P1-01: Changing rawVendor document payload (invoice 10 -> 100) MUST invalidate folded block
    const docTurnA: CanonicalMessage[] = [
      {
        id: 'u1',
        seq: 1,
        role: 'user',
        parts: [{ type: 'text', text: '', rawVendor: { type: 'document', source: { type: 'text', data: 'invoice=10' } } }],
      },
      { id: 'a1', seq: 2, role: 'assistant', parts: [{ type: 'text', text: 'Noted invoice 10' }] },
      { id: 'u2', seq: 3, role: 'user', parts: [{ type: 'text', text: 'Current active prompt' }] },
    ];
    expect(engine.fold('s_rawdoc', docTurnA, [{ startSeq: 1, endSeq: 2, topic: 'Invoice', summary: 'Invoice was 10' }]).committed.length).toBe(1);
    const docTurnB = structuredClone(docTurnA);
    docTurnB[0]!.parts[0]!.rawVendor = { type: 'document', source: { type: 'text', data: 'invoice=100' } };
    const matB = engine.materialize('s_rawdoc', docTurnB);
    expect(matB.messages.some((m) => m.kind === 'folded_block')).toBe(false);

    // 2. P1-04: Identical content read from foo.txt vs bar.txt MUST keep separate target labels
    const sameContent = Array.from({ length: 80 }, (_, i) => `identical_line_${i}: value`).join('\n');
    const twoPaths: CanonicalMessage[] = [
      { id: 'u1', seq: 1, role: 'user', parts: [{ type: 'text', text: 'Read foo and bar' }] },
      { id: 'a1', seq: 2, role: 'assistant', parts: [{ type: 'tool_call', callId: 'c_foo', name: 'read', argsJson: '{"path":"foo.txt"}' }] },
      { id: 't1', seq: 3, role: 'tool', parts: [{ type: 'tool_result', callId: 'c_foo', name: 'read', content: sameContent }] },
      { id: 'a2', seq: 4, role: 'assistant', parts: [{ type: 'tool_call', callId: 'c_bar', name: 'read', argsJson: '{"path":"bar.txt"}' }] },
      { id: 't2', seq: 5, role: 'tool', parts: [{ type: 'tool_result', callId: 'c_bar', name: 'read', content: sameContent }] },
      { id: 'a3', seq: 6, role: 'assistant', parts: [{ type: 'tool_call', callId: 'c_hot', name: 'bash', argsJson: '{"command":"ls"}' }] },
      { id: 't3', seq: 7, role: 'tool', parts: [{ type: 'tool_result', callId: 'c_hot', name: 'bash', content: 'ok' }] },
    ];
    const matPaths = engine.materialize('s_paths', twoPaths, { forceMask: true });
    const fooPart = matPaths.messages[2]!.parts[0] as Extract<CanonicalMessage['parts'][number], { type: 'tool_result' }>;
    const barPart = matPaths.messages[4]!.parts[0] as Extract<CanonicalMessage['parts'][number], { type: 'tool_result' }>;
    expect(fooPart.content).toContain('(foo.txt)');
    expect(barPart.content).toContain('(bar.txt)');
    expect(barPart.content).not.toContain('(foo.txt)');
    expect(fooPart.maskedObsId).not.toBe(barPart.maskedObsId);

    // 3. P1-05: Single-char "停" or user image after tool_result MUST be classified human_intent & protected from fold
    const singleCharTurn: CanonicalMessage[] = [
      { id: 'u1', seq: 1, role: 'user', parts: [{ type: 'text', text: 'Start job' }] },
      { id: 'a1', seq: 2, role: 'assistant', parts: [{ type: 'tool_call', callId: 'c1', name: 'bash', argsJson: '{}' }] },
      {
        id: 'u2',
        seq: 3,
        role: 'user',
        parts: [
          { type: 'tool_result', callId: 'c1', name: 'bash', content: 'running' },
          { type: 'text', text: '停' },
        ],
      },
    ];
    const foldSingle = engine.fold('s_single_char', singleCharTurn, [{ startSeq: 2, endSeq: 3, topic: 'Bad', summary: 'Should skip' }]);
    expect(foldSingle.committed.length).toBe(0);
    expect(foldSingle.skipped.length).toBe(1);

    const imgAfterToolTurn: CanonicalMessage[] = [
      { id: 'u1', seq: 1, role: 'user', parts: [{ type: 'text', text: 'Check UI' }] },
      { id: 'a1', seq: 2, role: 'assistant', parts: [{ type: 'tool_call', callId: 'c1', name: 'bash', argsJson: '{}' }] },
      {
        id: 'u2',
        seq: 3,
        role: 'user',
        parts: [
          { type: 'tool_result', callId: 'c1', name: 'bash', content: 'done' },
          { type: 'image', mimeType: 'image/png', dataBase64: 'iVBORw0KGgo=' },
        ],
      },
    ];
    const foldImg = engine.fold('s_img_after_tr', imgAfterToolTurn, [{ startSeq: 2, endSeq: 3, topic: 'Bad', summary: 'Should skip' }]);
    expect(foldImg.committed.length).toBe(0);
    expect(foldImg.skipped.length).toBe(1);
  });

  it('indexes folded blocks cleanly past 60KB of rawVendor JSON and supports readable/query/offset blk restore', async () => {
    const { engine } = await makeTempEngine();
    const big1 = `stage1_a_padding `.repeat(1_800) + '\nNEEDLE_ALPHA = "ALPHA-111";';
    const big2 = `stage1_b_padding `.repeat(1_800) + '\nNEEDLE_BETA = "BETA-222";';
    const big3 = `stage1_c_padding `.repeat(1_800) + '\nSETTLEMENT_FORMULA = "(gross - refund) * 0.9725 - 18";';

    const msgs: CanonicalMessage[] = [
      { id: 'u1', seq: 1, role: 'user', parts: [{ type: 'text', text: 'Read stage 1' }] },
      {
        id: 'a1',
        seq: 2,
        role: 'assistant',
        parts: [
          { type: 'tool_call', callId: 'c1', name: 'read_file', argsJson: '{"Path":"a.txt"}', rawVendor: { functionCall: { name: 'read_file' }, thoughtSignature: 'sig_x'.repeat(200) } },
          { type: 'tool_call', callId: 'c2', name: 'read_file', argsJson: '{"Path":"b.txt"}', rawVendor: { functionCall: { name: 'read_file' }, thoughtSignature: 'sig_y'.repeat(200) } },
          { type: 'tool_call', callId: 'c3', name: 'read_file', argsJson: '{"Path":"c.txt"}', rawVendor: { functionCall: { name: 'read_file' }, thoughtSignature: 'sig_z'.repeat(200) } },
        ],
      },
      {
        id: 't1',
        seq: 3,
        role: 'tool',
        parts: [
          { type: 'tool_result', callId: 'c1', name: 'read_file', content: big1, rawVendor: { functionResponse: { name: 'read_file', response: { output: big1 } } } },
          { type: 'tool_result', callId: 'c2', name: 'read_file', content: big2, rawVendor: { functionResponse: { name: 'read_file', response: { output: big2 } } } },
          { type: 'tool_result', callId: 'c3', name: 'read_file', content: big3, rawVendor: { functionResponse: { name: 'read_file', response: { output: big3 } } } },
        ],
      },
      { id: 'u2', seq: 4, role: 'user', parts: [{ type: 'text', text: 'Next stage' }] },
    ];

    const foldRes = engine.fold('s_big_blk', msgs, [
      { startSeq: 2, endSeq: 3, topic: 'Stage 1 reads', summary: 'Read all three stage 1 files.' },
    ]);
    expect(foldRes.committed.length).toBe(1);
    const blkId = foldRes.committed[0]!.blockId!;

    // 1. FTS5 search MUST find SETTLEMENT_FORMULA even though raw originalMessagesJson is > 180KB!
    const hits = engine.search('s_big_blk', 'SETTLEMENT_FORMULA');
    expect(hits.length).toBe(1);
    expect(hits[0]!.refId).toBe(blkId);

    // 2. ctx_restore with query MUST pull the exact matching line cleanly without rawVendor JSON bloat
    const queried = engine.restore('s_big_blk', blkId, { query: 'SETTLEMENT_FORMULA' });
    expect(queried.isError).toBeFalsy();
    expect(queried.text).toContain('SETTLEMENT_FORMULA = "(gross - refund) * 0.9725 - 18"');
    expect(queried.text).not.toContain('thoughtSignature');

    // 3. ctx_restore pagination with offset reaches the end cleanly
    const page1 = engine.restore('s_big_blk', blkId, { maxChars: 20_000, offset: 0 });
    expect(page1.text).toContain('pass offset=20000');
    expect(page1.text).not.toContain('thoughtSignature');
    const tail = engine.restore('s_big_blk', blkId, { maxChars: 30_000, offset: 90_000 });
    expect(tail.text).toContain('SETTLEMENT_FORMULA');
  });

  it('defaults to pure model-driven manual mode: 0 auto-masking, exempts guidance docs, and supports ctx_prune (discard, 1-line extract, hot-window immediate effect, verbatim re-read)', async () => {
    const { engine } = await makeTempEngine({
      contextWindowTokens: 60_000,
      softWatermarkRatio: 0.50,
      hardWatermarkRatio: 0.75,
    });

    const agentsDoc = 'Rule: never add unit tests for telemetry.\n'.repeat(180);
    const junkLog = 'verbose_test_runner_noise_line_ok\n'.repeat(450);
    const billingSpec = 'SETTLEMENT_FORMULA = "(gross - refund) * 0.9725 - 18";\n'.repeat(450);
    const freshJunk = 'fresh_build_noise_line_ok\n'.repeat(300);

    const msgs: CanonicalMessage[] = [
      { id: 'u1', seq: 1, role: 'user', parts: [{ type: 'text', text: 'Read rules, logs, and billing spec' }] },
      { id: 'a1', seq: 2, role: 'assistant', parts: [{ type: 'tool_call', callId: 'c_agents', name: 'read_file', argsJson: '{"Path":"/repo/AGENTS.md"}' }] },
      { id: 't1', seq: 3, role: 'tool', parts: [{ type: 'tool_result', callId: 'c_agents', name: 'read_file', content: agentsDoc }] },
      { id: 'a2', seq: 4, role: 'assistant', parts: [{ type: 'tool_call', callId: 'c_log', name: 'bash', argsJson: '{"command":"npm test"}' }] },
      { id: 't2', seq: 5, role: 'tool', parts: [{ type: 'tool_result', callId: 'c_log', name: 'bash', content: junkLog }] },
      { id: 'a3', seq: 6, role: 'assistant', parts: [{ type: 'tool_call', callId: 'c_bill', name: 'read_file', argsJson: '{"Path":"/repo/billing.ts"}' }] },
      { id: 't3', seq: 7, role: 'tool', parts: [{ type: 'tool_result', callId: 'c_bill', name: 'read_file', content: billingSpec }] },
      { id: 'a4', seq: 8, role: 'assistant', parts: [{ type: 'tool_call', callId: 'c_fresh', name: 'bash', argsJson: '{"command":"yarn build"}' }] },
      { id: 't4', seq: 9, role: 'tool', parts: [{ type: 'tool_result', callId: 'c_fresh', name: 'bash', content: freshJunk }] },
      { id: 'u2', seq: 10, role: 'user', parts: [{ type: 'text', text: 'Continue work' }] },
    ];

    // 1. Default mode is 'emergency': ZERO automatic masking below 88% even with large outputs
    const mat0 = engine.materialize('s_manual', msgs);
    expect(mat0.masking.triggered).toBe(false);
    expect(mat0.masking.maskedCount).toBe(0);
    // Advisory lists heavy prunable seqs (seq 5, 7, 9) and NEVER suggests pruning AGENTS.md (seq 3)!
    const statusText = engine.formatStatus('s_manual', msgs, true);
    expect(statusText).toContain('mode=emergency');
    expect(statusText).toContain('ref 5 [log]');
    expect(statusText).toContain('ref 7 [code]');
    expect(statusText).not.toContain('AGENTS.md');

    // 2. Model calls ctx_prune: pure discard on seq 5 + 1-line distilled extract on seq 7 + immediate hot-window prune on seq 9!
    const pruneRes = executeLoomTool(engine, 's_manual', msgs, 'ctx_prune', {
      seqs: [5, 9],
      items: [{ seq: 7, note: 'Settlement formula is (gross - refund) * 0.9725 - 18' }],
      reason: 'completed',
    });
    expect(pruneRes.isError).toBeFalsy();
    expect(pruneRes.text).toContain('3 pruned');

    // 3. Next turn: seq 5, 7, and hot-window seq 9 are IMMEDIATELY replaced; AGENTS.md (seq 3) untouched!
    const mat1 = engine.materialize('s_manual', msgs);
    expect(mat1.masking.maskedCount).toBe(3);
    const agentsPart = mat1.messages[2]!.parts[0] as Extract<CanonicalMessage['parts'][number], { type: 'tool_result' }>;
    const logPart = mat1.messages[4]!.parts[0] as Extract<CanonicalMessage['parts'][number], { type: 'tool_result' }>;
    const billPart = mat1.messages[6]!.parts[0] as Extract<CanonicalMessage['parts'][number], { type: 'tool_result' }>;
    const freshPart = mat1.messages[8]!.parts[0] as Extract<CanonicalMessage['parts'][number], { type: 'tool_result' }>;
    expect(agentsPart.maskedObsId).toBeUndefined();
    expect(logPart.maskedObsId).toBeTruthy();
    expect(billPart.maskedObsId).toBeTruthy();
    expect(billPart.content).toContain('Settlement formula is (gross - refund) * 0.9725 - 18');
    expect(freshPart.maskedObsId).toBeTruthy();

    // Verbatim restore still recovers full original billingSpec
    const restoredBill = engine.restore('s_manual', billPart.maskedObsId!);
    expect(restoredBill.text).toContain('SETTLEMENT_FORMULA = "(gross - refund) * 0.9725 - 18";');

    // 4. Re-reading billing.ts later with a NEW callId stays 100% verbatim in the hot window!
    const withReread: CanonicalMessage[] = [
      ...msgs,
      { id: 'a5', seq: 11, role: 'assistant', parts: [{ type: 'tool_call', callId: 'c_bill_reread', name: 'read_file', argsJson: '{"Path":"/repo/billing.ts"}' }] },
      { id: 't5', seq: 12, role: 'tool', parts: [{ type: 'tool_result', callId: 'c_bill_reread', name: 'read_file', content: billingSpec }] },
    ];
    const matReread = engine.materialize('s_manual', withReread);
    const rereadPart = matReread.messages[11]!.parts[0] as Extract<CanonicalMessage['parts'][number], { type: 'tool_result' }>;
    expect(rereadPart.maskedObsId).toBeUndefined();
    expect(rereadPart.content).toBe(billingSpec);

    // 5. Even in autoMaskMode: 'auto' + forceMask, permanently exempt global rule files are NEVER auto-masked.
    const { engine: autoEngine } = await makeTempEngine({
      autoMaskMode: 'auto',
      minMaskContextRatio: 0,
      minMaskContextTokens: 0,
      minToolsBetweenEpochs: 0,
      keepRecentToolResults: 1,
      minMaskObservationTokens: 100,
      epochMinSavingsTokens: 100,
    });
    const autoMat = autoEngine.materialize('s_auto_exempt', msgs, { forceMask: true });
    const autoAgents = autoMat.messages[2]!.parts[0] as Extract<CanonicalMessage['parts'][number], { type: 'tool_result' }>;
    expect(autoAgents.maskedObsId).toBeUndefined();
    expect(autoAgents.content).toBe(agentsDoc);

    // 6. Default 'emergency' safety net: quiet at ~80%, fires at >=88% while still keeping AGENTS.md untouched!
    const { engine: emEngine } = await makeTempEngine({
      contextWindowTokens: 20_000,
      emergencyWatermarkRatio: 0.88, // 17_600
      keepRecentToolResults: 1,
      minMaskObservationTokens: 500,
      epochMinSavingsTokens: 2_000,
    });
    const emAgents = 'Never add unit tests for telemetry.\n'.repeat(120); // ~1.2K tok
    const emLog = 'emergency_stale_log_entry_line_ok\n'.repeat(600); // ~6K tok
    const baseEm: CanonicalMessage[] = [
      { id: 'eu1', seq: 1, role: 'user', parts: [{ type: 'text', text: 'x'.repeat(30_000) }] }, // ~8.5K tok
      { id: 'ea1', seq: 2, role: 'assistant', parts: [{ type: 'tool_call', callId: 'ec_ag', name: 'read_file', argsJson: '{"Path":"/repo/AGENTS.md"}' }] },
      { id: 'et1', seq: 3, role: 'tool', parts: [{ type: 'tool_result', callId: 'ec_ag', name: 'read_file', content: emAgents }] },
      { id: 'ea2', seq: 4, role: 'assistant', parts: [{ type: 'tool_call', callId: 'ec_log', name: 'bash', argsJson: '{"command":"npm test"}' }] },
      { id: 'et2', seq: 5, role: 'tool', parts: [{ type: 'tool_result', callId: 'ec_log', name: 'bash', content: emLog }] },
      { id: 'ea3', seq: 6, role: 'assistant', parts: [{ type: 'tool_call', callId: 'ec_hot', name: 'read_file', argsJson: '{"Path":"/repo/cur.ts"}' }] },
      { id: 'et3', seq: 7, role: 'tool', parts: [{ type: 'tool_result', callId: 'ec_hot', name: 'read_file', content: 'hot' }] },
    ];
    // Below 88% (~15.8K / 20K = 79%): ZERO automatic masking!
    const emQuiet = emEngine.materialize('s_em_guard', baseEm);
    expect(emQuiet.masking.triggered).toBe(false);
    expect(emQuiet.masking.maskedCount).toBe(0);
    // Advisory cooldown: immediate second call suppresses duplicate advisory nag
    const emQuiet2 = emEngine.materialize('s_em_guard', baseEm);
    expect(emQuiet2.advisory).toBeUndefined();

    // Cross >= 88% (~18.8K / 20K = 94%): emergency net archives emLog, preserves AGENTS.md!
    const overCliff: CanonicalMessage[] = [
      ...baseEm,
      { id: 'eu2', seq: 8, role: 'user', parts: [{ type: 'text', text: 'y'.repeat(12_000) }] },
    ];
    const emFired = emEngine.materialize('s_em_guard', overCliff);
    expect(emFired.masking.triggered).toBe(true);
    expect(emFired.masking.maskedCount).toBe(1);
    const emAgentsOut = emFired.messages[2]!.parts[0] as Extract<CanonicalMessage['parts'][number], { type: 'tool_result' }>;
    const emLogOut = emFired.messages[4]!.parts[0] as Extract<CanonicalMessage['parts'][number], { type: 'tool_result' }>;
    expect(emAgentsOut.maskedObsId).toBeUndefined();
    expect(emLogOut.maskedObsId).toBeTruthy();
  });

  it('triggers mass-driven structured nudge on single-turn deep worker loops, calibrates real upstream overhead, and tracks harvest observability', async () => {
    const { engine } = await makeTempEngine({
      contextWindowTokens: 512_000,
      softWatermarkRatio: 0.58,
      hardWatermarkRatio: 0.75,
      nudgeCompressibleTokens: 100_000,
      nudgeGrowthTokens: 45_000,
    });

    // Single-turn deep worker: seq 1 is protected user prompt, followed by 14 heavy tool pairs (~115K tok -> ~22% of 512K)
    const msgs: CanonicalMessage[] = [
      { id: 'u1', seq: 1, role: 'user', parts: [{ type: 'text', text: 'Audit all 14 modules in the repository.' }] },
    ];
    let seq = 2;
    const chunkText = 'module_implementation_line_with_symbols_and_handlers_ok\n'.repeat(650); // ~9.5K tok each
    for (let i = 1; i <= 14; i++) {
      msgs.push({
        id: `a_${i}`,
        seq: seq++,
        role: 'assistant',
        parts: [{ type: 'tool_call', callId: `c_${i}`, name: 'read_file', argsJson: JSON.stringify({ Path: `/repo/src/mod_${i}.ts` }) }],
      });
      msgs.push({
        id: `t_${i}`,
        seq: seq++,
        role: 'tool',
        parts: [{ type: 'tool_result', callId: `c_${i}`, name: 'read_file', content: chunkText }],
      });
    }

    // 1. Even at ~25% of 512K (far below 58% soft watermark), mass-driven nudge fires with actionable seqs AND foldable spans!
    const mat1 = engine.materialize('s_worker', msgs);
    expect(mat1.masking.triggered).toBe(false);
    expect(mat1.watermarkRatio).toBeLessThan(0.45);
    expect(mat1.advisoryTier).toBe('mass');
    expect(mat1.advisory).toBeTruthy();
    expect(mat1.advisory).toContain('Cleanup Recommended');
    expect(mat1.advisory).toContain('ctx_prune');
    expect(mat1.advisory).toContain('ctx_fold');
    expect(mat1.advisory).toContain('seq 2-');

    // Record nudge delivery (as proxy/Pi does)
    engine.recordEvent('s_worker', { kind: 'nudge_injected', tokensBefore: mat1.calibratedTokens, detail: 'tier=mass' });

    // 2. Real upstream usage calibration (simulates +45K system prompt + tool schema overhead)
    const observedPromptTotal = mat1.materializedTokens + 45_000;
    engine.cache.recordUsage(
      's_worker',
      { inputTokens: 5_000, cachedTokens: observedPromptTotal - 5_000, outputTokens: 400 },
      mat1.prefixHash,
    );
    expect(engine.getCalibratedOverhead('s_worker')).toBe(45_000);

    // Tiny side-channel probe does NOT corrupt overhead
    engine.cache.recordUsage('s_worker', { inputTokens: 3_000, cachedTokens: 0, outputTokens: 20 }, mat1.prefixHash);
    expect(engine.getCalibratedOverhead('s_worker')).toBe(45_000);

    // Next materialize reflects calibrated total (+45K) and respects cooldown/growth gate (no spam!)
    const mat2 = engine.materialize('s_worker', msgs);
    expect(mat2.calibratedTokens).toBe(mat2.materializedTokens + 45_000);
    expect(mat2.advisory).toBeUndefined();

    // 3. Model acts on the nudge by folding the suggested span starting at seq 2 -> succeeds & increments harvest!
    const matchSpan = /seq (2-\d+)/.exec(mat1.advisory!);
    expect(matchSpan).toBeTruthy();
    const foldRes = executeLoomTool(engine, 's_worker', msgs, 'ctx_fold', {
      content: `${matchSpan![1]} Audited initial modules\nReviewed mod_1..mod_10 cleanly.`,
    });
    expect(foldRes.isError).toBeFalsy();
    expect(foldRes.text).toContain('1 committed');

    // Immediately after cleanup, cooldown prevents instant re-nudge on the very next turn
    const matAfterFold = engine.materialize('s_worker', msgs);
    expect(matAfterFold.advisory).toBeUndefined();

    // Observability shows 1 nudge injected, 1 harvested (100% harvest rate), and fold savings recorded
    const obs = engine.getObservabilitySummary({ sessionId: 's_worker' });
    expect(obs.nudgesInjected).toBe(1);
    expect(obs.harvestedNudges).toBe(1);
    expect(obs.harvestRate).toBe(1);
    expect(obs.foldCalls).toBe(1);
    expect(obs.totalTokensSavedByFold).toBeGreaterThan(20_000);
  });
});

describe('Cache-aware pruning', () => {
  function history(count: number, size = 12_000): CanonicalMessage[] {
    const messages: CanonicalMessage[] = [];
    for (let i = 0; i < count; i++) {
      const callId = `call${i}`;
      messages.push(
        { id: 'a' + i, seq: 2*i+1, role: 'assistant', parts: [{ type: 'tool_call', callId, name: 'read', argsJson: '{}' }] },
        { id: 't' + i, seq: 2*i+2, role: 'tool', parts: [{ type: 'tool_result', callId, name: 'read', content: callId + 'x'.repeat(size) }] },
      );
    }
    return messages;
  }

  it('infers expiry by model without treating replica drift, local mutations or ambiguous ratios as misses', async () => {
    const { engine, store } = await makeTempEngine();
    const clock = vi.spyOn(Date, 'now');
    const start = Date.now() - 3600_000;
    try {
      for (let i = 0; i < 12; i++) {
        const sid = 's' + i;
        clock.mockReturnValue(start);
        engine.materialize(sid, [], { model: 'fixture' });
        engine.cache.recordUsage(sid, { inputTokens: 20_000, cachedTokens: 0, outputTokens: 1 }, 'hash');
        clock.mockReturnValue(start + (i < 5 ? 60_000 : 240_000));
        if (i === 10) engine.cache.markPrefixMutated(sid, 'fold_repay');
        engine.cache.recordUsage(sid, { inputTokens: 1000, cachedTokens: i < 4 ? 18_000 : i === 11 ? 7000 : 0, outputTokens: 1 }, 'hash');
      }
      clock.mockRestore();
      const fresh = new ContextLoomEngine(store);
      expect(fresh.cache.lifetime('fixture')).toEqual({ source: 'dynamic', estimatedTtlSec: 180, samples: 10 });
      expect(fresh.cache.lifetime('unknown').estimatedTtlSec).toBe(600);
      expect(fresh.cache.lifetime('fixture', { fixture: 900 }).estimatedTtlSec).toBe(900);
    } finally {
      clock.mockRestore();
    }
  });

  it('leaves queued refs intact, deduplicates them and commits notes at the batch threshold', async () => {
    const { engine } = await makeTempEngine();
    const h = history(3, 80_000);
    const first = engine.materialize('batch', h, { model: 'fixture' });
    const req = { items: [{ seq: 2, note: 'first note' }] };
    expect(executeLoomTool(engine, 'batch', h, 'ctx_prune', req).text).toContain('1 queued');
    expect(engine.prune('batch', h, req).queued).toHaveLength(1);
    expect(engine.materialize('batch', h, { model: 'fixture' }).prefixHash).toBe(first.prefixHash);
    expect(engine.formatStatus('batch', h)).not.toContain('ref 2 [');
    expect(engine.prune('batch', h, { seqs: [4] }).pruned).toHaveLength(2);
    const after = engine.materialize('batch', h, { model: 'fixture' });
    expect(JSON.stringify(after.messages[1])).toContain('first note');
    expect(after.prefixHash).not.toBe(first.prefixHash);
  });

  it('sweeps stale results and flushes queued hot refs on expiry, leaving previews read-only', async () => {
    const { engine } = await makeTempEngine({ coldAfterSec: 90, keepRecentToolResults: 2 });
    const h = history(5);
    const opts = { model: 'fixture' };
    engine.materialize('cold', h, opts);
    engine.prune('cold', h, { seqs: [10] });
    const clock = vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 91_000);
    try {
      expect(engine.materialize('cold', h, { ...opts, dryRun: true }).masking.maskedCount).toBe(0);
      const cold = engine.materialize('cold', h, opts);
      expect(cold.masking.maskedCount).toBe(4);
      expect(engine.materialize('cold', h, opts).prefixHash).toBe(cold.prefixHash);
    } finally {
      clock.mockRestore();
    }
  });

  it('flushes at 82% or on a fold and never applies pending notes to reused refs', async () => {
    const { engine } = await makeTempEngine();
    const h = history(5);
    for (const sid of ['pressure', 'fold', 'rewind']) {
      engine.materialize(sid, h, { model: 'fixture' });
      engine.prune(sid, h, { items: [{ seq: 2, note: 'preserved' }] });
    }
    const active = engine.materialize('pressure', h, { contextWindowOverride: 19_000 });
    expect(JSON.stringify(active.messages[1])).toContain('preserved');
    engine.fold('fold', h, [{ startSeq: 3, endSeq: 4, summary: 'done' }]);
    expect(JSON.stringify(engine.materialize('fold', h).messages[1])).toContain('preserved');
    const rewritten = engine.materialize('rewind', history(5, 12_001), { contextWindowOverride: 19_000 });
    expect(rewritten.masking.maskedCount).toBe(0);
  });

  it('keeps queued spans visible and only flushes prunes outside committed atomic ranges', async () => {
    const { engine, store } = await makeTempEngine({ autoMaskMode: 'manual' });
    const h = history(30);
    const opts = { model: 'fixture', contextWindowOverride: 134_000 };
    engine.materialize('queued', h, opts);
    expect(engine.prune('queued', h, { seqs: [2, 24] }).queued).toHaveLength(2);
    engine.resetSessionNudge('queued');
    expect(engine.materialize('queued', h, opts).advisory).toContain('seq 1-56');
    const result = engine.fold('queued', h, [
      { startSeq: 1, endSeq: 1, summary: 'finished' },
      { startSeq: 23, endSeq: 24, summary: '' },
    ]);
    expect(result.committed[0]?.endSeq).toBe(2);
    expect(result.skipped).toHaveLength(1);
    expect(engine.formatCacheLifetime('queued')).toContain('pending=0');
    expect(store.listObservationMetas('queued').map(o => o.msgSeq)).toEqual([24]);
    expect(engine.restore('queued', result.committed[0]!.blockId!).text).toContain('call0xxx');
  });

  it('describes a self-contained handoff for both fold formats', () => {
    const fold = getLoomToolSchemas().find(t => t.name === 'ctx_fold')!;
    expect(fold.description).toContain('inconclusive research unfolded');
    expect(fold.description).toContain('same-topic');
    expect(fold.description).toMatch(/higher tiers.*stepwise ctx_restore/);
    expect(fold.parameters.properties).toMatchObject({
      ranges: { items: { properties: {
        topic: { description: expect.any(String) },
        summary: { description: expect.stringMatching(/Self-contained handoff.*path:line.*check results/) },
        filesChanged: { description: expect.stringContaining('paths') },
        decisions: { description: expect.stringContaining('ruled-out hypotheses') },
        openObjectives: { description: expect.stringContaining('Omit if done') },
      } } },
      content: { description: expect.stringMatching(/same handoff.*side questions.*Q&A/) },
    });
  });

  it('lists all eligible ranges with one topic-aware format example and respects system gaps', async () => {
    const { engine } = await makeTempEngine({ autoMaskMode: 'manual' });
    const h = history(90, 4000);
    h.splice(40, 0, { id: 'gap', seq: 41, role: 'system', parts: [{ type: 'text', text: 'rules' }] });
    h.forEach((m, i) => { m.seq = i + 1; });
    const mat = engine.materialize('groups', h, { contextWindowOverride: 134_000 });
    for (const view of [mat.advisory!, engine.formatStatus('groups', h)]) {
      expect(view).toContain('Eligible seq 1-40, 42-177');
      expect(view).toContain('across 9 spans');
      expect(view).toContain('ONE ctx_fold call');
      expect(view).toContain('inconclusive research unfolded');
      expect(view).toMatch(/same topic.*side questions.*question → answer.*preferences.*path:line/);
      expect(view).not.toContain('Fixed EPIPE');
      expect(view.match(/ctx_fold\(\{ content:/g)).toHaveLength(1);
      expect(view).toContain('rebuilds the cached prefix');
      const example = /ctx_fold\(\{ content: "([^"]+)"/.exec(view)![1]!;
      expect(parseFoldInput(example.replaceAll('\\n', '\n')).map(r => [r.startSeq, r.endSeq]))
        .toEqual([[1, 40]]);
    }
  });

  it('replays lightweight blocks and stubs with exact searchable originals and fresh metadata', async () => {
    const { engine, store, dir } = await makeTempEngine({ autoMaskMode: 'manual' });
    const h = history(6);
    const sid = 'archives';
    const payload = (i: number) => 'call' + i + 'x'.repeat(12000) + ' marker' + i;
    for (const msg of h) {
      for (const part of msg.parts) if (part.type === 'tool_result') part.content = payload(msg.seq / 2 - 1);
    }
    engine.materialize(sid, h);
    engine.prune(sid, h, { items: [{ seq: 4, note: 'retain stub' }] });
    const blockId = engine.fold(sid, h, [{ startSeq: 1, endSeq: 2, summary: 'done' }]).committed[0]!.blockId!;
    const blocks = () => store.listBlocks(sid, { metadataOnly: true });
    expect(blocks()[0]!.originalMessagesJson).toBe('');
    const obs = store.listObservationMetas(sid)[0]!;
    expect(obs).not.toHaveProperty('contentText');
    const first = engine.materialize(sid, h);
    expect(first.messages[0]!.kind).toBe('folded_block');
    expect(JSON.stringify(first.messages)).toContain('retain stub');
    const next = engine.materialize(sid, h);
    expect(next.messages).toEqual(first.messages);
    expect(next.prefixHash).toBe(first.prefixHash);
    expect(engine.search(sid, 'marker0').map(hit => hit.refId)).toContain(blockId);
    expect(engine.search(sid, 'marker1').map(hit => hit.refId)).toContain(obs.obsId);
    expect(engine.restore(sid, blockId).text).toContain(payload(0));
    expect(engine.restore(sid, obs.obsId).text).toBe(payload(1));
    expect(() => store.runInTransaction(() => {
      store.deleteBlock(sid, blockId);
      expect(blocks()).toHaveLength(0);
      throw new Error('rollback');
    })).toThrow('rollback');
    expect(blocks()).toHaveLength(1);
    const other = await createLoomStore(dir);
    stores.push(other);
    other.deactivateBlocks(sid);
    other.saveObservation({ ...other.getObservation(sid, obs.obsId)!, stubText: 'updated' });
    expect(blocks()).toHaveLength(0);
    expect(store.listObservationMetas(sid)[0]!.stubText).toBe('updated');
  });

  function oldDiscussion(): CanonicalMessage[] {
    return Array.from({ length: 32 }, (_, i) => ({
      id: String(i), seq: i + 1, role: 'assistant',
      parts: [{ type: 'text', text: 'x'.repeat(14_000) }],
    }));
  }

  it('promotes exhausted pruning at 68% but keeps low water and heavy tools prune-first', async () => {
    const { engine } = await makeTempEngine({ autoMaskMode: 'manual' });
    for (const [sid, h] of [['discussion', oldDiscussion()], ['tools', history(35)]] as const) {
      const low = engine.materialize(sid, h, { contextWindowOverride: 512_000 });
      expect(low.advisory).toContain('Prefer ctx_prune');
      engine.resetSessionNudge(sid);
      const mat = engine.materialize(sid, h, { contextWindowOverride: Math.round(low.materializedTokens / 0.68) });
      expect(mat.watermarkRatio).toBeCloseTo(0.68, 2);
      if (sid === 'discussion') {
        expect(mat.advisory).toContain('Prefer ctx_fold');
        expect(mat.advisory).toMatch(/seq [0-9]+-[0-9]+ \(~/);
        expect(mat.advisory).not.toContain('ctx_prune');
      } else {
        expect(mat.advisory).toContain('Prefer ctx_prune');
      }
    }
  });

  it('promotes once across the Neon price cliff and respects miss and epoch cooldowns', async () => {
    const { engine } = await makeTempEngine();
    const h = oldDiscussion();
    const opts = { model: 'gemini-4-neon', contextWindowOverride: 512_000 };
    for (const [sid, turns] of [['miss', 4], ['epoch', 8]] as const) {
      const initial = engine.materialize(sid, h, opts);
      const usage = { inputTokens: initial.materializedTokens, cachedTokens: 0, outputTokens: 1 };
      engine.cache.recordUsage(sid, usage, initial.prefixHash);
      if (sid === 'epoch') engine.cache.markPrefixMutated(sid, 'epoch_mask_repay');
      engine.cache.recordUsage(sid, usage, initial.prefixHash);
      engine.recordObservedPromptTokens(sid, 205_000);
      for (let i = 0; i < turns; i++) expect(engine.materialize(sid, h, opts).advisory).toBeUndefined();
      const advice = engine.materialize(sid, h, opts).advisory;
      expect(advice).toContain('pricing tier threshold');
      expect(advice).toContain('Prefer ctx_fold');
      expect(engine.materialize(sid, h, opts).advisory).toBeUndefined();
      expect(engine.fold(sid, h, [{ startSeq: 1, endSeq: 2, summary: 'done' }]).committed).toHaveLength(1);
      engine.recordObservedPromptTokens(sid, 220_000);
      expect(engine.materialize(sid, h, opts).advisory).toBeUndefined();
    }
  });

  it('suggests folding remaining discussion on a cold sweep', async () => {
    const { engine } = await makeTempEngine({ coldAfterSec: 90, contextWindowTokens: 512_000 });
    const h = oldDiscussion();
    engine.materialize('idle', h, { model: 'fixture' });
    const clock = vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 91_000);
    try {
      expect(engine.materialize('idle', h).advisory).toMatch(/Cold cache sweep.*Prefer ctx_fold/);
      expect(engine.materialize('idle', h).advisory).toBeUndefined();
    } finally {
      clock.mockRestore();
    }
  });

  it('batches small prunes at 74% and recommends a whole completed span', async () => {
    const { engine, store } = await makeTempEngine({ autoMaskMode: 'manual' });
    const h = history(30);
    const opts = { model: 'gemini-helium-high', contextWindowOverride: 134_000 };
    const first = engine.materialize('hot', h, opts);
    expect(first.watermarkRatio).toBeCloseTo(0.74, 2);
    expect(first.advisory).toContain('Prefer ctx_fold');
    expect(first.advisory).not.toContain('ctx_prune');
    for (let i = 1; i <= 4; i++) {
      expect(engine.prune('hot', h, { seqs: [2 * i] }).queued).toHaveLength(i);
      for (let turn = 0; turn < 4; turn++) {
        const mat = engine.materialize('hot', h, opts);
        expect(mat.prefixHash).toBe(first.prefixHash);
        expect(engine.cache.hasPendingMutation('hot')).toBe(false);
      }
    }
    expect(store.listObservationMetas('hot')).toHaveLength(0);
    const urgent = engine.materialize('hot', h, { contextWindowOverride: 120_000 });
    expect(urgent.masking.maskedCount).toBe(4);
  });

  it('holds even profitable batches through the eighth turn after a paid epoch', async () => {
    const { engine } = await makeTempEngine({ autoMaskMode: 'manual' });
    const h = history(8, 81_000);
    const opts = { model: 'fixture', contextWindowOverride: 300_000 };
    const sid = 'paid';
    const record = (mat: ReturnType<typeof engine.materialize>, hit = false) =>
      engine.cache.recordUsage(sid, {
        inputTokens: hit ? 1 : mat.materializedTokens, cachedTokens: hit ? mat.materializedTokens - 1 : 0, outputTokens: 1,
      }, mat.prefixHash);
    record(engine.materialize(sid, h, opts));
    expect(engine.prune(sid, h, { seqs: [2, 4] }).pruned).toHaveLength(2);
    const paid = engine.materialize(sid, h, opts);
    expect(record(paid).missReason).toBe('epoch_mask_repay');
    for (let turn = 1; turn <= 8; turn++) {
      engine.resetSessionNudge(sid);
      engine.materialize(sid, h, { dryRun: true });
      const mat = engine.materialize(sid, h, opts);
      expect(mat.advisory).toBeUndefined();
      expect(mat.prefixHash).toBe(paid.prefixHash);
      expect(record(mat, true).repayTokens).toBe(0);
      if (turn % 4 === 0) {
        const seqs = turn === 4 ? [6, 8] : [10, 12];
        expect(engine.prune(sid, h, { seqs }).queued).toHaveLength(turn / 2);
        expect(engine.cache.hasPendingMutation(sid)).toBe(false);
      }
    }
    const next = engine.materialize(sid, h, opts);
    expect(next.masking.maskedCount).toBe(6);
    expect(record(next).missReason).toBe('epoch_mask_repay');
  });

  it('keeps fold advice available during cooldown and releases the queue at exactly 82%', async () => {
    const { engine } = await makeTempEngine({ autoMaskMode: 'manual', contextWindowTokens: 200_000 });
    const h = history(30);
    const sid = 'pressure-after-cut';
    const mat = engine.materialize(sid, h, { model: 'fixture' });
    const usage = { inputTokens: mat.materializedTokens, cachedTokens: 0, outputTokens: 1 };
    engine.cache.recordUsage(sid, usage, mat.prefixHash);
    engine.cache.markPrefixMutated(sid, 'epoch_mask_repay');
    engine.cache.recordUsage(sid, usage, mat.prefixHash);
    engine.resetSessionNudge(sid);
    engine.recordObservedPromptTokens(sid, 152_000);
    const high = engine.materialize(sid, h);
    expect(high.advisory).toContain('Prefer ctx_fold');
    expect(high.advisory).not.toContain('ctx_prune');
    expect(engine.prune(sid, h, { seqs: [2] }).queued).toHaveLength(1);
    engine.recordObservedPromptTokens(sid, 164_000);
    expect(engine.materialize(sid, h).masking.maskedCount).toBe(1);
  });

  it('rechecks long messages on same-seq edits and protects only the latest human turn', async () => {
    const { engine } = await makeTempEngine();
    const first = { type: 'text' as const, text: 'a'.repeat(4_000) };
    const h: CanonicalMessage[] = [{ id: '1', seq: 1, role: 'user', parts: [first] }];
    const initial = engine.materialize('edit', h);
    expect(initial.messages[0]?.protected).toBe(true);
    h.push({ id: '2', seq: 2, role: 'user', parts: [{ type: 'text', text: 'new request' }] });
    const appended = engine.materialize('edit', structuredClone(h));
    expect(appended.messages[0]?.protected).toBeFalsy();
    expect(appended.messages[1]?.protected).toBe(true);
    first.text = '<CONTEXT_SUMMARY>'.padEnd(4_000, '中');
    const edited = engine.materialize('edit', h);
    expect(edited.messages[0]?.kind).toBe('host_summary');
    expect(edited.originalTokens).toBeGreaterThan(initial.originalTokens * 4);
    expect(edited.messages).toEqual(engine.materialize('fresh', h).messages);
    expect(engine.store.listLedger('edit')).toHaveLength(0);
  });

  it('pauses routine advice for four requests after a miss, except above 82%', async () => {
    const { engine } = await makeTempEngine({ autoMaskMode: 'manual' });
    const h = history(5);
    for (const sid of ['normal', 'urgent']) {
      const mat = engine.materialize(sid, h, { model: 'fixture' });
      for (let i = 0; i < 2; i++) engine.cache.recordUsage(sid, { inputTokens: mat.materializedTokens, cachedTokens: 0, outputTokens: 1 }, mat.prefixHash);
    }
    expect(engine.materialize('urgent', h, { contextWindowOverride: 19_000 }).advisory).toBeTruthy();
    for (let i = 0; i < 4; i++) expect(engine.materialize('normal', h, { contextWindowOverride: 21_000 }).advisory).toBeUndefined();
    expect(engine.materialize('normal', h, { contextWindowOverride: 21_000 }).advisory).toBeTruthy();
  });

  it('archives matched argument-heavy tool groups as a last resort while preserving the tail and restore path', async () => {
    const { engine, store } = await makeTempEngine({ contextWindowTokens: 30_000 });
    const h = history(14);
    for (const m of h) {
      const part = m.parts[0]!;
      if (part.type === 'tool_call') part.argsJson = JSON.stringify({ code: 'large script '.repeat(700) });
    }
    const r = engine.materialize('large', h);
    expect(r.watermarkRatio).toBeLessThanOrEqual(0.85);
    expect(r.messages.at(-1)?.parts).toEqual(h.at(-1)?.parts);
    expect(engine.restore('large', store.listBlocks('large')[0]!.blockId).text).toContain('large script');
    expect(engine.materialize('large', h).prefixHash).toBe(r.prefixHash);
  });

  it('keeps T1/T2 folded blocks intact across model switches without triggering panic emergency masking', async () => {
    const { engine, store } = await makeTempEngine({ contextWindowTokens: 40_000 });
    const footer =
      '\nYOU MUST TAKE ONE OF THE FOLLOWING TWO ACTIONS: A) either proceed to other relevant work or B) end your turn.';
    const neon: CanonicalMessage[] = [
      { id: 'u1', seq: 1, role: 'user', parts: [{ type: 'text', text: 'Run large batch checks' }], rawVendor: { model: 'neon' } },
      {
        id: 'a1', seq: 2, role: 'assistant', rawVendor: { model: 'neon' },
        parts: [
          { type: 'reasoning', text: 'Starting command 1', signature: 'sig_neon_1' },
          { type: 'tool_call', callId: 'c1', name: 'run_command', argsJson: JSON.stringify({ payload: 'alpha '.repeat(2_500) }), rawVendor: { sig: 'n1' } },
        ],
      },
      {
        id: 't1', seq: 3, role: 'tool', rawVendor: { model: 'neon' },
        parts: [{ type: 'tool_result', callId: 'c1', name: 'run_command', content: 'result one\n'.repeat(2_000), rawVendor: { v: 'neon' } }],
      },
      {
        id: 'a2', seq: 4, role: 'assistant', rawVendor: { model: 'neon' },
        parts: [
          { type: 'reasoning', text: 'Starting command 2', signature: 'sig_neon_2' },
          { type: 'tool_call', callId: 'c2', name: 'run_command', argsJson: JSON.stringify({ payload: 'beta '.repeat(2_500) }), rawVendor: { sig: 'n2' } },
        ],
      },
      {
        id: 't2', seq: 5, role: 'tool', rawVendor: { model: 'neon' },
        parts: [{ type: 'tool_result', callId: 'c2', name: 'run_command', content: 'result two\n'.repeat(2_000), rawVendor: { v: 'neon' } }],
      },
      { id: 'u2', seq: 6, role: 'user', parts: [{ type: 'text', text: 'Continue with final step' }] },
    ];

    const sid = 's_model_switch';
    expect(engine.fold(sid, neon, [{ startSeq: 1, endSeq: 3, topic: 'Phase 1', summary: 'Verified alpha checks in src/a.ts' }]).committed).toHaveLength(1);
    expect(engine.fold(sid, neon, [{ startSeq: 4, endSeq: 5, topic: 'Phase 2', summary: 'Verified beta checks in src/b.ts' }]).committed).toHaveLength(1);
    expect(engine.fold(sid, neon, [{ startSeq: 1, endSeq: 5, topic: 'All phases', summary: 'All checks passed (T2)' }]).committed).toHaveLength(1);

    const carbon: CanonicalMessage[] = neon.map((m) => ({
      ...structuredClone(m),
      rawVendor: { model: 'carbon' },
      parts: m.parts
        .filter((p) => p.type !== 'reasoning')
        .map((p) =>
          p.type === 'tool_result'
            ? { ...p, content: p.content + footer, rawVendor: { v: 'carbon' } }
            : { ...p, rawVendor: { v: 'carbon' } },
        ),
    }));

    const getBlockSpy = vi.spyOn(store, 'getBlock');
    const first = engine.materialize(sid, carbon, { model: 'gemini-4-carbon-high' });
    expect(first.messages).toHaveLength(2);
    expect(first.messages[0]!.kind).toBe('folded_block');
    expect(first.watermarkRatio).toBeLessThan(0.2);
    expect(first.masking.triggered).toBe(false);
    expect(store.listBlocks(sid)).toHaveLength(1);
    expect(store.listLoomEvents({ sessionId: sid }).filter((e) => e.kind === 'emergency_mask')).toHaveLength(0);
    expect(getBlockSpy).toHaveBeenCalled();

    // Second turn on Carbon hits the in-memory structural match cache with zero getBlock DB reads
    getBlockSpy.mockClear();
    const second = engine.materialize(sid, carbon, { model: 'gemini-4-carbon-high' });
    expect(second.messages[0]!.kind).toBe('folded_block');
    expect(getBlockSpy).not.toHaveBeenCalled();

    // A genuine mid-span edit on a tool_result still invalidates the block
    const tampered = structuredClone(carbon);
    tampered[2]!.parts = tampered[2]!.parts.map((p) =>
      p.type === 'tool_result' ? { ...p, content: 'TAMPERED\n' + p.content } : p,
    );
    const afterTamper = engine.materialize(sid, tampered, {
      model: 'gemini-4-carbon-high',
      contextWindowOverride: 200_000,
    });
    expect(afterTamper.messages.some((m) => m.kind === 'folded_block')).toBe(false);
  });
});

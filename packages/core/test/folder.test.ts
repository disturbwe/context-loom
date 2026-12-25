import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { expect, it, vi } from 'vitest';
import {
  applyFoldedBlocks, commitFoldBatch, computeSpanHash, createLoomStore, createMemoryStore,
  DEFAULT_CONFIG, doesBlockMatchTimeline, estimateConversationTokens, type CanonicalMessage,
  type FoldedBlock, type FoldRangeInput,
} from '@context-loom/core';

it('skips only short unanchored handoffs at or above 25k tokens in a mixed batch', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'loom-fold-'));
  const store = await createLoomStore(dir);
  try {
    const progress = 'Draft and current source paths inspected. Continue report.';
    type Case = [number, Omit<FoldRangeInput, 'startSeq' | 'endSeq'>];
    const cases: Case[] = [
      [25_000, { summary: progress }],
      [73_000, { summary: progress, filesChanged: [' '], decisions: [''], openObjectives: ['Check src/io.ts'] }],
      [24_999, { summary: progress }],
      [8_000, { summary: 'Done.' }],
      [25_000, { summary: 'Retry fixed.', filesChanged: ['src/io.ts'] }],
      [25_000, { summary: 'Retry fixed.', decisions: ['Ruled out DNS.'] }],
      [25_000, { summary: 'Verified all retries with the network disconnected. '.repeat(5) }],
      ...['src/io.ts:42', 'io.ts', 'src/bin', '`send`', 'af31c52', 'EPIPE', '404', 'sendBatch', 'send_batch']
        .map((anchor): Case => [43_000, { summary: 'Verified ' + anchor }]),
    ];
    const messages = cases.map(([tokenEstimate], i): CanonicalMessage => ({
      id: String(i), seq: i + 1, role: 'assistant', tokenEstimate, parts: [{ type: 'text', text: 'Result' }],
    }));
    const ranges = cases.map(([, fields], i) => ({
      startSeq: i + 1, endSeq: i + 1, ...fields,
    }));
    const result = commitFoldBatch('batch', messages, ranges, store, DEFAULT_CONFIG);
    expect(result.skipped.map(r => r.startSeq)).toEqual([1, 2]);
    expect(result.skipped[0]?.reason).toMatch(/question and answer.*verified findings/);
    expect(result.committed.map(r => r.startSeq)).toEqual(ranges.slice(2).map(r => r.startSeq));
    expect(store.listBlocks('batch')).toHaveLength(cases.length - 2);
  } finally {
    store.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

function fixture(count: number, onTestFinished: (fn: () => void) => void) {
  const store = createMemoryStore();
  onTestFinished(() => {
    store.close();
    fs.rmSync(store.dataDir, { recursive: true, force: true });
  });
  const messages = Array.from({ length: count }, (_, i): CanonicalMessage => ({
    id: String(i + 1), seq: i + 1, role: 'assistant',
    parts: [{ type: 'text', text: `payload${i + 1} ` + 'x'.repeat(50_000) }],
  }));
  const fold = (startSeq: number, endSeq: number, summary = 'Verified src/io.ts:42') =>
    commitFoldBatch('s', messages, [{ startSeq, endSeq, summary }], store, DEFAULT_CONFIG);
  return { messages, store, fold };
}

it('merges T1 pairs into T2 and T3 without copying leaf data or counting old savings twice', ({ onTestFinished }) => {
  const { store, messages, fold } = fixture(4, onTestFinished);
  const leaves = messages.map(m => fold(m.seq, m.seq).committed[0]!.blockId!);
  const before = applyFoldedBlocks(messages, store.listBlocks('s'));
  const first = fold(1, 2, 'Done.');
  const parent = store.getBlock('s', first.committed[0]!.blockId!)!;
  expect(parent.tier).toBe(2);
  expect(parent.originalTokens).toBe(estimateConversationTokens(messages.slice(0, 2)));
  expect(parent.spanHash).toBe(computeSpanHash(messages.slice(0, 2)));
  expect(JSON.parse(parent.originalMessagesJson)).toEqual(before.slice(0, 2));
  expect(parent.originalMessagesJson.length).toBeLessThan(2000);
  expect(first.totalTokensSaved).toBe(estimateConversationTokens(before.slice(0, 2)) - parent.summaryTokens);
  const rendered = applyFoldedBlocks(messages.slice(0, 2), store.listBlocks('s', { includeInactive: true }));
  expect(rendered).toHaveLength(1);
  expect(rendered[0]!.parts[0]).toMatchObject({ text: expect.stringContaining('T2') });
  expect(parent.summaryMarkdown).toContain('Child blocks: ' + leaves.slice(0, 2).join(', '));
  const second = fold(3, 4).committed[0]!;
  const root = fold(2, 3).committed[0]!;
  expect(store.listBlocks('s')).toMatchObject([{ tier: 3, startSeq: 1, endSeq: 4 }]);
  const all = store.listBlocks('s', { includeInactive: true });
  expect(all.filter(b => !b.active)).toHaveLength(6);
  const view = applyFoldedBlocks(messages, all);
  expect(view).toHaveLength(1);
  expect(view[0]!.id).toBe('fold_' + root.blockId);
  expect(JSON.stringify(view)).toContain(`Child blocks: ${parent.blockId}, ${second.blockId}`);
  expect(JSON.stringify(view)).not.toContain(leaves[0]);
  messages[1]!.parts = [{ type: 'text', text: 'edited' }];
  expect(applyFoldedBlocks(messages, all)).toEqual(messages);
});

it('expands partial ranges and archives new messages between and beside children exactly once', ({ onTestFinished }) => {
  const { store, messages, fold } = fixture(6, onTestFinished);
  const child = fold(2, 3).committed[0]!;
  const noop = fold(3, 3);
  expect(noop.skipped[0]?.reason).toContain('single existing block ' + child.blockId);
  expect(fold(1, 2).committed[0]).toMatchObject({ startSeq: 1, endSeq: 3 });
  expect(store.listBlocks('s')[0]?.tier).toBe(2);
  fold(5, 6);
  fold(3, 5);
  const [parent] = store.listBlocks('s');
  expect(parent).toMatchObject({ startSeq: 1, endSeq: 6, tier: 3 });
  const archived = JSON.parse(parent!.originalMessagesJson);
  expect(archived).toMatchObject([{ kind: 'folded_block' }, messages[3], { kind: 'folded_block' }]);
  expect(parent!.originalMessagesJson).not.toContain('payload2');
});

it('rechecks blocks reached by tool snapping and refuses a protected expanded range', ({ onTestFinished }) => {
  const { store, messages, fold } = fixture(4, onTestFinished);
  messages[1]!.parts = [{ type: 'tool_call', callId: 'c', name: 'read', argsJson: '{}' }];
  messages[2]!.role = 'tool';
  messages[2]!.parts = [{ type: 'tool_result', callId: 'c', name: 'read', content: 'result' }];
  // A result may already be archived when the host supplies the preceding call.
  commitFoldBatch('s', messages.slice(2), [{ startSeq: 3, endSeq: 4, summary: 'Result' }], store, DEFAULT_CONFIG);
  messages[1]!.protected = true;
  expect(fold(3, 3).skipped[0]?.reason).toContain('protected');
  messages[1]!.protected = false;
  expect(fold(2, 2).committed[0]).toMatchObject({ startSeq: 2, endSeq: 4 });
  expect(store.listBlocks('s')).toMatchObject([{ tier: 2 }]);
});

it('keeps concise factual Q&A and filters progress-only updates across languages', ({ onTestFinished }) => {
  const { messages, store } = fixture(9, onTestFinished);
  const summaries = [
    '草稿能保留多久？关闭页面后仍保留，主动清空才删除。',
    '用户偏好先看结论，再看依据。',
    '已查看相关内容，继续整理。',
    'Draft paths inspected. Continue report.',
    'Draft and current pricing/promotion source paths inspected. Continue source verification and compose report.',
    '按主题保留完整问答，已结束的独立问题应与主要工作分开，避免在恢复上下文时遗漏之前的约束。',
    'Refunds go to the original payment method.',
    'inspected files, continue',
    '已查看相关内容，继续整理。'.repeat(4),
  ];
  const ranges = messages.map((m, i) => {
    m.tokenEstimate = 25_000;
    return { startSeq: m.seq, endSeq: m.seq, summary: summaries[i]! };
  });
  const result = commitFoldBatch('s', messages, ranges, store, DEFAULT_CONFIG);
  expect(result.committed.map(c => c.startSeq)).toEqual([1, 2, 6, 7, 9]);
  expect(result.skipped.map(c => c.startSeq)).toEqual([3, 4, 5, 8]);
});

it('checks density even when the entire effective view consists of child summaries', ({ onTestFinished }) => {
  const { store, fold, messages } = fixture(4, onTestFinished);
  for (const m of messages) fold(m.seq, m.seq, '答'.repeat(5000));
  expect(fold(1, 4, '已查看，继续').skipped[0]?.reason).toContain('concrete handoff');
  expect(store.listBlocks('s')).toHaveLength(4);
  expect(fold(1, 4, '用户选择按话题分组。').committed).toHaveLength(1);
});

it('keeps the 25K handoff guard for large effective views', ({ onTestFinished }) => {
  const { store, fold, messages } = fixture(2, onTestFinished);
  fold(1, 1);
  messages[1]!.tokenEstimate = 25_000;
  expect(fold(1, 2, 'Done.').skipped[0]?.reason).toContain('concrete handoff');
  expect(store.listBlocks('s')).toMatchObject([{ tier: 1 }]);
});

const CARBON_FOOTER =
  '\nYOU MUST TAKE ONE OF THE FOLLOWING TWO ACTIONS: A) either proceed to other relevant work while the background task completes or B) end your turn.';

function makeNeonConversation(): CanonicalMessage[] {
  return [
    { id: 'u1', seq: 1, role: 'user', parts: [{ type: 'text', text: 'Run integration checks' }], rawVendor: { model: 'neon' } },
    {
      id: 'a1', seq: 2, role: 'assistant',
      rawVendor: { model: 'neon' },
      parts: [
        { type: 'reasoning', text: 'Let me run the suite.', signature: 'sig_neon_1', rawVendor: { sig: 'neon' } },
        { type: 'tool_call', callId: 'call_bg_1', name: 'run_command', argsJson: '{"cmd":"npm test"}', rawVendor: { thoughtSignature: 'ts_neon_1' } },
      ],
    },
    {
      id: 't1', seq: 3, role: 'tool',
      rawVendor: { model: 'neon' },
      parts: [
        {
          type: 'tool_result',
          callId: 'call_bg_1',
          name: 'run_command',
          content: 'Background task started.\nlog=/tmp/test.log\nstatus=running',
          isError: false,
          rawVendor: { functionResponse: { response: { output: 'neon' } } },
        },
      ],
    },
    {
      id: 'a2', seq: 4, role: 'assistant',
      rawVendor: { model: 'neon' },
      parts: [
        { type: 'reasoning', text: 'Reading screenshot.', signature: 'sig_neon_2' },
        { type: 'image', mimeType: 'image/png', dataBase64: 'aW1hZ2UtYnl0ZXM=', rawVendor: { cache_control: { type: 'ephemeral' } } },
        { type: 'text', text: 'Checked screenshot and logs.', rawVendor: { model: 'neon' } },
      ],
    },
    { id: 'u2', seq: 5, role: 'user', parts: [{ type: 'text', text: 'Continue with phase 2' }] },
    {
      id: 'a3', seq: 6, role: 'assistant',
      parts: [{ type: 'tool_call', callId: 'call_bg_2', name: 'run_command', argsJson: '{"cmd":"npm run build"}' }],
    },
    {
      id: 't2', seq: 7, role: 'tool',
      parts: [{ type: 'tool_result', callId: 'call_bg_2', name: 'run_command', content: 'Build finished cleanly with 0 errors.', isError: false }],
    },
    { id: 'u3', seq: 8, role: 'user', parts: [{ type: 'text', text: 'Current active request' }] },
  ];
}

function toCarbonConversation(
  neon: CanonicalMessage[],
  opts?: { stripReasoning?: boolean; footer?: string },
): CanonicalMessage[] {
  const footer = opts?.footer ?? CARBON_FOOTER;
  return neon.map((m) => ({
    ...structuredClone(m),
    rawVendor: { model: 'carbon', template: 'v2' },
    parts: m.parts
      .filter((p) => !(opts?.stripReasoning && p.type === 'reasoning'))
      .map((p) => {
        if (p.type === 'reasoning') {
          return { ...p, signature: 'sig_carbon_changed', rawVendor: { sig: 'carbon' } };
        }
        if (p.type === 'tool_result') {
          return { ...p, content: p.content + footer, rawVendor: { functionResponse: { response: { output: 'carbon' } } } };
        }
        return { ...p, rawVendor: { model: 'carbon' } };
      }),
  }));
}

it('matches T1/T2/T3 metadata-only blocks across model switches via resolveBlock and caches hits', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'loom-xmodel-'));
  const store = await createLoomStore(dir);
  try {
    const neon = makeNeonConversation();
    // Fold two T1 leaves, leave seq 5 raw interleaved, then fold a T2 covering seq 1-4 and a T3 covering seq 1-7
    const b1 = commitFoldBatch('xm', neon, [{ startSeq: 1, endSeq: 3, summary: 'Run tests phase' }], store, DEFAULT_CONFIG);
    const b2 = commitFoldBatch('xm', neon, [{ startSeq: 4, endSeq: 4, summary: 'Inspect screenshot' }], store, DEFAULT_CONFIG);
    const b3 = commitFoldBatch('xm', neon, [{ startSeq: 6, endSeq: 7, summary: 'Run build phase' }], store, DEFAULT_CONFIG);
    expect(b1.committed).toHaveLength(1);
    expect(b2.committed).toHaveLength(1);
    expect(b3.committed).toHaveLength(1);
    expect(commitFoldBatch('xm', neon, [{ startSeq: 1, endSeq: 4, summary: 'Combined test + screenshot (T2)' }], store, DEFAULT_CONFIG).committed).toHaveLength(1);
    expect(commitFoldBatch('xm', neon, [{ startSeq: 1, endSeq: 7, summary: 'All setup done (T3)' }], store, DEFAULT_CONFIG).committed).toHaveLength(1);

    const metaBlocks = store.listBlocks('xm', { metadataOnly: true });
    expect(metaBlocks).toHaveLength(1);
    expect(metaBlocks[0]!.tier).toBe(3);
    expect(metaBlocks[0]!.originalMessagesJson).toBe('');

    const carbon = toCarbonConversation(neon, { stripReasoning: true });
    const resolveBlock = vi.fn((blockId: string) => store.getBlock('xm', blockId));

    // Without resolveBlock, metadata-only T3 cannot load original messages and must fail closed
    expect(applyFoldedBlocks(carbon, metaBlocks)).toHaveLength(carbon.length);

    // First cross-model check resolves T3 -> T2 -> T1 lazily and matches
    const view1 = applyFoldedBlocks(carbon, metaBlocks, { resolveBlock });
    expect(view1).toHaveLength(2);
    expect(view1[0]!.kind).toBe('folded_block');
    expect(view1[1]!.seq).toBe(8);
    expect(resolveBlock.mock.calls.length).toBeGreaterThanOrEqual(4);

    // Second check with identical Carbon timeline hits structural cache with ZERO resolveBlock calls
    const callsAfterFirst = resolveBlock.mock.calls.length;
    const view2 = applyFoldedBlocks(carbon, metaBlocks, { resolveBlock });
    expect(view2).toHaveLength(2);
    expect(resolveBlock).toHaveBeenCalledTimes(callsAfterFirst);

    // Reverse direction (block folded on Carbon, replayed on Neon without footer) also works
    const bCarbon = commitFoldBatch('xm_rev', carbon, [{ startSeq: 1, endSeq: 7, summary: 'Carbon fold' }], store, DEFAULT_CONFIG);
    expect(bCarbon.committed).toHaveLength(1);
    const revMeta = store.listBlocks('xm_rev', { metadataOnly: true });
    const revResolve = vi.fn((blockId: string) => store.getBlock('xm_rev', blockId));
    const revView = applyFoldedBlocks(neon, revMeta, { resolveBlock: revResolve });
    expect(revView).toHaveLength(2);
    expect(revView[0]!.kind).toBe('folded_block');
  } finally {
    store.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

it('rejects tampered content, images, args, errors, seq shifts, and invalid child graphs in structural fallback', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'loom-xmodel-neg-'));
  const store = await createLoomStore(dir);
  try {
    const neon = makeNeonConversation();
    commitFoldBatch('neg', neon, [{ startSeq: 1, endSeq: 7, summary: 'Original span' }], store, DEFAULT_CONFIG);
    const [meta] = store.listBlocks('neg', { metadataOnly: true });
    const resolveBlock = (blockId: string) => store.getBlock('neg', blockId);

    const check = (mutated: CanonicalMessage[]) => doesBlockMatchTimeline(mutated, meta!, { resolveBlock });

    // Sanity: legitimate Carbon switch passes
    expect(check(toCarbonConversation(neon))).toBe(true);
    // Legitimate unknown newline-delimited template footer passes (len >= 16)
    expect(check(toCarbonConversation(neon, { footer: '\n\n[Host reminder: continue executing]' }))).toBe(true);

    // 1. Mid-span user text edit
    const editUser = toCarbonConversation(neon);
    editUser[4]!.parts = [{ type: 'text', text: 'ABORT! Do something else' }];
    expect(check(editUser)).toBe(false);

    // 2. Mid-span assistant text edit
    const editAssistant = toCarbonConversation(neon);
    editAssistant[3]!.parts = editAssistant[3]!.parts.map((p) =>
      p.type === 'text' ? { ...p, text: 'Checked screenshot and found ERROR.' } : p,
    );
    expect(check(editAssistant)).toBe(false);

    // 3. tool_call.argsJson edit
    const editArgs = toCarbonConversation(neon);
    editArgs[1]!.parts = editArgs[1]!.parts.map((p) =>
      p.type === 'tool_call' ? { ...p, argsJson: '{"cmd":"rm -rf /"}' } : p,
    );
    expect(check(editArgs)).toBe(false);

    // 4. tool_result.isError flip
    const flipErr = toCarbonConversation(neon);
    flipErr[2]!.parts = flipErr[2]!.parts.map((p) =>
      p.type === 'tool_result' ? { ...p, isError: true } : p,
    );
    expect(check(flipErr)).toBe(false);

    // 5. tool_result.content middle tamper (not a tail footer)
    const midTamper = toCarbonConversation(neon);
    midTamper[2]!.parts = midTamper[2]!.parts.map((p) =>
      p.type === 'tool_result'
        ? { ...p, content: 'Background task FAILED.\nlog=/tmp/test.log\nstatus=running' + CARBON_FOOTER }
        : p,
    );
    expect(check(midTamper)).toBe(false);

    // 6. tool_result.content intra-line suffix mutation ("status=running" -> "status=running_dirty")
    const intraLine = toCarbonConversation(neon);
    intraLine[2]!.parts = intraLine[2]!.parts.map((p) =>
      p.type === 'tool_result' ? { ...p, content: p.content.replace(CARBON_FOOTER, '_dirty') } : p,
    );
    expect(check(intraLine)).toBe(false);

    // 7. Image payload changed
    const editImg = toCarbonConversation(neon);
    editImg[3]!.parts = editImg[3]!.parts.map((p) =>
      p.type === 'image' ? { ...p, dataBase64: 'ZGlmZmVyZW50LWJ5dGVz' } : p,
    );
    expect(check(editImg)).toBe(false);

    // 8. Intermediate seq shift / gap
    const seqShift = toCarbonConversation(neon);
    seqShift[3]!.seq = 4;
    seqShift.splice(3, 1); // missing seq 4
    expect(check(seqShift)).toBe(false);

    // 9. Empty callId + short content (<16) with unknown footer rejected; known host tail still accepted
    const shortMsgs: CanonicalMessage[] = [
      { id: 's1', seq: 1, role: 'tool', parts: [{ type: 'tool_result', callId: '', name: 'cmd', content: 'ok' }] },
      { id: 's2', seq: 2, role: 'user', parts: [{ type: 'text', text: 'next' }] },
    ];
    commitFoldBatch('short', shortMsgs, [{ startSeq: 1, endSeq: 1, summary: 'Short ok' }], store, DEFAULT_CONFIG);
    const [shortMeta] = store.listBlocks('short', { metadataOnly: true });
    const shortResolve = (id: string) => store.getBlock('short', id);
    const shortUnknownFooter: CanonicalMessage[] = [
      { id: 's1', seq: 1, role: 'tool', parts: [{ type: 'tool_result', callId: '', name: 'cmd', content: 'ok\nextra unknown output' }] },
      shortMsgs[1]!,
    ];
    const shortKnownFooter: CanonicalMessage[] = [
      { id: 's1', seq: 1, role: 'tool', parts: [{ type: 'tool_result', callId: '', name: 'cmd', content: 'ok' + CARBON_FOOTER }] },
      shortMsgs[1]!,
    ];
    expect(doesBlockMatchTimeline(shortUnknownFooter, shortMeta!, { resolveBlock: shortResolve })).toBe(false);
    expect(doesBlockMatchTimeline(shortKnownFooter, shortMeta!, { resolveBlock: shortResolve })).toBe(true);

    // 10. Empty saved content vs unknown non-empty content rejected; known host tail accepted
    const emptyMsgs: CanonicalMessage[] = [
      { id: 'e1', seq: 1, role: 'tool', parts: [{ type: 'tool_result', callId: 'c_empty', name: 'cmd', content: '' }] },
      { id: 'e2', seq: 2, role: 'user', parts: [{ type: 'text', text: 'next' }] },
    ];
    commitFoldBatch('empty', emptyMsgs, [{ startSeq: 1, endSeq: 1, summary: 'Empty ok' }], store, DEFAULT_CONFIG);
    const [emptyMeta] = store.listBlocks('empty', { metadataOnly: true });
    const emptyResolve = (id: string) => store.getBlock('empty', id);
    expect(doesBlockMatchTimeline([
      { id: 'e1', seq: 1, role: 'tool', parts: [{ type: 'tool_result', callId: 'c_empty', name: 'cmd', content: 'totally new output' }] },
      emptyMsgs[1]!,
    ], emptyMeta!, { resolveBlock: emptyResolve })).toBe(false);
    expect(doesBlockMatchTimeline([
      { id: 'e1', seq: 1, role: 'tool', parts: [{ type: 'tool_result', callId: 'c_empty', name: 'cmd', content: CARBON_FOOTER }] },
      emptyMsgs[1]!,
    ], emptyMeta!, { resolveBlock: emptyResolve })).toBe(true);

    // 11. Opaque vendor document/fileData mutation in text part is rejected
    const docMsgs: CanonicalMessage[] = [
      { id: 'd1', seq: 1, role: 'user', parts: [{ type: 'text', text: '', rawVendor: { fileData: { fileUri: 'gs://bucket/a.pdf' } } }] },
      { id: 'd2', seq: 2, role: 'assistant', parts: [{ type: 'text', text: 'Reviewed PDF' }] },
      { id: 'd3', seq: 3, role: 'user', parts: [{ type: 'text', text: 'next' }] },
    ];
    commitFoldBatch('doc', docMsgs, [{ startSeq: 1, endSeq: 2, summary: 'PDF review' }], store, DEFAULT_CONFIG);
    const [docMeta] = store.listBlocks('doc', { metadataOnly: true });
    const docChanged = structuredClone(docMsgs);
    docChanged[0]!.parts[0]!.rawVendor = { fileData: { fileUri: 'gs://bucket/b.pdf' } };
    expect(doesBlockMatchTimeline(docChanged, docMeta!, { resolveBlock: (id) => store.getBlock('doc', id) })).toBe(false);

    // 12. Cyclic T2 -> T2 reference fails closed
    const cycleBlock: FoldedBlock = {
      blockId: 'blk_cycle',
      sessionId: 'cyc',
      startSeq: 1,
      endSeq: 2,
      topic: 'Cycle',
      summaryMarkdown: 'Cycle',
      originalMessagesJson: JSON.stringify([
        { id: 'fold_blk_cycle', seq: 1, role: 'user', kind: 'folded_block', parts: [{ type: 'text', text: 'self' }] },
      ]),
      originalTokens: 100,
      summaryTokens: 20,
      tier: 2,
      createdAt: 1,
      active: true,
      spanHash: 'stale_hash',
    };
    expect(doesBlockMatchTimeline(shortMsgs, cycleBlock, { resolveBlock: () => cycleBlock })).toBe(false);
  } finally {
    store.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

it('consolidates T1 blocks into T2 across a model switch without duplicating children', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'loom-xmodel-refold-'));
  const store = await createLoomStore(dir);
  try {
    const neon = makeNeonConversation();
    commitFoldBatch('rf', neon, [{ startSeq: 1, endSeq: 3, summary: 'Part A' }], store, DEFAULT_CONFIG);
    commitFoldBatch('rf', neon, [{ startSeq: 4, endSeq: 4, summary: 'Part B' }], store, DEFAULT_CONFIG);
    const carbon = toCarbonConversation(neon, { stripReasoning: true });
    const merged = commitFoldBatch('rf', carbon, [{ startSeq: 1, endSeq: 4, summary: 'Merged AB on Carbon' }], store, DEFAULT_CONFIG);
    expect(merged.committed).toHaveLength(1);
    const active = store.listBlocks('rf');
    expect(active).toHaveLength(1);
    expect(active[0]!.tier).toBe(2);
    expect(active[0]!.startSeq).toBe(1);
    expect(active[0]!.endSeq).toBe(4);
    expect(store.listBlocks('rf', { includeInactive: true })).toHaveLength(3);
  } finally {
    store.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

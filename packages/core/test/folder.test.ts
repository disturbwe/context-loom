import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { expect, it } from 'vitest';
import {
  applyFoldedBlocks, commitFoldBatch, computeSpanHash, createLoomStore, createMemoryStore,
  DEFAULT_CONFIG, estimateConversationTokens, type CanonicalMessage, type FoldRangeInput,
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

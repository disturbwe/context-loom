import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { expect, it } from 'vitest';
import {
  commitFoldBatch, createLoomStore, DEFAULT_CONFIG, type CanonicalMessage, type FoldRangeInput,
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
    expect(result.skipped[0]?.reason).toMatch(/verified findings.*path:line.*ruled-out.*leave inconclusive research unfolded/);
    expect(result.committed.map(r => r.startSeq)).toEqual(ranges.slice(2).map(r => r.startSeq));
    expect(store.listBlocks('batch')).toHaveLength(cases.length - 2);
  } finally {
    store.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

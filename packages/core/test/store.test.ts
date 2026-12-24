import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { expect, it, onTestFinished, vi } from 'vitest';
import {
  commitFoldBatch, createLoomStore, createMemoryStore, DEFAULT_CONFIG, type CanonicalMessage,
} from '@context-loom/core';

it.each(['sqlite', 'memory'])('deactivates exact IDs and rolls back failed parent writes on %s', async backend => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'loom-blocks-'));
  const store = backend === 'sqlite' ? await createLoomStore(dir) : createMemoryStore(dir);
  onTestFinished(() => {
    store.close();
    fs.rmSync(dir, { recursive: true, force: true });
  });
  expect(store.backend).toBe(backend);
  const messages = [1, 2].map((seq): CanonicalMessage => ({
    id: String(seq), seq, role: 'assistant', parts: [{ type: 'text', text: 'archivedword' + seq }],
  }));
  const fold = (startSeq: number, endSeq: number) => commitFoldBatch(
    's', messages, [{ startSeq, endSeq, summary: 'Complete' }], store, DEFAULT_CONFIG,
  );
  const first = fold(1, 1).committed[0]!.blockId!;
  const second = fold(2, 2).committed[0]!.blockId!;
  store.saveBlock({ ...store.getBlock('s', first)!, sessionId: 'other' });
  const activeIds = () => store.listBlocks('s', { metadataOnly: true }).map(b => b.blockId);
  expect(activeIds()).toEqual([first, second]);

  const save = store.saveBlock.bind(store);
  vi.spyOn(store, 'saveBlock').mockImplementationOnce(block => {
    expect(activeIds()).toEqual([]);
    save(block);
    throw new Error('failed parent');
  });
  expect(() => fold(1, 2)).toThrow('failed parent');
  expect(activeIds()).toEqual([first, second]);
  expect(store.listBlocks('s', { includeInactive: true })).toHaveLength(2);
  expect(() => store.runInTransaction(() => {
    expect(fold(1, 2).committed).toHaveLength(1);
    throw new Error('outer rollback');
  })).toThrow('outer rollback');
  expect(activeIds()).toEqual([first, second]);

  expect(store.deactivateBlocksByIds('s', [])).toBe(0);
  expect(store.deactivateBlocksByIds('s', [first, first, 'missing'])).toBe(1);
  expect(store.deactivateBlocksByIds('s', [first])).toBe(0);
  expect(activeIds()).toEqual([second]);
  expect(store.getBlock('other', first)?.active).toBe(true);
  expect(store.getBlock('s', first)?.active).toBe(false);
  expect(store.search('s', 'archivedword1')).toMatchObject([{ refId: first }]);
});

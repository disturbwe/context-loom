import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';
import { createLoomStore } from '@context-loom/core';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const CLI_DIST = path.resolve(__dirname, '../dist/cli.js');
const tempDirs: string[] = [];

function makeTempDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'loom-cli-report-'));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe('CLI report command', () => {
  it('prints text and JSON reports read-only without mutating the SQLite file', async () => {
    const dir = makeTempDir();
    const store = await createLoomStore(dir);
    store.recordTurnMetric({
      sessionId: 'cli-sess-1',
      requestSeq: 1,
      agent: 'pi',
      model: 'test-model',
      originalTokens: 100_000,
      materializedTokens: 80_000,
      calibratedTokens: 80_000,
      savedTokens: 20_000,
      compressibleTokens: 10_000,
      watermarkRatio: 0.4,
      inputTokens: 80_000,
      cachedTokens: 0,
      outputTokens: 200,
      prefixHash: 'h1',
      prefixMutated: false,
      mutationReason: 'cold_start',
      repayTokens: 0,
      materializeMs: 4.2,
      synthesizedToolResults: 0,
      droppedOrphanToolResults: 0,
      retryCount: 0,
      hostSummaryCount: 0,
      redundantRereadCount: 0,
      contextWindowTokens: 200_000,
      createdAt: Date.now(),
    });
    store.recordLoomEvent({
      sessionId: 'cli-sess-1',
      kind: 'tool_ctx_restore',
      itemsAffected: 1,
      detail: 'id=obs_1;class=in_window;reason=in_window;span=10000;orig=100000;win=200000;chars=800;tokens=200;archive_orig=90000;archive_seq=2',
      createdAt: Date.now(),
    });
    store.close();

    const dbPath = path.join(dir, 'loom.sqlite');
    const mtimeBefore = fs.statSync(dbPath).mtimeMs;

    const textOut = execFileSync(
      process.execPath,
      [CLI_DIST, 'report', '--since', '7d', '--by', 'model', '--currency', 'both', '--fx-rate', '7.1', '--data-dir', dir],
      { encoding: 'utf8' },
    );
    expect(textOut).toContain('Context Loom Report');
    expect(textOut).toContain('Model Cost Savings');
    expect(textOut).toContain('1 USD=7.1000 CNY (explicit)');
    expect(textOut).toContain('[unpriced]');
    expect(textOut).toContain('Breakdown by Model');
    expect(textOut).toContain('rescued_beyond_native_compaction=0');
    expect(textOut).toContain('in_window=1');

    const jsonOut = execFileSync(
      process.execPath,
      [CLI_DIST, 'report', '--since', 'all', '--currency', 'usd', '--fx-rate', '7.1', '--json', '--data-dir', dir],
      { encoding: 'utf8' },
    );
    const parsed = JSON.parse(jsonOut) as any;
    expect(parsed.economics.totalRequests).toBe(1);
    expect(parsed.pricing.currency).toBe('usd');
    expect(parsed.pricing.fx.usdToCny).toBe(7.1);
    expect(parsed.cost.unpricedSessions).toBe(1);
    expect(parsed.memory.inWindowRecallCount).toBe(1);
    expect(parsed.memory.rescuedRecallCount).toBe(0);

    expect(fs.statSync(dbPath).mtimeMs).toBe(mtimeBefore);
  });
});

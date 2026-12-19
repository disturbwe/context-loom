import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { startLoomProxy } from '../src/index.js';

const cleanup: Array<() => Promise<void> | void> = [];

afterEach(async () => {
  while (cleanup.length > 0) {
    const fn = cleanup.pop()!;
    await fn();
  }
});

describe('Proxy metrics endpoints', () => {
  it('serves /__loom/report and self-contained /__loom/dashboard while preserving /__loom/stats and /__loom/health', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'loom-proxy-metrics-'));
    cleanup.push(() => fs.rmSync(dir, { recursive: true, force: true }));

    const handle = await startLoomProxy({
      port: 0,
      dataDir: dir,
      defaultUpstream: 'http://127.0.0.1:1',
    });
    cleanup.push(() => handle.close());

    // Record sample metric directly on the store backing this temp proxy
    handle.engine.store.recordTurnMetric({
      sessionId: 'http-sess-1',
      requestSeq: 1,
      agent: 'claude-code',
      model: 'demo-model',
      originalTokens: 120_000,
      materializedTokens: 90_000,
      calibratedTokens: 90_000,
      savedTokens: 30_000,
      compressibleTokens: 15_000,
      watermarkRatio: 0.45,
      inputTokens: 90_000,
      cachedTokens: 0,
      outputTokens: 500,
      prefixHash: 'h1',
      prefixMutated: false,
      mutationReason: 'cold_start',
      repayTokens: 0,
      materializeMs: 6.5,
      synthesizedToolResults: 0,
      droppedOrphanToolResults: 0,
      retryCount: 0,
      hostSummaryCount: 0,
      redundantRereadCount: 0,
      contextWindowTokens: 200_000,
      createdAt: Date.now(),
    });
    handle.engine.store.recordLoomEvent({
      sessionId: 'http-sess-1',
      kind: 'tool_ctx_restore',
      itemsAffected: 1,
      detail: 'id=obs_demo;class=rescued;reason=beyond_threshold;span=110000;orig=200000;win=200000;chars=12000;tokens=3000;archive_orig=90000;archive_seq=2',
      createdAt: Date.now(),
    });

    const health = await fetch(`${handle.url}/__loom/health`);
    expect(health.status).toBe(200);
    const stats = await fetch(`${handle.url}/__loom/stats`);
    expect(stats.status).toBe(200);

    const reportResp = await fetch(`${handle.url}/__loom/report?since=24h&by=model&cachedWeight=0.1&currency=cny&fxRate=7.2`);
    expect(reportResp.status).toBe(200);
    const reportJson = (await reportResp.json()) as any;
    expect(reportJson.ok).toBe(true);
    expect(reportJson.by).toBe('model');
    expect(reportJson.economics.totalRequests).toBe(1);
    expect(reportJson.economics.grossSavedEquivTokens).toBe(30_000);
    expect(reportJson.memory.rescuedRecallCount).toBe(1);
    expect(reportJson.memory.inWindowRecallCount).toBe(0);
    expect(reportJson.byModel[0]?.key).toBe('demo-model');
    expect(reportJson.pricing.currency).toBe('cny');
    expect(reportJson.pricing.fx.usdToCny).toBe(7.2);
    expect(reportJson.pricing.fx.source).toBe('explicit');
    expect(reportJson.cost.unpricedSessions).toBe(1);
    expect(reportJson.cacheHealth).toBeDefined();
    expect(reportJson.cacheHealth.coldStartCount).toBe(1);
    expect(reportJson.cacheHealth.coldStartTokens).toBe(90_000);
    expect(Array.isArray(reportJson.dailyTrend)).toBe(true);
    expect(reportJson.dailyTrend.length).toBe(1);
    expect(reportJson.dailyTrend[0].rescuedRecallCount).toBe(1);

    const dashResp = await fetch(`${handle.url}/__loom/dashboard`);
    expect(dashResp.status).toBe(200);
    expect(dashResp.headers.get('content-type')).toContain('text/html');
    const html = await dashResp.text();
    expect(html).toContain('lang="zh-CN"');
    expect(html).toContain('Context Loom 效果看板');
    expect(html).toContain('/__loom/report');
    expect(html).toContain('真实净省金额');
    expect(html).toContain('热缓存命中率（去冷启动）');
    expect(html).toContain('越过原生大压缩捞回');
    expect(html).toContain('按模型费用与缓存明细');
    expect(html).toContain('每日缓存命中率');
    expect(html).toContain('中文');
    expect(html).toContain('EN');
    expect(html).toContain('双币');
    expect(html).toContain('等价 tok');
    expect(html).toContain('命中 tok');
    expect(html).toContain('条已归档');
    expect(html).toContain('ops-latency');
    expect(html).toContain('loom_dash_lang');
    expect(html).toContain('loom_dash_currency');
    expect(html).toContain('loom_dash_theme');
    expect(html).not.toContain('innerHTML');
    // Zero external CDN / font links
    expect(html).not.toMatch(/https?:\/\//i);
  });
});

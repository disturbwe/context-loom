import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { createPricingCatalog } from '@context-loom/core';
import {
  buildFirstTimeOffloadActivityEvent,
  DEFAULT_MODEL_OVERRIDES,
  resolveModelEngineConfig,
  startLoomProxy,
} from '../src/index.js';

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

  it('resolves large-window Gemini/Codex models and falls back to pricing catalog for unknown future models', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'loom-pricing-fallback-'));
    cleanup.push(() => fs.rmSync(dir, { recursive: true, force: true }));
    const customPricingPath = path.join(dir, 'pricing.json');
    fs.writeFileSync(
      customPricingPath,
      JSON.stringify({
        'acme/future-coder-1m': {
          cost: { input: 2, output: 10, cache_read: 0.2 },
          limit: { context: 1_000_000, input: 900_000 },
        },
        'acme/future-tiered-272k': {
          cost: {
            input: 3,
            output: 15,
            cache_read: 0.3,
            context_over_200k: { input: 6, output: 25, cache_read: 0.6 },
          },
          limit: { context: 1_050_000 },
        },
      }),
    );

    const catalog = createPricingCatalog({
      pricingFile: customPricingPath,
      localCatalogPath: false,
      localFxPath: false,
    });
    const baseCfg = {
      port: 0,
      host: '127.0.0.1',
      dataDir: dir,
      defaultUpstream: 'http://127.0.0.1:1',
      injectTools: true,
      enableDashboard: true,
      engine: {},
      models: { ...DEFAULT_MODEL_OVERRIDES },
    } as any;

    const helium = resolveModelEngineConfig(baseCfg, 'gemini-helium-high', undefined, catalog);
    expect(helium.contextWindowTokens).toBe(512_000);
    expect(helium.nudgeCompressibleTokens).toBe(100_000);

    const hydrogen = resolveModelEngineConfig(baseCfg, 'google/gemini-4-hydrogen-high', undefined, catalog);
    expect(hydrogen.contextWindowTokens).toBe(512_000);
    expect(hydrogen.nudgeCompressibleTokens).toBe(100_000);

    const solFast = resolveModelEngineConfig(baseCfg, 'codex/gpt-6.2-sol-fast', undefined, catalog);
    expect(solFast.contextWindowTokens).toBe(272_000);
    expect(solFast.softWatermarkRatio).toBe(0.72);
    expect(solFast.nudgeCompressibleTokens).toBe(115_000);
    expect(solFast.nudgeGrowthTokens).toBe(70_000);

    const astra = resolveModelEngineConfig(baseCfg, 'codex/gpt-6.3-astra', undefined, catalog);
    expect(astra.contextWindowTokens).toBe(272_000);
    expect(astra.softWatermarkRatio).toBe(0.72);
    expect(astra.nudgeCompressibleTokens).toBe(115_000);
    expect(astra.nudgeGrowthTokens).toBe(70_000);

    const ftoEv = buildFirstTimeOffloadActivityEvent(1, 18_500);
    expect(ftoEv?.kind).toBe('first_time_offload');
    expect(ftoEv?.summary).toContain('首次直存 1 条大日志');
    expect(ftoEv?.summary).toContain('零破前缀');
    expect(ftoEv?.summary).toContain('18,500 tokens');

    // Unknown large-window model uses catalog fallback instead of dropping to 200K
    const future1m = resolveModelEngineConfig(baseCfg, 'acme/future-coder-1m', undefined, catalog);
    expect(future1m.contextWindowTokens).toBe(512_000);
    expect(future1m.nudgeCompressibleTokens).toBe(100_000);

    // Unknown tiered model caps effective window at first pricing cliff
    const futureTiered = resolveModelEngineConfig(baseCfg, 'acme/future-tiered-272k', undefined, catalog);
    expect(futureTiered.contextWindowTokens).toBe(200_000);
    expect(futureTiered.nudgeCompressibleTokens).toBe(60_000);
  });
});

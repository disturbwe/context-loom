import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  computeMetricsReport,
  createLoomStore,
  createPricingCatalog,
  formatMetricsReport,
  normalizeModelId,
  resolveFxRate,
} from '../src/index.js';

describe('pricing catalog and real-money metrics', () => {
  it('normalizes provider prefixes and effort/speed suffixes', () => {
    expect(normalizeModelId('gemini-4-neon-xhigh')).toBe('gemini-4-neon');
    expect(normalizeModelId('gemini-helium-high')).toBe('gemini-helium');
    expect(normalizeModelId('codex/gpt-6.3-astra')).toBe('gpt-6.3-astra');
    expect(normalizeModelId('codex/gpt-6.2-sol-fast')).toBe('gpt-6.2-sol');
    expect(normalizeModelId('anthropic/claude-opus-5-5:thinking')).toBe('claude-opus-5-5');
    expect(normalizeModelId('openrouter/google/gemini-3.5-flash-lite-low')).toBe('gemini-3.5-flash-lite');
    expect(normalizeModelId('unknown')).toBe('');
  });

  it('prefers canonical official providers over resellers in local catalog, with custom override on top', () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'loom-pricing-test-'));
    try {
      const localCatalog = path.join(tmpDir, 'models.json');
      fs.writeFileSync(
        localCatalog,
        JSON.stringify({
          reseller: {
            models: {
              'gpt-6.3-astra': {
                id: 'gpt-6.3-astra',
                cost: { input: 99, output: 199, cache_read: 9.9 },
              },
              'reseller-only-model': {
                id: 'reseller-only-model',
                cost: { input: 1, output: 2, cache_read: 0.1 },
              },
            },
          },
          openai: {
            models: {
              'gpt-6.3-astra': {
                id: 'gpt-6.3-astra',
                cost: {
                  input: 8,
                  output: 40,
                  cache_read: 0.4,
                  cache_write: 10,
                  tiers: [
                    {
                      input: 16,
                      output: 60,
                      cache_read: 0.8,
                      cache_write: 20,
                      tier: { type: 'context', size: 272_000 },
                    },
                  ],
                },
              },
            },
          },
        }),
        'utf8',
      );

      const customFile = path.join(tmpDir, 'pricing.json');
      fs.writeFileSync(
        customFile,
        JSON.stringify({
          'gemini-4-neon': { input: 2.5, output: 12, cache_read: 0.125 },
        }),
        'utf8',
      );

      const fxFile = path.join(tmpDir, 'fxrate.json');
      fs.writeFileSync(fxFile, JSON.stringify({ rate: 6.75, at: '2026-12-16T00:00:00Z' }), 'utf8');

      const catalog = createPricingCatalog({
        localCatalogPath: localCatalog,
        pricingFile: customFile,
        localFxPath: fxFile,
      });

      const astra = catalog.resolve('codex/gpt-6.3-astra');
      expect(astra?.pricing.source).toBe('local_catalog');
      expect(astra?.pricing.provider).toBe('openai');
      expect(astra?.pricing.input).toBe(8);
      expect(astra?.pricing.tiers?.[0]?.minPromptTokens).toBe(272_000);
      expect(astra?.effectiveCacheReadWeight).toBeCloseTo(0.05, 6);

      const neon = catalog.resolve('gemini-4-neon-xhigh');
      expect(neon?.pricing.source).toBe('custom');
      expect(neon?.pricing.input).toBe(2.5);

      const resellerOnly = catalog.resolve('reseller-only-model');
      expect(resellerOnly?.pricing.source).toBe('local_catalog');
      expect(resellerOnly?.pricing.input).toBe(1);

      expect(catalog.resolve('totally-unknown-llm-999')).toBeUndefined();
      expect(catalog.fx.usdToCny).toBe(6.75);
      expect(catalog.fx.source).toBe('local_cache');
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('falls back to built-in offline pricing table and default FX when local caches are disabled', () => {
    const catalog = createPricingCatalog({
      localCatalogPath: false,
      localFxPath: false,
    });
    const helium = catalog.resolve('gemini-helium-high');
    expect(helium?.pricing.source).toBe('builtin');
    expect(helium?.pricing.input).toBe(1.5);
    expect(helium?.pricing.cacheRead).toBe(0.075);
    expect(helium?.effectiveCacheReadWeight).toBeCloseTo(0.05, 6);

    const flashLite = catalog.resolve('gemini-3.5-flash-lite');
    expect(flashLite?.effectiveCacheReadWeight).toBeCloseTo(0.1, 6);

    const sol = catalog.resolve('codex/gpt-6.2-sol-fast');
    expect(sol?.pricing.input).toBe(2);
    expect(sol?.pricing.tiers?.[0]?.input).toBe(4);

    const claude = catalog.resolve('claude-opus-5-5');
    expect(claude?.pricing.input).toBe(4);

    const fx = resolveFxRate({ localFxPath: false });
    expect(fx.source).toBe('default');
    expect(fx.usdToCny).toBe(7);
  });

  it('calculates long-context tier avoidance, repay penalties, zero upstream TTL penalty, and unpriced sessions', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'loom-pricing-metrics-'));
    const store = await createLoomStore(tmpDir);
    try {
    const now = 1_700_000_000_000;

    // Session 1: gpt-6.3-astra crossing 272K tier boundary (200K actual + 100K saved = 300K baseline > 272K)
    store.ensureSession('s-astra', {
      agent: 'codex',
      model: 'codex/gpt-6.3-astra',
    });
    // Turn 1 (warm): 50K uncached + 150K cached = 200K actual, 100K saved => 300K baseline (>272K!)
    store.recordTurnMetric({
      sessionId: 's-astra',
      requestSeq: 2,
      agent: 'codex',
      model: 'codex/gpt-6.3-astra',
      originalTokens: 300_000,
      materializedTokens: 200_000,
      calibratedTokens: 200_000,
      savedTokens: 100_000,
      compressibleTokens: 0,
      watermarkRatio: 0.7,
      inputTokens: 50_000,
      cachedTokens: 150_000,
      outputTokens: 10_000,
      prefixHash: 'h1',
      prefixMutated: false,
      mutationReason: 'cache_hit',
      repayTokens: 0,
      materializeMs: 2,
      synthesizedToolResults: 0,
      droppedOrphanToolResults: 0,
      retryCount: 0,
      hostSummaryCount: 0,
      redundantRereadCount: 0,
      createdAt: now - 5_000,
    });
    // Turn 2: proactive fold_repay of 20K tokens under base tier ($8 input, $0.4 cacheRead => penalty = 20K * 7.6 / 1e6 = $0.152)
    store.recordTurnMetric({
      sessionId: 's-astra',
      requestSeq: 3,
      agent: 'codex',
      model: 'codex/gpt-6.3-astra',
      originalTokens: 120_000,
      materializedTokens: 100_000,
      calibratedTokens: 100_000,
      savedTokens: 20_000,
      compressibleTokens: 0,
      watermarkRatio: 0.4,
      inputTokens: 20_000,
      cachedTokens: 80_000,
      outputTokens: 0,
      prefixHash: 'h2',
      prefixMutated: true,
      mutationReason: 'fold_repay',
      repayTokens: 20_000,
      materializeMs: 2,
      synthesizedToolResults: 0,
      droppedOrphanToolResults: 0,
      retryCount: 0,
      hostSummaryCount: 0,
      redundantRereadCount: 0,
      createdAt: now - 3_000,
    });
    // Turn 3: upstream_ttl_or_rewrite must incur $0 repay penalty
    store.recordTurnMetric({
      sessionId: 's-astra',
      requestSeq: 4,
      agent: 'codex',
      model: 'codex/gpt-6.3-astra',
      originalTokens: 100_000,
      materializedTokens: 100_000,
      calibratedTokens: 100_000,
      savedTokens: 0,
      compressibleTokens: 0,
      watermarkRatio: 0.4,
      inputTokens: 100_000,
      cachedTokens: 0,
      outputTokens: 0,
      prefixHash: 'h2',
      prefixMutated: false,
      mutationReason: 'upstream_ttl_or_rewrite',
      repayTokens: 100_000,
      materializeMs: 1,
      synthesizedToolResults: 0,
      droppedOrphanToolResults: 0,
      retryCount: 0,
      hostSummaryCount: 0,
      redundantRereadCount: 0,
      createdAt: now - 1_000,
    });

    // Session 2: unknown model => unpriced
    store.ensureSession('s-unknown', {
      agent: 'custom',
      model: 'mystery-local-model-v0',
    });
    store.recordTurnMetric({
      sessionId: 's-unknown',
      requestSeq: 1,
      agent: 'custom',
      model: 'mystery-local-model-v0',
      originalTokens: 50_000,
      materializedTokens: 40_000,
      calibratedTokens: 40_000,
      savedTokens: 10_000,
      compressibleTokens: 0,
      watermarkRatio: 0.2,
      inputTokens: 40_000,
      cachedTokens: 0,
      outputTokens: 1_000,
      prefixHash: 'u1',
      prefixMutated: false,
      mutationReason: 'cold_start',
      repayTokens: 0,
      materializeMs: 1,
      synthesizedToolResults: 0,
      droppedOrphanToolResults: 0,
      retryCount: 0,
      hostSummaryCount: 0,
      redundantRereadCount: 0,
      createdAt: now,
    });

    const report = computeMetricsReport(store, {
      since: '7d',
      nowMs: now + 1000,
      localCatalogPath: false,
      localFxPath: false,
      fxRate: 7.0,
    });

    expect(report.cost.pricedSessions).toBe(1);
    expect(report.cost.unpricedSessions).toBe(1);
    expect(report.pricing.autoCacheWeightUsed).toBe(true);

    // Exact math for s-astra:
    // Turn 1: actualTier=(8,40,0.4), baselineTier=(16,60,0.8)
    //   actualIn = (50K*8 + 150K*0.4)/1e6 = 0.40 + 0.06 = 0.46
    //   actualOut = (10K*40)/1e6 = 0.40
    //   grossSaved = (100K*0.8)/1e6 = 0.08
    //   tierAvoidance = (50K*(16-8) + 150K*(0.8-0.4) + 10K*(60-40))/1e6 = 0.40 + 0.06 + 0.20 = 0.66
    // Turn 2: actualTier=(8,40,0.4), baselineTier=(8,40,0.4)
    //   actualIn = (20K*8 + 80K*0.4)/1e6 = 0.16 + 0.032 = 0.192
    //   grossSaved = (20K*0.4)/1e6 = 0.008
    //   repayPenalty = (20K*(8-0.4))/1e6 = 0.152
    // Turn 3 (upstream TTL miss):
    //   actualIn = (100K*8)/1e6 = 0.80, repayPenalty = 0
    expect(report.cost.actualInputUsd).toBeCloseTo(1.452, 6);
    expect(report.cost.actualOutputUsd).toBeCloseTo(0.4, 6);
    expect(report.cost.actualTotalUsd).toBeCloseTo(1.852, 6);
    expect(report.cost.grossSavedUsd).toBeCloseTo(0.088, 6);
    expect(report.cost.tierAvoidanceUsd).toBeCloseTo(0.66, 6);
    expect(report.cost.repayPenaltyUsd).toBeCloseTo(0.152, 6);
    expect(report.cost.netSavedUsd).toBeCloseTo(0.596, 6);
    expect(report.cost.netSavedCny).toBeCloseTo(0.596 * 7, 5);

    const unknownRow = report.byModel.find((m) => m.key === 'mystery-local-model-v0');
    expect(unknownRow?.priced).toBe(false);
    expect(unknownRow?.netSavedUsd).toBe(0);

    const text = formatMetricsReport(report, { currency: 'both' });
    expect(text).toContain('Model Cost Savings');
    expect(text).toContain('codex/gpt-6.3-astra');
    expect(text).toContain('tier_avoid=');
    expect(text).toContain('[unpriced]');
    expect(text).toContain('$0.596');
    expect(text).toContain('¥4.17');
    } finally {
      store.close();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});

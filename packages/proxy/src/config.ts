import fs from 'node:fs';
import path from 'node:path';
import { DEFAULT_CONFIG, resolveDefaultDataDir, type ContextLoomConfig } from '@context-loom/core';

export interface ModelOverrideConfig {
  contextWindowTokens?: number;
  softWatermarkRatio?: number;
  hardWatermarkRatio?: number;
  epochMinSavingsTokens?: number;
}

export interface ProxyGatewayConfig {
  host: string;
  port: number;
  dataDir: string;
  /** Optional default upstream base URL when requests arrive without `/loom/<targetUrl>` prefix. */
  defaultUpstream?: string;
  /** Optional outbound HTTP proxy (e.g. http://127.0.0.1:7897) for corporate/VPN environments. */
  upstreamProxy?: string;
  /** Inject Context Loom tools (ctx_status, ctx_fold, etc.) and run SSE intercept loop. */
  injectTools: boolean;
  /** Max retries on pre-first-byte 502/503/504/EOF network drops. */
  maxPreFirstByteRetries: number;
  /** Core engine defaults. */
  engine: Partial<ContextLoomConfig>;
  /** Per-model context window & watermark overrides (preventing host cutoff cliffs!). */
  models: Record<string, ModelOverrideConfig>;
}

export const DEFAULT_MODEL_OVERRIDES: Record<string, ModelOverrideConfig> = {
  'gpt-6.3-astra': { contextWindowTokens: 272_000, softWatermarkRatio: 0.62, epochMinSavingsTokens: 20_000 },
  'codex/gpt-6.3-astra': { contextWindowTokens: 272_000, softWatermarkRatio: 0.62, epochMinSavingsTokens: 20_000 },
  'gpt-6.2-sol': { contextWindowTokens: 272_000, softWatermarkRatio: 0.62, epochMinSavingsTokens: 16_000 },
  'gemini-4-neon-high': { contextWindowTokens: 512_000, softWatermarkRatio: 0.58, epochMinSavingsTokens: 28_000 },
  'gemini-4-neon-xhigh': { contextWindowTokens: 512_000, softWatermarkRatio: 0.58, epochMinSavingsTokens: 28_000 },
  'gemini-4-neon-medium': { contextWindowTokens: 512_000, softWatermarkRatio: 0.58, epochMinSavingsTokens: 24_000 },
  'gemini-4-neon-low': { contextWindowTokens: 512_000, softWatermarkRatio: 0.58, epochMinSavingsTokens: 24_000 },
  'gemini-4-carbon-high': { contextWindowTokens: 512_000, softWatermarkRatio: 0.58, epochMinSavingsTokens: 24_000 },
  'gemini-4-carbon-medium': { contextWindowTokens: 512_000, softWatermarkRatio: 0.58, epochMinSavingsTokens: 24_000 },
  'gemini-4-carbon-low': { contextWindowTokens: 512_000, softWatermarkRatio: 0.58, epochMinSavingsTokens: 24_000 },
  'gemini-4-argon-high': { contextWindowTokens: 512_000, softWatermarkRatio: 0.58, epochMinSavingsTokens: 24_000 },
  'gemini-4-argon-medium': { contextWindowTokens: 512_000, softWatermarkRatio: 0.58, epochMinSavingsTokens: 24_000 },
  'gemini-4-argon-low': { contextWindowTokens: 512_000, softWatermarkRatio: 0.58, epochMinSavingsTokens: 24_000 },
  'gemini-4-hydrogen-high': { contextWindowTokens: 512_000, softWatermarkRatio: 0.58, epochMinSavingsTokens: 24_000 },
  'gemini-4-hydrogen-xhigh': { contextWindowTokens: 512_000, softWatermarkRatio: 0.58, epochMinSavingsTokens: 24_000 },
  'gemini-4-hydrogen-medium': { contextWindowTokens: 512_000, softWatermarkRatio: 0.58, epochMinSavingsTokens: 24_000 },
  'gemini-4-hydrogen-low': { contextWindowTokens: 512_000, softWatermarkRatio: 0.58, epochMinSavingsTokens: 24_000 },
  'gemini-pro-orchestrator-neon': { contextWindowTokens: 300_000, softWatermarkRatio: 0.60, epochMinSavingsTokens: 20_000 },
  'gemini-pro-orchestrator': { contextWindowTokens: 300_000, softWatermarkRatio: 0.60, epochMinSavingsTokens: 20_000 },
  'gemini-pro-orchestrator-argon': { contextWindowTokens: 300_000, softWatermarkRatio: 0.60, epochMinSavingsTokens: 20_000 },
  'gemini-3.8-flash-high': { contextWindowTokens: 512_000, softWatermarkRatio: 0.58, epochMinSavingsTokens: 24_000 },
  'gemini-3.8-flash-medium': { contextWindowTokens: 512_000, softWatermarkRatio: 0.58, epochMinSavingsTokens: 24_000 },
  'gemini-3.8-flash-low': { contextWindowTokens: 512_000, softWatermarkRatio: 0.58, epochMinSavingsTokens: 24_000 },
  'gemini-flash-worker-agy': { contextWindowTokens: 512_000, softWatermarkRatio: 0.58, epochMinSavingsTokens: 24_000 },
  'claude-opus-5-5-high': { contextWindowTokens: 200_000, softWatermarkRatio: 0.65, epochMinSavingsTokens: 16_000 },
  'claude-opus-5-5-medium': { contextWindowTokens: 200_000, softWatermarkRatio: 0.65, epochMinSavingsTokens: 16_000 },
  'claude-opus-5-5-low': { contextWindowTokens: 200_000, softWatermarkRatio: 0.65, epochMinSavingsTokens: 16_000 },
  'claude-sonnet-5-5-high': { contextWindowTokens: 200_000, softWatermarkRatio: 0.65, epochMinSavingsTokens: 16_000 },
  'claude-sonnet-5-5-medium': { contextWindowTokens: 200_000, softWatermarkRatio: 0.65, epochMinSavingsTokens: 16_000 },
  'claude-sonnet-5-5-low': { contextWindowTokens: 200_000, softWatermarkRatio: 0.65, epochMinSavingsTokens: 16_000 },
  'claude-opus-4-6': { contextWindowTokens: 200_000, softWatermarkRatio: 0.65, epochMinSavingsTokens: 16_000 },
  'claude-sonnet-4-6': { contextWindowTokens: 200_000, softWatermarkRatio: 0.65, epochMinSavingsTokens: 16_000 },
  'claude-opus-4-5': { contextWindowTokens: 200_000, softWatermarkRatio: 0.65, epochMinSavingsTokens: 16_000 },
  'claude-sonnet-4-5': { contextWindowTokens: 200_000, softWatermarkRatio: 0.65, epochMinSavingsTokens: 16_000 },
  'claude-haiku-4-5': { contextWindowTokens: 200_000, softWatermarkRatio: 0.65, epochMinSavingsTokens: 16_000 },
  'claude-opus-4-1': { contextWindowTokens: 200_000, softWatermarkRatio: 0.65, epochMinSavingsTokens: 16_000 },
  'claude-sonnet-4-': { contextWindowTokens: 200_000, softWatermarkRatio: 0.65, epochMinSavingsTokens: 16_000 },
  'claude-3-7-sonnet': { contextWindowTokens: 200_000, softWatermarkRatio: 0.65, epochMinSavingsTokens: 16_000 },
  'gpt-oss-120b-medium': { contextWindowTokens: 128_000, softWatermarkRatio: 0.62, epochMinSavingsTokens: 12_000 },
};

export function loadProxyConfig(configPath?: string): ProxyGatewayConfig {
  const dataDir = resolveDefaultDataDir();
  const filePath = configPath || path.join(dataDir, 'config.json');
  let disk: Partial<ProxyGatewayConfig> = {};

  if (fs.existsSync(filePath)) {
    try {
      disk = JSON.parse(fs.readFileSync(filePath, 'utf8')) as Partial<ProxyGatewayConfig>;
    } catch {
      disk = {};
    }
  }

  return {
    host: disk.host || '127.0.0.1',
    port: disk.port || 18890,
    dataDir: disk.dataDir || dataDir,
    defaultUpstream: disk.defaultUpstream,
    upstreamProxy: disk.upstreamProxy ?? process.env.HTTPS_PROXY ?? process.env.HTTP_PROXY,
    injectTools: disk.injectTools ?? false,
    maxPreFirstByteRetries: disk.maxPreFirstByteRetries ?? 2,
    engine: {
      ...DEFAULT_CONFIG,
      ...(disk.engine ?? {}),
    },
    models: {
      ...DEFAULT_MODEL_OVERRIDES,
      ...(disk.models ?? {}),
    },
  };
}

export function resolveModelContextWindow(
  cfg: ProxyGatewayConfig,
  model?: string,
  anthropicBeta?: string | string[],
): number {
  const betaStr = Array.isArray(anthropicBeta) ? anthropicBeta.join(',') : (anthropicBeta ?? '');
  if (betaStr.toLowerCase().includes('context-1m') && (!model || model.toLowerCase().includes('claude'))) {
    return 1_000_000;
  }
  if (model) {
    const exact = cfg.models[model];
    if (exact?.contextWindowTokens) return exact.contextWindowTokens;
    for (const [key, val] of Object.entries(cfg.models)) {
      if (model.includes(key) && val.contextWindowTokens) {
        return val.contextWindowTokens;
      }
    }
  }
  return cfg.engine.contextWindowTokens ?? DEFAULT_CONFIG.contextWindowTokens;
}

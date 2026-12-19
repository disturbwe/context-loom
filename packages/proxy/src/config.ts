import fs from 'node:fs';
import path from 'node:path';
import {
  DEFAULT_CONFIG,
  getDefaultPricingCatalog,
  isPrefixSensitiveReasoningModel,
  normalizeModelId,
  resolveDefaultDataDir,
  type ContextLoomConfig,
  type PricingCatalog,
} from '@context-loom/core';

export interface ModelOverrideConfig {
  contextWindowTokens?: number;
  softWatermarkRatio?: number;
  hardWatermarkRatio?: number;
  epochMinSavingsTokens?: number;
  nudgeCompressibleTokens?: number;
  nudgeGrowthTokens?: number;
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
  // OpenAI frontier reasoning (keep prefix unchanged: hold until ~72% of 272K tier cliff, batch in large passes)
  'gpt-6.3-astra': { contextWindowTokens: 272_000, softWatermarkRatio: 0.72, epochMinSavingsTokens: 45_000, nudgeCompressibleTokens: 115_000, nudgeGrowthTokens: 70_000 },
  'codex/gpt-6.3-astra': { contextWindowTokens: 272_000, softWatermarkRatio: 0.72, epochMinSavingsTokens: 45_000, nudgeCompressibleTokens: 115_000, nudgeGrowthTokens: 70_000 },
  'gpt-6.2-astra': { contextWindowTokens: 272_000, softWatermarkRatio: 0.72, epochMinSavingsTokens: 45_000, nudgeCompressibleTokens: 115_000, nudgeGrowthTokens: 70_000 },
  'gpt-6.2-sol': { contextWindowTokens: 272_000, softWatermarkRatio: 0.72, epochMinSavingsTokens: 45_000, nudgeCompressibleTokens: 115_000, nudgeGrowthTokens: 70_000 },
  'gpt-5.4': { contextWindowTokens: 272_000, softWatermarkRatio: 0.72, epochMinSavingsTokens: 45_000, nudgeCompressibleTokens: 115_000, nudgeGrowthTokens: 70_000 },

  // Google Gemini (conservative 512K effective window & 100K nudge floor; keeps legacy suffix keys)
  'gemini-4-neon': { contextWindowTokens: 512_000, softWatermarkRatio: 0.58, epochMinSavingsTokens: 35_000, nudgeCompressibleTokens: 100_000, nudgeGrowthTokens: 45_000 },
  'gemini-4-carbon': { contextWindowTokens: 512_000, softWatermarkRatio: 0.58, epochMinSavingsTokens: 35_000, nudgeCompressibleTokens: 100_000, nudgeGrowthTokens: 45_000 },
  'gemini-helium': { contextWindowTokens: 512_000, softWatermarkRatio: 0.58, epochMinSavingsTokens: 35_000, nudgeCompressibleTokens: 100_000, nudgeGrowthTokens: 45_000 },
  'gemini-4-hydrogen': { contextWindowTokens: 512_000, softWatermarkRatio: 0.58, epochMinSavingsTokens: 35_000, nudgeCompressibleTokens: 100_000, nudgeGrowthTokens: 45_000 },
  'gemini-3.8-flash': { contextWindowTokens: 512_000, softWatermarkRatio: 0.58, epochMinSavingsTokens: 35_000, nudgeCompressibleTokens: 100_000, nudgeGrowthTokens: 45_000 },
  'gemini-3.5-flash': { contextWindowTokens: 512_000, softWatermarkRatio: 0.58, epochMinSavingsTokens: 35_000, nudgeCompressibleTokens: 100_000, nudgeGrowthTokens: 45_000 },
  'gemini-2.5-pro': { contextWindowTokens: 512_000, softWatermarkRatio: 0.58, epochMinSavingsTokens: 35_000, nudgeCompressibleTokens: 100_000, nudgeGrowthTokens: 45_000 },
  'gemini-2.5-flash': { contextWindowTokens: 512_000, softWatermarkRatio: 0.58, epochMinSavingsTokens: 35_000, nudgeCompressibleTokens: 100_000, nudgeGrowthTokens: 45_000 },
  'gemini-4-neon-high': { contextWindowTokens: 512_000, softWatermarkRatio: 0.58, epochMinSavingsTokens: 35_000, nudgeCompressibleTokens: 100_000, nudgeGrowthTokens: 45_000 },
  'gemini-4-neon-xhigh': { contextWindowTokens: 512_000, softWatermarkRatio: 0.58, epochMinSavingsTokens: 35_000, nudgeCompressibleTokens: 100_000, nudgeGrowthTokens: 45_000 },
  'gemini-4-neon-medium': { contextWindowTokens: 512_000, softWatermarkRatio: 0.58, epochMinSavingsTokens: 32_000, nudgeCompressibleTokens: 100_000, nudgeGrowthTokens: 45_000 },
  'gemini-4-neon-low': { contextWindowTokens: 512_000, softWatermarkRatio: 0.58, epochMinSavingsTokens: 32_000, nudgeCompressibleTokens: 100_000, nudgeGrowthTokens: 45_000 },
  'gemini-4-carbon-high': { contextWindowTokens: 512_000, softWatermarkRatio: 0.58, epochMinSavingsTokens: 32_000, nudgeCompressibleTokens: 100_000, nudgeGrowthTokens: 45_000 },
  'gemini-4-carbon-medium': { contextWindowTokens: 512_000, softWatermarkRatio: 0.58, epochMinSavingsTokens: 32_000, nudgeCompressibleTokens: 100_000, nudgeGrowthTokens: 45_000 },
  'gemini-4-carbon-low': { contextWindowTokens: 512_000, softWatermarkRatio: 0.58, epochMinSavingsTokens: 32_000, nudgeCompressibleTokens: 100_000, nudgeGrowthTokens: 45_000 },
  'gemini-4-argon-high': { contextWindowTokens: 512_000, softWatermarkRatio: 0.58, epochMinSavingsTokens: 32_000, nudgeCompressibleTokens: 100_000, nudgeGrowthTokens: 45_000 },
  'gemini-4-argon-medium': { contextWindowTokens: 512_000, softWatermarkRatio: 0.58, epochMinSavingsTokens: 32_000, nudgeCompressibleTokens: 100_000, nudgeGrowthTokens: 45_000 },
  'gemini-4-argon-low': { contextWindowTokens: 512_000, softWatermarkRatio: 0.58, epochMinSavingsTokens: 32_000, nudgeCompressibleTokens: 100_000, nudgeGrowthTokens: 45_000 },
  'gemini-4-hydrogen-high': { contextWindowTokens: 512_000, softWatermarkRatio: 0.58, epochMinSavingsTokens: 32_000, nudgeCompressibleTokens: 100_000, nudgeGrowthTokens: 45_000 },
  'gemini-4-hydrogen-xhigh': { contextWindowTokens: 512_000, softWatermarkRatio: 0.58, epochMinSavingsTokens: 32_000, nudgeCompressibleTokens: 100_000, nudgeGrowthTokens: 45_000 },
  'gemini-4-hydrogen-medium': { contextWindowTokens: 512_000, softWatermarkRatio: 0.58, epochMinSavingsTokens: 32_000, nudgeCompressibleTokens: 100_000, nudgeGrowthTokens: 45_000 },
  'gemini-4-hydrogen-low': { contextWindowTokens: 512_000, softWatermarkRatio: 0.58, epochMinSavingsTokens: 32_000, nudgeCompressibleTokens: 100_000, nudgeGrowthTokens: 45_000 },
  'gemini-pro-orchestrator-neon': { contextWindowTokens: 300_000, softWatermarkRatio: 0.60, epochMinSavingsTokens: 30_000, nudgeCompressibleTokens: 75_000, nudgeGrowthTokens: 35_000 },
  'gemini-pro-orchestrator': { contextWindowTokens: 300_000, softWatermarkRatio: 0.60, epochMinSavingsTokens: 30_000, nudgeCompressibleTokens: 75_000, nudgeGrowthTokens: 35_000 },
  'gemini-pro-orchestrator-argon': { contextWindowTokens: 300_000, softWatermarkRatio: 0.60, epochMinSavingsTokens: 30_000, nudgeCompressibleTokens: 75_000, nudgeGrowthTokens: 35_000 },
  'gemini-3.8-flash-high': { contextWindowTokens: 512_000, softWatermarkRatio: 0.58, epochMinSavingsTokens: 32_000, nudgeCompressibleTokens: 100_000, nudgeGrowthTokens: 45_000 },
  'gemini-3.8-flash-medium': { contextWindowTokens: 512_000, softWatermarkRatio: 0.58, epochMinSavingsTokens: 32_000, nudgeCompressibleTokens: 100_000, nudgeGrowthTokens: 45_000 },
  'gemini-3.8-flash-low': { contextWindowTokens: 512_000, softWatermarkRatio: 0.58, epochMinSavingsTokens: 32_000, nudgeCompressibleTokens: 100_000, nudgeGrowthTokens: 45_000 },
  'gemini-flash-worker-agy': { contextWindowTokens: 512_000, softWatermarkRatio: 0.58, epochMinSavingsTokens: 32_000, nudgeCompressibleTokens: 100_000, nudgeGrowthTokens: 45_000 },

  // Anthropic Claude
  'claude-opus-5-5': { contextWindowTokens: 200_000, softWatermarkRatio: 0.65, epochMinSavingsTokens: 24_000, nudgeCompressibleTokens: 60_000, nudgeGrowthTokens: 30_000 },
  'claude-sonnet-5-5': { contextWindowTokens: 200_000, softWatermarkRatio: 0.65, epochMinSavingsTokens: 24_000, nudgeCompressibleTokens: 60_000, nudgeGrowthTokens: 30_000 },
  'claude-opus-5-5-high': { contextWindowTokens: 200_000, softWatermarkRatio: 0.65, epochMinSavingsTokens: 24_000, nudgeCompressibleTokens: 60_000, nudgeGrowthTokens: 30_000 },
  'claude-opus-5-5-medium': { contextWindowTokens: 200_000, softWatermarkRatio: 0.65, epochMinSavingsTokens: 24_000, nudgeCompressibleTokens: 60_000, nudgeGrowthTokens: 30_000 },
  'claude-opus-5-5-low': { contextWindowTokens: 200_000, softWatermarkRatio: 0.65, epochMinSavingsTokens: 24_000, nudgeCompressibleTokens: 60_000, nudgeGrowthTokens: 30_000 },
  'claude-sonnet-5-5-high': { contextWindowTokens: 200_000, softWatermarkRatio: 0.65, epochMinSavingsTokens: 24_000, nudgeCompressibleTokens: 60_000, nudgeGrowthTokens: 30_000 },
  'claude-sonnet-5-5-medium': { contextWindowTokens: 200_000, softWatermarkRatio: 0.65, epochMinSavingsTokens: 24_000, nudgeCompressibleTokens: 60_000, nudgeGrowthTokens: 30_000 },
  'claude-sonnet-5-5-low': { contextWindowTokens: 200_000, softWatermarkRatio: 0.65, epochMinSavingsTokens: 24_000, nudgeCompressibleTokens: 60_000, nudgeGrowthTokens: 30_000 },
  'claude-opus-4-6': { contextWindowTokens: 200_000, softWatermarkRatio: 0.65, epochMinSavingsTokens: 24_000, nudgeCompressibleTokens: 60_000, nudgeGrowthTokens: 30_000 },
  'claude-sonnet-4-6': { contextWindowTokens: 200_000, softWatermarkRatio: 0.65, epochMinSavingsTokens: 24_000, nudgeCompressibleTokens: 60_000, nudgeGrowthTokens: 30_000 },
  'claude-opus-4-5': { contextWindowTokens: 200_000, softWatermarkRatio: 0.65, epochMinSavingsTokens: 24_000, nudgeCompressibleTokens: 60_000, nudgeGrowthTokens: 30_000 },
  'claude-sonnet-4-5': { contextWindowTokens: 200_000, softWatermarkRatio: 0.65, epochMinSavingsTokens: 24_000, nudgeCompressibleTokens: 60_000, nudgeGrowthTokens: 30_000 },
  'claude-haiku-4-5': { contextWindowTokens: 200_000, softWatermarkRatio: 0.65, epochMinSavingsTokens: 24_000, nudgeCompressibleTokens: 60_000, nudgeGrowthTokens: 30_000 },
  'claude-opus-4-1': { contextWindowTokens: 200_000, softWatermarkRatio: 0.65, epochMinSavingsTokens: 24_000, nudgeCompressibleTokens: 60_000, nudgeGrowthTokens: 30_000 },
  'claude-sonnet-4-': { contextWindowTokens: 200_000, softWatermarkRatio: 0.65, epochMinSavingsTokens: 24_000, nudgeCompressibleTokens: 60_000, nudgeGrowthTokens: 30_000 },
  'claude-3-7-sonnet': { contextWindowTokens: 200_000, softWatermarkRatio: 0.65, epochMinSavingsTokens: 24_000, nudgeCompressibleTokens: 60_000, nudgeGrowthTokens: 30_000 },
  'gpt-oss-120b-medium': { contextWindowTokens: 128_000, softWatermarkRatio: 0.62, epochMinSavingsTokens: 20_000, nudgeCompressibleTokens: 45_000, nudgeGrowthTokens: 25_000 },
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

const MODEL_OVERRIDE_KEYS: ReadonlyArray<keyof ModelOverrideConfig> = [
  'contextWindowTokens',
  'softWatermarkRatio',
  'hardWatermarkRatio',
  'epochMinSavingsTokens',
  'nudgeCompressibleTokens',
  'nudgeGrowthTokens',
];

function findMatchingModelEntry(
  models: Record<string, ModelOverrideConfig>,
  model?: string,
): { key: string; override: ModelOverrideConfig } | undefined {
  if (!model) return undefined;
  // 1. Exact raw key match (preserves explicit user keys like "codex/gpt-6.3-astra")
  const exact = models[model];
  if (exact) return { key: model, override: exact };

  const rawLower = model.trim().toLowerCase();
  const norm = normalizeModelId(model);

  // 2. Exact lowercased raw match or exact normalized match (strips provider prefix & effort suffix)
  let exactNormMatch: { key: string; override: ModelOverrideConfig } | undefined;
  for (const [key, override] of Object.entries(models)) {
    const keyLower = key.trim().toLowerCase();
    if (keyLower === rawLower) return { key, override };
    if (norm && keyLower === norm && !exactNormMatch) {
      exactNormMatch = { key, override };
    }
  }
  if (exactNormMatch) return exactNormMatch;

  // 3. Longest prefix match against normalized id (or raw lowercased id)
  let bestPrefix: { key: string; override: ModelOverrideConfig } | undefined;
  for (const [key, override] of Object.entries(models)) {
    const keyLower = key.trim().toLowerCase();
    if (
      (norm && norm.startsWith(keyLower)) ||
      rawLower.startsWith(keyLower)
    ) {
      if (!bestPrefix || keyLower.length > bestPrefix.key.length) {
        bestPrefix = { key, override };
      }
    }
  }
  if (bestPrefix) return bestPrefix;

  // 4. Fallback substring match (longest key wins)
  let bestSub: { key: string; override: ModelOverrideConfig } | undefined;
  for (const [key, override] of Object.entries(models)) {
    const keyLower = key.trim().toLowerCase();
    if (rawLower.includes(keyLower) && (!bestSub || keyLower.length > bestSub.key.length)) {
      bestSub = { key, override };
    }
  }
  return bestSub;
}

function applyFallbackOverride(
  merged: Partial<ContextLoomConfig>,
  cfgEngine: Partial<ContextLoomConfig>,
  fallback: ModelOverrideConfig,
): void {
  for (const field of MODEL_OVERRIDE_KEYS) {
    const fallbackVal = fallback[field];
    if (fallbackVal === undefined) continue;
    const engineVal = cfgEngine[field];
    const isCustomEngineOverride = engineVal !== undefined && engineVal !== DEFAULT_CONFIG[field];
    if (!isCustomEngineOverride) {
      merged[field] = fallbackVal;
    }
  }
}

/**
 * Resolve the effective per-request engine config by merging `cfg.engine`, matching
 * `cfg.models` overrides (`contextWindowTokens`, `softWatermarkRatio`,
 * `hardWatermarkRatio`, `epochMinSavingsTokens`, `nudgeCompressibleTokens`, `nudgeGrowthTokens`),
 * automatic pricing-catalog window fallback for unconfigured future models, and `anthropic-beta: context-1m`.
 */
export function resolveModelEngineConfig(
  cfg: ProxyGatewayConfig,
  model?: string,
  headers?: Record<string, string | string[] | undefined> | string | string[],
  catalog?: PricingCatalog,
): Partial<ContextLoomConfig> {
  const merged: Partial<ContextLoomConfig> = { ...cfg.engine };

  const matched = findMatchingModelEntry(cfg.models, model);
  if (matched) {
    const builtinDefault = DEFAULT_MODEL_OVERRIDES[matched.key];
    for (const field of MODEL_OVERRIDE_KEYS) {
      const modelVal = matched.override[field];
      if (modelVal === undefined) continue;
      const isCustomModelOverride = !builtinDefault || modelVal !== builtinDefault[field];
      const engineVal = cfg.engine[field];
      const isCustomEngineOverride = engineVal !== undefined && engineVal !== DEFAULT_CONFIG[field];
      if (isCustomModelOverride || !isCustomEngineOverride) {
        merged[field] = modelVal;
      }
    }
  } else if (model) {
    // Automatic catalog fallback: prevent future large-window or tiered models from dropping back to 200K.
    const resolvedPrice = (catalog ?? getDefaultPricingCatalog()).resolve(model);
    if (resolvedPrice) {
      const firstTier = resolvedPrice.pricing.tiers?.[0];
      const prefixSensitive = isPrefixSensitiveReasoningModel(model);
      if (firstTier && firstTier.minPromptTokens > 0) {
        const tierCap = Math.min(firstTier.minPromptTokens, 512_000);
        applyFallbackOverride(
          merged,
          cfg.engine,
          prefixSensitive
            ? {
                contextWindowTokens: tierCap,
                softWatermarkRatio: 0.72,
                epochMinSavingsTokens: 45_000,
                nudgeCompressibleTokens: 115_000,
                nudgeGrowthTokens: 70_000,
              }
            : {
                contextWindowTokens: tierCap,
                softWatermarkRatio: 0.62,
                epochMinSavingsTokens: 30_000,
                nudgeCompressibleTokens: tierCap >= 400_000 ? 100_000 : 60_000,
                nudgeGrowthTokens: tierCap >= 400_000 ? 45_000 : 30_000,
              },
        );
      } else if ((resolvedPrice.contextWindowTokens ?? 0) >= 512_000) {
        applyFallbackOverride(
          merged,
          cfg.engine,
          prefixSensitive
            ? {
                contextWindowTokens: 512_000,
                softWatermarkRatio: 0.72,
                epochMinSavingsTokens: 45_000,
                nudgeCompressibleTokens: 115_000,
                nudgeGrowthTokens: 70_000,
              }
            : {
                contextWindowTokens: 512_000,
                softWatermarkRatio: 0.58,
                epochMinSavingsTokens: 35_000,
                nudgeCompressibleTokens: 100_000,
                nudgeGrowthTokens: 45_000,
              },
        );
      }
    }
  }

  const anthropicBeta =
    typeof headers === 'string' || Array.isArray(headers)
      ? headers
      : headers?.['anthropic-beta'];
  const betaStr = Array.isArray(anthropicBeta) ? anthropicBeta.join(',') : (anthropicBeta ?? '');
  if (betaStr.toLowerCase().includes('context-1m') && (!model || model.toLowerCase().includes('claude'))) {
    merged.contextWindowTokens = 1_000_000;
  }

  return merged;
}

export function resolveModelContextWindow(
  cfg: ProxyGatewayConfig,
  model?: string,
  anthropicBeta?: string | string[],
): number {
  const resolved = resolveModelEngineConfig(cfg, model, anthropicBeta);
  return resolved.contextWindowTokens ?? DEFAULT_CONFIG.contextWindowTokens;
}

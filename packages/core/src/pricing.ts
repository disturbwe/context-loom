import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const CONTEXT_OVER_200K = 200_000;

export interface ModelPriceTier {
  /** Minimum prompt tokens (exclusive/inclusive threshold: promptTokens > minPromptTokens) */
  minPromptTokens: number;
  /** USD per 1M uncached input tokens */
  input: number;
  /** USD per 1M output tokens */
  output: number;
  /** USD per 1M cached input read tokens */
  cacheRead: number;
  /** USD per 1M cached input write tokens (optional, falls back to input) */
  cacheWrite?: number;
}

export interface ModelPricing {
  modelId: string;
  provider?: string;
  /** Base tier (USD per 1M tokens) */
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite?: number;
  /** Optional model total context window from local catalog or built-in specs */
  contextWindowTokens?: number;
  /** Optional model max input token limit from local catalog */
  inputLimitTokens?: number;
  /** Optional long-context pricing tiers sorted ascending by minPromptTokens */
  tiers?: ModelPriceTier[];
  source: 'custom' | 'local_catalog' | 'builtin';
}

export interface ResolvedModelPrice {
  normalizedId: string;
  pricing: ModelPricing;
  effectiveCacheReadWeight: number;
  contextWindowTokens?: number;
  inputLimitTokens?: number;
}

export interface FxRateInfo {
  usdToCny: number;
  source: 'explicit' | 'env' | 'local_cache' | 'default';
  updatedAt?: string;
}

export interface PricingCatalogOptions {
  dataDir?: string;
  pricingFile?: string;
  /** Path to a models.dev-style local catalog JSON (defaults to ~/.cache/magpie/models.json). Pass false to disable. */
  localCatalogPath?: string | false;
  /** Path to a local FX rate JSON ({ "rate": number }). Defaults to ~/.cache/magpie/fxrate.json. Pass false to disable. */
  localFxPath?: string | false;
  /** Explicit USD -> CNY exchange rate override */
  fxRate?: number;
}

export interface PricingCatalog {
  resolve(model?: string): ResolvedModelPrice | undefined;
  fx: FxRateInfo;
  sources: {
    customFile?: string;
    localCatalogFile?: string;
    builtinCount: number;
    overrideCount: number;
    localCatalogCount: number;
  };
}

export type CurrencyDisplay = 'both' | 'usd' | 'cny';

const DEFAULT_USD_TO_CNY = 7.0;

/** Canonical upstream providers given precedence over third-party reseller/aggregator entries. */
const CANONICAL_PROVIDERS = ['google', 'openai', 'anthropic', 'deepseek', 'xai', 'alibaba'] as const;

const KNOWN_PROVIDER_PREFIXES = [
  'codex/',
  'google/',
  'openai/',
  'anthropic/',
  'deepseek/',
  'xai/',
  'alibaba/',
  'openrouter/',
  'vercel/',
  'bedrock/',
  'vertex/',
  'azure/',
  'pi/',
  'gemini_cloudcode/',
];

const BUILTIN_MODELS: ReadonlyArray<Omit<ModelPricing, 'source'>> = [
  // Google Gemini (1M+ nominal window)
  { modelId: 'gemini-4-neon', provider: 'google', input: 3, output: 15, cacheRead: 0.15, contextWindowTokens: 1_048_576 },
  { modelId: 'gemini-helium', provider: 'google', input: 1.5, output: 7.5, cacheRead: 0.075, contextWindowTokens: 1_048_576 },
  { modelId: 'gemini-4-hydrogen', provider: 'google', input: 1.5, output: 7.5, cacheRead: 0.075, contextWindowTokens: 1_048_576 },
  { modelId: 'gemini-4-carbon', provider: 'google', input: 4, output: 20, cacheRead: 0.2, contextWindowTokens: 1_048_576 },
  { modelId: 'gemini-3.5-flash-lite', provider: 'google', input: 0.3, output: 2.5, cacheRead: 0.03, contextWindowTokens: 1_048_576 },
  { modelId: 'gemini-2.5-pro', provider: 'google', input: 0.75, output: 3.75, cacheRead: 0.075, contextWindowTokens: 1_048_576 },
  { modelId: 'gemini-2.5-flash', provider: 'google', input: 0.3, output: 2.5, cacheRead: 0.03, contextWindowTokens: 1_048_576 },
  { modelId: 'gemini-2.5-flash-lite', provider: 'google', input: 0.1, output: 0.4, cacheRead: 0.01, contextWindowTokens: 1_048_576 },

  // OpenAI
  {
    modelId: 'gpt-6.3-astra',
    provider: 'openai',
    input: 8,
    output: 40,
    cacheRead: 0.4,
    cacheWrite: 10,
    contextWindowTokens: 1_050_000,
    tiers: [{ minPromptTokens: 272_000, input: 16, output: 60, cacheRead: 0.8, cacheWrite: 20 }],
  },
  {
    modelId: 'gpt-6.2-astra',
    provider: 'openai',
    input: 8,
    output: 40,
    cacheRead: 0.4,
    cacheWrite: 10,
    contextWindowTokens: 1_050_000,
    tiers: [{ minPromptTokens: 272_000, input: 16, output: 60, cacheRead: 0.8, cacheWrite: 20 }],
  },
  {
    modelId: 'gpt-6.2-sol',
    provider: 'openai',
    input: 2,
    output: 10,
    cacheRead: 0.1,
    cacheWrite: 2.5,
    contextWindowTokens: 1_050_000,
    tiers: [{ minPromptTokens: 272_000, input: 4, output: 15, cacheRead: 0.2, cacheWrite: 5 }],
  },
  {
    modelId: 'gpt-5.4',
    provider: 'openai',
    input: 2.5,
    output: 15,
    cacheRead: 0.25,
    contextWindowTokens: 1_050_000,
    tiers: [{ minPromptTokens: 272_000, input: 5, output: 22.5, cacheRead: 0.5 }],
  },
  { modelId: 'gpt-5.4-mini', provider: 'openai', input: 0.75, output: 4.5, cacheRead: 0.075, contextWindowTokens: 400_000 },
  { modelId: 'gpt-5.4-nano', provider: 'openai', input: 0.2, output: 1.25, cacheRead: 0.02, contextWindowTokens: 400_000 },
  { modelId: 'gpt-5.3-codex', provider: 'openai', input: 1.75, output: 14, cacheRead: 0.175, contextWindowTokens: 400_000 },

  // Anthropic
  { modelId: 'claude-opus-5-5', provider: 'anthropic', input: 4, output: 20, cacheRead: 0.2, cacheWrite: 5, contextWindowTokens: 1_000_000 },
  { modelId: 'claude-sonnet-5-5', provider: 'anthropic', input: 2, output: 10, cacheRead: 0.1, cacheWrite: 2.5, contextWindowTokens: 1_000_000 },
  { modelId: 'claude-opus-4-6', provider: 'anthropic', input: 5, output: 25, cacheRead: 0.5, cacheWrite: 6.25, contextWindowTokens: 1_000_000 },
  { modelId: 'claude-sonnet-4-6', provider: 'anthropic', input: 3, output: 15, cacheRead: 0.3, cacheWrite: 3.75, contextWindowTokens: 1_000_000 },

  // DeepSeek
  { modelId: 'deepseek-chat', provider: 'deepseek', input: 0.27, output: 1.1, cacheRead: 0.07 },
  { modelId: 'deepseek-reasoner', provider: 'deepseek', input: 0.55, output: 2.19, cacheRead: 0.14 },
];

/**
 * Normalize a raw model identifier by stripping known provider prefixes and effort/speed/thinking suffixes.
 * Example: "codex/gpt-6.2-sol-fast" -> "gpt-6.2-sol", "gemini-4-neon-xhigh" -> "gemini-4-neon".
 */
export function normalizeModelId(rawModel?: string): string {
  if (!rawModel) return '';
  let id = rawModel.trim().toLowerCase();
  if (!id || id === 'unknown') return '';

  // Strip known provider prefixes (repeatedly in case of nested labels like "pi/codex/gpt-6.3-astra")
  let changed = true;
  while (changed) {
    changed = false;
    for (const prefix of KNOWN_PROVIDER_PREFIXES) {
      if (id.startsWith(prefix)) {
        id = id.slice(prefix.length);
        changed = true;
      }
    }
  }
  // If still contains a single slash like "custom-provider/model", take trailing segment
  const slashIdx = id.lastIndexOf('/');
  if (slashIdx >= 0 && slashIdx < id.length - 1) {
    id = id.slice(slashIdx + 1);
  }

  // Strip colon-delimited reasoning/effort suffixes (e.g. ":high", ":thinking")
  id = id.replace(/:(xhigh|high|medium|low|minimal|none|fast|thinking|reasoning)$/i, '');

  // Strip dash-delimited effort/speed/thinking suffixes (repeatedly for combinations like "-thinking-high")
  let prev = '';
  while (prev !== id) {
    prev = id;
    id = id.replace(/-(xhigh|high|medium|low|minimal|fast|thinking|reasoning)$/i, '');
  }

  return id.trim();
}

const PREFIX_SENSITIVE_MODEL_RE =
  /^(?:gpt-6(?:\.[123])?-(?:astra|sol)|gpt-5\.4|gpt-5\.3-codex|o3|o4)(?:$|[-_])/;

/**
 * Identify OpenAI frontier reasoning models (e.g. gpt-6.3-astra, gpt-6.2-sol, gpt-5.4, o3/o4)
 * that invalidate prompt cache prefixes AND discard subsequent reasoning items when earlier
 * history is rewritten. These models should batch cleanup into large passes near the tier cliff
 * and prefer first-time offload before outputs enter the prefix.
 */
export function isPrefixSensitiveReasoningModel(model?: string): boolean {
  const norm = normalizeModelId(model);
  if (!norm) return false;
  return PREFIX_SENSITIVE_MODEL_RE.test(norm);
}

/**
 * Pick the effective price tier for a given prompt token count (inputTokens + cachedTokens).
 */
export function selectPriceTier(
  pricing: ModelPricing,
  promptTokens: number,
): { input: number; output: number; cacheRead: number; cacheWrite?: number } {
  let chosen: { input: number; output: number; cacheRead: number; cacheWrite?: number } = {
    input: pricing.input,
    output: pricing.output,
    cacheRead: pricing.cacheRead,
    cacheWrite: pricing.cacheWrite,
  };
  if (pricing.tiers && pricing.tiers.length > 0) {
    for (const tier of pricing.tiers) {
      if (promptTokens > tier.minPromptTokens) {
        chosen = {
          input: tier.input,
          output: tier.output,
          cacheRead: tier.cacheRead,
          cacheWrite: tier.cacheWrite,
        };
      }
    }
  }
  return chosen;
}

function isNonNegativeNumber(v: unknown): v is number {
  return typeof v === 'number' && Number.isFinite(v) && v >= 0;
}

function isPositiveNumber(v: unknown): v is number {
  return typeof v === 'number' && Number.isFinite(v) && v > 0;
}

function extractLimits(entry: Record<string, unknown>): {
  contextWindowTokens?: number;
  inputLimitTokens?: number;
} {
  const limitObj =
    entry.limit && typeof entry.limit === 'object' ? (entry.limit as Record<string, unknown>) : undefined;
  const contextWindowTokens = isPositiveNumber(limitObj?.context)
    ? Math.floor(limitObj.context)
    : isPositiveNumber(entry.contextWindowTokens)
      ? Math.floor(entry.contextWindowTokens)
      : undefined;
  const inputLimitTokens = isPositiveNumber(limitObj?.input)
    ? Math.floor(limitObj.input)
    : isPositiveNumber(entry.inputLimitTokens)
      ? Math.floor(entry.inputLimitTokens)
      : undefined;
  return { contextWindowTokens, inputLimitTokens };
}

function parseCostEntry(
  modelId: string,
  rawCost: unknown,
  source: ModelPricing['source'],
  provider?: string,
  limits?: { contextWindowTokens?: number; inputLimitTokens?: number },
): ModelPricing | undefined {
  if (!rawCost || typeof rawCost !== 'object') return undefined;
  const c = rawCost as Record<string, unknown>;
  const input = c.input;
  const output = c.output;
  if (!isNonNegativeNumber(input) || !isNonNegativeNumber(output)) return undefined;

  const cacheRead = isNonNegativeNumber(c.cache_read)
    ? c.cache_read
    : isNonNegativeNumber(c.cacheRead)
      ? c.cacheRead
      : input * 0.1;

  const cacheWrite = isNonNegativeNumber(c.cache_write)
    ? c.cache_write
    : isNonNegativeNumber(c.cacheWrite)
      ? c.cacheWrite
      : undefined;

  const tiers: ModelPriceTier[] = [];
  if (Array.isArray(c.tiers)) {
    for (const t of c.tiers) {
      if (!t || typeof t !== 'object') continue;
      const tr = t as Record<string, unknown>;
      const tInput = tr.input;
      const tOutput = tr.output;
      const tierMeta = tr.tier && typeof tr.tier === 'object' ? (tr.tier as Record<string, unknown>) : undefined;
      const size = isNonNegativeNumber(tr.minPromptTokens)
        ? tr.minPromptTokens
        : tierMeta && tierMeta.type === 'context' && isNonNegativeNumber(tierMeta.size)
          ? tierMeta.size
          : undefined;
      if (size === undefined || !isNonNegativeNumber(tInput) || !isNonNegativeNumber(tOutput)) continue;
      const tCacheRead = isNonNegativeNumber(tr.cache_read)
        ? tr.cache_read
        : isNonNegativeNumber(tr.cacheRead)
          ? tr.cacheRead
          : tInput * 0.1;
      const tCacheWrite = isNonNegativeNumber(tr.cache_write)
        ? tr.cache_write
        : isNonNegativeNumber(tr.cacheWrite)
          ? tr.cacheWrite
          : undefined;
      tiers.push({
        minPromptTokens: size,
        input: tInput,
        output: tOutput,
        cacheRead: tCacheRead,
        cacheWrite: tCacheWrite,
      });
    }
  } else if (c.context_over_200k && typeof c.context_over_200k === 'object') {
    const over = c.context_over_200k as Record<string, unknown>;
    if (isNonNegativeNumber(over.input) && isNonNegativeNumber(over.output)) {
      tiers.push({
        minPromptTokens: CONTEXT_OVER_200K,
        input: over.input,
        output: over.output,
        cacheRead: isNonNegativeNumber(over.cache_read)
          ? over.cache_read
          : isNonNegativeNumber(over.cacheRead)
            ? over.cacheRead
            : over.input * 0.1,
        cacheWrite: isNonNegativeNumber(over.cache_write)
          ? over.cache_write
          : isNonNegativeNumber(over.cacheWrite)
            ? over.cacheWrite
            : undefined,
      });
    }
  }

  tiers.sort((a, b) => a.minPromptTokens - b.minPromptTokens);

  return {
    modelId,
    provider,
    input,
    output,
    cacheRead,
    cacheWrite,
    contextWindowTokens: limits?.contextWindowTokens,
    inputLimitTokens: limits?.inputLimitTokens,
    tiers: tiers.length > 0 ? tiers : undefined,
    source,
  };
}

function loadCustomPricingFile(filePath: string): Map<string, ModelPricing> {
  const out = new Map<string, ModelPricing>();
  try {
    if (!fs.existsSync(filePath)) return out;
    const raw = JSON.parse(fs.readFileSync(filePath, 'utf8')) as unknown;
    if (!raw || typeof raw !== 'object') return out;
    const root = raw as Record<string, unknown>;
    const table = (root.models && typeof root.models === 'object' ? root.models : root) as Record<string, unknown>;
    for (const [key, val] of Object.entries(table)) {
      if (!val || typeof val !== 'object') continue;
      const obj = val as Record<string, unknown>;
      const costObj = obj.cost && typeof obj.cost === 'object' ? obj.cost : obj;
      const norm = normalizeModelId(key);
      if (!norm) continue;
      const parsed = parseCostEntry(
        norm,
        costObj,
        'custom',
        typeof obj.provider === 'string' ? obj.provider : undefined,
        extractLimits(obj),
      );
      if (parsed) {
        out.set(norm, parsed);
        // Also keep exact lowercased key if different
        const lower = key.trim().toLowerCase();
        if (lower && lower !== norm) out.set(lower, parsed);
      }
    }
  } catch {
    // Ignore malformed custom pricing files silently
  }
  return out;
}

function loadLocalModelsDevCatalog(filePath: string): Map<string, ModelPricing> {
  const out = new Map<string, ModelPricing>();
  const priority = new Map<string, number>();

  try {
    if (!fs.existsSync(filePath)) return out;
    const raw = JSON.parse(fs.readFileSync(filePath, 'utf8')) as unknown;
    if (!raw || typeof raw !== 'object') return out;
    const providers = raw as Record<string, unknown>;

    const ingestProvider = (provName: string, provObj: unknown, rank: number): void => {
      if (!provObj || typeof provObj !== 'object') return;
      const rec = provObj as Record<string, unknown>;
      const modelsMap = rec.models && typeof rec.models === 'object' ? (rec.models as Record<string, unknown>) : undefined;
      if (!modelsMap) return;
      for (const [rawModelKey, entry] of Object.entries(modelsMap)) {
        if (!entry || typeof entry !== 'object') continue;
        const e = entry as Record<string, unknown>;
        const idStr = typeof e.id === 'string' && e.id.trim() ? e.id.trim() : rawModelKey;
        const norm = normalizeModelId(idStr);
        if (!norm) continue;
        const existingRank = priority.get(norm) ?? -1;
        if (existingRank >= rank) continue;
        const parsed = parseCostEntry(norm, e.cost, 'local_catalog', provName, extractLimits(e));
        if (parsed) {
          out.set(norm, parsed);
          priority.set(norm, rank);
        }
      }
    };

    // 1. Canonical official providers get highest rank (10)
    const canonicalSet = new Set<string>(CANONICAL_PROVIDERS);
    for (const prov of CANONICAL_PROVIDERS) {
      if (providers[prov]) {
        ingestProvider(prov, providers[prov], 10);
      }
    }

    // 2. Remaining providers only fill models missing from canonical providers (rank 1)
    for (const [provName, provObj] of Object.entries(providers)) {
      if (canonicalSet.has(provName)) continue;
      ingestProvider(provName, provObj, 1);
    }
  } catch {
    // Missing or invalid local catalog falls back silently
  }

  return out;
}

export function resolveFxRate(options: PricingCatalogOptions = {}): FxRateInfo {
  if (typeof options.fxRate === 'number' && Number.isFinite(options.fxRate) && options.fxRate > 0) {
    return { usdToCny: options.fxRate, source: 'explicit' };
  }

  const envRaw = process.env.CONTEXT_LOOM_FX_RATE;
  if (envRaw && Number.isFinite(Number(envRaw)) && Number(envRaw) > 0) {
    return { usdToCny: Number(envRaw), source: 'env' };
  }

  if (options.localFxPath !== false) {
    const fxPath = options.localFxPath ?? path.join(os.homedir(), '.cache', 'magpie', 'fxrate.json');
    try {
      if (fs.existsSync(fxPath)) {
        const parsed = JSON.parse(fs.readFileSync(fxPath, 'utf8')) as Record<string, unknown>;
        if (typeof parsed.rate === 'number' && Number.isFinite(parsed.rate) && parsed.rate > 0) {
          return {
            usdToCny: parsed.rate,
            source: 'local_cache',
            updatedAt: typeof parsed.at === 'string' ? parsed.at : undefined,
          };
        }
      }
    } catch {
      // Ignore unreadable fxrate cache
    }
  }

  return { usdToCny: DEFAULT_USD_TO_CNY, source: 'default' };
}

/**
 * Create a zero-network, read-only PricingCatalog with precedence:
 * 1. Explicit pricingFile / CONTEXT_LOOM_PRICING_FILE / <dataDir>/pricing.json
 * 2. Local models.dev-style cache (~/.cache/magpie/models.json, preferring official providers)
 * 3. Built-in offline reference pricing table (USD / 1M tokens)
 */
export function createPricingCatalog(options: PricingCatalogOptions = {}): PricingCatalog {
  const builtinMap = new Map<string, ModelPricing>();
  for (const item of BUILTIN_MODELS) {
    builtinMap.set(item.modelId.toLowerCase(), { ...item, source: 'builtin' });
  }

  let localCatalogFile: string | undefined;
  let localMap = new Map<string, ModelPricing>();
  if (options.localCatalogPath !== false) {
    const candidate = options.localCatalogPath ?? path.join(os.homedir(), '.cache', 'magpie', 'models.json');
    if (fs.existsSync(candidate)) {
      localCatalogFile = candidate;
      localMap = loadLocalModelsDevCatalog(candidate);
    }
  }

  let customFile: string | undefined;
  const customMap = new Map<string, ModelPricing>();
  const candidates = [
    options.pricingFile,
    process.env.CONTEXT_LOOM_PRICING_FILE,
    options.dataDir ? path.join(options.dataDir, 'pricing.json') : undefined,
  ].filter((p): p is string => Boolean(p && p.trim()));

  for (const file of candidates) {
    if (fs.existsSync(file)) {
      customFile = file;
      const loaded = loadCustomPricingFile(file);
      for (const [k, v] of loaded.entries()) {
        customMap.set(k, v);
      }
      break;
    }
  }

  const fx = resolveFxRate(options);

  const resolve = (model?: string): ResolvedModelPrice | undefined => {
    if (!model) return undefined;
    const rawLower = model.trim().toLowerCase();
    const norm = normalizeModelId(model);
    if (!norm && !rawLower) return undefined;

    const found =
      customMap.get(rawLower) ??
      customMap.get(norm) ??
      localMap.get(norm) ??
      builtinMap.get(norm);

    if (!found) return undefined;
    const effectiveCacheReadWeight =
      found.input > 0 ? Math.max(0, Math.min(1, found.cacheRead / found.input)) : 0.1;
    return {
      normalizedId: norm || found.modelId,
      pricing: found,
      effectiveCacheReadWeight,
      contextWindowTokens: found.contextWindowTokens,
      inputLimitTokens: found.inputLimitTokens,
    };
  };

  return {
    resolve,
    fx,
    sources: {
      customFile,
      localCatalogFile,
      builtinCount: builtinMap.size,
      overrideCount: customMap.size,
      localCatalogCount: localMap.size,
    },
  };
}

let cachedDefaultCatalog: PricingCatalog | undefined;

/**
 * Lazy singleton default pricing catalog (zero repeated disk IO on hot request paths).
 */
export function getDefaultPricingCatalog(): PricingCatalog {
  if (!cachedDefaultCatalog) {
    cachedDefaultCatalog = createPricingCatalog();
  }
  return cachedDefaultCatalog;
}

export function activePriceCliff(model: string | undefined, tokens: number): number | undefined {
  if (!model) return;
  const resolved = getDefaultPricingCatalog().resolve(model);
  if (!resolved) return;
  const { pricing, normalizedId } = resolved;
  // Neon catalogs may omit the long-context tier. Use its boundary for advice only.
  if (!pricing.tiers?.length && normalizedId === 'gemini-4-neon' && pricing.source !== 'custom') {
    return tokens > CONTEXT_OVER_200K ? CONTEXT_OVER_200K : undefined;
  }
  let previous = pricing.input;
  let cliff: number | undefined;
  for (const tier of pricing.tiers ?? []) {
    if (tokens <= tier.minPromptTokens) break;
    if (tier.input > previous) cliff = tier.minPromptTokens;
    previous = tier.input;
  }
  return cliff;
}

export function formatMoney(
  usd: number,
  usdToCny: number,
  currency: CurrencyDisplay = 'both',
  options?: { signed?: boolean },
): string {
  const signed = options?.signed === true;
  const sign = signed ? (usd > 0 ? '+' : usd < 0 ? '-' : '') : usd < 0 ? '-' : '';
  const absUsd = Math.abs(usd);
  const absCny = absUsd * usdToCny;
  const fmtVal = (v: number): string => (v >= 100 ? v.toFixed(2) : v >= 1 ? v.toFixed(2) : v >= 0.01 ? v.toFixed(3) : v.toFixed(4));
  const usdStr = `${sign}$${fmtVal(absUsd)}`;
  const cnyStr = `${sign}¥${fmtVal(absCny)}`;
  if (currency === 'usd') return usdStr;
  if (currency === 'cny') return cnyStr;
  return `${usdStr} (${cnyStr})`;
}

export function formatPriceLabel(pricing?: ModelPricing): string {
  if (!pricing) return 'unpriced';
  const base = `$${pricing.input}/$${pricing.output} (cr $${pricing.cacheRead})`;
  if (pricing.tiers && pricing.tiers.length > 0) {
    const t = pricing.tiers[0]!;
    const k = Math.round(t.minPromptTokens / 1000);
    return `${base} · >${k}K: $${t.input}/$${t.output}`;
  }
  return base;
}

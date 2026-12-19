import {
  createPricingCatalog,
  formatMoney,
  formatPriceLabel,
  selectPriceTier,
  type CurrencyDisplay,
  type ModelPricing,
} from './pricing.js';
import type { LoomStore, ObservationMeta } from './store.js';
import { formatTokenCount } from './tokens.js';
import type {
  BlockMeta,
  CacheEvent,
  CacheHealthSummary,
  DailyMetricPoint,
  LoomEvent,
  MetricsAgencySummary,
  MetricsCostSummary,
  MetricsDataQuality,
  MetricsEconomicsSummary,
  MetricsGroupBy,
  MetricsGroupRow,
  MetricsMemorySummary,
  MetricsPricingMeta,
  MetricsReliabilitySummary,
  MetricsReport,
  MetricsReportOptions,
  MetricsSessionRow,
  MetricsWindowKey,
  SessionRecord,
  SessionRoiStatus,
} from './types.js';

const TOOL_NAME_ALIASES: Record<string, string> = {
  read: 'read_file',
  read_file: 'read_file',
  view_file: 'read_file',
  cat: 'read_file',
  bash: 'run_command',
  sh: 'run_command',
  shell: 'run_command',
  exec: 'run_command',
  run_command: 'run_command',
  grep: 'grep_search',
  grep_search: 'grep_search',
  ripgrep: 'grep_search',
  rg: 'grep_search',
  search: 'grep_search',
  glob: 'find_by_name',
  find: 'find_by_name',
  find_by_name: 'find_by_name',
  list_dir: 'list_dir',
  ls: 'list_dir',
};

const READ_ONLY_TOOL_NAMES = new Set([
  'read_file',
  'view_file',
  'view_file_outline',
  'view_code_item',
  'read',
  'grep_search',
  'grep',
  'ripgrep',
  'rg',
  'find_by_name',
  'find',
  'glob',
  'list_dir',
  'ls',
  'search_files',
  'read_resource',
  'web_fetch',
  'fetch',
]);

const FILE_MUTATION_TOOL_NAMES = new Set([
  'edit_file',
  'write_file',
  'write_to_file',
  'replace_file_content',
  'multi_replace_file_content',
  'edit',
  'write',
  'multiedit',
  'multi_edit',
  'notebookedit',
  'notebook_edit',
  'apply_patch',
  'delete_file',
  'remove_file',
  'create_file',
  'patch_file',
  'str_replace',
  'str_replace_editor',
  'str_replace_based_edit_tool',
  'insert_line',
  'create_or_update_file',
]);

function normalizeToolName(rawName: string): string {
  const lower = rawName.trim().toLowerCase();
  return TOOL_NAME_ALIASES[lower] ?? lower;
}

function normalizePathValue(raw: string): string {
  const normalized = raw.trim().replace(/\\/g, '/').replace(/\/+/g, '/');
  return normalized.length > 1 && normalized.endsWith('/') ? normalized.slice(0, -1) : normalized;
}

export function isReadOnlyToolName(toolName: string): boolean {
  const rawLower = toolName.trim().toLowerCase();
  if (!rawLower || rawLower.startsWith('ctx_') || rawLower.includes('__ctx_')) {
    return false;
  }
  const normalized = normalizeToolName(rawLower);
  return READ_ONLY_TOOL_NAMES.has(rawLower) || READ_ONLY_TOOL_NAMES.has(normalized);
}

function parseApplyPatchPaths(patchText: string): string[] {
  const found: string[] = [];
  const re = /^\*\*\*\s+(?:Update File|Add File|Delete File|Move to):\s+(.+)$/gm;
  let match: RegExpExecArray | null;
  while ((match = re.exec(patchText)) !== null) {
    const raw = match[1]?.trim();
    if (raw) found.push(normalizePathValue(raw));
  }
  return found;
}

export function extractMutatedFilePaths(toolName: string, argsJson: string): string[] {
  const rawLower = toolName.trim().toLowerCase();
  if (!rawLower || !FILE_MUTATION_TOOL_NAMES.has(rawLower)) return [];
  if (!argsJson || !argsJson.trim()) return [];

  const paths = new Set<string>();
  const addPath = (value: unknown) => {
    if (typeof value === 'string' && value.trim()) {
      paths.add(normalizePathValue(value));
    }
  };

  let parsed: unknown;
  try {
    parsed = JSON.parse(argsJson);
  } catch {
    parsed = undefined;
  }

  if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
    const obj = parsed as Record<string, unknown>;
    for (const key of [
      'Path',
      'path',
      'TargetFile',
      'target_file',
      'file_path',
      'filePath',
      'file',
      'File',
      'AbsolutePath',
      'notebook_path',
    ]) {
      addPath(obj[key]);
    }
    if (rawLower === 'apply_patch') {
      for (const patchKey of ['patch', 'input', 'diff', 'content']) {
        const patchText = obj[patchKey];
        if (typeof patchText === 'string') {
          for (const p of parseApplyPatchPaths(patchText)) {
            paths.add(p);
          }
        }
      }
    }
  } else if (rawLower === 'apply_patch') {
    for (const p of parseApplyPatchPaths(argsJson)) {
      paths.add(p);
    }
  }

  return Array.from(paths);
}

export function extractSignatureFilePath(sig: string): string | undefined {
  const colonIdx = sig.indexOf(':');
  if (colonIdx <= 0) return undefined;
  const tool = sig.slice(0, colonIdx);
  if (tool === 'web_fetch' || tool === 'fetch' || tool === 'read_resource') return undefined;
  let rest = sig.slice(colonIdx + 1);
  if (!rest || rest.startsWith('?q=')) return undefined;
  const qIdx = rest.indexOf('?q=');
  if (qIdx >= 0) rest = rest.slice(0, qIdx);
  const hashIdx = rest.indexOf('#');
  if (hashIdx >= 0) rest = rest.slice(0, hashIdx);
  return rest ? normalizePathValue(rest) : undefined;
}

/**
 * Compute a deterministic, cross-agent signature for a read-only tool call so we can detect
 * redundant rereads after an earlier call with the same target was archived without `ctx_restore`.
 * Side-effect / re-verification tools (commands, edits, writes, ctx_*) return null.
 */
export function computeToolCallSignature(toolName: string, argsJson: string): string | null {
  if (!isReadOnlyToolName(toolName)) {
    return null;
  }
  const normalized = normalizeToolName(toolName);
  if (!argsJson || !argsJson.trim()) return null;

  let obj: Record<string, unknown>;
  try {
    const parsed = JSON.parse(argsJson);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null;
    obj = parsed as Record<string, unknown>;
  } catch {
    return null;
  }

  const pickString = (keys: string[]): string | undefined => {
    for (const k of keys) {
      const v = obj[k];
      if (typeof v === 'string' && v.trim()) return v.trim();
    }
    return undefined;
  };

  const pickNumber = (keys: string[]): number | undefined => {
    for (const k of keys) {
      const v = obj[k];
      if (typeof v === 'number' && Number.isFinite(v)) return Math.floor(v);
    }
    return undefined;
  };

  const filePath = pickString([
    'Path',
    'path',
    'TargetFile',
    'file_path',
    'filePath',
    'AbsolutePath',
    'target_file',
    'file',
    'File',
  ]);
  if (filePath) {
    const normPath = normalizePathValue(filePath);
    const start = pickNumber(['StartLine', 'startLine', 'start_line', 'offset', 'line']);
    const end = pickNumber(['EndLine', 'endLine', 'end_line', 'limit']);
    if (start !== undefined || end !== undefined) {
      return `${normalized}:${normPath}#${start ?? ''}-${end ?? ''}`;
    }
    return `${normalized}:${normPath}`;
  }

  const query = pickString(['query', 'Query', 'pattern', 'Pattern']);
  if (query) {
    const scope = pickString(['SearchPath', 'searchPath', 'dir', 'directory', 'cwd', 'path']);
    const normQuery = query.replace(/\s+/g, ' ').slice(0, 120);
    return scope
      ? `${normalized}:${normalizePathValue(scope)}?q=${normQuery}`
      : `${normalized}:?q=${normQuery}`;
  }

  const url = pickString(['url', 'URL', 'uri', 'URI', 'Uri', 'target']);
  if (url) {
    return `${normalized}:${url.slice(0, 200)}`;
  }

  return null;
}

/**
 * Fallback helper to recover a read-only tool target signature from an archived observation's
 * summaryLine (`toolName[OK, 120L] (target): ...`) when restarting an existing session from SQLite.
 */
export function extractSignatureFromSummaryLine(toolName: string, summaryLine: string): string | null {
  if (!isReadOnlyToolName(toolName)) {
    return null;
  }
  const normalized = normalizeToolName(toolName);
  const match = /\]\s+\(([^)]+)\)(?::|$)/.exec(summaryLine);
  const rawTarget = match?.[1]?.trim();
  if (!rawTarget || rawTarget.startsWith('.../')) return null;
  if (normalized === 'read_file' || normalized === 'list_dir' || normalized === 'view_file_outline' || normalized === 'view_code_item') {
    return `${normalized}:${normalizePathValue(rawTarget)}`;
  }
  return `${normalized}:${rawTarget.slice(0, 200)}`;
}

export function parseSinceWindow(
  since?: MetricsWindowKey | string,
  nowMs: number = Date.now(),
): { key: MetricsWindowKey; sinceMs?: number } {
  const clean = (since ?? '7d').trim().toLowerCase();
  const hour = 60 * 60 * 1000;
  switch (clean) {
    case '24h':
      return { key: '24h', sinceMs: nowMs - 24 * hour };
    case '7d':
      return { key: '7d', sinceMs: nowMs - 7 * 24 * hour };
    case '30d':
      return { key: '30d', sinceMs: nowMs - 30 * 24 * hour };
    case 'all':
      return { key: 'all', sinceMs: undefined };
    default:
      return { key: '7d', sinceMs: nowMs - 7 * 24 * hour };
  }
}

function clampWeight(weight?: number): number {
  if (typeof weight !== 'number' || !Number.isFinite(weight)) return 0.1;
  return Math.max(0, Math.min(1, weight));
}

function percentile(sorted: readonly number[], p: number): number {
  if (sorted.length === 0) return 0;
  if (sorted.length === 1) return sorted[0]!;
  const rank = Math.ceil((p / 100) * sorted.length) - 1;
  const idx = Math.max(0, Math.min(sorted.length - 1, rank));
  return sorted[idx]!;
}

function parsePruneDetail(detail?: string): {
  mode: 'discard' | 'extract' | 'mixed' | 'unspecified';
  discardItems: number;
  extractItems: number;
} {
  if (!detail) {
    return { mode: 'unspecified', discardItems: 0, extractItems: 0 };
  }
  const modeMatch = /(?:^|;)mode=(discard|extract|mixed)(?:;|$)/.exec(detail);
  const discardMatch = /(?:^|;)discard=(\d+)(?:;|$)/.exec(detail);
  const extractMatch = /(?:^|;)extract=(\d+)(?:;|$)/.exec(detail);
  if (!modeMatch) {
    return { mode: 'unspecified', discardItems: 0, extractItems: 0 };
  }
  return {
    mode: modeMatch[1] as 'discard' | 'extract' | 'mixed',
    discardItems: discardMatch ? Number(discardMatch[1]) : 0,
    extractItems: extractMatch ? Number(extractMatch[1]) : 0,
  };
}

interface LegacySavingPoint {
  createdAt: number;
  tokensSaved: number;
}

interface LegacyRange {
  startSeq: number;
  endSeq: number;
}

function mergeSeqRanges(ranges: readonly LegacyRange[]): LegacyRange[] {
  if (ranges.length <= 1) return ranges.map((r) => ({ ...r }));
  const sorted = [...ranges].sort((a, b) => a.startSeq - b.startSeq || a.endSeq - b.endSeq);
  const merged: LegacyRange[] = [{ ...sorted[0]! }];
  for (let i = 1; i < sorted.length; i++) {
    const cur = sorted[i]!;
    const last = merged[merged.length - 1]!;
    if (cur.startSeq <= last.endSeq + 1) {
      if (cur.endSeq > last.endSeq) last.endSeq = cur.endSeq;
    } else {
      merged.push({ ...cur });
    }
  }
  return merged;
}

function isRangeFullyCovered(merged: readonly LegacyRange[], startSeq: number, endSeq: number): boolean {
  for (const r of merged) {
    if (r.startSeq <= startSeq && r.endSeq >= endSeq) return true;
  }
  return false;
}

function isSeqCovered(merged: readonly LegacyRange[], seq: number): boolean {
  for (const r of merged) {
    if (seq >= r.startSeq && seq <= r.endSeq) return true;
  }
  return false;
}

function buildLegacySavingsTimeline(
  events: readonly LoomEvent[],
  observations: readonly ObservationMeta[],
  blocks: readonly BlockMeta[],
): LegacySavingPoint[] {
  const activeBlocks = blocks.filter((b) => b.active);

  // When neither observations nor active blocks exist, fall back to loom_events totals.
  if (observations.length === 0 && activeBlocks.length === 0) {
    const eventPoints: LegacySavingPoint[] = events
      .filter(
        (e) =>
          e.kind === 'tool_ctx_prune' ||
          e.kind === 'emergency_mask' ||
          e.kind === 'tool_ctx_fold',
      )
      .map((e) => ({
        createdAt: e.createdAt,
        tokensSaved: Math.max(0, e.tokensSaved ?? 0),
      }))
      .filter((p) => p.tokensSaved > 0);
    eventPoints.sort((a, b) => a.createdAt - b.createdAt);
    return eventPoints;
  }

  type TimelineItem =
    | { kind: 'obs'; createdAt: number; msgSeq: number; saved: number }
    | { kind: 'block'; createdAt: number; startSeq: number; endSeq: number; saved: number };

  const items: TimelineItem[] = [];
  for (const o of observations) {
    const saved = Math.max(0, o.originalTokens - o.stubTokens);
    if (saved > 0) {
      items.push({ kind: 'obs', createdAt: o.createdAt, msgSeq: o.msgSeq, saved });
    }
  }
  for (const b of activeBlocks) {
    const saved = Math.max(0, b.originalTokens - b.summaryTokens);
    if (saved > 0) {
      const startSeq = Math.min(b.startSeq, b.endSeq);
      const endSeq = Math.max(b.startSeq, b.endSeq);
      items.push({ kind: 'block', createdAt: b.createdAt, startSeq, endSeq, saved });
    }
  }

  // Chronological order; on equal timestamps, process observations before blocks so blocks cleanly subsume them.
  items.sort((a, b) => {
    if (a.createdAt !== b.createdAt) return a.createdAt - b.createdAt;
    if (a.kind !== b.kind) return a.kind === 'obs' ? -1 : 1;
    if (a.kind === 'obs' && b.kind === 'obs') return a.msgSeq - b.msgSeq;
    if (a.kind === 'block' && b.kind === 'block') return a.startSeq - b.startSeq || a.endSeq - b.endSeq;
    return 0;
  });

  const timeline: LegacySavingPoint[] = [];
  const countedObs: Array<{ msgSeq: number; saved: number; subsumed: boolean }> = [];
  const appliedBlocks: Array<{ startSeq: number; endSeq: number; effectiveSaved: number; subsumed: boolean }> = [];
  let mergedRanges: LegacyRange[] = [];

  for (const item of items) {
    if (item.kind === 'obs') {
      // Ignore observations whose msgSeq is already covered by an active block.
      if (isSeqCovered(mergedRanges, item.msgSeq)) continue;
      countedObs.push({ msgSeq: item.msgSeq, saved: item.saved, subsumed: false });
      timeline.push({ createdAt: item.createdAt, tokensSaved: item.saved });
      continue;
    }

    // Ignore blocks completely covered by previously applied active blocks.
    if (isRangeFullyCovered(mergedRanges, item.startSeq, item.endSeq)) {
      continue;
    }

    // Subtract previously counted observations whose msgSeq falls inside [startSeq, endSeq].
    let overlapObsSaved = 0;
    for (const obs of countedObs) {
      if (!obs.subsumed && obs.msgSeq >= item.startSeq && obs.msgSeq <= item.endSeq) {
        overlapObsSaved += obs.saved;
        obs.subsumed = true;
      }
    }

    // Subtract previously applied overlapping active blocks (without double-subtracting subsumed blocks).
    let overlapBlockSaved = 0;
    for (const prev of appliedBlocks) {
      if (prev.subsumed) continue;
      const ovStart = Math.max(prev.startSeq, item.startSeq);
      const ovEnd = Math.min(prev.endSeq, item.endSeq);
      if (ovStart > ovEnd) continue;
      if (prev.startSeq >= item.startSeq && prev.endSeq <= item.endSeq) {
        overlapBlockSaved += prev.effectiveSaved;
        prev.subsumed = true;
      } else {
        const prevLen = Math.max(1, prev.endSeq - prev.startSeq + 1);
        const ovLen = ovEnd - ovStart + 1;
        overlapBlockSaved += prev.effectiveSaved * (ovLen / prevLen);
      }
    }

    const totalOverlap = overlapObsSaved + overlapBlockSaved;
    const netDelta = Math.max(0, item.saved - totalOverlap);
    appliedBlocks.push({
      startSeq: item.startSeq,
      endSeq: item.endSeq,
      effectiveSaved: Math.max(item.saved, totalOverlap),
      subsumed: false,
    });
    mergedRanges = mergeSeqRanges([...mergedRanges, { startSeq: item.startSeq, endSeq: item.endSeq }]);

    if (netDelta > 0) {
      timeline.push({ createdAt: item.createdAt, tokensSaved: netDelta });
    }
  }

  return timeline;
}

function classifyRoiStatus(grossSaved: number, repayPenalty: number): SessionRoiStatus {
  if (grossSaved === 0 && repayPenalty === 0) return 'inactive';
  const net = grossSaved - repayPenalty;
  if (net > 0) return 'profitable';
  if (net < 0) return 'negative';
  return 'neutral';
}

function computePostMutationTurns(
  requestTimestamps: readonly number[],
  mutationTimestamps: readonly number[],
  fallbackMutationIndices: readonly number[],
): { sum: number; count: number } {
  if (requestTimestamps.length === 0) return { sum: 0, count: 0 };
  if (mutationTimestamps.length > 0) {
    let sum = 0;
    let count = 0;
    for (const mTs of mutationTimestamps) {
      let after = 0;
      for (const rTs of requestTimestamps) {
        if (rTs > mTs) after++;
      }
      sum += after;
      count++;
    }
    return { sum, count };
  }
  if (fallbackMutationIndices.length > 0) {
    let sum = 0;
    let count = 0;
    for (const idx of fallbackMutationIndices) {
      const after = Math.max(0, requestTimestamps.length - 1 - idx);
      sum += after;
      count++;
    }
    return { sum, count };
  }
  return { sum: 0, count: 0 };
}

function roundUsd(v: number): number {
  return Number(v.toFixed(6));
}

function formatLocalDate(tsMs: number): string {
  const d = new Date(tsMs);
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, '0');
  const day = String(d.getDate()).padStart(2, '0');
  return `${y}-${m}-${day}`;
}

function groupSessionRows(
  rows: readonly MetricsSessionRow[],
  field: 'model' | 'agent',
  usdToCny: number,
): MetricsGroupRow[] {
  const map = new Map<
    string,
    {
      sessionCount: number;
      totalRequests: number;
      totalInput: number;
      totalCached: number;
      warmInput: number;
      warmCached: number;
      warmRequests: number;
      hitRequests: number;
      coldStartCount: number;
      coldStartTokens: number;
      proactiveRepayCount: number;
      proactiveRepayTokens: number;
      upstreamMissCount: number;
      upstreamRepayTokens: number;
      grossSaved: number;
      repayPenalty: number;
      netSaved: number;
      actualEquiv: number;
      baselineEquiv: number;
      redundantReread: number;
      hostSummary: number;
      nudges: number;
      harvested: number;
      watermarkSum: number;
      watermarkCount: number;
      peakWatermark: number;
      profitable: number;
      negative: number;
      pricedSessions: number;
      unpricedSessions: number;
      normalizedModel?: string;
      pricingSource?: ModelPricing['source'];
      priceLabel?: string;
      effectiveCacheReadWeight?: number;
      actualInputUsd: number;
      actualOutputUsd: number;
      actualTotalUsd: number;
      baselineInputUsd: number;
      baselineTotalUsd: number;
      grossSavedUsd: number;
      tierAvoidanceUsd: number;
      repayPenaltyUsd: number;
      netSavedUsd: number;
    }
  >();

  for (const r of rows) {
    const key = (field === 'model' ? r.model : r.agent) || 'unknown';
    let acc = map.get(key);
    if (!acc) {
      acc = {
        sessionCount: 0,
        totalRequests: 0,
        totalInput: 0,
        totalCached: 0,
        warmInput: 0,
        warmCached: 0,
        warmRequests: 0,
        hitRequests: 0,
        coldStartCount: 0,
        coldStartTokens: 0,
        proactiveRepayCount: 0,
        proactiveRepayTokens: 0,
        upstreamMissCount: 0,
        upstreamRepayTokens: 0,
        grossSaved: 0,
        repayPenalty: 0,
        netSaved: 0,
        actualEquiv: 0,
        baselineEquiv: 0,
        redundantReread: 0,
        hostSummary: 0,
        nudges: 0,
        harvested: 0,
        watermarkSum: 0,
        watermarkCount: 0,
        peakWatermark: 0,
        profitable: 0,
        negative: 0,
        pricedSessions: 0,
        unpricedSessions: 0,
        normalizedModel: r.normalizedModel,
        pricingSource: r.pricingSource,
        priceLabel: r.priceLabel,
        effectiveCacheReadWeight: r.priced ? r.effectiveCacheReadWeight : undefined,
        actualInputUsd: 0,
        actualOutputUsd: 0,
        actualTotalUsd: 0,
        baselineInputUsd: 0,
        baselineTotalUsd: 0,
        grossSavedUsd: 0,
        tierAvoidanceUsd: 0,
        repayPenaltyUsd: 0,
        netSavedUsd: 0,
      };
      map.set(key, acc);
    }
    acc.sessionCount++;
    acc.totalRequests += r.totalRequests;
    acc.totalInput += r.totalInputTokens;
    acc.totalCached += r.totalCachedTokens;
    acc.warmInput += r.warmInputTokens;
    acc.warmCached += r.warmCachedTokens;
    acc.warmRequests += r.warmRequestCount;
    acc.hitRequests += r.hitRequestCount;
    acc.coldStartCount += r.coldStartCount;
    acc.coldStartTokens += r.coldStartTokens;
    acc.proactiveRepayCount += r.proactiveRepayCount;
    acc.proactiveRepayTokens += r.proactiveRepayTokens;
    acc.upstreamMissCount += r.upstreamMissCount;
    acc.upstreamRepayTokens += r.upstreamRepayTokens;
    acc.grossSaved += r.grossSavedEquivTokens;
    acc.repayPenalty += r.repayPenaltyEquivTokens;
    acc.netSaved += r.netSavedEquivTokens;
    acc.actualEquiv += r.actualEquivInputTokens;
    acc.baselineEquiv += r.baselineEquivInputTokens;
    acc.redundantReread += r.redundantRereadCount;
    acc.hostSummary += r.hostSummaryCount;
    acc.nudges += r.nudgesInjected;
    acc.harvested += r.harvestedNudges;
    if (r.avgWatermarkRatio > 0) {
      acc.watermarkSum += r.avgWatermarkRatio * Math.max(1, r.totalRequests);
      acc.watermarkCount += Math.max(1, r.totalRequests);
    }
    if (r.peakWatermarkRatio > acc.peakWatermark) {
      acc.peakWatermark = r.peakWatermarkRatio;
    }
    if (r.roiStatus === 'profitable') acc.profitable++;
    else if (r.roiStatus === 'negative') acc.negative++;
    if (r.priced) {
      acc.pricedSessions++;
      acc.actualInputUsd += r.actualInputUsd;
      acc.actualOutputUsd += r.actualOutputUsd;
      acc.actualTotalUsd += r.actualTotalUsd;
      acc.baselineInputUsd += r.baselineInputUsd;
      acc.baselineTotalUsd += r.baselineTotalUsd;
      acc.grossSavedUsd += r.grossSavedUsd;
      acc.tierAvoidanceUsd += r.tierAvoidanceUsd;
      acc.repayPenaltyUsd += r.repayPenaltyUsd;
      acc.netSavedUsd += r.netSavedUsd;
      if (!acc.priceLabel && r.priceLabel) acc.priceLabel = r.priceLabel;
      if (!acc.normalizedModel && r.normalizedModel) acc.normalizedModel = r.normalizedModel;
      if (!acc.pricingSource && r.pricingSource) acc.pricingSource = r.pricingSource;
      if (acc.effectiveCacheReadWeight === undefined) acc.effectiveCacheReadWeight = r.effectiveCacheReadWeight;
    } else {
      acc.unpricedSessions++;
    }
  }

  return [...map.entries()]
    .map(([key, a]) => {
      const hitDenom = a.totalInput + a.totalCached;
      const warmDenom = a.warmInput + a.warmCached;
      return {
        key,
        sessionCount: a.sessionCount,
        totalRequests: a.totalRequests,
        totalInputTokens: a.totalInput,
        totalCachedTokens: a.totalCached,
        warmInputTokens: a.warmInput,
        warmCachedTokens: a.warmCached,
        hitRate: hitDenom > 0 ? a.totalCached / hitDenom : 0,
        warmCacheHitRate: warmDenom > 0 ? a.warmCached / warmDenom : 0,
        cacheHitRequestRate: a.warmRequests > 0 ? a.hitRequests / a.warmRequests : 0,
        warmRequestCount: a.warmRequests,
        hitRequestCount: a.hitRequests,
        coldStartCount: a.coldStartCount,
        coldStartTokens: a.coldStartTokens,
        proactiveRepayCount: a.proactiveRepayCount,
        proactiveRepayTokens: a.proactiveRepayTokens,
        upstreamMissCount: a.upstreamMissCount,
        upstreamRepayTokens: a.upstreamRepayTokens,
        grossSavedEquivTokens: Math.round(a.grossSaved),
        repayPenaltyEquivTokens: Math.round(a.repayPenalty),
        netSavedEquivTokens: Math.round(a.netSaved),
        actualEquivInputTokens: Math.round(a.actualEquiv),
        baselineEquivInputTokens: Math.round(a.baselineEquiv),
        netSavingsRate: a.baselineEquiv > 0 ? a.netSaved / a.baselineEquiv : 0,
        redundantRereadCount: a.redundantReread,
        hostSummaryCount: a.hostSummary,
        nudgesInjected: a.nudges,
        harvestedNudges: a.harvested,
        harvestRate: a.nudges > 0 ? a.harvested / a.nudges : 0,
        peakWatermarkRatio: a.peakWatermark,
        avgWatermarkRatio: a.watermarkCount > 0 ? a.watermarkSum / a.watermarkCount : 0,
        profitableSessions: a.profitable,
        negativeRoiSessions: a.negative,
        priced: a.pricedSessions > 0,
        pricedSessions: a.pricedSessions,
        unpricedSessions: a.unpricedSessions,
        normalizedModel: a.normalizedModel,
        pricingSource: a.pricingSource,
        priceLabel: a.priceLabel,
        effectiveCacheReadWeight: a.effectiveCacheReadWeight,
        actualInputUsd: roundUsd(a.actualInputUsd),
        actualOutputUsd: roundUsd(a.actualOutputUsd),
        actualTotalUsd: roundUsd(a.actualTotalUsd),
        baselineInputUsd: roundUsd(a.baselineInputUsd),
        baselineTotalUsd: roundUsd(a.baselineTotalUsd),
        grossSavedUsd: roundUsd(a.grossSavedUsd),
        tierAvoidanceUsd: roundUsd(a.tierAvoidanceUsd),
        repayPenaltyUsd: roundUsd(a.repayPenaltyUsd),
        netSavedUsd: roundUsd(a.netSavedUsd),
        netSavedCny: roundUsd(a.netSavedUsd * usdToCny),
        actualTotalCny: roundUsd(a.actualTotalUsd * usdToCny),
        netCostSavingsRate: a.baselineTotalUsd > 0 ? a.netSavedUsd / a.baselineTotalUsd : 0,
        netInputCostSavingsRate: a.baselineInputUsd > 0 ? a.netSavedUsd / a.baselineInputUsd : 0,
      };
    })
    .sort(
      (a, b) =>
        b.actualTotalUsd - a.actualTotalUsd ||
        b.actualEquivInputTokens - a.actualEquivInputTokens ||
        b.totalRequests - a.totalRequests,
    );
}

function groupBySessionId<T extends { sessionId: string }>(items: readonly T[]): Map<string, T[]> {
  const map = new Map<string, T[]>();
  for (const item of items) {
    let arr = map.get(item.sessionId);
    if (!arr) {
      arr = [];
      map.set(item.sessionId, arr);
    }
    arr.push(item);
  }
  return map;
}

function parseRestoreDetail(detail?: string): {
  refId?: string;
  classification?: 'rescued' | 'in_window';
  spanTokens: number;
  recalledChars: number;
  recalledTokens: number;
  origTokens: number;
  windowTokens: number;
} {
  if (!detail) {
    return { spanTokens: 0, recalledChars: 0, recalledTokens: 0, origTokens: 0, windowTokens: 0 };
  }
  const idMatch = /(?:^|;)id=((?:obs|blk)_[a-zA-Z0-9_-]+)/.exec(detail) ?? /^((?:obs|blk)_[a-zA-Z0-9_-]+)/.exec(detail);
  const classMatch = /(?:^|;)class=(rescued|in_window)(?:;|$)/.exec(detail);
  const spanMatch = /(?:^|;)span=(\d+)(?:;|$)/.exec(detail);
  const charsMatch = /(?:^|;)chars=(\d+)(?:;|$)/.exec(detail);
  const tokensMatch = /(?:^|;)tokens=(\d+)(?:;|$)/.exec(detail);
  const origMatch = /(?:^|;)orig=(\d+)(?:;|$)/.exec(detail);
  const winMatch = /(?:^|;)win=(\d+)(?:;|$)/.exec(detail);
  return {
    refId: idMatch?.[1],
    classification: classMatch ? (classMatch[1] as 'rescued' | 'in_window') : undefined,
    spanTokens: spanMatch ? Number(spanMatch[1]) : 0,
    recalledChars: charsMatch ? Number(charsMatch[1]) : 0,
    recalledTokens: tokensMatch ? Number(tokensMatch[1]) : 0,
    origTokens: origMatch ? Number(origMatch[1]) : 0,
    windowTokens: winMatch ? Number(winMatch[1]) : 0,
  };
}

function clampRatio(val: number | undefined, fallback: number): number {
  if (typeof val !== 'number' || !Number.isFinite(val)) return fallback;
  return Math.max(0.05, Math.min(1, val));
}

export function computeMetricsReport(store: LoomStore, options: MetricsReportOptions = {}): MetricsReport {
  const nowMs = options.nowMs ?? Date.now();
  const parsedWindow = parseSinceWindow(options.since, nowMs);
  const sinceMs = options.sinceMs !== undefined ? options.sinceMs : parsedWindow.sinceMs;
  const untilMs = options.untilMs ?? nowMs;
  const windowKey: MetricsWindowKey = options.since ?? (sinceMs === undefined ? 'all' : parsedWindow.key);
  const hasExplicitWeight = options.cachedInputWeight !== undefined;
  const weight = clampWeight(options.cachedInputWeight);
  const currency: CurrencyDisplay = options.currency ?? 'both';
  const nativeCompactionRatio = clampRatio(options.nativeCompactionRatio, 0.80);
  const nativeCompactionTailRatio = clampRatio(options.nativeCompactionTailRatio, 0.25);
  const pricingCatalog = createPricingCatalog({
    pricingFile: options.pricingFile,
    localCatalogPath: options.localCatalogPath,
    localFxPath: options.localFxPath,
    fxRate: options.fxRate,
  });
  const usdToCny = pricingCatalog.fx.usdToCny;

  const filter = {
    sessionId: options.sessionId,
    sinceMs,
    untilMs,
  };

  const sessionMetaById = new Map<string, SessionRecord>();
  for (const s of store.listSessions()) {
    sessionMetaById.set(s.sessionId, s);
  }

  const turnMetrics = store.listTurnMetrics(filter);
  const cacheEvents = store.listCacheEvents(filter);
  const loomEvents = store.listLoomEvents(filter);
  const observations = store.listAllObservationMetas(filter);
  const blocks = store.listAllBlocksMeta(filter);

  const turnBySession = groupBySessionId(turnMetrics);
  const cacheBySession = groupBySessionId(cacheEvents);
  const eventsBySession = groupBySessionId(loomEvents);
  const obsBySession = groupBySessionId(observations);
  const blocksBySession = groupBySessionId(blocks);

  const sessionIds = new Set<string>();
  for (const sid of turnBySession.keys()) sessionIds.add(sid);
  for (const sid of cacheBySession.keys()) sessionIds.add(sid);
  for (const sid of eventsBySession.keys()) sessionIds.add(sid);
  for (const sid of obsBySession.keys()) sessionIds.add(sid);
  for (const sid of blocksBySession.keys()) sessionIds.add(sid);

  let exactSessions = 0;
  let legacySessions = 0;

  // Global accumulators
  let totalRequests = 0;
  let totalInputTokens = 0;
  let totalCachedTokens = 0;
  let totalOutputTokens = 0;
  let totalWarmInputTokens = 0;
  let totalWarmCachedTokens = 0;
  let totalWarmRequestCount = 0;
  let totalHitRequestCount = 0;
  let totalColdStartCount = 0;
  let totalColdStartTokens = 0;
  let totalProactiveRepayCount = 0;
  let rawSavedTokens = 0;
  let grossSavedEquiv = 0;
  let epochMaskRepayTokens = 0;
  let foldRepayTokens = 0;
  let repayPenaltyEquiv = 0;
  let actualEquivInput = 0;
  let baselineEquivInput = 0;
  let upstreamMissCount = 0;
  let upstreamRepayTokens = 0;
  let profitableSessions = 0;
  let negativeRoiSessions = 0;
  let neutralSessions = 0;
  let inactiveSessions = 0;

  interface DailyAccumulator {
    date: string;
    requests: number;
    sessions: Set<string>;
    inputTokens: number;
    cachedTokens: number;
    warmRequests: number;
    hitRequests: number;
    warmInputTokens: number;
    warmCachedTokens: number;
    actualTotalUsd: number;
    netSavedUsd: number;
    repayPenaltyUsd: number;
    rescuedRecallCount: number;
    redundantRereadCount: number;
  }
  const dailyMap = new Map<string, DailyAccumulator>();
  const ensureDay = (tsMs: number): DailyAccumulator => {
    const date = formatLocalDate(tsMs);
    let d = dailyMap.get(date);
    if (!d) {
      d = {
        date,
        requests: 0,
        sessions: new Set<string>(),
        inputTokens: 0,
        cachedTokens: 0,
        warmRequests: 0,
        hitRequests: 0,
        warmInputTokens: 0,
        warmCachedTokens: 0,
        actualTotalUsd: 0,
        netSavedUsd: 0,
        repayPenaltyUsd: 0,
        rescuedRecallCount: 0,
        redundantRereadCount: 0,
      };
      dailyMap.set(date, d);
    }
    return d;
  };

  // Real-money cost accumulators (USD)
  let pricedSessions = 0;
  let unpricedSessions = 0;
  let totalActualInputUsd = 0;
  let totalActualOutputUsd = 0;
  let totalActualTotalUsd = 0;
  let totalBaselineInputUsd = 0;
  let totalBaselineTotalUsd = 0;
  let totalGrossSavedUsd = 0;
  let totalTierAvoidanceUsd = 0;
  let totalRepayPenaltyUsd = 0;
  let anyAutoCacheWeightUsed = false;

  // Memory accumulators
  let redundantRereadCount = 0;
  let hostSummaryCount = 0;
  let searchCalls = 0;
  let searchHits = 0;
  let restoreCalls = 0;
  let restoreSuccessCalls = 0;
  let emergencyMaskCount = 0;
  let postMutationTurnsSum = 0;
  let mutationCountWithFollowup = 0;
  let inWindowRecallCount = 0;
  let rescuedRecallCount = 0;
  let rescuedRecallChars = 0;
  let rescuedRecallTokens = 0;
  let recallSpanSum = 0;
  let recallSpanSamples = 0;
  let maxRecallSpanTokens = 0;
  let estimatedNativeCompactionsAvoided = 0;

  // Agency accumulators
  let nudgesInjected = 0;
  let harvestedNudges = 0;
  let harvestLagSum = 0;
  let harvestLagSamples = 0;
  let pruneCalls = 0;
  let pruneTokensSaved = 0;
  let pruneDiscardCalls = 0;
  let pruneExtractCalls = 0;
  let pruneMixedCalls = 0;
  let pruneUnspecifiedCalls = 0;
  let pruneDiscardItems = 0;
  let pruneExtractItems = 0;
  let foldCalls = 0;
  let foldTokensSaved = 0;
  let emergencyTokensSaved = 0;
  let firstTimeOffloadCount = 0;
  let firstTimeOffloadTokensSaved = 0;
  let statusCalls = 0;
  let statusDetourCount = 0;
  let directCleanupCount = 0;

  // Reliability accumulators
  const materializeMsValues: number[] = [];
  let synthesizedToolResults = 0;
  let droppedOrphanToolResults = 0;
  let retryCount = 0;
  let watermarkSum = 0;
  let watermarkSamples = 0;
  let peakWatermarkRatio = 0;

  const sessionRows: MetricsSessionRow[] = [];

  for (const sid of sessionIds) {
    const meta = sessionMetaById.get(sid);
    const sTurns = turnBySession.get(sid) ?? [];
    const sCache = cacheBySession.get(sid) ?? [];
    const sEvents = eventsBySession.get(sid) ?? [];
    const sObs = obsBySession.get(sid) ?? [];
    const sBlocks = blocksBySession.get(sid) ?? [];

    const hasExactTurns = sTurns.length > 0;
    if (hasExactTurns) exactSessions++;
    else legacySessions++;

    let sRequests = 0;
    let sInput = 0;
    let sCached = 0;
    let sOutput = 0;
    let sWarmInput = 0;
    let sWarmCached = 0;
    let sWarmRequests = 0;
    let sHitRequests = 0;
    let sColdStartCount = 0;
    let sColdStartTokens = 0;
    let sProactiveRepayCount = 0;
    const sWarmRecentSamples: Array<{ input: number; cached: number }> = [];
    let sRawSaved = 0;
    let sGrossSaved = 0;
    let sEpochRepay = 0;
    let sFoldRepay = 0;
    let sRepayPenalty = 0;
    let sActualEquiv = 0;
    let sUpstreamMiss = 0;
    let sUpstreamRepay = 0;
    let sWatermarkSum = 0;
    let sWatermarkSamples = 0;
    let sPeakWatermark = 0;
    let sHostSummariesFromTurns = 0;
    let sRereadsFromTurns = 0;
    const sRereadsByDayFromTurns = new Map<string, number>();
    const sRereadsByDayFromEvents = new Map<string, number>();
    let sPeakOriginalTokens = 0;
    let sContextWindowTokens = 0;
    let sUpdatedAt = meta?.updatedAt ?? 0;
    let sAgent = meta?.agent ?? 'unknown';
    let sModel = meta?.model ?? 'unknown';
    let sActualInputUsd = 0;
    let sActualOutputUsd = 0;
    let sActualTotalUsd = 0;
    let sGrossSavedUsd = 0;
    let sTierAvoidanceUsd = 0;
    let sRepayPenaltyUsd = 0;
    let sPricedTurns = 0;
    let sLastResolvedPrice = pricingCatalog.resolve(sModel);
    const requestTimestamps: number[] = [];
    const fallbackMutationIndices: number[] = [];

    if (hasExactTurns) {
      for (let i = 0; i < sTurns.length; i++) {
        const t = sTurns[i]!;
        if (t.agent && sAgent === 'unknown') sAgent = t.agent;
        if (t.model && sModel === 'unknown') sModel = t.model;
        if (t.createdAt > sUpdatedAt) sUpdatedAt = t.createdAt;
        requestTimestamps.push(t.createdAt);

        const turnModel = t.model && t.model !== 'unknown' ? t.model : sModel;
        const resolved = pricingCatalog.resolve(turnModel);
        if (resolved) sLastResolvedPrice = resolved;
        const turnWeight = hasExplicitWeight
          ? weight
          : resolved
            ? resolved.effectiveCacheReadWeight
            : weight;
        if (!hasExplicitWeight && resolved) anyAutoCacheWeightUsed = true;

        sRequests++;
        sInput += t.inputTokens;
        sCached += t.cachedTokens;
        sOutput += t.outputTokens;
        sRawSaved += t.savedTokens;
        sActualEquiv += t.inputTokens + t.cachedTokens * turnWeight;

        const isColdStart = t.requestSeq === 1 || t.mutationReason === 'cold_start';
        if (t.savedTokens > 0) {
          sGrossSaved += t.savedTokens * (isColdStart ? 1.0 : turnWeight);
        }

        let isProactiveRepay = false;
        if (t.mutationReason === 'epoch_mask_repay') {
          sEpochRepay += t.repayTokens;
          sRepayPenalty += t.repayTokens * (1 - turnWeight);
          fallbackMutationIndices.push(i);
          isProactiveRepay = true;
        } else if (t.mutationReason === 'fold_repay') {
          sFoldRepay += t.repayTokens;
          sRepayPenalty += t.repayTokens * (1 - turnWeight);
          fallbackMutationIndices.push(i);
          isProactiveRepay = true;
        } else if (t.mutationReason === 'upstream_ttl_or_rewrite') {
          sUpstreamMiss++;
          sUpstreamRepay += t.repayTokens;
        } else if (t.prefixMutated && t.repayTokens > 0) {
          sEpochRepay += t.repayTokens;
          sRepayPenalty += t.repayTokens * (1 - turnWeight);
          fallbackMutationIndices.push(i);
          isProactiveRepay = true;
        }

        if (isColdStart) {
          sColdStartCount++;
          sColdStartTokens += t.inputTokens;
        } else {
          sWarmRequests++;
          sWarmInput += t.inputTokens;
          sWarmCached += t.cachedTokens;
          sWarmRecentSamples.push({ input: t.inputTokens, cached: t.cachedTokens });
          if (isProactiveRepay) {
            sProactiveRepayCount++;
          } else if (t.cachedTokens > 0 && t.mutationReason !== 'upstream_ttl_or_rewrite') {
            sHitRequests++;
          }
        }

        let reqActualUsd = 0;
        let reqGrossUsd = 0;
        let reqTierUsd = 0;
        let reqRepayUsd = 0;
        if (resolved) {
          sPricedTurns++;
          const actualPrompt = t.inputTokens + t.cachedTokens;
          const baselinePrompt = actualPrompt + Math.max(0, t.savedTokens);
          const actualTier = selectPriceTier(resolved.pricing, actualPrompt);
          const baselineTier = selectPriceTier(resolved.pricing, baselinePrompt);

          const tInUsd = (t.inputTokens * actualTier.input + t.cachedTokens * actualTier.cacheRead) / 1e6;
          const tOutUsd = (t.outputTokens * actualTier.output) / 1e6;
          reqActualUsd = tInUsd + tOutUsd;
          sActualInputUsd += tInUsd;
          sActualOutputUsd += tOutUsd;
          sActualTotalUsd += reqActualUsd;

          if (t.savedTokens > 0) {
            reqGrossUsd = (t.savedTokens * (isColdStart ? baselineTier.input : baselineTier.cacheRead)) / 1e6;
            sGrossSavedUsd += reqGrossUsd;
            const tierDiffUsd =
              (t.inputTokens * (baselineTier.input - actualTier.input) +
                t.cachedTokens * (baselineTier.cacheRead - actualTier.cacheRead) +
                t.outputTokens * (baselineTier.output - actualTier.output)) /
              1e6;
            if (tierDiffUsd > 0) {
              reqTierUsd = tierDiffUsd;
              sTierAvoidanceUsd += tierDiffUsd;
            }
          }

          if (isProactiveRepay && t.repayTokens > 0) {
            reqRepayUsd = (t.repayTokens * Math.max(0, actualTier.input - actualTier.cacheRead)) / 1e6;
            sRepayPenaltyUsd += reqRepayUsd;
          }
        }

        const dayAcc = ensureDay(t.createdAt);
        dayAcc.requests++;
        dayAcc.sessions.add(sid);
        dayAcc.inputTokens += t.inputTokens;
        dayAcc.cachedTokens += t.cachedTokens;
        if (!isColdStart) {
          dayAcc.warmRequests++;
          dayAcc.warmInputTokens += t.inputTokens;
          dayAcc.warmCachedTokens += t.cachedTokens;
          if (!isProactiveRepay && t.cachedTokens > 0 && t.mutationReason !== 'upstream_ttl_or_rewrite') {
            dayAcc.hitRequests++;
          }
        }
        dayAcc.actualTotalUsd += reqActualUsd;
        dayAcc.netSavedUsd += reqGrossUsd + reqTierUsd - reqRepayUsd;
        dayAcc.repayPenaltyUsd += reqRepayUsd;

        materializeMsValues.push(t.materializeMs);
        synthesizedToolResults += t.synthesizedToolResults;
        droppedOrphanToolResults += t.droppedOrphanToolResults;
        retryCount += t.retryCount;
        sHostSummariesFromTurns += t.hostSummaryCount;
        sRereadsFromTurns += t.redundantRereadCount;
        if (t.redundantRereadCount > 0) {
          const dk = formatLocalDate(t.createdAt);
          sRereadsByDayFromTurns.set(dk, (sRereadsByDayFromTurns.get(dk) ?? 0) + t.redundantRereadCount);
        }

        if (t.watermarkRatio > 0) {
          sWatermarkSum += t.watermarkRatio;
          sWatermarkSamples++;
          if (t.watermarkRatio > sPeakWatermark) sPeakWatermark = t.watermarkRatio;
        }
        if (t.originalTokens > sPeakOriginalTokens) sPeakOriginalTokens = t.originalTokens;
        if (t.contextWindowTokens && t.contextWindowTokens > sContextWindowTokens) {
          sContextWindowTokens = t.contextWindowTokens;
        }
      }
    } else if (sCache.length > 0) {
      const savingsTimeline = buildLegacySavingsTimeline(sEvents, sObs, sBlocks);
      const resolved = pricingCatalog.resolve(sModel);
      if (resolved) sLastResolvedPrice = resolved;
      const turnWeight = hasExplicitWeight
        ? weight
        : resolved
          ? resolved.effectiveCacheReadWeight
          : weight;
      if (!hasExplicitWeight && resolved) anyAutoCacheWeightUsed = true;

      let saveIdx = 0;
      let runningSaved = 0;
      for (let i = 0; i < sCache.length; i++) {
        const ce = sCache[i]!;
        if (ce.createdAt > sUpdatedAt) sUpdatedAt = ce.createdAt;
        requestTimestamps.push(ce.createdAt);

        while (saveIdx < savingsTimeline.length && savingsTimeline[saveIdx]!.createdAt <= ce.createdAt) {
          runningSaved += savingsTimeline[saveIdx]!.tokensSaved;
          saveIdx++;
        }

        sRequests++;
        sInput += ce.inputTokens;
        sCached += ce.cachedTokens;
        sOutput += ce.outputTokens;
        sRawSaved += runningSaved;
        sActualEquiv += ce.inputTokens + ce.cachedTokens * turnWeight;

        const isColdStart = ce.requestSeq === 1 || ce.missReason === 'cold_start';
        if (runningSaved > 0) {
          sGrossSaved += runningSaved * (isColdStart ? 1.0 : turnWeight);
        }

        let isProactiveRepay = false;
        if (ce.missReason === 'epoch_mask_repay') {
          sEpochRepay += ce.repayTokens;
          sRepayPenalty += ce.repayTokens * (1 - turnWeight);
          fallbackMutationIndices.push(i);
          isProactiveRepay = true;
        } else if (ce.missReason === 'fold_repay') {
          sFoldRepay += ce.repayTokens;
          sRepayPenalty += ce.repayTokens * (1 - turnWeight);
          fallbackMutationIndices.push(i);
          isProactiveRepay = true;
        } else if (ce.missReason === 'upstream_ttl_or_rewrite') {
          sUpstreamMiss++;
          sUpstreamRepay += ce.repayTokens;
        }

        if (isColdStart) {
          sColdStartCount++;
          sColdStartTokens += ce.inputTokens;
        } else {
          sWarmRequests++;
          sWarmInput += ce.inputTokens;
          sWarmCached += ce.cachedTokens;
          sWarmRecentSamples.push({ input: ce.inputTokens, cached: ce.cachedTokens });
          if (isProactiveRepay) {
            sProactiveRepayCount++;
          } else if (ce.cachedTokens > 0 && ce.missReason !== 'upstream_ttl_or_rewrite') {
            sHitRequests++;
          }
        }

        let reqActualUsd = 0;
        let reqGrossUsd = 0;
        let reqTierUsd = 0;
        let reqRepayUsd = 0;
        if (resolved) {
          sPricedTurns++;
          const actualPrompt = ce.inputTokens + ce.cachedTokens;
          const baselinePrompt = actualPrompt + Math.max(0, runningSaved);
          const actualTier = selectPriceTier(resolved.pricing, actualPrompt);
          const baselineTier = selectPriceTier(resolved.pricing, baselinePrompt);

          const tInUsd = (ce.inputTokens * actualTier.input + ce.cachedTokens * actualTier.cacheRead) / 1e6;
          const tOutUsd = (ce.outputTokens * actualTier.output) / 1e6;
          reqActualUsd = tInUsd + tOutUsd;
          sActualInputUsd += tInUsd;
          sActualOutputUsd += tOutUsd;
          sActualTotalUsd += reqActualUsd;

          if (runningSaved > 0) {
            reqGrossUsd = (runningSaved * (isColdStart ? baselineTier.input : baselineTier.cacheRead)) / 1e6;
            sGrossSavedUsd += reqGrossUsd;
            const tierDiffUsd =
              (ce.inputTokens * (baselineTier.input - actualTier.input) +
                ce.cachedTokens * (baselineTier.cacheRead - actualTier.cacheRead) +
                ce.outputTokens * (baselineTier.output - actualTier.output)) /
              1e6;
            if (tierDiffUsd > 0) {
              reqTierUsd = tierDiffUsd;
              sTierAvoidanceUsd += tierDiffUsd;
            }
          }

          if (isProactiveRepay && ce.repayTokens > 0) {
            reqRepayUsd = (ce.repayTokens * Math.max(0, actualTier.input - actualTier.cacheRead)) / 1e6;
            sRepayPenaltyUsd += reqRepayUsd;
          }
        }

        const dayAcc = ensureDay(ce.createdAt);
        dayAcc.requests++;
        dayAcc.sessions.add(sid);
        dayAcc.inputTokens += ce.inputTokens;
        dayAcc.cachedTokens += ce.cachedTokens;
        if (!isColdStart) {
          dayAcc.warmRequests++;
          dayAcc.warmInputTokens += ce.inputTokens;
          dayAcc.warmCachedTokens += ce.cachedTokens;
          if (!isProactiveRepay && ce.cachedTokens > 0 && ce.missReason !== 'upstream_ttl_or_rewrite') {
            dayAcc.hitRequests++;
          }
        }
        dayAcc.actualTotalUsd += reqActualUsd;
        dayAcc.netSavedUsd += reqGrossUsd + reqTierUsd - reqRepayUsd;
        dayAcc.repayPenaltyUsd += reqRepayUsd;
      }
    }

    // Loom events for this session (agency + memory signals)
    let sNudges = 0;
    let sHarvested = 0;
    let sRestoreSuccess = 0;
    let sInWindowRecalls = 0;
    let sRescuedRecalls = 0;
    let sRescuedRecallChars = 0;
    let sRescuedRecallTokens = 0;
    let sMaxRecallSpan = 0;
    let sRereadsFromEvents = 0;
    let sHostSummariesFromEvents = 0;
    let sEmergencyMasks = 0;
    const mutationEventTimestamps: number[] = [];

    const hostSummaryEventTimes = sEvents
      .filter((e) => e.kind === 'host_summary_detected')
      .map((e) => e.createdAt);
    const obsCreatedById = new Map<string, number>();
    for (const o of sObs) obsCreatedById.set(o.obsId, o.createdAt);
    const blockCreatedById = new Map<string, number>();
    for (const b of sBlocks) blockCreatedById.set(b.blockId, b.createdAt);

    let pendingNudgeTs: number | undefined;
    let sawStatusBeforeCleanup = false;

    for (const ev of sEvents) {
      if (ev.createdAt > sUpdatedAt) sUpdatedAt = ev.createdAt;
      const saved = Math.max(0, ev.tokensSaved ?? 0);
      const affected = Math.max(0, ev.itemsAffected ?? 0);

      switch (ev.kind) {
        case 'nudge_injected':
          sNudges++;
          pendingNudgeTs = ev.createdAt;
          sawStatusBeforeCleanup = false;
          break;
        case 'tool_ctx_status':
          statusCalls++;
          sawStatusBeforeCleanup = true;
          break;
        case 'tool_ctx_prune': {
          pruneCalls++;
          pruneTokensSaved += saved;
          const parsed = parsePruneDetail(ev.detail);
          if (parsed.mode === 'discard') pruneDiscardCalls++;
          else if (parsed.mode === 'extract') pruneExtractCalls++;
          else if (parsed.mode === 'mixed') pruneMixedCalls++;
          else pruneUnspecifiedCalls++;
          pruneDiscardItems += parsed.discardItems;
          pruneExtractItems += parsed.extractItems;

          if (affected > 0) {
            mutationEventTimestamps.push(ev.createdAt);
            if (sawStatusBeforeCleanup) statusDetourCount++;
            else directCleanupCount++;
            sawStatusBeforeCleanup = false;

            if (pendingNudgeTs !== undefined) {
              sHarvested++;
              const lag = requestTimestamps.filter((ts) => ts > pendingNudgeTs! && ts <= ev.createdAt).length;
              harvestLagSum += lag;
              harvestLagSamples++;
              pendingNudgeTs = undefined;
            }
          }
          break;
        }
        case 'tool_ctx_fold':
          foldCalls++;
          foldTokensSaved += saved;
          if (affected > 0) {
            mutationEventTimestamps.push(ev.createdAt);
            if (sawStatusBeforeCleanup) statusDetourCount++;
            else directCleanupCount++;
            sawStatusBeforeCleanup = false;

            if (pendingNudgeTs !== undefined) {
              sHarvested++;
              const lag = requestTimestamps.filter((ts) => ts > pendingNudgeTs! && ts <= ev.createdAt).length;
              harvestLagSum += lag;
              harvestLagSamples++;
              pendingNudgeTs = undefined;
            }
          }
          break;
        case 'tool_ctx_search':
          searchCalls++;
          if (affected > 0) searchHits++;
          break;
        case 'tool_ctx_restore': {
          restoreCalls++;
          if (affected > 0) {
            restoreSuccessCalls++;
            sRestoreSuccess++;
            const parsed = parseRestoreDetail(ev.detail);
            let cls = parsed.classification;
            if (!cls && parsed.refId) {
              const archivedAt =
                obsCreatedById.get(parsed.refId) ?? blockCreatedById.get(parsed.refId);
              if (
                archivedAt !== undefined &&
                hostSummaryEventTimes.some((ts) => ts >= archivedAt && ts <= ev.createdAt)
              ) {
                cls = 'rescued';
              } else {
                cls = 'in_window';
              }
            } else if (!cls) {
              cls = 'in_window';
            }

            if (parsed.spanTokens > 0) {
              recallSpanSum += parsed.spanTokens;
              recallSpanSamples++;
              if (parsed.spanTokens > maxRecallSpanTokens) maxRecallSpanTokens = parsed.spanTokens;
              if (parsed.spanTokens > sMaxRecallSpan) sMaxRecallSpan = parsed.spanTokens;
            }
            if (parsed.origTokens > sPeakOriginalTokens) sPeakOriginalTokens = parsed.origTokens;
            if (parsed.windowTokens > sContextWindowTokens) sContextWindowTokens = parsed.windowTokens;

            if (cls === 'rescued') {
              sRescuedRecalls++;
              sRescuedRecallChars += parsed.recalledChars;
              sRescuedRecallTokens += parsed.recalledTokens;
              const d = ensureDay(ev.createdAt);
              d.sessions.add(sid);
              d.rescuedRecallCount++;
            } else {
              sInWindowRecalls++;
            }
          }
          break;
        }
        case 'emergency_mask':
          emergencyMaskCount++;
          sEmergencyMasks++;
          emergencyTokensSaved += saved;
          if (affected > 0) {
            mutationEventTimestamps.push(ev.createdAt);
          }
          break;
        case 'first_time_offload':
          firstTimeOffloadCount += Math.max(1, affected);
          firstTimeOffloadTokensSaved += saved;
          break;
        case 'redundant_reread': {
          const cnt = Math.max(1, affected);
          sRereadsFromEvents += cnt;
          const dk = formatLocalDate(ev.createdAt);
          sRereadsByDayFromEvents.set(dk, (sRereadsByDayFromEvents.get(dk) ?? 0) + cnt);
          break;
        }
        case 'host_summary_detected':
          sHostSummariesFromEvents += Math.max(1, affected);
          break;
      }
    }

    const sRereads = Math.max(sRereadsFromEvents, sRereadsFromTurns);
    const rereadDays = new Set<string>([...sRereadsByDayFromTurns.keys(), ...sRereadsByDayFromEvents.keys()]);
    for (const dk of rereadDays) {
      const cnt = Math.max(sRereadsByDayFromTurns.get(dk) ?? 0, sRereadsByDayFromEvents.get(dk) ?? 0);
      if (cnt > 0) {
        let d = dailyMap.get(dk);
        if (!d) {
          d = {
            date: dk,
            requests: 0,
            sessions: new Set<string>(),
            inputTokens: 0,
            cachedTokens: 0,
            warmRequests: 0,
            hitRequests: 0,
            warmInputTokens: 0,
            warmCachedTokens: 0,
            actualTotalUsd: 0,
            netSavedUsd: 0,
            repayPenaltyUsd: 0,
            rescuedRecallCount: 0,
            redundantRereadCount: 0,
          };
          dailyMap.set(dk, d);
        }
        d.sessions.add(sid);
        d.redundantRereadCount += cnt;
      }
    }
    const sHostSummaries = Math.max(sHostSummariesFromEvents, sHostSummariesFromTurns);
    const sArchivedCount = sObs.length + sBlocks.length;
    const sPostMut = computePostMutationTurns(requestTimestamps, mutationEventTimestamps, fallbackMutationIndices);

    // Counterfactual estimate: how many native compactions peak cumulative original_tokens would have triggered
    const sEffectiveWindow = sContextWindowTokens > 0 ? sContextWindowTokens : 200_000;
    const sCompactionThreshold = sEffectiveWindow * nativeCompactionRatio;
    const sPotentialCompactions =
      sCompactionThreshold > 0 && sPeakOriginalTokens >= sCompactionThreshold
        ? Math.floor(sPeakOriginalTokens / sCompactionThreshold)
        : 0;
    const sNativeCompactionsAvoided = Math.max(0, sPotentialCompactions - sHostSummaries);

    const sNetSaved = sGrossSaved - sRepayPenalty;
    const sBaselineEquiv = sActualEquiv + sNetSaved;

    const sPriced = sPricedTurns > 0 || (sRequests === 0 && Boolean(sLastResolvedPrice));
    const sNetSavedUsd = sGrossSavedUsd + sTierAvoidanceUsd - sRepayPenaltyUsd;
    const sRoundedNetSavedUsd = roundUsd(sNetSavedUsd);
    const sBaselineInputUsd = sActualInputUsd + sNetSavedUsd;
    const sBaselineTotalUsd = sActualTotalUsd + sNetSavedUsd;
    const roiStatus: SessionRoiStatus = sPriced
      ? sGrossSavedUsd === 0 && sTierAvoidanceUsd === 0 && sRepayPenaltyUsd === 0
        ? 'inactive'
        : sRoundedNetSavedUsd > 0
          ? 'profitable'
          : sRoundedNetSavedUsd < 0
            ? 'negative'
            : 'neutral'
      : classifyRoiStatus(sGrossSaved, sRepayPenalty);
    if (sPriced) {
      pricedSessions++;
      totalActualInputUsd += sActualInputUsd;
      totalActualOutputUsd += sActualOutputUsd;
      totalActualTotalUsd += sActualTotalUsd;
      totalBaselineInputUsd += sBaselineInputUsd;
      totalBaselineTotalUsd += sBaselineTotalUsd;
      totalGrossSavedUsd += sGrossSavedUsd;
      totalTierAvoidanceUsd += sTierAvoidanceUsd;
      totalRepayPenaltyUsd += sRepayPenaltyUsd;
    } else {
      unpricedSessions++;
    }

    if (roiStatus === 'profitable') profitableSessions++;
    else if (roiStatus === 'negative') negativeRoiSessions++;
    else if (roiStatus === 'neutral') neutralSessions++;
    else inactiveSessions++;

    totalRequests += sRequests;
    totalInputTokens += sInput;
    totalCachedTokens += sCached;
    totalOutputTokens += sOutput;
    totalWarmInputTokens += sWarmInput;
    totalWarmCachedTokens += sWarmCached;
    totalWarmRequestCount += sWarmRequests;
    totalHitRequestCount += sHitRequests;
    totalColdStartCount += sColdStartCount;
    totalColdStartTokens += sColdStartTokens;
    totalProactiveRepayCount += sProactiveRepayCount;
    rawSavedTokens += sRawSaved;
    grossSavedEquiv += sGrossSaved;
    epochMaskRepayTokens += sEpochRepay;
    foldRepayTokens += sFoldRepay;
    repayPenaltyEquiv += sRepayPenalty;
    actualEquivInput += sActualEquiv;
    baselineEquivInput += sBaselineEquiv;
    upstreamMissCount += sUpstreamMiss;
    upstreamRepayTokens += sUpstreamRepay;

    redundantRereadCount += sRereads;
    hostSummaryCount += sHostSummaries;
    postMutationTurnsSum += sPostMut.sum;
    mutationCountWithFollowup += sPostMut.count;
    inWindowRecallCount += sInWindowRecalls;
    rescuedRecallCount += sRescuedRecalls;
    rescuedRecallChars += sRescuedRecallChars;
    rescuedRecallTokens += sRescuedRecallTokens;
    estimatedNativeCompactionsAvoided += sNativeCompactionsAvoided;

    nudgesInjected += sNudges;
    harvestedNudges += sHarvested;

    watermarkSum += sWatermarkSum;
    watermarkSamples += sWatermarkSamples;
    if (sPeakWatermark > peakWatermarkRatio) peakWatermarkRatio = sPeakWatermark;

    const sHitDenom = sInput + sCached;
    const sWarmDenom = sWarmInput + sWarmCached;
    const recentSlice = sWarmRecentSamples.slice(-5);
    let recentIn = 0;
    let recentCa = 0;
    for (const rs of recentSlice) {
      recentIn += rs.input;
      recentCa += rs.cached;
    }
    const recentWarmRate =
      recentIn + recentCa > 0
        ? recentCa / (recentIn + recentCa)
        : sWarmDenom > 0
          ? sWarmCached / sWarmDenom
          : 0;
    sessionRows.push({
      sessionId: sid,
      agent: sAgent,
      model: sModel,
      updatedAt: sUpdatedAt,
      dataQuality: hasExactTurns ? 'exact' : 'estimated_legacy',
      totalRequests: sRequests,
      totalInputTokens: sInput,
      totalCachedTokens: sCached,
      totalOutputTokens: sOutput,
      warmInputTokens: sWarmInput,
      warmCachedTokens: sWarmCached,
      hitRate: sHitDenom > 0 ? sCached / sHitDenom : 0,
      warmCacheHitRate: sWarmDenom > 0 ? sWarmCached / sWarmDenom : 0,
      recentWarmCacheHitRate: recentWarmRate,
      cacheHitRequestRate: sWarmRequests > 0 ? sHitRequests / sWarmRequests : 0,
      warmRequestCount: sWarmRequests,
      hitRequestCount: sHitRequests,
      coldStartCount: sColdStartCount,
      coldStartTokens: sColdStartTokens,
      proactiveRepayCount: sProactiveRepayCount,
      proactiveRepayTokens: sEpochRepay + sFoldRepay,
      upstreamRepayTokens: sUpstreamRepay,
      grossSavedEquivTokens: Math.round(sGrossSaved),
      repayPenaltyEquivTokens: Math.round(sRepayPenalty),
      netSavedEquivTokens: Math.round(sNetSaved),
      actualEquivInputTokens: Math.round(sActualEquiv),
      baselineEquivInputTokens: Math.round(sBaselineEquiv),
      netSavingsRate: sBaselineEquiv > 0 ? sNetSaved / sBaselineEquiv : 0,
      roiStatus,
      archivedCount: sArchivedCount,
      restoreSuccessCalls: sRestoreSuccess,
      inWindowRecallCount: sInWindowRecalls,
      rescuedRecallCount: sRescuedRecalls,
      rescuedRecallTokens: sRescuedRecallTokens,
      maxRecallSpanTokens: sMaxRecallSpan,
      estimatedNativeCompactionsAvoided: sNativeCompactionsAvoided,
      redundantRereadCount: sRereads,
      hostSummaryCount: sHostSummaries,
      emergencyMaskCount: sEmergencyMasks,
      nudgesInjected: sNudges,
      harvestedNudges: sHarvested,
      harvestRate: sNudges > 0 ? sHarvested / sNudges : 0,
      avgPostMutationTurns: sPostMut.count > 0 ? sPostMut.sum / sPostMut.count : 0,
      avgWatermarkRatio: sWatermarkSamples > 0 ? sWatermarkSum / sWatermarkSamples : 0,
      peakWatermarkRatio: sPeakWatermark,
      upstreamMissCount: sUpstreamMiss,
      priced: sPriced,
      normalizedModel: sLastResolvedPrice?.normalizedId,
      pricingSource: sLastResolvedPrice?.pricing.source,
      priceLabel: sLastResolvedPrice ? formatPriceLabel(sLastResolvedPrice.pricing) : 'unpriced',
      effectiveCacheReadWeight: sLastResolvedPrice ? sLastResolvedPrice.effectiveCacheReadWeight : weight,
      actualInputUsd: roundUsd(sActualInputUsd),
      actualOutputUsd: roundUsd(sActualOutputUsd),
      actualTotalUsd: roundUsd(sActualTotalUsd),
      baselineInputUsd: roundUsd(sBaselineInputUsd),
      baselineTotalUsd: roundUsd(sBaselineTotalUsd),
      grossSavedUsd: roundUsd(sGrossSavedUsd),
      tierAvoidanceUsd: roundUsd(sTierAvoidanceUsd),
      repayPenaltyUsd: roundUsd(sRepayPenaltyUsd),
      netSavedUsd: roundUsd(sNetSavedUsd),
      netSavedCny: roundUsd(sNetSavedUsd * usdToCny),
      actualTotalCny: roundUsd(sActualTotalUsd * usdToCny),
      netCostSavingsRate: sBaselineTotalUsd > 0 ? sNetSavedUsd / sBaselineTotalUsd : 0,
    });
  }

  materializeMsValues.sort((a, b) => a - b);
  const materializeAvgMs =
    materializeMsValues.length > 0
      ? materializeMsValues.reduce((s, v) => s + v, 0) / materializeMsValues.length
      : 0;

  const totalHitDenom = totalInputTokens + totalCachedTokens;
  const totalWarmDenom = totalWarmInputTokens + totalWarmCachedTokens;
  const cacheHitRate = totalHitDenom > 0 ? totalCachedTokens / totalHitDenom : 0;
  const warmCacheHitRate = totalWarmDenom > 0 ? totalWarmCachedTokens / totalWarmDenom : 0;
  const cacheHitRequestRate = totalWarmRequestCount > 0 ? totalHitRequestCount / totalWarmRequestCount : 0;
  const netSavedEquiv = grossSavedEquiv - repayPenaltyEquiv;
  const activeRoiSessions = profitableSessions + negativeRoiSessions;
  const totalArchivedCount = observations.length + blocks.length;
  const totalCleanupDecisions = statusDetourCount + directCleanupCount;

  const dataQuality: MetricsDataQuality =
    exactSessions > 0 && legacySessions > 0
      ? 'mixed'
      : exactSessions > 0
        ? 'exact'
        : 'estimated_legacy';

  const notes: string[] = [];
  if (dataQuality === 'estimated_legacy') {
    notes.push(
      'No turn_metrics rows found in this window; savings are estimated from legacy cache_events, loom_events, observations, and blocks.',
    );
  } else if (dataQuality === 'mixed') {
    notes.push(
      `Mixed data sources: ${exactSessions} session(s) use exact turn_metrics and ${legacySessions} session(s) use legacy fallback estimates.`,
    );
  }

  const economics: MetricsEconomicsSummary = {
    totalRequests,
    totalInputTokens,
    totalCachedTokens,
    totalOutputTokens,
    hitRate: cacheHitRate,
    warmCacheHitRate,
    cacheHitRequestRate,
    warmRequestCount: totalWarmRequestCount,
    hitRequestCount: totalHitRequestCount,
    warmInputTokens: totalWarmInputTokens,
    warmCachedTokens: totalWarmCachedTokens,
    coldStartCount: totalColdStartCount,
    coldStartTokens: totalColdStartTokens,
    proactiveRepayCount: totalProactiveRepayCount,
    rawSavedTokens: Math.round(rawSavedTokens),
    grossSavedEquivTokens: Math.round(grossSavedEquiv),
    epochMaskRepayTokens,
    foldRepayTokens,
    proactiveRepayTokens: epochMaskRepayTokens + foldRepayTokens,
    repayPenaltyEquivTokens: Math.round(repayPenaltyEquiv),
    netSavedEquivTokens: Math.round(netSavedEquiv),
    actualEquivInputTokens: Math.round(actualEquivInput),
    baselineEquivInputTokens: Math.round(baselineEquivInput),
    netSavingsRate: baselineEquivInput > 0 ? netSavedEquiv / baselineEquivInput : 0,
    upstreamMissCount,
    upstreamRepayTokens,
    profitableSessions,
    negativeRoiSessions,
    neutralSessions,
    inactiveSessions,
    profitableSessionRate: activeRoiSessions > 0 ? profitableSessions / activeRoiSessions : 0,
  };

  const cacheHealth: CacheHealthSummary = {
    cacheHitRate,
    warmCacheHitRate,
    cacheHitRequestRate,
    warmRequestCount: totalWarmRequestCount,
    hitRequestCount: totalHitRequestCount,
    coldStartCount: totalColdStartCount,
    coldStartTokens: totalColdStartTokens,
    proactiveRepayCount: totalProactiveRepayCount,
    proactiveRepayTokens: epochMaskRepayTokens + foldRepayTokens,
    upstreamMissCount,
    upstreamRepayTokens,
  };

  const dailyTrend: DailyMetricPoint[] = [...dailyMap.values()]
    .sort((a, b) => a.date.localeCompare(b.date))
    .map((d) => {
      const denom = d.inputTokens + d.cachedTokens;
      const warmDenom = d.warmInputTokens + d.warmCachedTokens;
      return {
        date: d.date,
        requests: d.requests,
        sessions: d.sessions.size,
        inputTokens: d.inputTokens,
        cachedTokens: d.cachedTokens,
        warmRequests: d.warmRequests,
        hitRequests: d.hitRequests,
        warmInputTokens: d.warmInputTokens,
        warmCachedTokens: d.warmCachedTokens,
        cacheHitRate: denom > 0 ? d.cachedTokens / denom : 0,
        warmCacheHitRate: warmDenom > 0 ? d.warmCachedTokens / warmDenom : 0,
        cacheHitRequestRate: d.warmRequests > 0 ? d.hitRequests / d.warmRequests : 0,
        actualTotalUsd: roundUsd(d.actualTotalUsd),
        netSavedUsd: roundUsd(d.netSavedUsd),
        repayPenaltyUsd: roundUsd(d.repayPenaltyUsd),
        rescuedRecallCount: d.rescuedRecallCount,
        redundantRereadCount: d.redundantRereadCount,
      };
    });

  const memory: MetricsMemorySummary = {
    redundantRereadCount,
    archivedObservationsCount: observations.length,
    archivedBlocksCount: blocks.length,
    totalArchivedCount,
    searchCalls,
    searchHits,
    searchHitRate: searchCalls > 0 ? searchHits / searchCalls : 0,
    restoreCalls,
    restoreSuccessCalls,
    restoreRate: totalArchivedCount > 0 ? restoreSuccessCalls / totalArchivedCount : 0,
    emergencyMaskCount,
    hostSummaryCount,
    avgPostMutationTurns: mutationCountWithFollowup > 0 ? postMutationTurnsSum / mutationCountWithFollowup : 0,
    mutationCountWithFollowup,
    inWindowRecallCount,
    rescuedRecallCount,
    rescuedRecallChars,
    rescuedRecallTokens,
    maxRecallSpanTokens,
    avgRecallSpanTokens: recallSpanSamples > 0 ? Math.round(recallSpanSum / recallSpanSamples) : 0,
    estimatedNativeCompactionsAvoided,
  };

  const agency: MetricsAgencySummary = {
    nudgesInjected,
    harvestedNudges,
    harvestRate: nudgesInjected > 0 ? harvestedNudges / nudgesInjected : 0,
    avgHarvestLagTurns: harvestLagSamples > 0 ? harvestLagSum / harvestLagSamples : 0,
    harvestLagSamples,
    prune: {
      calls: pruneCalls,
      tokensSaved: pruneTokensSaved,
      discardCalls: pruneDiscardCalls,
      extractCalls: pruneExtractCalls,
      mixedCalls: pruneMixedCalls,
      unspecifiedCalls: pruneUnspecifiedCalls,
      discardItems: pruneDiscardItems,
      extractItems: pruneExtractItems,
    },
    fold: {
      calls: foldCalls,
      tokensSaved: foldTokensSaved,
    },
    emergencyMask: {
      calls: emergencyMaskCount,
      tokensSaved: emergencyTokensSaved,
    },
    firstTimeOffloadCount,
    firstTimeOffloadTokensSaved,
    statusCalls,
    statusDetourCount,
    directCleanupCount,
    directCleanupRate: totalCleanupDecisions > 0 ? directCleanupCount / totalCleanupDecisions : 0,
  };

  const reliability: MetricsReliabilitySummary = {
    materializeSamples: materializeMsValues.length,
    materializeAvgMs: Number(materializeAvgMs.toFixed(2)),
    materializeP50Ms: Number(percentile(materializeMsValues, 50).toFixed(2)),
    materializeP95Ms: Number(percentile(materializeMsValues, 95).toFixed(2)),
    synthesizedToolResults,
    droppedOrphanToolResults,
    retryCount,
    watermarkSamples,
    avgWatermarkRatio: watermarkSamples > 0 ? watermarkSum / watermarkSamples : 0,
    peakWatermarkRatio,
  };

  sessionRows.sort((a, b) => b.updatedAt - a.updatedAt || b.actualEquivInputTokens - a.actualEquivInputTokens);

  const negativeRoiList = [...sessionRows]
    .filter((s) => s.roiStatus === 'negative')
    .sort((a, b) =>
      a.priced && b.priced
        ? a.netSavedUsd - b.netSavedUsd
        : a.netSavedEquivTokens - b.netSavedEquivTokens,
    )
    .slice(0, 10);

  const amnesiaList = [...sessionRows]
    .filter((s) => s.redundantRereadCount > 0 || s.hostSummaryCount > 0)
    .sort(
      (a, b) =>
        b.redundantRereadCount * 10 + b.hostSummaryCount - (a.redundantRereadCount * 10 + a.hostSummaryCount),
    )
    .slice(0, 10);

  const topSavingList = [...sessionRows]
    .filter((s) => (s.priced ? s.netSavedUsd > 0 : s.netSavedEquivTokens > 0))
    .sort((a, b) =>
      a.priced && b.priced
        ? b.netSavedUsd - a.netSavedUsd
        : b.netSavedEquivTokens - a.netSavedEquivTokens,
    )
    .slice(0, 10);

  const totalNetSavedUsd = totalGrossSavedUsd + totalTierAvoidanceUsd - totalRepayPenaltyUsd;
  const pricing: MetricsPricingMeta = {
    currency,
    fx: pricingCatalog.fx,
    customFile: pricingCatalog.sources.customFile,
    localCatalogFile: pricingCatalog.sources.localCatalogFile,
    builtinCount: pricingCatalog.sources.builtinCount,
    overrideCount: pricingCatalog.sources.overrideCount,
    localCatalogCount: pricingCatalog.sources.localCatalogCount,
    autoCacheWeightUsed: anyAutoCacheWeightUsed,
  };
  const cost: MetricsCostSummary = {
    pricedSessions,
    unpricedSessions,
    actualInputUsd: roundUsd(totalActualInputUsd),
    actualOutputUsd: roundUsd(totalActualOutputUsd),
    actualTotalUsd: roundUsd(totalActualTotalUsd),
    baselineInputUsd: roundUsd(totalBaselineInputUsd),
    baselineTotalUsd: roundUsd(totalBaselineTotalUsd),
    grossSavedUsd: roundUsd(totalGrossSavedUsd),
    tierAvoidanceUsd: roundUsd(totalTierAvoidanceUsd),
    repayPenaltyUsd: roundUsd(totalRepayPenaltyUsd),
    netSavedUsd: roundUsd(totalNetSavedUsd),
    netSavedCny: roundUsd(totalNetSavedUsd * usdToCny),
    actualTotalCny: roundUsd(totalActualTotalUsd * usdToCny),
    baselineTotalCny: roundUsd(totalBaselineTotalUsd * usdToCny),
    netSavingsRate: totalBaselineTotalUsd > 0 ? totalNetSavedUsd / totalBaselineTotalUsd : 0,
    netInputSavingsRate: totalBaselineInputUsd > 0 ? totalNetSavedUsd / totalBaselineInputUsd : 0,
  };

  return {
    generatedAt: nowMs,
    window: {
      since: windowKey,
      sinceMs,
      untilMs,
      sessionId: options.sessionId,
    },
    config: {
      cachedInputWeight: weight,
      nativeCompactionRatio,
      nativeCompactionTailRatio,
    },
    pricing,
    cost,
    dataQuality,
    notes,
    sessionCount: sessionRows.length,
    economics,
    cacheHealth,
    dailyTrend,
    memory,
    agency,
    reliability,
    byModel: groupSessionRows(sessionRows, 'model', usdToCny),
    byAgent: groupSessionRows(sessionRows, 'agent', usdToCny),
    bySession: sessionRows,
    highlights: {
      negativeRoiSessions: negativeRoiList,
      amnesiaSessions: amnesiaList,
      topSavingSessions: topSavingList,
    },
  };
}

function fmtPct(v: number): string {
  return `${(v * 100).toFixed(1)}%`;
}

function fmtSignedTok(v: number): string {
  if (v > 0) return `+${formatTokenCount(v)}`;
  if (v < 0) return `-${formatTokenCount(Math.abs(v))}`;
  return '0';
}

export function formatMetricsReport(
  report: MetricsReport,
  options?: { by?: MetricsGroupBy; limit?: number; currency?: CurrencyDisplay },
): string {
  const by = options?.by ?? 'session';
  const limit = options?.limit ?? 15;
  const currency = options?.currency ?? report.pricing.currency;
  const fxRate = report.pricing.fx.usdToCny;
  const e = report.economics;
  const c = report.cost;
  const m = report.memory;
  const a = report.agency;
  const r = report.reliability;

  const fmtUsd = (v: number, signed = false) => formatMoney(v, fxRate, currency, { signed });

  const scopeLabel = report.window.sessionId
    ? `session=${report.window.sessionId}`
    : `${report.sessionCount} sessions`;

  const weightLabel = report.pricing.autoCacheWeightUsed
    ? 'auto(per-model)'
    : String(report.config.cachedInputWeight);

  const lines: string[] = [
    `Context Loom Report | window=${report.window.since} | ${scopeLabel} | source=${report.dataQuality} | cachedWeight=${weightLabel} | fx=1 USD=${fxRate.toFixed(4)} CNY (${report.pricing.fx.source})`,
  ];

  for (const note of report.notes) {
    lines.push(`  Note: ${note}`);
  }

  lines.push(
    '',
    '1. Net Economics & Model Cost Savings',
    `   - Requests: ${e.totalRequests} | Input: ${formatTokenCount(e.totalInputTokens)} | Cached: ${formatTokenCount(e.totalCachedTokens)} (${fmtPct(e.hitRate)} hit | ${fmtPct(e.warmCacheHitRate)} warm hit | ${fmtPct(e.cacheHitRequestRate)} warm req hit) | Output: ${formatTokenCount(e.totalOutputTokens)}`,
    `   - Cache health: cold_starts=${e.coldStartCount} (${formatTokenCount(e.coldStartTokens)} tok) | proactive_repays=${e.proactiveRepayCount} (${formatTokenCount(e.proactiveRepayTokens)} tok) | upstream_misses=${e.upstreamMissCount} (${formatTokenCount(e.upstreamRepayTokens)} tok, $0 penalty) | warm_hits=${e.hitRequestCount}/${e.warmRequestCount}`,
    `   - Actual bill: ${fmtUsd(c.actualTotalUsd)} (in=${fmtUsd(c.actualInputUsd)}, out=${fmtUsd(c.actualOutputUsd)}) | Baseline: ${fmtUsd(c.baselineTotalUsd)}`,
    `   - Gross savings: ${fmtUsd(c.grossSavedUsd)} | Tier avoidance: ${fmtUsd(c.tierAvoidanceUsd)} | Repay penalty: -${fmtUsd(c.repayPenaltyUsd)}`,
    `   - NET MONEY SAVED: ${fmtUsd(c.netSavedUsd, true)} (${fmtPct(c.netSavingsRate)} of bill, ${fmtPct(c.netInputSavingsRate)} of input) [priced=${c.pricedSessions}, unpriced=${c.unpricedSessions}]`,
    `   - Equiv input tokens: actual ${formatTokenCount(e.actualEquivInputTokens)} vs baseline ${formatTokenCount(e.baselineEquivInputTokens)} | net ${fmtSignedTok(e.netSavedEquivTokens)} (${fmtPct(e.netSavingsRate)})`,
    `   - ROI sessions: profitable=${e.profitableSessions}, negative=${e.negativeRoiSessions}, neutral=${e.neutralSessions}, inactive=${e.inactiveSessions} (${fmtPct(e.profitableSessionRate)} profitable)`,
  );

  if (report.dailyTrend.length > 0) {
    lines.push('', '   Daily Cache & Savings Trend:');
    for (const d of report.dailyTrend.slice(-14)) {
      lines.push(
        `     - ${d.date} | reqs=${d.requests}, sess=${d.sessions} | hit=${fmtPct(d.cacheHitRate)}, warm_hit=${fmtPct(d.warmCacheHitRate)} | actual=${fmtUsd(d.actualTotalUsd)}, net=${fmtUsd(d.netSavedUsd, true)}`,
      );
    }
  }

  if (report.byModel.length > 0) {
    lines.push('', '   Model Cost Savings (per-model real pricing):');
    for (const g of report.byModel) {
      if (!g.priced) {
        lines.push(
          `     - ${g.key} [unpriced]: sessions=${g.sessionCount}, reqs=${g.totalRequests}, net_tok=${fmtSignedTok(g.netSavedEquivTokens)} (${fmtPct(g.netSavingsRate)})`,
        );
        continue;
      }
      const tierStr = g.tierAvoidanceUsd > 0 ? `, tier_avoid=${fmtUsd(g.tierAvoidanceUsd)}` : '';
      lines.push(
        `     - ${g.key} (${g.priceLabel}) | sessions=${g.sessionCount}, reqs=${g.totalRequests}, hit=${fmtPct(g.hitRate)}/warm=${fmtPct(g.warmCacheHitRate)} | actual=${fmtUsd(g.actualTotalUsd)}, gross=${fmtUsd(g.grossSavedUsd)}${tierStr}, repay=-${fmtUsd(g.repayPenaltyUsd)} | NET=${fmtUsd(g.netSavedUsd, true)} (${fmtPct(g.netCostSavingsRate)})`,
      );
    }
  }

  lines.push(
    '',
    '2. Memory Fidelity & Amnesia Signals',
    `   - Redundant rereads: ${m.redundantRereadCount} | Host summaries (<CONTEXT_SUMMARY> etc.): ${m.hostSummaryCount} | Emergency masks: ${m.emergencyMaskCount}`,
    `   - Recalls split: rescued_beyond_native_compaction=${m.rescuedRecallCount} (${formatTokenCount(m.rescuedRecallTokens)} tok / ${m.rescuedRecallChars} chars) | in_window=${m.inWindowRecallCount}`,
    `   - Recall depth: max_span=${formatTokenCount(m.maxRecallSpanTokens)} tok, avg_span=${formatTokenCount(m.avgRecallSpanTokens)} tok | Est. native compactions avoided: ${m.estimatedNativeCompactionsAvoided}`,
    `   - Archived items: ${m.totalArchivedCount} (obs=${m.archivedObservationsCount}, blocks=${m.archivedBlocksCount}) | Restore rate: ${fmtPct(m.restoreRate)} (${m.restoreSuccessCalls}/${m.totalArchivedCount})`,
    `   - Search: ${m.searchCalls} calls (${fmtPct(m.searchHitRate)} hit rate) | Avg post-mutation turns: ${m.avgPostMutationTurns.toFixed(1)} (${m.mutationCountWithFollowup} mutations)`,
    '',
    '3. Model Agency & Nudge Efficiency',
    `   - Nudges: ${a.nudgesInjected} injected -> ${a.harvestedNudges} harvested (${fmtPct(a.harvestRate)}) | Avg harvest lag: ${a.avgHarvestLagTurns.toFixed(1)} turns (${a.harvestLagSamples} samples)`,
    `   - ctx_prune: ${a.prune.calls} calls (-${formatTokenCount(a.prune.tokensSaved)} tok) [discard=${a.prune.discardCalls}, extract=${a.prune.extractCalls}, mixed=${a.prune.mixedCalls}, legacy=${a.prune.unspecifiedCalls}]`,
    `   - ctx_fold: ${a.fold.calls} calls (-${formatTokenCount(a.fold.tokensSaved)} tok) | emergency_mask: ${a.emergencyMask.calls} calls (-${formatTokenCount(a.emergencyMask.tokensSaved)} tok) | first_time_offload: ${a.firstTimeOffloadCount} (-${formatTokenCount(a.firstTimeOffloadTokensSaved)} tok, 0 repay)`,
    `   - Cleanup path: direct=${a.directCleanupCount}, via ctx_status=${a.statusDetourCount} (${fmtPct(a.directCleanupRate)} direct) | total ctx_status=${a.statusCalls}`,
    '',
    '4. Reliability & Overhead',
    `   - materialize latency: p50=${r.materializeP50Ms}ms, p95=${r.materializeP95Ms}ms, avg=${r.materializeAvgMs}ms (${r.materializeSamples} samples)`,
    `   - Protocol repairs: synthesized=${r.synthesizedToolResults}, dropped_orphan=${r.droppedOrphanToolResults} | Upstream retries: ${r.retryCount}`,
    `   - Context watermark: avg=${fmtPct(r.avgWatermarkRatio)}, peak=${fmtPct(r.peakWatermarkRatio)} (${r.watermarkSamples} samples)`,
  );

  if (report.highlights.negativeRoiSessions.length > 0) {
    lines.push('', 'Negative ROI Sessions (cache-break penalty exceeded savings):');
    for (const s of report.highlights.negativeRoiSessions.slice(0, 5)) {
      lines.push(
        `   - ${s.sessionId} [${s.model}] net=${fmtSignedTok(s.netSavedEquivTokens)} (${fmtPct(s.netSavingsRate)}), repay=-${formatTokenCount(s.repayPenaltyEquivTokens)}, reqs=${s.totalRequests}`,
      );
    }
  }

  if (report.highlights.amnesiaSessions.length > 0) {
    lines.push('', 'Suspected Amnesia Sessions:');
    for (const s of report.highlights.amnesiaSessions.slice(0, 5)) {
      lines.push(
        `   - ${s.sessionId} [${s.model}] rereads=${s.redundantRereadCount}, host_summaries=${s.hostSummaryCount}, restores=${s.restoreSuccessCalls}`,
      );
    }
  }

  if (by === 'model' && report.byModel.length > 0) {
    lines.push('', `Breakdown by Model (top ${Math.min(limit, report.byModel.length)}):`);
    for (const g of report.byModel.slice(0, limit)) {
      const moneyStr = g.priced ? ` money=${fmtUsd(g.netSavedUsd, true)}` : ' [unpriced]';
      lines.push(
        `   - ${g.key}: sessions=${g.sessionCount}, reqs=${g.totalRequests}, hit=${fmtPct(g.hitRate)}, warm_hit=${fmtPct(g.warmCacheHitRate)}, net=${fmtSignedTok(g.netSavedEquivTokens)} (${fmtPct(g.netSavingsRate)})${moneyStr}, rereads=${g.redundantRereadCount}, harvest=${fmtPct(g.harvestRate)}`,
      );
    }
  } else if (by === 'agent' && report.byAgent.length > 0) {
    lines.push('', `Breakdown by Agent (top ${Math.min(limit, report.byAgent.length)}):`);
    for (const g of report.byAgent.slice(0, limit)) {
      const moneyStr = g.priced ? ` money=${fmtUsd(g.netSavedUsd, true)}` : ' [unpriced]';
      lines.push(
        `   - ${g.key}: sessions=${g.sessionCount}, reqs=${g.totalRequests}, hit=${fmtPct(g.hitRate)}, warm_hit=${fmtPct(g.warmCacheHitRate)}, net=${fmtSignedTok(g.netSavedEquivTokens)} (${fmtPct(g.netSavingsRate)})${moneyStr}, rereads=${g.redundantRereadCount}, harvest=${fmtPct(g.harvestRate)}`,
      );
    }
  } else if (report.bySession.length > 0) {
    lines.push('', `Sessions (top ${Math.min(limit, report.bySession.length)}):`);
    for (const s of report.bySession.slice(0, limit)) {
      const moneyStr = s.priced ? ` money=${fmtUsd(s.netSavedUsd, true)}` : ' [unpriced]';
      lines.push(
        `   - ${s.sessionId} [${s.agent}/${s.model}] roi=${s.roiStatus} reqs=${s.totalRequests} hit=${fmtPct(s.hitRate)} warm_hit=${fmtPct(s.warmCacheHitRate)} net=${fmtSignedTok(s.netSavedEquivTokens)} (${fmtPct(s.netSavingsRate)})${moneyStr} rescued=${s.rescuedRecallCount}/${s.inWindowRecallCount} rereads=${s.redundantRereadCount} hostSum=${s.hostSummaryCount}`,
      );
    }
  }

  return lines.join('\n');
}

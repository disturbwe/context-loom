import { createHash } from 'node:crypto';
import { extractMutatedFilePaths } from './metrics.js';
import type { LoomStore, ObservationMeta } from './store.js';
import { estimateMessageTokens, estimateTextTokens, formatTokenCount } from './tokens.js';
import type {
  ArchivedObservation,
  CanonicalMessage,
  ContextLoomConfig,
  ImagePart,
  MaskEpochResult,
  NoiseTag,
  PrunableOutputMeta,
  PruneEntryResult,
  PruneRequest,
  PruneResult,
  ToolResultPart,
} from './types.js';

const MIN_PRUNE_TOKENS = 200;

const READ_TOOL_NAMES = new Set([
  'read_file',
  'view_file',
  'view_file_outline',
  'view_code_item',
  'read',
  'cat',
]);

const LOG_TOOL_NAMES = new Set([
  'run_command',
  'bash',
  'sh',
  'shell',
  'exec',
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
  'search',
]);

const NOISE_WEIGHTS: Record<NoiseTag, number> = {
  stale: 2.5,
  log: 1.6,
  other: 1.0,
  code: 0.7,
};

function normalizePathKey(raw: string): string {
  const normalized = raw.trim().replace(/\\/g, '/').replace(/\/+/g, '/');
  return normalized.length > 1 && normalized.endsWith('/') ? normalized.slice(0, -1) : normalized;
}

function parsePruneRef(rawRef: string): { seq?: number; slot?: number; callId?: string } {
  const trimmed = rawRef.trim();
  if (!trimmed) return {};
  const slotMatch = /^(\d+)#(\d+)$/.exec(trimmed);
  if (slotMatch) {
    const seq = Number.parseInt(slotMatch[1]!, 10);
    const slot = Number.parseInt(slotMatch[2]!, 10);
    if (Number.isInteger(seq) && Number.isInteger(slot) && slot >= 1) {
      return { seq, slot };
    }
  }
  if (/^\d+$/.test(trimmed)) {
    const seq = Number.parseInt(trimmed, 10);
    if (Number.isInteger(seq)) {
      return { seq };
    }
  }
  return { callId: trimmed };
}

function computeImageSig(images?: readonly ImagePart[]): string {
  if (!images || images.length === 0) return '';
  const h = createHash('sha256');
  h.update(`n:${images.length}\0`);
  for (const img of images) {
    h.update(`${img.mimeType || ''}\0${img.uri || ''}\0${img.blobRef || ''}\0`);
    if (img.dataBase64) {
      h.update(createHash('sha256').update(img.dataBase64).digest('hex'));
    }
    h.update('\0');
  }
  return h.digest('hex').slice(0, 16);
}

/**
 * Content-addressed deterministic observation ID.
 * Hashes (sessionId, toolName, callTarget, content, isError, imageSig, extraRawSig) so:
 * - synthetic/reused callIds (e.g. `read_1`) never collide across different tool outputs;
 * - identical outputs from distinct targets (e.g. `read(foo.txt)` vs `read(bar.txt)`) never share the wrong source path!
 */
function deterministicObsId(
  sessionId: string,
  toolName: string,
  content: string,
  isError?: boolean,
  images?: readonly ImagePart[],
  callTarget?: string,
  rawVendor?: Record<string, unknown>,
): string {
  const imageSig = computeImageSig(images);
  const fr = rawVendor?.functionResponse as Record<string, unknown> | undefined;
  const extraRawSig =
    fr &&
    (Array.isArray(fr.parts) ||
      (fr.response &&
        typeof fr.response === 'object' &&
        Object.keys(fr.response as Record<string, unknown>).some((k) => k !== 'output' && k !== 'error')))
      ? createHash('sha256').update(JSON.stringify(fr)).digest('hex').slice(0, 12)
      : '';
  const h = createHash('sha256');
  h.update(`${sessionId.length}:${sessionId}\0`);
  h.update(`${toolName.length}:${toolName}\0`);
  h.update(`tgt:${callTarget ?? ''}\0`);
  h.update(`${content.length}:${content}\0`);
  h.update(`err:${isError ? '1' : '0'}\0`);
  h.update(`img:${imageSig}\0`);
  h.update(`ext:${extraRawSig}\0`);
  return `obs_${h.digest('hex').slice(0, 8)}`;
}

function formatConciseTarget(raw: string, isPath: boolean): string {
  const maxLen = 56;
  if (raw.length <= maxLen) return raw;
  if (isPath) {
    const normalized = raw.replace(/\\/g, '/');
    const segs = normalized.split('/').filter(Boolean);
    if (segs.length >= 2) {
      let tail = segs[segs.length - 1]!;
      for (let idx = segs.length - 2; idx >= 0; idx--) {
        const candidate = `${segs[idx]}/${tail}`;
        if (candidate.length + 4 <= maxLen) {
          tail = candidate;
        } else {
          break;
        }
      }
      if (tail.length + 4 <= maxLen) {
        return `.../${tail}`;
      }
      return `${tail.slice(0, maxLen - 1)}…`;
    }
  }
  return `${raw.slice(0, maxLen - 1)}…`;
}

const PATH_ARG_KEYS = new Set(['path', 'file_path', 'filePath', 'Path', 'AbsolutePath', 'target_file']);

function extractCallTargetInfo(argsJson: string): { concise?: string; fullPath?: string } {
  if (!argsJson) return {};
  let parsed: unknown;
  try {
    parsed = JSON.parse(argsJson);
  } catch {
    return {};
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return {};
  const obj = parsed as Record<string, unknown>;
  let fullPath: string | undefined;
  for (const key of PATH_ARG_KEYS) {
    const val = obj[key];
    if (typeof val === 'string' && val.trim()) {
      fullPath = val.trim();
      break;
    }
  }
  const candidateKeys = [
    'path',
    'file_path',
    'filePath',
    'Path',
    'AbsolutePath',
    'target_file',
    'command',
    'CommandLine',
    'cmd',
    'query',
    'url',
    'uri',
    'target',
  ];
  for (const key of candidateKeys) {
    const val = obj[key];
    if (typeof val !== 'string') continue;
    const trimmed = val.trim().replace(/\s+/g, ' ');
    if (!trimmed) continue;
    return { concise: formatConciseTarget(trimmed, PATH_ARG_KEYS.has(key)), fullPath };
  }
  return { fullPath };
}

function compileExemptPathRegexes(patterns?: readonly string[]): RegExp[] {
  if (!patterns || patterns.length === 0) return [];
  const out: RegExp[] = [];
  for (const pat of patterns) {
    try {
      out.push(new RegExp(pat, 'i'));
    } catch {
      // Ignore malformed regex
    }
  }
  return out;
}

function isExemptPath(fullPath: string | undefined, regexes: readonly RegExp[]): boolean {
  if (!fullPath || regexes.length === 0) return false;
  return regexes.some((re) => re.test(fullPath.replace(/\\/g, '/').trim()));
}

function buildArchivePayloadForToolResult(
  part: ToolResultPart,
  store: LoomStore,
  dryRun?: boolean,
): { archiveText: string; blobPath?: string } {
  const attachedImagePaths: string[] = [];
  if (part.images && part.images.length > 0) {
    for (const img of part.images) {
      if (img.blobRef) {
        attachedImagePaths.push(img.blobRef);
      } else if (img.dataBase64) {
        const ext = (img.mimeType.split('/')[1] || 'png').replace(/[^a-z0-9]/gi, '');
        const imgPath = dryRun
          ? `<dry-run-tool-image.${ext}>`
          : store.writeBlob(Buffer.from(img.dataBase64, 'base64'), ext);
        attachedImagePaths.push(imgPath);
      }
    }
  }
  const imageNote =
    attachedImagePaths.length > 0 ? `[Attached images: ${attachedImagePaths.join(', ')}]` : '';
  let vendorExtraNote = '';
  const fr = part.rawVendor?.functionResponse as Record<string, unknown> | undefined;
  if (fr && typeof fr === 'object') {
    const extras: Record<string, unknown> = {};
    if (Array.isArray(fr.parts) && fr.parts.length > 0) extras.parts = fr.parts;
    if (fr.response && typeof fr.response === 'object') {
      const extraResp: Record<string, unknown> = {};
      for (const [k, v] of Object.entries(fr.response as Record<string, unknown>)) {
        if (k !== 'output' && k !== 'error') extraResp[k] = v;
      }
      if (Object.keys(extraResp).length > 0) extras.responseExtras = extraResp;
    }
    if (Object.keys(extras).length > 0) {
      vendorExtraNote = `[Preserved vendor tool metadata: ${JSON.stringify(extras)}]`;
    }
  }
  const notesSuffix = [imageNote, vendorExtraNote].filter(Boolean).join('\n');
  const archiveText =
    notesSuffix && part.content
      ? `${part.content}\n\n${notesSuffix}`
      : notesSuffix || part.content;
  const blobPath =
    archiveText.length > 24_000
      ? dryRun
        ? '<dry-run-obs.txt>'
        : store.writeBlob(archiveText, 'txt')
      : undefined;
  return { archiveText, blobPath };
}

/**
 * Head + tail preview so command errors / exit summaries at the bottom remain visible
 * in the 1-line stub without requiring an extra ctx_restore round-trip.
 */
function summarizeObservationLine(
  toolName: string,
  content: string,
  isError?: boolean,
  callTarget?: string,
  imageCount = 0,
): string {
  const nonEmpty = content
    .split('\n')
    .map((l) => l.trim())
    .filter(Boolean);
  const lineCount = content ? content.split('\n').length : 0;
  const statusTag = isError ? 'ERR' : 'OK';
  const imgSuffix = imageCount > 0 ? `, +${imageCount}img` : '';
  const targetSuffix = callTarget ? ` (${callTarget})` : '';

  if (nonEmpty.length === 0) {
    if (imageCount > 0) {
      return `${toolName}[${statusTag}, ${imageCount} image${imageCount > 1 ? 's' : ''}]${targetSuffix}`;
    }
    return `${toolName}[${statusTag}, 0L]${targetSuffix}: (empty)`;
  }

  const head = nonEmpty[0]!.slice(0, 72);
  if (nonEmpty.length <= 2) {
    return `${toolName}[${statusTag}, ${lineCount}L${imgSuffix}]${targetSuffix}: ${nonEmpty.join(' | ').slice(0, 140)}`;
  }

  const lastLine = nonEmpty[nonEmpty.length - 1]!.slice(0, 100);
  const prevLine = nonEmpty.length >= 3 ? nonEmpty[nonEmpty.length - 2]! : '';
  const remaining = 120 - lastLine.length - 3;
  const tail =
    prevLine && remaining >= 20
      ? `${prevLine.slice(0, remaining)} / ${lastLine}`
      : lastLine;
  if (tail === head) {
    return `${toolName}[${statusTag}, ${lineCount}L${imgSuffix}]${targetSuffix}: ${head}`;
  }
  return `${toolName}[${statusTag}, ${lineCount}L${imgSuffix}]${targetSuffix}: ${head} … ${tail}`;
}

function buildMaskStub(obsId: string, summaryLine: string, originalTokens: number, blobPath?: string): string {
  const blobNote = blobPath ? ` | file=${blobPath}` : '';
  return `[ContextLoom archived ${obsId} | ${formatTokenCount(originalTokens)} tok | ${summaryLine}${blobNote} | restore via ctx_restore(id="${obsId}")]`;
}

export interface MaskApplyOptions {
  force?: boolean;
  /** Override soft watermark check using current total conversation tokens. */
  currentTotalTokens?: number;
  /** When true, project stubs & counts in memory without persisting observations or blobs. */
  dryRun?: boolean;
}

/**
 * Tier-1 Cache-Aware Epoch Observation Masker.
 *
 * Key invariants:
 * 1. Tool-result hot window is strictly governed by `keepRecentToolResults` (default 12),
 *    so single-turn deep coding loops (1 user prompt + 50 tool calls) still archive stale tool outputs cleanly!
 * 2. Exempt high-signal tools (write/edit/ctx_*) and small observations (< minMaskObservationTokens, default 1200 tok)
 *    stay verbatim so the model never loses subtle file edits or short grep/config results.
 * 3. Cache-aware dynamic breakeven gate: above soft watermark, requires saving >= max(epochMinSavingsTokens, 12% of currentTokens)
 *    before breaking the prompt cache prefix (never busts a 400K cache to save 500 tokens!).
 *    Only at the emergency hard watermark cliff does it relax to a 4K minimum to prevent host truncation.
 * 4. Previously archived observations always emit the exact same byte-identical stub for 100% prefix stability.
 */
export function applyEpochObservationMasking(
  sessionId: string,
  messages: readonly CanonicalMessage[],
  store: LoomStore,
  config: ContextLoomConfig,
  options: MaskApplyOptions = {},
): { messages: CanonicalMessage[]; result: MaskEpochResult } {
  const exemptTools = new Set((config.exemptMaskTools ?? []).map((t) => t.toLowerCase()));
  const exemptPathRegexes = compileExemptPathRegexes(config.exemptMaskPathPatterns);
  const autoMode = config.autoMaskMode ?? 'emergency';

  // 1. Locate user turns (for stale inline-image offloading), tool_call targets/paths, and all tool_result coordinates
  const userIndices: number[] = [];
  const toolResultCoords: Array<{ msgIdx: number; partIdx: number }> = [];
  const callTargets = new Map<string, string>();
  const callFullPaths = new Map<string, string>();

  for (let i = 0; i < messages.length; i++) {
    const msg = messages[i]!;
    if (msg.role === 'user' && msg.kind !== 'tool_observation') {
      userIndices.push(i);
    }
    for (let j = 0; j < msg.parts.length; j++) {
      const part = msg.parts[j]!;
      if (part.type === 'tool_call' && part.callId) {
        const info = extractCallTargetInfo(part.argsJson);
        if (info.concise) callTargets.set(part.callId, info.concise);
        if (info.fullPath) callFullPaths.set(part.callId, info.fullPath);
      } else if (part.type === 'tool_result') {
        toolResultCoords.push({ msgIdx: i, partIdx: j });
      }
    }
  }

  // Hot window for inline user images: keep images from the last `keepRecentTurns` turns
  const hotImageStartIdx =
    userIndices.length > config.keepRecentTurns
      ? userIndices[userIndices.length - config.keepRecentTurns]!
      : 0;

  // 2. Load lightweight observation metadata (excludes content_text for fast hot path)
  const existingByObsId = new Map<string, ObservationMeta>();
  for (const obs of store.listObservationMetas(sessionId)) {
    existingByObsId.set(obs.obsId, obs);
  }

  const buildProtectedToolSet = (count: number): Set<string> => {
    const protectedSet = new Set<string>();
    const safeCount = Math.max(0, count);
    for (let k = Math.max(0, toolResultCoords.length - safeCount); k < toolResultCoords.length; k++) {
      const c = toolResultCoords[k]!;
      protectedSet.add(`${c.msgIdx}:${c.partIdx}`);
    }
    return protectedSet;
  };

  // Estimate already-archived savings OUTSIDE the baseline hot window (plus exact-call pruned items)
  // to determine accurate effective token pressure.
  const baseProtectedToolSet = buildProtectedToolSet(config.keepRecentToolResults);
  let preliminaryArchivedSavings = 0;
  for (let i = 0; i < messages.length; i++) {
    const msg = messages[i]!;
    if (msg.protected) continue;
    for (let j = 0; j < msg.parts.length; j++) {
      const coord = `${i}:${j}`;
      const part = msg.parts[j]!;
      if (part.type !== 'tool_result' || part.maskedObsId) continue;
      const callTarget = part.callId ? callTargets.get(part.callId) : undefined;
      const obsId = deterministicObsId(
        sessionId,
        part.name,
        part.content,
        part.isError,
        part.images,
        callTarget,
        part.rawVendor,
      );
      const archived = existingByObsId.get(obsId);
      if (!archived) continue;
      const exactPrunedMatch =
        (Boolean(archived.callId) && part.callId === archived.callId) ||
        (!part.callId && archived.msgSeq === msg.seq);
      if (baseProtectedToolSet.has(coord) && !exactPrunedMatch) continue;
      preliminaryArchivedSavings += Math.max(0, archived.originalTokens - archived.stubTokens);
    }
  }

  const rawCurrentTokens =
    options.currentTotalTokens ?? messages.reduce((acc, m) => acc + (m.tokenEstimate ?? estimateMessageTokens(m)), 0);
  const prelimCurrentTokens = Math.max(0, rawCurrentTokens - preliminaryArchivedSavings);
  const softThreshold = Math.floor(config.contextWindowTokens * config.softWatermarkRatio);
  const hardThreshold = Math.floor(config.contextWindowTokens * config.hardWatermarkRatio);
  const emergencyThreshold = Math.floor(
    config.contextWindowTokens * (config.emergencyWatermarkRatio ?? 0.88),
  );
  const underHardPressure =
    Boolean(options.force) ||
    (autoMode === 'auto' && prelimCurrentTokens >= hardThreshold) ||
    (autoMode === 'emergency' && prelimCurrentTokens >= emergencyThreshold);

  // Under hard watermark (>=75%) in auto/emergency mode: lower min-size threshold to 500 tokens and tighten hot window to 8.
  const effectiveMinObsTokens = underHardPressure
    ? Math.min(config.minMaskObservationTokens, 500)
    : config.minMaskObservationTokens;
  const keepRecentCount = underHardPressure
    ? Math.max(0, Math.min(config.keepRecentToolResults, 8))
    : Math.max(0, config.keepRecentToolResults);

  // Hot window for tool outputs: checked BEFORE generic obsId lookup so re-reading a previously archived
  // file with a fresh callId stays verbatim, while an explicit ctx_prune on THIS exact callId takes effect immediately!
  const protectedToolSet = buildProtectedToolSet(keepRecentCount);

  // 3. Pass A: Identify previously archived observations (including explicit ctx_prune targets)
  interface Candidate {
    msgIdx: number;
    partIdx: number;
    obsId: string;
    originalTokens: number;
    estimatedSavings: number;
    part: ToolResultPart;
    msgSeq: number;
    alreadyArchived: boolean;
  }

  const candidates: Candidate[] = [];
  const alreadyArchivedCoords = new Set<string>();
  let alreadyArchivedSavings = 0;

  for (let i = 0; i < messages.length; i++) {
    const msg = messages[i]!;
    if (msg.protected) continue;

    for (let j = 0; j < msg.parts.length; j++) {
      const coord = `${i}:${j}`;
      const part = msg.parts[j]!;
      if (part.type !== 'tool_result' || part.maskedObsId) continue;

      const callTarget = part.callId ? callTargets.get(part.callId) : undefined;
      const obsId = deterministicObsId(
        sessionId,
        part.name,
        part.content,
        part.isError,
        part.images,
        callTarget,
        part.rawVendor,
      );
      const archived = existingByObsId.get(obsId);
      if (!archived) continue;

      const exactPrunedMatch =
        (Boolean(archived.callId) && part.callId === archived.callId) ||
        (!part.callId && archived.msgSeq === msg.seq);
      if (protectedToolSet.has(coord) && !exactPrunedMatch) continue;

      const callFullPath = part.callId ? callFullPaths.get(part.callId) : undefined;
      if (!exactPrunedMatch && isExemptPath(callFullPath, exemptPathRegexes)) continue;

      const estSavings = Math.max(0, archived.originalTokens - archived.stubTokens);
      alreadyArchivedSavings += estSavings;
      alreadyArchivedCoords.add(coord);
      candidates.push({
        msgIdx: i,
        partIdx: j,
        obsId,
        originalTokens: archived.originalTokens,
        estimatedSavings: estSavings,
        part,
        msgSeq: msg.seq,
        alreadyArchived: true,
      });
    }
  }

  const currentTokens = Math.max(0, rawCurrentTokens - alreadyArchivedSavings);

  // Pass B: Scan new stale candidates ONLY when automatic masking is enabled (or options.force is set)
  let newPotentialSavings = 0;
  const allowAutoScan = Boolean(options.force) || autoMode === 'auto' || autoMode === 'emergency';

  if (allowAutoScan) {
    for (let i = 0; i < messages.length; i++) {
      const msg = messages[i]!;
      if (msg.protected) continue;

      for (let j = 0; j < msg.parts.length; j++) {
        const coord = `${i}:${j}`;
        if (alreadyArchivedCoords.has(coord)) continue;

        const part = msg.parts[j]!;
        if (part.type !== 'tool_result' || part.maskedObsId) continue;

        // Skip protected hot-window tool results, exempt tools (write/edit/ctx_*),
        // and exempt guidance/persona/skill/memory files (AGENTS.md, SOUL.md, MEMORY.md, SKILL.md, etc.)
        if (protectedToolSet.has(coord)) continue;
        const lowerName = part.name.toLowerCase();
        if (exemptTools.has(lowerName) || lowerName.startsWith('ctx_') || lowerName.includes('__ctx_')) continue;
        const callFullPath = part.callId ? callFullPaths.get(part.callId) : undefined;
        if (isExemptPath(callFullPath, exemptPathRegexes)) continue;

        const inlineImageCount = (part.images ?? []).filter((img) => Boolean(img.dataBase64) || !img.blobRef).length;
        const imageTokens = inlineImageCount * 1_250;
        const origTokens = estimateTextTokens(part.content) + imageTokens;
        if (origTokens < effectiveMinObsTokens) continue;

        const callTarget = part.callId ? callTargets.get(part.callId) : undefined;
        const obsId = deterministicObsId(
          sessionId,
          part.name,
          part.content,
          part.isError,
          part.images,
          callTarget,
          part.rawVendor,
        );
        const summaryLine = summarizeObservationLine(
          part.name,
          part.content,
          part.isError,
          callTarget,
          part.images?.length ?? 0,
        );
        const stub = buildMaskStub(obsId, summaryLine, origTokens);
        const stubTokens = estimateTextTokens(stub) + (part.images?.length ?? 0) * 24;
        const savings = Math.max(0, origTokens - stubTokens);
        if (savings <= 0) continue;

        candidates.push({
          msgIdx: i,
          partIdx: j,
          obsId,
          originalTokens: origTokens,
          estimatedSavings: savings,
          part,
          msgSeq: msg.seq,
          alreadyArchived: false,
        });
        newPotentialSavings += savings;
      }
    }
  }

  // 4. Mode + cache-aware dynamic breakeven + watermark floor + epoch cooldown gate
  const dynamicBreakeven = Math.max(
    config.epochMinSavingsTokens,
    Math.floor(currentTokens * (config.softEpochMinSavingsRatio ?? 0.18)),
  );
  const minRatio = config.minMaskContextRatio ?? 0.35;
  const minTokens = config.minMaskContextTokens ?? 110_000;
  const ratioFloor = Math.floor(config.contextWindowTokens * minRatio);
  const maskStartFloor =
    minRatio <= 0 && minTokens <= 0
      ? 0
      : Math.min(softThreshold, Math.max(minTokens, Math.min(240_000, ratioFloor)));

  let lastArchivedToolOrdinal = -1;
  for (let k = 0; k < toolResultCoords.length; k++) {
    const c = toolResultCoords[k]!;
    if (alreadyArchivedCoords.has(`${c.msgIdx}:${c.partIdx}`)) {
      lastArchivedToolOrdinal = k;
    }
  }
  const staleBoundaryOrdinal = toolResultCoords.length - keepRecentCount - 1;
  const newStaleToolsSinceLastEpoch =
    lastArchivedToolOrdinal < 0
      ? Number.POSITIVE_INFINITY
      : Math.max(0, staleBoundaryOrdinal - lastArchivedToolOrdinal);
  const minToolsBetweenEpochs = Math.max(0, config.minToolsBetweenEpochs ?? 10);
  const cooldownSatisfied =
    lastArchivedToolOrdinal < 0 || newStaleToolsSinceLastEpoch >= minToolsBetweenEpochs;

  let triggerNewEpoch = false;
  let reason: MaskEpochResult['reason'] = 'below_threshold';

  if (options.force && newPotentialSavings > 0) {
    triggerNewEpoch = true;
    reason = 'forced';
  } else if (autoMode === 'manual') {
    // Pure model-driven mode: never silently open new masking epochs
    triggerNewEpoch = false;
    reason = 'below_threshold';
  } else if (
    currentTokens >= emergencyThreshold &&
    newPotentialSavings >= Math.min(16_000, config.epochMinSavingsTokens)
  ) {
    // Emergency cliff protection (>=88%): archive stale non-exempt tool outputs before irreversible host compaction
    triggerNewEpoch = true;
    reason = 'soft_watermark';
  } else if (autoMode === 'auto') {
    if (
      currentTokens >= hardThreshold &&
      cooldownSatisfied &&
      newPotentialSavings >= Math.min(dynamicBreakeven, Math.max(20_000, Math.floor(currentTokens * 0.10)))
    ) {
      triggerNewEpoch = true;
      reason = 'soft_watermark';
    } else if (
      currentTokens >= maskStartFloor &&
      cooldownSatisfied &&
      newPotentialSavings >= dynamicBreakeven
    ) {
      triggerNewEpoch = true;
      reason = currentTokens >= softThreshold ? 'soft_watermark' : 'epoch_savings_threshold';
    }
  }

  const candidateMap = new Map<string, Candidate>();
  for (const c of candidates) {
    if (c.alreadyArchived || triggerNewEpoch) {
      candidateMap.set(`${c.msgIdx}:${c.partIdx}`, c);
    }
  }

  // 5. Apply masking & stale image offloading
  let maskedCount = 0;
  let tokensSaved = 0;
  let newlyMaskedCount = 0;
  let newlyTokensSaved = 0;
  const newlyMaskedSummaries: string[] = [];
  const obsIds: string[] = [];

  const outMessages: CanonicalMessage[] = messages.map((msg, msgIdx) => {
    let changed = false;
    const newParts = msg.parts.map((part, partIdx) => {
      // Offload stale inline images outside hot turn window
      if (
        config.offloadStaleImages &&
        part.type === 'image' &&
        part.dataBase64 &&
        msgIdx < hotImageStartIdx &&
        !msg.protected
      ) {
        changed = true;
        const ext = (part.mimeType.split('/')[1] || 'png').replace(/[^a-z0-9]/gi, '');
        const blobPath = options.dryRun
          ? `<dry-run-image.${ext}>`
          : store.writeBlob(Buffer.from(part.dataBase64, 'base64'), ext);
        const offloaded: ImagePart = {
          type: 'image',
          mimeType: part.mimeType,
          blobRef: blobPath,
          sizeBytes: part.sizeBytes ?? Math.floor((part.dataBase64.length * 3) / 4),
          width: part.width,
          height: part.height,
          rawVendor: part.rawVendor,
        };
        tokensSaved += 1_176;
        return offloaded;
      }

      const cand = candidateMap.get(`${msgIdx}:${partIdx}`);
      if (!cand || part.type !== 'tool_result') return part;

      changed = true;

      // Offload attached images first so their blob paths can be recorded in obs.contentText & stub
      const attachedImagePaths: string[] = [];
      const offloadedImages = part.images?.map((img) => {
        if (!img.dataBase64) {
          if (img.blobRef) attachedImagePaths.push(img.blobRef);
          return img;
        }
        const ext = (img.mimeType.split('/')[1] || 'png').replace(/[^a-z0-9]/gi, '');
        const imgBlobPath = options.dryRun
          ? `<dry-run-image.${ext}>`
          : store.writeBlob(Buffer.from(img.dataBase64, 'base64'), ext);
        attachedImagePaths.push(imgBlobPath);
        return {
          type: 'image' as const,
          mimeType: img.mimeType,
          blobRef: imgBlobPath,
          sizeBytes: img.sizeBytes ?? Math.floor((img.dataBase64.length * 3) / 4),
          width: img.width,
          height: img.height,
          rawVendor: img.rawVendor,
        };
      });

      let obs: ObservationMeta | undefined = existingByObsId.get(cand.obsId);
      if (!obs) {
        const callTarget = part.callId ? callTargets.get(part.callId) : undefined;
        const baseSummaryLine = summarizeObservationLine(
          part.name,
          part.content,
          part.isError,
          callTarget,
          part.images?.length ?? 0,
        );
        const summaryLine =
          attachedImagePaths.length > 0
            ? `${baseSummaryLine} | images=${attachedImagePaths.join(', ')}`
            : baseSummaryLine;
        const imageNote =
          attachedImagePaths.length > 0
            ? `[Attached images: ${attachedImagePaths.join(', ')}]`
            : '';
        // Preserve extra Gemini functionResponse.parts / non-output response metadata in archive text for ctx_restore
        let vendorExtraNote = '';
        const fr = part.rawVendor?.functionResponse as Record<string, unknown> | undefined;
        if (fr && typeof fr === 'object') {
          const extras: Record<string, unknown> = {};
          if (Array.isArray(fr.parts) && fr.parts.length > 0) {
            extras.parts = fr.parts;
          }
          if (fr.response && typeof fr.response === 'object') {
            const extraResp: Record<string, unknown> = {};
            for (const [k, v] of Object.entries(fr.response as Record<string, unknown>)) {
              if (k !== 'output' && k !== 'error') extraResp[k] = v;
            }
            if (Object.keys(extraResp).length > 0) extras.responseExtras = extraResp;
          }
          if (Object.keys(extras).length > 0) {
            vendorExtraNote = `[Preserved vendor tool metadata: ${JSON.stringify(extras)}]`;
          }
        }
        const notesSuffix = [imageNote, vendorExtraNote].filter(Boolean).join('\n');
        const archiveText =
          notesSuffix && part.content
            ? `${part.content}\n\n${notesSuffix}`
            : notesSuffix || part.content;
        const blobPath =
          Buffer.byteLength(archiveText, 'utf8') > 64 * 1024
            ? options.dryRun
              ? '<dry-run-blob.txt>'
              : store.writeBlob(archiveText, 'txt')
            : undefined;
        const stub = buildMaskStub(cand.obsId, summaryLine, cand.originalTokens, blobPath);
        const stubTokens = estimateTextTokens(stub) + (part.images?.length ?? 0) * 24;
        const inlineContentText = blobPath
          ? imageNote
            ? `${archiveText.slice(0, 32_000)}\n\n${imageNote}`
            : archiveText.slice(0, 32_768)
          : archiveText;
        const fullObs: ArchivedObservation = {
          obsId: cand.obsId,
          sessionId,
          msgSeq: cand.msgSeq,
          toolName: part.name,
          callId: part.callId,
          summaryLine,
          contentText: inlineContentText,
          originalTokens: cand.originalTokens,
          stubTokens,
          blobPath,
          createdAt: Date.now(),
        };
        if (!options.dryRun) {
          store.saveObservation(fullObs);
        }
        obs = fullObs;
        existingByObsId.set(obs.obsId, obs);
      }

      const stub = buildMaskStub(obs.obsId, obs.summaryLine, obs.originalTokens, obs.blobPath);
      const savedForItem = Math.max(0, obs.originalTokens - obs.stubTokens);
      maskedCount++;
      tokensSaved += savedForItem;
      if (!cand.alreadyArchived) {
        newlyMaskedCount++;
        newlyTokensSaved += savedForItem;
        if (newlyMaskedSummaries.length < 8) {
          newlyMaskedSummaries.push(`${obs.obsId} · ${obs.summaryLine}`);
        }
      }
      obsIds.push(obs.obsId);

      const maskedPart: ToolResultPart = {
        ...part,
        content: stub,
        images: offloadedImages,
        maskedObsId: obs.obsId,
        originalTokens: obs.originalTokens,
      };
      return maskedPart;
    });

    if (!changed) return msg;
    const updated: CanonicalMessage = { ...msg, parts: newParts };
    updated.tokenEstimate = estimateMessageTokens(updated);
    return updated;
  });

  return {
    messages: outMessages,
    result: {
      triggered: triggerNewEpoch,
      reason,
      maskedCount,
      tokensSaved,
      obsIds,
      newlyMaskedCount,
      newlyTokensSaved,
      newlyMaskedSummaries,
    },
  };
}

/**
 * List the heaviest unarchived tool outputs individually (with stable `ref` like `7#2` for parallel calls
 * and Chroma Context Rot `noiseTag` priority weighting) so the model can precisely offload stale copies
 * and noisy logs with `ctx_prune` without disturbing active sibling files.
 */
export function listTopPrunableOutputs(
  sessionId: string,
  messages: readonly CanonicalMessage[],
  store: LoomStore,
  config: ContextLoomConfig,
  limit = 8,
  minTokens = 600,
): PrunableOutputMeta[] {
  const exemptTools = new Set((config.exemptMaskTools ?? []).map((t) => t.toLowerCase()));
  const exemptPathRegexes = compileExemptPathRegexes(config.exemptMaskPathPatterns);
  const callTargets = new Map<string, string>();
  const callFullPaths = new Map<string, string>();
  const callMsgIdx = new Map<string, number>();
  const lastReadMsgIdxByPath = new Map<string, number>();
  const lastMutateMsgIdxByPath = new Map<string, number>();

  for (let msgIdx = 0; msgIdx < messages.length; msgIdx++) {
    const msg = messages[msgIdx]!;
    for (const p of msg.parts) {
      if (p.type !== 'tool_call') continue;
      const lowerName = p.name.trim().toLowerCase();
      const info = extractCallTargetInfo(p.argsJson);
      if (p.callId) {
        if (info.concise) callTargets.set(p.callId, info.concise);
        if (info.fullPath) callFullPaths.set(p.callId, info.fullPath);
        callMsgIdx.set(p.callId, msgIdx);
      }
      if (READ_TOOL_NAMES.has(lowerName) && info.fullPath) {
        lastReadMsgIdxByPath.set(normalizePathKey(info.fullPath), msgIdx);
      }
      const mutatedPaths = extractMutatedFilePaths(p.name, p.argsJson);
      for (const mp of mutatedPaths) {
        lastMutateMsgIdxByPath.set(mp, msgIdx);
      }
    }
  }

  const existingByObsId = new Map<string, ObservationMeta>();
  for (const obs of store.listObservationMetas(sessionId)) {
    existingByObsId.set(obs.obsId, obs);
  }

  const classifyNoiseTag = (
    toolName: string,
    fullPath: string | undefined,
    originMsgIdx: number,
  ): NoiseTag => {
    const lower = toolName.trim().toLowerCase();
    if (READ_TOOL_NAMES.has(lower)) {
      if (fullPath) {
        const key = normalizePathKey(fullPath);
        const laterRead = (lastReadMsgIdxByPath.get(key) ?? -1) > originMsgIdx;
        const laterMutate = (lastMutateMsgIdxByPath.get(key) ?? -1) > originMsgIdx;
        if (laterRead || laterMutate) return 'stale';
      }
      return 'code';
    }
    if (LOG_TOOL_NAMES.has(lower)) return 'log';
    return 'other';
  };

  const out: PrunableOutputMeta[] = [];
  for (let msgIdx = 0; msgIdx < messages.length; msgIdx++) {
    const msg = messages[msgIdx]!;
    if (msg.protected || msg.kind === 'folded_block') continue;
    const toolParts = msg.parts.filter((p): p is ToolResultPart => p.type === 'tool_result');
    const siblingCount = toolParts.length;
    if (siblingCount === 0) continue;

    for (let idx = 0; idx < toolParts.length; idx++) {
      const part = toolParts[idx]!;
      const slot = idx + 1;
      if (part.maskedObsId) continue;
      const lower = part.name.toLowerCase();
      if (exemptTools.has(lower) || lower.startsWith('ctx_') || lower.includes('__ctx_')) continue;
      const fullPath = part.callId ? callFullPaths.get(part.callId) : undefined;
      if (isExemptPath(fullPath, exemptPathRegexes)) continue;

      const target = part.callId ? callTargets.get(part.callId) : undefined;
      const obsId = deterministicObsId(
        sessionId,
        part.name,
        part.content,
        part.isError,
        part.images,
        target,
        part.rawVendor,
      );
      const archived = existingByObsId.get(obsId);
      if (
        archived &&
        ((Boolean(archived.callId) && part.callId === archived.callId) ||
          (!part.callId && archived.msgSeq === msg.seq))
      ) {
        continue;
      }

      const inlineImgs = (part.images ?? []).filter((img) => Boolean(img.dataBase64) || !img.blobRef).length;
      const tok = estimateTextTokens(part.content) + inlineImgs * 1_250;
      if (tok < minTokens || tok <= 0) continue;

      const originMsgIdx = (part.callId ? callMsgIdx.get(part.callId) : undefined) ?? msgIdx;
      const noiseTag = classifyNoiseTag(part.name, fullPath, originMsgIdx);
      const ref = siblingCount > 1 ? `${msg.seq}#${slot}` : `${msg.seq}`;

      out.push({
        seq: msg.seq,
        callId: part.callId ?? '',
        slot,
        siblingCount,
        ref,
        noiseTag,
        toolName: part.name,
        target,
        tokens: tok,
        isError: part.isError || undefined,
      });
    }
  }

  out.sort((a, b) => {
    const scoreDiff = b.tokens * NOISE_WEIGHTS[b.noiseTag] - a.tokens * NOISE_WEIGHTS[a.noiseTag];
    if (scoreDiff !== 0) return scoreDiff;
    if (b.tokens !== a.tokens) return b.tokens - a.tokens;
    if (a.seq !== b.seq) return a.seq - b.seq;
    return a.slot - b.slot;
  });
  return out.slice(0, Math.max(1, limit));
}

/**
 * Model-driven lightweight observation pruning (`ctx_prune`), supporting exact per-output
 * targeting (`ref: "7#2"`, `callId`, `seq`, or `throughSeq`), `extract` notes, and a hard
 * minimum-net-savings guard to prevent tiny outputs from producing negative-savings stubs.
 */
export function pruneObservations(
  sessionId: string,
  messages: readonly CanonicalMessage[],
  req: PruneRequest,
  store: LoomStore,
  config: ContextLoomConfig,
): PruneResult {
  const exemptTools = new Set((config.exemptMaskTools ?? []).map((t) => t.toLowerCase()));
  const exemptPathRegexes = compileExemptPathRegexes(config.exemptMaskPathPatterns);
  const callTargets = new Map<string, string>();
  const callFullPaths = new Map<string, string>();
  const bySeq = new Map<number, CanonicalMessage>();

  interface IndexedToolResult {
    msg: CanonicalMessage;
    part: ToolResultPart;
    slot: number;
    siblingCount: number;
    ref: string;
    key: string;
  }
  const allIndexed: IndexedToolResult[] = [];
  const indexedByCallId = new Map<string, IndexedToolResult>();
  const indexedByRef = new Map<string, IndexedToolResult>();
  const indexedBySeq = new Map<number, IndexedToolResult[]>();

  for (const msg of messages) {
    bySeq.set(msg.seq, msg);
    for (const p of msg.parts) {
      if (p.type === 'tool_call' && p.callId) {
        const info = extractCallTargetInfo(p.argsJson);
        if (info.concise) callTargets.set(p.callId, info.concise);
        if (info.fullPath) callFullPaths.set(p.callId, info.fullPath);
      }
    }
    const toolParts = msg.parts.filter((p): p is ToolResultPart => p.type === 'tool_result');
    const siblingCount = toolParts.length;
    const seqList: IndexedToolResult[] = [];
    for (let idx = 0; idx < toolParts.length; idx++) {
      const part = toolParts[idx]!;
      const slot = idx + 1;
      const ref = siblingCount > 1 ? `${msg.seq}#${slot}` : `${msg.seq}`;
      const entry: IndexedToolResult = {
        msg,
        part,
        slot,
        siblingCount,
        ref,
        key: `${msg.seq}#${slot}`,
      };
      allIndexed.push(entry);
      seqList.push(entry);
      indexedByRef.set(`${msg.seq}#${slot}`, entry);
      if (part.callId) indexedByCallId.set(part.callId, entry);
    }
    if (seqList.length > 0) indexedBySeq.set(msg.seq, seqList);
  }

  // Keep filters
  const keepSeqSet = new Set((req.keepSeqs ?? []).filter((n) => Number.isInteger(n)));
  const keepKeySet = new Set<string>();
  const keepCallIdSet = new Set(
    (req.keepCallIds ?? []).filter((id): id is string => typeof id === 'string' && Boolean(id.trim())),
  );
  for (const rawRef of req.keepRefs ?? []) {
    if (typeof rawRef !== 'string') continue;
    const parsed = parsePruneRef(rawRef);
    if (parsed.seq !== undefined && parsed.slot !== undefined) {
      keepKeySet.add(`${parsed.seq}#${parsed.slot}`);
    } else if (parsed.seq !== undefined) {
      keepSeqSet.add(parsed.seq);
    } else if (parsed.callId) {
      keepCallIdSet.add(parsed.callId);
    }
  }

  const isKept = (entry: IndexedToolResult): boolean =>
    keepSeqSet.has(entry.msg.seq) ||
    keepKeySet.has(entry.key) ||
    Boolean(entry.part.callId && keepCallIdSet.has(entry.part.callId));

  // Explicit target resolution (preserves per-result precision and avoids sibling collateral damage)
  const explicitEntries = new Map<string, { entry: IndexedToolResult; note?: string; label?: string }>();
  const pruned: PruneEntryResult[] = [];
  const skipped: PruneEntryResult[] = [];
  let totalTokensSaved = 0;
  let skippedTinyCount = 0;

  const addExplicitEntry = (entry: IndexedToolResult, note?: string, label?: string): void => {
    const prev = explicitEntries.get(entry.key);
    if (!prev) {
      explicitEntries.set(entry.key, { entry, note, label });
    } else if (note !== undefined) {
      explicitEntries.set(entry.key, { entry, note, label: label ?? prev.label });
    }
  };

  const addExplicitSeq = (seq: number, note?: string): void => {
    const msg = bySeq.get(seq);
    if (!msg) {
      skipped.push({ status: 'skipped', seq, ref: String(seq), reason: 'Message seq not found in active timeline' });
      return;
    }
    if (msg.protected) {
      skipped.push({ status: 'skipped', seq, ref: String(seq), reason: 'Cannot prune protected active user turn' });
      return;
    }
    const entries = indexedBySeq.get(seq);
    if (!entries || entries.length === 0) {
      skipped.push({
        status: 'skipped',
        seq,
        ref: String(seq),
        reason: 'Message has no tool outputs (use ctx_fold for prose turns)',
      });
      return;
    }
    for (const e of entries) {
      addExplicitEntry(e, note, e.ref);
    }
  };

  const addExplicitRefOrCallId = (
    raw: { ref?: string; callId?: string; seq?: number },
    note?: string,
  ): void => {
    if (typeof raw.callId === 'string' && raw.callId.trim()) {
      const cid = raw.callId.trim();
      const entry = indexedByCallId.get(cid);
      if (!entry) {
        skipped.push({
          status: 'skipped',
          seq: raw.seq ?? -1,
          callId: cid,
          ref: raw.ref ?? cid,
          reason: `Tool callId "${cid}" not found in active timeline`,
        });
        return;
      }
      addExplicitEntry(entry, note, entry.ref);
      return;
    }

    if (typeof raw.ref === 'string' && raw.ref.trim()) {
      const parsed = parsePruneRef(raw.ref);
      if (parsed.seq !== undefined && parsed.slot !== undefined) {
        const entry = indexedByRef.get(`${parsed.seq}#${parsed.slot}`);
        if (!entry) {
          skipped.push({
            status: 'skipped',
            seq: parsed.seq,
            slot: parsed.slot,
            ref: raw.ref.trim(),
            reason: `Tool output ref "${raw.ref.trim()}" not found in active timeline`,
          });
          return;
        }
        addExplicitEntry(entry, note, entry.ref);
        return;
      }
      if (parsed.seq !== undefined) {
        addExplicitSeq(parsed.seq, note);
        return;
      }
      if (parsed.callId) {
        const entry = indexedByCallId.get(parsed.callId);
        if (!entry) {
          skipped.push({
            status: 'skipped',
            seq: raw.seq ?? -1,
            callId: parsed.callId,
            ref: raw.ref.trim(),
            reason: `Tool output ref/callId "${raw.ref.trim()}" not found in active timeline`,
          });
          return;
        }
        addExplicitEntry(entry, note, entry.ref);
        return;
      }
    }

    if (typeof raw.seq === 'number' && Number.isInteger(raw.seq)) {
      addExplicitSeq(raw.seq, note);
    }
  };

  for (const s of req.seqs ?? []) {
    if (Number.isInteger(s)) addExplicitSeq(s, undefined);
  }
  for (const r of req.refs ?? []) {
    if (typeof r === 'string' && r.trim()) addExplicitRefOrCallId({ ref: r }, undefined);
  }
  for (const cid of req.callIds ?? []) {
    if (typeof cid === 'string' && cid.trim()) addExplicitRefOrCallId({ callId: cid }, undefined);
  }
  for (const item of req.items ?? []) {
    if (!item || typeof item !== 'object') continue;
    const trimmed = typeof item.note === 'string' && item.note.trim() ? item.note.trim() : undefined;
    addExplicitRefOrCallId(item, trimmed);
  }

  // Merge bulk throughSeq candidates
  interface PlannedTarget {
    entry: IndexedToolResult;
    note?: string;
    isExplicit: boolean;
  }
  const planned = new Map<string, PlannedTarget>();
  for (const [key, item] of explicitEntries) {
    planned.set(key, { entry: item.entry, note: item.note, isExplicit: true });
  }
  if (typeof req.throughSeq === 'number' && Number.isInteger(req.throughSeq)) {
    for (const entry of allIndexed) {
      if (planned.has(entry.key)) continue;
      if (entry.msg.seq > req.throughSeq) continue;
      if (entry.msg.protected || entry.msg.kind === 'folded_block') continue;
      if (entry.part.maskedObsId) continue;
      if (isKept(entry)) continue;
      planned.set(entry.key, { entry, isExplicit: false });
    }
  }

  const sortedTargets = [...planned.values()].sort((a, b) => {
    if (a.entry.msg.seq !== b.entry.msg.seq) return a.entry.msg.seq - b.entry.msg.seq;
    return a.entry.slot - b.entry.slot;
  });

  store.runInTransaction(() => {
    for (const target of sortedTargets) {
      const { entry, note, isExplicit } = target;
      const { msg, part, slot, ref } = entry;
      const seq = msg.seq;

      if (isKept(entry)) {
        if (isExplicit) {
          skipped.push({
            status: 'skipped',
            seq,
            ref,
            callId: part.callId || undefined,
            slot,
            toolName: part.name,
            reason: 'Excluded via keepSeqs/keepRefs/keepCallIds',
          });
        }
        continue;
      }
      if (msg.protected) {
        if (isExplicit) {
          skipped.push({
            status: 'skipped',
            seq,
            ref,
            callId: part.callId || undefined,
            slot,
            toolName: part.name,
            reason: 'Cannot prune protected active user turn',
          });
        }
        continue;
      }
      if (part.maskedObsId) {
        if (isExplicit) {
          skipped.push({
            status: 'skipped',
            seq,
            ref,
            callId: part.callId || undefined,
            slot,
            toolName: part.name,
            reason: 'Already pruned',
          });
        }
        continue;
      }

      const lower = part.name.toLowerCase();
      if (exemptTools.has(lower) || lower.startsWith('ctx_') || lower.includes('__ctx_')) {
        if (isExplicit) {
          skipped.push({
            status: 'skipped',
            seq,
            ref,
            callId: part.callId || undefined,
            slot,
            toolName: part.name,
            reason: `Tool "${part.name}" is exempt from pruning`,
          });
        }
        continue;
      }

      const fullPath = part.callId ? callFullPaths.get(part.callId) : undefined;
      if (!isExplicit && isExemptPath(fullPath, exemptPathRegexes)) {
        // Bulk throughSeq NEVER touches protected guidance/memory/skill files
        continue;
      }

      const callTarget = part.callId ? callTargets.get(part.callId) : undefined;
      const inlineImgs = (part.images ?? []).filter((img) => Boolean(img.dataBase64) || !img.blobRef).length;
      const origTokens = estimateTextTokens(part.content) + inlineImgs * 1_250;

      // Hard anti-negative-savings floor: skip tiny outputs before allocating obsId/blobs
      if (origTokens < MIN_PRUNE_TOKENS || (!isExplicit && origTokens < 300)) {
        skippedTinyCount++;
        if (isExplicit) {
          skipped.push({
            status: 'skipped',
            seq,
            ref,
            callId: part.callId || undefined,
            slot,
            toolName: part.name,
            target: callTarget,
            reason: `Too small (${origTokens} tok < ${MIN_PRUNE_TOKENS} min) — skipped to avoid stub bloat`,
          });
        }
        continue;
      }

      const obsId = deterministicObsId(
        sessionId,
        part.name,
        part.content,
        part.isError,
        part.images,
        callTarget,
        part.rawVendor,
      );

      const summaryLine = note
        ? `${part.name}${callTarget ? ` (${callTarget})` : ''}: ${note.replace(/\s+/g, ' ').slice(0, 220)}`
        : summarizeObservationLine(
            part.name,
            part.content,
            part.isError,
            callTarget,
            part.images?.length ?? 0,
          );

      // Estimate stub size before writing archive/blobs so we never commit negative savings
      const previewStub = buildMaskStub(obsId, summaryLine, origTokens);
      const previewStubTokens = estimateTextTokens(previewStub) + (part.images?.length ?? 0) * 24;
      if (previewStubTokens >= origTokens) {
        skippedTinyCount++;
        if (isExplicit) {
          skipped.push({
            status: 'skipped',
            seq,
            ref,
            callId: part.callId || undefined,
            slot,
            toolName: part.name,
            target: callTarget,
            reason: `Stub (${previewStubTokens} tok) >= original (${origTokens} tok) — skipped to avoid negative savings`,
          });
        }
        continue;
      }

      const { archiveText, blobPath } = buildArchivePayloadForToolResult(part, store, false);
      const stub = buildMaskStub(obsId, summaryLine, origTokens, blobPath);
      const stubTokens = estimateTextTokens(stub) + (part.images?.length ?? 0) * 24;
      if (stubTokens >= origTokens) {
        skippedTinyCount++;
        if (isExplicit) {
          skipped.push({
            status: 'skipped',
            seq,
            ref,
            callId: part.callId || undefined,
            slot,
            toolName: part.name,
            target: callTarget,
            reason: `Stub (${stubTokens} tok) >= original (${origTokens} tok) — skipped to avoid negative savings`,
          });
        }
        continue;
      }

      const saved = origTokens - stubTokens;
      const obs: ArchivedObservation = {
        obsId,
        sessionId,
        msgSeq: msg.seq,
        toolName: part.name,
        callId: part.callId ?? '',
        summaryLine,
        contentText: blobPath ? archiveText.slice(0, 16_000) : archiveText,
        originalTokens: origTokens,
        stubTokens,
        blobPath,
        createdAt: Date.now(),
      };
      store.saveObservation(obs);
      totalTokensSaved += saved;
      pruned.push({
        status: 'pruned',
        seq,
        ref,
        callId: part.callId || undefined,
        slot,
        obsId,
        toolName: part.name,
        target: callTarget,
        tokensSaved: saved,
        note,
      });
    }
  });

  const discardCount = pruned.filter((p) => !p.note).length;
  const extractCount = pruned.filter((p) => Boolean(p.note)).length;
  return { pruned, skipped, totalTokensSaved, discardCount, extractCount, skippedTinyCount };
}

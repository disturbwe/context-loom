import { createHash } from 'node:crypto';
import type { LoomStore, ObservationMeta } from './store.js';
import { estimateMessageTokens, estimateTextTokens, formatTokenCount } from './tokens.js';
import type {
  ArchivedObservation,
  CanonicalMessage,
  ContextLoomConfig,
  ImagePart,
  MaskEpochResult,
  ToolResultPart,
} from './types.js';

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

function extractCallTarget(argsJson: string): string | undefined {
  if (!argsJson) return undefined;
  let parsed: unknown;
  try {
    parsed = JSON.parse(argsJson);
  } catch {
    return undefined;
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return undefined;
  const obj = parsed as Record<string, unknown>;
  const pathKeys = new Set(['path', 'file_path', 'filePath', 'Path']);
  const candidateKeys = [
    'path',
    'file_path',
    'filePath',
    'Path',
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
    return formatConciseTarget(trimmed, pathKeys.has(key));
  }
  return undefined;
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

  // 1. Locate user turns (for stale inline-image offloading), tool_call targets, and all tool_result coordinates
  const userIndices: number[] = [];
  const toolResultCoords: Array<{ msgIdx: number; partIdx: number }> = [];
  const callTargets = new Map<string, string>();

  for (let i = 0; i < messages.length; i++) {
    const msg = messages[i]!;
    if (msg.role === 'user' && msg.kind !== 'tool_observation') {
      userIndices.push(i);
    }
    for (let j = 0; j < msg.parts.length; j++) {
      const part = msg.parts[j]!;
      if (part.type === 'tool_call' && part.callId) {
        const target = extractCallTarget(part.argsJson);
        if (target) callTargets.set(part.callId, target);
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

  // Estimate already-archived savings OUTSIDE the baseline hot window to determine whether we're under hard pressure.
  const baseProtectedToolSet = buildProtectedToolSet(config.keepRecentToolResults);
  let preliminaryArchivedSavings = 0;
  for (let i = 0; i < messages.length; i++) {
    const msg = messages[i]!;
    if (msg.protected) continue;
    for (let j = 0; j < msg.parts.length; j++) {
      const coord = `${i}:${j}`;
      if (baseProtectedToolSet.has(coord)) continue;
      const part = msg.parts[j]!;
      if (part.type !== 'tool_result' || part.maskedObsId) continue;
      const obsId = deterministicObsId(sessionId, part.name, part.content, part.isError, part.images);
      const archived = existingByObsId.get(obsId);
      if (archived) {
        preliminaryArchivedSavings += Math.max(0, archived.originalTokens - archived.stubTokens);
      }
    }
  }

  const rawCurrentTokens =
    options.currentTotalTokens ?? messages.reduce((acc, m) => acc + (m.tokenEstimate ?? estimateMessageTokens(m)), 0);
  const prelimCurrentTokens = Math.max(0, rawCurrentTokens - preliminaryArchivedSavings);
  const softThreshold = Math.floor(config.contextWindowTokens * config.softWatermarkRatio);
  const hardThreshold = Math.floor(config.contextWindowTokens * config.hardWatermarkRatio);
  const underHardPressure = prelimCurrentTokens >= hardThreshold || Boolean(options.force);

  // Under hard watermark (>=75%): lower min-size threshold to 500 tokens and tighten tool hot window to 8
  // so accumulated medium tool outputs (500-1200 tok) are swept before host truncation.
  const effectiveMinObsTokens = underHardPressure
    ? Math.min(config.minMaskObservationTokens, 500)
    : config.minMaskObservationTokens;
  const keepRecentCount = underHardPressure
    ? Math.max(0, Math.min(config.keepRecentToolResults, 8))
    : Math.max(0, config.keepRecentToolResults);

  // Hot window for tool outputs: ALWAYS checked BEFORE alreadyArchived lookup so newly replayed
  // or repeated identical tool outputs inside the hot window remain verbatim!
  const protectedToolSet = buildProtectedToolSet(keepRecentCount);

  // 3. Pass A: Identify previously archived observations OUTSIDE the hot window so their already-saved
  // raw tokens never inflate effectiveCurrentTokens or the 12% dynamic cache-breakeven threshold.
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
      if (protectedToolSet.has(coord)) continue;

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
      if (archived) {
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
  }

  const currentTokens = Math.max(0, rawCurrentTokens - alreadyArchivedSavings);

  // Pass B: Scan new stale candidates outside the tool hot window
  let newPotentialSavings = 0;

  for (let i = 0; i < messages.length; i++) {
    const msg = messages[i]!;
    if (msg.protected) continue;

    for (let j = 0; j < msg.parts.length; j++) {
      const coord = `${i}:${j}`;
      if (alreadyArchivedCoords.has(coord)) continue;

      const part = msg.parts[j]!;
      if (part.type !== 'tool_result' || part.maskedObsId) continue;

      // Skip protected hot-window tool results and exempt tools (write/edit/ctx_*)
      if (protectedToolSet.has(coord)) continue;
      const lowerName = part.name.toLowerCase();
      if (exemptTools.has(lowerName) || lowerName.startsWith('ctx_') || lowerName.includes('__ctx_')) continue;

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

  // 4. Cache-aware dynamic breakeven gate (using effective post-existing-mask currentTokens)
  const dynamicBreakeven = Math.max(
    config.epochMinSavingsTokens,
    Math.floor(currentTokens * (config.softEpochMinSavingsRatio ?? 0.12)),
  );

  let triggerNewEpoch = false;
  let reason: MaskEpochResult['reason'] = 'below_threshold';

  if (options.force && newPotentialSavings > 0) {
    triggerNewEpoch = true;
    reason = 'forced';
  } else if (currentTokens >= hardThreshold && newPotentialSavings >= Math.min(4_000, config.epochMinSavingsTokens)) {
    // Emergency cliff protection before host truncation
    triggerNewEpoch = true;
    reason = 'soft_watermark';
  } else if (currentTokens >= softThreshold && newPotentialSavings >= dynamicBreakeven) {
    // Above soft watermark: only break prompt cache when batch savings clear dynamic 12% breakeven
    triggerNewEpoch = true;
    reason = 'soft_watermark';
  } else if (newPotentialSavings >= dynamicBreakeven) {
    triggerNewEpoch = true;
    reason = 'epoch_savings_threshold';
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

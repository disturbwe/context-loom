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

function deterministicObsId(sessionId: string, callId: string, toolName: string, content: string): string {
  const anchor =
    callId && !callId.startsWith('p')
      ? `call:${callId}:${toolName}`
      : `hash:${toolName}:${createHash('sha256').update(content).digest('hex').slice(0, 16)}`;
  const hash = createHash('sha256').update(`${sessionId}:${anchor}`).digest('hex').slice(0, 8);
  return `obs_${hash}`;
}

/**
 * Head + tail preview so command errors / exit summaries at the bottom remain visible
 * in the 1-line stub without requiring an extra ctx_restore round-trip.
 */
function summarizeObservationLine(toolName: string, content: string, isError?: boolean): string {
  const nonEmpty = content
    .split('\n')
    .map((l) => l.trim())
    .filter(Boolean);
  const lineCount = content ? content.split('\n').length : 0;
  const statusTag = isError ? 'ERR' : 'OK';

  if (nonEmpty.length === 0) {
    return `${toolName}[${statusTag}, 0L]: (empty)`;
  }

  const head = nonEmpty[0]!.slice(0, 72);
  if (nonEmpty.length <= 2) {
    return `${toolName}[${statusTag}, ${lineCount}L]: ${nonEmpty.join(' | ').slice(0, 140)}`;
  }

  const lastLine = nonEmpty[nonEmpty.length - 1]!.slice(0, 100);
  const prevLine = nonEmpty.length >= 3 ? nonEmpty[nonEmpty.length - 2]! : '';
  const remaining = 120 - lastLine.length - 3;
  const tail =
    prevLine && remaining >= 20
      ? `${prevLine.slice(0, remaining)} / ${lastLine}`
      : lastLine;
  if (tail === head) {
    return `${toolName}[${statusTag}, ${lineCount}L]: ${head}`;
  }
  return `${toolName}[${statusTag}, ${lineCount}L]: ${head} … ${tail}`;
}

function buildMaskStub(obsId: string, summaryLine: string, originalTokens: number, blobPath?: string): string {
  const blobNote = blobPath ? ` | file=${blobPath}` : '';
  return `[ContextLoom archived ${obsId} | ${formatTokenCount(originalTokens)} tok | ${summaryLine}${blobNote} | restore via ctx_restore(id="${obsId}")]`;
}

export interface MaskApplyOptions {
  force?: boolean;
  /** Override soft watermark check using current total conversation tokens. */
  currentTotalTokens?: number;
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

  // 1. Locate user turns (for stale inline-image offloading) and all tool_result coordinates
  const userIndices: number[] = [];
  const toolResultCoords: Array<{ msgIdx: number; partIdx: number }> = [];

  for (let i = 0; i < messages.length; i++) {
    const msg = messages[i]!;
    if (msg.role === 'user' && msg.kind !== 'tool_observation') {
      userIndices.push(i);
    }
    for (let j = 0; j < msg.parts.length; j++) {
      if (msg.parts[j]!.type === 'tool_result') {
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

  // 3. Pass A: Identify previously archived observations first so their already-saved raw tokens
  // NEVER inflate effectiveCurrentTokens or the 12% dynamic cache-breakeven threshold!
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
      const part = msg.parts[j]!;
      if (part.type !== 'tool_result' || part.maskedObsId) continue;

      const obsId = deterministicObsId(sessionId, part.callId || '', part.name, part.content);
      const archived = existingByObsId.get(obsId);
      if (archived) {
        const estSavings = Math.max(0, archived.originalTokens - archived.stubTokens);
        alreadyArchivedSavings += estSavings;
        alreadyArchivedCoords.add(`${i}:${j}`);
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

  const rawCurrentTokens =
    options.currentTotalTokens ?? messages.reduce((acc, m) => acc + (m.tokenEstimate ?? estimateMessageTokens(m)), 0);
  const currentTokens = Math.max(0, rawCurrentTokens - alreadyArchivedSavings);
  const softThreshold = Math.floor(config.contextWindowTokens * config.softWatermarkRatio);
  const hardThreshold = Math.floor(config.contextWindowTokens * config.hardWatermarkRatio);
  const underHardPressure = currentTokens >= hardThreshold || Boolean(options.force);

  // Under hard watermark (>=75%): lower min-size threshold to 500 tokens and tighten tool hot window to 8
  // so accumulated medium tool outputs (500-1200 tok) are swept before host truncation.
  const effectiveMinObsTokens = underHardPressure
    ? Math.min(config.minMaskObservationTokens, 500)
    : config.minMaskObservationTokens;
  const keepRecentCount = underHardPressure
    ? Math.max(0, Math.min(config.keepRecentToolResults, 8))
    : Math.max(0, config.keepRecentToolResults);

  // Hot window for tool outputs: ALWAYS protect the last `keepRecentCount` tool outputs
  // (works cleanly for both multi-turn chats AND single-turn 50-tool-call deep coding runs!)
  const protectedToolSet = new Set<string>();
  for (let k = Math.max(0, toolResultCoords.length - keepRecentCount); k < toolResultCoords.length; k++) {
    const c = toolResultCoords[k]!;
    protectedToolSet.add(`${c.msgIdx}:${c.partIdx}`);
  }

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

      const origTokens = estimateTextTokens(part.content);
      if (origTokens < effectiveMinObsTokens) continue;

      const obsId = deterministicObsId(sessionId, part.callId || '', part.name, part.content);
      const summaryLine = summarizeObservationLine(part.name, part.content, part.isError);
      const stub = buildMaskStub(obsId, summaryLine, origTokens);
      const stubTokens = estimateTextTokens(stub);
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
        const blobPath = store.writeBlob(Buffer.from(part.dataBase64, 'base64'), ext);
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
      let obs: ObservationMeta | undefined = existingByObsId.get(cand.obsId);
      if (!obs) {
        const summaryLine = summarizeObservationLine(part.name, part.content, part.isError);
        const blobPath =
          Buffer.byteLength(part.content, 'utf8') > 64 * 1024
            ? store.writeBlob(part.content, 'txt')
            : undefined;
        const stub = buildMaskStub(cand.obsId, summaryLine, cand.originalTokens, blobPath);
        const stubTokens = estimateTextTokens(stub);
        const fullObs: ArchivedObservation = {
          obsId: cand.obsId,
          sessionId,
          msgSeq: cand.msgSeq,
          toolName: part.name,
          callId: part.callId,
          summaryLine,
          contentText: blobPath ? part.content.slice(0, 32_768) : part.content,
          originalTokens: cand.originalTokens,
          stubTokens,
          blobPath,
          createdAt: Date.now(),
        };
        store.saveObservation(fullObs);
        obs = fullObs;
        existingByObsId.set(obs.obsId, obs);
      }

      const stub = buildMaskStub(obs.obsId, obs.summaryLine, obs.originalTokens, obs.blobPath);
      maskedCount++;
      tokensSaved += Math.max(0, obs.originalTokens - obs.stubTokens);
      obsIds.push(obs.obsId);

      const offloadedImages = part.images?.map((img) => {
        if (!img.dataBase64) return img;
        const ext = (img.mimeType.split('/')[1] || 'png').replace(/[^a-z0-9]/gi, '');
        const blobPath = store.writeBlob(Buffer.from(img.dataBase64, 'base64'), ext);
        return {
          type: 'image' as const,
          mimeType: img.mimeType,
          blobRef: blobPath,
          sizeBytes: img.sizeBytes ?? Math.floor((img.dataBase64.length * 3) / 4),
        };
      });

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
    },
  };
}

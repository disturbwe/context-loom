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
  skill: 0.65,
};

const FIRST_TIME_OFFLOAD_TOOLS = new Set([
  'run_command',
  'bash',
  'sh',
  'shell',
  'exec',
  'execute',
  'execute_command',
  'terminal',
  'command',
]);

export interface FirstTimeOffloadResult {
  count: number;
  tokensSaved: number;
  obsIds: string[];
  summaries: string[];
}

interface DedupedLineEntry {
  text: string;
  origLineNo: number; // 1-based line number in raw untouched output
}

interface DedupCommandNoiseResult {
  entries: DedupedLineEntry[];
  text: string;
  origLineCount: number;
  collapsedRuns: number;
  collapsedLines: number;
  crOverwriteCount: number;
  changed: boolean;
}

const ISO_TS_PREFIX_RE = /^\s*(?:\[\s*)?\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:?\d{2})?(?:\s*\])?\s*/;
const TIME_TS_PREFIX_RE = /^\s*(?:\[\s*)?\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:\s*\])?\s*/;
const PROGRESS_PCT_RE = /\b\d{1,3}(?:\.\d+)?%/g;

const MIDDLE_ERROR_LINE_RE =
  /(?:\b(?:ERROR|FATAL|PANIC|FAIL|FAILED|FAILURE|AssertionError|TypeError|ReferenceError|SyntaxError|RangeError|Exception|BUILD FAILED)\b|Traceback \(most recent call last\)|error\s+TS\d+|error\[E\d+\]|Caused by:|---\s*FAIL:|\bExpected:|\bReceived:|[\u2715\u2717]|segmentation fault|exit code\s+[1-9]\d*)/i;

const STRICT_CASE_ERROR_KEYWORDS_RE =
  /\b(?:ERROR|FATAL|PANIC|FAIL|FAILED|FAILURE|BUILD FAILED|AssertionError|TypeError|ReferenceError|SyntaxError|RangeError|Exception)\b|Traceback \(most recent call last\)|error\s+TS\d+|error\[E\d+\]|Caused by:|---\s*FAIL:|\bExpected:|\bReceived:|[\u2715\u2717]|segmentation fault|exit code\s+[1-9]\d*/;

function isHighSignalErrorLine(line: string): boolean {
  if (!MIDDLE_ERROR_LINE_RE.test(line)) return false;
  if (STRICT_CASE_ERROR_KEYWORDS_RE.test(line)) return true;
  // Allow case-insensitive match for specific explicit failure phrases only
  return /segmentation fault|exit code\s+[1-9]\d*|traceback \(most recent call last\)|caused by:/i.test(line);
}

function normalizeDedupKey(line: string): string {
  const withoutTs = line.replace(ISO_TS_PREFIX_RE, '').replace(TIME_TS_PREFIX_RE, '');
  return withoutTs.replace(PROGRESS_PCT_RE, '<PCT>').trimEnd();
}

/**
 * Lightweight noise & progress-bar folding applied ONLY when generating the model-visible
 * preview for oversized command outputs (>= firstTimeOffloadMinTokens). The untouched raw
 * output is always persisted verbatim in SQLite / blob storage first.
 */
function dedupeCommandNoise(rawContent: string): DedupCommandNoiseResult {
  const rawLines = rawContent.split('\n');
  const origLineCount = rawLines.length;
  let crOverwriteCount = 0;

  const cleaned: DedupedLineEntry[] = [];
  for (let i = 0; i < rawLines.length; i++) {
    let line = rawLines[i]!;
    // Strip standard Windows CRLF trailing CR
    if (line.endsWith('\r')) {
      line = line.slice(0, -1);
    }
    if (line.includes('\r')) {
      const segments = line.split('\r');
      let lastNonEmpty = '';
      for (let s = segments.length - 1; s >= 0; s--) {
        if (segments[s]!.length > 0) {
          lastNonEmpty = segments[s]!;
          break;
        }
      }
      line = lastNonEmpty;
      crOverwriteCount++;
    }
    cleaned.push({ text: line, origLineNo: i + 1 });
  }

  const entries: DedupedLineEntry[] = [];
  let collapsedRuns = 0;
  let collapsedLines = 0;
  let idx = 0;

  while (idx < cleaned.length) {
    const startKey = normalizeDedupKey(cleaned[idx]!.text);
    if (!startKey) {
      entries.push(cleaned[idx]!);
      idx++;
      continue;
    }
    let end = idx + 1;
    while (end < cleaned.length && normalizeDedupKey(cleaned[end]!.text) === startKey) {
      end++;
    }
    const runLen = end - idx;
    if (runLen >= 4) {
      const last = cleaned[end - 1]!;
      entries.push({
        text: `${last.text} [×${runLen} repeats]`,
        origLineNo: cleaned[idx]!.origLineNo,
      });
      collapsedRuns++;
      collapsedLines += runLen - 1;
    } else {
      for (let j = idx; j < end; j++) {
        entries.push(cleaned[j]!);
      }
    }
    idx = end;
  }

  const text = entries.map((e) => e.text).join('\n');
  return {
    entries,
    text,
    origLineCount,
    collapsedRuns,
    collapsedLines,
    crOverwriteCount,
    changed: collapsedLines > 0 || crOverwriteCount > 0,
  };
}

interface MiddleExcerptResult {
  blockText: string;
  totalMatches: number;
  shownLines: number;
}

const MIDDLE_EXCERPT_MAX_LINES = 30;
const MIDDLE_EXCERPT_MAX_CHARS = 2_400;
const MIDDLE_EXCERPT_CONTEXT_LINES = 3;

function extractMiddleErrorExcerpts(
  entries: readonly DedupedLineEntry[],
  middleStart: number,
  middleEnd: number,
): MiddleExcerptResult | null {
  if (middleStart >= middleEnd) return null;

  const matchIndices: number[] = [];
  for (let i = middleStart; i < middleEnd; i++) {
    if (isHighSignalErrorLine(entries[i]!.text)) {
      matchIndices.push(i);
    }
  }
  if (matchIndices.length === 0) return null;

  // Build ±3 context windows and merge adjacent/overlapping spans
  const merged: Array<{ start: number; end: number; matchCount: number }> = [];
  for (const idx of matchIndices) {
    const start = Math.max(middleStart, idx - MIDDLE_EXCERPT_CONTEXT_LINES);
    const end = Math.min(middleEnd - 1, idx + MIDDLE_EXCERPT_CONTEXT_LINES);
    const prev = merged[merged.length - 1];
    if (prev && start <= prev.end + 1) {
      prev.end = Math.max(prev.end, end);
      prev.matchCount++;
    } else {
      merged.push({ start, end, matchCount: 1 });
    }
  }

  const formatBlockLines = (span: { start: number; end: number }): string[] => {
    const out: string[] = [];
    for (let i = span.start; i <= span.end; i++) {
      const e = entries[i]!;
      out.push(`L${e.origLineNo}: ${e.text}`);
    }
    return out;
  };

  // Prioritize earliest root-cause blocks + last 1-2 blocks when matches exceed budget
  const totalLinesAll = merged.reduce((sum, s) => sum + (s.end - s.start + 1), 0);
  const selectedIndices = new Set<number>();
  let usedLines = 0;
  let usedChars = 0;

  const trySelect = (spanIdx: number): boolean => {
    if (selectedIndices.has(spanIdx)) return true;
    const lines = formatBlockLines(merged[spanIdx]!);
    const charCost = lines.reduce((sum, l) => sum + l.length + 1, 0);
    if (usedLines + lines.length > MIDDLE_EXCERPT_MAX_LINES || usedChars + charCost > MIDDLE_EXCERPT_MAX_CHARS) {
      return false;
    }
    selectedIndices.add(spanIdx);
    usedLines += lines.length;
    usedChars += charCost;
    return true;
  };

  if (totalLinesAll <= MIDDLE_EXCERPT_MAX_LINES) {
    for (let i = 0; i < merged.length; i++) {
      if (!trySelect(i)) break;
    }
  } else {
    // Reserve room for the final 1-2 failure blocks when multiple spans exist
    const tailReserveIndices: number[] = [];
    if (merged.length >= 2) tailReserveIndices.push(merged.length - 1);
    if (merged.length >= 4) tailReserveIndices.push(merged.length - 2);
    for (const ti of tailReserveIndices.reverse()) {
      trySelect(ti);
    }
    for (let i = 0; i < merged.length; i++) {
      if (!trySelect(i)) break;
    }
  }

  const orderedSelected = [...selectedIndices].sort((a, b) => a - b);
  let shownLines = 0;
  let shownMatches = 0;
  const bodyParts: string[] = [];

  if (orderedSelected.length > 0) {
    for (let k = 0; k < orderedSelected.length; k++) {
      const spanIdx = orderedSelected[k]!;
      if (k > 0 && spanIdx > orderedSelected[k - 1]! + 1) {
        bodyParts.push('...');
      }
      const span = merged[spanIdx]!;
      shownMatches += span.matchCount;
      const lines = formatBlockLines(span);
      shownLines += lines.length;
      bodyParts.push(...lines);
    }
  } else {
    // Single massive merged span exceeds budget: slice the first lines up to budget
    const firstMatch = matchIndices[0]!;
    const sliceStart = Math.max(middleStart, firstMatch - 1);
    for (let i = sliceStart; i < middleEnd && shownLines < MIDDLE_EXCERPT_MAX_LINES; i++) {
      const e = entries[i]!;
      const lineStr = `L${e.origLineNo}: ${e.text.length > 240 ? `${e.text.slice(0, 240)}…` : e.text}`;
      if (usedChars + lineStr.length + 1 > MIDDLE_EXCERPT_MAX_CHARS) break;
      bodyParts.push(lineStr);
      usedChars += lineStr.length + 1;
      shownLines++;
      if (isHighSignalErrorLine(e.text)) shownMatches++;
    }
  }

  const omittedMatches = Math.max(0, matchIndices.length - shownMatches);
  const header =
    `--- [Middle Error/Failure Excerpts: ${matchIndices.length} matches, showing ${shownLines} lines` +
    `${omittedMatches > 0 ? `, ${omittedMatches} matches omitted` : ''}] ---`;

  return {
    blockText: [header, ...bodyParts].join('\n'),
    totalMatches: matchIndices.length,
    shownLines,
  };
}

function buildFirstTimeOffloadPreview(params: {
  obsId: string;
  toolName: string;
  content: string;
  originalTokens: number;
  blobPath?: string;
  headLines: number;
  tailLines: number;
  maxPreviewChars: number;
  callTarget?: string;
}): string {
  const { obsId, toolName, content, originalTokens, blobPath, headLines, tailLines, maxPreviewChars, callTarget } =
    params;
  const deduped = dedupeCommandNoise(content);
  const targetSuffix = callTarget ? ` (${callTarget})` : '';
  const blobSuffix = blobPath ? ` | file=${blobPath}` : '';
  const footer = `[Restore verbatim or search: ctx_restore(id="${obsId}", query="...")]`;

  // Fast path: if progress-bar / repeat folding alone shrank the output substantially under budget,
  // keep the full deduped text cleanly without head/tail truncation.
  const dedupedTokens = estimateTextTokens(deduped.text);
  if (
    deduped.changed &&
    dedupedTokens < originalTokens * 0.6 &&
    deduped.text.length <= Math.max(400, maxPreviewChars - 320)
  ) {
    const header =
      `[ContextLoom first-time deduped ${obsId} | ${toolName}${targetSuffix} | ` +
      `${deduped.origLineCount}L -> ${deduped.entries.length}L ` +
      `(${deduped.collapsedLines} repeated / ${deduped.crOverwriteCount} progress lines folded) / ` +
      `~${formatTokenCount(originalTokens)} tok${blobSuffix}]`;
    return [header, deduped.text, footer].join('\n');
  }

  const entries = deduped.entries;
  const totalLines = entries.length;
  const dedupNote = deduped.changed
    ? ` | deduped ${deduped.origLineCount}L->${totalLines}L`
    : ` | ${totalLines}L`;
  const header = `[ContextLoom first-time offloaded ${obsId} | ${toolName}${targetSuffix}${dedupNote} / ~${formatTokenCount(originalTokens)} tok${blobSuffix}]`;

  const middleAvailable =
    totalLines > headLines + tailLines
      ? extractMiddleErrorExcerpts(entries, headLines, totalLines - tailLines)
      : null;

  const middleCharReserve = middleAvailable ? middleAvailable.blockText.length + 120 : 0;
  const overhead = header.length + footer.length + 160 + middleCharReserve;
  const bodyBudget = Math.max(400, maxPreviewChars - overhead);
  const headBudget = Math.floor(bodyBudget * 0.42);
  const tailBudget = Math.max(200, bodyBudget - headBudget);

  let headText = '';
  let keptHead = 0;
  if (totalLines <= headLines + tailLines) {
    headText = deduped.text.slice(0, headBudget);
    keptHead = headText.split('\n').length;
  } else {
    const rawHead = entries
      .slice(0, headLines)
      .map((e) => e.text)
      .join('\n');
    headText = rawHead.length > headBudget ? `${rawHead.slice(0, headBudget)}…` : rawHead;
    keptHead = headText.split('\n').length;
  }

  let tailText = '';
  let keptTail = 0;
  if (totalLines > headLines + tailLines) {
    const rawTail = entries
      .slice(-tailLines)
      .map((e) => e.text)
      .join('\n');
    tailText = rawTail.length > tailBudget ? `…${rawTail.slice(-tailBudget)}` : rawTail;
    keptTail = tailText.split('\n').length;
  } else if (deduped.text.length > headBudget) {
    const tailSlice = deduped.text.slice(-tailBudget);
    tailText = `…${tailSlice}`;
    keptTail = tailSlice.split('\n').length;
  }

  const omittedLines = Math.max(0, totalLines - keptHead - keptTail);
  const omittedChars = Math.max(0, deduped.text.length - headText.length - tailText.length);
  const omittedTokens = estimateTextTokens('x'.repeat(omittedChars));
  const divider = `... [omitted ${omittedLines} lines / ${omittedChars} chars / ~${formatTokenCount(omittedTokens)} tok] ...`;

  const sections = [header, headText];
  if (middleAvailable) {
    sections.push(divider, middleAvailable.blockText);
  } else {
    sections.push(divider);
  }
  if (tailText) sections.push(tailText);
  sections.push(footer);
  return sections.join('\n');
}

/**
 * First-Time Command Log Offload (OpenAI "Keep the prefix unchanged" compliant):
 * Only intercepts brand-new trailing command/terminal outputs (`idx > lastAssistantIdx`)
 * BEFORE they enter the model prefix for the first time. Emits a byte-stable head+tail
 * preview stored in `obs.stubText` so subsequent turns replay the exact same bytes with
 * zero prefix invalidation and zero dropped reasoning items.
 */
export function applyFirstTimeCommandOffload(
  sessionId: string,
  messages: readonly CanonicalMessage[],
  store: LoomStore,
  config: ContextLoomConfig,
  options: { dryRun?: boolean } = {},
): { messages: CanonicalMessage[]; result: FirstTimeOffloadResult } {
  const empty: FirstTimeOffloadResult = { count: 0, tokensSaved: 0, obsIds: [], summaries: [] };
  if (config.firstTimeOffloadEnabled === false) {
    return { messages: messages as CanonicalMessage[], result: empty };
  }

  let lastAssistantIdx = -1;
  for (let i = messages.length - 1; i >= 0; i--) {
    if (messages[i]!.role === 'assistant') {
      lastAssistantIdx = i;
      break;
    }
  }
  // If no trailing messages follow the last assistant message, nothing is brand-new.
  if (lastAssistantIdx >= messages.length - 1) {
    return { messages: messages as CanonicalMessage[], result: empty };
  }

  const minTokens = config.firstTimeOffloadMinTokens ?? 16_000;
  const headLines = Math.max(1, config.firstTimeOffloadHeadLines ?? 40);
  const tailLines = Math.max(1, config.firstTimeOffloadTailLines ?? 60);
  const maxPreviewChars = Math.max(800, config.firstTimeOffloadMaxPreviewChars ?? 8_000);

  // Only trailing command results need their call arguments or archive metadata.
  const targets = new Set<string>();
  for (let i = lastAssistantIdx + 1; i < messages.length; i++) {
    const msg = messages[i]!;
    if (msg.protected || msg.kind === 'folded_block') continue;
    for (const p of msg.parts) {
      if (p.type === 'tool_result' && !p.maskedObsId && FIRST_TIME_OFFLOAD_TOOLS.has(p.name.trim().toLowerCase())) {
        targets.add(p.callId);
      }
    }
  }
  if (!targets.size) return { messages: messages as CanonicalMessage[], result: empty };

  const callTargets = new Map<string, string>();
  for (const msg of messages) {
    for (const p of msg.parts) {
      if (p.type === 'tool_call' && p.callId && targets.has(p.callId)) {
        const info = extractCallTargetInfo(p.argsJson);
        if (info.concise) callTargets.set(p.callId, info.concise);
      }
    }
  }

  let existingByObsId: Map<string, ObservationMeta> | undefined;

  let count = 0;
  let tokensSaved = 0;
  const obsIds: string[] = [];
  const summaries: string[] = [];
  let anyMsgChanged = false;

  const outMessages: CanonicalMessage[] = messages.map((msg, msgIdx) => {
    // Strictly trailing tool outputs not yet seen by the upstream model
    if (msgIdx <= lastAssistantIdx || msg.protected || msg.kind === 'folded_block') {
      return msg;
    }

    let msgChanged = false;
    const newParts = msg.parts.map((part) => {
      if (part.type !== 'tool_result' || part.maskedObsId) return part;
      const lowerName = part.name.trim().toLowerCase();
      if (!FIRST_TIME_OFFLOAD_TOOLS.has(lowerName)) return part;

      const origTokens = estimateTextTokens(part.content);
      if (origTokens < minTokens) return part;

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

      existingByObsId ??= new Map(store.listObservationMetas(sessionId).map(obs => [obs.obsId, obs]));
      const existing = existingByObsId.get(obsId);
      if (existing?.stubText) {
        msgChanged = true;
        anyMsgChanged = true;
        return {
          ...part,
          content: existing.stubText,
          maskedObsId: existing.obsId,
          originalTokens: existing.originalTokens,
        };
      }

      const { archiveText, blobPath } = buildArchivePayloadForToolResult(part, store, Boolean(options.dryRun));
      const previewText = buildFirstTimeOffloadPreview({
        obsId,
        toolName: part.name,
        content: part.content,
        originalTokens: origTokens,
        blobPath,
        headLines,
        tailLines,
        maxPreviewChars,
        callTarget,
      });
      const previewTokens = estimateTextTokens(previewText);
      // Net-savings guard: skip if preview is not meaningfully smaller (< 60% of original)
      if (previewTokens >= origTokens * 0.6) {
        return part;
      }

      const summaryLine = summarizeObservationLine(
        part.name,
        part.content,
        part.isError,
        callTarget,
        part.images?.length ?? 0,
      );
      const inlineContentText = blobPath ? archiveText.slice(0, 32_768) : archiveText;
      const fullObs: ArchivedObservation = {
        obsId,
        sessionId,
        msgSeq: msg.seq,
        toolName: part.name,
        callId: part.callId ?? '',
        summaryLine,
        contentText: inlineContentText,
        originalTokens: origTokens,
        stubTokens: previewTokens,
        blobPath,
        stubText: previewText,
        createdAt: Date.now(),
      };
      if (!options.dryRun) {
        store.saveObservation(fullObs);
      }
      existingByObsId.set(obsId, fullObs);

      const saved = Math.max(0, origTokens - previewTokens);
      count++;
      tokensSaved += saved;
      obsIds.push(obsId);
      if (summaries.length < 6) {
        summaries.push(`${obsId} ${part.name}${callTarget ? `(${callTarget})` : ''} -${formatTokenCount(saved)} tok`);
      }

      msgChanged = true;
      anyMsgChanged = true;
      return {
        ...part,
        content: previewText,
        maskedObsId: obsId,
        originalTokens: origTokens,
      };
    });

    if (!msgChanged) return msg;
    const updated: CanonicalMessage = { ...msg, parts: newParts };
    updated.tokenEstimate = estimateMessageTokens(updated);
    return updated;
  });

  return {
    messages: anyMsgChanged ? outMessages : (messages as CanonicalMessage[]),
    result: { count, tokensSaved, obsIds, summaries },
  };
}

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

type SkillPathState = 'active' | 'stale' | 'skill' | undefined;

function getSkillPathState(
  fullPath: string | undefined,
  originMsgIdx: number,
  messageCount: number,
  skillPathRegexes: readonly RegExp[],
  lastReadMsgIdxByPath: ReadonlyMap<string, number>,
  hotWindowMessages: number,
): SkillPathState {
  if (!fullPath || !isExemptPath(fullPath, skillPathRegexes)) return undefined;
  const pathKey = normalizePathKey(fullPath);
  if ((lastReadMsgIdxByPath.get(pathKey) ?? -1) > originMsgIdx) return 'stale';
  return messageCount - 1 - originMsgIdx < Math.max(0, hotWindowMessages) ? 'active' : 'skill';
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
  coldSweep?: boolean;
  flushPending?: (activeTokens: number) => boolean;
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
  const skillPathRegexes = compileExemptPathRegexes(config.skillPathPatterns);
  const autoMode = config.autoMaskMode ?? 'emergency';

  // 1. Locate user turns (for stale inline-image offloading), tool_call targets/paths, and all tool_result coordinates
  const userIndices: number[] = [];
  const toolResultCoords: Array<{ msgIdx: number; partIdx: number }> = [];
  const callTargets = new Map<string, string>();
  const callFullPaths = new Map<string, string>();
  const callMsgIdx = new Map<string, number>();
  const lastReadMsgIdxByPath = new Map<string, number>();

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
        callMsgIdx.set(part.callId, i);
        if (READ_TOOL_NAMES.has(part.name.trim().toLowerCase()) && info.fullPath) {
          lastReadMsgIdxByPath.set(normalizePathKey(info.fullPath), i);
        }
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
  if (options.flushPending?.(prelimCurrentTokens)) {
    for (const obs of store.listObservationMetas(sessionId)) existingByObsId.set(obs.obsId, obs);
  }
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
      const skillState = getSkillPathState(
        callFullPath,
        (part.callId ? callMsgIdx.get(part.callId) : undefined) ?? i,
        messages.length,
        skillPathRegexes,
        lastReadMsgIdxByPath,
        config.skillHotWindowMessages ?? 18,
      );
      if (!exactPrunedMatch && skillState === 'active') continue;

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
  const emergency = autoMode !== 'manual' && currentTokens >= emergencyThreshold;
  const reserve: Candidate[] = [];
  const keepCritical = buildProtectedToolSet(Math.min(2, keepRecentCount));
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

        // Skip protected hot-window tool results and exempt tools (write/edit/ctx_*).
        const recent = protectedToolSet.has(coord);
        if (recent && (!emergency || keepCritical.has(coord))) continue;
        const lowerName = part.name.toLowerCase();
        if (exemptTools.has(lowerName) || lowerName.startsWith('ctx_') || lowerName.includes('__ctx_')) continue;
        const callFullPath = part.callId ? callFullPaths.get(part.callId) : undefined;
        if (isExemptPath(callFullPath, exemptPathRegexes)) continue;
        const skillState = getSkillPathState(
          callFullPath,
          (part.callId ? callMsgIdx.get(part.callId) : undefined) ?? i,
          messages.length,
          skillPathRegexes,
          lastReadMsgIdxByPath,
          config.skillHotWindowMessages ?? 18,
        );
        if (skillState === 'active') continue;

        const inlineImageCount = (part.images ?? []).filter((img) => Boolean(img.dataBase64) || !img.blobRef).length;
        const imageTokens = inlineImageCount * 1_250;
        const origTokens = estimateTextTokens(part.content) + imageTokens;
        if (origTokens < effectiveMinObsTokens && (!emergency || origTokens < MIN_PRUNE_TOKENS)) continue;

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

        const secondPass = recent || origTokens < effectiveMinObsTokens;
        (secondPass ? reserve : candidates).push({
          msgIdx: i,
          partIdx: j,
          obsId,
          originalTokens: origTokens,
          estimatedSavings: savings,
          part,
          msgSeq: msg.seq,
          alreadyArchived: false,
        });
        if (!secondPass) newPotentialSavings += savings;
      }
    }
  }

  // Spend the smallest possible part of the hot tail, oldest first, only if the normal pass falls short.
  const target = Math.floor(config.contextWindowTokens * 0.85);
  for (const c of reserve) {
    if (currentTokens - newPotentialSavings <= target) break;
    candidates.push(c);
    newPotentialSavings += c.estimatedSavings;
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
  } else if (options.coldSweep && newPotentialSavings > 0) {
    triggerNewEpoch = true;
    reason = 'cold_cache_sweep';
  } else if (emergency && newPotentialSavings > 0) {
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

      const stub = obs.stubText ?? buildMaskStub(obs.obsId, obs.summaryLine, obs.originalTokens, obs.blobPath);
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
  pending: readonly PruneEntryResult[] = [],
): PrunableOutputMeta[] {
  const exemptTools = new Set((config.exemptMaskTools ?? []).map((t) => t.toLowerCase()));
  const exemptPathRegexes = compileExemptPathRegexes(config.exemptMaskPathPatterns);
  const skillPathRegexes = compileExemptPathRegexes(config.skillPathPatterns);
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
      if (pending.some(p => p.obsId === obsId && p.callId === part.callId && p.seq === msg.seq)) continue;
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
      const skillState = getSkillPathState(
        fullPath,
        originMsgIdx,
        messages.length,
        skillPathRegexes,
        lastReadMsgIdxByPath,
        config.skillHotWindowMessages ?? 18,
      );
      if (skillState === 'active') continue;
      const noiseTag = skillState === 'stale' || skillState === 'skill'
        ? skillState
        : classifyNoiseTag(part.name, fullPath, originMsgIdx);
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
  batch: { pending?: PruneEntryResult[]; deferBelow?: number } = {},
): PruneResult {
  const exemptTools = new Set((config.exemptMaskTools ?? []).map((t) => t.toLowerCase()));
  const exemptPathRegexes = compileExemptPathRegexes(config.exemptMaskPathPatterns);
  const skillPathRegexes = compileExemptPathRegexes(config.skillPathPatterns);
  const callTargets = new Map<string, string>();
  const callFullPaths = new Map<string, string>();
  const callMsgIdx = new Map<string, number>();
  const lastReadMsgIdxByPath = new Map<string, number>();
  const bySeq = new Map<number, CanonicalMessage>();

  interface IndexedToolResult {
    msg: CanonicalMessage;
    msgIdx: number;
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

  for (let msgIdx = 0; msgIdx < messages.length; msgIdx++) {
    const msg = messages[msgIdx]!;
    bySeq.set(msg.seq, msg);
    for (const p of msg.parts) {
      if (p.type === 'tool_call' && p.callId) {
        const info = extractCallTargetInfo(p.argsJson);
        if (info.concise) callTargets.set(p.callId, info.concise);
        if (info.fullPath) callFullPaths.set(p.callId, info.fullPath);
        callMsgIdx.set(p.callId, msgIdx);
        if (READ_TOOL_NAMES.has(p.name.trim().toLowerCase()) && info.fullPath) {
          lastReadMsgIdxByPath.set(normalizePathKey(info.fullPath), msgIdx);
        }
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
        msgIdx,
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

  // Re-resolve queued refs against this timeline. A rewind may reuse both seq and callId.
  const expected = new Map<string, string>();
  for (const p of batch.pending ?? []) {
    const key = `${p.seq}#${p.slot}`;
    const entry = indexedByRef.get(key);
    if (!entry || entry.part.callId !== p.callId || !p.obsId) continue;
    const requested = explicitEntries.get(key);
    if (requested) {
      requested.note ??= p.note;
      continue;
    }
    expected.set(key, p.obsId);
    addExplicitEntry(entry, p.note);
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

  const existing = new Map(store.listObservationMetas(sessionId).map(obs => [obs.obsId, obs]));
  const ready: Array<{ part: ToolResultPart; summaryLine: string; origTokens: number; result: PruneEntryResult }> = [];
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
      // Bulk throughSeq never touches permanently exempt global rule files.
      continue;
    }
    if (!isExplicit) {
      const skillState = getSkillPathState(
        fullPath,
        (part.callId ? callMsgIdx.get(part.callId) : undefined) ?? entry.msgIdx,
        messages.length,
        skillPathRegexes,
        lastReadMsgIdxByPath,
        config.skillHotWindowMessages ?? 18,
      );
      if (skillState === 'active') continue;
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

    if (expected.has(entry.key) && expected.get(entry.key) !== obsId) continue;
    const archived = existing.get(obsId);
    if (archived && (part.callId ? archived.callId === part.callId : archived.msgSeq === seq)) {
      if (isExplicit) skipped.push({ status: 'skipped', seq, ref, reason: 'Already pruned' });
      continue;
    }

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

    ready.push({
      part, summaryLine, origTokens,
      result: { status: 'queued', seq, ref, slot, callId: part.callId, obsId, toolName: part.name,
        target: callTarget, tokensSaved: origTokens - previewStubTokens, note },
    });
  }
  const projected = ready.reduce((sum, item) => sum + item.result.tokensSaved!, 0);
  if (ready.length === 0 || projected < (batch.deferBelow ?? 0)) {
    return { queued: ready.map(item => item.result), pruned, skipped, totalTokensSaved, skippedTinyCount };
  }
  store.runInTransaction(() => {
    for (const { part, summaryLine, origTokens, result } of ready) {
      const { seq, ref } = result;
      const obsId = result.obsId!;
      const { archiveText, blobPath } = buildArchivePayloadForToolResult(part, store, false);
      const stub = buildMaskStub(obsId, summaryLine, origTokens, blobPath);
      const stubTokens = estimateTextTokens(stub) + (part.images?.length ?? 0) * 24;
      if (stubTokens >= origTokens) {
        skippedTinyCount++;
        skipped.push({ status: 'skipped', seq, ref, reason: 'Stub larger than original' });
        continue;
      }

      const saved = origTokens - stubTokens;
      const obs: ArchivedObservation = {
        obsId,
        sessionId,
        msgSeq: seq,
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
      pruned.push({ ...result, status: 'pruned', tokensSaved: saved });
    }
  });

  const discardCount = pruned.filter((p) => !p.note).length;
  const extractCount = pruned.filter((p) => Boolean(p.note)).length;
  return { pruned, skipped, totalTokensSaved, discardCount, extractCount, skippedTinyCount };
}

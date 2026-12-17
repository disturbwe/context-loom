import { createHash } from 'node:crypto';
import type { AnchoredLedger } from './ledger.js';
import { snapRangeToAtomicBounds } from './sanitizer.js';
import type { LoomStore } from './store.js';
import { estimateConversationTokens, estimateTextTokens } from './tokens.js';
import type {
  CanonicalMessage,
  ContextLoomConfig,
  FoldBatchResult,
  FoldRangeInput,
  FoldRangeOutcome,
  FoldedBlock,
} from './types.js';

function nextBlockId(sessionId: string, startSeq: number, endSeq: number, existingCount: number): string {
  const short = createHash('sha256')
    .update(`${sessionId}:${startSeq}:${endSeq}:${existingCount}`)
    .digest('hex')
    .slice(0, 6);
  return `blk_${existingCount + 1}_${short}`;
}

/**
 * Parse compact text-block syntax (`12-45 Auth fix\nsummary...`) OR structured array into FoldRangeInput[].
 */
export function parseFoldInput(input: string | FoldRangeInput[]): FoldRangeInput[] {
  if (Array.isArray(input)) return input;
  const trimmed = input.trim();
  if (!trimmed) return [];

  if (trimmed.startsWith('[')) {
    try {
      const parsed = JSON.parse(trimmed) as FoldRangeInput[];
      if (Array.isArray(parsed)) return parsed;
    } catch {
      // fall through to header-line parser
    }
  }

  const ranges: FoldRangeInput[] = [];
  const headerRe = /^(?:(?:seq\s+)?m?0*(\d+)\s*[-–—]\s*m?0*(\d+))(?:\s+(.*))?$/i;
  let current: { startSeq: number; endSeq: number; topic: string; lines: string[] } | null = null;

  for (const line of trimmed.split('\n')) {
    const m = headerRe.exec(line.trim());
    if (m) {
      if (current) {
        ranges.push({
          startSeq: current.startSeq,
          endSeq: current.endSeq,
          topic: current.topic || undefined,
          summary: current.lines.join('\n').trim(),
        });
      }
      current = {
        startSeq: Number(m[1]),
        endSeq: Number(m[2]),
        topic: (m[3] ?? '').trim(),
        lines: [],
      };
    } else if (current) {
      current.lines.push(line);
    }
  }

  if (current) {
    ranges.push({
      startSeq: current.startSeq,
      endSeq: current.endSeq,
      topic: current.topic || undefined,
      summary: current.lines.join('\n').trim(),
    });
  }

  return ranges;
}

/**
 * Tier-2 Partial-Commit Span Folder.
 *
 * CRITICAL FIXES vs billion-context:
 * 1. Partial commit: each range is validated & committed independently — one invalid range NEVER fails the batch.
 * 2. No 8,000-char evidence budget deadlock: active objectives live in the bounded AnchoredLedger instead of
 *    snowballing verbatim quotes inside every compressed block.
 * 3. Overflow spill-to-file: if a summary exceeds `config.maxSummaryChars`, the full text is persisted in blobs/
 *    and a bounded summary + file pointer is committed instead of rejecting the fold.
 * 4. Atomic boundary snapping: ranges automatically expand to keep tool_call ↔ tool_result pairs intact.
 */
function fingerprintMessage(msg: CanonicalMessage): string {
  const partsSig = msg.parts
    .map((p) => {
      switch (p.type) {
        case 'text':
          return `t:${p.text.slice(0, 120)}`;
        case 'tool_call':
          return `tc:${p.callId}:${p.name}`;
        case 'tool_result':
          return `tr:${p.callId}:${p.name}:${p.content.slice(0, 80)}`;
        case 'reasoning':
          return `r:${p.text.slice(0, 60)}`;
        case 'image':
          return `img:${p.mimeType}:${p.blobRef ?? p.uri ?? ''}`;
      }
    })
    .join('|');
  return `${msg.role}#${partsSig}`;
}

interface BlockAnchorSignature {
  length: number;
  first: string;
  middle: string;
  last: string;
}

const blockAnchorCache = new Map<string, BlockAnchorSignature | null>();

function getBlockAnchorSignature(block: FoldedBlock): BlockAnchorSignature | null {
  const cacheKey = `${block.sessionId}:${block.blockId}:${block.createdAt}`;
  if (blockAnchorCache.has(cacheKey)) {
    return blockAnchorCache.get(cacheKey)!;
  }
  try {
    const parsed = JSON.parse(block.originalMessagesJson) as CanonicalMessage[];
    if (!Array.isArray(parsed) || parsed.length === 0) {
      blockAnchorCache.set(cacheKey, null);
      return null;
    }
    const sig: BlockAnchorSignature = {
      length: parsed.length,
      first: fingerprintMessage(parsed[0]!),
      middle: fingerprintMessage(parsed[Math.floor(parsed.length / 2)]!),
      last: fingerprintMessage(parsed[parsed.length - 1]!),
    };
    blockAnchorCache.set(cacheKey, sig);
    return sig;
  } catch {
    blockAnchorCache.set(cacheKey, null);
    return null;
  }
}

/**
 * Verifies that a persisted FoldedBlock still corresponds to the EXACT messages at
 * `startSeq..endSeq` in the current timeline. Prevents pre-compaction or pre-branch
 * blocks from ever swallowing unrelated new messages after host compaction resets seq!
 */
export function doesBlockMatchTimeline(
  messages: readonly CanonicalMessage[],
  block: FoldedBlock,
): boolean {
  const slice = messages.filter((m) => m.seq >= block.startSeq && m.seq <= block.endSeq);
  if (slice.length === 0) return false;

  // Never apply a block partially (must cover full range) or over a protected active user turn
  if (slice[0]!.seq !== block.startSeq || slice[slice.length - 1]!.seq !== block.endSeq) {
    return false;
  }
  if (slice.some((m) => m.protected)) {
    return false;
  }

  const sig = getBlockAnchorSignature(block);
  if (!sig) return false;
  if (slice.length !== sig.length) return false;

  const midIdx = Math.floor(slice.length / 2);
  return (
    fingerprintMessage(slice[0]!) === sig.first &&
    fingerprintMessage(slice[midIdx]!) === sig.middle &&
    fingerprintMessage(slice[slice.length - 1]!) === sig.last
  );
}

export function commitFoldBatch(
  sessionId: string,
  messages: readonly CanonicalMessage[],
  ranges: readonly FoldRangeInput[],
  store: LoomStore,
  ledger: AnchoredLedger,
  config: ContextLoomConfig,
): FoldBatchResult {
  const committed: FoldRangeOutcome[] = [];
  const skipped: FoldRangeOutcome[] = [];
  let totalTokensSaved = 0;

  // Only treat blocks still matching the current timeline as overlapping (ignore stale pre-compaction blocks)
  const allStoredBlocks = store.listBlocks(sessionId);
  const existingBlocks = allStoredBlocks.filter((b) => doesBlockMatchTimeline(messages, b));
  let blockCounter = allStoredBlocks.length;

  for (const range of ranges) {
    if (!Number.isInteger(range.startSeq) || !Number.isInteger(range.endSeq) || range.startSeq > range.endSeq) {
      skipped.push({
        status: 'skipped',
        startSeq: range.startSeq,
        endSeq: range.endSeq,
        reason: 'Invalid sequence range (startSeq must be <= endSeq).',
      });
      continue;
    }

    const rawSummary = (range.summary || '').trim();
    if (!rawSummary) {
      skipped.push({
        status: 'skipped',
        startSeq: range.startSeq,
        endSeq: range.endSeq,
        reason: 'Empty summary.',
      });
      continue;
    }

    const snapped = snapRangeToAtomicBounds(messages, range.startSeq, range.endSeq);
    if (!snapped) {
      skipped.push({
        status: 'skipped',
        startSeq: range.startSeq,
        endSeq: range.endSeq,
        reason: `No messages found overlapping seq ${range.startSeq}-${range.endSeq}.`,
      });
      continue;
    }

    const slice = messages.slice(snapped.startIdx, snapped.endIdx + 1);
    const hasProtected = slice.some((m) => m.protected);
    if (hasProtected) {
      skipped.push({
        status: 'skipped',
        startSeq: snapped.startSeq,
        endSeq: snapped.endSeq,
        reason: 'Range contains a protected active message; fold an earlier span instead.',
      });
      continue;
    }

    // Check overlap with already committed blocks
    const overlapping = existingBlocks.find(
      (b) => b.endSeq >= snapped.startSeq && b.startSeq <= snapped.endSeq,
    );
    if (overlapping) {
      skipped.push({
        status: 'skipped',
        startSeq: snapped.startSeq,
        endSeq: snapped.endSeq,
        reason: `Overlaps existing block ${overlapping.blockId} (seq ${overlapping.startSeq}-${overlapping.endSeq}).`,
      });
      continue;
    }

    // Build structured anchored summary (Factory.ai schema) and spill excess to cold file if oversized
    const sections: string[] = [rawSummary];
    if (range.filesChanged?.length) {
      sections.push(`Files: ${range.filesChanged.join(', ')}`);
      for (const f of range.filesChanged) {
        ledger.upsert(sessionId, 'artifact', f, { sourceRef: `seq:${snapped.startSeq}-${snapped.endSeq}` });
      }
    }
    if (range.decisions?.length) {
      sections.push(`Decisions:\n${range.decisions.map((d) => `- ${d}`).join('\n')}`);
      for (const d of range.decisions) {
        ledger.upsert(sessionId, 'decision', d, { sourceRef: `seq:${snapped.startSeq}-${snapped.endSeq}` });
      }
    }
    if (range.openObjectives?.length) {
      sections.push(`Open Objectives:\n${range.openObjectives.map((o) => `- ${o}`).join('\n')}`);
      for (const o of range.openObjectives) {
        ledger.upsert(sessionId, 'objective', o, { sourceRef: `seq:${snapped.startSeq}-${snapped.endSeq}` });
      }
    }

    let summaryMarkdown = sections.join('\n');
    let spillFilePath: string | undefined;

    if (summaryMarkdown.length > config.maxSummaryChars) {
      spillFilePath = store.writeBlob(summaryMarkdown, 'md');
      const headBudget = Math.max(400, config.maxSummaryChars - 220);
      summaryMarkdown = `${summaryMarkdown.slice(0, headBudget).trim()}\n\n[Full summary spilled to ${spillFilePath}; use ctx_restore to read verbatim.]`;
    }

    const originalTokens = estimateConversationTokens(slice);
    const summaryTokens = estimateTextTokens(summaryMarkdown) + 24;
    let blockId = nextBlockId(sessionId, snapped.startSeq, snapped.endSeq, blockCounter++);
    while (store.getBlock(sessionId, blockId)) {
      blockId = nextBlockId(sessionId, snapped.startSeq, snapped.endSeq, blockCounter++);
    }

    const block: FoldedBlock = {
      blockId,
      sessionId,
      startSeq: snapped.startSeq,
      endSeq: snapped.endSeq,
      topic: range.topic || `Turns seq ${snapped.startSeq}-${snapped.endSeq}`,
      summaryMarkdown,
      originalMessagesJson: JSON.stringify(slice),
      originalTokens,
      summaryTokens,
      spillFilePath,
      tier: 1,
      createdAt: Date.now(),
    };

    store.saveBlock(block);
    existingBlocks.push(block);

    const saved = Math.max(0, originalTokens - summaryTokens);
    totalTokensSaved += saved;
    committed.push({
      status: 'committed',
      blockId,
      startSeq: snapped.startSeq,
      endSeq: snapped.endSeq,
      tokensSaved: saved,
      spillFilePath,
    });
  }

  return { committed, skipped, totalTokensSaved };
}

/**
 * Materialize the conversation view by substituting committed FoldedBlocks in place of their source spans.
 * Verifies exact timeline identity (bounds + non-protected + content anchors) so stale pre-compaction
 * blocks can NEVER swallow new user messages or tool results after host compaction/rewind.
 */
export function applyFoldedBlocks(
  messages: readonly CanonicalMessage[],
  blocks: readonly FoldedBlock[],
): CanonicalMessage[] {
  if (blocks.length === 0) return [...messages];

  const validBlocks = blocks
    .filter((b) => doesBlockMatchTimeline(messages, b))
    .sort((a, b) => a.startSeq - b.startSeq);
  if (validBlocks.length === 0) return [...messages];

  const out: CanonicalMessage[] = [];
  const emittedBlockIds = new Set<string>();

  for (const msg of messages) {
    const covering = validBlocks.find((b) => msg.seq >= b.startSeq && msg.seq <= b.endSeq);
    if (!covering) {
      out.push(msg);
      continue;
    }

    if (!emittedBlockIds.has(covering.blockId)) {
      emittedBlockIds.add(covering.blockId);
      const header = `[ContextLoom Block ${covering.blockId} | seq ${covering.startSeq}-${covering.endSeq} | ${covering.topic}]`;
      const body = `${header}\n${covering.summaryMarkdown}\n(Archived original available via ctx_restore(id="${covering.blockId}"))`;
      out.push({
        id: `fold_${covering.blockId}`,
        seq: covering.startSeq,
        role: 'user',
        kind: 'folded_block',
        parts: [{ type: 'text', text: body }],
        tokenEstimate: estimateTextTokens(body) + 8,
      });
    }
  }

  return out;
}

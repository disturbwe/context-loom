import { createHash, randomBytes } from 'node:crypto';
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
  ImagePart,
} from './types.js';

function nextBlockId(startSeq: number, endSeq: number): string {
  return `blk_${startSeq}_${endSeq}_${randomBytes(3).toString('hex')}`;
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
 * 2. Overflow spill-to-file: if a summary exceeds `config.maxSummaryChars`, the full text is persisted in blobs/
 *    and a bounded summary + file pointer is committed instead of rejecting the fold.
 * 3. Atomic boundary snapping: ranges automatically expand to keep tool_call ↔ tool_result pairs intact.
 */
function updateLenStr(h: ReturnType<typeof createHash>, value: string): void {
  h.update(`${value.length}:`);
  h.update(value);
  h.update('\0');
}

function updateImageDigest(h: ReturnType<typeof createHash>, img: ImagePart): void {
  h.update('img:');
  updateLenStr(h, img.mimeType || '');
  updateLenStr(h, img.uri || '');
  updateLenStr(h, img.blobRef || '');
  if (img.dataBase64) {
    const dataHash = createHash('sha256').update(img.dataBase64).digest('hex');
    updateLenStr(h, `b64:${dataHash}`);
  } else {
    updateLenStr(h, 'b64:');
  }
}

function stableCanonicalJson(val: unknown): string {
  if (val === null || val === undefined) return String(val);
  if (typeof val !== 'object') return JSON.stringify(val);
  if (Array.isArray(val)) {
    return `[${val.map((v) => stableCanonicalJson(v)).join(',')}]`;
  }
  const obj = val as Record<string, unknown>;
  // Concatenate lazily so nested vendor payloads are not copied at every object level.
  let result = '{';
  for (const key of Object.keys(obj).sort()) {
    if (result.length > 1) result += ',';
    result += JSON.stringify(key) + ':' + stableCanonicalJson(obj[key]);
  }
  return result + '}';
}

/**
 * Deterministic full-span SHA-256 fingerprint covering every message and every part in `slice`.
 * Detects mid-span edits, tail text mutations, argsJson edits, isError flips, image byte changes,
 * and rawVendor native attachments/documents (e.g. Anthropic document blocks, Gemini fileData).
 */
export function computeSpanHash(slice: readonly CanonicalMessage[]): string {
  const h = createHash('sha256');
  h.update(`msgs:${slice.length}\0`);
  for (const msg of slice) {
    h.update('msg:');
    updateLenStr(h, msg.role);
    if (msg.rawVendor) {
      updateLenStr(h, `mrv:${stableCanonicalJson(msg.rawVendor)}`);
    } else {
      updateLenStr(h, 'mrv:');
    }
    h.update(`parts:${msg.parts.length}\0`);
    for (const p of msg.parts) {
      updateLenStr(h, p.type);
      switch (p.type) {
        case 'text':
          updateLenStr(h, p.text);
          if (p.rawVendor) {
            updateLenStr(h, `rv:${stableCanonicalJson(p.rawVendor)}`);
          }
          break;
        case 'reasoning':
          updateLenStr(h, p.text);
          updateLenStr(h, p.signature ?? '');
          if (p.rawVendor) {
            updateLenStr(h, `rv:${stableCanonicalJson(p.rawVendor)}`);
          }
          break;
        case 'tool_call':
          updateLenStr(h, p.callId);
          updateLenStr(h, p.name);
          updateLenStr(h, p.argsJson);
          if (p.rawVendor) {
            updateLenStr(h, `rv:${stableCanonicalJson(p.rawVendor)}`);
          }
          break;
        case 'tool_result': {
          updateLenStr(h, p.callId);
          updateLenStr(h, p.name);
          updateLenStr(h, p.content);
          h.update(`err:${p.isError ? '1' : '0'}\0`);
          const imgs = p.images ?? [];
          h.update(`imgs:${imgs.length}\0`);
          for (const img of imgs) {
            updateImageDigest(h, img);
          }
          if (p.rawVendor) {
            updateLenStr(h, `rv:${stableCanonicalJson(p.rawVendor)}`);
          }
          break;
        }
        case 'image':
          updateImageDigest(h, p);
          if (p.rawVendor) {
            updateLenStr(h, `rv:${stableCanonicalJson(p.rawVendor)}`);
          }
          break;
      }
    }
  }
  return h.digest('hex');
}

interface BlockSpanSignature {
  length: number;
  spanHash: string;
}

const blockSpanCache = new Map<string, BlockSpanSignature | null>();

function getBlockSpanSignature(block: FoldedBlock): BlockSpanSignature | null {
  const cacheKey = `${block.sessionId}:${block.blockId}:${block.createdAt}`;
  if (blockSpanCache.has(cacheKey)) {
    return blockSpanCache.get(cacheKey)!;
  }
  try {
    const parsed = JSON.parse(block.originalMessagesJson) as CanonicalMessage[];
    if (!Array.isArray(parsed) || parsed.length === 0) {
      blockSpanCache.set(cacheKey, null);
      return null;
    }
    const sig: BlockSpanSignature = {
      length: parsed.length,
      spanHash: block.spanHash || computeSpanHash(parsed),
    };
    blockSpanCache.set(cacheKey, sig);
    return sig;
  } catch {
    blockSpanCache.set(cacheKey, null);
    return null;
  }
}

/**
 * Verifies that a persisted FoldedBlock is active and still corresponds to the EXACT messages at
 * `startSeq..endSeq` in the current timeline. Prevents pre-compaction, deactivated, or mid-span-edited
 * blocks from ever swallowing unrelated messages.
 */
export function doesBlockMatchTimeline(
  messages: readonly CanonicalMessage[],
  block: FoldedBlock,
): boolean {
  if (block.active === false) return false;

  const slice = messages.filter((m) => m.seq >= block.startSeq && m.seq <= block.endSeq);
  if (slice.length === 0) return false;

  // Never apply a block partially (must cover full range) or over a protected active user turn
  if (slice[0]!.seq !== block.startSeq || slice[slice.length - 1]!.seq !== block.endSeq) {
    return false;
  }
  if (slice.some((m) => m.protected)) {
    return false;
  }

  if (block.spanHash) return computeSpanHash(slice) === block.spanHash;
  const sig = getBlockSpanSignature(block);
  if (!sig) return false;
  if (slice.length !== sig.length) return false;

  return computeSpanHash(slice) === sig.spanHash;
}

function isProgressOnly(text: string): boolean {
  // A bare word pair like "pricing/promotion" can describe a topic. Look for stronger path evidence.
  const path = /(?:^|\s)(?:\.{0,2}[\\/]|src[\\/]|[\w.-]+[\\/][\w.-]+[\\/])[\w.-]+|\w\.[a-zA-Z]\w+\b|\w\.[chrs]\b(?!\.)/;
  const identifier = /\d|`[^`\s]+`|\bE[A-Z]{3,}\b|[a-z][A-Z]|\w_\w|\b[a-fA-F]{7,64}\b/;
  if (path.test(text) || identifier.test(text)) return false;

  // Prefer keeping short answers. Reject only notes made entirely of activity or next steps.
  const clauses = text.split(/[.,;!?，。；！？\n]+/).map(s => s.trim()).filter(Boolean);
  return clauses.every(clause => {
    if (/\b(?:because|decided|prefers?|chose|requires?|ruled out)\b|因为|原因|决定|偏好|结论|排除|必须|无需|不能|不再|仅限/i.test(clause)) return false;
    return /^(?:done|finished|completed|in progress|work ongoing)$|\b(?:inspected|reviewed|checked|in progress)$/i.test(clause)
      || /^(?:already )?(?:continue|next|inspected|reviewed|checked|read|examined|explored|started|working on)\b/i.test(clause)
      || /^(?:已经?|正在|刚刚)?(?:查看|阅读|检查|浏览|查阅|看过|看完|了解|梳理|整理|分析|调研|处理|继续|下一步|稍后|待继续|完成|进行中)/.test(clause);
  });
}

function alignFoldRange(
  messages: readonly CanonicalMessage[],
  blocks: readonly FoldedBlock[],
  { startSeq, endSeq }: FoldRangeInput,
) {
  // A tool pair can bring another block into range, and vice versa.
  const checked = new Set<string>();
  const covered: FoldedBlock[] = [];
  for (;;) {
    for (const block of blocks) {
      if (block.endSeq < startSeq || block.startSeq > endSeq || checked.has(block.blockId)) continue;
      checked.add(block.blockId);
      if (!doesBlockMatchTimeline(messages, block)) continue;
      covered.push(block);
      startSeq = Math.min(startSeq, block.startSeq);
      endSeq = Math.max(endSeq, block.endSeq);
    }
    const snapped = snapRangeToAtomicBounds(messages, startSeq, endSeq);
    if (!snapped) return null;
    if (snapped.startSeq === startSeq && snapped.endSeq === endSeq) {
      return { ...snapped, covered: covered.sort((a, b) => a.startSeq - b.startSeq) };
    }
    startSeq = snapped.startSeq;
    endSeq = snapped.endSeq;
  }
}

export function commitFoldBatch(
  sessionId: string,
  messages: readonly CanonicalMessage[],
  ranges: readonly FoldRangeInput[],
  store: LoomStore,
  config: ContextLoomConfig,
): FoldBatchResult {
  const committed: FoldRangeOutcome[] = [];
  const skipped: FoldRangeOutcome[] = [];
  let totalTokensSaved = 0;

  let minSeq = Infinity;
  let maxSeq = -Infinity;
  for (const m of messages) {
    if (m.seq < minSeq) minSeq = m.seq;
    if (m.seq > maxSeq) maxSeq = m.seq;
  }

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

    if (messages.length === 0 || range.startSeq < minSeq || range.endSeq > maxSeq) {
      skipped.push({
        status: 'skipped',
        startSeq: range.startSeq,
        endSeq: range.endSeq,
        reason:
          messages.length === 0
            ? 'No messages available to fold.'
            : `Range seq ${range.startSeq}-${range.endSeq} is out of bounds (available seq ${minSeq}-${maxSeq}).`,
      });
      continue;
    }

    const outcome = store.runInTransaction<FoldRangeOutcome>(() => {
      const active = store.listBlocks(sessionId, { metadataOnly: true });
      const snapped = alignFoldRange(messages, active, range);
      if (!snapped) {
        return {
          status: 'skipped',
          startSeq: range.startSeq,
          endSeq: range.endSeq,
          reason: `No messages found overlapping seq ${range.startSeq}-${range.endSeq}.`,
        };
      }

      const { startSeq, endSeq, covered } = snapped;
      const skip = (reason: string): FoldRangeOutcome => ({ status: 'skipped', startSeq, endSeq, reason });
      const slice = messages.slice(snapped.startIdx, snapped.endIdx + 1);
      if (slice.some(m => m.protected)) {
        return skip('Range contains a protected active message; fold an earlier span instead.');
      }
      const only = covered[0];
      if (covered.length === 1 && only && only.startSeq === startSeq && only.endSeq === endSeq) {
        return skip(`Range matches single existing block ${only.blockId} with no additional blocks or messages to consolidate.`);
      }

      const effectiveView = covered.length ? substituteBlocks(slice, covered) : slice;
      const effectiveBeforeTokens = estimateConversationTokens(effectiveView);
      if (
        effectiveBeforeTokens >= 25_000 &&
        estimateTextTokens(rawSummary) < 60 &&
        !range.filesChanged?.some(path => path.trim()) &&
        !range.decisions?.some(decision => decision.trim()) &&
        isProgressOnly(rawSummary)
      ) {
        return skip('Large range lacks a concrete handoff. Keep the question and answer, decision, or verified findings. Leave unfinished topics unfolded.');
      }

      // Build structured anchored summary (Factory.ai schema) and spill excess to cold file if oversized
      const sections: string[] = [rawSummary];
      if (range.filesChanged?.length) {
        sections.push(`Files: ${range.filesChanged.join(', ')}`);
      }
      if (range.decisions?.length) {
        sections.push(`Decisions:\n${range.decisions.map((d) => `- ${d}`).join('\n')}`);
      }
      if (range.openObjectives?.length) {
        sections.push(`Open Objectives:\n${range.openObjectives.map((o) => `- ${o}`).join('\n')}`);
      }

      let summaryMarkdown = sections.join('\n');
      let spillFilePath: string | undefined;

      if (summaryMarkdown.length > config.maxSummaryChars) {
        spillFilePath = store.writeBlob(summaryMarkdown, 'md');
        const headBudget = Math.max(400, config.maxSummaryChars - 220);
        summaryMarkdown = `${summaryMarkdown.slice(0, headBudget).trim()}\n\n[Full summary spilled to ${spillFilePath}; use ctx_restore to read verbatim.]`;
      }

      const childIds = covered.map(b => b.blockId);
      if (childIds.length) summaryMarkdown += `\nChild blocks: ${childIds.join(', ')}`;
      let blockId = nextBlockId(startSeq, endSeq);
      while (store.getBlock(sessionId, blockId)) {
        blockId = nextBlockId(startSeq, endSeq);
      }

      const summary = {
        blockId, startSeq, endSeq,
        topic: range.topic || `Turns seq ${startSeq}-${endSeq}`,
        summaryMarkdown,
        tier: covered.reduce((max, b) => Math.max(max, b.tier), 0) + 1,
      };
      const summaryTokens = estimateTextTokens(renderBlock(summary)) + 8;
      const block: FoldedBlock = {
        ...summary,
        sessionId,
        originalMessagesJson: JSON.stringify(effectiveView),
        originalTokens: covered.length ? estimateConversationTokens(slice) : effectiveBeforeTokens,
        summaryTokens,
        spillFilePath,
        createdAt: Date.now(),
        active: true,
        spanHash: computeSpanHash(slice),
      };

      if (childIds.length && store.deactivateBlocksByIds(sessionId, childIds) !== childIds.length) {
        throw new Error('Active blocks changed during fold.');
      }
      store.saveBlock(block);

      const saved = Math.max(0, effectiveBeforeTokens - summaryTokens);
      return {
        status: 'committed',
        blockId,
        startSeq,
        endSeq,
        tokensSaved: saved,
        spillFilePath,
      };
    });

    if (outcome.status === 'committed') {
      totalTokensSaved += outcome.tokensSaved ?? 0;
      committed.push(outcome);
    } else {
      skipped.push(outcome);
    }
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

  return substituteBlocks(messages, validBlocks);
}

function renderBlock(block: Pick<FoldedBlock, 'blockId' | 'tier' | 'startSeq' | 'endSeq' | 'topic' | 'summaryMarkdown'>): string {
  const { blockId, tier, startSeq, endSeq, topic, summaryMarkdown } = block;
  // Keep existing T1 prefixes byte-identical.
  const level = tier > 1 ? `T${tier} | ` : '';
  const header = `[ContextLoom Block ${blockId} | ${level}seq ${startSeq}-${endSeq} | ${topic}]`;
  return `${header}\n${summaryMarkdown}\n(Archived original available via ctx_restore(id="${blockId}"))`;
}

export function substituteBlocks(
  messages: readonly CanonicalMessage[],
  validBlocks: readonly FoldedBlock[],
): CanonicalMessage[] {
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
      const body = renderBlock(covering);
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

/**
 * Render archived folded-block messages into compact, unescaped, human/LLM-readable text
 * WITHOUT duplicating `rawVendor` or `thoughtSignature` payloads (~2.5x smaller than raw JSON).
 * Used for both SQLite FTS5 full-text indexing and `ctx_restore(id="blk_...")`.
 */
export function renderFoldedMessagesReadable(originalMessagesJson: string): string {
  try {
    const parsed = JSON.parse(originalMessagesJson) as CanonicalMessage[];
    if (!Array.isArray(parsed)) return originalMessagesJson;
    const chunks: string[] = [];
    for (const msg of parsed) {
      const lines: string[] = [`[seq ${msg.seq} | ${msg.role}]`];
      for (const p of msg.parts ?? []) {
        switch (p.type) {
          case 'text':
            if (p.text) lines.push(p.text);
            break;
          case 'reasoning':
            if (p.text) lines.push(`[reasoning] ${p.text.slice(0, 400)}`);
            break;
          case 'tool_call':
            lines.push(`[tool_call ${p.name}(${p.callId})] ${p.argsJson}`);
            break;
          case 'tool_result':
            lines.push(`[tool_result ${p.name}(${p.callId})${p.isError ? ' ERROR' : ''}]\n${p.content}`);
            break;
          case 'image':
            lines.push(`[image ${p.mimeType}${p.blobRef ? ` blob=${p.blobRef}` : ''}]`);
            break;
        }
      }
      chunks.push(lines.join('\n'));
    }
    return chunks.join('\n\n');
  } catch {
    return originalMessagesJson;
  }
}

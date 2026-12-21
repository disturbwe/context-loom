import type { CanonicalMessage, SanitizerReport, ToolResultPart } from './types.js';

export interface AtomicGroup {
  startIdx: number;
  endIdx: number;
  /** All callIds opened and closed within this group. */
  callIds: string[];
  hasToolCalls: boolean;
}

export interface SanitizeOptions {
  /**
   * Strategy for an assistant tool_call with no matching tool_result:
   * - 'synthesize' (default): insert an error tool_result so model knows the call was interrupted
   * - 'drop_call': strip the orphaned tool_call part from the assistant message
   */
  orphanToolCallStrategy?: 'synthesize' | 'drop_call';
  /**
   * When true (e.g. OpenAI Responses `previous_response_id` incremental turns where tool calls live
   * server-side), retain tool_result parts whose callId was not emitted in this partial message list.
   */
  skipOrphanToolResultDrop?: boolean;
}

/**
 * Protocol Integrity Sanitizer — guarantees every outgoing message list satisfies strict
 * tool_call ↔ tool_result invariants across OpenAI Responses, Anthropic Messages, and Gemini/CloudCode.
 *
 * Eliminates: `400 validation_error: No tool output found for function call call_...`
 */
export function sanitizeProtocol(
  input: readonly CanonicalMessage[],
  options: SanitizeOptions = {},
): { messages: CanonicalMessage[]; report: SanitizerReport } {
  const strategy = options.orphanToolCallStrategy ?? 'synthesize';
  const report: SanitizerReport = {
    synthesizedToolResults: 0,
    droppedOrphanToolResults: 0,
    mergedConsecutiveRoles: 0,
    repairedCallIds: [],
    synthesizedCallIds: [],
  };

  // Pass 1: collect all tool_call callIds and all tool_result callIds
  const definedCallIds = new Map<string, { msgIndex: number; name: string }>();
  const answeredCallIds = new Set<string>();

  for (let i = 0; i < input.length; i++) {
    const msg = input[i]!;
    for (const part of msg.parts) {
      if (part.type === 'tool_call' && part.callId) {
        definedCallIds.set(part.callId, { msgIndex: i, name: part.name });
      } else if (part.type === 'tool_result' && part.callId) {
        answeredCallIds.add(part.callId);
      }
    }
  }

  // Pass 2: rebuild messages, dropping orphan tool_results and synthesizing/dropping orphan tool_calls
  const result: CanonicalMessage[] = [];
  const emittedCallIds = new Set<string>();

  for (let i = 0; i < input.length; i++) {
    const msg = input[i]!;

    // Filter out orphan tool_results whose callId was never emitted before this point
    const filteredParts = msg.parts.filter((part) => {
      if (part.type === 'tool_result') {
        if (options.skipOrphanToolResultDrop) {
          return true;
        }
        if (!part.callId || !emittedCallIds.has(part.callId)) {
          report.droppedOrphanToolResults++;
          if (part.callId) report.repairedCallIds.push(part.callId);
          return false;
        }
      }
      return true;
    });

    if (filteredParts.length === 0) {
      continue;
    }

    // Check assistant messages with tool_calls that lack any matching tool_result later in history
    const missingCalls: Array<{ callId: string; name: string }> = [];
    const finalParts = filteredParts.filter((part) => {
      if (part.type === 'tool_call') {
        if (!answeredCallIds.has(part.callId)) {
          if (strategy === 'drop_call') {
            report.repairedCallIds.push(part.callId);
            return false;
          }
          missingCalls.push({ callId: part.callId, name: part.name });
        }
        emittedCallIds.add(part.callId);
      }
      return true;
    });

    if (finalParts.length > 0) {
      result.push({
        ...msg,
        parts: finalParts,
      });
    }

    // If strategy === 'synthesize' and this message opened unanswered calls, insert synthetic tool_results immediately
    if (missingCalls.length > 0 && strategy === 'synthesize') {
      const synthParts: ToolResultPart[] = missingCalls.map((c) => {
        report.synthesizedToolResults++;
        report.synthesizedCallIds.push(c.callId);
        report.repairedCallIds.push(c.callId);
        return {
          type: 'tool_result',
          callId: c.callId,
          name: c.name,
          content:
            '[ContextLoom: prior tool execution was interrupted (stream drop / abort) before returning output; call_id repaired to preserve protocol integrity.]',
          isError: true,
        };
      });
      result.push({
        id: `${msg.id}_synth_tr`,
        seq: msg.seq,
        role: 'tool',
        kind: 'tool_observation',
        timestamp: msg.timestamp,
        parts: synthParts,
      });
    }
  }

  return { messages: result, report };
}

/**
 * Partition a canonical message sequence into indivisible atomic groups so that
 * neither Tier-1 masking nor Tier-2 folding can ever sever a `tool_call` from its `tool_result`(s).
 */
export function computeAtomicGroups(messages: readonly CanonicalMessage[]): AtomicGroup[] {
  const groups: AtomicGroup[] = [];
  let i = 0;

  while (i < messages.length) {
    const msg = messages[i]!;
    const openedCalls = msg.parts
      .filter((p): p is Extract<typeof p, { type: 'tool_call' }> => p.type === 'tool_call')
      .map((p) => p.callId);

    if (openedCalls.length === 0) {
      groups.push({ startIdx: i, endIdx: i, callIds: [], hasToolCalls: false });
      i++;
      continue;
    }

    const pending = new Set(openedCalls);
    let j = i + 1;
    let lastMatch = i;

    while (j < messages.length && pending.size > 0) {
      const next = messages[j]!;
      let matchedHere = false;
      for (const p of next.parts) {
        if (p.type === 'tool_result' && pending.has(p.callId)) {
          pending.delete(p.callId);
          matchedHere = true;
        }
      }
      if (matchedHere) {
        lastMatch = j;
        if (next.kind === 'human_intent') {
          // Mixed user message containing both tool_result and human text closes the tool group here
          break;
        }
      } else if (
        (next.role === 'user' && !next.parts.some((p) => p.type === 'tool_result')) ||
        next.kind === 'human_intent'
      ) {
        // Reached next human turn without finding remaining tool_results; stop group cleanly
        break;
      }
      j++;
    }

    groups.push({
      startIdx: i,
      endIdx: lastMatch,
      callIds: openedCalls,
      hasToolCalls: true,
    });
    i = lastMatch + 1;
  }

  return groups;
}

/**
 * Expand a [startSeq, endSeq] range to align cleanly with atomic tool_call/tool_result group boundaries.
 */
export function snapRangeToAtomicBounds(
  messages: readonly CanonicalMessage[],
  startSeq: number,
  endSeq: number,
): { startIdx: number; endIdx: number; startSeq: number; endSeq: number } | null {
  if (messages.length === 0 || startSeq > endSeq) return null;
  const groups = computeAtomicGroups(messages);

  let firstIdx = -1;
  let lastIdx = -1;

  for (const g of groups) {
    const gStartSeq = messages[g.startIdx]!.seq;
    const gEndSeq = messages[g.endIdx]!.seq;
    // Overlap check
    if (gEndSeq >= startSeq && gStartSeq <= endSeq) {
      if (firstIdx === -1) firstIdx = g.startIdx;
      lastIdx = g.endIdx;
    }
  }

  if (firstIdx === -1 || lastIdx === -1) return null;
  return {
    startIdx: firstIdx,
    endIdx: lastIdx,
    startSeq: messages[firstIdx]!.seq,
    endSeq: messages[lastIdx]!.seq,
  };
}

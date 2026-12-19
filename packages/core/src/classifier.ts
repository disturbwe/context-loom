import type { CanonicalMessage, MessageKind } from './types.js';

/**
 * Patterns identifying platform orchestration envelopes, bot instructions, and system notices
 * that arrive with role="user" in Orca / Claude Code / Pi / AGY runtimes.
 *
 * CRITICAL FIX vs billion-context:
 * These envelopes routinely exceed 2,000-6,000 chars each and previously exploded bili's 8,000-char
 * "Source requirements evidence budget" (causing 72/81 observed compression failures).
 * Classifying them explicitly ensures ONLY real human intent enters the objective ledger.
 */
const PLATFORM_ENVELOPE_PATTERNS: readonly RegExp[] = [
  /^────\s*From:/m,
  /^\[Orca:/m,
  /^\[Your SOUL\.md was updated/m,
  /^\[Your MEMORY\.md changed/m,
  /^\[Agent mail\./m,
  /^<SYSTEM_MESSAGE>/m,
  /^The following is a <SYSTEM_MESSAGE>/m,
  /^\[Payload:\s*\{/m,
  /^\[This worker was started for item/m,
  /^You are working inside Orca, a multi-agent IDE\./m,
  /^\[Orca rules update\]/m,
  /^<claude-mem-context>/m,
  /^The saved chat history below provides context for the new user message that follows it\./m,
  /^Tidy-up:\s*tidy your memory\b/im,
  /^You have been working on the task described above but have not yet completed it\.\s*Write a continuation summary\b/im,
];

/**
 * Patterns identifying host-generated summaries (Antigravity <CONTEXT_SUMMARY>, Pi compaction summary,
 * Claude Code compact summary). Previously bili treated these as user requirements (~59,959 chars on m01035!).
 */
const HOST_SUMMARY_PATTERNS: readonly RegExp[] = [
  /<CONTEXT_SUMMARY>/,
  /The following is a summary of the conversation history that has been truncated/i,
  /^The conversation history before this point was compacted/i,
  /^This session is being continued from a previous conversation that ran out of context/i,
  /^## Goal\s*\n[\s\S]{0,400}\n## (Constraints|Progress|Key Decisions)/m,
];

const FOLDED_BLOCK_PATTERNS: readonly RegExp[] = [
  /^\[ContextLoom Block\b/,
  /^\[Compressed conversation section\]/,
];

/**
 * Extract plain text concatenated across text parts of a message.
 */
export function getMessagePlainText(msg: CanonicalMessage): string {
  const chunks: string[] = [];
  for (const p of msg.parts) {
    if (p.type === 'text' && p.text) chunks.push(p.text);
  }
  return chunks.join('\n').trim();
}

export function classifyMessage(msg: CanonicalMessage): MessageKind {
  if (msg.role === 'system') return 'system';

  const hasToolResult = msg.parts.some((p) => p.type === 'tool_result');
  const hasToolCall = msg.parts.some((p) => p.type === 'tool_call');
  const hasNonToolText = msg.parts.some((p) => p.type === 'text' && p.text.trim().length > 0);
  const hasUserAttachment = msg.parts.some(
    (p) => p.type === 'image' || (p.type === 'text' && Boolean(p.rawVendor) && p.rawVendor?.type !== 'text'),
  );

  if ((msg.role === 'tool' || msg.role === 'user') && hasToolResult && !hasNonToolText && !hasUserAttachment) {
    return 'tool_observation';
  }

  if (msg.role === 'assistant') {
    if (hasToolCall) return 'tool_call';
    const hasReasoningOnly =
      msg.parts.length > 0 && msg.parts.every((p) => p.type === 'reasoning');
    return hasReasoningOnly ? 'assistant_reasoning' : 'assistant_text';
  }

  const text = getMessagePlainText(msg);
  if (!text) {
    return hasToolResult && !hasUserAttachment ? 'tool_observation' : 'human_intent';
  }

  if (FOLDED_BLOCK_PATTERNS.some((re) => re.test(text))) {
    return 'folded_block';
  }

  if (HOST_SUMMARY_PATTERNS.some((re) => re.test(text))) {
    return 'host_summary';
  }

  // Check if the entire message is purely platform boilerplate, OR has a real human turn appended
  // after an Orca/SOUL/MEMORY prefix (e.g. "[Your SOUL.md was updated...] ... \n\n看看我本机的所有orca pi会话").
  const matchedEnvelope = PLATFORM_ENVELOPE_PATTERNS.some((re) => re.test(text));
  if (matchedEnvelope) {
    const cleaned = extractCleanHumanIntent(text);
    if (cleaned.length >= 1 || hasUserAttachment) {
      return 'human_intent';
    }
    return hasToolResult ? 'tool_observation' : 'platform_envelope';
  }

  if (hasToolResult) {
    const cleaned = extractCleanHumanIntent(text);
    return cleaned.length >= 1 || hasUserAttachment ? 'human_intent' : 'tool_observation';
  }

  return 'human_intent';
}

/**
 * Strip platform wrappers (<USER_REQUEST>, <ADDITIONAL_METADATA>, saved-chat handoff excerpts,
 * [Your SOUL.md / MEMORY.md ...], [Orca: ...], Orca worker preambles before === TASK ===,
 * agent-mail trailers, <acp ...> legacy tags) to isolate the real human/task instruction.
 * Returns empty string if the message is purely system/agent-mail/housekeeping boilerplate.
 */
export function extractCleanHumanIntent(rawText: string): string {
  let text = rawText;

  // Strip legacy <acp ...>mNNNNN</acp> markers if replaying historical logs
  text = text.replace(/<acp\b[^>]*>m\d+<\/acp>\s*/g, '');

  // If wrapped in <USER_REQUEST>...</USER_REQUEST>, unwrap inner content first
  const userReqMatch = /<USER_REQUEST>\s*([\s\S]*?)\s*<\/USER_REQUEST>/.exec(text);
  if (userReqMatch?.[1]) {
    text = userReqMatch[1];
  }

  // Strip trailing <ADDITIONAL_METADATA>...</ADDITIONAL_METADATA>
  text = text.replace(/<ADDITIONAL_METADATA>[\s\S]*?<\/ADDITIONAL_METADATA>/g, '').trim();

  // Strip `<CONTEXT_SUMMARY>...</CONTEXT_SUMMARY>`
  text = text.replace(/<CONTEXT_SUMMARY>[\s\S]*?<\/CONTEXT_SUMMARY>/g, '').trim();

  // Strip Orca saved-chat handoff wrapper ("The saved chat history below provides context... Use the current user message for instructions.")
  if (/^The saved chat history below provides context for the new user message that follows it\./i.test(text)) {
    const marker = /Use the current user message for instructions\.\s*/i.exec(text);
    if (marker) {
      text = text.slice(marker.index + marker[0].length).trim();
    } else {
      return '';
    }
  }

  // Strip leading SOUL.md / MEMORY.md update blocks and [Orca: ...] / worker-item banners
  for (let pass = 0; pass < 6; pass++) {
    const before = text;

    if (/^\[Your (?:SOUL|MEMORY)\.md\b/.test(text)) {
      const openFence = text.indexOf('\n<<<');
      const closeFence = openFence !== -1 ? text.indexOf('\n>>>', openFence + 4) : -1;
      if (closeFence !== -1) {
        text = text.slice(closeFence + 4).trim();
      } else {
        const orcaIdx = text.lastIndexOf('[Orca:');
        if (orcaIdx !== -1) {
          const closeBracket = text.indexOf(']', orcaIdx);
          text = closeBracket !== -1 ? text.slice(closeBracket + 1).trim() : '';
        } else {
          return '';
        }
      }
    }

    while (/^\[(?:Orca:|This worker was started for item)[^\]]*\]\s*/.test(text)) {
      text = text.replace(/^\[(?:Orca:|This worker was started for item)[^\]]*\]\s*/, '').trim();
    }

    if (text === before) break;
  }

  // Strip Orca dispatched-worker boilerplate preamble and keep only the actual === TASK === body
  if (/^You are working inside Orca,\s*a multi-agent IDE\./i.test(text)) {
    const taskMarker = /^===\s*TASK\s*===\s*$/m.exec(text);
    if (taskMarker) {
      text = text.slice(taskMarker.index + taskMarker[0].length).trim();
    } else {
      return '';
    }
  }

  // Strip any leading `[Orca: ...]` banner that appeared right after a wrapper or === TASK ===
  while (/^\[Orca:[^\]]*\]\s*/.test(text)) {
    text = text.replace(/^\[Orca:[^\]]*\]\s*/, '').trim();
  }

  // Pure Orca agent-mail / worker_done / escalation / system notice / background housekeeping has NO human intent
  if (/^(?:<SYSTEM_MESSAGE>|The following is a <SYSTEM_MESSAGE>)/m.test(text)) {
    return '';
  }
  if (/^\s*────\s*From:/.test(text) || /\[Agent mail\./.test(text)) {
    return '';
  }
  if (/^Tidy-up:\s*tidy your memory\b/i.test(text)) {
    return '';
  }
  if (/^You have been working on the task described above but have not yet completed it\.\s*Write a continuation summary\b/i.test(text)) {
    return '';
  }

  // Strip inline `[Image #N]` / `[Attachment ...]` boilerplate lines for intent extraction
  text = text
    .replace(/^\s*-\s*\[Attachment[^\]]*\]\s*$/gm, '')
    .replace(/\[Image:\s*original\s+\d+x\d+[^\]]*\]/g, '')
    .trim();

  return text;
}

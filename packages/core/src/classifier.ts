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
 * Strip platform wrappers (<USER_REQUEST>, <ADDITIONAL_METADATA>, [Orca: ...], [Your SOUL.md ...],
 * agent-mail trailers, <acp ...> legacy tags) to isolate the real human instruction.
 * Returns empty string if the message is purely system/agent-mail boilerplate.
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

  // Pure Orca agent-mail / worker_done / escalation / system notice has NO human intent
  if (/^(?:<SYSTEM_MESSAGE>|The following is a <SYSTEM_MESSAGE>)/m.test(text)) {
    return '';
  }
  if (/^────\s*From:/m.test(text) || /\[Agent mail\./.test(text)) {
    return '';
  }

  // Strip "[Your SOUL.md was updated...]" up to the next clear blank-line human prompt or MEMORY end
  if (/^\[Your SOUL\.md was updated/.test(text)) {
    // If MEMORY block follows, take content after closing `>>>` and any `[Orca: ...]` banner
    const memEnd = text.lastIndexOf('\n>>>');
    if (memEnd !== -1) {
      text = text.slice(memEnd + 4).trim();
    } else {
      // Otherwise look for last [Orca: ...] banner and take what follows
      const orcaIdx = text.lastIndexOf('[Orca:');
      if (orcaIdx !== -1) {
        const closeBracket = text.indexOf(']', orcaIdx);
        text = closeBracket !== -1 ? text.slice(closeBracket + 1).trim() : '';
      } else {
        return '';
      }
    }
  }

  // Strip leading `[Orca: ...]` reminder blocks
  while (/^\[Orca:[^\]]*\]\s*/.test(text)) {
    text = text.replace(/^\[Orca:[^\]]*\]\s*/, '').trim();
  }

  // Strip `<CONTEXT_SUMMARY>...</CONTEXT_SUMMARY>`
  text = text.replace(/<CONTEXT_SUMMARY>[\s\S]*?<\/CONTEXT_SUMMARY>/g, '').trim();

  // Strip inline `[Image #N]` / `[Attachment ...]` boilerplate lines for intent extraction
  text = text
    .replace(/^\s*-\s*\[Attachment[^\]]*\]\s*$/gm, '')
    .replace(/\[Image:\s*original\s+\d+x\d+[^\]]*\]/g, '')
    .trim();

  return text;
}

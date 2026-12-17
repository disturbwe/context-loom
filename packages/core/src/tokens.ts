import type { CanonicalMessage, CanonicalPart } from './types.js';

/**
 * Fast, zero-dependency token estimator calibrated for mixed English code, JSON, and CJK text.
 * - ASCII/code averages ~3.7 chars per token
 * - CJK characters average ~1.4 tokens per character (conservative upper bound to stay safe under watermarks)
 * - Base64 images count as ~1,200 tokens (typical vision tile budget) rather than raw base64 bytes
 */
export function estimateTextTokens(text: string): number {
  if (!text) return 0;
  let cjk = 0;
  let ascii = 0;
  for (let i = 0; i < text.length; i++) {
    const code = text.charCodeAt(i);
    if (
      (code >= 0x4e00 && code <= 0x9fff) ||
      (code >= 0x3400 && code <= 0x4dbf) ||
      (code >= 0x3000 && code <= 0x303f) ||
      (code >= 0xff00 && code <= 0xffef)
    ) {
      cjk++;
    } else {
      ascii++;
    }
  }
  return Math.ceil(ascii / 3.7 + cjk * 1.35);
}

export function estimatePartTokens(part: CanonicalPart): number {
  switch (part.type) {
    case 'text':
      return estimateTextTokens(part.text);
    case 'reasoning':
      return estimateTextTokens(part.text) + 12;
    case 'image':
      if (part.blobRef && !part.dataBase64) return 24;
      return 1_200;
    case 'tool_call':
      return estimateTextTokens(part.name) + estimateTextTokens(part.argsJson) + 18;
    case 'tool_result': {
      let total = estimateTextTokens(part.name) + estimateTextTokens(part.content) + 16;
      if (part.images?.length) {
        for (const img of part.images) {
          total += estimatePartTokens(img);
        }
      }
      return total;
    }
  }
}

export function estimateMessageTokens(msg: CanonicalMessage): number {
  let sum = 6; // role + framing overhead
  for (const part of msg.parts) {
    sum += estimatePartTokens(part);
  }
  return sum;
}

export function estimateConversationTokens(messages: readonly CanonicalMessage[]): number {
  let total = 0;
  for (const m of messages) {
    total += m.tokenEstimate ?? estimateMessageTokens(m);
  }
  return total;
}

export function formatTokenCount(tokens: number): string {
  if (tokens >= 1_000_000) return `${(tokens / 1_000_000).toFixed(2)}M`;
  if (tokens >= 1_000) return `${(tokens / 1_000).toFixed(1)}K`;
  return String(tokens);
}

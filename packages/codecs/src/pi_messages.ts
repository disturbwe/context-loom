import type { CanonicalMessage, CanonicalPart } from '@context-loom/core';

/**
 * Lossless structural view of Pi's in-process AgentMessage (compatible with Pi 1.10.0+).
 * Kept structurally typed so @context-loom/codecs requires zero runtime import of Pi internals.
 */
export interface PiAgentMessageLike {
  role: string;
  content?: unknown;
  timestamp?: number;
  toolCallId?: string;
  toolName?: string;
  isError?: boolean;
  details?: unknown;
  [key: string]: unknown;
}

export function decodePiMessages(messages: readonly PiAgentMessageLike[]): CanonicalMessage[] {
  const out: CanonicalMessage[] = [];
  let seq = 1;

  for (let i = 0; i < messages.length; i++) {
    const m = messages[i]!;
    const roleStr = String(m.role ?? 'user');

    if (roleStr === 'toolResult') {
      const textChunks: string[] = [];
      const images: Extract<CanonicalPart, { type: 'image' }>[] = [];

      if (typeof m.content === 'string') {
        textChunks.push(m.content);
      } else if (Array.isArray(m.content)) {
        for (const item of m.content) {
          if (!item || typeof item !== 'object') continue;
          const c = item as Record<string, unknown>;
          if (c.type === 'text') textChunks.push(String(c.text ?? ''));
          else if (c.type === 'image') {
            images.push({
              type: 'image',
              mimeType: String(c.mimeType ?? 'image/png'),
              dataBase64: typeof c.data === 'string' ? c.data : undefined,
            });
          }
        }
      }

      out.push({
        id: `pi_${seq}`,
        seq: seq++,
        role: 'tool',
        timestamp: m.timestamp ? new Date(m.timestamp).toISOString() : undefined,
        parts: [
          {
            type: 'tool_result',
            callId: String(m.toolCallId ?? `pi_call_${i}`),
            name: String(m.toolName ?? 'tool'),
            content: textChunks.join('\n'),
            isError: Boolean(m.isError),
            images: images.length > 0 ? images : undefined,
          },
        ],
        rawVendor: { piMessage: m },
      });
      continue;
    }

    if (roleStr === 'assistant') {
      const parts: CanonicalPart[] = [];
      if (typeof m.content === 'string') {
        parts.push({ type: 'text', text: m.content });
      } else if (Array.isArray(m.content)) {
        for (const item of m.content) {
          if (!item || typeof item !== 'object') continue;
          const c = item as Record<string, unknown>;
          if (c.type === 'text') {
            parts.push({ type: 'text', text: String(c.text ?? '') });
          } else if (c.type === 'thinking') {
            parts.push({
              type: 'reasoning',
              text: String(c.thinking ?? ''),
              signature: typeof c.thinkingSignature === 'string' ? c.thinkingSignature : undefined,
              rawVendor: c,
            });
          } else if (c.type === 'toolCall') {
            parts.push({
              type: 'tool_call',
              callId: String(c.id ?? `pi_tc_${seq}`),
              name: String(c.name ?? 'tool'),
              argsJson: JSON.stringify(c.arguments ?? {}),
              rawVendor: c,
            });
          }
        }
      }
      if (parts.length === 0) parts.push({ type: 'text', text: '' });
      out.push({
        id: `pi_${seq}`,
        seq: seq++,
        role: 'assistant',
        timestamp: m.timestamp ? new Date(m.timestamp).toISOString() : undefined,
        parts,
        rawVendor: { piMessage: m },
      });
      continue;
    }

    // User, custom, compactionSummary, branchSummary, etc.
    const parts: CanonicalPart[] = [];
    if (typeof m.content === 'string') {
      parts.push({ type: 'text', text: m.content });
    } else if (Array.isArray(m.content)) {
      for (const item of m.content) {
        if (!item || typeof item !== 'object') continue;
        const c = item as Record<string, unknown>;
        if (c.type === 'text') parts.push({ type: 'text', text: String(c.text ?? '') });
        else if (c.type === 'image') {
          parts.push({
            type: 'image',
            mimeType: String(c.mimeType ?? 'image/png'),
            dataBase64: typeof c.data === 'string' ? c.data : undefined,
          });
        }
      }
    } else if (typeof m.summary === 'string') {
      parts.push({ type: 'text', text: m.summary });
    }
    if (parts.length === 0) parts.push({ type: 'text', text: '' });

    out.push({
      id: `pi_${seq}`,
      seq: seq++,
      role: roleStr === 'system' ? 'system' : 'user',
      timestamp: m.timestamp ? new Date(m.timestamp).toISOString() : undefined,
      parts,
      rawVendor: { piMessage: m },
    });
  }

  return out;
}

/**
 * Re-encode materialized CanonicalMessage[] back into Pi AgentMessage[] preserving all Pi-internal
 * properties (model, api, provider, usage, stopReason, details, timestamp) for unmutated messages.
 */
export function encodePiMessages(messages: readonly CanonicalMessage[]): PiAgentMessageLike[] {
  const out: PiAgentMessageLike[] = [];

  for (const msg of messages) {
    const orig = msg.rawVendor?.piMessage as PiAgentMessageLike | undefined;

    if (msg.role === 'tool') {
      for (const p of msg.parts) {
        if (p.type !== 'tool_result') continue;
        const content: unknown[] = [{ type: 'text', text: p.content }];
        if (p.images) {
          for (const img of p.images) {
            if (img.dataBase64) {
              content.push({ type: 'image', mimeType: img.mimeType, data: img.dataBase64 });
            } else {
              content.push({
                type: 'text',
                text: `[ContextLoom archived image: ${img.blobRef ?? img.uri ?? img.mimeType}]`,
              });
            }
          }
        }
        out.push({
          ...(orig ?? {}),
          role: 'toolResult',
          toolCallId: p.callId,
          toolName: p.name,
          content,
          isError: Boolean(p.isError),
          timestamp: orig?.timestamp ?? Date.now(),
        });
      }
      continue;
    }

    if (msg.role === 'assistant') {
      // Preserve untouched assistant messages verbatim so Pi's provider replay stays 100% lossless
      if (orig && msg.parts.every((p) => p.type !== 'tool_result')) {
        out.push(orig);
        continue;
      }
      const content: unknown[] = [];
      for (const p of msg.parts) {
        if (p.type === 'text') content.push({ type: 'text', text: p.text });
        else if (p.type === 'reasoning') {
          content.push(
            p.rawVendor ?? {
              type: 'thinking',
              thinking: p.text,
              ...(p.signature ? { thinkingSignature: p.signature } : {}),
            },
          );
        } else if (p.type === 'tool_call') {
          let parsedArgs: unknown = {};
          try {
            parsedArgs = JSON.parse(p.argsJson);
          } catch {
            parsedArgs = { raw: p.argsJson };
          }
          content.push(p.rawVendor ?? { type: 'toolCall', id: p.callId, name: p.name, arguments: parsedArgs });
        }
      }
      out.push({
        ...(orig ?? {}),
        role: 'assistant',
        content,
        timestamp: orig?.timestamp ?? Date.now(),
      });
      continue;
    }

    // Folded blocks or updated user messages
    if (msg.kind === 'folded_block') {
      const text = msg.parts
        .filter((p): p is Extract<typeof p, { type: 'text' }> => p.type === 'text')
        .map((p) => p.text)
        .join('\n');
      out.push({
        role: 'user',
        content: [{ type: 'text', text }],
        timestamp: Date.now(),
      });
      continue;
    }

    // Check if any image in user message was offloaded
    const hadImageOffload = msg.parts.some((p) => p.type === 'image' && !p.dataBase64 && p.blobRef);
    if (orig && !hadImageOffload) {
      out.push(orig);
      continue;
    }

    const content: unknown[] = msg.parts.map((p) => {
      if (p.type === 'text') return { type: 'text', text: p.text };
      if (p.type === 'image') {
        if (p.dataBase64) return { type: 'image', mimeType: p.mimeType, data: p.dataBase64 };
        return { type: 'text', text: `[ContextLoom archived image: ${p.blobRef ?? p.uri ?? p.mimeType}]` };
      }
      return { type: 'text', text: '' };
    });

    out.push({
      ...(orig ?? {}),
      role: msg.role,
      content,
      timestamp: orig?.timestamp ?? Date.now(),
    });
  }

  return out;
}

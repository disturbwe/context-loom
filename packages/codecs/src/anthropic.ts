import type { CanonicalMessage, CanonicalPart, ImagePart, ToolSchemaDefinition } from '@context-loom/core';

export interface AnthropicPayload extends Record<string, unknown> {
  model?: string;
  system?: string | Array<Record<string, unknown>>;
  messages?: Array<{ role: string; content: string | Array<Record<string, unknown>> }>;
  tools?: Array<Record<string, unknown>>;
}

const ANTHROPIC_SYSTEM_GUIDANCE = [
  'Context management is handled by Context Loom (SQLite FTS5 archive, model-driven mode with >=88% emergency safety net).',
  'Context Loom batches small ctx_prune requests to preserve a hot prefix. Stale outputs can be archived when the cache expires or context pressure is high. Queued requests need no repetition.',
  '- Act promptly when you see a `[ContextLoom Note: Cleanup Recommended / URGENT ...]` at the end of a turn (or after finishing a large exploration/sub-task): prefer `ctx_prune` FIRST (1-line `note` extract or discard raw `[stale]`/`[log]` outputs using exact `ref` like `"7#2"` or `seq`) so your reasoning and decision trail stay intact. Reserve `ctx_fold` only for thoroughly finished old sub-tasks or high-watermark / tier-cliff pressure. Skip only items actively needed for the current step.',
  '- Batch all finished old tasks in one `ctx_fold` call. Merge adjacent spans and pass separate ranges across gaps. Each call rebuilds the cached prefix. When folding, keep exact file paths with line numbers, function/type signatures, key numbers/error codes, and decisions verbatim.',
  '- Everything pruned or folded is archived verbatim in SQLite FTS5 (`ctx_search` / `ctx_restore` anytime); AGENTS.md, SOUL.md, MEMORY.md, and rules/*.md are permanently exempt, active SKILL.md files are hot-protected, and stale or older skills may be unloaded as [stale] / [skill].',
].join('\n');

const GUIDANCE_MARKER = 'Context management is handled by Context Loom';

function summarizeNonTextAnthropicBlock(item: Record<string, unknown>): string {
  const itemType = String(item.type ?? 'block');
  if (itemType === 'document') {
    const title = typeof item.title === 'string' && item.title.trim() ? item.title.trim() : undefined;
    const src = item.source && typeof item.source === 'object' ? (item.source as Record<string, unknown>) : undefined;
    const mediaType = typeof src?.media_type === 'string' ? src.media_type : undefined;
    const url = typeof src?.url === 'string' ? src.url : undefined;
    const details = [title, mediaType, url].filter(Boolean).join(', ');
    return details ? `[Attached document: ${details}]` : '[Attached document]';
  }
  return `[Attached ${itemType} block]`;
}

export function decodeAnthropicMessages(payload: AnthropicPayload): CanonicalMessage[] {
  const raw = Array.isArray(payload.messages) ? payload.messages : [];
  const out: CanonicalMessage[] = [];
  const toolNameById = new Map<string, string>();
  let seq = 1;

  for (let i = 0; i < raw.length; i++) {
    const m = raw[i];
    if (!m || typeof m !== 'object') continue;
    const role = m.role === 'assistant' ? 'assistant' : 'user';
    const parts: CanonicalPart[] = [];

    if (typeof m.content === 'string') {
      parts.push({ type: 'text', text: m.content });
    } else if (Array.isArray(m.content)) {
      for (const b of m.content) {
        if (!b || typeof b !== 'object') continue;
        const t = String(b.type ?? '');
        if (t === 'text') {
          parts.push({
            type: 'text',
            text: String(b.text ?? ''),
            rawVendor: b,
          });
        } else if (t === 'thinking') {
          parts.push({
            type: 'reasoning',
            text: String(b.thinking ?? ''),
            signature: typeof b.signature === 'string' ? b.signature : undefined,
            rawVendor: b,
          });
        } else if (t === 'redacted_thinking') {
          parts.push({
            type: 'reasoning',
            text: '',
            signature: typeof b.data === 'string' ? b.data : undefined,
            rawVendor: b,
          });
        } else if (t === 'tool_use') {
          const callId = String(b.id ?? `tu_${seq}`);
          const toolName = String(b.name ?? 'tool');
          toolNameById.set(callId, toolName);
          parts.push({
            type: 'tool_call',
            callId,
            name: toolName,
            argsJson: JSON.stringify(b.input ?? {}),
            rawVendor: b,
          });
        } else if (t === 'tool_result') {
          const callId = String(b.tool_use_id ?? `tu_${i}`);
          const resolvedName = toolNameById.get(callId) ?? 'tool';
          let contentText = '';
          const images: ImagePart[] = [];
          if (typeof b.content === 'string') {
            contentText = b.content;
          } else if (Array.isArray(b.content)) {
            const textParts: string[] = [];
            for (const c of b.content) {
              if (!c || typeof c !== 'object') continue;
              const item = c as Record<string, unknown>;
              if (item.type === 'text') {
                textParts.push(String(item.text ?? ''));
              } else if (item.type === 'image') {
                const src = item.source as Record<string, unknown> | undefined;
                images.push({
                  type: 'image',
                  mimeType: String(src?.media_type ?? 'image/png'),
                  dataBase64: src?.type === 'base64' && typeof src?.data === 'string' ? src.data : undefined,
                  uri: src?.type === 'url' && typeof src?.url === 'string' ? src.url : undefined,
                  rawVendor: item,
                });
              } else {
                // Capture concise summary note for non-text/non-image blocks (e.g. document)
                textParts.push(summarizeNonTextAnthropicBlock(item));
              }
            }
            contentText = textParts.join('\n');
          }
          parts.push({
            type: 'tool_result',
            callId,
            name: resolvedName,
            content: contentText,
            images: images.length > 0 ? images : undefined,
            isError: Boolean(b.is_error),
            rawVendor: b,
          });
        } else if (t === 'image') {
          const src = b.source as Record<string, unknown> | undefined;
          parts.push({
            type: 'image',
            mimeType: String(src?.media_type ?? 'image/png'),
            dataBase64: src?.type === 'base64' && typeof src?.data === 'string' ? src.data : undefined,
            uri: src?.type === 'url' && typeof src?.url === 'string' ? src.url : undefined,
            rawVendor: b,
          });
        } else {
          // Preserve unknown / opaque Anthropic block types (document, server_tool_use, web_search_tool_result, etc.)
          parts.push({
            type: 'text',
            text: '',
            rawVendor: b,
          });
        }
      }
    }

    if (parts.length === 0) continue;
    const hasToolResult = parts.some((p) => p.type === 'tool_result');
    const hasUserContent = parts.some(
      (p) =>
        (p.type === 'text' && (p.text.trim().length > 0 || (p.rawVendor && p.rawVendor.type !== 'text'))) ||
        p.type === 'image',
    );
    // Mixed [tool_result, text/image] messages stay role='user' so human_intent and protection remain intact
    const canonicalRole: CanonicalMessage['role'] =
      role === 'assistant' ? 'assistant' : hasToolResult && !hasUserContent ? 'tool' : role;
    out.push({
      id: `anth_${seq}`,
      seq: seq++,
      role: canonicalRole,
      parts,
      rawVendor: m as Record<string, unknown>,
    });
  }

  return out;
}

export function encodeAnthropicMessages(
  originalPayload: AnthropicPayload,
  messages: readonly CanonicalMessage[],
): AnthropicPayload {
  const encoded: Array<{ role: 'user' | 'assistant'; content: Array<Record<string, unknown>> }> = [];

  for (const m of messages) {
    const role: 'user' | 'assistant' = m.role === 'assistant' ? 'assistant' : 'user';
    const blocks: Array<Record<string, unknown>> = [];

    for (const p of m.parts) {
      switch (p.type) {
        case 'text':
          if (p.rawVendor) {
            if (p.rawVendor.type !== 'text') {
              // Opaque / unknown Anthropic block (document, server_tool_use, web_search_tool_result, etc.)
              blocks.push(p.rawVendor);
            } else if (p.text === String(p.rawVendor.text ?? '')) {
              if (p.text.length > 0 || p.rawVendor.cache_control !== undefined) {
                blocks.push(p.rawVendor);
              }
            } else if (p.text.length > 0) {
              blocks.push({ ...p.rawVendor, type: 'text', text: p.text });
            }
          } else if (p.text.length > 0) {
            blocks.push({ type: 'text', text: p.text });
          }
          break;
        case 'reasoning':
          if (p.rawVendor) {
            blocks.push(p.rawVendor);
          } else {
            blocks.push({
              type: 'thinking',
              thinking: p.text,
              ...(p.signature ? { signature: p.signature } : {}),
            });
          }
          break;
        case 'tool_call': {
          if (p.rawVendor) {
            blocks.push(p.rawVendor);
          } else {
            let input: unknown = {};
            try {
              input = JSON.parse(p.argsJson);
            } catch {
              input = { raw: p.argsJson };
            }
            blocks.push({ type: 'tool_use', id: p.callId, name: p.name, input });
          }
          break;
        }
        case 'tool_result':
          if (!p.maskedObsId && p.rawVendor) {
            blocks.push(p.rawVendor);
          } else {
            const origCacheControl =
              p.rawVendor && typeof p.rawVendor === 'object' ? p.rawVendor.cache_control : undefined;
            const origContent =
              p.rawVendor && typeof p.rawVendor === 'object' ? p.rawVendor.content : undefined;
            const preservedNonTextBlocks: Array<Record<string, unknown>> = [];
            if (Array.isArray(origContent)) {
              for (const item of origContent) {
                if (
                  item &&
                  typeof item === 'object' &&
                  (item as Record<string, unknown>).type !== 'text' &&
                  (item as Record<string, unknown>).type !== 'image'
                ) {
                  preservedNonTextBlocks.push(item as Record<string, unknown>);
                }
              }
            }

            let stubText = p.content;
            const extraBlocks: Array<Record<string, unknown>> = [];
            if (p.images?.length) {
              const missingBlobRefs: string[] = [];
              for (const img of p.images) {
                if (img.blobRef && !img.dataBase64) {
                  if (!stubText.includes(img.blobRef)) {
                    missingBlobRefs.push(img.blobRef);
                  }
                } else if (!img.blobRef && img.rawVendor) {
                  extraBlocks.push(img.rawVendor);
                } else if (!img.blobRef && img.uri) {
                  extraBlocks.push({
                    type: 'image',
                    source: { type: 'url', url: img.uri },
                  });
                }
              }
              if (missingBlobRefs.length > 0) {
                stubText = `${stubText} [Archived images: ${missingBlobRefs.join(', ')}]`;
              }
            }

            const trailingBlocks = [...extraBlocks, ...preservedNonTextBlocks];
            const encodedContent =
              trailingBlocks.length > 0
                ? [{ type: 'text', text: stubText }, ...trailingBlocks]
                : stubText;

            blocks.push({
              type: 'tool_result',
              tool_use_id: p.callId,
              content: encodedContent,
              ...(p.isError ? { is_error: true } : {}),
              ...(origCacheControl !== undefined ? { cache_control: origCacheControl } : {}),
            });
          }
          break;
        case 'image':
          if (!p.blobRef && p.rawVendor) {
            blocks.push(p.rawVendor);
          } else if (p.dataBase64) {
            const cc = p.rawVendor?.cache_control;
            blocks.push({
              type: 'image',
              source: { type: 'base64', media_type: p.mimeType, data: p.dataBase64 },
              ...(cc !== undefined ? { cache_control: cc } : {}),
            });
          } else if (p.blobRef) {
            const cc = p.rawVendor?.cache_control;
            blocks.push({
              type: 'text',
              text: `[ContextLoom archived image: ${p.blobRef}]`,
              ...(cc !== undefined ? { cache_control: cc } : {}),
            });
          } else if (p.uri) {
            const cc = p.rawVendor?.cache_control;
            blocks.push({
              type: 'image',
              source: { type: 'url', url: p.uri },
              ...(cc !== undefined ? { cache_control: cc } : {}),
            });
          }
          break;
      }
    }

    if (blocks.length === 0) continue;

    // Anthropic requires strictly alternating user/assistant messages; merge consecutive same-role turns
    const prev = encoded[encoded.length - 1];
    if (prev && prev.role === role) {
      prev.content.push(...blocks);
    } else {
      encoded.push({ role, content: blocks });
    }
  }

  return {
    ...originalPayload,
    messages: encoded,
  };
}

/**
 * Extract normalized token usage from Anthropic Messages JSON responses or SSE events.
 * Supports:
 * - Non-streaming JSON response (`payload.usage`)
 * - SSE `message_start` (`payload.message.usage`)
 * - SSE `message_delta` (`payload.usage`)
 * - Combined `{ message: { usage: startUsage }, usage: deltaUsage }`
 *
 * Anthropic `input_tokens` excludes cached reads and cache writes, so we map:
 * - `inputTokens = input_tokens + cache_creation_input_tokens` (uncached billable input)
 * - `cachedTokens = cache_read_input_tokens` (cache hit reads)
 * - `outputTokens = output_tokens`
 * This aligns with `CacheTracker` where `hitRate = cachedTokens / (inputTokens + cachedTokens)`.
 */
export function extractUsageAnthropic(
  payload: Record<string, unknown>,
): { inputTokens: number; cachedTokens: number; outputTokens: number } | undefined {
  const msgObj = payload.message as Record<string, unknown> | undefined;
  const startUsage =
    msgObj && typeof msgObj === 'object' && msgObj.usage && typeof msgObj.usage === 'object'
      ? (msgObj.usage as Record<string, unknown>)
      : undefined;
  const topUsage =
    payload.usage && typeof payload.usage === 'object' ? (payload.usage as Record<string, unknown>) : undefined;

  if (!startUsage && !topUsage) return undefined;

  const num = (obj: Record<string, unknown> | undefined, key: string): number | undefined => {
    if (!obj || typeof obj[key] !== 'number' || !Number.isFinite(obj[key])) return undefined;
    return obj[key] as number;
  };

  const rawInput = num(topUsage, 'input_tokens') ?? num(startUsage, 'input_tokens') ?? 0;
  const cacheCreation =
    num(topUsage, 'cache_creation_input_tokens') ?? num(startUsage, 'cache_creation_input_tokens') ?? 0;
  const cacheRead =
    num(topUsage, 'cache_read_input_tokens') ?? num(startUsage, 'cache_read_input_tokens') ?? 0;
  const output = num(topUsage, 'output_tokens') ?? num(startUsage, 'output_tokens') ?? 0;

  const inputTokens = Math.max(0, rawInput + cacheCreation);
  const cachedTokens = Math.max(0, cacheRead);
  const outputTokens = Math.max(0, output);

  if (inputTokens === 0 && cachedTokens === 0 && outputTokens === 0) return undefined;

  return { inputTokens, cachedTokens, outputTokens };
}

/**
 * Extract combined usage from a raw Anthropic SSE stream or JSON response text,
 * merging `message_start.message.usage` with the final `message_delta.usage`.
 */
export function extractUsageAnthropicSse(
  rawText: string,
): { inputTokens: number; cachedTokens: number; outputTokens: number } | undefined {
  const trimmed = rawText.trim();
  if (!trimmed) return undefined;

  if (trimmed.startsWith('{')) {
    try {
      const parsed = JSON.parse(trimmed) as Record<string, unknown>;
      return extractUsageAnthropic(parsed);
    } catch {
      // Fall through to SSE line scanning
    }
  }

  let startMessage: Record<string, unknown> | undefined;
  let latestDeltaUsage: Record<string, unknown> | undefined;

  for (const line of trimmed.split(/\r?\n/)) {
    if (!line.startsWith('data:')) continue;
    const dataStr = line.slice(5).trim();
    if (!dataStr || dataStr === '[DONE]') continue;
    try {
      const ev = JSON.parse(dataStr) as Record<string, unknown>;
      if (ev.type === 'message_start' && ev.message && typeof ev.message === 'object') {
        startMessage = ev.message as Record<string, unknown>;
      } else if (ev.type === 'message_delta' && ev.usage && typeof ev.usage === 'object') {
        latestDeltaUsage = ev.usage as Record<string, unknown>;
      } else if (ev.usage && typeof ev.usage === 'object' && !latestDeltaUsage) {
        latestDeltaUsage = ev.usage as Record<string, unknown>;
      }
    } catch {
      // Ignore malformed chunk fragments
    }
  }

  if (!startMessage && !latestDeltaUsage) return undefined;
  return extractUsageAnthropic({
    ...(startMessage ? { message: startMessage } : {}),
    ...(latestDeltaUsage ? { usage: latestDeltaUsage } : {}),
  });
}

/**
 * Idempotently append Context Loom's concise system instruction as a separate trailing
 * system block without mutating existing system blocks or their `cache_control` breakpoints.
 */
export function appendAnthropicSystemGuidance(payload: AnthropicPayload): AnthropicPayload {
  const sys = payload.system;

  if (typeof sys === 'string') {
    if (sys.includes(GUIDANCE_MARKER)) return payload;
    const blocks: Array<Record<string, unknown>> = [];
    if (sys.length > 0) blocks.push({ type: 'text', text: sys });
    blocks.push({ type: 'text', text: ANTHROPIC_SYSTEM_GUIDANCE });
    return { ...payload, system: blocks };
  }

  if (Array.isArray(sys)) {
    const alreadyPresent = sys.some(
      (b) => b && typeof b === 'object' && typeof b.text === 'string' && b.text.includes(GUIDANCE_MARKER),
    );
    if (alreadyPresent) return payload;
    return {
      ...payload,
      system: [...sys, { type: 'text', text: ANTHROPIC_SYSTEM_GUIDANCE }],
    };
  }

  return {
    ...payload,
    system: [{ type: 'text', text: ANTHROPIC_SYSTEM_GUIDANCE }],
  };
}

export function injectToolsAnthropic(
  payload: AnthropicPayload,
  schemas: readonly ToolSchemaDefinition[],
): AnthropicPayload {
  const existing = Array.isArray(payload.tools) ? [...payload.tools] : [];
  const existingNames = existing
    .map((t) => (t && typeof t === 'object' ? String((t as Record<string, unknown>).name ?? '') : ''))
    .filter(Boolean);

  const hasTool = (schemaName: string): boolean =>
    existingNames.some((n) => n === schemaName || n.endsWith(`__${schemaName}`));

  let added = false;
  for (const s of schemas) {
    if (hasTool(s.name)) continue;
    existing.push({
      name: s.name,
      description: s.description,
      input_schema: s.parameters,
    });
    added = true;
  }

  if (!added) return payload;
  return { ...payload, tools: existing };
}

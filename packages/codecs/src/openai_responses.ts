import type {
  CanonicalMessage,
  CanonicalPart,
  ToolSchemaDefinition,
} from '@context-loom/core';

export interface ResponsesPayload {
  model?: string;
  instructions?: string;
  input?: unknown[];
  tools?: unknown[];
  [key: string]: unknown;
}

export function decodeOpenAIResponses(payload: ResponsesPayload): CanonicalMessage[] {
  const input = Array.isArray(payload.input) ? payload.input : [];
  const messages: CanonicalMessage[] = [];
  let seq = 1;

  for (let i = 0; i < input.length; i++) {
    const item = input[i] as Record<string, unknown> | undefined;
    if (!item || typeof item !== 'object') continue;
    const itemType = String(item.type ?? 'message');

    if (itemType === 'function_call') {
      const callId = String(item.call_id ?? item.id ?? `call_${i}`);
      const name = String(item.name ?? 'unknown');
      const argsJson = typeof item.arguments === 'string' ? item.arguments : JSON.stringify(item.arguments ?? {});
      const prev = messages[messages.length - 1];
      if (prev && prev.role === 'assistant' && prev.rawVendor?.responsesGrouped !== false) {
        prev.parts.push({ type: 'tool_call', callId, name, argsJson, rawVendor: item });
      } else {
        messages.push({
          id: String(item.id ?? `resp_${seq}`),
          seq: seq++,
          role: 'assistant',
          parts: [{ type: 'tool_call', callId, name, argsJson, rawVendor: item }],
          rawVendor: { responsesItemType: 'function_call' },
        });
      }
      continue;
    }

    if (itemType === 'function_call_output') {
      const callId = String(item.call_id ?? `call_${i}`);
      const output =
        typeof item.output === 'string' ? item.output : JSON.stringify(item.output ?? '');
      messages.push({
        id: String(item.id ?? `resp_out_${seq}`),
        seq: seq++,
        role: 'tool',
        parts: [
          {
            type: 'tool_result',
            callId,
            name: String(item.name ?? 'tool'),
            content: output,
            rawVendor: item,
          },
        ],
        rawVendor: { responsesItemType: 'function_call_output' },
      });
      continue;
    }

    if (itemType === 'reasoning') {
      const summaryArr = Array.isArray(item.summary) ? item.summary : [];
      const summaryText = summaryArr
        .map((s) => (s && typeof s === 'object' ? String((s as Record<string, unknown>).text ?? '') : ''))
        .filter(Boolean)
        .join('\n');
      const part: CanonicalPart = {
        type: 'reasoning',
        text: summaryText,
        signature: typeof item.encrypted_content === 'string' ? item.encrypted_content : undefined,
        rawVendor: item,
      };
      messages.push({
        id: String(item.id ?? `resp_reason_${seq}`),
        seq: seq++,
        role: 'assistant',
        parts: [part],
        rawVendor: { responsesItemType: 'reasoning' },
      });
      continue;
    }

    // Standard message item (user / assistant / developer / system)
    const rawRole = String(item.role ?? 'user');
    const role: CanonicalMessage['role'] =
      rawRole === 'assistant'
        ? 'assistant'
        : rawRole === 'system' || rawRole === 'developer'
          ? 'system'
          : 'user';

    const parts: CanonicalPart[] = [];
    if (typeof item.content === 'string') {
      parts.push({ type: 'text', text: item.content });
    } else if (Array.isArray(item.content)) {
      for (const c of item.content) {
        if (!c || typeof c !== 'object') continue;
        const cObj = c as Record<string, unknown>;
        const ct = String(cObj.type ?? 'input_text');
        if (ct === 'input_text' || ct === 'output_text' || ct === 'text') {
          parts.push({ type: 'text', text: String(cObj.text ?? '') });
        } else if (ct === 'input_image') {
          const url = String(cObj.image_url ?? '');
          const dataMatch = /^data:([^;]+);base64,(.+)$/.exec(url);
          if (dataMatch) {
            parts.push({ type: 'image', mimeType: dataMatch[1]!, dataBase64: dataMatch[2]! });
          } else {
            parts.push({ type: 'image', mimeType: 'image/png', uri: url });
          }
        }
      }
    }

    if (parts.length === 0) {
      parts.push({ type: 'text', text: '' });
    }

    messages.push({
      id: String(item.id ?? `resp_msg_${seq}`),
      seq: seq++,
      role,
      parts,
      rawVendor: { responsesItemType: itemType, rawRole },
    });
  }

  return messages;
}

export function encodeOpenAIResponses(
  originalPayload: ResponsesPayload,
  messages: readonly CanonicalMessage[],
): ResponsesPayload {
  const input: unknown[] = [];

  for (const msg of messages) {
    // Emit reasoning items verbatim when preserved
    const reasoningParts = msg.parts.filter((p) => p.type === 'reasoning');
    const toolCallParts = msg.parts.filter((p) => p.type === 'tool_call');
    const toolResultParts = msg.parts.filter((p) => p.type === 'tool_result');
    const contentParts = msg.parts.filter((p) => p.type === 'text' || p.type === 'image');

    for (const r of reasoningParts) {
      if (r.type === 'reasoning') {
        if (r.rawVendor) {
          input.push(r.rawVendor);
        } else {
          input.push({
            type: 'reasoning',
            summary: r.text ? [{ type: 'summary_text', text: r.text }] : [],
            ...(r.signature ? { encrypted_content: r.signature } : {}),
          });
        }
      }
    }

    if (contentParts.length > 0) {
      const rawRole =
        (msg.rawVendor?.rawRole as string | undefined) ||
        (msg.role === 'assistant' ? 'assistant' : msg.role === 'system' ? 'developer' : 'user');
      const textType = rawRole === 'assistant' ? 'output_text' : 'input_text';
      const content = contentParts.map((p) => {
        if (p.type === 'text') return { type: textType, text: p.text };
        if (p.dataBase64) {
          return { type: 'input_image', image_url: `data:${p.mimeType};base64,${p.dataBase64}` };
        }
        return {
          type: textType,
          text: `[ContextLoom archived image: ${p.blobRef ?? p.uri ?? p.mimeType}]`,
        };
      });
      input.push({ type: 'message', role: rawRole, content });
    }

    for (const tc of toolCallParts) {
      if (tc.type === 'tool_call') {
        input.push({
          type: 'function_call',
          call_id: tc.callId,
          name: tc.name,
          arguments: tc.argsJson,
        });
      }
    }

    for (const tr of toolResultParts) {
      if (tr.type === 'tool_result') {
        input.push({
          type: 'function_call_output',
          call_id: tr.callId,
          output: tr.content,
        });
      }
    }
  }

  return {
    ...originalPayload,
    input,
  };
}

export function injectToolsOpenAIResponses(
  payload: ResponsesPayload,
  schemas: readonly ToolSchemaDefinition[],
): ResponsesPayload {
  const existing = Array.isArray(payload.tools) ? [...payload.tools] : [];
  const names = new Set(
    existing
      .map((t) => (t && typeof t === 'object' ? String((t as Record<string, unknown>).name ?? '') : ''))
      .filter(Boolean),
  );
  for (const s of schemas) {
    if (names.has(s.name)) continue;
    existing.push({
      type: 'function',
      name: s.name,
      description: s.description,
      parameters: s.parameters,
    });
  }
  return { ...payload, tools: existing };
}

export function extractUsageOpenAIResponses(
  resp: Record<string, unknown>,
): { inputTokens: number; cachedTokens: number; outputTokens: number } | null {
  const responseObj = (resp.response as Record<string, unknown> | undefined) ?? resp;
  const usage = responseObj.usage as Record<string, unknown> | undefined;
  if (!usage) return null;
  const totalIn = Number(usage.input_tokens ?? 0);
  const details = usage.input_tokens_details as Record<string, unknown> | undefined;
  const cached = Number(details?.cached_tokens ?? 0);
  const out = Number(usage.output_tokens ?? 0);
  return {
    inputTokens: Math.max(0, totalIn - cached),
    cachedTokens: cached,
    outputTokens: out,
  };
}

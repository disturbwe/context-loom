import type {
  CanonicalMessage,
  CanonicalPart,
  ToolSchemaDefinition,
} from '@context-loom/core';

export interface OpenAIChatPayload {
  model?: string;
  messages?: unknown[];
  tools?: unknown[];
  [key: string]: unknown;
}

export function decodeOpenAIChat(payload: OpenAIChatPayload): CanonicalMessage[] {
  const raw = Array.isArray(payload.messages) ? payload.messages : [];
  const out: CanonicalMessage[] = [];
  let seq = 1;

  for (let i = 0; i < raw.length; i++) {
    const m = raw[i] as Record<string, unknown> | undefined;
    if (!m || typeof m !== 'object') continue;
    const roleStr = String(m.role ?? 'user');
    const role: CanonicalMessage['role'] =
      roleStr === 'assistant'
        ? 'assistant'
        : roleStr === 'tool'
          ? 'tool'
          : roleStr === 'system' || roleStr === 'developer'
            ? 'system'
            : 'user';

    const parts: CanonicalPart[] = [];

    if (role === 'tool') {
      const contentStr =
        typeof m.content === 'string' ? m.content : JSON.stringify(m.content ?? '');
      parts.push({
        type: 'tool_result',
        callId: String(m.tool_call_id ?? `call_${i}`),
        name: String(m.name ?? 'tool'),
        content: contentStr,
        rawVendor: m,
      });
    } else {
      if (typeof m.content === 'string' && m.content.length > 0) {
        parts.push({ type: 'text', text: m.content });
      } else if (Array.isArray(m.content)) {
        for (const item of m.content) {
          if (!item || typeof item !== 'object') continue;
          const obj = item as Record<string, unknown>;
          if (obj.type === 'text') {
            parts.push({ type: 'text', text: String(obj.text ?? '') });
          } else if (obj.type === 'image_url') {
            const urlObj = obj.image_url as Record<string, unknown> | string | undefined;
            const url = typeof urlObj === 'string' ? urlObj : String(urlObj?.url ?? '');
            const dm = /^data:([^;]+);base64,(.+)$/.exec(url);
            if (dm) parts.push({ type: 'image', mimeType: dm[1]!, dataBase64: dm[2]! });
            else parts.push({ type: 'image', mimeType: 'image/png', uri: url });
          }
        }
      }

      if (Array.isArray(m.tool_calls)) {
        for (const tc of m.tool_calls) {
          if (!tc || typeof tc !== 'object') continue;
          const tcObj = tc as Record<string, unknown>;
          const fn = (tcObj.function as Record<string, unknown> | undefined) ?? {};
          parts.push({
            type: 'tool_call',
            callId: String(tcObj.id ?? `call_${seq}`),
            name: String(fn.name ?? 'tool'),
            argsJson: typeof fn.arguments === 'string' ? fn.arguments : JSON.stringify(fn.arguments ?? {}),
            rawVendor: tcObj,
          });
        }
      }
    }

    if (parts.length === 0) parts.push({ type: 'text', text: '' });

    out.push({
      id: `chat_${seq}`,
      seq: seq++,
      role,
      parts,
      rawVendor: { rawRole: roleStr },
    });
  }

  return out;
}

export function encodeOpenAIChat(
  originalPayload: OpenAIChatPayload,
  messages: readonly CanonicalMessage[],
): OpenAIChatPayload {
  const encoded: unknown[] = [];

  for (const msg of messages) {
    const toolResults = msg.parts.filter((p) => p.type === 'tool_result');
    if (toolResults.length > 0) {
      for (const tr of toolResults) {
        if (tr.type === 'tool_result') {
          encoded.push({
            role: 'tool',
            tool_call_id: tr.callId,
            name: tr.name,
            content: tr.content,
          });
        }
      }
      continue;
    }

    const toolCalls = msg.parts.filter((p) => p.type === 'tool_call');
    const textAndImages = msg.parts.filter((p) => p.type === 'text' || p.type === 'image');
    const rawRole = (msg.rawVendor?.rawRole as string | undefined) ?? msg.role;

    let content: unknown = null;
    if (textAndImages.length === 1 && textAndImages[0]!.type === 'text') {
      content = textAndImages[0]!.text;
    } else if (textAndImages.length > 0) {
      content = textAndImages.map((p) => {
        if (p.type === 'text') return { type: 'text', text: p.text };
        if (p.dataBase64) {
          return { type: 'image_url', image_url: { url: `data:${p.mimeType};base64,${p.dataBase64}` } };
        }
        return { type: 'text', text: `[ContextLoom archived image: ${p.blobRef ?? p.uri ?? p.mimeType}]` };
      });
    }

    const obj: Record<string, unknown> = { role: rawRole, content };
    if (toolCalls.length > 0) {
      obj.tool_calls = toolCalls.map((tc) => ({
        id: tc.type === 'tool_call' ? tc.callId : '',
        type: 'function',
        function: {
          name: tc.type === 'tool_call' ? tc.name : '',
          arguments: tc.type === 'tool_call' ? tc.argsJson : '{}',
        },
      }));
    }
    encoded.push(obj);
  }

  return { ...originalPayload, messages: encoded };
}

export function injectToolsOpenAIChat(
  payload: OpenAIChatPayload,
  schemas: readonly ToolSchemaDefinition[],
): OpenAIChatPayload {
  const existing = Array.isArray(payload.tools) ? [...payload.tools] : [];
  const names = new Set(
    existing
      .map((t) => {
        if (!t || typeof t !== 'object') return '';
        const fn = (t as Record<string, unknown>).function as Record<string, unknown> | undefined;
        return String(fn?.name ?? (t as Record<string, unknown>).name ?? '');
      })
      .filter(Boolean),
  );

  for (const s of schemas) {
    if (names.has(s.name)) continue;
    existing.push({
      type: 'function',
      function: {
        name: s.name,
        description: s.description,
        parameters: s.parameters,
      },
    });
  }
  return { ...payload, tools: existing };
}

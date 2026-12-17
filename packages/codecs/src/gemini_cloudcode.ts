import type {
  CanonicalMessage,
  CanonicalPart,
  ToolSchemaDefinition,
} from '@context-loom/core';

export interface GeminiRequestBody {
  contents?: unknown[];
  tools?: unknown[];
  systemInstruction?: unknown;
  [key: string]: unknown;
}

export interface CloudCodeEnvelope {
  project?: string;
  model?: string;
  request?: GeminiRequestBody;
  [key: string]: unknown;
}

export function isCloudCodeV1Internal(urlPath: string, body: unknown): body is CloudCodeEnvelope {
  const cleanPath = urlPath.split('?', 2)[0] ?? '';
  if (!cleanPath.includes('v1internal:')) return false;
  if (!body || typeof body !== 'object' || Array.isArray(body)) return false;
  const req = (body as Record<string, unknown>).request;
  return Boolean(req && typeof req === 'object' && !Array.isArray(req));
}

export function unwrapGeminiBody(
  urlPath: string,
  payload: Record<string, unknown>,
): { inner: GeminiRequestBody; wrapped: boolean } {
  if (isCloudCodeV1Internal(urlPath, payload) && payload.request) {
    return { inner: payload.request, wrapped: true };
  }
  return { inner: payload as GeminiRequestBody, wrapped: false };
}

/**
 * Decode Gemini / CloudCode `contents[]` into CanonicalMessage[] while preserving
 * `thought: true` + `thoughtSignature` verbatim on both reasoning and functionCall parts.
 */
export function decodeGeminiContents(body: GeminiRequestBody): CanonicalMessage[] {
  const contents = Array.isArray(body.contents) ? body.contents : [];
  const out: CanonicalMessage[] = [];
  let seq = 1;
  let synthCallIdx = 0;

  for (const entry of contents) {
    if (!entry || typeof entry !== 'object') continue;
    const e = entry as Record<string, unknown>;
    const rawRole = String(e.role ?? 'user');
    const role: CanonicalMessage['role'] = rawRole === 'model' ? 'assistant' : 'user';
    const rawParts = Array.isArray(e.parts) ? e.parts : [];
    const parts: CanonicalPart[] = [];

    for (const rp of rawParts) {
      if (!rp || typeof rp !== 'object') continue;
      const p = rp as Record<string, unknown>;

      if (p.thought === true && typeof p.text === 'string') {
        parts.push({
          type: 'reasoning',
          text: p.text,
          signature: typeof p.thoughtSignature === 'string' ? p.thoughtSignature : undefined,
          rawVendor: p,
        });
        continue;
      }

      if (p.functionCall && typeof p.functionCall === 'object') {
        const fc = p.functionCall as Record<string, unknown>;
        const name = String(fc.name ?? 'tool');
        const callId = typeof fc.id === 'string' ? fc.id : `${name}_${++synthCallIdx}`;
        parts.push({
          type: 'tool_call',
          callId,
          name,
          argsJson: JSON.stringify(fc.args ?? {}),
          rawVendor: p, // preserves thoughtSignature if attached on the same part!
        });
        continue;
      }

      if (p.functionResponse && typeof p.functionResponse === 'object') {
        const fr = p.functionResponse as Record<string, unknown>;
        const name = String(fr.name ?? 'tool');
        const callId = typeof fr.id === 'string' ? fr.id : `${name}_${synthCallIdx}`;
        const respVal = fr.response;
        const content =
          typeof respVal === 'string'
            ? respVal
            : respVal && typeof respVal === 'object' && typeof (respVal as Record<string, unknown>).output === 'string'
              ? String((respVal as Record<string, unknown>).output)
              : JSON.stringify(respVal ?? {});
        parts.push({
          type: 'tool_result',
          callId,
          name,
          content,
          rawVendor: p,
        });
        continue;
      }

      if (p.inlineData && typeof p.inlineData === 'object') {
        const idata = p.inlineData as Record<string, unknown>;
        parts.push({
          type: 'image',
          mimeType: String(idata.mimeType ?? 'image/png'),
          dataBase64: typeof idata.data === 'string' ? idata.data : undefined,
        });
        continue;
      }

      if (typeof p.text === 'string') {
        parts.push({ type: 'text', text: p.text });
      }
    }

    if (parts.length === 0) continue;

    out.push({
      id: `gem_${seq}`,
      seq: seq++,
      role: parts.every((x) => x.type === 'tool_result') ? 'tool' : role,
      parts,
      rawVendor: { rawRole },
    });
  }

  return out;
}

export function encodeGeminiContents(
  originalInner: GeminiRequestBody,
  messages: readonly CanonicalMessage[],
): GeminiRequestBody {
  const contents: Array<{ role: 'user' | 'model'; parts: unknown[] }> = [];

  for (const msg of messages) {
    if (msg.role === 'system') continue;
    const role: 'user' | 'model' = msg.role === 'assistant' ? 'model' : 'user';
    const parts: unknown[] = [];

    for (const p of msg.parts) {
      switch (p.type) {
        case 'text':
          parts.push({ text: p.text });
          break;
        case 'reasoning':
          if (p.rawVendor) {
            parts.push(p.rawVendor);
          } else {
            parts.push({
              thought: true,
              text: p.text,
              ...(p.signature ? { thoughtSignature: p.signature } : {}),
            });
          }
          break;
        case 'tool_call': {
          if (p.rawVendor) {
            parts.push(p.rawVendor);
          } else {
            let args: unknown = {};
            try {
              args = JSON.parse(p.argsJson);
            } catch {
              args = { raw: p.argsJson };
            }
            parts.push({ functionCall: { id: p.callId, name: p.name, args } });
          }
          break;
        }
        case 'tool_result': {
          // If masked or synthesized, emit updated content while preserving id/name shape
          const existingFr = (p.rawVendor?.functionResponse as Record<string, unknown> | undefined) ?? {};
          parts.push({
            functionResponse: {
              ...(typeof existingFr.id === 'string' || p.callId ? { id: existingFr.id ?? p.callId } : {}),
              name: p.name,
              response: { output: p.content },
            },
          });
          break;
        }
        case 'image':
          if (p.dataBase64) {
            parts.push({ inlineData: { mimeType: p.mimeType, data: p.dataBase64 } });
          } else {
            parts.push({ text: `[ContextLoom archived image: ${p.blobRef ?? p.uri ?? p.mimeType}]` });
          }
          break;
      }
    }

    if (parts.length === 0) continue;

    // Gemini requires merging consecutive turns of the same role to preserve alternating user/model structure
    const prev = contents[contents.length - 1];
    if (prev && prev.role === role) {
      prev.parts.push(...parts);
    } else {
      contents.push({ role, parts });
    }
  }

  return { ...originalInner, contents };
}

export function injectToolsGemini(
  inner: GeminiRequestBody,
  schemas: readonly ToolSchemaDefinition[],
): GeminiRequestBody {
  const tools = Array.isArray(inner.tools) ? inner.tools.map((t) => ({ ...(t as Record<string, unknown>) })) : [];
  let declTarget = tools.find((t) => Array.isArray(t.functionDeclarations));
  if (!declTarget) {
    declTarget = { functionDeclarations: [] };
    tools.push(declTarget);
  }
  const decls = [...(declTarget.functionDeclarations as Record<string, unknown>[])];
  const names = new Set(decls.map((d) => String(d.name ?? '')));
  for (const s of schemas) {
    if (names.has(s.name)) continue;
    decls.push({
      name: s.name,
      description: s.description,
      parameters: s.parameters,
    });
  }
  declTarget.functionDeclarations = decls;
  return { ...inner, tools };
}

export function extractUsageGemini(
  resp: Record<string, unknown>,
): { inputTokens: number; cachedTokens: number; outputTokens: number } | null {
  const inner = (resp.response as Record<string, unknown> | undefined) ?? resp;
  const meta = inner.usageMetadata as Record<string, unknown> | undefined;
  if (!meta) return null;
  const promptTotal = Number(meta.promptTokenCount ?? 0);
  const cached = Number(meta.cachedContentTokenCount ?? 0);
  const out = Number(meta.candidatesTokenCount ?? 0);
  return {
    inputTokens: Math.max(0, promptTotal - cached),
    cachedTokens: cached,
    outputTokens: out,
  };
}

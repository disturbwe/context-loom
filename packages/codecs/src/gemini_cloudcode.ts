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

const SYNTHETIC_CALL_ID_PREFIX = '__loom_syn_';

function isSyntheticCallId(callId: string | undefined): boolean {
  return Boolean(callId && callId.startsWith(SYNTHETIC_CALL_ID_PREFIX));
}

function isGeminiResponseError(respVal: unknown): boolean {
  if (!respVal || typeof respVal !== 'object' || Array.isArray(respVal)) return false;
  const obj = respVal as Record<string, unknown>;
  if (!('error' in obj)) return false;
  return obj.error !== undefined && obj.error !== null && obj.error !== false;
}

function extractGeminiResponseContent(respVal: unknown): string {
  if (typeof respVal === 'string') return respVal;
  if (respVal && typeof respVal === 'object' && !Array.isArray(respVal)) {
    const obj = respVal as Record<string, unknown>;
    if (typeof obj.output === 'string') return obj.output;
    if (typeof obj.result === 'string') return obj.result;
    if (typeof obj.error === 'string') return obj.error;
  }
  return JSON.stringify(respVal ?? {});
}

/**
 * Decode Gemini / CloudCode `contents[]` into CanonicalMessage[] while preserving
 * `thought: true` + `thoughtSignature`, `fileData`, `executableCode`, `functionResponse`
 * structures verbatim and pairing parallel no-ID functionCalls 1:1 in FIFO order.
 */
export function decodeGeminiContents(body: GeminiRequestBody): CanonicalMessage[] {
  const contents = Array.isArray(body.contents) ? body.contents : [];
  const out: CanonicalMessage[] = [];
  const pendingNoIdByName = new Map<string, string[]>();
  let seq = 1;
  let synCounter = 0;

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
        const wireId = typeof fc.id === 'string' && fc.id.length > 0 ? fc.id : undefined;
        let callId: string;
        if (wireId) {
          callId = wireId;
        } else {
          callId = `${SYNTHETIC_CALL_ID_PREFIX}${++synCounter}_${name}`;
          const queue = pendingNoIdByName.get(name) ?? [];
          queue.push(callId);
          pendingNoIdByName.set(name, queue);
        }
        parts.push({
          type: 'tool_call',
          callId,
          name,
          argsJson: JSON.stringify(fc.args ?? {}),
          rawVendor: p, // preserves thoughtSignature and original absence/presence of id
        });
        continue;
      }

      if (p.functionResponse && typeof p.functionResponse === 'object') {
        const fr = p.functionResponse as Record<string, unknown>;
        const name = String(fr.name ?? 'tool');
        const wireId = typeof fr.id === 'string' && fr.id.length > 0 ? fr.id : undefined;
        let callId: string;
        if (wireId) {
          callId = wireId;
        } else {
          const queue = pendingNoIdByName.get(name);
          const matched = queue && queue.length > 0 ? queue.shift() : undefined;
          callId = matched ?? `${SYNTHETIC_CALL_ID_PREFIX}unmatched_${++synCounter}_${name}`;
        }
        const respVal = fr.response;
        const isError = isGeminiResponseError(respVal);
        const content = extractGeminiResponseContent(respVal);
        parts.push({
          type: 'tool_result',
          callId,
          name,
          content,
          isError,
          rawVendor: p,
        });
        continue;
      }

      if (p.inlineData && typeof p.inlineData === 'object') {
        const idata = p.inlineData as Record<string, unknown>;
        const mimeType = String(idata.mimeType ?? 'image/png');
        if (mimeType.startsWith('image/')) {
          parts.push({
            type: 'image',
            mimeType,
            dataBase64: typeof idata.data === 'string' ? idata.data : undefined,
            rawVendor: p,
          });
        } else {
          // Non-image inlineData (PDF/audio/video): preserve losslessly via rawVendor
          parts.push({ type: 'text', text: '', rawVendor: p });
        }
        continue;
      }

      if (typeof p.text === 'string') {
        parts.push({ type: 'text', text: p.text, rawVendor: p });
        continue;
      }

      // Lossless passthrough for fileData (PDF/audio/video), executableCode, codeExecutionResult, or future parts
      if (Object.keys(p).length > 0) {
        parts.push({ type: 'text', text: '', rawVendor: p });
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
        case 'text': {
          const raw = p.rawVendor;
          if (raw && typeof raw === 'object') {
            if (typeof raw.text === 'string' && raw.thought !== true) {
              parts.push(raw.text === p.text ? raw : { ...raw, text: p.text });
              break;
            }
            if (!('text' in raw) && p.text === '') {
              // Lossless passthrough for fileData / executableCode / codeExecutionResult / unknown parts
              parts.push(raw);
              break;
            }
          }
          parts.push({ text: p.text });
          break;
        }
        case 'reasoning':
          if (p.rawVendor && typeof p.rawVendor.text === 'string' && p.rawVendor.text === p.text) {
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
            const fc: Record<string, unknown> = { name: p.name, args };
            if (p.callId && !isSyntheticCallId(p.callId)) {
              fc.id = p.callId;
            }
            parts.push({ functionCall: fc });
          }
          break;
        }
        case 'tool_result': {
          if (!p.maskedObsId && p.rawVendor) {
            parts.push(p.rawVendor);
            break;
          }
          // Masked or synthesized tool_result: preserve original functionResponse envelope
          // (attachments `parts`, extra response keys, scheduling/willContinue, and original id presence/absence).
          const existingFr = (p.rawVendor?.functionResponse as Record<string, unknown> | undefined) ?? {};
          const existingResp =
            existingFr.response && typeof existingFr.response === 'object'
              ? { ...(existingFr.response as Record<string, unknown>) }
              : {};
          const wireId =
            typeof existingFr.id === 'string' && existingFr.id.length > 0
              ? existingFr.id
              : p.callId && !isSyntheticCallId(p.callId)
                ? p.callId
                : undefined;
          if (p.isError) {
            delete existingResp.output;
            existingResp.error = p.content;
          } else {
            delete existingResp.error;
            existingResp.output = p.content;
          }
          const nextFr: Record<string, unknown> = {
            ...existingFr,
            name: p.name,
            response: existingResp,
          };
          if (wireId) {
            nextFr.id = wireId;
          } else {
            delete nextFr.id;
          }
          const outerPart = p.rawVendor ? { ...p.rawVendor, functionResponse: nextFr } : { functionResponse: nextFr };
          parts.push(outerPart);
          break;
        }
        case 'image':
          if (p.blobRef && !p.dataBase64) {
            parts.push({ text: `[ContextLoom archived image: ${p.blobRef}]` });
          } else if (p.rawVendor) {
            parts.push(p.rawVendor);
          } else if (p.dataBase64) {
            parts.push({ inlineData: { mimeType: p.mimeType, data: p.dataBase64 } });
          } else if (p.uri) {
            parts.push({ fileData: { mimeType: p.mimeType, fileUri: p.uri } });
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

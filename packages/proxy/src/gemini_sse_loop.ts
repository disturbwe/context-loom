import type http from 'node:http';
import {
  ContextLoomEngine,
  executeLoomTool,
  getLoomToolSchemas,
  type CanonicalMessage,
} from '@context-loom/core';
import {
  decodeGeminiContents,
  encodeGeminiContents,
  extractUsageGemini,
  injectToolsGemini,
} from '@context-loom/codecs';

const LOOM_TOOL_NAMES = new Set([
  'ctx_status',
  'ctx_fold',
  'ctx_search',
  'ctx_restore',
  'ctx_ledger',
  'ctx_cache',
]);

/** Seamless compatibility aliases so in-flight AGY sessions never throw unknown-tool after cutover. */
const LEGACY_TOOL_ALIASES: Record<string, string> = {
  acp_status: 'ctx_status',
  compress: 'ctx_fold',
  search_context: 'ctx_search',
  decompress: 'ctx_restore',
  acp_cache: 'ctx_cache',
};

export function resolveLoomToolName(name: string): string | null {
  if (LOOM_TOOL_NAMES.has(name)) return name;
  return LEGACY_TOOL_ALIASES[name] ?? null;
}

const GEMINI_SYSTEM_GUIDANCE = [
  'Context management is handled by Context Loom (SQLite FTS5 archive).',
  '- Stale large tool outputs outside the hot window are archived automatically on cache-aware epoch boundaries into restorable obs_... stubs.',
  '- Call ctx_status to view foldable seq ranges, ctx_fold to fold completed spans (partial commit, never all-or-nothing), ctx_search/ctx_restore to retrieve archived verbatim details, ctx_ledger to mark finished objectives done, and ctx_cache to inspect prompt-cache hit rates.',
].join('\n');

export function appendGeminiSystemGuidance(inner: Record<string, unknown>): Record<string, unknown> {
  const sys = inner.systemInstruction as { role?: string; parts?: Array<Record<string, unknown>> } | undefined;
  const existingParts = Array.isArray(sys?.parts) ? sys.parts : [];
  const alreadyPresent = existingParts.some(
    (p) => typeof p.text === 'string' && p.text.includes('Context management is handled by Context Loom'),
  );
  if (alreadyPresent) return inner;

  return {
    ...inner,
    systemInstruction: {
      ...(sys ?? { role: 'user' }),
      parts: [...existingParts, { text: `\n\n${GEMINI_SYSTEM_GUIDANCE}` }],
    },
  };
}

function mapLegacyArgs(canonicalTool: string, rawArgs: Record<string, unknown>): Record<string, unknown> {
  if (canonicalTool === 'ctx_restore' && !rawArgs.id && typeof rawArgs.blockId === 'string') {
    return { ...rawArgs, id: rawArgs.blockId };
  }
  return rawArgs;
}

interface GeminiFunctionCallPart {
  functionCall: { id?: string; name: string; args?: Record<string, unknown> };
  thoughtSignature?: string;
}

interface ParsedSseEvent {
  rawBlock: string;
  json?: Record<string, unknown>;
}

function splitCompleteSseEvents(buffer: string): { events: ParsedSseEvent[]; rest: string } {
  const events: ParsedSseEvent[] = [];
  let remaining = buffer;

  while (true) {
    const sepIdx = remaining.search(/\r?\n\r?\n/);
    if (sepIdx === -1) break;
    const sepLen = remaining.startsWith('\r\n\r\n', sepIdx) ? 4 : 2;
    const rawBlock = remaining.slice(0, sepIdx + sepLen);
    remaining = remaining.slice(sepIdx + sepLen);

    const dataLines = rawBlock
      .split(/\r?\n/)
      .filter((l) => l.startsWith('data:'))
      .map((l) => l.slice(5).trim());

    let json: Record<string, unknown> | undefined;
    if (dataLines.length > 0) {
      const joined = dataLines.join('\n');
      if (joined && joined !== '[DONE]') {
        try {
          json = JSON.parse(joined) as Record<string, unknown>;
        } catch {
          json = undefined;
        }
      }
    }
    events.push({ rawBlock, json });
  }

  return { events, rest: remaining };
}

function extractPartsFromGeminiEvent(json?: Record<string, unknown>): Array<Record<string, unknown>> {
  if (!json) return [];
  const root = (json.response && typeof json.response === 'object' ? json.response : json) as Record<string, unknown>;
  const candidates = Array.isArray(root.candidates) ? (root.candidates as Array<Record<string, unknown>>) : [];
  const content = candidates[0]?.content as { parts?: Array<Record<string, unknown>> } | undefined;
  return Array.isArray(content?.parts) ? content.parts : [];
}

function stripLoomCallsFromEvent(ev: ParsedSseEvent): string {
  if (!ev.json) return ev.rawBlock;
  const cloned = JSON.parse(JSON.stringify(ev.json)) as Record<string, unknown>;
  const root = (cloned.response && typeof cloned.response === 'object' ? cloned.response : cloned) as Record<string, unknown>;
  const candidates = Array.isArray(root.candidates) ? (root.candidates as Array<Record<string, unknown>>) : [];
  const content = candidates[0]?.content as { parts?: Array<Record<string, unknown>> } | undefined;
  if (!content || !Array.isArray(content.parts)) return ev.rawBlock;

  const filtered = content.parts.filter((p) => {
    const fc = p.functionCall as { name?: string } | undefined;
    return !(fc?.name && resolveLoomToolName(fc.name));
  });
  if (filtered.length === content.parts.length) return ev.rawBlock;
  content.parts = filtered;
  return `data: ${JSON.stringify(cloned)}\n\n`;
}

export interface GeminiLoopContext {
  engine: ContextLoomEngine;
  sessionId: string;
  model?: string;
  contextWindow: number;
  wrapped: boolean;
  outerEnvelope: Record<string, unknown>;
  initialInner: Record<string, unknown>;
  initialCanonical: CanonicalMessage[];
  pendingNotes: Map<string, string[]>;
  sendUpstream: (bodyBuf: Buffer) => Promise<http.IncomingMessage | null>;
  clientRes: http.ServerResponse;
  onStats: (delta: { tokensSaved: number; sanitizerRepairs: number; toolLoops: number }) => void;
}

const MAX_TOOL_LOOPS = 4;

/**
 * Full Gemini CloudCode v1internal SSE streaming + server-side Context Loom tool loop.
 * - Normal text and host tool turns stream with 0ms added latency (thought chunks buffered only until first non-thought part).
 * - Pure ctx_* tool turns execute locally inside the proxy and seamlessly loop upstream (with immediate ctx_fold effect!).
 * - Mixed turns (ctx_* + host tool) execute ctx_* locally, queue results for the next user turn, and strip ctx_* from the forwarded SSE.
 */
export async function handleGeminiWithToolLoop(ctx: GeminiLoopContext): Promise<void> {
  const { engine, sessionId, wrapped, outerEnvelope, pendingNotes, clientRes } = ctx;
  let currentInner = ctx.initialInner;
  let canonical = ctx.initialCanonical;
  let toolLoops = 0;

  for (let loop = 0; loop <= MAX_TOOL_LOOPS; loop++) {
    // 1. Materialize current conversation (applies any newly committed ctx_fold immediately!)
    const mat = engine.materialize(sessionId, canonical, {
      agent: 'gemini_cloudcode',
      model: ctx.model,
      contextWindowOverride: ctx.contextWindow,
    });
    ctx.onStats({
      tokensSaved: loop === 0 ? mat.tokensSaved : 0,
      sanitizerRepairs: mat.sanitizer.synthesizedToolResults + mat.sanitizer.droppedOrphanToolResults,
      toolLoops: loop > 0 ? 1 : 0,
    });

    // Attach queued mixed-tool results or hard-watermark tail advisory cleanly to last user message (0 prefix churn!)
    const outMessages = [...mat.messages];
    const extraTailNotes: string[] = [];
    const queued = pendingNotes.get(sessionId);
    if (queued && queued.length > 0) {
      extraTailNotes.push(`[ContextLoom parallel tool results]\n${queued.join('\n\n')}`);
      pendingNotes.delete(sessionId);
    }
    if (mat.advisory && loop === 0) {
      extraTailNotes.push(`[ContextLoom Note: ${mat.advisory}]`);
    }
    if (extraTailNotes.length > 0 && outMessages.length > 0) {
      const lastIdx = outMessages.length - 1;
      const tail = outMessages[lastIdx]!;
      if (tail.role === 'user') {
        outMessages[lastIdx] = {
          ...tail,
          parts: [...tail.parts, { type: 'text', text: `\n\n${extraTailNotes.join('\n\n')}` }],
          rawVendor: undefined,
        };
      }
    }

    let encodedInner = encodeGeminiContents(currentInner, outMessages);
    encodedInner = appendGeminiSystemGuidance(encodedInner);
    encodedInner = injectToolsGemini(encodedInner, getLoomToolSchemas());

    const payloadObj = wrapped ? { ...outerEnvelope, request: encodedInner } : encodedInner;
    const upstreamRes = await ctx.sendUpstream(Buffer.from(JSON.stringify(payloadObj), 'utf8'));
    if (!upstreamRes) {
      if (!clientRes.headersSent) {
        clientRes.writeHead(502, { 'content-type': 'application/json' });
        clientRes.end(JSON.stringify({ error: 'ContextLoom upstream unavailable after retries' }));
      } else if (!clientRes.writableEnded) {
        clientRes.end();
      }
      return;
    }

    const status = upstreamRes.statusCode ?? 200;
    const ct = String(upstreamRes.headers['content-type'] ?? '');
    const isSse = ct.includes('text/event-stream');

    // Non-2xx or non-SSE responses pass straight through untouched
    if (status < 200 || status >= 300 || !isSse) {
      const respHeaders: Record<string, string | string[]> = {};
      for (const [k, v] of Object.entries(upstreamRes.headers)) {
        if (!v || k.toLowerCase() === 'transfer-encoding') continue;
        respHeaders[k] = v;
      }
      clientRes.writeHead(status, respHeaders);
      upstreamRes.pipe(clientRes);
      return;
    }

    // Stream SSE with zero-latency gate
    const decision = await consumeSseTurn(upstreamRes, clientRes, (json) => {
      const usage = extractUsageGemini(json);
      if (usage) engine.cache.recordUsage(sessionId, usage, mat.prefixHash);
    });

    if (decision.mode === 'streamed') {
      return;
    }

    // Intercepted one or more ctx_* function calls!
    const loomCalls: GeminiFunctionCallPart[] = [];
    const hostCalls: GeminiFunctionCallPart[] = [];
    for (const part of decision.allModelParts) {
      const fc = part.functionCall as { id?: string; name?: string; args?: Record<string, unknown> } | undefined;
      if (!fc?.name) continue;
      if (resolveLoomToolName(fc.name)) {
        loomCalls.push(part as unknown as GeminiFunctionCallPart);
      } else {
        hostCalls.push(part as unknown as GeminiFunctionCallPart);
      }
    }

    // Execute all intercepted Context Loom tools locally right now
    const loomResults: Array<{ id?: string; name: string; output: string; isError: boolean }> = [];
    for (const call of loomCalls) {
      const canonicalName = resolveLoomToolName(call.functionCall.name)!;
      const mappedArgs = mapLegacyArgs(canonicalName, call.functionCall.args ?? {});
      const res = executeLoomTool(engine, sessionId, canonical, canonicalName, mappedArgs);
      loomResults.push({
        id: call.functionCall.id,
        name: call.functionCall.name,
        output: res.text,
        isError: Boolean(res.isError),
      });
    }

    // Subcase B: Mixed turn (ctx_* + host tool) OR hit max loops -> strip ctx_*, queue notes, flush clean SSE to AGY
    if (hostCalls.length > 0 || loop >= MAX_TOOL_LOOPS) {
      const notes = loomResults.map((r) => `(${r.name}): ${r.output}`);
      const prev = pendingNotes.get(sessionId) ?? [];
      pendingNotes.set(sessionId, [...prev, ...notes]);

      if (!clientRes.headersSent) {
        clientRes.writeHead(status, decision.respHeaders);
      }
      for (const ev of decision.bufferedEvents) {
        clientRes.write(stripLoomCallsFromEvent(ev));
      }
      clientRes.end();
      return;
    }

    // Subcase A: Pure ctx_* turn -> append model functionCall + user functionResponse and loop upstream!
    toolLoops++;
    const nextContents = Array.isArray(encodedInner.contents)
      ? [...(encodedInner.contents as Array<Record<string, unknown>>)]
      : [];

    nextContents.push({
      role: 'model',
      parts: decision.allModelParts,
    });
    nextContents.push({
      role: 'user',
      parts: loomResults.map((r) => ({
        functionResponse: {
          ...(r.id ? { id: r.id } : {}),
          name: r.name,
          response: r.isError ? { error: r.output } : { output: r.output },
        },
      })),
    });

    currentInner = { ...encodedInner, contents: nextContents };
    canonical = decodeGeminiContents(currentInner);
  }
}

type SseTurnDecision =
  | { mode: 'streamed' }
  | {
      mode: 'intercepted';
      respHeaders: Record<string, string | string[]>;
      bufferedEvents: ParsedSseEvent[];
      allModelParts: Array<Record<string, unknown>>;
    };

function consumeSseTurn(
  upstreamRes: http.IncomingMessage,
  clientRes: http.ServerResponse,
  onUsageJson: (json: Record<string, unknown>) => void,
): Promise<SseTurnDecision> {
  return new Promise((resolve) => {
    const respHeaders: Record<string, string | string[]> = {};
    for (const [k, v] of Object.entries(upstreamRes.headers)) {
      if (!v || k.toLowerCase() === 'transfer-encoding') continue;
      respHeaders[k] = v;
    }

    let state: 'buffering' | 'passthrough' | 'intercepting' = 'buffering';
    let sseBuf = '';
    let settled = false;
    const bufferedEvents: ParsedSseEvent[] = [];
    const allModelParts: Array<Record<string, unknown>> = [];
    let latestUsageJson: Record<string, unknown> | null = null;

    // Send SSE comment heartbeats every 15s while buffering long thinking turns or tool loops
    // so clients (e.g. AGY's 5m stream idle timeout) never perceive the stream as dead.
    const keepaliveTimer = setInterval(() => {
      if (settled || clientRes.writableEnded || state === 'passthrough') return;
      if (!clientRes.headersSent) {
        clientRes.writeHead(upstreamRes.statusCode ?? 200, respHeaders);
      }
      clientRes.write(': keepalive\n\n');
    }, 15_000);
    keepaliveTimer.unref?.();

    const cleanup = () => {
      clearInterval(keepaliveTimer);
      clientRes.removeListener('close', onClientClose);
    };

    const onClientClose = () => {
      if (!clientRes.writableEnded && !upstreamRes.complete) {
        upstreamRes.destroy();
      }
    };
    clientRes.once('close', onClientClose);

    const flushToClient = () => {
      if (clientRes.writableEnded) {
        bufferedEvents.length = 0;
        return;
      }
      if (!clientRes.headersSent) {
        clientRes.writeHead(upstreamRes.statusCode ?? 200, respHeaders);
      }
      for (const ev of bufferedEvents) {
        clientRes.write(ev.rawBlock);
      }
      bufferedEvents.length = 0;
    };

    const handleEvent = (ev: ParsedSseEvent) => {
      if (ev.json) {
        const inner = (ev.json.response && typeof ev.json.response === 'object' ? ev.json.response : ev.json) as Record<string, unknown>;
        if (inner.usageMetadata) {
          latestUsageJson = ev.json;
        }
      }
      const parts = extractPartsFromGeminiEvent(ev.json);
      if (parts.length > 0) {
        allModelParts.push(...parts);
      }

      if (state === 'passthrough') {
        if (!clientRes.writableEnded) {
          clientRes.write(ev.rawBlock);
        }
        return;
      }

      bufferedEvents.push(ev);

      if (state === 'intercepting') {
        return;
      }

      // Currently buffering (only thought-only / metadata chunks seen so far)
      const hasLoomCall = parts.some((p) => {
        const fc = p.functionCall as { name?: string } | undefined;
        return Boolean(fc?.name && resolveLoomToolName(fc.name));
      });
      if (hasLoomCall) {
        state = 'intercepting';
        return;
      }

      const hasVisibleOutput = parts.some(
        (p) => (typeof p.text === 'string' && p.text.length > 0 && !p.thought) || Boolean(p.functionCall),
      );
      if (hasVisibleOutput) {
        state = 'passthrough';
        flushToClient();
      }
    };

    const finishAborted = () => {
      if (settled) return;
      settled = true;
      cleanup();
      if (latestUsageJson) {
        onUsageJson(latestUsageJson);
      }
      if (state === 'buffering') flushToClient();
      if (!clientRes.writableEnded) clientRes.end();
      resolve({ mode: 'streamed' });
    };

    upstreamRes.on('data', (chunk: Buffer) => {
      sseBuf += chunk.toString('utf8');
      const { events, rest } = splitCompleteSseEvents(sseBuf);
      sseBuf = rest;
      for (const ev of events) {
        handleEvent(ev);
      }
    });

    upstreamRes.on('end', () => {
      if (settled) return;
      settled = true;
      cleanup();

      if (sseBuf.trim()) {
        const { events } = splitCompleteSseEvents(`${sseBuf}\n\n`);
        for (const ev of events) handleEvent(ev);
      }

      if (latestUsageJson) {
        onUsageJson(latestUsageJson);
      }

      if (state === 'intercepting') {
        resolve({ mode: 'intercepted', respHeaders, bufferedEvents, allModelParts });
        return;
      }

      if (state === 'buffering') {
        flushToClient();
      }
      if (!clientRes.writableEnded) clientRes.end();
      resolve({ mode: 'streamed' });
    });

    upstreamRes.on('error', finishAborted);
    // CRITICAL: In Node 24, premature upstream socket resets emit 'close' without 'end' or 'error'.
    // Always terminate the client response immediately instead of hanging until the 5m idle timeout!
    upstreamRes.once('close', finishAborted);
  });
}

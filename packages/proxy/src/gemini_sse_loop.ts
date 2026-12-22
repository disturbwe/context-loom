import type http from 'node:http';
import { StringDecoder } from 'node:string_decoder';
import {
  ContextLoomEngine,
  executeLoomTool,
  getLoomToolSchemas,
  type CanonicalMessage,
  type ContextLoomConfig,
} from '@context-loom/core';
import {
  encodeGeminiContents,
  extractUsageGemini,
  injectToolsGemini,
} from '@context-loom/codecs';
import {
  buildFirstTimeOffloadActivityEvent,
  buildMaskActivityEvent,
  buildToolActivityEvent,
  emitLoomActivity,
  type ActivityChannel,
} from './activity.js';
import {
  createSafeResponseWriter,
  extractGeminiHostToolNames,
  filterResponseHeaders,
  lruSet,
  pipeStreamSafely,
  resolveLoomToolName,
  type SafeResponseWriter,
} from './stream_utils.js';

export { resolveLoomToolName };

const GEMINI_SYSTEM_GUIDANCE = [
  'Context management is handled by Context Loom (SQLite FTS5 archive, model-driven mode with >=88% emergency safety net).',
  'Context Loom batches small ctx_prune requests to preserve a hot prefix. Stale outputs can be archived when the cache expires or context pressure is high. Queued requests need no repetition.',
  '- Act promptly when you see a `[ContextLoom Note: Cleanup Recommended / URGENT ...]` at the end of a turn (or after finishing a large exploration/sub-task): prefer `ctx_prune` FIRST (1-line `note` extract or discard raw `[stale]`/`[log]` outputs using exact `ref` like `"7#2"` or `seq`) so your reasoning and decision trail stay intact. Reserve `ctx_fold` only for thoroughly finished old sub-tasks or high-watermark / tier-cliff pressure. Skip only items actively needed for the current step.',
  '- Batch all finished old tasks in one `ctx_fold` call. Merge adjacent spans and pass separate ranges across gaps. Each call rebuilds the cached prefix. When folding, keep exact file paths with line numbers, function/type signatures, key numbers/error codes, and decisions verbatim.',
  '- Everything pruned or folded is archived verbatim in SQLite FTS5 (`ctx_search` / `ctx_restore` anytime); AGENTS.md, SOUL.md, MEMORY.md, and rules/*.md are permanently exempt, active SKILL.md files are hot-protected, and stale or older skills may be unloaded as [stale] / [skill].',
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
  eventName?: string;
  json?: Record<string, unknown>;
}

interface ThoughtSignatureCarrier {
  value?: string;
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

    let eventName: string | undefined;
    const dataLines: string[] = [];
    for (const line of rawBlock.split(/\r?\n/)) {
      if (line.startsWith('event:')) {
        eventName = line.slice(6).trim();
      } else if (line.startsWith('data:')) {
        dataLines.push(line.slice(5).trimStart());
      }
    }

    let json: Record<string, unknown> | undefined;
    if (dataLines.length > 0) {
      const joined = dataLines.join('\n').trim();
      if (joined && joined !== '[DONE]') {
        try {
          json = JSON.parse(joined) as Record<string, unknown>;
        } catch {
          json = undefined;
        }
      }
    }
    events.push({ rawBlock, eventName, json });
  }

  return { events, rest: remaining };
}

function isGeminiErrorEvent(ev: ParsedSseEvent): boolean {
  if (ev.eventName === 'error') return true;
  if (!ev.json) return false;
  if (ev.json.error !== undefined) return true;
  const resp = ev.json.response;
  if (resp && typeof resp === 'object' && (resp as Record<string, unknown>).error !== undefined) {
    return true;
  }
  return false;
}

function extractPartsFromGeminiEvent(json?: Record<string, unknown>): Array<Record<string, unknown>> {
  if (!json) return [];
  const root = (json.response && typeof json.response === 'object' ? json.response : json) as Record<string, unknown>;
  const candidates = Array.isArray(root.candidates) ? (root.candidates as Array<Record<string, unknown>>) : [];
  const content = candidates[0]?.content as { parts?: Array<Record<string, unknown>> } | undefined;
  return Array.isArray(content?.parts) ? content.parts : [];
}

function isLoomFunctionCallPart(
  part: Record<string, unknown>,
  hostToolNames: ReadonlySet<string>,
): part is Record<string, unknown> & GeminiFunctionCallPart {
  const fc = part.functionCall as { name?: unknown } | undefined;
  return Boolean(fc && typeof fc.name === 'string' && resolveLoomToolName(fc.name, hostToolNames));
}

/**
 * Strip Context Loom `functionCall` parts from a Gemini SSE event while preserving
 * any `thoughtSignature` onto the first remaining host `functionCall` part (including
 * across adjacent chunks via `sigCarrier`). Returns `null` if stripping removed all
 * parts and the event carries no `finishReason`, `usageMetadata`, or `error`.
 */
function stripLoomCallsFromEvent(
  ev: ParsedSseEvent,
  hostToolNames: ReadonlySet<string>,
  sigCarrier: ThoughtSignatureCarrier,
): { serialized: string | null; hasVisibleContent: boolean } {
  if (!ev.json) {
    return { serialized: ev.rawBlock, hasVisibleContent: false };
  }

  const cloned = structuredClone(ev.json) as Record<string, unknown>;
  const root = (
    cloned.response && typeof cloned.response === 'object' ? cloned.response : cloned
  ) as Record<string, unknown>;
  const candidates = Array.isArray(root.candidates) ? (root.candidates as Array<Record<string, unknown>>) : [];
  if (candidates.length === 0) {
    return { serialized: ev.rawBlock, hasVisibleContent: false };
  }

  let removedAny = false;
  let mutatedAny = false;
  let anyCandidateHasMetadata = Boolean(root.usageMetadata || root.error || cloned.error);
  let anyCandidateKeptContent = false;
  let hasVisibleContent = false;

  for (const cand of candidates) {
    if (!cand || typeof cand !== 'object') continue;
    if (cand.finishReason !== undefined) {
      anyCandidateHasMetadata = true;
    }
    const content = cand.content as { parts?: Array<Record<string, unknown>> } | undefined;
    if (!content || !Array.isArray(content.parts)) continue;

    const filtered: Array<Record<string, unknown>> = [];
    for (const part of content.parts) {
      if (isLoomFunctionCallPart(part, hostToolNames)) {
        removedAny = true;
        if (typeof part.thoughtSignature === 'string' && part.thoughtSignature && !sigCarrier.value) {
          sigCarrier.value = part.thoughtSignature;
        }
        continue;
      }
      filtered.push(part);
    }

    if (sigCarrier.value) {
      for (const part of filtered) {
        if (part.functionCall && typeof part.functionCall === 'object') {
          if (typeof part.thoughtSignature !== 'string' || !part.thoughtSignature) {
            part.thoughtSignature = sigCarrier.value;
            mutatedAny = true;
          }
          sigCarrier.value = undefined;
          break;
        }
      }
    }

    for (const part of filtered) {
      if ((typeof part.text === 'string' && part.text.length > 0 && !part.thought) || Boolean(part.functionCall)) {
        hasVisibleContent = true;
      }
    }

    if (filtered.length > 0) {
      anyCandidateKeptContent = true;
      content.parts = filtered;
    } else if (removedAny) {
      delete cand.content;
    }
  }

  if (!removedAny && !mutatedAny) {
    return { serialized: ev.rawBlock, hasVisibleContent };
  }

  if (!anyCandidateKeptContent && !anyCandidateHasMetadata) {
    return { serialized: null, hasVisibleContent: false };
  }

  return {
    serialized: `data: ${JSON.stringify(cloned)}\n\n`,
    hasVisibleContent,
  };
}

function appendGeminiInternalTurn(
  contents: Array<Record<string, unknown>>,
  role: 'model' | 'user',
  parts: Array<Record<string, unknown>>,
): void {
  if (parts.length === 0) return;
  const prev = contents[contents.length - 1];
  if (prev && prev.role === role && Array.isArray(prev.parts)) {
    prev.parts = [...(prev.parts as Array<Record<string, unknown>>), ...parts];
  } else {
    contents.push({ role, parts });
  }
}

export interface GeminiLoopContext {
  engine: ContextLoomEngine;
  sessionId: string;
  model?: string;
  contextWindow: number;
  configOverride?: Partial<ContextLoomConfig>;
  wrapped: boolean;
  outerEnvelope: Record<string, unknown>;
  initialInner: Record<string, unknown>;
  initialCanonical: CanonicalMessage[];
  pendingNotes: Map<string, string[]>;
  sendUpstream: (bodyBuf: Buffer) => Promise<http.IncomingMessage | null>;
  clientRes: http.ServerResponse;
  onStats: (delta: { tokensSaved: number; sanitizerRepairs: number; toolLoops: number }) => void;
  keepaliveIntervalMs?: number;
  activityChannel?: ActivityChannel;
}

const MAX_TOOL_LOOPS = 8;
const MAX_NON_SSE_CAPTURE_BYTES = 512 * 1024;

/**
 * Full Gemini CloudCode v1internal SSE streaming + server-side Context Loom tool loop.
 * - Normal text and host tool turns stream with 0ms added latency (thought chunks buffered only until first non-thought part).
 * - Pure ctx_* tool turns execute locally inside the proxy and seamlessly loop upstream (with immediate ctx_fold effect!).
 * - Mixed turns (ctx_* + host tool) and late ctx_* calls after passthrough execute ctx_* locally (only on healthy stream end),
 *   queue results for the next user/tool turn, and strip ctx_* from the forwarded SSE while preserving thoughtSignature.
 */
export async function handleGeminiWithToolLoop(ctx: GeminiLoopContext): Promise<void> {
  const { engine, sessionId, wrapped, outerEnvelope, pendingNotes, clientRes } = ctx;
  const writer = createSafeResponseWriter(clientRes);
  const baseCanonical = ctx.initialCanonical;
  const hostToolNames = extractGeminiHostToolNames(ctx.initialInner);
  const keepaliveIntervalMs = ctx.keepaliveIntervalMs ?? 15_000;

  const internalTurns: Array<{
    modelParts: Array<Record<string, unknown>>;
    responseParts: Array<Record<string, unknown>>;
  }> = [];

  let attachedTailNotes: string[] = [];

  const executeLoomCalls = (
    calls: GeminiFunctionCallPart[],
  ): Array<{ id?: string; name: string; output: string; isError: boolean }> => {
    const out: Array<{ id?: string; name: string; output: string; isError: boolean }> = [];
    for (const call of calls) {
      const canonicalName = resolveLoomToolName(call.functionCall.name, hostToolNames) ?? call.functionCall.name;
      const mappedArgs = mapLegacyArgs(canonicalName, call.functionCall.args ?? {});
      const res = executeLoomTool(engine, sessionId, baseCanonical, canonicalName, mappedArgs);
      const actEv = buildToolActivityEvent(canonicalName, mappedArgs, res.text, Boolean(res.isError));
      if (actEv) {
        emitLoomActivity(ctx.activityChannel, actEv);
      }
      out.push({
        id: call.functionCall.id,
        name: call.functionCall.name,
        output: res.text,
        isError: Boolean(res.isError),
      });
    }
    return out;
  };

  const queuePendingNotes = (results: Array<{ name: string; output: string }>): void => {
    if (results.length === 0) return;
    const notes = results.map((r) => `(${r.name}): ${r.output}`);
    const prev = pendingNotes.get(sessionId) ?? [];
    lruSet(pendingNotes, sessionId, [...prev, ...notes]);
  };

  const safeRecordUsage = (json: Record<string, unknown>, prefixHash: string): void => {
    try {
      const usage = extractUsageGemini(json);
      if (usage) {
        engine.cache.recordUsage(sessionId, usage, prefixHash);
      }
    } catch {
      // Never fail an SSE stream on transient SQLite/telemetry errors
    }
  };

  for (let loop = 0; loop <= MAX_TOOL_LOOPS; loop++) {
    // 1. Materialize against the original host timeline (stable seq + immediate ctx_fold effect)
    const mat = engine.materialize(sessionId, baseCanonical, {
      agent: 'gemini_cloudcode',
      model: ctx.model,
      contextWindowOverride: ctx.contextWindow,
      configOverride: ctx.configOverride,
      suppressAdvisory: loop > 0,
    });
    ctx.onStats({
      tokensSaved: loop === 0 ? mat.tokensSaved : 0,
      sanitizerRepairs: mat.sanitizer.synthesizedToolResults + mat.sanitizer.droppedOrphanToolResults,
      toolLoops: loop > 0 ? 1 : 0,
    });
    if (loop === 0) {
      const ftoEv = buildFirstTimeOffloadActivityEvent(
        mat.firstTimeOffloadCount,
        mat.firstTimeOffloadTokensSaved,
      );
      if (ftoEv) {
        emitLoomActivity(ctx.activityChannel, ftoEv);
      }
      const maskEv = buildMaskActivityEvent(mat.masking);
      if (maskEv) {
        emitLoomActivity(ctx.activityChannel, maskEv);
      }
    }

    // Attach queued mixed-tool results or watermark advisory cleanly to tail user/tool turn (0 prefix churn)
    const outMessages = [...mat.messages];
    if (loop === 0) {
      const candidateNotes: string[] = [];
      const queued = pendingNotes.get(sessionId);
      let hasQueuedNotes = false;
      if (queued && queued.length > 0) {
        candidateNotes.push(`[ContextLoom parallel tool results]\n${queued.join('\n\n')}`);
        hasQueuedNotes = true;
      }
      if (mat.advisory) {
        candidateNotes.push(`[ContextLoom Note: ${mat.advisory}]`);
      }

      if (candidateNotes.length > 0 && outMessages.length > 0) {
        const lastIdx = outMessages.length - 1;
        const tail = outMessages[lastIdx]!;
        // Gemini functionResponse turns decode as role='tool' and serialize as role='user' on wire
        if (tail.role === 'user' || tail.role === 'tool') {
          attachedTailNotes = candidateNotes;
          if (hasQueuedNotes) {
            pendingNotes.delete(sessionId);
          }
          if (mat.advisory) {
            engine.recordEvent(sessionId, {
              kind: 'nudge_injected',
              tokensBefore: mat.calibratedTokens,
              detail: `tier=${mat.advisoryTier ?? 'unknown'};compressible=${mat.compressibleTokens}`,
            });
          }
        }
      }
    }

    if (attachedTailNotes.length > 0 && outMessages.length > 0) {
      const lastIdx = outMessages.length - 1;
      const tail = outMessages[lastIdx]!;
      if (tail.role === 'user' || tail.role === 'tool') {
        outMessages[lastIdx] = {
          ...tail,
          parts: [...tail.parts, { type: 'text', text: `\n\n${attachedTailNotes.join('\n\n')}` }],
          rawVendor: undefined,
        };
      }
    }

    let encodedInner = encodeGeminiContents(ctx.initialInner, outMessages);
    if (internalTurns.length > 0) {
      const nextContents = Array.isArray(encodedInner.contents)
        ? (encodedInner.contents as Array<Record<string, unknown>>).map((c) => ({ ...c }))
        : [];
      for (const turn of internalTurns) {
        appendGeminiInternalTurn(nextContents, 'model', turn.modelParts);
        appendGeminiInternalTurn(nextContents, 'user', turn.responseParts);
      }
      encodedInner = { ...encodedInner, contents: nextContents };
    }
    encodedInner = appendGeminiSystemGuidance(encodedInner);
    encodedInner = injectToolsGemini(encodedInner, getLoomToolSchemas());

    const payloadObj = wrapped ? { ...outerEnvelope, request: encodedInner } : encodedInner;
    const upstreamRes = await ctx.sendUpstream(Buffer.from(JSON.stringify(payloadObj), 'utf8'));
    if (!upstreamRes) {
      if (!writer.headersSent) {
        writer.ensureHeaders(502, { 'content-type': 'application/json' });
        writer.end(JSON.stringify({ error: 'ContextLoom upstream unavailable after retries' }));
      } else {
        writer.write(
          `data: ${JSON.stringify({ error: { code: 502, message: 'ContextLoom upstream unavailable after retries' } })}\n\n`,
        );
        writer.end();
      }
      return;
    }

    const status = upstreamRes.statusCode ?? 200;
    const ct = String(upstreamRes.headers['content-type'] ?? '').toLowerCase();
    const isSse = ct.includes('text/event-stream');

    // Non-2xx or non-SSE responses forward safely with premature-close/error handling
    if (status < 200 || status >= 300 || !isSse) {
      if (writer.headersSent) {
        // Earlier loop keepalive already sent SSE 200 headers -> emit in-band SSE error instead of double writeHead
        upstreamRes.resume();
        writer.write(
          `data: ${JSON.stringify({ error: { code: status, message: `Upstream returned HTTP ${status}` } })}\n\n`,
        );
        writer.end();
        return;
      }

      writer.ensureHeaders(status, filterResponseHeaders(upstreamRes.headers, false));
      if (!isSse && status >= 200 && status < 300) {
        const captured: Buffer[] = [];
        let capturedBytes = 0;
        let overflowed = false;
        await pipeStreamSafely(upstreamRes, clientRes, {
          onChunk: (chunk) => {
            if (overflowed) return;
            if (capturedBytes + chunk.length > MAX_NON_SSE_CAPTURE_BYTES) {
              overflowed = true;
              captured.length = 0;
              return;
            }
            captured.push(chunk);
            capturedBytes += chunk.length;
          },
          onComplete: () => {
            if (overflowed || captured.length === 0) return;
            try {
              const parsed = JSON.parse(Buffer.concat(captured).toString('utf8')) as Record<string, unknown>;
              safeRecordUsage(parsed, mat.prefixHash);
            } catch {
              // Ignore non-JSON bodies
            }
          },
        });
      } else {
        await pipeStreamSafely(upstreamRes, clientRes);
      }
      return;
    }

    // Stream SSE with zero-latency gate
    const decision = await consumeSseTurn(
      upstreamRes,
      clientRes,
      writer,
      hostToolNames,
      keepaliveIntervalMs,
      (json) => safeRecordUsage(json, mat.prefixHash),
    );

    if (decision.mode === 'streamed') {
      if (!decision.aborted && !decision.sawError && decision.lateLoomCalls.length > 0) {
        const lateResults = executeLoomCalls(decision.lateLoomCalls);
        queuePendingNotes(lateResults);
      }
      return;
    }

    // Intercepted one or more ctx_* function calls on a healthy stream!
    const loomCalls: GeminiFunctionCallPart[] = [];
    const hostCalls: GeminiFunctionCallPart[] = [];
    for (const part of decision.allModelParts) {
      const fc = part.functionCall as { id?: string; name?: string; args?: Record<string, unknown> } | undefined;
      if (!fc?.name) continue;
      if (resolveLoomToolName(fc.name, hostToolNames)) {
        loomCalls.push(part as unknown as GeminiFunctionCallPart);
      } else {
        hostCalls.push(part as unknown as GeminiFunctionCallPart);
      }
    }

    const loomResults = executeLoomCalls(loomCalls);

    // Subcase B: Mixed turn (ctx_* + host tool) OR hit max loops -> strip ctx_*, queue notes, flush clean SSE
    if (hostCalls.length > 0 || loop >= MAX_TOOL_LOOPS) {
      queuePendingNotes(loomResults);

      writer.ensureHeaders(status, decision.respHeaders);
      const sigCarrier: ThoughtSignatureCarrier = {};
      let emittedVisibleContent = false;
      for (const ev of decision.bufferedEvents) {
        const { serialized, hasVisibleContent } = stripLoomCallsFromEvent(ev, hostToolNames, sigCarrier);
        if (hasVisibleContent) emittedVisibleContent = true;
        if (serialized !== null) {
          writer.write(serialized);
        }
      }

      if (hostCalls.length === 0 && loop >= MAX_TOOL_LOOPS && !emittedVisibleContent) {
        const summaryLines = loomResults
          .map((r) => `[${r.name}] ${r.output.slice(0, 600)}`)
          .join('\n');
        const fallbackText = `Context Loom tool loop limit reached. Latest results:\n${summaryLines}`;
        const innerResp = {
          candidates: [
            {
              content: { role: 'model', parts: [{ text: fallbackText }] },
              finishReason: 'STOP',
            },
          ],
        };
        const frameObj = wrapped ? { response: innerResp } : innerResp;
        writer.write(`data: ${JSON.stringify(frameObj)}\n\n`);
      }

      writer.end();
      return;
    }

    // Subcase A: Pure ctx_* turn -> record internal turn & loop upstream without mutating baseCanonical!
    internalTurns.push({
      modelParts: decision.allModelParts,
      responseParts: loomResults.map((r) => ({
        functionResponse: {
          ...(r.id ? { id: r.id } : {}),
          name: r.name,
          response: r.isError ? { error: r.output } : { output: r.output },
        },
      })),
    });
  }
}

type SseTurnDecision =
  | {
      mode: 'streamed';
      lateLoomCalls: GeminiFunctionCallPart[];
      aborted: boolean;
      sawError: boolean;
    }
  | {
      mode: 'intercepted';
      respHeaders: http.OutgoingHttpHeaders;
      bufferedEvents: ParsedSseEvent[];
      allModelParts: Array<Record<string, unknown>>;
    };

function consumeSseTurn(
  upstreamRes: http.IncomingMessage,
  clientRes: http.ServerResponse,
  writer: SafeResponseWriter,
  hostToolNames: ReadonlySet<string>,
  keepaliveIntervalMs: number,
  onUsageJson: (json: Record<string, unknown>) => void,
): Promise<SseTurnDecision> {
  return new Promise((resolve) => {
    const statusCode = upstreamRes.statusCode ?? 200;
    const respHeaders = filterResponseHeaders(upstreamRes.headers, true);
    const decoder = new StringDecoder('utf8');

    let state: 'buffering' | 'passthrough' | 'intercepting' = 'buffering';
    let sseBuf = '';
    let settled = false;
    let sawStreamError = false;
    let clientAborted = false;
    let pausedForDrain = false;
    let lastFinishReason: string | undefined;
    const bufferedEvents: ParsedSseEvent[] = [];
    const allModelParts: Array<Record<string, unknown>> = [];
    const lateLoomCalls: GeminiFunctionCallPart[] = [];
    const passthroughSigCarrier: ThoughtSignatureCarrier = {};
    let latestUsageJson: Record<string, unknown> | null = null;

    // Send SSE comment heartbeats while buffering long thinking turns or tool loops
    // so clients (e.g. AGY's 5m stream idle timeout) never perceive the stream as dead.
    const keepaliveTimer = setInterval(() => {
      if (settled || writer.ended || state === 'passthrough') return;
      if (writer.ensureHeaders(statusCode, respHeaders)) {
        writer.write(': keepalive\n\n');
      }
    }, keepaliveIntervalMs);
    keepaliveTimer.unref?.();

    const onDrain = () => {
      pausedForDrain = false;
      if (!settled && !upstreamRes.destroyed) {
        upstreamRes.resume();
      }
    };

    const cleanup = () => {
      clearInterval(keepaliveTimer);
      clientRes.removeListener('close', onClientClose);
      clientRes.removeListener('drain', onDrain);
    };

    const onClientClose = () => {
      if (!clientRes.writableEnded) {
        clientAborted = true;
        if (!upstreamRes.complete && !upstreamRes.destroyed) {
          upstreamRes.destroy();
        }
      }
    };
    clientRes.once('close', onClientClose);

    const writeChunkWithBackpressure = (chunk: string) => {
      if (writer.ended) return;
      if (!writer.ensureHeaders(statusCode, respHeaders)) return;
      const ok = writer.write(chunk);
      if (!ok && !pausedForDrain && !upstreamRes.destroyed) {
        pausedForDrain = true;
        upstreamRes.pause();
        clientRes.once('drain', onDrain);
      }
    };

    const emitPassthroughEvent = (ev: ParsedSseEvent, collectLateLoom: boolean) => {
      const parts = extractPartsFromGeminiEvent(ev.json);
      const eventLoomCalls = parts.filter((p) => isLoomFunctionCallPart(p, hostToolNames));
      if (collectLateLoom && eventLoomCalls.length > 0) {
        lateLoomCalls.push(...eventLoomCalls);
      }
      if (eventLoomCalls.length > 0 || passthroughSigCarrier.value) {
        const { serialized } = stripLoomCallsFromEvent(ev, hostToolNames, passthroughSigCarrier);
        if (serialized !== null) {
          writeChunkWithBackpressure(serialized);
        }
      } else {
        writeChunkWithBackpressure(ev.rawBlock);
      }
    };

    const flushToClient = (collectLateLoom: boolean) => {
      if (writer.ended) {
        bufferedEvents.length = 0;
        return;
      }
      for (const ev of bufferedEvents) {
        emitPassthroughEvent(ev, collectLateLoom);
      }
      bufferedEvents.length = 0;
    };

    const handleEvent = (ev: ParsedSseEvent) => {
      if (ev.json) {
        const inner = (
          ev.json.response && typeof ev.json.response === 'object' ? ev.json.response : ev.json
        ) as Record<string, unknown>;
        if (inner.usageMetadata) {
          latestUsageJson = ev.json;
        }
        const candidates = inner.candidates as Array<Record<string, unknown>> | undefined;
        if (Array.isArray(candidates)) {
          for (const cand of candidates) {
            if (typeof cand?.finishReason === 'string' && cand.finishReason.length > 0) {
              lastFinishReason = cand.finishReason;
            }
          }
        }
      }

      if (isGeminiErrorEvent(ev)) {
        sawStreamError = true;
        if (state !== 'passthrough') {
          state = 'passthrough';
          flushToClient(false);
        }
        writeChunkWithBackpressure(ev.rawBlock);
        return;
      }

      const parts = extractPartsFromGeminiEvent(ev.json);
      if (parts.length > 0) {
        allModelParts.push(...parts);
      }

      if (state === 'passthrough') {
        emitPassthroughEvent(ev, !sawStreamError);
        return;
      }

      bufferedEvents.push(ev);

      if (state === 'intercepting') {
        return;
      }

      // Currently buffering (only thought-only / metadata chunks seen so far)
      const hasLoomCall = parts.some((p) => isLoomFunctionCallPart(p, hostToolNames));
      if (hasLoomCall) {
        state = 'intercepting';
        return;
      }

      const hasVisibleOutput = parts.some(
        (p) => (typeof p.text === 'string' && p.text.length > 0 && !p.thought) || Boolean(p.functionCall),
      );
      if (hasVisibleOutput) {
        state = 'passthrough';
        flushToClient(true);
      }
    };

    const finishAborted = () => {
      if (settled) return;
      settled = true;
      cleanup();
      if (latestUsageJson) {
        try {
          onUsageJson(latestUsageJson);
        } catch {
          // Ignore telemetry error on abort
        }
      }
      if (state === 'buffering') {
        flushToClient(false);
      }
      writer.end();
      resolve({
        mode: 'streamed',
        lateLoomCalls: [],
        aborted: true,
        sawError: sawStreamError,
      });
    };

    upstreamRes.on('data', (chunk: Buffer) => {
      sseBuf += decoder.write(chunk);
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

      sseBuf += decoder.end();
      if (sseBuf.trim()) {
        const { events } = splitCompleteSseEvents(`${sseBuf}\n\n`);
        for (const ev of events) handleEvent(ev);
      }

      if (latestUsageJson) {
        try {
          onUsageJson(latestUsageJson);
        } catch {
          // Ignore telemetry error on stream end
        }
      }

      const streamHealthy = !sawStreamError && !clientAborted && upstreamRes.complete !== false;
      // Require an explicit normal terminal frame (finishReason === 'STOP').
      // Reject missing finishReason, SAFETY, MALFORMED_FUNCTION_CALL, MAX_TOKENS, RECITATION, etc.
      const completedToolTurn = streamHealthy && lastFinishReason === 'STOP';

      if (state === 'intercepting') {
        if (completedToolTurn) {
          resolve({ mode: 'intercepted', respHeaders, bufferedEvents, allModelParts });
          return;
        }
        // Stream failed, lacked terminal STOP frame, or hit SAFETY/MALFORMED_FUNCTION_CALL/MAX_TOKENS -> never execute/loop!
        state = 'passthrough';
        flushToClient(false);
        writer.end();
        resolve({
          mode: 'streamed',
          lateLoomCalls: [],
          aborted: true,
          sawError: sawStreamError,
        });
        return;
      }

      if (state === 'buffering') {
        flushToClient(completedToolTurn);
      }
      writer.end();
      resolve({
        mode: 'streamed',
        lateLoomCalls: completedToolTurn ? lateLoomCalls : [],
        aborted: !streamHealthy,
        sawError: sawStreamError,
      });
    });

    upstreamRes.on('error', finishAborted);
    upstreamRes.once('aborted', finishAborted);
    // CRITICAL: In Node 22/24, premature upstream socket resets emit 'close' without 'end' or 'error'.
    // Always terminate the client response immediately instead of hanging until idle timeout!
    upstreamRes.once('close', finishAborted);
  });
}

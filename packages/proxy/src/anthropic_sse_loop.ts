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
  appendAnthropicSystemGuidance,
  encodeAnthropicMessages,
  extractUsageAnthropic,
  injectToolsAnthropic,
  type AnthropicPayload,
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
  extractAnthropicHostToolNames,
  filterResponseHeaders,
  lruSet,
  pipeStreamSafely,
  resolveLoomToolName,
  type SafeResponseWriter,
} from './stream_utils.js';

const MAX_TOOL_LOOPS = 8;
const INTRO_TEXT_BUFFER_LIMIT = 280;

function mapLegacyArgs(canonicalTool: string, rawArgs: Record<string, unknown>): Record<string, unknown> {
  if (canonicalTool === 'ctx_restore' && !rawArgs.id && typeof rawArgs.blockId === 'string') {
    return { ...rawArgs, id: rawArgs.blockId };
  }
  return rawArgs;
}

interface ParsedAnthropicSseEvent {
  rawBlock: string;
  eventName?: string;
  json?: Record<string, unknown>;
}

function splitCompleteSseEvents(buffer: string): { events: ParsedAnthropicSseEvent[]; rest: string } {
  const events: ParsedAnthropicSseEvent[] = [];
  let cursor = 0;

  while (cursor < buffer.length) {
    const lfSep = buffer.indexOf('\n\n', cursor);
    const crlfSep = buffer.indexOf('\r\n\r\n', cursor);
    let sepIdx = -1;
    let sepLen = 0;

    if (lfSep !== -1 && (crlfSep === -1 || lfSep < crlfSep)) {
      sepIdx = lfSep;
      sepLen = 2;
    } else if (crlfSep !== -1) {
      sepIdx = crlfSep;
      sepLen = 4;
    }

    if (sepIdx === -1) break;

    const rawBlock = buffer.slice(cursor, sepIdx + sepLen);
    cursor = sepIdx + sepLen;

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
    const joined = dataLines.join('\n').trim();
    if (joined && joined !== '[DONE]') {
      try {
        json = JSON.parse(joined) as Record<string, unknown>;
      } catch {
        // Non-JSON SSE frame (ping/comment/etc.)
      }
    }
    events.push({ rawBlock, eventName, json });
  }

  return { events, rest: buffer.slice(cursor) };
}

function formatSseEvent(json: Record<string, unknown>, eventName?: string): string {
  const evType = eventName || (typeof json.type === 'string' ? json.type : undefined);
  return evType ? `event: ${evType}\ndata: ${JSON.stringify(json)}\n\n` : `data: ${JSON.stringify(json)}\n\n`;
}

interface BlockAccumulator {
  index: number;
  type: string;
  baseBlock: Record<string, unknown>;
  textBuf: string;
  thinkingBuf: string;
  signatureBuf: string;
  partialJsonBuf: string;
  stopped: boolean;
}

function createAccumulator(index: number, cb: Record<string, unknown>): BlockAccumulator {
  return {
    index,
    type: String(cb.type ?? ''),
    baseBlock: { ...cb },
    textBuf: typeof cb.text === 'string' ? cb.text : '',
    thinkingBuf: typeof cb.thinking === 'string' ? cb.thinking : '',
    signatureBuf: typeof cb.signature === 'string' ? cb.signature : '',
    partialJsonBuf: '',
    stopped: false,
  };
}

function applyDeltaToAccumulator(acc: BlockAccumulator, delta: Record<string, unknown>): void {
  const dt = String(delta.type ?? '');
  if (dt === 'text_delta') {
    acc.textBuf += String(delta.text ?? '');
  } else if (dt === 'thinking_delta') {
    acc.thinkingBuf += String(delta.thinking ?? '');
  } else if (dt === 'signature_delta') {
    acc.signatureBuf += String(delta.signature ?? '');
  } else if (dt === 'input_json_delta') {
    acc.partialJsonBuf += String(delta.partial_json ?? '');
  }
}

function finalizeBlock(acc: BlockAccumulator): Record<string, unknown> {
  if (acc.type === 'thinking') {
    return {
      ...acc.baseBlock,
      type: 'thinking',
      thinking: acc.thinkingBuf,
      ...(acc.signatureBuf ? { signature: acc.signatureBuf } : {}),
    };
  }
  if (acc.type === 'text') {
    return {
      ...acc.baseBlock,
      type: 'text',
      text: acc.textBuf,
    };
  }
  if (acc.type === 'tool_use') {
    let parsedInput: Record<string, unknown> = {};
    if (acc.partialJsonBuf.trim()) {
      try {
        const parsed = JSON.parse(acc.partialJsonBuf);
        parsedInput =
          parsed && typeof parsed === 'object' && !Array.isArray(parsed)
            ? (parsed as Record<string, unknown>)
            : { raw: acc.partialJsonBuf };
      } catch {
        parsedInput = { raw: acc.partialJsonBuf };
      }
    } else if (acc.baseBlock.input && typeof acc.baseBlock.input === 'object') {
      parsedInput = acc.baseBlock.input as Record<string, unknown>;
    }
    return {
      ...acc.baseBlock,
      type: 'tool_use',
      id: String(acc.baseBlock.id ?? `toolu_${acc.index}`),
      name: String(acc.baseBlock.name ?? 'tool'),
      input: parsedInput,
    };
  }
  return { ...acc.baseBlock };
}

interface AnthropicToolUseBlock {
  type: 'tool_use';
  id: string;
  name: string;
  input: Record<string, unknown>;
}

function isToolUseBlock(b: Record<string, unknown>): b is Record<string, unknown> & AnthropicToolUseBlock {
  return b.type === 'tool_use' && typeof b.name === 'string';
}

function readFullResponse(
  res: http.IncomingMessage,
  clientRes: http.ServerResponse,
): Promise<{ buf: Buffer; complete: boolean }> {
  return new Promise((resolve) => {
    let settled = false;
    const chunks: Buffer[] = [];

    const cleanup = () => {
      res.removeListener('data', onData);
      res.removeListener('end', onEnd);
      res.removeListener('error', onAbort);
      res.removeListener('aborted', onAbort);
      res.removeListener('close', onClose);
      clientRes.removeListener('close', onClientClose);
    };

    const onData = (c: Buffer) => {
      chunks.push(c);
    };

    const onEnd = () => {
      if (settled) return;
      settled = true;
      cleanup();
      resolve({
        buf: Buffer.concat(chunks),
        complete: res.complete !== false,
      });
    };

    const onAbort = () => {
      if (settled) return;
      settled = true;
      cleanup();
      resolve({
        buf: Buffer.concat(chunks),
        complete: false,
      });
    };

    const onClose = () => {
      if (!settled) {
        onAbort();
      }
    };

    const onClientClose = () => {
      if (!clientRes.writableEnded && !settled) {
        if (!res.complete && !res.destroyed) {
          res.destroy();
        }
        onAbort();
      }
    };

    res.on('data', onData);
    res.once('end', onEnd);
    res.on('error', onAbort);
    res.once('aborted', onAbort);
    res.once('close', onClose);
    clientRes.once('close', onClientClose);
  });
}

function appendAnthropicInternalBlocks(
  messages: Array<{ role: string; content: string | Array<Record<string, unknown>> }>,
  role: 'assistant' | 'user',
  blocks: Array<Record<string, unknown>>,
): void {
  if (blocks.length === 0) return;
  const prev = messages[messages.length - 1];
  if (prev && prev.role === role) {
    if (Array.isArray(prev.content)) {
      prev.content = [...prev.content, ...blocks];
    } else {
      prev.content = [{ type: 'text', text: String(prev.content) }, ...blocks];
    }
  } else {
    messages.push({ role, content: blocks });
  }
}

export interface AnthropicLoopParams {
  engine: ContextLoomEngine;
  sessionId: string;
  model?: string;
  contextWindow: number;
  configOverride?: Partial<ContextLoomConfig>;
  initialPayload: AnthropicPayload;
  initialCanonical: CanonicalMessage[];
  pendingNotes: Map<string, string[]>;
  sendUpstream: (bodyBuf: Buffer) => Promise<http.IncomingMessage | null>;
  clientRes: http.ServerResponse;
  onStats: (delta: { tokensSaved: number; sanitizerRepairs: number; toolLoops: number }) => void;
  keepaliveIntervalMs?: number;
  activityChannel?: ActivityChannel;
}

/**
 * Full Anthropic Messages API (/v1/messages) proxy handler supporting BOTH streaming SSE
 * and non-streaming JSON responses with transparent server-side execution of Context Loom
 * `ctx_*` tools:
 *
 * - Single unified `SafeResponseWriter` prevents double `writeHead` (`ERR_HTTP_HEADERS_SENT`)
 *   even when keepalive timers fire before normal text or across tool loops.
 * - Keeps the host's original `baseCanonical` timeline immutable across internal loops so
 *   `ctx_status` -> `ctx_fold` always resolves exact host `seq` numbers.
 * - Never executes or persists `ctx_*` mutations when a stream errors or aborts prematurely.
 */
export async function handleAnthropicWithToolLoop(params: AnthropicLoopParams): Promise<void> {
  const { engine, sessionId, model, contextWindow, pendingNotes, sendUpstream, clientRes, onStats } = params;
  const writer = createSafeResponseWriter(clientRes);
  const baseCanonical = params.initialCanonical;
  const hostToolNames = extractAnthropicHostToolNames(params.initialPayload);
  const keepaliveIntervalMs = params.keepaliveIntervalMs ?? 15_000;

  const internalTurns: Array<{
    assistantBlocks: Array<Record<string, unknown>>;
    toolResultBlocks: Array<Record<string, unknown>>;
  }> = [];

  let attachedTailNotes: string[] = [];

  const executeLoomCalls = (
    calls: Array<Record<string, unknown> & AnthropicToolUseBlock>,
  ): Array<{ id: string; name: string; output: string; isError: boolean }> => {
    return calls.map((c) => {
      const canonicalName = resolveLoomToolName(c.name, hostToolNames) ?? c.name;
      const rawArgs = c.input && typeof c.input === 'object' ? c.input : {};
      const mappedArgs = mapLegacyArgs(canonicalName, rawArgs);
      const result = executeLoomTool(engine, sessionId, baseCanonical, canonicalName, mappedArgs);
      const actEv = buildToolActivityEvent(canonicalName, mappedArgs, result.text, Boolean(result.isError));
      if (actEv) {
        emitLoomActivity(params.activityChannel, actEv);
      }
      return {
        id: c.id,
        name: c.name,
        output: result.text,
        isError: Boolean(result.isError),
      };
    });
  };

  const queuePendingNotes = (results: Array<{ name: string; output: string }>): void => {
    if (results.length === 0) return;
    const notes = [...(pendingNotes.get(sessionId) ?? [])];
    for (const r of results) {
      notes.push(`[ContextLoom ${r.name} result]\n${r.output}`);
    }
    lruSet(pendingNotes, sessionId, notes);
  };

  const safeRecordUsage = (payload: Record<string, unknown>, prefixHash: string): void => {
    try {
      const usage = extractUsageAnthropic(payload);
      if (usage) {
        engine.cache.recordUsage(sessionId, usage, prefixHash);
      }
    } catch {
      // Never fail a response on transient SQLite/telemetry errors
    }
  };

  for (let loop = 0; loop <= MAX_TOOL_LOOPS; loop++) {
    const mat = engine.materialize(sessionId, baseCanonical, {
      agent: 'claude-code',
      model,
      contextWindowOverride: contextWindow,
      configOverride: params.configOverride,
      suppressAdvisory: loop > 0,
    });

    onStats({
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
        emitLoomActivity(params.activityChannel, ftoEv);
      }
      const maskEv = buildMaskActivityEvent(mat.masking);
      if (maskEv) {
        emitLoomActivity(params.activityChannel, maskEv);
      }
    }

    // Attach queued mixed-turn tool notes or watermark advisory to tail user/tool turn (0 prefix churn)
    const outMessages = [...mat.messages];
    if (loop === 0) {
      const candidateNotes: string[] = [];
      const queued = pendingNotes.get(sessionId);
      let hasQueuedNotes = false;
      if (queued?.length) {
        candidateNotes.push(...queued);
        hasQueuedNotes = true;
      }
      if (mat.advisory) {
        candidateNotes.push(`[ContextLoom Note: ${mat.advisory}]`);
      }
      if (candidateNotes.length > 0 && outMessages.length > 0) {
        const lastIdx = outMessages.length - 1;
        const tail = outMessages[lastIdx]!;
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
        };
      }
    }

    let encodedPayload = encodeAnthropicMessages(params.initialPayload, outMessages);
    if (internalTurns.length > 0) {
      const nextMessages: Array<{ role: string; content: string | Array<Record<string, unknown>> }> = Array.isArray(
        encodedPayload.messages,
      )
        ? encodedPayload.messages.map((m) => ({
            ...m,
            content: Array.isArray(m.content) ? [...m.content] : m.content,
          }))
        : [];
      for (const turn of internalTurns) {
        appendAnthropicInternalBlocks(nextMessages, 'assistant', turn.assistantBlocks);
        appendAnthropicInternalBlocks(nextMessages, 'user', turn.toolResultBlocks);
      }
      encodedPayload = { ...encodedPayload, messages: nextMessages };
    }
    encodedPayload = appendAnthropicSystemGuidance(encodedPayload);
    encodedPayload = injectToolsAnthropic(encodedPayload, getLoomToolSchemas());

    const bodyBuf = Buffer.from(JSON.stringify(encodedPayload), 'utf8');
    const upstreamRes = await sendUpstream(bodyBuf);

    if (!upstreamRes) {
      if (!writer.headersSent) {
        writer.ensureHeaders(502, { 'content-type': 'application/json' });
        writer.end(JSON.stringify({ error: 'ContextLoom Anthropic upstream failure after retries' }));
      } else {
        writer.write(
          formatSseEvent(
            {
              type: 'error',
              error: { type: 'api_error', message: 'ContextLoom Anthropic upstream failure after retries' },
            },
            'error',
          ),
        );
        writer.end();
      }
      return;
    }

    const statusCode = upstreamRes.statusCode ?? 200;
    const contentType = String(upstreamRes.headers['content-type'] ?? '').toLowerCase();

    // Error status -> forward safely with premature-close protection (never double writeHead!)
    if (statusCode >= 400) {
      if (writer.headersSent) {
        upstreamRes.resume();
        writer.write(
          formatSseEvent(
            { type: 'error', error: { type: 'api_error', message: `Upstream returned HTTP ${statusCode}` } },
            'error',
          ),
        );
        writer.end();
        return;
      }
      writer.ensureHeaders(statusCode, filterResponseHeaders(upstreamRes.headers, false));
      await pipeStreamSafely(upstreamRes, clientRes);
      return;
    }

    // Non-streaming JSON response
    if (!contentType.includes('text/event-stream')) {
      const { buf: rawBuf, complete } = await readFullResponse(upstreamRes, clientRes);
      if (!complete) {
        if (!writer.headersSent) {
          writer.ensureHeaders(502, { 'content-type': 'application/json' });
          writer.end(JSON.stringify({ error: 'Upstream response terminated before completion' }));
        } else {
          writer.destroy();
        }
        return;
      }

      let parsedResp: Record<string, unknown> | undefined;
      try {
        parsedResp = JSON.parse(rawBuf.toString('utf8')) as Record<string, unknown>;
      } catch {
        // Non-JSON payload; pass through verbatim
      }

      if (!parsedResp || parsedResp.type === 'error' || !Array.isArray(parsedResp.content)) {
        if (!writer.headersSent) {
          writer.ensureHeaders(statusCode, filterResponseHeaders(upstreamRes.headers, false));
          writer.end(rawBuf);
        } else {
          writer.write(
            formatSseEvent(
              { type: 'error', error: { type: 'api_error', message: 'Unexpected non-SSE upstream response' } },
              'error',
            ),
          );
          writer.end();
        }
        return;
      }

      safeRecordUsage(parsedResp, mat.prefixHash);

      const contentBlocks = parsedResp.content as Array<Record<string, unknown>>;
      const loomCalls = contentBlocks.filter(
        (b): b is Record<string, unknown> & AnthropicToolUseBlock =>
          isToolUseBlock(b) && Boolean(resolveLoomToolName(b.name, hostToolNames)),
      );
      const hostCalls = contentBlocks.filter(
        (b): b is Record<string, unknown> & AnthropicToolUseBlock =>
          isToolUseBlock(b) && !resolveLoomToolName(b.name, hostToolNames),
      );

      if (loomCalls.length === 0) {
        writer.ensureHeaders(statusCode, filterResponseHeaders(upstreamRes.headers, false));
        writer.end(rawBuf);
        return;
      }

      const loomResults = executeLoomCalls(loomCalls);

      // Pure ctx_* turn -> record internal turn and loop upstream without mutating baseCanonical
      if (hostCalls.length === 0 && loop < MAX_TOOL_LOOPS) {
        internalTurns.push({
          assistantBlocks: contentBlocks,
          toolResultBlocks: loomResults.map((r) => ({
            type: 'tool_result',
            tool_use_id: r.id,
            content: r.output,
            ...(r.isError ? { is_error: true } : {}),
          })),
        });
        continue;
      }

      // Mixed turn (or MAX_TOOL_LOOPS reached): queue notes and strip ctx_* blocks from response
      queuePendingNotes(loomResults);
      const filteredContent = contentBlocks.filter(
        (b) => !(isToolUseBlock(b) && Boolean(resolveLoomToolName(b.name, hostToolNames))),
      );
      if (filteredContent.length === 0) {
        filteredContent.push({
          type: 'text',
          text: '[Context Loom tool loop completed; results queued for next turn.]',
        });
      }
      const outJson: Record<string, unknown> = {
        ...parsedResp,
        content: filteredContent,
        ...(hostCalls.length === 0 && parsedResp.stop_reason === 'tool_use' ? { stop_reason: 'end_turn' } : {}),
      };
      const outBuf = Buffer.from(JSON.stringify(outJson), 'utf8');
      const headers = filterResponseHeaders(upstreamRes.headers, true);
      headers['content-length'] = String(outBuf.length);
      writer.ensureHeaders(statusCode, headers);
      writer.end(outBuf);
      return;
    }

    // Streaming SSE response
    const streamResult = await consumeAnthropicSseStream(
      upstreamRes,
      clientRes,
      writer,
      hostToolNames,
      keepaliveIntervalMs,
      (startMsg, deltaUsage) => {
        safeRecordUsage(
          {
            ...(startMsg ? { message: startMsg } : {}),
            ...(deltaUsage ? { usage: deltaUsage } : {}),
          },
          mat.prefixHash,
        );
      },
    );

    if (streamResult.mode === 'streamed') {
      // Only execute late ctx_* blocks if stream completed cleanly with no error or premature abort
      if (!streamResult.aborted && !streamResult.sawError && streamResult.lateLoomCalls.length > 0) {
        const loomResults = executeLoomCalls(streamResult.lateLoomCalls);
        queuePendingNotes(loomResults);
      }
      return;
    }

    // Intercepted while buffering on a healthy stream: inspect reconstructed blocks
    const { respHeaders, bufferedEvents, reconstructedBlocks } = streamResult;
    const loomCalls = reconstructedBlocks.filter(
      (b): b is Record<string, unknown> & AnthropicToolUseBlock =>
        isToolUseBlock(b) && Boolean(resolveLoomToolName(b.name, hostToolNames)),
    );
    const hostCalls = reconstructedBlocks.filter(
      (b): b is Record<string, unknown> & AnthropicToolUseBlock =>
        isToolUseBlock(b) && !resolveLoomToolName(b.name, hostToolNames),
    );

    const loomResults = executeLoomCalls(loomCalls);

    // Pure ctx_* turn -> record internal turn and loop upstream without mutating baseCanonical
    if (hostCalls.length === 0 && loop < MAX_TOOL_LOOPS) {
      internalTurns.push({
        assistantBlocks: reconstructedBlocks,
        toolResultBlocks: loomResults.map((r) => ({
          type: 'tool_result',
          tool_use_id: r.id,
          content: r.output,
          ...(r.isError ? { is_error: true } : {}),
        })),
      });
      continue;
    }

    // Mixed turn (host tool + ctx_*) or MAX_TOOL_LOOPS reached -> queue notes and emit stripped SSE
    queuePendingNotes(loomResults);
    emitFilteredAnthropicSse(writer, statusCode, respHeaders, bufferedEvents, hostToolNames);
    return;
  }
}

/**
 * Stateful SSE emitter that suppresses `ctx_*` content_block_* frames, renumbers remaining
 * content block indices sequentially starting from 0, and normalizes `message_delta.delta.stop_reason`
 * from `'tool_use'` to `'end_turn'` when no host tool blocks were emitted.
 *
 * Uses the shared `SafeResponseWriter` instead of a local `headersWritten` boolean so it
 * can never collide with keepalive heartbeats or prior tool loops.
 */
class AnthropicSseFilterEmitter {
  private suppressedIndices = new Set<number>();
  private indexMap = new Map<number, number>();
  private nextOutIndex = 0;
  private emittedHostToolCount = 0;
  private emittedBlockCount = 0;
  readonly lateLoomAccumulators = new Map<number, BlockAccumulator>();
  private lateLoomOrder: number[] = [];

  constructor(
    private readonly writer: SafeResponseWriter,
    private readonly statusCode: number,
    private readonly respHeaders: http.OutgoingHttpHeaders,
    private readonly hostToolNames: ReadonlySet<string>,
    private readonly onWriteResult?: (ok: boolean) => void,
  ) {}

  private writeFrame(frame: string): void {
    if (!this.writer.ensureHeaders(this.statusCode, this.respHeaders)) return;
    const ok = this.writer.write(frame);
    this.onWriteResult?.(ok);
  }

  emit(ev: ParsedAnthropicSseEvent): void {
    if (!ev.json) {
      this.writeFrame(ev.rawBlock);
      return;
    }

    const type = String(ev.json.type ?? '');

    if (type === 'content_block_start') {
      const rawIdx = typeof ev.json.index === 'number' ? ev.json.index : -1;
      const cb = ev.json.content_block as Record<string, unknown> | undefined;
      if (cb?.type === 'tool_use' && typeof cb.name === 'string' && resolveLoomToolName(cb.name, this.hostToolNames)) {
        this.suppressedIndices.add(rawIdx);
        this.lateLoomAccumulators.set(rawIdx, createAccumulator(rawIdx, cb));
        this.lateLoomOrder.push(rawIdx);
        return;
      }

      if (cb?.type === 'tool_use') {
        this.emittedHostToolCount++;
      }
      const mappedIdx = this.nextOutIndex++;
      this.emittedBlockCount++;
      this.indexMap.set(rawIdx, mappedIdx);

      if (mappedIdx === rawIdx && this.suppressedIndices.size === 0) {
        this.writeFrame(ev.rawBlock);
      } else {
        this.writeFrame(formatSseEvent({ ...ev.json, index: mappedIdx }, ev.eventName));
      }
      return;
    }

    if (type === 'content_block_delta') {
      const rawIdx = typeof ev.json.index === 'number' ? ev.json.index : -1;
      if (this.suppressedIndices.has(rawIdx)) {
        const acc = this.lateLoomAccumulators.get(rawIdx);
        const delta = ev.json.delta as Record<string, unknown> | undefined;
        if (acc && delta) applyDeltaToAccumulator(acc, delta);
        return;
      }
      const mappedIdx = this.indexMap.get(rawIdx) ?? rawIdx;
      if (mappedIdx === rawIdx) {
        this.writeFrame(ev.rawBlock);
      } else {
        this.writeFrame(formatSseEvent({ ...ev.json, index: mappedIdx }, ev.eventName));
      }
      return;
    }

    if (type === 'content_block_stop') {
      const rawIdx = typeof ev.json.index === 'number' ? ev.json.index : -1;
      if (this.suppressedIndices.has(rawIdx)) {
        const acc = this.lateLoomAccumulators.get(rawIdx);
        if (acc) acc.stopped = true;
        return;
      }
      const mappedIdx = this.indexMap.get(rawIdx) ?? rawIdx;
      if (mappedIdx === rawIdx) {
        this.writeFrame(ev.rawBlock);
      } else {
        this.writeFrame(formatSseEvent({ ...ev.json, index: mappedIdx }, ev.eventName));
      }
      return;
    }

    if (type === 'message_delta') {
      // Guard against emitting a 0-block assistant turn (e.g. MAX_TOOL_LOOPS hit on pure ctx_* turn)
      if (this.suppressedIndices.size > 0 && this.emittedBlockCount === 0) {
        const idx = this.nextOutIndex++;
        this.emittedBlockCount++;
        const fallbackText = '[Context Loom tool loop completed; results queued for next turn.]';
        this.writeFrame(
          formatSseEvent(
            { type: 'content_block_start', index: idx, content_block: { type: 'text', text: '' } },
            'content_block_start',
          ),
        );
        this.writeFrame(
          formatSseEvent(
            { type: 'content_block_delta', index: idx, delta: { type: 'text_delta', text: fallbackText } },
            'content_block_delta',
          ),
        );
        this.writeFrame(formatSseEvent({ type: 'content_block_stop', index: idx }, 'content_block_stop'));
      }

      if (this.suppressedIndices.size > 0 && this.emittedHostToolCount === 0) {
        const delta = ev.json.delta as Record<string, unknown> | undefined;
        if (delta && delta.stop_reason === 'tool_use') {
          this.writeFrame(
            formatSseEvent({ ...ev.json, delta: { ...delta, stop_reason: 'end_turn' } }, ev.eventName),
          );
          return;
        }
      }
      this.writeFrame(ev.rawBlock);
      return;
    }

    this.writeFrame(ev.rawBlock);
  }

  /** Return ONLY late loom calls whose `content_block_stop` was received. */
  getLateLoomCalls(): Array<Record<string, unknown> & AnthropicToolUseBlock> {
    const out: Array<Record<string, unknown> & AnthropicToolUseBlock> = [];
    for (const idx of this.lateLoomOrder) {
      const acc = this.lateLoomAccumulators.get(idx);
      if (!acc || !acc.stopped) continue;
      const finalized = finalizeBlock(acc);
      if (isToolUseBlock(finalized)) out.push(finalized);
    }
    return out;
  }

  finish(): void {
    if (this.writer.ensureHeaders(this.statusCode, this.respHeaders)) {
      this.writer.end();
    }
  }
}

function emitFilteredAnthropicSse(
  writer: SafeResponseWriter,
  statusCode: number,
  respHeaders: http.OutgoingHttpHeaders,
  bufferedEvents: ParsedAnthropicSseEvent[],
  hostToolNames: ReadonlySet<string>,
): void {
  const emitter = new AnthropicSseFilterEmitter(writer, statusCode, respHeaders, hostToolNames);
  for (const ev of bufferedEvents) {
    emitter.emit(ev);
  }
  emitter.finish();
}

type AnthropicStreamOutcome =
  | {
      mode: 'streamed';
      lateLoomCalls: Array<Record<string, unknown> & AnthropicToolUseBlock>;
      aborted: boolean;
      sawError: boolean;
    }
  | {
      mode: 'intercepted';
      respHeaders: http.OutgoingHttpHeaders;
      bufferedEvents: ParsedAnthropicSseEvent[];
      reconstructedBlocks: Array<Record<string, unknown>>;
    };

function consumeAnthropicSseStream(
  upstreamRes: http.IncomingMessage,
  clientRes: http.ServerResponse,
  writer: SafeResponseWriter,
  hostToolNames: ReadonlySet<string>,
  keepaliveIntervalMs: number,
  onUsage: (startMessage?: Record<string, unknown>, deltaUsage?: Record<string, unknown>) => void,
): Promise<AnthropicStreamOutcome> {
  return new Promise((resolve) => {
    const statusCode = upstreamRes.statusCode ?? 200;
    const respHeaders = filterResponseHeaders(upstreamRes.headers, true);
    const decoder = new StringDecoder('utf8');

    let state: 'buffering' | 'passthrough' | 'intercepting' = 'buffering';
    let sseBuf = '';
    const bufferedEvents: ParsedAnthropicSseEvent[] = [];
    let bufferedTextChars = 0;
    let sawStreamError = false;
    let sawMessageStop = false;
    let finalStopReason: string | undefined;
    let clientAborted = false;
    let pausedForDrain = false;

    const blocks = new Map<number, BlockAccumulator>();
    const blockOrder: number[] = [];

    let startMessage: Record<string, unknown> | undefined;
    let latestDeltaUsage: Record<string, unknown> | undefined;

    const onDrain = () => {
      pausedForDrain = false;
      if (!settled && !upstreamRes.destroyed) {
        upstreamRes.resume();
      }
    };

    const emitter = new AnthropicSseFilterEmitter(
      writer,
      statusCode,
      respHeaders,
      hostToolNames,
      (ok) => {
        if (!ok && !pausedForDrain && !upstreamRes.destroyed) {
          pausedForDrain = true;
          upstreamRes.pause();
          clientRes.once('drain', onDrain);
        }
      },
    );

    const switchToPassthrough = () => {
      if (state === 'passthrough') return;
      state = 'passthrough';
      for (const b of bufferedEvents) {
        emitter.emit(b);
      }
      bufferedEvents.length = 0;
    };

    const handleEvent = (ev: ParsedAnthropicSseEvent) => {
      const json = ev.json;
      const type = json ? String(json.type ?? '') : '';

      if (ev.eventName === 'error' || type === 'error') {
        sawStreamError = true;
        if (state !== 'passthrough') {
          switchToPassthrough();
        }
        emitter.emit(ev);
        return;
      }

      if (type === 'message_stop') {
        sawMessageStop = true;
      } else if (type === 'message_delta') {
        const delta = json?.delta as Record<string, unknown> | undefined;
        if (typeof delta?.stop_reason === 'string' && delta.stop_reason.length > 0) {
          finalStopReason = delta.stop_reason;
        }
      }

      // Track usage across the stream so we record 1 combined event at end
      if (type === 'message_start' && json?.message && typeof json.message === 'object') {
        startMessage = json.message as Record<string, unknown>;
      } else if (type === 'message_delta' && json?.usage && typeof json.usage === 'object') {
        latestDeltaUsage = json.usage as Record<string, unknown>;
      }

      if (state === 'passthrough') {
        emitter.emit(ev);
        return;
      }

      // Buffering or intercepting: accumulate block contents for full reconstruction
      bufferedEvents.push(ev);

      if (type === 'content_block_start' && json) {
        const idx = typeof json.index === 'number' ? json.index : blockOrder.length;
        const cb = (json.content_block as Record<string, unknown> | undefined) ?? {};
        blocks.set(idx, createAccumulator(idx, cb));
        blockOrder.push(idx);

        if (state === 'buffering') {
          const cbType = String(cb.type ?? '');
          if (cbType === 'tool_use') {
            const toolName = String(cb.name ?? '');
            if (resolveLoomToolName(toolName, hostToolNames)) {
              state = 'intercepting';
            } else {
              // First tool_use is a host tool -> immediately flush & stream live
              switchToPassthrough();
            }
          } else if (cbType === 'text') {
            const initialText = typeof cb.text === 'string' ? cb.text : '';
            bufferedTextChars += initialText.length;
            if (bufferedTextChars > INTRO_TEXT_BUFFER_LIMIT) {
              switchToPassthrough();
            }
          } else if (cbType !== 'thinking' && cbType !== 'redacted_thinking') {
            // Built-in server tools / other visible blocks -> stream live
            switchToPassthrough();
          }
        }
        return;
      }

      if (type === 'content_block_delta' && json) {
        const idx = typeof json.index === 'number' ? json.index : -1;
        const delta = json.delta as Record<string, unknown> | undefined;
        const acc = blocks.get(idx);
        if (acc && delta) {
          applyDeltaToAccumulator(acc, delta);
        }

        if (state === 'buffering' && delta?.type === 'text_delta') {
          bufferedTextChars += String(delta.text ?? '').length;
          if (bufferedTextChars > INTRO_TEXT_BUFFER_LIMIT) {
            switchToPassthrough();
          }
        }
        return;
      }

      if (type === 'content_block_stop' && json) {
        const idx = typeof json.index === 'number' ? json.index : -1;
        const acc = blocks.get(idx);
        if (acc) {
          acc.stopped = true;
        }
      }
    };

    let settled = false;
    const keepaliveTimer = setInterval(() => {
      if (settled || writer.ended || state === 'passthrough') return;
      if (writer.ensureHeaders(statusCode, respHeaders)) {
        writer.write(': keepalive\n\n');
      }
    }, keepaliveIntervalMs);
    keepaliveTimer.unref?.();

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

    const finishAborted = () => {
      if (settled) return;
      settled = true;
      cleanup();
      if (startMessage || latestDeltaUsage) {
        try {
          onUsage(startMessage, latestDeltaUsage);
        } catch {
          // Ignore telemetry errors on abort
        }
      }
      if (state === 'buffering') {
        switchToPassthrough();
      }
      emitter.finish();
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

      if (startMessage || latestDeltaUsage) {
        try {
          onUsage(startMessage, latestDeltaUsage);
        } catch {
          // Ignore telemetry errors on stream end
        }
      }

      const streamHealthy = !sawStreamError && !clientAborted && upstreamRes.complete !== false;
      // Require BOTH explicit message_stop AND valid tool_use stop_reason (reject max_tokens, missing message_stop, etc.)
      const completedToolTurn = streamHealthy && sawMessageStop && finalStopReason === 'tool_use';

      if (state === 'intercepting') {
        const allToolUseStopped = blockOrder
          .map((idx) => blocks.get(idx))
          .filter((acc): acc is BlockAccumulator => Boolean(acc && acc.type === 'tool_use'))
          .every((acc) => acc.stopped);

        if (completedToolTurn && allToolUseStopped) {
          const reconstructedBlocks = blockOrder
            .map((idx) => blocks.get(idx))
            .filter((acc): acc is BlockAccumulator => Boolean(acc))
            .map(finalizeBlock);
          resolve({
            mode: 'intercepted',
            respHeaders,
            bufferedEvents,
            reconstructedBlocks,
          });
          return;
        }

        // Stream errored, hit max_tokens, lacked message_stop, or had incomplete tool_use -> never execute or loop!
        switchToPassthrough();
        emitter.finish();
        resolve({
          mode: 'streamed',
          lateLoomCalls: [],
          aborted: true,
          sawError: sawStreamError,
        });
        return;
      }

      if (state === 'buffering') {
        switchToPassthrough();
      }
      emitter.finish();
      resolve({
        mode: 'streamed',
        lateLoomCalls: completedToolTurn ? emitter.getLateLoomCalls() : [],
        aborted: !streamHealthy,
        sawError: sawStreamError,
      });
    });

    upstreamRes.on('error', finishAborted);
    upstreamRes.once('aborted', finishAborted);
    upstreamRes.once('close', finishAborted);
  });
}

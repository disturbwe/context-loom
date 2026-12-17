import type http from 'node:http';
import {
  ContextLoomEngine,
  executeLoomTool,
  getLoomToolSchemas,
  type CanonicalMessage,
} from '@context-loom/core';
import {
  appendAnthropicSystemGuidance,
  decodeAnthropicMessages,
  encodeAnthropicMessages,
  extractUsageAnthropic,
  injectToolsAnthropic,
  type AnthropicPayload,
} from '@context-loom/codecs';
import { resolveLoomToolName } from './gemini_sse_loop.js';

const MAX_TOOL_LOOPS = 4;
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

function filterResponseHeaders(headers: http.IncomingHttpHeaders, stripLength: boolean): http.OutgoingHttpHeaders {
  const out: http.OutgoingHttpHeaders = {};
  for (const [k, v] of Object.entries(headers)) {
    const lk = k.toLowerCase();
    if (lk === 'transfer-encoding' || lk === 'connection' || lk === 'keep-alive') continue;
    if (stripLength && lk === 'content-length') continue;
    if (v !== undefined) out[k] = v;
  }
  return out;
}

function readFullResponse(res: http.IncomingMessage): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    let settled = false;
    const chunks: Buffer[] = [];
    res.on('data', (c: Buffer) => chunks.push(c));
    res.on('end', () => {
      if (settled) return;
      settled = true;
      resolve(Buffer.concat(chunks));
    });
    res.on('error', (err) => {
      if (settled) return;
      settled = true;
      reject(err);
    });
    res.once('close', () => {
      if (settled) return;
      settled = true;
      resolve(Buffer.concat(chunks));
    });
  });
}

export interface AnthropicLoopParams {
  engine: ContextLoomEngine;
  sessionId: string;
  model?: string;
  contextWindow: number;
  initialPayload: AnthropicPayload;
  initialCanonical: CanonicalMessage[];
  pendingNotes: Map<string, string[]>;
  sendUpstream: (bodyBuf: Buffer) => Promise<http.IncomingMessage | null>;
  clientRes: http.ServerResponse;
  onStats: (delta: { tokensSaved: number; sanitizerRepairs: number; toolLoops: number }) => void;
}

/**
 * Full Anthropic Messages API (/v1/messages) proxy handler supporting BOTH streaming SSE
 * and non-streaming JSON responses with transparent server-side execution of Context Loom
 * `ctx_*` tools:
 *
 * - Pure `ctx_*` turn (including thinking and/or short intro text <= 280 chars): buffered,
 *   executed locally, appended as assistant tool_use + user tool_result, and looped upstream
 *   transparently (up to MAX_TOOL_LOOPS) so Claude Code only receives the final clean turn.
 * - Normal answer (> 280 chars text) or host tool turn (Bash/Read/Edit/...): immediately
 *   flushes buffered SSE events and streams live with minimal latency.
 * - Mixed turn (host tool + `ctx_*` tool, OR `ctx_*` arriving after passthrough began):
 *   executes `ctx_*` locally, queues results into `pendingNotes` for the next user turn,
 *   strips `ctx_*` content_block_* events cleanly (renumbering remaining block indices and
 *   normalizing `stop_reason` to `end_turn` if no host tool blocks were emitted).
 * - Records exactly 1 combined usage event per upstream call (merging `message_start` +
 *   `message_delta` for SSE).
 */
export async function handleAnthropicWithToolLoop(params: AnthropicLoopParams): Promise<void> {
  const { engine, sessionId, model, contextWindow, pendingNotes, sendUpstream, clientRes, onStats } = params;

  let currentPayload: AnthropicPayload = params.initialPayload;
  let canonical = params.initialCanonical;

  const executeLoomCalls = (
    calls: Array<Record<string, unknown> & AnthropicToolUseBlock>,
  ): Array<{ id: string; name: string; output: string; isError: boolean }> => {
    return calls.map((c) => {
      const canonicalName = resolveLoomToolName(c.name) ?? c.name;
      const rawArgs = c.input && typeof c.input === 'object' ? c.input : {};
      const mappedArgs = mapLegacyArgs(canonicalName, rawArgs);
      const result = executeLoomTool(engine, sessionId, canonical, canonicalName, mappedArgs);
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
    const notes = pendingNotes.get(sessionId) ?? [];
    for (const r of results) {
      notes.push(`[ContextLoom ${r.name} result]\n${r.output}`);
    }
    pendingNotes.set(sessionId, notes);
  };

  for (let loop = 0; loop <= MAX_TOOL_LOOPS; loop++) {
    const mat = engine.materialize(sessionId, canonical, {
      agent: 'claude-code',
      model,
      contextWindowOverride: contextWindow,
    });

    onStats({
      tokensSaved: mat.tokensSaved,
      sanitizerRepairs: mat.sanitizer.synthesizedToolResults + mat.sanitizer.droppedOrphanToolResults,
      toolLoops: loop > 0 ? 1 : 0,
    });

    // Attach queued mixed-turn tool notes or soft-watermark advisory to the tail user turn (0 prefix churn)
    const outMessages = [...mat.messages];
    const extraTailNotes: string[] = [];
    if (loop === 0) {
      const queued = pendingNotes.get(sessionId);
      if (queued?.length) {
        extraTailNotes.push(...queued);
        pendingNotes.delete(sessionId);
      }
      if (mat.advisory) {
        extraTailNotes.push(mat.advisory);
      }
    }
    if (extraTailNotes.length > 0 && outMessages.length > 0) {
      const lastIdx = outMessages.length - 1;
      const tail = outMessages[lastIdx]!;
      if (tail.role === 'user' || tail.role === 'tool') {
        outMessages[lastIdx] = {
          ...tail,
          parts: [...tail.parts, { type: 'text', text: `\n\n${extraTailNotes.join('\n\n')}` }],
        };
      }
    }

    let encodedPayload = encodeAnthropicMessages(currentPayload, outMessages);
    encodedPayload = appendAnthropicSystemGuidance(encodedPayload);
    encodedPayload = injectToolsAnthropic(encodedPayload, getLoomToolSchemas());

    const bodyBuf = Buffer.from(JSON.stringify(encodedPayload), 'utf8');
    const upstreamRes = await sendUpstream(bodyBuf);

    if (!upstreamRes) {
      if (!clientRes.headersSent) {
        clientRes.writeHead(502, { 'content-type': 'application/json' });
      }
      if (!clientRes.writableEnded) {
        clientRes.end(JSON.stringify({ error: 'ContextLoom Anthropic upstream failure after retries' }));
      }
      return;
    }

    const statusCode = upstreamRes.statusCode ?? 200;
    const contentType = String(upstreamRes.headers['content-type'] ?? '').toLowerCase();

    // Error status -> pass straight through untouched
    if (statusCode >= 400) {
      clientRes.writeHead(statusCode, filterResponseHeaders(upstreamRes.headers, false));
      upstreamRes.pipe(clientRes);
      return;
    }

    // Non-streaming JSON response
    if (!contentType.includes('text/event-stream')) {
      const rawBuf = await readFullResponse(upstreamRes);
      let parsedResp: Record<string, unknown> | undefined;
      try {
        parsedResp = JSON.parse(rawBuf.toString('utf8')) as Record<string, unknown>;
      } catch {
        // Non-JSON payload; pass through verbatim
      }

      if (!parsedResp || !Array.isArray(parsedResp.content)) {
        clientRes.writeHead(statusCode, filterResponseHeaders(upstreamRes.headers, false));
        clientRes.end(rawBuf);
        return;
      }

      const usage = extractUsageAnthropic(parsedResp);
      if (usage) {
        engine.cache.recordUsage(sessionId, usage, mat.prefixHash);
      }

      const contentBlocks = parsedResp.content as Array<Record<string, unknown>>;
      const loomCalls = contentBlocks.filter(
        (b): b is Record<string, unknown> & AnthropicToolUseBlock =>
          isToolUseBlock(b) && Boolean(resolveLoomToolName(b.name)),
      );
      const hostCalls = contentBlocks.filter(
        (b): b is Record<string, unknown> & AnthropicToolUseBlock =>
          isToolUseBlock(b) && !resolveLoomToolName(b.name),
      );

      if (loomCalls.length === 0) {
        clientRes.writeHead(statusCode, filterResponseHeaders(upstreamRes.headers, false));
        clientRes.end(rawBuf);
        return;
      }

      const loomResults = executeLoomCalls(loomCalls);

      // Pure ctx_* turn -> loop upstream transparently
      if (hostCalls.length === 0 && loop < MAX_TOOL_LOOPS) {
        const nextMessages: Array<{ role: string; content: string | Array<Record<string, unknown>> }> = Array.isArray(
          encodedPayload.messages,
        )
          ? [...encodedPayload.messages]
          : [];
        nextMessages.push({ role: 'assistant', content: contentBlocks });
        nextMessages.push({
          role: 'user',
          content: loomResults.map((r) => ({
            type: 'tool_result',
            tool_use_id: r.id,
            content: r.output,
            ...(r.isError ? { is_error: true } : {}),
          })),
        });
        currentPayload = { ...encodedPayload, messages: nextMessages };
        canonical = decodeAnthropicMessages(currentPayload);
        continue;
      }

      // Mixed turn (or MAX_TOOL_LOOPS reached): queue notes and strip ctx_* blocks from response
      queuePendingNotes(loomResults);
      const filteredContent = contentBlocks.filter(
        (b) => !(isToolUseBlock(b) && Boolean(resolveLoomToolName(b.name))),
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
      clientRes.writeHead(statusCode, headers);
      clientRes.end(outBuf);
      return;
    }

    // Streaming SSE response
    const streamResult = await consumeAnthropicSseStream(upstreamRes, clientRes, (startMsg, deltaUsage) => {
      const usage = extractUsageAnthropic({
        ...(startMsg ? { message: startMsg } : {}),
        ...(deltaUsage ? { usage: deltaUsage } : {}),
      });
      if (usage) {
        engine.cache.recordUsage(sessionId, usage, mat.prefixHash);
      }
    });

    if (streamResult.mode === 'streamed') {
      // If any ctx_* blocks arrived late during passthrough, execute locally and queue notes
      if (streamResult.lateLoomCalls.length > 0) {
        const loomResults = executeLoomCalls(streamResult.lateLoomCalls);
        queuePendingNotes(loomResults);
      }
      return;
    }

    // Intercepted while buffering: inspect reconstructed blocks
    const { respHeaders, bufferedEvents, reconstructedBlocks } = streamResult;
    const loomCalls = reconstructedBlocks.filter(
      (b): b is Record<string, unknown> & AnthropicToolUseBlock =>
        isToolUseBlock(b) && Boolean(resolveLoomToolName(b.name)),
    );
    const hostCalls = reconstructedBlocks.filter(
      (b): b is Record<string, unknown> & AnthropicToolUseBlock =>
        isToolUseBlock(b) && !resolveLoomToolName(b.name),
    );

    const loomResults = executeLoomCalls(loomCalls);

    // Pure ctx_* turn -> loop upstream transparently
    if (hostCalls.length === 0 && loop < MAX_TOOL_LOOPS) {
      const nextMessages: Array<{ role: string; content: string | Array<Record<string, unknown>> }> = Array.isArray(
        encodedPayload.messages,
      )
        ? [...encodedPayload.messages]
        : [];
      nextMessages.push({ role: 'assistant', content: reconstructedBlocks });
      nextMessages.push({
        role: 'user',
        content: loomResults.map((r) => ({
          type: 'tool_result',
          tool_use_id: r.id,
          content: r.output,
          ...(r.isError ? { is_error: true } : {}),
        })),
      });
      currentPayload = { ...encodedPayload, messages: nextMessages };
      canonical = decodeAnthropicMessages(currentPayload);
      continue;
    }

    // Mixed turn (host tool + ctx_*) or MAX_TOOL_LOOPS reached -> queue notes and emit stripped SSE
    queuePendingNotes(loomResults);
    emitFilteredAnthropicSse(clientRes, statusCode, respHeaders, bufferedEvents);
    return;
  }
}

/**
 * Stateful SSE emitter that suppresses `ctx_*` content_block_* frames, renumbers remaining
 * content block indices sequentially starting from 0, and normalizes `message_delta.delta.stop_reason`
 * from `'tool_use'` to `'end_turn'` when no host tool blocks were emitted.
 */
class AnthropicSseFilterEmitter {
  private headersWritten = false;
  private suppressedIndices = new Set<number>();
  private indexMap = new Map<number, number>();
  private nextOutIndex = 0;
  private emittedHostToolCount = 0;
  private emittedBlockCount = 0;
  readonly lateLoomAccumulators = new Map<number, BlockAccumulator>();
  private lateLoomOrder: number[] = [];

  constructor(
    private readonly clientRes: http.ServerResponse,
    private readonly statusCode: number,
    private readonly respHeaders: http.OutgoingHttpHeaders,
  ) {}

  private ensureHeaders(): void {
    if (this.headersWritten) return;
    this.headersWritten = true;
    this.clientRes.writeHead(this.statusCode, this.respHeaders);
  }

  emit(ev: ParsedAnthropicSseEvent): void {
    if (!ev.json) {
      this.ensureHeaders();
      this.clientRes.write(ev.rawBlock);
      return;
    }

    const type = String(ev.json.type ?? '');

    if (type === 'content_block_start') {
      const rawIdx = typeof ev.json.index === 'number' ? ev.json.index : -1;
      const cb = ev.json.content_block as Record<string, unknown> | undefined;
      if (cb?.type === 'tool_use' && typeof cb.name === 'string' && resolveLoomToolName(cb.name)) {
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
      this.ensureHeaders();

      if (mappedIdx === rawIdx && this.suppressedIndices.size === 0) {
        this.clientRes.write(ev.rawBlock);
      } else {
        this.clientRes.write(formatSseEvent({ ...ev.json, index: mappedIdx }, ev.eventName));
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
      this.ensureHeaders();
      if (mappedIdx === rawIdx) {
        this.clientRes.write(ev.rawBlock);
      } else {
        this.clientRes.write(formatSseEvent({ ...ev.json, index: mappedIdx }, ev.eventName));
      }
      return;
    }

    if (type === 'content_block_stop') {
      const rawIdx = typeof ev.json.index === 'number' ? ev.json.index : -1;
      if (this.suppressedIndices.has(rawIdx)) {
        return;
      }
      const mappedIdx = this.indexMap.get(rawIdx) ?? rawIdx;
      this.ensureHeaders();
      if (mappedIdx === rawIdx) {
        this.clientRes.write(ev.rawBlock);
      } else {
        this.clientRes.write(formatSseEvent({ ...ev.json, index: mappedIdx }, ev.eventName));
      }
      return;
    }

    if (type === 'message_delta') {
      this.ensureHeaders();
      // Guard against emitting a 0-block assistant turn (e.g. MAX_TOOL_LOOPS hit on pure ctx_* turn)
      if (this.suppressedIndices.size > 0 && this.emittedBlockCount === 0) {
        const idx = this.nextOutIndex++;
        this.emittedBlockCount++;
        const fallbackText = '[Context Loom tool loop completed; results queued for next turn.]';
        this.clientRes.write(
          formatSseEvent({ type: 'content_block_start', index: idx, content_block: { type: 'text', text: '' } }, 'content_block_start'),
        );
        this.clientRes.write(
          formatSseEvent(
            { type: 'content_block_delta', index: idx, delta: { type: 'text_delta', text: fallbackText } },
            'content_block_delta',
          ),
        );
        this.clientRes.write(formatSseEvent({ type: 'content_block_stop', index: idx }, 'content_block_stop'));
      }

      if (this.suppressedIndices.size > 0 && this.emittedHostToolCount === 0) {
        const delta = ev.json.delta as Record<string, unknown> | undefined;
        if (delta && delta.stop_reason === 'tool_use') {
          this.clientRes.write(
            formatSseEvent({ ...ev.json, delta: { ...delta, stop_reason: 'end_turn' } }, ev.eventName),
          );
          return;
        }
      }
      this.clientRes.write(ev.rawBlock);
      return;
    }

    this.ensureHeaders();
    this.clientRes.write(ev.rawBlock);
  }

  getLateLoomCalls(): Array<Record<string, unknown> & AnthropicToolUseBlock> {
    const out: Array<Record<string, unknown> & AnthropicToolUseBlock> = [];
    for (const idx of this.lateLoomOrder) {
      const acc = this.lateLoomAccumulators.get(idx);
      if (!acc) continue;
      const finalized = finalizeBlock(acc);
      if (isToolUseBlock(finalized)) out.push(finalized);
    }
    return out;
  }

  finish(): void {
    this.ensureHeaders();
    if (!this.clientRes.writableEnded) {
      this.clientRes.end();
    }
  }
}

function emitFilteredAnthropicSse(
  clientRes: http.ServerResponse,
  statusCode: number,
  respHeaders: http.OutgoingHttpHeaders,
  bufferedEvents: ParsedAnthropicSseEvent[],
): void {
  const emitter = new AnthropicSseFilterEmitter(clientRes, statusCode, respHeaders);
  for (const ev of bufferedEvents) {
    emitter.emit(ev);
  }
  emitter.finish();
}

type AnthropicStreamOutcome =
  | {
      mode: 'streamed';
      lateLoomCalls: Array<Record<string, unknown> & AnthropicToolUseBlock>;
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
  onUsage: (startMessage?: Record<string, unknown>, deltaUsage?: Record<string, unknown>) => void,
): Promise<AnthropicStreamOutcome> {
  return new Promise((resolve) => {
    const statusCode = upstreamRes.statusCode ?? 200;
    const respHeaders = filterResponseHeaders(upstreamRes.headers, true);

    let state: 'buffering' | 'passthrough' | 'intercepting' = 'buffering';
    let sseBuf = '';
    const bufferedEvents: ParsedAnthropicSseEvent[] = [];
    let bufferedTextChars = 0;

    const blocks = new Map<number, BlockAccumulator>();
    const blockOrder: number[] = [];

    let startMessage: Record<string, unknown> | undefined;
    let latestDeltaUsage: Record<string, unknown> | undefined;

    const emitter = new AnthropicSseFilterEmitter(clientRes, statusCode, respHeaders);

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
            if (resolveLoomToolName(toolName)) {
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
    };

    let settled = false;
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

    const finishAborted = () => {
      if (settled) return;
      settled = true;
      cleanup();
      if (startMessage || latestDeltaUsage) {
        onUsage(startMessage, latestDeltaUsage);
      }
      if (state === 'buffering') {
        switchToPassthrough();
      }
      emitter.finish();
      resolve({
        mode: 'streamed',
        lateLoomCalls: emitter.getLateLoomCalls(),
      });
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

      if (startMessage || latestDeltaUsage) {
        onUsage(startMessage, latestDeltaUsage);
      }

      if (state === 'intercepting') {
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

      if (state === 'buffering') {
        switchToPassthrough();
      }
      emitter.finish();
      resolve({
        mode: 'streamed',
        lateLoomCalls: emitter.getLateLoomCalls(),
      });
    });

    upstreamRes.on('error', finishAborted);
    upstreamRes.once('close', finishAborted);
  });
}

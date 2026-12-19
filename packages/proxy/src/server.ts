import { createHash } from 'node:crypto';
import http from 'node:http';
import https from 'node:https';
import type { AddressInfo, Socket } from 'node:net';
import tls from 'node:tls';
import {
  ContextLoomEngine,
  createLoomStore,
  executeLoomTool,
  type CanonicalMessage,
  type LoomStore,
  type MetricsGroupBy,
  type MetricsWindowKey,
} from '@context-loom/core';
import { renderDashboardHtml } from './dashboard.js';
import {
  decodeAnthropicMessages,
  decodeGeminiContents,
  decodeOpenAIChat,
  decodeOpenAIResponses,
  encodeAnthropicMessages,
  encodeGeminiContents,
  encodeOpenAIChat,
  encodeOpenAIResponses,
  extractUsageAnthropicSse,
  extractUsageGemini,
  extractUsageOpenAIResponses,
  unwrapGeminiBody,
} from '@context-loom/codecs';
import {
  buildFirstTimeOffloadActivityEvent,
  buildMaskActivityEvent,
  emitLoomActivity,
  type ActivityChannel,
} from './activity.js';
import { handleAnthropicWithToolLoop, type AnthropicLoopParams } from './anthropic_sse_loop.js';
import {
  loadProxyConfig,
  resolveModelContextWindow,
  resolveModelEngineConfig,
  type ProxyGatewayConfig,
} from './config.js';
import { handleGeminiWithToolLoop, type GeminiLoopContext } from './gemini_sse_loop.js';
import { filterResponseHeaders, lruSet, pipeStreamSafely } from './stream_utils.js';

export type WireProtocol = 'openai_responses' | 'openai_chat' | 'anthropic' | 'gemini_cloudcode' | 'passthrough';

function tryParseHttpUrl(raw: string): URL | null {
  try {
    const parsed = new URL(raw);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return null;
    return parsed;
  } catch {
    return null;
  }
}

function isGeminiSseRequest(wirePath: string): boolean {
  const [cleanPath = '', query = ''] = wirePath.split('?', 2);
  const normalizedPath = cleanPath.replace(/\/+$/, '');
  if (/(?:v1internal:|[:/])streamGenerateContent$/.test(normalizedPath)) return true;
  const params = new URLSearchParams(query);
  return params.get('alt')?.toLowerCase() === 'sse';
}

export function extractUsageOpenAIChat(
  resp: Record<string, unknown>,
): { inputTokens: number; cachedTokens: number; outputTokens: number } | null {
  const usage = resp.usage;
  if (!usage || typeof usage !== 'object') return null;
  const u = usage as Record<string, unknown>;
  const promptTokens =
    typeof u.prompt_tokens === 'number' && Number.isFinite(u.prompt_tokens) ? u.prompt_tokens : undefined;
  const completionTokens =
    typeof u.completion_tokens === 'number' && Number.isFinite(u.completion_tokens)
      ? u.completion_tokens
      : undefined;
  if (promptTokens === undefined && completionTokens === undefined) return null;
  const details =
    u.prompt_tokens_details && typeof u.prompt_tokens_details === 'object'
      ? (u.prompt_tokens_details as Record<string, unknown>)
      : undefined;
  const cachedRaw =
    details && typeof details.cached_tokens === 'number' && Number.isFinite(details.cached_tokens)
      ? details.cached_tokens
      : 0;
  const cachedTokens = Math.max(0, cachedRaw);
  const totalPrompt = Math.max(0, promptTokens ?? 0);
  const inputTokens = Math.max(0, totalPrompt - cachedTokens);
  const outputTokens = Math.max(0, completionTokens ?? 0);
  if (inputTokens === 0 && cachedTokens === 0 && outputTokens === 0) return null;
  return { inputTokens, cachedTokens, outputTokens };
}

export function detectWireProtocol(urlPath: string, body: Record<string, unknown>): WireProtocol {
  const clean = (urlPath.split('?', 2)[0] ?? '').replace(/\/+$/, '');
  const hasGeminiContents =
    Array.isArray(body.contents) ||
    Boolean(
      body.request &&
        typeof body.request === 'object' &&
        Array.isArray((body.request as Record<string, unknown>).contents),
    );
  if (hasGeminiContents && /(?:v1internal:|[:/])(?:streamGenerateContent|generateContent)$/.test(clean)) {
    return 'gemini_cloudcode';
  }
  if (clean === '/messages' || clean.endsWith('/messages')) {
    return 'anthropic';
  }
  if (clean === '/responses' || clean.endsWith('/responses')) {
    return 'openai_responses';
  }
  if (clean === '/chat/completions' || clean.endsWith('/chat/completions')) {
    return 'openai_chat';
  }
  return 'passthrough';
}

/**
 * Resolve target upstream URL from either:
 * 1. Embedded target path: `/loom/https://daily-cloudcode-pa.googleapis.com/v1internal:streamGenerateContent?...`
 * 2. Header `x-loom-upstream: https://api.openai.com`
 * 3. Configured `defaultUpstream`
 */
export function resolveTargetUrl(
  reqUrl: string,
  headers: http.IncomingHttpHeaders,
  defaultUpstream?: string,
): { targetUrl: string; wirePath: string; routeSessionHint?: string; activityChannel?: ActivityChannel } | null {
  // Native Context Loom activity channel route:
  // `/loom-act/<32hex>/loom/<https://...>`, `/loom-act/<32hex>/bili/<https://...>`, or `/loom-act/<32hex>/<https://...>`
  const loomActPrefix = /^\/loom-act\/([a-f0-9]{32})\/(?:(?:loom|bili)\/)?(https?:\/\/.+)$/;
  const loomActMatch = loomActPrefix.exec(reqUrl);
  if (loomActMatch?.[1] && loomActMatch?.[2]) {
    const parsed = tryParseHttpUrl(loomActMatch[2]);
    if (!parsed) return null;
    return {
      targetUrl: parsed.toString(),
      wirePath: parsed.pathname + parsed.search,
      activityChannel: { kind: 'loom', nonce: loomActMatch[1] },
    };
  }

  const loomPrefix = /^\/(?:loom|bili)\/(https?:\/\/.+)$/;
  const match = loomPrefix.exec(reqUrl);
  if (match?.[1]) {
    const parsed = tryParseHttpUrl(match[1]);
    if (!parsed) return null;
    return { targetUrl: parsed.toString(), wirePath: parsed.pathname + parsed.search };
  }

  // Drop-in route compatibility for legacy AGY CLOUD_CODE_URL `/t3-bili/<32hex>/bili/<https://...>`
  const compatPrefix = /^\/t3-bili\/([a-f0-9]{32})\/bili\/(https?:\/\/.+)$/;
  const compatMatch = compatPrefix.exec(reqUrl);
  if (compatMatch?.[1] && compatMatch?.[2]) {
    const parsed = tryParseHttpUrl(compatMatch[2]);
    if (!parsed) return null;
    return {
      targetUrl: parsed.toString(),
      wirePath: parsed.pathname + parsed.search,
      routeSessionHint: `t3_${compatMatch[1]}`,
      activityChannel: { kind: 't3_bili', nonce: compatMatch[1] },
    };
  }

  const headerUpstream =
    typeof headers['x-loom-upstream'] === 'string' ? headers['x-loom-upstream'].trim() : undefined;
  const base = headerUpstream || defaultUpstream;
  if (!base) return null;

  const trimmedBase = base.replace(/\/+$/, '');
  const full = `${trimmedBase}${reqUrl.startsWith('/') ? reqUrl : `/${reqUrl}`}`;
  const parsed = tryParseHttpUrl(full);
  if (!parsed) return null;
  return { targetUrl: parsed.toString(), wirePath: parsed.pathname + parsed.search };
}

function extractAnthropicSessionId(body?: Record<string, unknown>): string | undefined {
  const meta = body?.metadata as Record<string, unknown> | undefined;
  if (!meta || typeof meta !== 'object') return undefined;
  const rawUid = typeof meta.user_id === 'string' ? meta.user_id.trim() : '';
  if (!rawUid) return undefined;

  // Claude Code embeds `_session_<uuid>` inside metadata.user_id
  const match = /_session_([a-zA-Z0-9._-]+)/.exec(rawUid);
  if (match?.[1]) {
    return `cc_${match[1]}`;
  }

  // Newer Claude Code JSON-encoded user_id format with `session_id`
  if (rawUid.startsWith('{')) {
    try {
      const parsed = JSON.parse(rawUid) as Record<string, unknown>;
      if (typeof parsed.session_id === 'string' && parsed.session_id.trim()) {
        return `cc_${parsed.session_id.trim()}`;
      }
    } catch {
      // Fall through to first-message fingerprint
    }
  }
  return undefined;
}

function extractOpenAIConversationId(body?: Record<string, unknown>): string | undefined {
  const conv = body?.conversation;
  if (typeof conv === 'string' && conv.trim()) return conv.trim();
  if (conv && typeof conv === 'object') {
    const id = (conv as Record<string, unknown>).id;
    if (typeof id === 'string' && id.trim()) return id.trim();
  }
  return undefined;
}

function extractGeminiConversationId(inner?: Record<string, unknown>): string | undefined {
  if (!inner || typeof inner !== 'object') return undefined;
  const sys = inner.systemInstruction as { parts?: Array<{ text?: unknown }> } | undefined;
  const parts = Array.isArray(sys?.parts) ? sys.parts : [];
  for (const part of parts) {
    if (typeof part?.text !== 'string') continue;
    const m =
      /(?:^|\n)Conversation ID:\s*([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\b/i.exec(
        part.text,
      ) || /\/brain\/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\b/i.exec(part.text);
    if (m?.[1]) return m[1];
  }
  return undefined;
}

export function deriveSessionId(
  headers: http.IncomingHttpHeaders,
  protocol: WireProtocol,
  messages: readonly CanonicalMessage[],
  body?: Record<string, unknown>,
  upstreamOrigin?: string,
): string {
  const explicit =
    headers['x-loom-session'] ||
    headers['x-conversation-id'] ||
    headers['x-session-id'] ||
    headers['x-bili-plugin-conversation'] ||
    headers['conversation_id'] ||
    headers['session_id'];
  if (typeof explicit === 'string' && explicit.trim()) {
    return explicit.trim();
  }
  if (protocol === 'anthropic') {
    const ccSession = extractAnthropicSessionId(body);
    if (ccSession) return ccSession;
  }
  if (protocol === 'gemini_cloudcode') {
    const reqObj =
      body?.request && typeof body.request === 'object'
        ? (body.request as Record<string, unknown>)
        : undefined;
    const gemSid =
      (typeof reqObj?.sessionId === 'string' && reqObj.sessionId.trim()) ||
      (typeof body?.sessionId === 'string' && body.sessionId.trim()) ||
      '';
    if (gemSid) {
      return `gem_${gemSid}`;
    }
  }
  const upScope = upstreamOrigin
    ? createHash('sha256').update(upstreamOrigin).digest('hex').slice(0, 6)
    : '';
  if (protocol === 'openai_responses') {
    const convId = extractOpenAIConversationId(body);
    if (convId) {
      return upScope ? `oai_conv_${upScope}_${convId}` : `oai_conv_${convId}`;
    }
    const prevId = typeof body?.previous_response_id === 'string' ? body.previous_response_id.trim() : '';
    if (prevId) {
      return upScope ? `oai_prev_${upScope}_${prevId}` : `oai_prev_${prevId}`;
    }
    const cacheKey = typeof body?.prompt_cache_key === 'string' ? body.prompt_cache_key.trim() : '';
    if (cacheKey) {
      return upScope ? `oai_${upScope}_${cacheKey}` : `oai_${cacheKey}`;
    }
  }
  // Stable fingerprint scoped by upstream origin + protocol + first non-system message
  // so distinct upstreams never collide while stateless single-upstream clients keep archive continuity.
  const firstUser = messages.find((m) => m.role === 'user') ?? messages[0];
  const seed = firstUser
    ? firstUser.parts.map((p) => (p.type === 'text' ? p.text.slice(0, 256) : p.type)).join('|')
    : 'empty';
  const hash = createHash('sha256')
    .update(`${upstreamOrigin ?? ''}:${protocol}:${seed}`)
    .digest('hex')
    .slice(0, 14);
  return `sess_${hash}`;
}

export interface LoomProxyHandle {
  server: http.Server;
  url: string;
  port: number;
  engine: ContextLoomEngine;
  stats: {
    requestsHandled: number;
    retriesPerformed: number;
    totalTokensSaved: number;
    sanitizerRepairs: number;
    toolLoopsExecuted: number;
  };
  close: () => Promise<void>;
}

const HOP_BY_HOP_HEADERS = new Set([
  'connection',
  'keep-alive',
  'proxy-authenticate',
  'proxy-authorization',
  'te',
  'trailers',
  'transfer-encoding',
  'upgrade',
  'host',
  'content-length',
  'x-loom-upstream',
]);

function readBodyBuffer(req: http.IncomingMessage): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    req.on('data', (chunk: Buffer) => chunks.push(chunk));
    req.on('end', () => resolve(Buffer.concat(chunks)));
    req.on('error', reject);
  });
}

function isRetryableStatus(statusCode: number): boolean {
  return statusCode === 502 || statusCode === 503 || statusCode === 504;
}

function isRetryableError(err: unknown): boolean {
  const msg = err instanceof Error ? `${err.name} ${err.message} ${(err as { code?: string }).code ?? ''}` : String(err);
  return /ECONNRESET|EPIPE|ETIMEDOUT|UND_ERR_SOCKET|socket hang up|EOF|timeout/i.test(msg);
}

function isLoopbackHost(hostname: string): boolean {
  const h = hostname.toLowerCase();
  return h === 'localhost' || h === '127.0.0.1' || h === '::1' || h === '[::1]';
}

const PRE_HEADER_TIMEOUT_MS = 65_000;
const STREAM_IDLE_TIMEOUT_MS = 120_000;

function openConnectTunnel(
  proxyUrl: string,
  targetHost: string,
  targetPort: number,
  signal?: AbortSignal,
): Promise<Socket> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(new Error('Client aborted'));
      return;
    }
    const p = new URL(proxyUrl);
    const req = http.request({
      host: p.hostname,
      port: Number(p.port || 80),
      method: 'CONNECT',
      path: `${targetHost}:${targetPort}`,
      headers: { host: `${targetHost}:${targetPort}` },
      agent: false,
      timeout: 25_000,
    });
    const onAbort = () => req.destroy(new Error('Client aborted'));
    signal?.addEventListener('abort', onAbort, { once: true });
    req.once('connect', (res, socket) => {
      signal?.removeEventListener('abort', onAbort);
      if (res.statusCode !== 200) {
        socket.destroy();
        reject(new Error(`Upstream proxy CONNECT failed with HTTP ${res.statusCode}`));
        return;
      }
      // Clear the CONNECT request timeout so it never fires 25s into a streaming response.
      socket.setTimeout(0);
      socket.setNoDelay(true);
      resolve(socket);
    });
    req.once('timeout', () => {
      signal?.removeEventListener('abort', onAbort);
      req.destroy(new Error('Upstream proxy CONNECT timeout'));
    });
    req.once('error', (err) => {
      signal?.removeEventListener('abort', onAbort);
      reject(err);
    });
    req.end();
  });
}

function attachStreamLifecycle(
  req: http.ClientRequest,
  res: http.IncomingMessage,
  signal?: AbortSignal,
): void {
  // Switch from pre-header timeout to per-chunk idle timeout once headers arrive.
  req.setTimeout(0);
  res.setTimeout(STREAM_IDLE_TIMEOUT_MS, () => {
    res.destroy(new Error('Upstream SSE stream idle timeout'));
  });
  const onAbort = () => {
    if (!res.complete) {
      res.destroy();
    }
    req.destroy();
  };
  if (signal?.aborted) {
    onAbort();
    return;
  }
  signal?.addEventListener('abort', onAbort, { once: true });
  const cleanup = () => signal?.removeEventListener('abort', onAbort);
  res.once('end', cleanup);
  res.once('close', cleanup);
  res.once('error', cleanup);
}

async function forwardHttpRequest(
  targetUrl: string,
  method: string,
  headers: Record<string, string>,
  body: Buffer,
  upstreamProxy?: string,
  signal?: AbortSignal,
): Promise<http.IncomingMessage> {
  if (signal?.aborted) {
    throw new Error('Client aborted');
  }
  const parsed = new URL(targetUrl);
  const useProxy = Boolean(upstreamProxy && !isLoopbackHost(parsed.hostname));

  // HTTPS over HTTP CONNECT tunnel (required for Google CloudCode / OpenAI / Anthropic behind Clash/7897)
  if (useProxy && parsed.protocol === 'https:') {
    const targetPort = Number(parsed.port || 443);
    const tunnelSocket = await openConnectTunnel(upstreamProxy!, parsed.hostname, targetPort, signal);
    const tlsSocket = tls.connect({ socket: tunnelSocket, servername: parsed.hostname });
    tlsSocket.setNoDelay(true);
    return new Promise((resolve, reject) => {
      let settled = false;
      const fail = (err: Error) => {
        signal?.removeEventListener('abort', onAbort);
        if (!settled) {
          settled = true;
          tlsSocket.destroy();
          tunnelSocket.destroy();
          reject(err);
        }
      };
      const req = https.request(
        {
          protocol: 'https:',
          hostname: parsed.hostname,
          port: targetPort,
          path: parsed.pathname + parsed.search,
          method,
          // Omit `agent` so Node uses this tunnel. `agent: false` creates a
          // one-shot Agent that bypasses the request's createConnection.
          createConnection: () => tlsSocket,
          headers: {
            ...headers,
            host: parsed.host,
            connection: 'close',
            'content-length': String(body.length),
          },
        },
        (res) => {
          signal?.removeEventListener('abort', onAbort);
          settled = true;
          attachStreamLifecycle(req, res, signal);
          resolve(res);
        },
      );
      const onAbort = () => req.destroy(new Error('Client aborted'));
      signal?.addEventListener('abort', onAbort, { once: true });
      // A preconnected socket has no Agent to apply the request timeout option.
      req.setTimeout(PRE_HEADER_TIMEOUT_MS, () => req.destroy(new Error('Upstream request timeout')));
      req.on('error', (err) => fail(err));
      tlsSocket.on('error', (err) => fail(err));
      tunnelSocket.on('error', (err) => fail(err));
      if (body.length > 0) req.write(body);
      req.end();
    });
  }

  // Plain HTTP via upstream HTTP proxy
  if (useProxy && parsed.protocol === 'http:') {
    const p = new URL(upstreamProxy!);
    return new Promise((resolve, reject) => {
      let settled = false;
      const req = http.request(
        {
          hostname: p.hostname,
          port: Number(p.port || 80),
          path: parsed.toString(),
          method,
          agent: false,
          headers: {
            ...headers,
            host: parsed.host,
            connection: 'close',
            'content-length': String(body.length),
          },
          timeout: PRE_HEADER_TIMEOUT_MS,
        },
        (res) => {
          signal?.removeEventListener('abort', onAbort);
          settled = true;
          attachStreamLifecycle(req, res, signal);
          resolve(res);
        },
      );
      const onAbort = () => req.destroy(new Error('Client aborted'));
      signal?.addEventListener('abort', onAbort, { once: true });
      req.on('timeout', () => req.destroy(new Error('Upstream request timeout')));
      req.on('error', (err) => {
        signal?.removeEventListener('abort', onAbort);
        if (!settled) {
          settled = true;
          reject(err);
        }
      });
      if (body.length > 0) req.write(body);
      req.end();
    });
  }

  // Direct connection (loopback or no upstream proxy)
  return new Promise((resolve, reject) => {
    let settled = false;
    const mod = parsed.protocol === 'https:' ? https : http;
    const req = mod.request(
      {
        protocol: parsed.protocol,
        hostname: parsed.hostname,
        port: parsed.port || (parsed.protocol === 'https:' ? 443 : 80),
        path: parsed.pathname + parsed.search,
        method,
        agent: false,
        headers: {
          ...headers,
          host: parsed.host,
          connection: 'close',
          'content-length': String(body.length),
        },
        timeout: PRE_HEADER_TIMEOUT_MS,
      },
      (res) => {
        signal?.removeEventListener('abort', onAbort);
        settled = true;
        attachStreamLifecycle(req, res, signal);
        resolve(res);
      },
    );
    const onAbort = () => req.destroy(new Error('Client aborted'));
    signal?.addEventListener('abort', onAbort, { once: true });
    req.on('timeout', () => {
      req.destroy(new Error('Upstream request timeout'));
    });
    req.on('error', (err) => {
      signal?.removeEventListener('abort', onAbort);
      if (!settled) {
        settled = true;
        reject(err);
      }
    });
    if (body.length > 0) req.write(body);
    req.end();
  });
}

export async function startLoomProxy(
  partialCfg?: Partial<ProxyGatewayConfig> & { store?: LoomStore },
): Promise<LoomProxyHandle> {
  const base = loadProxyConfig();
  const cfg: ProxyGatewayConfig = {
    ...base,
    ...partialCfg,
    engine: { ...base.engine, ...(partialCfg?.engine ?? {}) },
    models: { ...base.models, ...(partialCfg?.models ?? {}) },
  };

  const store = partialCfg?.store ?? (await createLoomStore(cfg.dataDir));
  const engine = new ContextLoomEngine(store, cfg.engine);
  const startedAt = Date.now();
  const latestMessages = new Map<string, CanonicalMessage[]>();
  const pendingNotes = new Map<string, string[]>();

  const stats = {
    requestsHandled: 0,
    retriesPerformed: 0,
    totalTokensSaved: 0,
    sanitizerRepairs: 0,
    toolLoopsExecuted: 0,
  };

  const handleRequest = async (req: http.IncomingMessage, res: http.ServerResponse): Promise<void> => {
    const reqUrl = req.url || '/';
    const method = req.method || 'GET';

    // 1. Health endpoints (both native /__loom/health and legacy /health compatibility)
    if (method === 'GET' && (reqUrl === '/__loom/health' || reqUrl === '/health')) {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(
        JSON.stringify({
          ok: true,
          service: 'context-loom',
          version: '0.1.0',
          pid: process.pid,
          backend: store.backend,
          uptimeMs: Date.now() - startedAt,
          activeSessions: latestMessages.size,
        }),
      );
      return;
    }

    // 2. Observability stats endpoints (both /__loom/stats and legacy /status compatibility)
    if (method === 'GET' && (reqUrl === '/__loom/stats' || reqUrl.startsWith('/status'))) {
      const observability = engine.getObservabilitySummary();
      const observability24h = engine.getObservabilitySummary({ sinceMs: Date.now() - 24 * 60 * 60 * 1000 });
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(
        JSON.stringify({
          ok: true,
          service: 'context-loom',
          stats,
          observability,
          observability24h,
          sessions: [...latestMessages.keys()],
        }),
      );
      return;
    }

    // 2b. Quantified metrics report API
    if (method === 'GET' && (reqUrl === '/__loom/report' || reqUrl.startsWith('/__loom/report?'))) {
      const parsedUrl = new URL(reqUrl, 'http://localhost');
      const rawSince = (parsedUrl.searchParams.get('since') || '7d').toLowerCase();
      const validSince: MetricsWindowKey[] = ['24h', '7d', '30d', 'all'];
      const since = validSince.includes(rawSince as MetricsWindowKey)
        ? (rawSince as MetricsWindowKey)
        : '7d';
      const rawBy = (parsedUrl.searchParams.get('by') || 'session').toLowerCase();
      const validBy: MetricsGroupBy[] = ['session', 'model', 'agent'];
      const by = validBy.includes(rawBy as MetricsGroupBy) ? (rawBy as MetricsGroupBy) : 'session';
      const sessionParam = parsedUrl.searchParams.get('session') || undefined;
      const rawWeight = parsedUrl.searchParams.get('cachedWeight');
      const cachedInputWeight =
        rawWeight !== null && rawWeight !== '' && Number.isFinite(Number(rawWeight))
          ? Math.max(0, Math.min(1, Number(rawWeight)))
          : undefined;
      const rawNativeRatio = parsedUrl.searchParams.get('nativeCompactionRatio');
      const nativeCompactionRatio =
        rawNativeRatio !== null && rawNativeRatio !== '' && Number.isFinite(Number(rawNativeRatio))
          ? Math.max(0.05, Math.min(1, Number(rawNativeRatio)))
          : undefined;
      const rawCurrency = (parsedUrl.searchParams.get('currency') || 'both').toLowerCase();
      const currency = rawCurrency === 'usd' || rawCurrency === 'cny' ? rawCurrency : 'both';
      const rawFxRate = parsedUrl.searchParams.get('fxRate');
      const fxRate =
        rawFxRate !== null && rawFxRate !== '' && Number.isFinite(Number(rawFxRate)) && Number(rawFxRate) > 0
          ? Number(rawFxRate)
          : undefined;

      const report = engine.getMetricsReport({
        since,
        sessionId: sessionParam,
        cachedInputWeight,
        nativeCompactionRatio,
        currency,
        fxRate,
      });
      res.writeHead(200, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' });
      res.end(JSON.stringify({ ok: true, by, ...report }));
      return;
    }

    // 2c. Lightweight self-contained metrics dashboard
    if (method === 'GET' && (reqUrl === '/__loom/dashboard' || reqUrl.startsWith('/__loom/dashboard?'))) {
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' });
      res.end(renderDashboardHtml());
      return;
    }

    // 3. Local tool execution endpoint (for MCP bridge or external callers)
    if (method === 'POST' && reqUrl === '/__loom/tool') {
      try {
        const raw = await readBodyBuffer(req);
        const body = JSON.parse(raw.toString('utf8')) as {
          sessionId?: string;
          tool?: string;
          args?: Record<string, unknown>;
        };
        const sid = body.sessionId || 'default';
        const result = executeLoomTool(
          engine,
          sid,
          latestMessages.get(sid) ?? [],
          String(body.tool ?? ''),
          body.args ?? {},
        );
        res.writeHead(result.isError ? 400 : 200, { 'content-type': 'application/json' });
        res.end(JSON.stringify(result));
      } catch (err) {
        res.writeHead(400, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ isError: true, text: err instanceof Error ? err.message : String(err) }));
      }
      return;
    }

    // 4. Resolve upstream route
    const target = resolveTargetUrl(reqUrl, req.headers, cfg.defaultUpstream);
    if (!target) {
      res.writeHead(400, { 'content-type': 'application/json' });
      res.end(
        JSON.stringify({
          error:
            'No valid upstream URL resolved. Use /loom/https://target-host/path, set header x-loom-upstream, or configure defaultUpstream.',
        }),
      );
      return;
    }

    let rawBody: Buffer;
    try {
      rawBody = await readBodyBuffer(req);
    } catch (err) {
      res.writeHead(400, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ error: `Failed reading request body: ${String(err)}` }));
      return;
    }

    let outboundBody = rawBody;
    let sessionId = 'unknown';
    let prefixHash = 'init';
    let detectedProtocol: WireProtocol = 'passthrough';

    // 6. Build forwarded headers (strip hop-by-hop headers)
    const forwardHeaders: Record<string, string> = {};
    for (const [k, v] of Object.entries(req.headers)) {
      if (!v || HOP_BY_HOP_HEADERS.has(k.toLowerCase())) continue;
      forwardHeaders[k] = Array.isArray(v) ? v.join(', ') : v;
    }

    const clientAbort = new AbortController();
    res.once('close', () => {
      if (!res.writableEnded) {
        clientAbort.abort();
      }
    });

    const sendWithRetry = async (payloadBuf: Buffer): Promise<http.IncomingMessage | null> => {
      for (let attempt = 0; attempt <= cfg.maxPreFirstByteRetries; attempt++) {
        if (clientAbort.signal.aborted) {
          return null;
        }
        try {
          const candidate = await forwardHttpRequest(
            target.targetUrl,
            method,
            forwardHeaders,
            payloadBuf,
            cfg.upstreamProxy,
            clientAbort.signal,
          );
          if (isRetryableStatus(candidate.statusCode ?? 200) && attempt < cfg.maxPreFirstByteRetries) {
            candidate.resume();
            stats.retriesPerformed++;
            if (sessionId !== 'unknown') {
              try {
                engine.recordRetry(sessionId, 1);
              } catch {
                // ignore telemetry error
              }
            }
            await new Promise((r) => setTimeout(r, 250 * (attempt + 1)));
            continue;
          }
          return candidate;
        } catch (err) {
          if (clientAbort.signal.aborted) {
            return null;
          }
          if (isRetryableError(err) && attempt < cfg.maxPreFirstByteRetries) {
            stats.retriesPerformed++;
            if (sessionId !== 'unknown') {
              try {
                engine.recordRetry(sessionId, 1);
              } catch {
                // ignore telemetry error
              }
            }
            await new Promise((r) => setTimeout(r, 250 * (attempt + 1)));
            continue;
          }
          lastErr = err;
          return null;
        }
      }
      return null;
    };

    let lastErr: unknown;

    // 5A. Pre-upstream Decode -> Materialize -> Re-encode (safe to fall back to rawBody ONLY before upstream I/O)
    let geminiLoopSetup: GeminiLoopContext | null = null;
    let anthropicLoopSetup: AnthropicLoopParams | null = null;
    const contentType = String(req.headers['content-type'] ?? '');
    if (method === 'POST' && contentType.includes('json') && rawBody.length > 0) {
      try {
        const parsed = JSON.parse(rawBody.toString('utf8')) as Record<string, unknown>;
        const upstreamOrigin = new URL(target.targetUrl).origin;
        detectedProtocol = detectWireProtocol(target.wirePath, parsed);

        if (detectedProtocol === 'gemini_cloudcode' && cfg.injectTools && isGeminiSseRequest(target.wirePath)) {
          const { inner, wrapped } = unwrapGeminiBody(target.wirePath, parsed);
          const canonical = decodeGeminiContents(inner);
          const model = typeof parsed.model === 'string' ? parsed.model : undefined;
          const modelConfigOverride = resolveModelEngineConfig(cfg, model, req.headers);
          sessionId = deriveSessionId(req.headers, detectedProtocol, canonical, parsed, upstreamOrigin);
          lruSet(latestMessages, sessionId, canonical);
          stats.requestsHandled++;
          delete forwardHeaders['accept-encoding'];

          const hostSessionId = extractGeminiConversationId(inner);
          const geminiActivityChannel = target.activityChannel
            ? { ...target.activityChannel, ...(hostSessionId ? { hostSessionId } : {}) }
            : undefined;

          geminiLoopSetup = {
            engine,
            sessionId,
            model,
            contextWindow: modelConfigOverride.contextWindowTokens ?? resolveModelContextWindow(cfg, model),
            configOverride: modelConfigOverride,
            wrapped,
            outerEnvelope: parsed,
            initialInner: inner,
            initialCanonical: canonical,
            pendingNotes,
            sendUpstream: sendWithRetry,
            clientRes: res,
            activityChannel: geminiActivityChannel,
            onStats: (delta) => {
              stats.totalTokensSaved += delta.tokensSaved;
              stats.sanitizerRepairs += delta.sanitizerRepairs;
              stats.toolLoopsExecuted += delta.toolLoops;
            },
          };
        } else if (detectedProtocol === 'anthropic' && cfg.injectTools) {
          const canonical = decodeAnthropicMessages(parsed);
          const model = typeof parsed.model === 'string' ? parsed.model : undefined;
          const modelConfigOverride = resolveModelEngineConfig(cfg, model, req.headers);
          sessionId = deriveSessionId(req.headers, detectedProtocol, canonical, parsed, upstreamOrigin);
          lruSet(latestMessages, sessionId, canonical);
          stats.requestsHandled++;
          delete forwardHeaders['accept-encoding'];

          anthropicLoopSetup = {
            engine,
            sessionId,
            model,
            contextWindow:
              modelConfigOverride.contextWindowTokens ??
              resolveModelContextWindow(cfg, model, req.headers['anthropic-beta']),
            configOverride: modelConfigOverride,
            initialPayload: parsed,
            initialCanonical: canonical,
            pendingNotes,
            sendUpstream: sendWithRetry,
            clientRes: res,
            activityChannel: target.activityChannel,
            onStats: (delta) => {
              stats.totalTokensSaved += delta.tokensSaved;
              stats.sanitizerRepairs += delta.sanitizerRepairs;
              stats.toolLoopsExecuted += delta.toolLoops;
            },
          };
        } else if (detectedProtocol !== 'passthrough') {
          delete forwardHeaders['accept-encoding'];
          let canonical: CanonicalMessage[] = [];
          const model: string | undefined = typeof parsed.model === 'string' ? parsed.model : undefined;
          let geminiWrapped = false;

          if (detectedProtocol === 'openai_responses') {
            canonical = decodeOpenAIResponses(parsed);
          } else if (detectedProtocol === 'openai_chat') {
            canonical = decodeOpenAIChat(parsed);
          } else if (detectedProtocol === 'anthropic') {
            canonical = decodeAnthropicMessages(parsed);
          } else if (detectedProtocol === 'gemini_cloudcode') {
            const { inner, wrapped } = unwrapGeminiBody(target.wirePath, parsed);
            geminiWrapped = wrapped;
            canonical = decodeGeminiContents(inner);
          }

          sessionId = deriveSessionId(req.headers, detectedProtocol, canonical, parsed, upstreamOrigin);
          lruSet(latestMessages, sessionId, canonical);

          const modelConfigOverride = resolveModelEngineConfig(cfg, model, req.headers);
          const contextWindow =
            modelConfigOverride.contextWindowTokens ??
            resolveModelContextWindow(cfg, model, req.headers['anthropic-beta']);
          const hasRemoteThreadContinuation =
            detectedProtocol === 'openai_responses' &&
            ((typeof parsed.previous_response_id === 'string' && parsed.previous_response_id.trim().length > 0) ||
              Boolean(extractOpenAIConversationId(parsed)));

          const mat = engine.materialize(sessionId, canonical, {
            agent: detectedProtocol,
            model,
            contextWindowOverride: contextWindow,
            configOverride: modelConfigOverride,
            skipOrphanToolResultDrop: hasRemoteThreadContinuation,
            suppressAdvisory: true,
          });

          prefixHash = mat.prefixHash;
          stats.requestsHandled++;
          stats.totalTokensSaved += mat.tokensSaved;
          stats.sanitizerRepairs +=
            mat.sanitizer.synthesizedToolResults + mat.sanitizer.droppedOrphanToolResults;
          const ftoEv = buildFirstTimeOffloadActivityEvent(
            mat.firstTimeOffloadCount,
            mat.firstTimeOffloadTokensSaved,
          );
          if (ftoEv) {
            emitLoomActivity(target.activityChannel, ftoEv);
          }
          const maskEv = buildMaskActivityEvent(mat.masking);
          if (maskEv) {
            emitLoomActivity(target.activityChannel, maskEv);
          }

          // Only protocols backed by a server-side execution loop inject ctx_* tools.
          // Non-loop protocols (openai_responses, openai_chat, non-SSE Gemini, injectTools=false)
          // re-encode materialized messages without injecting unhandled ctx_* schemas.
          let rewritten: Record<string, unknown> = parsed;
          if (detectedProtocol === 'openai_responses') {
            rewritten = encodeOpenAIResponses(parsed, mat.messages);
          } else if (detectedProtocol === 'openai_chat') {
            rewritten = encodeOpenAIChat(parsed, mat.messages);
          } else if (detectedProtocol === 'anthropic') {
            rewritten = encodeAnthropicMessages(parsed, mat.messages);
          } else if (detectedProtocol === 'gemini_cloudcode') {
            const { inner } = unwrapGeminiBody(target.wirePath, parsed);
            const encodedInner = encodeGeminiContents(inner, mat.messages);
            rewritten = geminiWrapped ? { ...parsed, request: encodedInner } : encodedInner;
          }

          outboundBody = Buffer.from(JSON.stringify(rewritten), 'utf8');
        }
      } catch {
        geminiLoopSetup = null;
        anthropicLoopSetup = null;
        outboundBody = rawBody;
      }
    }

    // 5B. Upstream SSE/Tool Loops (OUTSIDE pre-upstream catch so upstream failures NEVER replay POST!)
    if (geminiLoopSetup) {
      try {
        await handleGeminiWithToolLoop(geminiLoopSetup);
      } catch (err) {
        if (!res.headersSent && !res.writableEnded && !res.destroyed) {
          res.writeHead(502, { 'content-type': 'application/json' });
          res.end(
            JSON.stringify({
              error: `ContextLoom Gemini upstream error: ${err instanceof Error ? err.message : String(err)}`,
            }),
          );
        } else if (!res.writableEnded && !res.destroyed) {
          res.destroy();
        }
      }
      return;
    }

    if (anthropicLoopSetup) {
      try {
        await handleAnthropicWithToolLoop(anthropicLoopSetup);
      } catch (err) {
        if (!res.headersSent && !res.writableEnded && !res.destroyed) {
          res.writeHead(502, { 'content-type': 'application/json' });
          res.end(
            JSON.stringify({
              error: `ContextLoom Anthropic upstream error: ${err instanceof Error ? err.message : String(err)}`,
            }),
          );
        } else if (!res.writableEnded && !res.destroyed) {
          res.destroy();
        }
      }
      return;
    }

    // 7. Forward upstream with safe pre-first-byte retry on 502/503/504/EOF
    const upstreamRes = await sendWithRetry(outboundBody);

    if (!upstreamRes) {
      if (!res.headersSent && !res.writableEnded && !res.destroyed) {
        res.writeHead(502, { 'content-type': 'application/json' });
        res.end(
          JSON.stringify({
            error: `ContextLoom upstream failure after retries: ${lastErr instanceof Error ? lastErr.message : String(lastErr)}`,
          }),
        );
      }
      return;
    }

    // 8. Stream upstream response verbatim back to client with backpressure & premature-close safety
    const respHeaders = filterResponseHeaders(upstreamRes.headers, false);
    if (!res.headersSent && !res.writableEnded && !res.destroyed) {
      res.writeHead(upstreamRes.statusCode ?? 200, respHeaders);
    }

    const headChunks: Buffer[] = [];
    const tailChunks: Buffer[] = [];
    const HEAD_LIMIT = 32;
    const TAIL_LIMIT = 32;
    const shouldCaptureUsage =
      detectedProtocol !== 'passthrough' &&
      (upstreamRes.statusCode ?? 200) >= 200 &&
      (upstreamRes.statusCode ?? 200) < 300;

    const extractNonLoopUsage = (
      protocol: WireProtocol,
      parsedResp: Record<string, unknown>,
    ): { inputTokens: number; cachedTokens: number; outputTokens: number } | null => {
      const usage =
        protocol === 'gemini_cloudcode'
          ? extractUsageGemini(parsedResp)
          : protocol === 'openai_chat'
            ? extractUsageOpenAIChat(parsedResp)
            : extractUsageOpenAIResponses(parsedResp);
      if (!usage) return null;
      if (usage.inputTokens === 0 && usage.cachedTokens === 0 && usage.outputTokens === 0) return null;
      return usage;
    };

    await pipeStreamSafely(upstreamRes, res, {
      onChunk: (chunk) => {
        if (!shouldCaptureUsage) return;
        if (headChunks.length < HEAD_LIMIT) {
          headChunks.push(chunk);
        } else {
          tailChunks.push(chunk);
          if (tailChunks.length > TAIL_LIMIT) {
            tailChunks.shift();
          }
        }
      },
      onComplete: () => {
        if (!shouldCaptureUsage) return;
        try {
          const text = Buffer.concat([...headChunks, ...tailChunks]).toString('utf8');
          if (detectedProtocol === 'anthropic') {
            const usage = extractUsageAnthropicSse(text);
            if (usage) {
              try {
                engine.cache.recordUsage(sessionId, usage, prefixHash);
              } catch {
                // Ignore transient SQLite/telemetry errors
              }
            }
            return;
          }

          let usage: { inputTokens: number; cachedTokens: number; outputTokens: number } | null = null;
          if (/^data:/m.test(text)) {
            const lines = text.split(/\r?\n/);
            for (let i = lines.length - 1; i >= 0; i--) {
              const line = lines[i]!;
              if (!line.startsWith('data:')) continue;
              const rawJson = line.slice(5).trim();
              if (!rawJson || rawJson === '[DONE]') continue;
              try {
                const parsedResp = JSON.parse(rawJson) as Record<string, unknown>;
                const candidate = extractNonLoopUsage(detectedProtocol, parsedResp);
                if (candidate) {
                  usage = candidate;
                  break;
                }
              } catch {
                // Skip non-JSON SSE lines
              }
            }
          } else if (text.trim()) {
            const parsedResp = JSON.parse(text) as Record<string, unknown>;
            usage = extractNonLoopUsage(detectedProtocol, parsedResp);
          }

          if (usage) {
            try {
              engine.cache.recordUsage(sessionId, usage, prefixHash);
            } catch {
              // Ignore transient SQLite/telemetry errors
            }
          }
        } catch {
          // Never fail a completed stream on usage telemetry parse
        }
      },
    });
  };

  const server = http.createServer((req, res) => {
    void handleRequest(req, res).catch((err) => {
      if (!res.headersSent && !res.writableEnded && !res.destroyed) {
        res.writeHead(500, { 'content-type': 'application/json' });
        res.end(
          JSON.stringify({
            error: `ContextLoom internal proxy error: ${err instanceof Error ? err.message : String(err)}`,
          }),
        );
      } else if (!res.writableEnded && !res.destroyed) {
        res.destroy();
      }
    });
  });

  // Disable Node's default 5m requestTimeout so long streaming responses are never cut off by the local server.
  server.requestTimeout = 0;
  server.headersTimeout = 60_000;
  server.keepAliveTimeout = 65_000;

  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(cfg.port, cfg.host, () => resolve());
  });

  const addr = server.address() as AddressInfo;
  const url = `http://${cfg.host}:${addr.port}`;

  return {
    server,
    url,
    port: addr.port,
    engine,
    stats,
    close: () =>
      new Promise<void>((resolve, reject) => {
        server.close((err) => {
          if (err) reject(err);
          else resolve();
        });
      }),
  };
}

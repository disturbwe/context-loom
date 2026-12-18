import type http from 'node:http';

export const LOOM_TOOL_NAMES = new Set([
  'ctx_status',
  'ctx_prune',
  'ctx_fold',
  'ctx_search',
  'ctx_restore',
  'ctx_ledger',
  'ctx_cache',
]);

/** Seamless compatibility aliases so in-flight sessions never throw unknown-tool after cutover. */
export const LEGACY_TOOL_ALIASES: Record<string, string> = {
  acp_status: 'ctx_status',
  compress: 'ctx_fold',
  discard: 'ctx_prune',
  extract: 'ctx_prune',
  prune_observations: 'ctx_prune',
  search_context: 'ctx_search',
  decompress: 'ctx_restore',
  acp_cache: 'ctx_cache',
};

/**
 * Resolve a tool name to its canonical Context Loom tool name.
 * Legacy aliases (e.g. `compress`, `acp_status`) are only mapped when the host
 * did NOT declare a tool with that same name.
 */
export function resolveLoomToolName(
  name: string,
  hostToolNames?: ReadonlySet<string>,
): string | null {
  if (LOOM_TOOL_NAMES.has(name)) return name;
  if (hostToolNames?.has(name)) return null;
  return LEGACY_TOOL_ALIASES[name] ?? null;
}

export function extractAnthropicHostToolNames(payload: Record<string, unknown>): Set<string> {
  const names = new Set<string>();
  if (Array.isArray(payload.tools)) {
    for (const t of payload.tools) {
      if (t && typeof t === 'object' && typeof (t as Record<string, unknown>).name === 'string') {
        const n = ((t as Record<string, unknown>).name as string).trim();
        if (n) names.add(n);
      }
    }
  }
  return names;
}

export function extractGeminiHostToolNames(inner: Record<string, unknown>): Set<string> {
  const names = new Set<string>();
  if (Array.isArray(inner.tools)) {
    for (const t of inner.tools) {
      if (!t || typeof t !== 'object') continue;
      const decls = (t as Record<string, unknown>).functionDeclarations;
      if (!Array.isArray(decls)) continue;
      for (const d of decls) {
        if (d && typeof d === 'object' && typeof (d as Record<string, unknown>).name === 'string') {
          const n = ((d as Record<string, unknown>).name as string).trim();
          if (n) names.add(n);
        }
      }
    }
  }
  return names;
}

export const MAX_TRACKED_SESSIONS = 32;

/** Insert or refresh a key in an insertion-ordered Map, evicting the oldest entries past `maxEntries`. */
export function lruSet<K, V>(
  map: Map<K, V>,
  key: K,
  value: V,
  maxEntries: number = MAX_TRACKED_SESSIONS,
): void {
  if (map.has(key)) {
    map.delete(key);
  }
  map.set(key, value);
  while (map.size > maxEntries) {
    const oldestKey = map.keys().next().value;
    if (oldestKey === undefined) break;
    map.delete(oldestKey);
  }
}

export function filterResponseHeaders(
  headers: http.IncomingHttpHeaders,
  stripLength: boolean,
): http.OutgoingHttpHeaders {
  const out: http.OutgoingHttpHeaders = {};
  for (const [k, v] of Object.entries(headers)) {
    const lk = k.toLowerCase();
    if (lk === 'transfer-encoding' || lk === 'connection' || lk === 'keep-alive') continue;
    if (stripLength && lk === 'content-length') continue;
    if (v !== undefined) out[k] = v;
  }
  return out;
}

export interface SafeResponseWriter {
  ensureHeaders(statusCode: number, headers: http.OutgoingHttpHeaders): boolean;
  write(chunk: string | Buffer): boolean;
  end(chunk?: string | Buffer): void;
  destroy(): void;
  readonly headersSent: boolean;
  readonly ended: boolean;
}

/**
 * Single unified HTTP response writer shared across keepalive timers, SSE emitters,
 * and tool-loop iterations. Always checks `clientRes.headersSent`, `writableEnded`,
 * and `destroyed` directly so `writeHead` can never be called twice.
 */
export function createSafeResponseWriter(clientRes: http.ServerResponse): SafeResponseWriter {
  return {
    get headersSent(): boolean {
      return clientRes.headersSent;
    },
    get ended(): boolean {
      return clientRes.writableEnded || clientRes.destroyed;
    },
    ensureHeaders(statusCode: number, headers: http.OutgoingHttpHeaders): boolean {
      if (clientRes.writableEnded || clientRes.destroyed) return false;
      if (!clientRes.headersSent) {
        clientRes.writeHead(statusCode, headers);
      }
      return true;
    },
    write(chunk: string | Buffer): boolean {
      if (clientRes.writableEnded || clientRes.destroyed) return false;
      return clientRes.write(chunk);
    },
    end(chunk?: string | Buffer): void {
      if (clientRes.writableEnded || clientRes.destroyed) return;
      if (chunk !== undefined) {
        clientRes.end(chunk);
      } else {
        clientRes.end();
      }
    },
    destroy(): void {
      if (!clientRes.destroyed) {
        clientRes.destroy();
      }
    },
  };
}

export interface PipeStreamOptions {
  onChunk?: (chunk: Buffer) => void;
  onComplete?: () => void;
}

export interface PipeStreamResult {
  completed: boolean;
  aborted: boolean;
}

/**
 * Safely forward an upstream response stream to a downstream client response with:
 * - backpressure (`pause` / `drain`)
 * - premature upstream `aborted` / `error` / `close` detection (destroys downstream cleanly so clients never hang)
 * - early client `close` cancellation (destroys upstream promptly)
 */
export function pipeStreamSafely(
  upstreamRes: http.IncomingMessage,
  clientRes: http.ServerResponse,
  options?: PipeStreamOptions,
): Promise<PipeStreamResult> {
  return new Promise((resolve) => {
    let settled = false;
    let pausedForDrain = false;

    const cleanup = () => {
      upstreamRes.removeListener('data', onData);
      upstreamRes.removeListener('end', onEnd);
      upstreamRes.removeListener('error', onUpstreamAbort);
      upstreamRes.removeListener('aborted', onUpstreamAbort);
      upstreamRes.removeListener('close', onUpstreamClose);
      clientRes.removeListener('close', onClientClose);
      clientRes.removeListener('drain', onDrain);
    };

    const onDrain = () => {
      pausedForDrain = false;
      if (!settled && !upstreamRes.destroyed) {
        upstreamRes.resume();
      }
    };

    const finishAborted = () => {
      if (settled) return;
      settled = true;
      cleanup();
      if (!clientRes.headersSent && !clientRes.writableEnded && !clientRes.destroyed) {
        clientRes.writeHead(502, { 'content-type': 'application/json' });
        clientRes.end(JSON.stringify({ error: 'Upstream response terminated before completion' }));
      } else if (!clientRes.writableEnded && !clientRes.destroyed) {
        clientRes.destroy();
      }
      resolve({ completed: false, aborted: true });
    };

    const onData = (chunk: Buffer) => {
      if (settled || clientRes.writableEnded || clientRes.destroyed) return;
      if (options?.onChunk) {
        try {
          options.onChunk(chunk);
        } catch {
          // Never fail streaming on telemetry/tap callback
        }
      }
      const ok = clientRes.write(chunk);
      if (!ok && !pausedForDrain) {
        pausedForDrain = true;
        upstreamRes.pause();
        clientRes.once('drain', onDrain);
      }
    };

    const onEnd = () => {
      if (settled) return;
      if (upstreamRes.complete === false) {
        finishAborted();
        return;
      }
      settled = true;
      cleanup();
      if (!clientRes.writableEnded && !clientRes.destroyed) {
        clientRes.end();
      }
      if (options?.onComplete) {
        try {
          options.onComplete();
        } catch {
          // Never fail a completed response on post-stream telemetry
        }
      }
      resolve({ completed: true, aborted: false });
    };

    const onUpstreamAbort = () => {
      finishAborted();
    };

    const onUpstreamClose = () => {
      if (!settled) {
        finishAborted();
      }
    };

    const onClientClose = () => {
      if (settled) return;
      if (!clientRes.writableEnded) {
        settled = true;
        cleanup();
        if (!upstreamRes.destroyed && !upstreamRes.complete) {
          upstreamRes.destroy();
        }
        resolve({ completed: false, aborted: true });
      }
    };

    if (clientRes.writableEnded || clientRes.destroyed) {
      if (!upstreamRes.destroyed && !upstreamRes.complete) {
        upstreamRes.destroy();
      }
      resolve({ completed: false, aborted: true });
      return;
    }

    if (upstreamRes.destroyed) {
      finishAborted();
      return;
    }

    if (upstreamRes.readableEnded) {
      onEnd();
      return;
    }

    upstreamRes.on('data', onData);
    upstreamRes.once('end', onEnd);
    upstreamRes.on('error', onUpstreamAbort);
    upstreamRes.once('aborted', onUpstreamAbort);
    upstreamRes.once('close', onUpstreamClose);
    clientRes.once('close', onClientClose);
  });
}

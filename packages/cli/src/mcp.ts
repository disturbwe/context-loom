import readline from 'node:readline';
import {
  ContextLoomEngine,
  createLoomStore,
  executeLoomTool,
  getLoomToolSchemas,
  type LoomStore,
} from '@context-loom/core';
import { loadProxyConfig } from '@context-loom/proxy';

interface JsonRpcRequest {
  jsonrpc?: string;
  id?: string | number | null;
  method?: unknown;
  params?: unknown;
}

export interface McpServerOptions {
  dataDir?: string;
  defaultSessionId?: string;
  store?: LoomStore;
  input?: NodeJS.ReadableStream;
  output?: NodeJS.WritableStream;
}

/**
 * Zero-dependency MCP (Model Context Protocol) stdio server exposing all 6 Context Loom tools
 * for Claude Code, Codex, Antigravity, Cursor, OpenCode, and ZCode.
 */
export async function runMcpStdioServer(options?: McpServerOptions): Promise<void> {
  const config = loadProxyConfig();
  const resolvedDataDir = options?.dataDir?.trim() || config.dataDir;
  const store = options?.store ?? (await createLoomStore(resolvedDataDir));
  const ownsStore = !options?.store;
  const engine = new ContextLoomEngine(store, config.engine);
  const rawBoundSession =
    options?.defaultSessionId !== undefined
      ? options.defaultSessionId
      : (process.env.CONTEXT_LOOM_SESSION ?? '');
  const boundSessionId = rawBoundSession.trim();

  const input = options?.input ?? process.stdin;
  const output = options?.output ?? process.stdout;

  const send = (msg: Record<string, unknown>) => {
    try {
      if ('writableEnded' in output && output.writableEnded) return;
      if ('destroyed' in output && output.destroyed) return;
      output.write(`${JSON.stringify(msg)}\n`);
    } catch {
      // Ignore write failures (e.g. broken pipe) so the stdio server never crashes
    }
  };

  const handleRequest = async (req: JsonRpcRequest): Promise<void> => {
    if (req.id === undefined) {
      // Notification (e.g. notifications/initialized) — no reply expected
      return;
    }

    const method = typeof req.method === 'string' ? req.method : '';
    if (!method) {
      send({
        jsonrpc: '2.0',
        id: req.id,
        error: { code: -32600, message: 'Invalid Request: missing method' },
      });
      return;
    }

    if (method === 'initialize') {
      send({
        jsonrpc: '2.0',
        id: req.id,
        result: {
          protocolVersion: '2024-11-05',
          capabilities: { tools: {} },
          serverInfo: { name: 'context-loom', version: '0.1.0' },
        },
      });
      return;
    }

    if (method === 'tools/list') {
      const sessionDesc = boundSessionId
        ? 'Optional session ID (defaults to bound MCP session).'
        : 'Session ID to target (required unless MCP was started with --session or CONTEXT_LOOM_SESSION).';
      const tools = getLoomToolSchemas().map((s) => ({
        name: s.name,
        description: s.description,
        inputSchema: {
          ...s.parameters,
          properties: {
            ...s.parameters.properties,
            sessionId: { type: 'string', description: sessionDesc },
          },
        },
      }));
      send({ jsonrpc: '2.0', id: req.id, result: { tools } });
      return;
    }

    if (method === 'tools/call') {
      const rawParams = req.params;
      if (rawParams !== undefined && (!rawParams || typeof rawParams !== 'object' || Array.isArray(rawParams))) {
        send({
          jsonrpc: '2.0',
          id: req.id,
          error: { code: -32602, message: 'Invalid params: expected JSON object for tools/call' },
        });
        return;
      }

      const params = (rawParams as Record<string, unknown> | undefined) ?? {};
      const name = typeof params.name === 'string' ? params.name.trim() : '';
      if (!name) {
        send({
          jsonrpc: '2.0',
          id: req.id,
          result: {
            content: [{ type: 'text', text: 'Invalid tool call: missing tool name.' }],
            isError: true,
          },
        });
        return;
      }

      const rawArgs = params.arguments;
      if (rawArgs !== undefined && rawArgs !== null && (typeof rawArgs !== 'object' || Array.isArray(rawArgs))) {
        send({
          jsonrpc: '2.0',
          id: req.id,
          result: {
            content: [{ type: 'text', text: `Invalid arguments for "${name}": expected a JSON object.` }],
            isError: true,
          },
        });
        return;
      }
      const args = (rawArgs as Record<string, unknown> | undefined) ?? {};

      // Standalone MCP has no live conversation message history attached, so ctx_fold/ctx_prune cannot mutate [].
      if (name === 'ctx_fold' || name === 'ctx_prune') {
        send({
          jsonrpc: '2.0',
          id: req.id,
          result: {
            content: [
              {
                type: 'text',
                text:
                  `${name} is unavailable in standalone MCP mode because live conversation message history is not attached. ` +
                  `Use ${name} through an active Context Loom proxy (--inject-tools) or native Pi extension session with live messages; ` +
                  'standalone MCP supports ctx_search, ctx_restore, ctx_ledger, and ctx_cache directly against SQLite.',
              },
            ],
            isError: true,
          },
        });
        return;
      }

      const explicitSid =
        typeof args.sessionId === 'string' && args.sessionId.trim().length > 0 ? args.sessionId.trim() : '';
      const sid = explicitSid || boundSessionId;
      if (!sid) {
        send({
          jsonrpc: '2.0',
          id: req.id,
          result: {
            content: [
              {
                type: 'text',
                text:
                  'No Context Loom session is bound. Pass an explicit `sessionId` argument, start MCP with `--session <id>`, ' +
                  'or set `CONTEXT_LOOM_SESSION` (auto-guessing the latest session across windows is disabled to prevent session drift).',
              },
            ],
            isError: true,
          },
        });
        return;
      }

      try {
        const res = await Promise.resolve(executeLoomTool(engine, sid, [], name, args));
        let text = res.text;
        if (name === 'ctx_status' && !res.isError) {
          text +=
            '\n- Note: Standalone MCP mode has no live message history attached; active/raw token counts reflect only archived SQLite state (live spans and ctx_fold require the active proxy or Pi extension).';
        }
        send({
          jsonrpc: '2.0',
          id: req.id,
          result: {
            content: [{ type: 'text', text }],
            isError: Boolean(res.isError),
          },
        });
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        send({
          jsonrpc: '2.0',
          id: req.id,
          result: {
            content: [{ type: 'text', text: `Tool "${name}" failed: ${message}` }],
            isError: true,
          },
        });
      }
      return;
    }

    send({
      jsonrpc: '2.0',
      id: req.id,
      error: { code: -32601, message: `Method not found: ${method}` },
    });
  };

  const processLine = async (line: string): Promise<void> => {
    const trimmed = line.trim();
    if (!trimmed) return;
    let parsed: unknown;
    try {
      parsed = JSON.parse(trimmed);
    } catch {
      send({
        jsonrpc: '2.0',
        id: null,
        error: { code: -32700, message: 'Parse error: invalid JSON' },
      });
      return;
    }

    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      send({
        jsonrpc: '2.0',
        id: null,
        error: { code: -32600, message: 'Invalid Request: expected JSON object' },
      });
      return;
    }

    const req = parsed as JsonRpcRequest;
    try {
      await handleRequest(req);
    } catch (err) {
      if (req.id !== undefined) {
        const message = err instanceof Error ? err.message : String(err);
        send({
          jsonrpc: '2.0',
          id: req.id,
          error: { code: -32603, message: `Internal error: ${message}` },
        });
      }
    }
  };

  const rl = readline.createInterface({ input, crlfDelay: Infinity });
  let queue: Promise<void> = Promise.resolve();

  rl.on('line', (line) => {
    queue = queue.then(() => processLine(line));
  });

  rl.on('close', () => {
    void queue.finally(() => {
      if (ownsStore) {
        try {
          store.close();
        } catch {
          // Ignore close errors during shutdown
        }
      }
    });
  });
}

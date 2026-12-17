import readline from 'node:readline';
import {
  ContextLoomEngine,
  createLoomStore,
  executeLoomTool,
  getLoomToolSchemas,
} from '@context-loom/core';

interface JsonRpcRequest {
  jsonrpc: '2.0';
  id?: string | number | null;
  method: string;
  params?: Record<string, unknown>;
}

/**
 * Zero-dependency MCP (Model Context Protocol) stdio server exposing all 6 Context Loom tools
 * for Claude Code, Codex, Antigravity, Cursor, OpenCode, and ZCode.
 */
export async function runMcpStdioServer(options?: { dataDir?: string; defaultSessionId?: string }): Promise<void> {
  const store = await createLoomStore(options?.dataDir);
  const engine = new ContextLoomEngine(store);
  const defaultSessionId = options?.defaultSessionId || process.env.CONTEXT_LOOM_SESSION || 'mcp-default';

  const send = (msg: Record<string, unknown>) => {
    process.stdout.write(`${JSON.stringify(msg)}\n`);
  };

  const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });

  rl.on('line', (line) => {
    const trimmed = line.trim();
    if (!trimmed) return;
    let req: JsonRpcRequest;
    try {
      req = JSON.parse(trimmed) as JsonRpcRequest;
    } catch {
      return;
    }

    if (req.id === undefined) {
      // Notification (e.g. notifications/initialized) — no reply expected
      return;
    }

    if (req.method === 'initialize') {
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

    if (req.method === 'tools/list') {
      const tools = getLoomToolSchemas().map((s) => ({
        name: s.name,
        description: s.description,
        inputSchema: {
          ...s.parameters,
          properties: {
            ...s.parameters.properties,
            sessionId: { type: 'string', description: 'Optional session ID (defaults to active MCP session).' },
          },
        },
      }));
      send({ jsonrpc: '2.0', id: req.id, result: { tools } });
      return;
    }

    if (req.method === 'tools/call') {
      const params = req.params ?? {};
      const name = String(params.name ?? '');
      const args = (params.arguments as Record<string, unknown> | undefined) ?? {};
      const explicitSid = typeof args.sessionId === 'string' && args.sessionId.trim() ? args.sessionId.trim() : undefined;
      let sid = explicitSid ?? defaultSessionId;
      if (
        !explicitSid &&
        sid === 'mcp-default' &&
        store.listObservationMetas(sid).length === 0 &&
        store.listBlocks(sid).length === 0 &&
        store.listLedger(sid).length === 0 &&
        store.getCacheSummary(sid).totalRequests === 0
      ) {
        const recent = store.getLatestSessionId();
        if (recent) sid = recent;
      }
      const res = executeLoomTool(engine, sid, [], name, args);
      send({
        jsonrpc: '2.0',
        id: req.id,
        result: {
          content: [{ type: 'text', text: res.text }],
          isError: Boolean(res.isError),
        },
      });
      return;
    }

    send({
      jsonrpc: '2.0',
      id: req.id,
      error: { code: -32601, message: `Method not found: ${req.method}` },
    });
  });

  rl.on('close', () => {
    store.close();
  });
}

import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import { createLoomStore } from '@context-loom/core';
import { startLoomProxy } from '@context-loom/proxy';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { installClaudeSettings, parseServeOptions, runCli, validateHttpUrl } from '../src/cli.js';
import { runMcpStdioServer, type McpServerOptions } from '../src/mcp.js';
import { formatReplayReport, replaySessionFile } from '../src/replay.js';

const tempFiles: string[] = [];

afterEach(() => {
  while (tempFiles.length) fs.rmSync(tempFiles.pop()!, { recursive: true, force: true });
});

async function createMcpTestHarness(options: Omit<McpServerOptions, 'input' | 'output'>) {
  const input = new PassThrough();
  const output = new PassThrough();
  const responses: Record<string, unknown>[] = [];
  let buffer = '';
  const waiters: Array<() => void> = [];

  output.on('data', (chunk: Buffer | string) => {
    buffer += chunk.toString();
    let idx = buffer.indexOf('\n');
    while (idx !== -1) {
      const line = buffer.slice(0, idx).trim();
      buffer = buffer.slice(idx + 1);
      if (line) {
        responses.push(JSON.parse(line) as Record<string, unknown>);
        while (waiters.length) waiters.shift()!();
      }
      idx = buffer.indexOf('\n');
    }
  });

  await runMcpStdioServer({ ...options, input, output });

  const sendRaw = async (rawLine: string, expectedCount?: number): Promise<Record<string, unknown>> => {
    const target = expectedCount ?? responses.length + 1;
    input.write(`${rawLine}\n`);
    while (responses.length < target) {
      await new Promise<void>((resolve) => waiters.push(resolve));
    }
    return responses[target - 1]!;
  };

  const sendRpc = (payload: Record<string, unknown>) => sendRaw(JSON.stringify(payload));

  const close = async () => {
    input.end();
    await new Promise((resolve) => setTimeout(resolve, 25));
  };

  return { sendRaw, sendRpc, responses, close };
}

describe('CLI Replay Harness', () => {
  it('replays a Pi JSONL session with platform envelopes and orphan calls cleanly', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'loom-cli-test-'));
    tempFiles.push(dir);
    const jsonlPath = path.join(dir, 'sample.jsonl');

    const bigLog = Array.from({ length: 160 }, (_, i) => `row_${i}: pricing check ok on order_${i}`).join('\n');
    const entries = [
      { type: 'session', version: 3, id: 's1', timestamp: '2026-12-17T00:00:00Z' },
      {
        type: 'message',
        message: { role: 'user', content: [{ type: 'text', text: 'Fix checkout discount bug' }] },
      },
      {
        type: 'message',
        message: {
          role: 'assistant',
          content: [{ type: 'toolCall', id: 'c1', name: 'bash', arguments: { command: 'npm test' } }],
        },
      },
      {
        type: 'message',
        message: {
          role: 'toolResult',
          toolCallId: 'c1',
          toolName: 'bash',
          content: [{ type: 'text', text: bigLog }],
          isError: false,
        },
      },
      {
        type: 'message',
        message: {
          role: 'user',
          content: [
            {
              type: 'text',
              text: '──── From: STRUCTWORKER_1 (worker_done) ────\nSubject: Done\n[Agent mail. Status never wakes...]',
            },
          ],
        },
      },
      {
        type: 'message',
        message: {
          role: 'assistant',
          content: [{ type: 'toolCall', id: 'c_orphan', name: 'read', arguments: {} }],
        },
      },
      {
        type: 'message',
        message: { role: 'user', content: [{ type: 'text', text: 'Continue after 502' }] },
      },
    ];

    fs.writeFileSync(jsonlPath, entries.map((e) => JSON.stringify(e)).join('\n'), 'utf8');

    const stats = await replaySessionFile(jsonlPath, {
      keepRecentTurns: 1,
      keepRecentToolResults: 0,
      minMaskObservationTokens: 100,
      epochMinSavingsTokens: 500,
    });

    expect(stats.platformEnvelopes).toBe(1);
    expect(stats.humanIntents).toBe(2);
    expect(stats.orphanToolCallsRepaired).toBe(1);
    expect(stats.evidenceBudgetErrors).toBe(0);
    expect(stats.materializedFinalTokens).toBeLessThan(stats.rawFinalTokens);

    const report = formatReplayReport(stats);
    expect(report).toContain('evidence_budget_errors=0');
    expect(report).toContain('orphan_calls_repaired=1');
  });

  it('installs Claude Code ANTHROPIC_BASE_URL safely without touching existing hooks or env keys', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'loom-claude-install-'));
    tempFiles.push(dir);
    const settingsPath = path.join(dir, 'settings.json');
    const original = {
      hooks: { PreToolUse: [{ matcher: 'Bash', hooks: [] }] },
      permissions: { allow: ['Read'] },
      env: { CUSTOM_KEY: 'keep-me' },
    };
    fs.writeFileSync(settingsPath, JSON.stringify(original, null, 2), 'utf8');

    // Dry-run leaves disk untouched
    const dry = installClaudeSettings({
      apply: false,
      port: 18890,
      upstream: 'https://api.anthropic.com/',
      settingsPath,
    });
    expect(dry.written).toBe(false);
    expect(dry.baseUrl).toBe('http://127.0.0.1:18890/loom/https://api.anthropic.com');
    expect(JSON.parse(fs.readFileSync(settingsPath, 'utf8'))).toEqual(original);

    // --apply merges ANTHROPIC_BASE_URL cleanly while preserving hooks, permissions, and CUSTOM_KEY
    const applied = installClaudeSettings({
      apply: true,
      port: 18890,
      upstream: 'https://api.anthropic.com',
      settingsPath,
    });
    expect(applied.written).toBe(true);
    const saved = JSON.parse(fs.readFileSync(settingsPath, 'utf8')) as Record<string, unknown>;
    expect(saved.hooks).toEqual(original.hooks);
    expect(saved.permissions).toEqual(original.permissions);
    expect(saved.env).toEqual({
      CUSTOM_KEY: 'keep-me',
      ANTHROPIC_BASE_URL: 'http://127.0.0.1:18890/loom/https://api.anthropic.com',
    });
  });
});

describe('MCP Server Hardening', () => {
  it('catches synchronous tool errors (e.g. EISDIR on ctx_restore) and returns error with original id without crashing', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'loom-mcp-err-'));
    tempFiles.push(dir);
    const existingSubdir = path.join(dir, 'already-a-directory');
    fs.mkdirSync(existingSubdir, { recursive: true });

    const seedStore = await createLoomStore(dir);
    seedStore.saveObservation({
      obsId: 'obs_eisdir01',
      sessionId: 'sess-err',
      msgSeq: 1,
      toolName: 'bash',
      callId: 'call_eisdir01',
      summaryLine: 'bash[OK, 1L]',
      contentText: 'hello world from observation',
      originalTokens: 10,
      stubTokens: 5,
      createdAt: Date.now(),
    });
    seedStore.close();

    const harness = await createMcpTestHarness({ dataDir: dir, defaultSessionId: 'sess-err' });
    try {
      // Trigger EISDIR by passing an existing directory path to ctx_restore's toFile
      const errResp = await harness.sendRpc({
        jsonrpc: '2.0',
        id: 42,
        method: 'tools/call',
        params: {
          name: 'ctx_restore',
          arguments: { id: 'obs_eisdir01', toFile: existingSubdir },
        },
      });
      expect(errResp.id).toBe(42);
      const errResult = errResp.result as { isError: boolean; content: Array<{ text: string }> };
      expect(errResult.isError).toBe(true);
      expect(errResult.content[0]!.text).toMatch(/EISDIR|failed|directory/i);

      // Invalid params shape also returns JSON-RPC error with original id
      const badParamsResp = await harness.sendRpc({
        jsonrpc: '2.0',
        id: 43,
        method: 'tools/call',
        params: 'not-an-object',
      });
      expect(badParamsResp.id).toBe(43);
      expect((badParamsResp.error as { code: number }).code).toBe(-32602);

      // Malformed JSON and non-object JSON never crash the stdio loop
      const parseErr = await harness.sendRaw('{broken-json');
      expect((parseErr.error as { code: number }).code).toBe(-32700);
      const nullReq = await harness.sendRaw('null');
      expect((nullReq.error as { code: number }).code).toBe(-32600);

      // Server is still alive and serves subsequent requests normally
      const okResp = await harness.sendRpc({
        jsonrpc: '2.0',
        id: 44,
        method: 'tools/call',
        params: { name: 'ctx_cache', arguments: {} },
      });
      expect(okResp.id).toBe(44);
      const okResult = okResp.result as { isError: boolean; content: Array<{ text: string }> };
      expect(okResult.isError).toBe(false);
      expect(okResult.content[0]!.text).toContain('Prompt Cache Ledger');
    } finally {
      await harness.close();
    }

    // Explicitly verify MCP try/catch catches unexpected thrown store errors (e.g. SQLITE_BUSY)
    const liveStore = await createLoomStore(dir);
    const throwingStore = Object.assign(Object.create(Object.getPrototypeOf(liveStore)), liveStore, {
      getCacheSummary() {
        throw new Error('SQLITE_BUSY: database is locked');
      },
    });
    const busyHarness = await createMcpTestHarness({ store: throwingStore, defaultSessionId: 'sess-err' });
    try {
      const busyResp = await busyHarness.sendRpc({
        jsonrpc: '2.0',
        id: 99,
        method: 'tools/call',
        params: { name: 'ctx_cache', arguments: {} },
      });
      expect(busyResp.id).toBe(99);
      const busyResult = busyResp.result as { isError: boolean; content: Array<{ text: string }> };
      expect(busyResult.isError).toBe(true);
      expect(busyResult.content[0]!.text).toContain('SQLITE_BUSY');

      // Server remains responsive on subsequent requests after catching the thrown error
      const listResp = await busyHarness.sendRpc({
        jsonrpc: '2.0',
        id: 100,
        method: 'tools/list',
      });
      expect(listResp.id).toBe(100);
      expect(Array.isArray((listResp.result as { tools: unknown[] }).tools)).toBe(true);
    } finally {
      await busyHarness.close();
      liveStore.close();
    }
  });

  it('prevents cross-window session drift when unbound, supports explicit sessionId, and explains ctx_fold limitation', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'loom-mcp-session-'));
    tempFiles.push(dir);

    const seedStore = await createLoomStore(dir);
    seedStore.upsertLedger({
      id: 'led_win_a',
      sessionId: 'window-A',
      kind: 'objective',
      status: 'open',
      text: 'Objective exclusive to window A',
      updatedAt: Date.now() - 1000,
    });
    seedStore.upsertLedger({
      id: 'led_win_b',
      sessionId: 'window-B',
      kind: 'objective',
      status: 'open',
      text: 'Objective exclusive to window B',
      updatedAt: Date.now(),
    });
    seedStore.close();

    const prevEnvSession = process.env.CONTEXT_LOOM_SESSION;
    delete process.env.CONTEXT_LOOM_SESSION;
    const harness = await createMcpTestHarness({ dataDir: dir });
    try {
      // Unbound MCP must NOT silently guess window-B via getLatestSessionId()
      const unboundResp = await harness.sendRpc({
        jsonrpc: '2.0',
        id: 10,
        method: 'tools/call',
        params: { name: 'ctx_ledger', arguments: { action: 'list' } },
      });
      expect(unboundResp.id).toBe(10);
      const unboundResult = unboundResp.result as { isError: boolean; content: Array<{ text: string }> };
      expect(unboundResult.isError).toBe(true);
      expect(unboundResult.content[0]!.text).toContain('sessionId');
      expect(unboundResult.content[0]!.text).toContain('CONTEXT_LOOM_SESSION');
      expect(unboundResult.content[0]!.text).not.toContain('window B');

      // Explicit sessionId targets window-A accurately
      const winAResp = await harness.sendRpc({
        jsonrpc: '2.0',
        id: 11,
        method: 'tools/call',
        params: { name: 'ctx_ledger', arguments: { action: 'list', sessionId: 'window-A' } },
      });
      const winAResult = winAResp.result as { isError: boolean; content: Array<{ text: string }> };
      expect(winAResult.isError).toBe(false);
      expect(winAResult.content[0]!.text).toContain('Objective exclusive to window A');
      expect(winAResult.content[0]!.text).not.toContain('window B');

      // Standalone MCP ctx_fold returns a clear isError explanation about live message history
      const foldResp = await harness.sendRpc({
        jsonrpc: '2.0',
        id: 12,
        method: 'tools/call',
        params: {
          name: 'ctx_fold',
          arguments: { sessionId: 'window-A', content: '0-2 Setup\nDone' },
        },
      });
      expect(foldResp.id).toBe(12);
      const foldResult = foldResp.result as { isError: boolean; content: Array<{ text: string }> };
      expect(foldResult.isError).toBe(true);
      expect(foldResult.content[0]!.text).toMatch(/live.*message/i);
      expect(foldResult.content[0]!.text).toContain('ctx_search');
      expect(foldResult.content[0]!.text).toContain('ctx_restore');
    } finally {
      await harness.close();
      if (prevEnvSession === undefined) delete process.env.CONTEXT_LOOM_SESSION;
      else process.env.CONTEXT_LOOM_SESSION = prevEnvSession;
    }
  });

  it('loads dataDir from ~/.context-loom/config.json when MCP dataDir option is omitted', async () => {
    const cfgDir = fs.mkdtempSync(path.join(os.tmpdir(), 'loom-mcp-cfgdir-'));
    const customDataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'loom-mcp-customdb-'));
    tempFiles.push(cfgDir, customDataDir);

    const seedStore = await createLoomStore(customDataDir);
    seedStore.upsertLedger({
      id: 'led_cfg_1',
      sessionId: 'cfg-session',
      kind: 'decision',
      status: 'open',
      text: 'Stored inside configured custom dataDir',
      updatedAt: Date.now(),
    });
    seedStore.close();

    fs.writeFileSync(path.join(cfgDir, 'config.json'), JSON.stringify({ dataDir: customDataDir }), 'utf8');

    const prevLoomDir = process.env.CONTEXT_LOOM_DIR;
    process.env.CONTEXT_LOOM_DIR = cfgDir;
    const harness = await createMcpTestHarness({ defaultSessionId: 'cfg-session' });
    try {
      const resp = await harness.sendRpc({
        jsonrpc: '2.0',
        id: 20,
        method: 'tools/call',
        params: { name: 'ctx_ledger', arguments: { action: 'list' } },
      });
      const result = resp.result as { isError: boolean; content: Array<{ text: string }> };
      expect(result.isError).toBe(false);
      expect(result.content[0]!.text).toContain('Stored inside configured custom dataDir');
    } finally {
      await harness.close();
      if (prevLoomDir === undefined) delete process.env.CONTEXT_LOOM_DIR;
      else process.env.CONTEXT_LOOM_DIR = prevLoomDir;
    }
  });
});

describe('CLI Serve Config Preservation & URL Validation', () => {
  it('omitted CLI flags do not override config.json values when starting proxy', async () => {
    expect(parseServeOptions([])).toEqual({});
    expect('defaultUpstream' in parseServeOptions([])).toBe(false);
    expect('injectTools' in parseServeOptions([])).toBe(false);
    expect('upstreamProxy' in parseServeOptions([])).toBe(false);
    expect('dataDir' in parseServeOptions([])).toBe(false);
    expect('port' in parseServeOptions([])).toBe(false);

    expect(parseServeOptions(['--port', '19999'])).toEqual({ port: 19999 });
    expect(parseServeOptions(['--inject-tools'])).toEqual({ injectTools: true });
    expect(parseServeOptions(['--no-inject-tools'])).toEqual({ injectTools: false });

    const cfgDir = fs.mkdtempSync(path.join(os.tmpdir(), 'loom-cli-cfg-'));
    const customDataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'loom-cli-db-'));
    tempFiles.push(cfgDir, customDataDir);

    let forwardedBody: Record<string, unknown> | null = null;
    const upstreamServer = http.createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on('data', (c: Buffer) => chunks.push(c));
      req.on('end', () => {
        forwardedBody = JSON.parse(Buffer.concat(chunks).toString('utf8')) as Record<string, unknown>;
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(
          JSON.stringify({
            id: 'msg_test',
            type: 'message',
            role: 'assistant',
            content: [{ type: 'text', text: 'ok' }],
            stop_reason: 'end_turn',
          }),
        );
      });
    });

    await new Promise<void>((resolve) => upstreamServer.listen(0, '127.0.0.1', () => resolve()));
    const upstreamAddr = upstreamServer.address();
    const upstreamPort = typeof upstreamAddr === 'object' && upstreamAddr ? upstreamAddr.port : 0;
    const upstreamUrl = `http://127.0.0.1:${upstreamPort}`;

    fs.writeFileSync(
      path.join(cfgDir, 'config.json'),
      JSON.stringify({
        host: '127.0.0.1',
        port: 18899,
        dataDir: customDataDir,
        defaultUpstream: upstreamUrl,
        injectTools: true,
      }),
      'utf8',
    );

    const prevLoomDir = process.env.CONTEXT_LOOM_DIR;
    const prevHttpsProxy = process.env.HTTPS_PROXY;
    const prevHttpProxy = process.env.HTTP_PROXY;
    process.env.CONTEXT_LOOM_DIR = cfgDir;
    delete process.env.HTTPS_PROXY;
    delete process.env.HTTP_PROXY;

    const handle = await startLoomProxy(parseServeOptions(['--port', '0']));
    try {
      expect(handle.engine.store.dataDir).toBe(customDataDir);

      // Request without x-loom-upstream must use defaultUpstream from config.json
      // and receive injected Context Loom tools because injectTools: true from config.json was preserved.
      const res = await fetch(`${handle.url}/v1/messages`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          model: 'claude-sonnet-4-20250514',
          max_tokens: 64,
          messages: [{ role: 'user', content: 'ping' }],
        }),
      });
      expect(res.status).toBe(200);
      expect(forwardedBody).not.toBeNull();
      const tools = ((forwardedBody as unknown as Record<string, unknown>).tools as Array<{ name: string }>) ?? [];
      expect(tools.some((t) => t.name === 'ctx_status')).toBe(true);
    } finally {
      await handle.close();
      handle.engine.store.close();
      await new Promise<void>((resolve) => upstreamServer.close(() => resolve()));
      if (prevLoomDir === undefined) delete process.env.CONTEXT_LOOM_DIR;
      else process.env.CONTEXT_LOOM_DIR = prevLoomDir;
      if (prevHttpsProxy !== undefined) process.env.HTTPS_PROXY = prevHttpsProxy;
      if (prevHttpProxy !== undefined) process.env.HTTP_PROXY = prevHttpProxy;
    }
  });

  it('validates --upstream and --proxy URLs at startup and exits with code 1 on invalid URLs', async () => {
    expect(validateHttpUrl('http://127.0.0.1:9000', '--upstream')).toBe('http://127.0.0.1:9000');
    expect(validateHttpUrl('https://api.anthropic.com', '--upstream')).toBe('https://api.anthropic.com');

    expect(() => parseServeOptions(['--upstream', '127.0.0.1:9000'])).toThrow(/http:\/\/ or https:\/\//i);
    expect(() => parseServeOptions(['--upstream', 'localhost:9000'])).toThrow(/unsupported protocol/i);
    expect(() => parseServeOptions(['--upstream', 'ftp://example.com'])).toThrow(/unsupported protocol/i);
    expect(() => parseServeOptions(['--proxy', '127.0.0.1:7897'])).toThrow(/http:\/\/ or https:\/\//i);

    const prevExitCode = process.exitCode;
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      process.exitCode = undefined;
      await runCli(['serve', '--upstream', '127.0.0.1:9000']);
      expect(process.exitCode).toBe(1);
      expect(errorSpy).toHaveBeenCalledWith(expect.stringMatching(/Invalid --upstream URL/));

      errorSpy.mockClear();
      process.exitCode = undefined;
      await runCli(['serve', '--proxy', '127.0.0.1:7897']);
      expect(process.exitCode).toBe(1);
      expect(errorSpy).toHaveBeenCalledWith(expect.stringMatching(/Invalid --proxy URL/));
    } finally {
      errorSpy.mockRestore();
      process.exitCode = prevExitCode;
    }
  });
});

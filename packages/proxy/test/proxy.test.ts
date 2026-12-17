import fs from 'node:fs';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { startLoomProxy, type LoomProxyHandle } from '@context-loom/proxy';

const cleanups: Array<() => Promise<void> | void> = [];

afterEach(async () => {
  while (cleanups.length) {
    await cleanups.pop()?.();
  }
});

function startMockUpstream(
  handler: (req: http.IncomingMessage, body: string, res: http.ServerResponse) => void,
): Promise<{ server: http.Server; url: string }> {
  return new Promise((resolve) => {
    const server = http.createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on('data', (c: Buffer) => chunks.push(c));
      req.on('end', () => handler(req, Buffer.concat(chunks).toString('utf8'), res));
    });
    server.listen(0, '127.0.0.1', () => {
      const port = (server.address() as AddressInfo).port;
      cleanups.push(() => new Promise<void>((r) => server.close(() => r())));
      resolve({ server, url: `http://127.0.0.1:${port}` });
    });
  });
}

describe('Multi-Protocol Local HTTP Gateway (AGY / Codex / Claude)', () => {
  it('sanitizes orphan OpenAI Responses function_call, masks stale observations, and retries 502 before first byte', async () => {
    let attempts = 0;
    let receivedBody: Record<string, unknown> | null = null;

    const upstream = await startMockUpstream((_req, body, res) => {
      attempts++;
      if (attempts <= 2) {
        res.writeHead(502, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ message: 'Codex: Post upstream EOF' }));
        return;
      }
      receivedBody = JSON.parse(body) as Record<string, unknown>;
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(
        JSON.stringify({
          id: 'resp_ok',
          usage: { input_tokens: 20000, input_tokens_details: { cached_tokens: 17000 }, output_tokens: 200 },
        }),
      );
    });

    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'loom-proxy-test-'));
    cleanups.push(() => fs.rmSync(tmpDir, { recursive: true, force: true }));

    const proxy: LoomProxyHandle = await startLoomProxy({
      port: 0,
      dataDir: tmpDir,
      defaultUpstream: upstream.url,
      maxPreFirstByteRetries: 2,
      engine: {
        keepRecentTurns: 1,
        keepRecentToolResults: 1,
        minMaskObservationTokens: 100,
        epochMinSavingsTokens: 500,
      },
    });
    cleanups.push(async () => {
      await proxy.close();
      proxy.engine.store.close();
    });

    // Health check
    const healthResp = await fetch(`${proxy.url}/__loom/health`);
    expect(healthResp.status).toBe(200);
    const healthJson = (await healthResp.json()) as { ok: boolean };
    expect(healthJson.ok).toBe(true);

    // Send OpenAI Responses payload with an orphan function_call (would normally 400!)
    const bigToolOut = 'log line with stack trace\n'.repeat(120);
    const resp = await fetch(`${proxy.url}/v1/responses`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-loom-session': 'proxy_sess_1',
      },
      body: JSON.stringify({
        model: 'codex/gpt-6.3-astra',
        input: [
          { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'Check logs' }] },
          { type: 'function_call', call_id: 'call_big', name: 'bash', arguments: '{"command":"cat log"}' },
          { type: 'function_call_output', call_id: 'call_big', output: bigToolOut },
          { type: 'function_call', call_id: 'call_orphan_crash', name: 'read', arguments: '{}' },
          { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'Continue' }] },
        ],
      }),
    });

    expect(resp.status).toBe(200);
    expect(attempts).toBe(3); // Transparently recovered from 2x 502!
    expect(proxy.stats.retriesPerformed).toBe(2);
    expect(proxy.stats.sanitizerRepairs).toBe(1);

    // Verify upstream received BOTH the masked big output AND the synthesized output for call_orphan_crash
    const items = (receivedBody!.input as Array<Record<string, unknown>>);
    const bigOutItem = items.find((i) => i.type === 'function_call_output' && i.call_id === 'call_big');
    const repairedItem = items.find((i) => i.type === 'function_call_output' && i.call_id === 'call_orphan_crash');
    expect(String(bigOutItem?.output)).toContain('[ContextLoom archived obs_');
    expect(repairedItem).toBeTruthy();
  });

  it('proxies CloudCode v1internal Gemini requests via /loom/<targetUrl> preserving thoughtSignature', async () => {
    let forwardedPath = '';
    let forwardedJson: Record<string, unknown> | null = null;

    const upstream = await startMockUpstream((req, body, res) => {
      forwardedPath = req.url || '';
      forwardedJson = JSON.parse(body) as Record<string, unknown>;
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      res.end(
        `data: ${JSON.stringify({ response: { usageMetadata: { promptTokenCount: 12000, cachedContentTokenCount: 10000, candidatesTokenCount: 150 } } })}\n\n`,
      );
    });

    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'loom-agy-test-'));
    cleanups.push(() => fs.rmSync(tmpDir, { recursive: true, force: true }));

    const proxy = await startLoomProxy({ port: 0, dataDir: tmpDir });
    cleanups.push(async () => {
      await proxy.close();
      proxy.engine.store.close();
    });

    const target = `${upstream.url}/v1internal:streamGenerateContent?alt=sse`;
    const resp = await fetch(`${proxy.url}/loom/${target}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-loom-session': 'agy_sess_1' },
      body: JSON.stringify({
        project: 'demo',
        model: 'gemini-4-neon-high',
        request: {
          contents: [
            { role: 'user', parts: [{ text: 'Inspect code' }] },
            {
              role: 'model',
              parts: [
                { thought: true, text: 'plan', thoughtSignature: 'GEM_SIG_KEEP' },
                { text: 'Done inspecting.' },
              ],
            },
          ],
        },
      }),
    });

    expect(resp.status).toBe(200);
    await resp.text();
    expect(forwardedPath).toBe('/v1internal:streamGenerateContent?alt=sse');
    const reqObj = forwardedJson!.request as { contents: Array<{ parts: Record<string, unknown>[] }> };
    expect(reqObj.contents[1]!.parts[0]!.thoughtSignature).toBe('GEM_SIG_KEEP');
  });

  it('intercepts Gemini SSE ctx_status tool call server-side, loops upstream, and handles mixed host+loom calls via /t3-bili route', async () => {
    let callCount = 0;
    let secondCallContents: Array<Record<string, unknown>> = [];

    const upstream = await startMockUpstream((_req, body, res) => {
      callCount++;
      const parsed = JSON.parse(body) as { request: { contents: Array<Record<string, unknown>> } };
      res.writeHead(200, { 'content-type': 'text/event-stream' });

      if (callCount === 1) {
        // Turn 1: model emits thought + pure ctx_status tool call
        res.write(
          `data: ${JSON.stringify({ response: { candidates: [{ content: { role: 'model', parts: [{ thought: true, text: 'checking context' }] } }] } })}\n\n`,
        );
        res.write(
          `data: ${JSON.stringify({ response: { candidates: [{ content: { role: 'model', parts: [{ functionCall: { id: 'fc_loom_1', name: 'ctx_status', args: {} } }] } }] } })}\n\n`,
        );
        res.end();
        return;
      }

      if (callCount === 2) {
        // Turn 2: upstream receives ctx_status functionResponse and streams 2 chunks both with usageMetadata
        secondCallContents = parsed.request.contents;
        res.write(
          `data: ${JSON.stringify({ response: { candidates: [{ content: { role: 'model', parts: [{ text: 'Context ' }] } }], usageMetadata: { promptTokenCount: 5000, cachedContentTokenCount: 4000, candidatesTokenCount: 5 } } })}\n\n`,
        );
        res.write(
          `data: ${JSON.stringify({ response: { candidates: [{ content: { role: 'model', parts: [{ text: 'looks healthy!' }] } }], usageMetadata: { promptTokenCount: 5000, cachedContentTokenCount: 4000, candidatesTokenCount: 20 } } })}\n\n`,
        );
        res.end();
        return;
      }

      // Turn 3: mixed parallel call (ctx_cache + host read_file) -> proxy must strip ctx_cache and forward ONLY read_file
      res.write(
        `data: ${JSON.stringify({ response: { candidates: [{ content: { role: 'model', parts: [{ functionCall: { id: 'fc_m1', name: 'ctx_cache', args: {} } }, { functionCall: { id: 'fc_host', name: 'read_file', args: { Path: '/tmp/x' } } }] } }] } })}\n\n`,
      );
      res.end();
    });

    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'loom-sse-loop-'));
    cleanups.push(() => fs.rmSync(tmpDir, { recursive: true, force: true }));

    const proxy = await startLoomProxy({ port: 0, dataDir: tmpDir, injectTools: true });
    cleanups.push(async () => {
      await proxy.close();
      proxy.engine.store.close();
    });

    // Legacy /health compatibility
    const h = await fetch(`${proxy.url}/health`);
    expect(h.status).toBe(200);

    // 1. Pure ctx_status loop via legacy /t3-bili/<32hex>/bili/... route
    const target = `${upstream.url}/v1internal:streamGenerateContent?alt=sse`;
    const r1 = await fetch(`${proxy.url}/t3-bili/12d9e5f6dacb45bba299d243113f8ddb/bili/${target}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        project: 'demo',
        model: 'gemini-4-neon-high',
        request: {
          contents: [{ role: 'user', parts: [{ text: 'How full is my context?' }] }],
          tools: [{ functionDeclarations: [{ name: 'read_file', description: 'read' }] }],
        },
      }),
    });

    const text1 = await r1.text();
    expect(r1.status).toBe(200);
    expect(callCount).toBe(2);
    expect(text1).toContain('Context ');
    expect(text1).toContain('looks healthy!');
    expect(text1).not.toContain('ctx_status'); // Client never saw unknown tool ctx_status!
    // Verify upstream loop 2 received functionResponse containing ContextLoom Status output
    const lastUserTurn = secondCallContents[secondCallContents.length - 1] as { parts: Array<{ functionResponse?: { name: string; response: { output: string } } }> };
    expect(lastUserTurn.parts[0]?.functionResponse?.name).toBe('ctx_status');
    expect(lastUserTurn.parts[0]?.functionResponse?.response.output).toContain('ContextLoom Status');
    expect(lastUserTurn.parts[0]?.functionResponse?.response.output).toContain('/ 512.0K');

    // Verify incremental SSE chunks recorded exactly 1 final cache_event (not 2!)
    const sessions = proxy.engine.store.listObservations('any');
    expect(sessions.length).toBe(0);
    const cacheSum = proxy.engine.cache.getSummary(
      (await (await fetch(`${proxy.url}/__loom/stats`)).json() as { sessions: string[] }).sessions[0]!,
    );
    expect(cacheSum.totalRequests).toBe(1);
    expect(cacheSum.totalOutputTokens).toBe(20);

    // 2. Mixed turn: ctx_cache stripped, read_file preserved for AGY
    const r2 = await fetch(`${proxy.url}/t3-bili/12d9e5f6dacb45bba299d243113f8ddb/bili/${target}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        project: 'demo',
        model: 'gemini-4-neon-high',
        request: {
          contents: [{ role: 'user', parts: [{ text: 'Read file and check cache' }] }],
        },
      }),
    });
    const text2 = await r2.text();
    expect(text2).toContain('read_file');
    expect(text2).not.toContain('ctx_cache');
  });

  it('passes through Anthropic auxiliary endpoints (/count_tokens, /batches, /models, /event_logging) without rewriting', async () => {
    const receivedBodies: Array<{ path: string; body: string }> = [];

    const upstream = await startMockUpstream((req, body, res) => {
      receivedBodies.push({ path: req.url || '', body });
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ input_tokens: 1234 }));
    });

    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'loom-anth-pass-'));
    cleanups.push(() => fs.rmSync(tmpDir, { recursive: true, force: true }));

    const proxy = await startLoomProxy({
      port: 0,
      dataDir: tmpDir,
      defaultUpstream: upstream.url,
      injectTools: true,
    });
    cleanups.push(async () => {
      await proxy.close();
      proxy.engine.store.close();
    });

    const rawCountPayload = JSON.stringify({
      model: 'claude-sonnet-4-6',
      messages: [{ role: 'user', content: [{ type: 'text', text: 'Count me', cache_control: { type: 'ephemeral' } }] }],
    });
    const rCount = await fetch(`${proxy.url}/v1/messages/count_tokens?beta=true`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: rawCountPayload,
    });
    expect(rCount.status).toBe(200);
    expect(await rCount.json()).toEqual({ input_tokens: 1234 });
    // Exact byte-for-byte passthrough (no tools injected, no openai_chat rewrite)
    expect(receivedBodies[0]!.path).toBe('/v1/messages/count_tokens?beta=true');
    expect(receivedBodies[0]!.body).toBe(rawCountPayload);
    expect(proxy.stats.requestsHandled).toBe(0);

    const rLog = await fetch(`${proxy.url}/api/event_logging/batch`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ events: [{ name: 'cli_startup' }] }),
    });
    expect(rLog.status).toBe(200);
    expect(proxy.stats.requestsHandled).toBe(0);
  });

  it('handles Claude Code metadata.user_id sessions, Edit exemption, cache_control preservation, 1M beta window, and SSE usage', async () => {
    let forwardedJson: Record<string, unknown> | null = null;

    const upstream = await startMockUpstream((_req, body, res) => {
      forwardedJson = JSON.parse(body) as Record<string, unknown>;
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      res.write(
        `event: message_start\ndata: ${JSON.stringify({
          type: 'message_start',
          message: {
            id: 'msg_cc_1',
            usage: {
              input_tokens: 800,
              cache_creation_input_tokens: 200,
              cache_read_input_tokens: 9000,
              output_tokens: 1,
            },
          },
        })}\n\n`,
      );
      res.write(
        `event: content_block_start\ndata: ${JSON.stringify({
          type: 'content_block_start',
          index: 0,
          content_block: { type: 'text', text: '' },
        })}\n\n`,
      );
      res.write(
        `event: content_block_delta\ndata: ${JSON.stringify({
          type: 'content_block_delta',
          index: 0,
          delta: { type: 'text_delta', text: 'All good.' },
        })}\n\n`,
      );
      res.write(`event: content_block_stop\ndata: ${JSON.stringify({ type: 'content_block_stop', index: 0 })}\n\n`);
      res.write(
        `event: message_delta\ndata: ${JSON.stringify({
          type: 'message_delta',
          delta: { stop_reason: 'end_turn' },
          usage: { output_tokens: 95 },
        })}\n\n`,
      );
      res.write(`event: message_stop\ndata: ${JSON.stringify({ type: 'message_stop' })}\n\n`);
      res.end();
    });

    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'loom-cc-meta-'));
    cleanups.push(() => fs.rmSync(tmpDir, { recursive: true, force: true }));

    const proxy = await startLoomProxy({
      port: 0,
      dataDir: tmpDir,
      defaultUpstream: upstream.url,
      injectTools: false,
      engine: {
        keepRecentTurns: 1,
        keepRecentToolResults: 0,
        minMaskObservationTokens: 80,
        epochMinSavingsTokens: 200,
      },
    });
    cleanups.push(async () => {
      await proxy.close();
      proxy.engine.store.close();
    });

    const largeEditDiff = 'edited line in src/app.ts\n'.repeat(120);
    const largeBashLog = 'test runner output line\n'.repeat(120);

    const resp = await fetch(`${proxy.url}/v1/messages`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'anthropic-beta': 'prompt-caching-2024-07-31,context-1m-2025-08-07',
      },
      body: JSON.stringify({
        model: 'claude-sonnet-4-6',
        metadata: { user_id: 'user_abc123_account_xyz_session_550e8400-e29b-41d4-a716-446655440000' },
        system: [{ type: 'text', text: 'You are Claude Code.', cache_control: { type: 'ephemeral' } }],
        messages: [
          { role: 'user', content: [{ type: 'text', text: 'Update app and run tests', cache_control: { type: 'ephemeral' } }] },
          {
            role: 'assistant',
            content: [
              { type: 'tool_use', id: 'toolu_edit_1', name: 'Edit', input: { file_path: 'src/app.ts' } },
              { type: 'tool_use', id: 'toolu_bash_1', name: 'Bash', input: { command: 'npm test' } },
            ],
          },
          {
            role: 'user',
            content: [
              { type: 'tool_result', tool_use_id: 'toolu_edit_1', content: largeEditDiff, cache_control: { type: 'ephemeral' } },
              { type: 'tool_result', tool_use_id: 'toolu_bash_1', content: largeBashLog, cache_control: { type: 'ephemeral' } },
            ],
          },
          { role: 'assistant', content: [{ type: 'text', text: 'Ran tests.' }] },
          { role: 'user', content: [{ type: 'text', text: 'Summarize result' }] },
        ],
      }),
    });

    expect(resp.status).toBe(200);
    await resp.text();

    // 1. Session ID extracted cleanly from Claude Code metadata.user_id
    const statsJson = (await (await fetch(`${proxy.url}/__loom/stats`)).json()) as { sessions: string[] };
    expect(statsJson.sessions).toContain('cc_550e8400-e29b-41d4-a716-446655440000');

    // 2. Edit was EXEMPT from masking while Bash WAS masked with real tool name & preserved cache_control!
    const outMsgs = forwardedJson!.messages as Array<{ role: string; content: Array<Record<string, unknown>> }>;
    const trBlocks = outMsgs[2]!.content;
    const editRes = trBlocks.find((b) => b.tool_use_id === 'toolu_edit_1')!;
    const bashRes = trBlocks.find((b) => b.tool_use_id === 'toolu_bash_1')!;
    expect(editRes.content).toBe(largeEditDiff);
    expect(editRes.cache_control).toEqual({ type: 'ephemeral' });
    expect(String(bashRes.content)).toContain('[ContextLoom archived obs_');
    expect(String(bashRes.content)).toContain('Bash[OK');
    expect(bashRes.cache_control).toEqual({ type: 'ephemeral' });

    // 3. Combined Anthropic SSE usage recorded cleanly
    const cacheSum = proxy.engine.cache.getSummary('cc_550e8400-e29b-41d4-a716-446655440000');
    expect(cacheSum.totalRequests).toBe(1);
    expect(cacheSum.totalInputTokens).toBe(1000);
    expect(cacheSum.totalCachedTokens).toBe(9000);
    expect(cacheSum.totalOutputTokens).toBe(95);
    expect(cacheSum.hitRate).toBeCloseTo(0.9, 5);

    // 4. 1M beta window recorded in session engine status
    const statusText = proxy.engine.formatStatus('cc_550e8400-e29b-41d4-a716-446655440000', []);
    expect(statusText).toContain('/ 1.00M');
  });

  it('intercepts Anthropic SSE ctx_status & ctx_fold loop (with thinking + short intro text) and strips mixed Bash+ctx_status', async () => {
    let callCount = 0;
    let loop2Body: Record<string, unknown> | null = null;
    let loop3Body: Record<string, unknown> | null = null;
    let turn3Body: Record<string, unknown> | null = null;

    const sendSse = (res: http.ServerResponse, events: Array<{ event: string; data: Record<string, unknown> }>) => {
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      for (const ev of events) {
        res.write(`event: ${ev.event}\ndata: ${JSON.stringify(ev.data)}\n\n`);
      }
      res.end();
    };

    const upstream = await startMockUpstream((_req, body, res) => {
      callCount++;
      const parsed = JSON.parse(body) as Record<string, unknown>;

      if (callCount === 1) {
        // Loop 0: thinking + short intro text (<=280 chars) + ctx_status
        sendSse(res, [
          {
            event: 'message_start',
            data: {
              type: 'message_start',
              message: {
                id: 'msg_loop1',
                usage: { input_tokens: 500, cache_creation_input_tokens: 100, cache_read_input_tokens: 4400, output_tokens: 1 },
              },
            },
          },
          { event: 'content_block_start', data: { type: 'content_block_start', index: 0, content_block: { type: 'thinking', thinking: '' } } },
          { event: 'content_block_delta', data: { type: 'content_block_delta', index: 0, delta: { type: 'thinking_delta', thinking: 'Checking context...' } } },
          { event: 'content_block_delta', data: { type: 'content_block_delta', index: 0, delta: { type: 'signature_delta', signature: 'SIG_THINK_1' } } },
          { event: 'content_block_stop', data: { type: 'content_block_stop', index: 0 } },
          { event: 'content_block_start', data: { type: 'content_block_start', index: 1, content_block: { type: 'text', text: '' } } },
          { event: 'content_block_delta', data: { type: 'content_block_delta', index: 1, delta: { type: 'text_delta', text: 'Let me inspect the context window.' } } },
          { event: 'content_block_stop', data: { type: 'content_block_stop', index: 1 } },
          {
            event: 'content_block_start',
            data: { type: 'content_block_start', index: 2, content_block: { type: 'tool_use', id: 'toolu_ctx_1', name: 'ctx_status', input: {} } },
          },
          { event: 'content_block_delta', data: { type: 'content_block_delta', index: 2, delta: { type: 'input_json_delta', partial_json: '{}' } } },
          { event: 'content_block_stop', data: { type: 'content_block_stop', index: 2 } },
          { event: 'message_delta', data: { type: 'message_delta', delta: { stop_reason: 'tool_use' }, usage: { output_tokens: 35 } } },
          { event: 'message_stop', data: { type: 'message_stop' } },
        ]);
        return;
      }

      if (callCount === 2) {
        // Loop 1: receives ctx_status tool_result, then calls ctx_fold on seq 1-2
        loop2Body = parsed;
        sendSse(res, [
          {
            event: 'message_start',
            data: {
              type: 'message_start',
              message: {
                id: 'msg_loop2',
                usage: { input_tokens: 200, cache_creation_input_tokens: 0, cache_read_input_tokens: 4800, output_tokens: 1 },
              },
            },
          },
          {
            event: 'content_block_start',
            data: { type: 'content_block_start', index: 0, content_block: { type: 'tool_use', id: 'toolu_fold_1', name: 'ctx_fold', input: {} } },
          },
          {
            event: 'content_block_delta',
            data: {
              type: 'content_block_delta',
              index: 0,
              delta: {
                type: 'input_json_delta',
                partial_json: JSON.stringify({
                  ranges: [{ startSeq: 1, endSeq: 2, topic: 'Initial exploration', summary: 'Checked repo setup.' }],
                }),
              },
            },
          },
          { event: 'content_block_stop', data: { type: 'content_block_stop', index: 0 } },
          { event: 'message_delta', data: { type: 'message_delta', delta: { stop_reason: 'tool_use' }, usage: { output_tokens: 40 } } },
          { event: 'message_stop', data: { type: 'message_stop' } },
        ]);
        return;
      }

      if (callCount === 3) {
        // Loop 2: receives ctx_fold tool_result + folded context, emits clean final text
        loop3Body = parsed;
        sendSse(res, [
          {
            event: 'message_start',
            data: {
              type: 'message_start',
              message: {
                id: 'msg_loop3',
                usage: { input_tokens: 150, cache_creation_input_tokens: 0, cache_read_input_tokens: 3850, output_tokens: 1 },
              },
            },
          },
          { event: 'content_block_start', data: { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } } },
          { event: 'content_block_delta', data: { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'Context folded and healthy!' } } },
          { event: 'content_block_stop', data: { type: 'content_block_stop', index: 0 } },
          { event: 'message_delta', data: { type: 'message_delta', delta: { stop_reason: 'end_turn' }, usage: { output_tokens: 12 } } },
          { event: 'message_stop', data: { type: 'message_stop' } },
        ]);
        return;
      }

      if (callCount === 4) {
        // Turn 2: mixed buffered call (ctx_status at index 0 + Bash at index 1) -> strip ctx_status & renumber Bash to index 0
        sendSse(res, [
          {
            event: 'message_start',
            data: { type: 'message_start', message: { id: 'msg_mix', usage: { input_tokens: 100, cache_read_input_tokens: 900, output_tokens: 1 } } },
          },
          {
            event: 'content_block_start',
            data: { type: 'content_block_start', index: 0, content_block: { type: 'tool_use', id: 'toolu_mix_ctx', name: 'ctx_status', input: {} } },
          },
          { event: 'content_block_stop', data: { type: 'content_block_stop', index: 0 } },
          {
            event: 'content_block_start',
            data: { type: 'content_block_start', index: 1, content_block: { type: 'tool_use', id: 'toolu_mix_bash', name: 'Bash', input: {} } },
          },
          {
            event: 'content_block_delta',
            data: { type: 'content_block_delta', index: 1, delta: { type: 'input_json_delta', partial_json: '{"command":"ls"}' } },
          },
          { event: 'content_block_stop', data: { type: 'content_block_stop', index: 1 } },
          { event: 'message_delta', data: { type: 'message_delta', delta: { stop_reason: 'tool_use' }, usage: { output_tokens: 25 } } },
          { event: 'message_stop', data: { type: 'message_stop' } },
        ]);
        return;
      }

      // Turn 3: long text (>280 chars -> already streaming passthrough) + late ctx_cache -> suppress ctx_cache & normalize stop_reason to end_turn
      turn3Body = parsed;
      const longAnswer = 'Detailed explanation of the module architecture. '.repeat(8); // > 280 chars
      sendSse(res, [
        {
          event: 'message_start',
          data: { type: 'message_start', message: { id: 'msg_late', usage: { input_tokens: 100, cache_read_input_tokens: 900, output_tokens: 1 } } },
        },
        { event: 'content_block_start', data: { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } } },
        { event: 'content_block_delta', data: { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: longAnswer } } },
        { event: 'content_block_stop', data: { type: 'content_block_stop', index: 0 } },
        {
          event: 'content_block_start',
          data: { type: 'content_block_start', index: 1, content_block: { type: 'tool_use', id: 'toolu_late_ctx', name: 'ctx_cache', input: {} } },
        },
        { event: 'content_block_stop', data: { type: 'content_block_stop', index: 1 } },
        { event: 'message_delta', data: { type: 'message_delta', delta: { stop_reason: 'tool_use' }, usage: { output_tokens: 60 } } },
        { event: 'message_stop', data: { type: 'message_stop' } },
      ]);
    });

    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'loom-anth-loop-'));
    cleanups.push(() => fs.rmSync(tmpDir, { recursive: true, force: true }));

    const proxy = await startLoomProxy({
      port: 0,
      dataDir: tmpDir,
      defaultUpstream: upstream.url,
      injectTools: true,
    });
    cleanups.push(async () => {
      await proxy.close();
      proxy.engine.store.close();
    });

    const sessionMeta = { user_id: 'user_test_session_anth-loop-001' };

    // Request 1: triggers 3 upstream calls (ctx_status -> ctx_fold -> final clean text)
    const r1 = await fetch(`${proxy.url}/v1/messages`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        model: 'claude-sonnet-4-6',
        stream: true,
        metadata: sessionMeta,
        system: [{ type: 'text', text: 'Claude Code system', cache_control: { type: 'ephemeral' } }],
        messages: [
          { role: 'user', content: [{ type: 'text', text: 'Explore the repository structure' }] },
          { role: 'assistant', content: [{ type: 'text', text: 'Found packages/core and packages/proxy.' }] },
          { role: 'user', content: [{ type: 'text', text: 'Check and fold old context' }] },
        ],
        tools: [{ name: 'Bash', description: 'Run shell', input_schema: { type: 'object' }, cache_control: { type: 'ephemeral' } }],
      }),
    });

    const sse1 = await r1.text();
    expect(r1.status).toBe(200);
    expect(callCount).toBe(3);
    expect(sse1).toContain('Context folded and healthy!');
    expect(sse1).not.toContain('ctx_status');
    expect(sse1).not.toContain('ctx_fold');
    expect(sse1).not.toContain('Let me inspect the context window.'); // short intro text from loop 1 stayed internal!

    // Loop 2 received thinking signature + ctx_status tool_result
    const loop2Msgs = loop2Body!.messages as Array<{ role: string; content: Array<Record<string, unknown>> }>;
    const loop2Assistant = loop2Msgs[loop2Msgs.length - 2]!;
    const loop2ToolRes = loop2Msgs[loop2Msgs.length - 1]!;
    expect(loop2Assistant.content[0]).toMatchObject({ type: 'thinking', signature: 'SIG_THINK_1' });
    expect(String(loop2ToolRes.content[0]!.content)).toContain('ContextLoom Status');

    // Loop 3 received folded block summary in place of seq 1-2!
    const loop3Msgs = loop3Body!.messages as Array<{ role: string; content: Array<Record<string, unknown>> }>;
    expect(JSON.stringify(loop3Msgs)).toContain('Initial exploration');

    // 3 upstream calls -> exactly 3 combined cache events
    const cacheSum = proxy.engine.cache.getSummary('cc_anth-loop-001');
    expect(cacheSum.totalRequests).toBe(3);
    expect(cacheSum.totalOutputTokens).toBe(35 + 40 + 12);

    // Request 2: mixed buffered ctx_status + Bash -> ctx_status stripped, Bash renumbered to index 0
    const r2 = await fetch(`${proxy.url}/v1/messages`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        model: 'claude-sonnet-4-6',
        stream: true,
        metadata: sessionMeta,
        messages: [{ role: 'user', content: [{ type: 'text', text: 'Run ls and check status' }] }],
      }),
    });
    const sse2 = await r2.text();
    expect(r2.status).toBe(200);
    expect(sse2).not.toContain('ctx_status');
    expect(sse2).toContain('"name":"Bash"');
    expect(sse2).toContain('"index":0,"content_block":{"type":"tool_use","id":"toolu_mix_bash"');
    expect(sse2).toContain('"stop_reason":"tool_use"');

    // Request 3: receives queued pendingNotes from Turn 2 AND tests late ctx_cache suppression after >280 char passthrough
    const r3 = await fetch(`${proxy.url}/v1/messages`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        model: 'claude-sonnet-4-6',
        stream: true,
        metadata: sessionMeta,
        messages: [{ role: 'user', content: [{ type: 'text', text: 'Explain architecture' }] }],
      }),
    });
    const sse3 = await r3.text();
    expect(r3.status).toBe(200);
    // Verify queued ctx_status note from Request 2 was attached to Request 3's tail user message
    expect(JSON.stringify(turn3Body!.messages)).toContain('[ContextLoom ctx_status result]');
    // Verify late ctx_cache was stripped and stop_reason normalized to end_turn
    expect(sse3).toContain('Detailed explanation of the module architecture.');
    expect(sse3).not.toContain('ctx_cache');
    expect(sse3).toContain('"stop_reason":"end_turn"');
  });

  it('supports non-streaming JSON /v1/messages with server-side ctx_status loop', async () => {
    let calls = 0;
    const upstream = await startMockUpstream((_req, _body, res) => {
      calls++;
      res.writeHead(200, { 'content-type': 'application/json' });
      if (calls === 1) {
        res.end(
          JSON.stringify({
            id: 'msg_json_1',
            type: 'message',
            role: 'assistant',
            content: [{ type: 'tool_use', id: 'toolu_j1', name: 'ctx_status', input: {} }],
            stop_reason: 'tool_use',
            usage: { input_tokens: 300, cache_creation_input_tokens: 0, cache_read_input_tokens: 1700, output_tokens: 20 },
          }),
        );
        return;
      }
      res.end(
        JSON.stringify({
          id: 'msg_json_2',
          type: 'message',
          role: 'assistant',
          content: [{ type: 'text', text: 'JSON loop succeeded!' }],
          stop_reason: 'end_turn',
          usage: { input_tokens: 200, cache_creation_input_tokens: 0, cache_read_input_tokens: 1800, output_tokens: 15 },
        }),
      );
    });

    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'loom-anth-json-'));
    cleanups.push(() => fs.rmSync(tmpDir, { recursive: true, force: true }));

    const proxy = await startLoomProxy({
      port: 0,
      dataDir: tmpDir,
      defaultUpstream: upstream.url,
      injectTools: true,
    });
    cleanups.push(async () => {
      await proxy.close();
      proxy.engine.store.close();
    });

    const resp = await fetch(`${proxy.url}/v1/messages`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        model: 'claude-sonnet-4-6',
        stream: false,
        metadata: { user_id: 'user_x_session_json-loop-1' },
        messages: [{ role: 'user', content: 'Status please' }],
      }),
    });

    expect(resp.status).toBe(200);
    const json = (await resp.json()) as { content: Array<{ text?: string }>; stop_reason: string };
    expect(calls).toBe(2);
    expect(json.content[0]!.text).toBe('JSON loop succeeded!');
    expect(json.stop_reason).toBe('end_turn');
    expect(proxy.engine.cache.getSummary('cc_json-loop-1').totalRequests).toBe(2);
  });

  it('closes client response promptly when upstream SSE socket resets mid-stream instead of hanging', async () => {
    const upstream = await startMockUpstream((_req, _body, res) => {
      res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache' });
      res.write(
        `data: ${JSON.stringify({
          response: {
            candidates: [{ content: { role: 'model', parts: [{ text: 'partial chunk before reset' }] } }],
          },
        })}\n\n`,
      );
      // Abruptly destroy the underlying TCP socket without sending chunked EOF (simulates proxy/TLS reset)
      setTimeout(() => {
        res.socket?.destroy();
      }, 30);
    });
    cleanups.push(() => new Promise<void>((r) => upstream.server.close(() => r())));

    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'loom-sse-reset-'));
    cleanups.push(() => fs.rmSync(tmpDir, { recursive: true, force: true }));

    const proxy = await startLoomProxy({
      port: 0,
      dataDir: tmpDir,
      defaultUpstream: upstream.url,
      injectTools: true,
    });
    cleanups.push(async () => {
      await proxy.close();
      proxy.engine.store.close();
    });

    const startedAt = Date.now();
    const resp = await fetch(`${proxy.url}/v1internal:streamGenerateContent?alt=sse`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        model: 'gemini-4-neon-high',
        request: { contents: [{ role: 'user', parts: [{ text: 'test abrupt close' }] }] },
      }),
    });

    expect(resp.status).toBe(200);
    const text = await resp.text();
    const elapsedMs = Date.now() - startedAt;
    expect(text).toContain('partial chunk before reset');
    expect(elapsedMs).toBeLessThan(2_000);
  });
});

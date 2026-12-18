import fs from 'node:fs';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  handleAnthropicWithToolLoop,
  loadProxyConfig,
  resolveModelEngineConfig,
  startLoomProxy,
  type LoomProxyHandle,
} from '@context-loom/proxy';
import { ContextLoomEngine, createLoomStore } from '@context-loom/core';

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
        autoMaskMode: 'auto',
        minMaskContextRatio: 0,
        minMaskContextTokens: 0,
        minToolsBetweenEpochs: 0,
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
          `data: ${JSON.stringify({ response: { candidates: [{ content: { role: 'model', parts: [{ functionCall: { id: 'fc_loom_1', name: 'ctx_status', args: {} } }] }, finishReason: 'STOP' }] } })}\n\n`,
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
        `data: ${JSON.stringify({ response: { candidates: [{ content: { role: 'model', parts: [{ functionCall: { id: 'fc_m1', name: 'ctx_cache', args: {} } }, { functionCall: { id: 'fc_host', name: 'read_file', args: { Path: '/tmp/x' } } }] }, finishReason: 'STOP' }] } })}\n\n`,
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
        autoMaskMode: 'auto',
        minMaskContextRatio: 0,
        minMaskContextTokens: 0,
        minToolsBetweenEpochs: 0,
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

  it('P0-02: Anthropic keepalive before normal text / host tool never throws ERR_HTTP_HEADERS_SENT', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'loom-p0-02-'));
    cleanups.push(() => fs.rmSync(tmpDir, { recursive: true, force: true }));
    const store = await createLoomStore(tmpDir);
    cleanups.push(() => store.close());
    const engine = new ContextLoomEngine(store);

    // Real upstream that pauses 60ms after headers so the 20ms keepalive fires while buffering
    const upstream = await startMockUpstream((_req, _body, res) => {
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      res.write(
        `event: message_start\ndata: ${JSON.stringify({ type: 'message_start', message: { id: 'msg_ka', usage: { input_tokens: 100, output_tokens: 1 } } })}\n\n`,
      );
      setTimeout(() => {
        res.write(
          `event: content_block_start\ndata: ${JSON.stringify({ type: 'content_block_start', index: 0, content_block: { type: 'tool_use', id: 'toolu_bash_ka', name: 'Bash', input: {} } })}\n\n`,
        );
        res.write(
          `event: content_block_delta\ndata: ${JSON.stringify({ type: 'content_block_delta', index: 0, delta: { type: 'input_json_delta', partial_json: '{"command":"echo ok"}' } })}\n\n`,
        );
        res.write(
          `event: content_block_stop\ndata: ${JSON.stringify({ type: 'content_block_stop', index: 0 })}\n\n`,
        );
        res.write(
          `event: message_delta\ndata: ${JSON.stringify({ type: 'message_delta', delta: { stop_reason: 'tool_use' }, usage: { output_tokens: 15 } })}\n\n`,
        );
        res.write(`event: message_stop\ndata: ${JSON.stringify({ type: 'message_stop' })}\n\n`);
        res.end();
      }, 65);
    });

    // Harness HTTP server running handleAnthropicWithToolLoop with 20ms keepalive
    let handlerError: unknown = null;
    const harness = http.createServer((_req, res) => {
      void handleAnthropicWithToolLoop({
        engine,
        sessionId: 'sess_keepalive_test',
        model: 'claude-sonnet-4-6',
        contextWindow: 200_000,
        initialPayload: {
          model: 'claude-sonnet-4-6',
          stream: true,
          messages: [{ role: 'user', content: 'run bash' }],
          tools: [{ name: 'Bash', description: 'shell', input_schema: { type: 'object' } }],
        },
        initialCanonical: [{ id: 'u1', seq: 1, role: 'user', parts: [{ type: 'text', text: 'run bash' }] }],
        pendingNotes: new Map(),
        keepaliveIntervalMs: 20,
        sendUpstream: (bodyBuf) =>
          new Promise((resolve, reject) => {
            const u = new URL(`${upstream.url}/v1/messages`);
            const reqOut = http.request(
              {
                hostname: u.hostname,
                port: u.port,
                path: u.pathname,
                method: 'POST',
                headers: { 'content-type': 'application/json', 'content-length': bodyBuf.length },
              },
              (upRes) => resolve(upRes),
            );
            reqOut.on('error', reject);
            reqOut.end(bodyBuf);
          }),
        clientRes: res,
        onStats: () => {},
      }).catch((err) => {
        handlerError = err;
      });
    });

    await new Promise<void>((r) => harness.listen(0, '127.0.0.1', () => r()));
    cleanups.push(() => new Promise<void>((r) => harness.close(() => r())));
    const harnessPort = (harness.address() as AddressInfo).port;

    const resp = await fetch(`http://127.0.0.1:${harnessPort}/v1/messages`, { method: 'POST' });
    const bodyText = await resp.text();

    expect(handlerError).toBeNull();
    expect(resp.status).toBe(200);
    expect(bodyText).toContain(': keepalive');
    expect(bodyText).toContain('toolu_bash_ka');
    expect(bodyText).toContain('message_stop');
  });

  it('P0-03: terminates promptly when upstream 503 error body or Gemini non-SSE JSON closes abruptly mid-stream', async () => {
    const upstream = await startMockUpstream((req, _body, res) => {
      if ((req.url ?? '').includes('/v1/messages')) {
        // Anthropic 503 error body cut off mid-stream with mismatched Content-Length
        res.writeHead(503, { 'content-type': 'application/json', 'content-length': '500' });
        res.write('{"error":"partial upstream');
        setTimeout(() => res.socket?.destroy(), 25);
        return;
      }
      // Gemini non-SSE JSON response cut off mid-stream with mismatched Content-Length
      res.writeHead(200, { 'content-type': 'application/json', 'content-length': '800' });
      res.write('{"response":{"candidates":[{"content":{"parts":[{"text":"cut');
      setTimeout(() => res.socket?.destroy(), 25);
    });

    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'loom-p0-03-'));
    cleanups.push(() => fs.rmSync(tmpDir, { recursive: true, force: true }));

    const proxy = await startLoomProxy({
      port: 0,
      dataDir: tmpDir,
      defaultUpstream: upstream.url,
      injectTools: true,
      maxPreFirstByteRetries: 0,
    });
    cleanups.push(async () => {
      await proxy.close();
      proxy.engine.store.close();
    });

    // 1. Anthropic 503 abrupt abort must finish promptly (< 1s)
    const t1 = Date.now();
    const r503 = await fetch(`${proxy.url}/v1/messages`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        model: 'claude-sonnet-4-6',
        stream: true,
        messages: [{ role: 'user', content: 'hi' }],
      }),
    });
    expect(r503.status).toBe(503);
    await r503.text().catch(() => 'aborted');
    expect(Date.now() - t1).toBeLessThan(1_000);

    // 2. Gemini non-SSE JSON abrupt abort must finish promptly (< 1s)
    const t2 = Date.now();
    const rGemJson = await fetch(`${proxy.url}/v1internal:streamGenerateContent?alt=sse`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        model: 'gemini-4-neon-high',
        request: { contents: [{ role: 'user', parts: [{ text: 'hi' }] }] },
      }),
    });
    expect(rGemJson.status).toBe(200);
    await rGemJson.text().catch(() => 'aborted');
    expect(Date.now() - t2).toBeLessThan(1_000);
  });

  it('P1-10: decodes multi-byte UTF-8 Chinese text split across TCP chunks cleanly in both Gemini and Anthropic SSE', async () => {
    const targetPhrase = '你好世界';
    const upstream = await startMockUpstream((req, _body, res) => {
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      const ssePayload = (req.url ?? '').includes('/v1/messages')
        ? [
            `event: message_start\ndata: ${JSON.stringify({ type: 'message_start', message: { id: 'msg_utf8', usage: { input_tokens: 10, output_tokens: 1 } } })}\n\n`,
            `event: content_block_start\ndata: ${JSON.stringify({ type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } })}\n\n`,
            `event: content_block_delta\ndata: ${JSON.stringify({ type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: targetPhrase } })}\n\n`,
            `event: content_block_stop\ndata: ${JSON.stringify({ type: 'content_block_stop', index: 0 })}\n\n`,
            `event: message_delta\ndata: ${JSON.stringify({ type: 'message_delta', delta: { stop_reason: 'end_turn' }, usage: { output_tokens: 5 } })}\n\n`,
            `event: message_stop\ndata: ${JSON.stringify({ type: 'message_stop' })}\n\n`,
          ].join('')
        : `data: ${JSON.stringify({ response: { candidates: [{ content: { role: 'model', parts: [{ text: targetPhrase }] }, finishReason: 'STOP' }] } })}\n\n`;

      const fullBuf = Buffer.from(ssePayload, 'utf8');
      const chineseBytes = Buffer.from(targetPhrase, 'utf8');
      const idx = fullBuf.indexOf(chineseBytes);
      // Split right inside the first 3-byte UTF-8 character (`你` = E4 BD A0)
      const splitPoint = idx + 1;
      res.write(fullBuf.subarray(0, splitPoint));
      setTimeout(() => {
        res.write(fullBuf.subarray(splitPoint));
        res.end();
      }, 10);
    });

    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'loom-p1-10-'));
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

    // Anthropic SSE split UTF-8
    const rAnth = await fetch(`${proxy.url}/v1/messages`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        model: 'claude-sonnet-4-6',
        stream: true,
        messages: [{ role: 'user', content: 'Say hello in Chinese' }],
      }),
    });
    const anthText = await rAnth.text();
    expect(anthText).toContain(targetPhrase);
    expect(anthText).not.toContain('\uFFFD');

    // Gemini SSE split UTF-8
    const rGem = await fetch(`${proxy.url}/v1internal:streamGenerateContent?alt=sse`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        model: 'gemini-4-neon-high',
        request: { contents: [{ role: 'user', parts: [{ text: 'Say hello in Chinese' }] }] },
      }),
    });
    const gemText = await rGem.text();
    expect(gemText).toContain(targetPhrase);
    expect(gemText).not.toContain('\uFFFD');
  });

  it('P1-03: internal ctx_status -> ctx_fold loop uses stable original host seq even when earlier blocks were merged', async () => {
    let anthCalls = 0;
    let anthLoop3Body: Record<string, unknown> | null = null;

    const sendAnthropicSse = (
      res: http.ServerResponse,
      events: Array<{ event: string; data: Record<string, unknown> }>,
    ) => {
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      for (const ev of events) {
        res.write(`event: ${ev.event}\ndata: ${JSON.stringify(ev.data)}\n\n`);
      }
      res.end();
    };

    const upstream = await startMockUpstream((_req, body, res) => {
      anthCalls++;
      const parsed = JSON.parse(body) as Record<string, unknown>;

      if (anthCalls === 1) {
        // Loop 0: call ctx_status
        sendAnthropicSse(res, [
          { event: 'message_start', data: { type: 'message_start', message: { id: 'm1', usage: { input_tokens: 100, output_tokens: 1 } } } },
          { event: 'content_block_start', data: { type: 'content_block_start', index: 0, content_block: { type: 'tool_use', id: 'tu_st', name: 'ctx_status', input: {} } } },
          { event: 'content_block_delta', data: { type: 'content_block_delta', index: 0, delta: { type: 'input_json_delta', partial_json: '{"verbose":true}' } } },
          { event: 'content_block_stop', data: { type: 'content_block_stop', index: 0 } },
          { event: 'message_delta', data: { type: 'message_delta', delta: { stop_reason: 'tool_use' }, usage: { output_tokens: 10 } } },
          { event: 'message_stop', data: { type: 'message_stop' } },
        ]);
        return;
      }

      if (anthCalls === 2) {
        // Loop 1: fold exact original seq 4-4 ("TARGET_SEQ_4_MARKER")
        sendAnthropicSse(res, [
          { event: 'message_start', data: { type: 'message_start', message: { id: 'm2', usage: { input_tokens: 100, output_tokens: 1 } } } },
          { event: 'content_block_start', data: { type: 'content_block_start', index: 0, content_block: { type: 'tool_use', id: 'tu_fd', name: 'ctx_fold', input: {} } } },
          {
            event: 'content_block_delta',
            data: {
              type: 'content_block_delta',
              index: 0,
              delta: {
                type: 'input_json_delta',
                partial_json: JSON.stringify({
                  ranges: [{ startSeq: 4, endSeq: 4, topic: 'Folded Target 4', summary: 'Compressed seq 4 accurately.' }],
                }),
              },
            },
          },
          { event: 'content_block_stop', data: { type: 'content_block_stop', index: 0 } },
          { event: 'message_delta', data: { type: 'message_delta', delta: { stop_reason: 'tool_use' }, usage: { output_tokens: 15 } } },
          { event: 'message_stop', data: { type: 'message_stop' } },
        ]);
        return;
      }

      anthLoop3Body = parsed;
      sendAnthropicSse(res, [
        { event: 'message_start', data: { type: 'message_start', message: { id: 'm3', usage: { input_tokens: 80, output_tokens: 1 } } } },
        { event: 'content_block_start', data: { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } } },
        { event: 'content_block_delta', data: { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'Done folding seq 4!' } } },
        { event: 'content_block_stop', data: { type: 'content_block_stop', index: 0 } },
        { event: 'message_delta', data: { type: 'message_delta', delta: { stop_reason: 'end_turn' }, usage: { output_tokens: 10 } } },
        { event: 'message_stop', data: { type: 'message_stop' } },
      ]);
    });

    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'loom-p1-03-'));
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

    const sid = 'sess_seq_drift_check';
    // Pre-fold seq 1-2 so encodeAnthropicMessages merges folded block (user) + seq 3 (user),
    // reducing outbound wire message count vs original 7 raw messages!
    const rawTimeline = [
      { id: 'm1', seq: 1, role: 'user' as const, parts: [{ type: 'text' as const, text: 'MSG_1_OLD' }] },
      { id: 'm2', seq: 2, role: 'assistant' as const, parts: [{ type: 'text' as const, text: 'MSG_2_OLD' }] },
      { id: 'm3', seq: 3, role: 'user' as const, parts: [{ type: 'text' as const, text: 'MSG_3_KEEP' }] },
      { id: 'm4', seq: 4, role: 'assistant' as const, parts: [{ type: 'text' as const, text: 'TARGET_SEQ_4_MARKER' }] },
      { id: 'm5', seq: 5, role: 'user' as const, parts: [{ type: 'text' as const, text: 'MSG_5_KEEP' }] },
      { id: 'm6', seq: 6, role: 'assistant' as const, parts: [{ type: 'text' as const, text: 'MSG_6_KEEP' }] },
      { id: 'm7', seq: 7, role: 'user' as const, parts: [{ type: 'text' as const, text: 'Please fold seq 4' }] },
    ];
    proxy.engine.fold(sid, rawTimeline, [{ startSeq: 1, endSeq: 2, topic: 'Earlier 1-2', summary: 'Earlier work' }]);

    const resp = await fetch(`${proxy.url}/v1/messages`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-loom-session': sid },
      body: JSON.stringify({
        model: 'claude-sonnet-4-6',
        stream: true,
        messages: rawTimeline.map((m) => ({
          role: m.role,
          content: [{ type: 'text', text: (m.parts[0] as { text: string }).text }],
        })),
      }),
    });

    expect(resp.status).toBe(200);
    const sse = await resp.text();
    expect(sse).toContain('Done folding seq 4!');
    expect(anthCalls).toBe(3);

    // Verify SQLite folded block 4-4 archived TARGET_SEQ_4_MARKER (and NOT MSG_5_KEEP or MSG_6_KEEP!)
    const blocks = proxy.engine.store.listBlocks(sid);
    const blk4 = blocks.find((b) => b.topic === 'Folded Target 4');
    expect(blk4).toBeTruthy();
    expect(blk4!.originalMessagesJson).toContain('TARGET_SEQ_4_MARKER');
    expect(blk4!.originalMessagesJson).not.toContain('MSG_5_KEEP');
    expect(blk4!.originalMessagesJson).not.toContain('MSG_6_KEEP');

    // Verify Loop 3 outbound messages replaced TARGET_SEQ_4_MARKER with the summary while keeping MSG_5_KEEP & MSG_6_KEEP
    const loop3Str = JSON.stringify(anthLoop3Body!.messages);
    expect(loop3Str).toContain('Folded Target 4');
    expect(loop3Str).not.toContain('TARGET_SEQ_4_MARKER');
    expect(loop3Str).toContain('MSG_5_KEEP');
    expect(loop3Str).toContain('MSG_6_KEEP');
  });

  it('P1-08 & P1-09: Gemini strips late ctx_status after visible text, preserves thoughtSignature on mixed turn, and delivers pendingNotes on functionResponse-only tail', async () => {
    let callCount = 0;
    let turn2Body: Record<string, unknown> | null = null;
    let turn3Body: Record<string, unknown> | null = null;

    const upstream = await startMockUpstream((_req, body, res) => {
      callCount++;
      const parsed = JSON.parse(body) as Record<string, unknown>;
      res.writeHead(200, { 'content-type': 'text/event-stream' });

      if (callCount === 1) {
        // Turn 1: visible text enters passthrough FIRST, THEN late ctx_status arrives in chunk 2!
        res.write(
          `data: ${JSON.stringify({ response: { candidates: [{ content: { role: 'model', parts: [{ text: 'Working on it...' }] } }] } })}\n\n`,
        );
        res.write(
          `data: ${JSON.stringify({ response: { candidates: [{ content: { role: 'model', parts: [{ functionCall: { id: 'fc_late_st', name: 'ctx_status', args: {} } }] }, finishReason: 'STOP' }], usageMetadata: { promptTokenCount: 1000, candidatesTokenCount: 15 } } })}\n\n`,
        );
        res.end();
        return;
      }

      if (callCount === 2) {
        // Turn 2 (functionResponse-only tail!): receives queued pendingNotes from Turn 1,
        // and emits mixed turn where ctx_cache carries thoughtSignature BEFORE host read_file!
        turn2Body = parsed;
        res.write(
          `data: ${JSON.stringify({
            response: {
              candidates: [
                {
                  content: {
                    role: 'model',
                    parts: [
                      { functionCall: { id: 'fc_mix_loom', name: 'ctx_cache', args: {} }, thoughtSignature: 'SIG_CARRY_ME' },
                      { functionCall: { id: 'fc_mix_host', name: 'read_file', args: { Path: '/tmp/a.ts' } } },
                    ],
                  },
                  finishReason: 'STOP',
                },
              ],
            },
          })}\n\n`,
        );
        res.end();
        return;
      }

      turn3Body = parsed;
      res.write(
        `data: ${JSON.stringify({ response: { candidates: [{ content: { role: 'model', parts: [{ text: 'All good!' }] }, finishReason: 'STOP' }] } })}\n\n`,
      );
      res.end();
    });

    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'loom-p1-08-09-'));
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

    // Turn 1: visible text + late ctx_status -> ctx_status MUST be stripped and queued!
    const r1 = await fetch(`${proxy.url}/v1internal:streamGenerateContent?alt=sse`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-loom-session': 'gem_late_sess' },
      body: JSON.stringify({
        model: 'gemini-4-neon-high',
        request: {
          contents: [{ role: 'user', parts: [{ text: 'Start task' }] }],
          tools: [{ functionDeclarations: [{ name: 'read_file', description: 'read' }] }],
        },
      }),
    });
    const text1 = await r1.text();
    expect(r1.status).toBe(200);
    expect(text1).toContain('Working on it...');
    expect(text1).not.toContain('ctx_status'); // Never leaked to AGY!

    // Turn 2: tail message is functionResponse-only (`role: 'tool'` in canonical!) -> pendingNotes MUST attach!
    const r2 = await fetch(`${proxy.url}/v1internal:streamGenerateContent?alt=sse`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-loom-session': 'gem_late_sess' },
      body: JSON.stringify({
        model: 'gemini-4-neon-high',
        request: {
          contents: [
            { role: 'user', parts: [{ text: 'Start task' }] },
            { role: 'model', parts: [{ functionCall: { id: 'fc_prev', name: 'read_file', args: { Path: '/tmp/0' } } }] },
            { role: 'user', parts: [{ functionResponse: { id: 'fc_prev', name: 'read_file', response: { output: 'file data' } } }] },
          ],
          tools: [{ functionDeclarations: [{ name: 'read_file', description: 'read' }] }],
        },
      }),
    });
    const text2 = await r2.text();
    expect(r2.status).toBe(200);
    // Verify Turn 2 upstream received the queued ctx_status note attached onto the functionResponse tail!
    expect(JSON.stringify(turn2Body!.request)).toContain('[ContextLoom parallel tool results]');
    expect(JSON.stringify(turn2Body!.request)).toContain('ContextLoom Status');
    // Verify Turn 2 stripped ctx_cache AND carried thoughtSignature onto read_file!
    expect(text2).not.toContain('ctx_cache');
    expect(text2).toContain('read_file');
    expect(text2).toContain('SIG_CARRY_ME');

    // Turn 3: functionResponse-only tail receives queued ctx_cache note from Turn 2
    const r3 = await fetch(`${proxy.url}/v1internal:streamGenerateContent?alt=sse`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-loom-session': 'gem_late_sess' },
      body: JSON.stringify({
        model: 'gemini-4-neon-high',
        request: {
          contents: [
            { role: 'user', parts: [{ text: 'Start task' }] },
            { role: 'model', parts: [{ functionCall: { id: 'fc_mix_host', name: 'read_file', args: { Path: '/tmp/a.ts' } }, thoughtSignature: 'SIG_CARRY_ME' }] },
            { role: 'user', parts: [{ functionResponse: { id: 'fc_mix_host', name: 'read_file', response: { output: 'a.ts contents' } } }] },
          ],
        },
      }),
    });
    expect(r3.status).toBe(200);
    await r3.text();
    expect(JSON.stringify(turn3Body!.request)).toContain('ctx_cache');
  });

  it('P1-11: does NOT execute or persist ctx_ledger mutations when Anthropic SSE emits an error event', async () => {
    let calls = 0;
    const upstream = await startMockUpstream((_req, _body, res) => {
      calls++;
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      res.write(
        `event: message_start\ndata: ${JSON.stringify({ type: 'message_start', message: { id: 'msg_err', usage: { input_tokens: 100, output_tokens: 1 } } })}\n\n`,
      );
      res.write(
        `event: content_block_start\ndata: ${JSON.stringify({ type: 'content_block_start', index: 0, content_block: { type: 'tool_use', id: 'tu_led', name: 'ctx_ledger', input: {} } })}\n\n`,
      );
      res.write(
        `event: content_block_delta\ndata: ${JSON.stringify({ type: 'content_block_delta', index: 0, delta: { type: 'input_json_delta', partial_json: '{"action":"add","kind":"objective","text":"SHOULD_NOT_PERSIST"}' } })}\n\n`,
      );
      res.write(
        `event: content_block_stop\ndata: ${JSON.stringify({ type: 'content_block_stop', index: 0 })}\n\n`,
      );
      res.write(
        `event: error\ndata: ${JSON.stringify({ type: 'error', error: { type: 'overloaded_error', message: 'Overloaded' } })}\n\n`,
      );
      res.end();
    });

    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'loom-p1-11-'));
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
      headers: { 'content-type': 'application/json', 'x-loom-session': 'sess_err_guard' },
      body: JSON.stringify({
        model: 'claude-sonnet-4-6',
        stream: true,
        messages: [{ role: 'user', content: 'Do task' }],
      }),
    });
    const text = await resp.text();
    expect(calls).toBe(1); // Must NOT loop upstream again after stream error!
    expect(text).toContain('overloaded_error');
    const ledgerItems = proxy.engine.store.listLedger('sess_err_guard');
    expect(ledgerItems.some((item) => item.text.includes('SHOULD_NOT_PERSIST'))).toBe(false);
  });

  it('P1-12: Anthropic non-streaming upstream POST error mid-response is NOT replayed a second time', async () => {
    let postCount = 0;
    const upstream = await startMockUpstream((_req, _body, res) => {
      postCount++;
      res.writeHead(200, { 'content-type': 'application/json', 'content-length': '600' });
      res.write('{"id":"msg_half","content":[');
      setTimeout(() => res.socket?.destroy(), 20);
    });

    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'loom-p1-12-'));
    cleanups.push(() => fs.rmSync(tmpDir, { recursive: true, force: true }));

    const proxy = await startLoomProxy({
      port: 0,
      dataDir: tmpDir,
      defaultUpstream: upstream.url,
      injectTools: true,
      maxPreFirstByteRetries: 0,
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
        messages: [{ role: 'user', content: 'Single shot' }],
      }),
    });

    expect(resp.status).toBe(502);
    await resp.text();
    expect(postCount).toBe(1); // Strictly sent ONCE — never replayed!
  });

  it('P1-15, P1-16, P1-13 & P2-01: /v1/embeddings passes through untouched, non-loop endpoints get no ctx_* tools, previous_response_id preserves function_call_output, and OpenAI Chat usage is recorded accurately', async () => {
    const received: Array<{ path: string; raw: string }> = [];

    const upstream = await startMockUpstream((req, body, res) => {
      const p = req.url ?? '';
      received.push({ path: p, raw: body });
      res.writeHead(200, { 'content-type': 'application/json' });
      if (p.includes('/embeddings')) {
        res.end(JSON.stringify({ data: [{ embedding: [0.1, 0.2] }] }));
        return;
      }
      if (p.includes('/chat/completions')) {
        res.end(
          JSON.stringify({
            id: 'chatcmpl_1',
            choices: [{ message: { role: 'assistant', content: 'ok' } }],
            usage: { prompt_tokens: 10000, completion_tokens: 250, prompt_tokens_details: { cached_tokens: 8000 } },
          }),
        );
        return;
      }
      res.end(JSON.stringify({ id: 'resp_ok' }));
    });

    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'loom-p1-15-16-'));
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

    // 1. /v1/embeddings MUST pass through verbatim (not rewritten or cleared!)
    const embPayload = JSON.stringify({ model: 'text-embedding-3-small', input: ['hello', 'world'] });
    const rEmb = await fetch(`${proxy.url}/v1/embeddings`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: embPayload,
    });
    expect(rEmb.status).toBe(200);
    expect(received[0]!.raw).toBe(embPayload);

    // 2. OpenAI Responses with previous_response_id: NO ctx_* tools injected AND function_call_output preserved!
    const rResp = await fetch(`${proxy.url}/v1/responses`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        model: 'codex/gpt-6.3-astra',
        previous_response_id: 'resp_prev_99',
        input: [{ type: 'function_call_output', call_id: 'call_prev_1', output: 'tool result from prev turn' }],
      }),
    });
    expect(rResp.status).toBe(200);
    const forwardedResp = JSON.parse(received[1]!.raw) as Record<string, unknown>;
    expect(forwardedResp.tools).toBeUndefined();
    expect(JSON.stringify(forwardedResp.input)).toContain('call_prev_1');

    // 3. OpenAI Chat: NO ctx_* tools injected AND usage parsed accurately (input=2000, cached=8000, output=250)
    const rChat = await fetch(`${proxy.url}/v1/chat/completions`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-loom-session': 'oai_chat_sess' },
      body: JSON.stringify({
        model: 'gpt-6.3-astra',
        messages: [{ role: 'user', content: 'hello chat' }],
      }),
    });
    expect(rChat.status).toBe(200);
    const forwardedChat = JSON.parse(received[2]!.raw) as Record<string, unknown>;
    expect(forwardedChat.tools).toBeUndefined();
    const chatUsage = proxy.engine.cache.getSummary('oai_chat_sess');
    expect(chatUsage.totalRequests).toBe(1);
    expect(chatUsage.totalInputTokens).toBe(2000);
    expect(chatUsage.totalCachedTokens).toBe(8000);
    expect(chatUsage.totalOutputTokens).toBe(250);

    // 4. Gemini non-SSE generateContent JSON: NO ctx_* tools injected!
    const rGemNonSse = await fetch(`${proxy.url}/v1internal:generateContent`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        model: 'gemini-4-neon-high',
        request: { contents: [{ role: 'user', parts: [{ text: 'non-sse json' }] }] },
      }),
    });
    expect(rGemNonSse.status).toBe(200);
    const forwardedGem = JSON.parse(received[3]!.raw) as { request: Record<string, unknown> };
    expect(forwardedGem.request.tools).toBeUndefined();
  });

  it('P1-17, P2-10, P2-14 & P2-16: CloudCode sessionId isolation, host compress alias protection, full model config override, and malformed target URL returns 400 safely', async () => {
    const upstream = await startMockUpstream((req, _body, res) => {
      if ((req.url ?? '').includes('/v1/messages')) {
        // Model calls host-declared `compress` tool -> must pass through to client, NOT be hijacked as ctx_fold!
        res.writeHead(200, { 'content-type': 'text/event-stream' });
        res.write(
          `event: message_start\ndata: ${JSON.stringify({ type: 'message_start', message: { id: 'msg_cmp', usage: { input_tokens: 50, output_tokens: 1 } } })}\n\n`,
        );
        res.write(
          `event: content_block_start\ndata: ${JSON.stringify({ type: 'content_block_start', index: 0, content_block: { type: 'tool_use', id: 'tu_cmp', name: 'compress', input: {} } })}\n\n`,
        );
        res.write(
          `event: content_block_delta\ndata: ${JSON.stringify({ type: 'content_block_delta', index: 0, delta: { type: 'input_json_delta', partial_json: '{"file":"a.zip"}' } })}\n\n`,
        );
        res.write(
          `event: content_block_stop\ndata: ${JSON.stringify({ type: 'content_block_stop', index: 0 })}\n\n`,
        );
        res.write(
          `event: message_delta\ndata: ${JSON.stringify({ type: 'message_delta', delta: { stop_reason: 'tool_use' }, usage: { output_tokens: 10 } })}\n\n`,
        );
        res.write(`event: message_stop\ndata: ${JSON.stringify({ type: 'message_stop' })}\n\n`);
        res.end();
        return;
      }
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      res.end(
        `data: ${JSON.stringify({ response: { candidates: [{ content: { role: 'model', parts: [{ text: 'ok' }] }, finishReason: 'STOP' }] } })}\n\n`,
      );
    });

    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'loom-p1-17-2-16-'));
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

    // 1. P1-17: Two CloudCode requests with identical first prompt but distinct request.sessionId get distinct sessions
    for (const sid of ['cloud_s_alpha', 'cloud_s_beta']) {
      const r = await fetch(`${proxy.url}/v1internal:streamGenerateContent?alt=sse`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          model: 'gemini-4-neon-high',
          request: {
            sessionId: sid,
            contents: [{ role: 'user', parts: [{ text: 'Exact same first prompt' }] }],
          },
        }),
      });
      expect(r.status).toBe(200);
      await r.text();
    }
    const statsJson = (await (await fetch(`${proxy.url}/__loom/stats`)).json()) as { sessions: string[] };
    expect(statsJson.sessions).toContain('gem_cloud_s_alpha');
    expect(statsJson.sessions).toContain('gem_cloud_s_beta');

    // 2. P2-14: Host-declared `compress` tool is NOT hijacked as ctx_fold
    const rCmp = await fetch(`${proxy.url}/v1/messages`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        model: 'claude-sonnet-4-6',
        stream: true,
        messages: [{ role: 'user', content: 'Zip the file' }],
        tools: [{ name: 'compress', description: 'Zip archive tool', input_schema: { type: 'object' } }],
      }),
    });
    const cmpSse = await rCmp.text();
    expect(rCmp.status).toBe(200);
    expect(cmpSse).toContain('"name":"compress"');
    expect(cmpSse).toContain('tu_cmp');

    // 3. P2-16: Malformed target URL returns HTTP 400 cleanly and server stays alive
    const rBadUrl = await fetch(`${proxy.url}/loom/http://[::1:bad-url`, { method: 'GET' });
    expect(rBadUrl.status).toBe(400);
    const rHealth = await fetch(`${proxy.url}/__loom/health`);
    expect(rHealth.status).toBe(200);

    // 4. P2-10: resolveModelEngineConfig returns full merged per-model overrides
    const baseCfg = loadProxyConfig();
    const gemResolved = resolveModelEngineConfig(baseCfg, 'gemini-4-neon-high');
    expect(gemResolved.contextWindowTokens).toBe(512_000);
    expect(gemResolved.softWatermarkRatio).toBe(0.58);
    expect(gemResolved.epochMinSavingsTokens).toBe(35_000);
    const claude1m = resolveModelEngineConfig(baseCfg, 'claude-sonnet-4-6', {
      'anthropic-beta': 'context-1m-2025-08-07',
    });
    expect(claude1m.contextWindowTokens).toBe(1_000_000);
    expect(claude1m.softWatermarkRatio).toBe(0.65);
  });

  it('P1-09 (MAX_TOOL_LOOPS) & P1-23: Gemini synthesizes non-empty text at loop cap and proxy bounds tracked sessions to 32', async () => {
    const upstream = await startMockUpstream((req, _body, res) => {
      if ((req.url ?? '').includes('streamGenerateContent')) {
        // Always emit pure ctx_status so loop reaches MAX_TOOL_LOOPS
        res.writeHead(200, { 'content-type': 'text/event-stream' });
        res.end(
          `data: ${JSON.stringify({
            response: {
              candidates: [
                {
                  content: { role: 'model', parts: [{ functionCall: { id: 'fc_loop', name: 'ctx_status', args: {} } }] },
                  finishReason: 'STOP',
                },
              ],
            },
          })}\n\n`,
        );
        return;
      }
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ id: 'ok' }));
    });

    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'loom-p1-09-23-'));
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

    // 1. Gemini MAX_TOOL_LOOPS terminal frame must carry non-empty fallback text, not empty parts: []
    const rCap = await fetch(`${proxy.url}/v1internal:streamGenerateContent?alt=sse`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-loom-session': 'gem_cap_sess' },
      body: JSON.stringify({
        model: 'gemini-4-neon-high',
        request: { contents: [{ role: 'user', parts: [{ text: 'Loop forever' }] }] },
      }),
    });
    expect(rCap.status).toBe(200);
    const capText = await rCap.text();
    expect(capText).toContain('Context Loom tool loop limit reached');
    expect(capText).not.toContain('"parts":[]');
    expect(capText).not.toContain('functionCall');

    // 2. P1-23: Sending 40 distinct sessions must keep tracked session count bounded at 32
    for (let i = 0; i < 40; i++) {
      const r = await fetch(`${proxy.url}/v1/chat/completions`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-loom-session': `lru_sess_${i}` },
        body: JSON.stringify({
          model: 'gpt-6.3-astra',
          messages: [{ role: 'user', content: `turn ${i}` }],
        }),
      });
      expect(r.status).toBe(200);
      await r.text();
    }
    const statsJson = (await (await fetch(`${proxy.url}/__loom/stats`)).json()) as { sessions: string[] };
    expect(statsJson.sessions.length).toBe(32);
    expect(statsJson.sessions).not.toContain('lru_sess_0');
    expect(statsJson.sessions).toContain('lru_sess_39');
  });

  it('re-audit regressions: Gemini/Anthropic abnormal finish never executes ctx_ledger (P1-11), OpenAI conversation continuity (P1-13) & upstream session isolation (P1-17)', async () => {
    let gemCalls = 0;
    let anthCalls = 0;
    const receivedOpenAIInputs: unknown[] = [];

    const upstream1 = await startMockUpstream((req, body, res) => {
      if (req.url?.includes('streamGenerateContent')) {
        gemCalls++;
        res.writeHead(200, { 'content-type': 'text/event-stream' });
        // Emit ctx_ledger call with abnormal finishReason: MALFORMED_FUNCTION_CALL (must NOT execute or loop!)
        res.write(
          `data: ${JSON.stringify({
            response: {
              candidates: [
                {
                  content: {
                    role: 'model',
                    parts: [{ functionCall: { id: 'fc_bad', name: 'ctx_ledger', args: { action: 'add', kind: 'decision', text: 'SHOULD_NOT_PERSIST_GEM' } } }],
                  },
                  finishReason: 'MALFORMED_FUNCTION_CALL',
                },
              ],
            },
          })}\n\n`,
        );
        res.end();
        return;
      }

      if (req.url?.endsWith('/v1/messages')) {
        anthCalls++;
        res.writeHead(200, { 'content-type': 'text/event-stream' });
        // Emit ctx_ledger call with stop_reason: max_tokens (must NOT execute or loop!)
        const events = [
          { event: 'message_start', data: { type: 'message_start', message: { id: 'm_trunc', type: 'message', role: 'assistant', usage: { input_tokens: 50, output_tokens: 1 } } } },
          { event: 'content_block_start', data: { type: 'content_block_start', index: 0, content_block: { type: 'tool_use', id: 'tu_bad', name: 'ctx_ledger', input: {} } } },
          { event: 'content_block_delta', data: { type: 'content_block_delta', index: 0, delta: { type: 'input_json_delta', partial_json: JSON.stringify({ action: 'add', kind: 'decision', text: 'SHOULD_NOT_PERSIST_ANTH' }) } } },
          { event: 'content_block_stop', data: { type: 'content_block_stop', index: 0 } },
          { event: 'message_delta', data: { type: 'message_delta', delta: { stop_reason: 'max_tokens' }, usage: { output_tokens: 20 } } },
          { event: 'message_stop', data: { type: 'message_stop' } },
        ];
        for (const ev of events) res.write(`event: ${ev.event}\ndata: ${JSON.stringify(ev.data)}\n\n`);
        res.end();
        return;
      }

      if (req.url?.endsWith('/v1/responses')) {
        const parsed = JSON.parse(body);
        receivedOpenAIInputs.push(parsed.input);
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ id: 'resp_conv', output: [] }));
        return;
      }

      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ ok: true }));
    });
    cleanups.push(() => new Promise<void>((r) => upstream1.server.close(() => r())));

    const upstream2 = await startMockUpstream((_req, _body, res) => {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ id: 'resp_u2', output: [] }));
    });
    cleanups.push(() => new Promise<void>((r) => upstream2.server.close(() => r())));

    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'loom-reaudit-'));
    cleanups.push(() => fs.rmSync(tmpDir, { recursive: true, force: true }));

    const proxy = await startLoomProxy({
      port: 0,
      dataDir: tmpDir,
      defaultUpstream: upstream1.url,
      injectTools: true,
    });
    cleanups.push(async () => {
      await proxy.close();
      proxy.engine.store.close();
    });

    // 1. P1-11 Gemini abnormal finishReason
    const rGem = await fetch(`${proxy.url}/v1internal:streamGenerateContent?alt=sse`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-loom-session': 'sess_gem_abn' },
      body: JSON.stringify({ model: 'gemini-4-neon-high', request: { contents: [{ role: 'user', parts: [{ text: 'hi' }] }] } }),
    });
    await rGem.text();
    expect(gemCalls).toBe(1);
    expect(proxy.engine.ledger.list('sess_gem_abn').some((e) => e.text.includes('SHOULD_NOT_PERSIST_GEM'))).toBe(false);

    // 2. P1-11 Anthropic max_tokens stop_reason
    const rAnth = await fetch(`${proxy.url}/v1/messages`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-loom-session': 'sess_anth_abn' },
      body: JSON.stringify({ model: 'claude-sonnet-4-6', stream: true, messages: [{ role: 'user', content: 'hi' }] }),
    });
    await rAnth.text();
    expect(anthCalls).toBe(1);
    expect(proxy.engine.ledger.list('sess_anth_abn').some((e) => e.text.includes('SHOULD_NOT_PERSIST_ANTH'))).toBe(false);

    // 3. P1-13 OpenAI Responses with string `conversation` AND object `conversation: { id }` keeps orphan function_call_output
    for (const conv of ['conv_str_1', { id: 'conv_obj_2' }]) {
      const rConv = await fetch(`${proxy.url}/v1/responses`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          model: 'gpt-6.3-astra',
          conversation: conv,
          input: [{ type: 'function_call_output', call_id: 'remote_call_1', output: 'remote tool output' }],
        }),
      });
      expect(rConv.status).toBe(200);
      await rConv.text();
    }
    expect(receivedOpenAIInputs.length).toBe(2);
    expect((receivedOpenAIInputs[0] as Array<Record<string, unknown>>).length).toBe(1);
    expect((receivedOpenAIInputs[1] as Array<Record<string, unknown>>).length).toBe(1);

    // 4. P1-17 Same first prompt across distinct upstreams gets distinct sessions
    for (const up of [upstream1.url, upstream2.url]) {
      const rUp = await fetch(`${proxy.url}/loom/${up}/v1/chat/completions`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ model: 'gpt-6.2-sol', messages: [{ role: 'user', content: 'Same greeting across upstreams' }] }),
      });
      expect(rUp.status).toBe(200);
      await rUp.text();
    }
    const statsJson = (await (await fetch(`${proxy.url}/__loom/stats`)).json()) as { sessions: string[] };
    const convSessions = statsJson.sessions.filter((s) => s.includes('conv_str_1') || s.includes('conv_obj_2'));
    expect(convSessions.length).toBe(2);
    const fallbackSessions = statsJson.sessions.filter((s) => s.startsWith('sess_') && !s.includes('abn'));
    expect(fallbackSessions.length).toBe(2);
  });
});

import { spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';
import { buildToolActivityEvent } from '../src/activity.js';
import { resolveTargetUrl, startLoomProxy } from '../src/server.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, '..', '..', '..');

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
      const addr = server.address() as net.AddressInfo;
      resolve({ server, url: `http://127.0.0.1:${addr.port}` });
    });
  });
}

function listenUnixSocket(sockPath: string): Promise<{ server: net.Server; events: Array<Record<string, unknown>> }> {
  return new Promise((resolve, reject) => {
    const events: Array<Record<string, unknown>> = [];
    const server = net.createServer((peer) => {
      let buf = '';
      peer.setEncoding('utf8');
      peer.on('data', (c) => (buf += c));
      peer.on('end', () => {
        try {
          events.push(JSON.parse(buf) as Record<string, unknown>);
        } catch {
          // ignore
        }
      });
    });
    server.once('error', reject);
    server.listen(sockPath, () => resolve({ server, events }));
  });
}

async function waitFor<T>(fn: () => T | undefined, timeoutMs = 3000): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const v = fn();
    if (v) return v;
    await new Promise((r) => setTimeout(r, 25));
  }
  throw new Error('Timed out waiting for condition');
}

describe('Context Loom local activity channel & Orca wrappers', () => {
  const cleanups: Array<() => Promise<void> | void> = [];

  afterEach(async () => {
    delete process.env.CONTEXT_LOOM_ACTIVITY_DIR;
    delete process.env.CONTEXT_LOOM_LEGACY_ACTIVITY_DIR;
    for (const fn of cleanups.splice(0).reverse()) {
      await fn();
    }
  });

  it('parses /loom-act, /bili, and /t3-bili activity routes cleanly', () => {
    const nonce = 'a'.repeat(32);
    const r1 = resolveTargetUrl(`/loom-act/${nonce}/bili/https://example.com/v1internal:streamGenerateContent?alt=sse`, {});
    expect(r1?.targetUrl).toBe('https://example.com/v1internal:streamGenerateContent?alt=sse');
    expect(r1?.activityChannel).toEqual({ kind: 'loom', nonce });

    const r2 = resolveTargetUrl(`/t3-bili/${nonce}/bili/https://example.com/v1internal:streamGenerateContent`, {});
    expect(r2?.activityChannel).toEqual({ kind: 't3_bili', nonce });

    const r3 = resolveTargetUrl('/bili/https://example.com/v1internal:streamGenerateContent', {});
    expect(r3?.targetUrl).toBe('https://example.com/v1internal:streamGenerateContent');
    expect(r3?.activityChannel).toBeUndefined();
  });

  it('emits mask (only on new epoch), fold, restore, and legacy t3-bili events over Unix Domain Socket', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'loom-act-test-'));
    const actDir = path.join(tmpDir, 'act');
    const legacyDir = path.join(tmpDir, 'legacy');
    fs.mkdirSync(actDir, { mode: 0o700 });
    fs.mkdirSync(legacyDir, { mode: 0o700 });
    process.env.CONTEXT_LOOM_ACTIVITY_DIR = actDir;
    process.env.CONTEXT_LOOM_LEGACY_ACTIVITY_DIR = legacyDir;
    cleanups.push(() => fs.rmSync(tmpDir, { recursive: true, force: true }));

    const loomNonce = randomBytes(16).toString('hex');
    const legacyNonce = randomBytes(16).toString('hex');
    const loomSock = await listenUnixSocket(path.join(actDir, `${loomNonce}.sock`));
    const legacySock = await listenUnixSocket(path.join(legacyDir, `${legacyNonce}.sock`));
    cleanups.push(() => new Promise<void>((r) => loomSock.server.close(() => r())));
    cleanups.push(() => new Promise<void>((r) => legacySock.server.close(() => r())));

    let gemCall = 0;
    const upstream = await startMockUpstream((_req, _body, res) => {
      gemCall++;
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      if (gemCall === 1) {
        // Turn 1: model calls ctx_fold on seq 1-2
        res.write(
          `data: ${JSON.stringify({
            response: {
              candidates: [
                {
                  content: {
                    role: 'model',
                    parts: [
                      {
                        functionCall: {
                          id: 'fc_fold',
                          name: 'ctx_fold',
                          args: {
                            ranges: [{ startSeq: 1, endSeq: 2, topic: 'Initial scan', summary: 'Scanned baseline docs.' }],
                          },
                        },
                      },
                    ],
                  },
                  finishReason: 'STOP',
                },
              ],
            },
          })}\n\n`,
        );
      } else if (gemCall === 2) {
        // Loop 2: model calls ctx_search
        res.write(
          `data: ${JSON.stringify({
            response: {
              candidates: [
                {
                  content: {
                    role: 'model',
                    parts: [
                      {
                        functionCall: {
                          id: 'fc_search',
                          name: 'ctx_search',
                          args: { query: 'HUGE_FILE_TOKEN' },
                        },
                      },
                    ],
                  },
                  finishReason: 'STOP',
                },
              ],
            },
          })}\n\n`,
        );
      } else {
        res.write(
          `data: ${JSON.stringify({
            response: {
              candidates: [{ content: { role: 'model', parts: [{ text: 'All done.' }] }, finishReason: 'STOP' }],
            },
          })}\n\n`,
        );
      }
      res.end();
    });
    cleanups.push(() => new Promise<void>((r) => upstream.server.close(() => r())));

    const proxy = await startLoomProxy({
      port: 0,
      dataDir: path.join(tmpDir, 'db'),
      injectTools: true,
      engine: {
        autoMaskMode: 'auto',
        minMaskContextRatio: 0,
        minMaskContextTokens: 0,
        minToolsBetweenEpochs: 0,
        keepRecentToolResults: 1,
        minMaskObservationTokens: 200,
        epochMinSavingsTokens: 200,
      },
    });
    cleanups.push(async () => {
      await proxy.close();
      proxy.engine.store.close();
    });

    const bigOutput = Array.from({ length: 80 }, (_, i) => `HUGE_FILE_TOKEN_LINE_${i} = baseline_value_${i}`).join('\n');
    const hostConvUuid = '11111111-2222-4333-8444-555555555555';
    const makePayload = (sessionId: string) => ({
      model: 'gemini-4-neon-high',
      request: {
        sessionId,
        systemInstruction: {
          parts: [{ text: `<user_information>\nConversation ID: ${hostConvUuid}\n</user_information>` }],
        },
        contents: [
          { role: 'user', parts: [{ text: 'Step 1' }] },
          { role: 'model', parts: [{ text: 'Acknowledged step 1' }] },
          { role: 'model', parts: [{ functionCall: { id: 'c1', name: 'read_file', args: { Path: '/repo/a.ts' } } }] },
          { role: 'user', parts: [{ functionResponse: { id: 'c1', name: 'read_file', response: { output: bigOutput } } }] },
          { role: 'model', parts: [{ functionCall: { id: 'c2', name: 'read_file', args: { Path: '/repo/b.ts' } } }] },
          { role: 'user', parts: [{ functionResponse: { id: 'c2', name: 'read_file', response: { output: 'recent hot output' } } }] },
          { role: 'user', parts: [{ text: 'Now summarize and fold' }] },
        ],
      },
    });

    // 1. Native /loom-act/<nonce> route: triggers mask + fold + search
    const r1 = await fetch(
      `${proxy.url}/loom-act/${loomNonce}/loom/${upstream.url}/v1internal:streamGenerateContent?alt=sse`,
      {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(makePayload('act_sess_1')),
      },
    );
    expect(r1.status).toBe(200);
    expect(await r1.text()).toContain('All done.');

    await waitFor(() => (loomSock.events.length >= 3 ? true : undefined));
    const kinds = loomSock.events.map((e) => e.kind);
    expect(kinds).toContain('mask');
    expect(kinds).toContain('fold');
    expect(kinds).toContain('search');

    const maskEv = loomSock.events.find((e) => e.kind === 'mask')!;
    expect(maskEv.count).toBe(1);
    expect(Number(maskEv.estimatedSaved)).toBeGreaterThan(200);

    const foldEv = loomSock.events.find((e) => e.kind === 'fold')!;
    expect(foldEv.failed).toBe(false);
    expect(foldEv.count).toBe(1);
    expect(foldEv.sessionId).toBe(hostConvUuid);

    // Verify K/M formatted token savings parsing for ctx_fold
    const parsedFoldK = buildToolActivityEvent(
      'ctx_fold',
      {},
      'Fold complete: 2 committed, 0 skipped, ~55.9K tokens saved.\n  + blk_a (seq 28-40): saved ~20.1K tok',
      false,
    );
    expect(parsedFoldK?.estimatedSaved).toBe(55900);
    expect(parsedFoldK?.ranges).toEqual(['seq 28\u201340']);

    // 2. Steady-state repeat request must NOT emit a duplicate mask event
    const beforeSteadyCount = loomSock.events.length;
    const r2 = await fetch(
      `${proxy.url}/loom-act/${loomNonce}/loom/${upstream.url}/v1internal:streamGenerateContent?alt=sse`,
      {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(makePayload('act_sess_1')),
      },
    );
    await r2.text();
    await new Promise((r) => setTimeout(r, 100));
    expect(loomSock.events.length).toBe(beforeSteadyCount);

    // 3. Legacy /t3-bili/<nonce>/bili/ route emits backward-compatible payload (<= 512 bytes)
    const rLegacy = await fetch(
      `${proxy.url}/t3-bili/${legacyNonce}/bili/${upstream.url}/v1internal:streamGenerateContent?alt=sse`,
      {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(makePayload('act_sess_legacy')),
      },
    );
    await rLegacy.text();
    await waitFor(() => (legacySock.events.length >= 1 ? true : undefined));
    expect(legacySock.events[0]!.blocks).toBe(1);
    expect(legacySock.events[0]!.failed).toBe(false);
    expect(Number(legacySock.events[0]!.estimatedSaved)).toBeGreaterThan(200);
  });

  it('scripts/agy-with-loom-activity.mjs rewrites CLOUD_CODE_URL, emits Orca tool_call updates, and cleans up socket', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'loom-agy-wrap-'));
    const actDir = path.join(tmpDir, 'sockets');
    fs.mkdirSync(actDir, { mode: 0o700 });
    cleanups.push(() => fs.rmSync(tmpDir, { recursive: true, force: true }));

    // Fake agy ACP binary that prints its received CLOUD_CODE_URL and waits for stdin EOF
    const fakeAgy = path.join(tmpDir, 'fake-agy.mjs');
    fs.writeFileSync(
      fakeAgy,
      `#!/usr/bin/env node
import { createInterface } from 'node:readline';
const rl = createInterface({ input: process.stdin });
rl.on('line', (line) => {
  const msg = JSON.parse(line);
  if (msg.method === 'session/prompt') {
    process.stdout.write(JSON.stringify({ jsonrpc: '2.0', method: 'debug/env', params: { cloudUrl: process.env.CLOUD_CODE_URL } }) + '\\n');
  } else if (msg.method === 'test/finish') {
    process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.params.promptId, result: { ok: true } }) + '\\n');
    rl.close();
  }
});
`,
      { mode: 0o755 },
    );

    const wrapper = path.join(REPO_ROOT, 'scripts', 'agy-with-loom-activity.mjs');
    const child = spawn(process.execPath, [wrapper, 'acp'], {
      env: {
        ...process.env,
        ORCA_LOOM_AGY_BIN: fakeAgy,
        ORCA_STRUCTURED_SESSION: '1',
        CLOUD_CODE_URL: 'http://127.0.0.1:18790/bili/https://daily-cloudcode-pa.googleapis.com',
        CONTEXT_LOOM_ACTIVITY_DIR: actDir,
      },
      stdio: ['pipe', 'pipe', 'pipe'],
    });

    const lines: Array<Record<string, unknown>> = [];
    let outBuf = '';
    child.stdout.setEncoding('utf8');
    child.stdout.on('data', (chunk) => {
      outBuf += chunk;
      let idx: number;
      while ((idx = outBuf.indexOf('\n')) !== -1) {
        const line = outBuf.slice(0, idx).trim();
        outBuf = outBuf.slice(idx + 1);
        if (line) lines.push(JSON.parse(line) as Record<string, unknown>);
      }
    });

    // Start an active ACP prompt turn
    child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: 42, method: 'session/prompt', params: { sessionId: 's_orca_1' } }) + '\n');

    const envMsg = await waitFor(() => lines.find((m) => m.method === 'debug/env'));
    const rewrittenUrl = String((envMsg.params as { cloudUrl: string }).cloudUrl);
    const nonceMatch = /^http:\/\/127\.0\.0\.1:18790\/loom-act\/([a-f0-9]{32})\/bili\/https:\/\/daily-cloudcode-pa\.googleapis\.com$/.exec(rewrittenUrl);
    expect(nonceMatch).not.toBeNull();
    const sockPath = path.join(actDir, `${nonceMatch![1]}.sock`);
    expect(fs.existsSync(sockPath)).toBe(true);

    // Push a rich mask activity event into the wrapper's live Unix socket
    await new Promise<void>((resolve, reject) => {
      const sock = net.createConnection({ path: sockPath }, () => {
        sock.end(JSON.stringify({ v: 1, kind: 'mask', failed: false, count: 7, estimatedSaved: 44135, detail: 'detail body' }), 'utf8', resolve);
      });
      sock.on('error', reject);
    });

    const updateMsg = await waitFor(() => lines.find((m) => m.method === 'session/update'));
    const update = (updateMsg.params as { sessionId: string; update: Record<string, unknown> }).update;
    expect((updateMsg.params as { sessionId: string }).sessionId).toBe('s_orca_1');
    expect(update.sessionUpdate).toBe('tool_call');
    expect(update.title).toBe('context-loom');
    expect(update.status).toBe('completed');
    expect((update.rawInput as { command: string }).command).toBe('归档 7 条输出 · 约省 44,135 tokens');

    // Start a SECOND concurrent ACP session on the same shared process:
    // events carrying explicit sessionId MUST route cleanly to the matching session without dropping!
    child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: 43, method: 'session/prompt', params: { sessionId: 's_orca_2' } }) + '\n');
    await waitFor(() => (lines.filter((m) => m.method === 'debug/env').length >= 2 ? true : undefined));

    // 1) Ambiguous event without sessionId MUST be dropped when 2 sessions are active
    await new Promise<void>((resolve, reject) => {
      const sock = net.createConnection({ path: sockPath }, () => {
        sock.end(JSON.stringify({ v: 1, kind: 'fold', failed: false, count: 1, estimatedSaved: 1000 }), 'utf8', resolve);
      });
      sock.on('error', reject);
    });
    // 2) Targeted event with sessionId='s_orca_2' MUST land cleanly in s_orca_2
    await new Promise<void>((resolve, reject) => {
      const sock = net.createConnection({ path: sockPath }, () => {
        sock.end(
          JSON.stringify({
            v: 1,
            kind: 'fold',
            sessionId: 's_orca_2',
            failed: false,
            count: 2,
            estimatedSaved: 55900,
            ranges: ['seq 28\u201340'],
          }),
          'utf8',
          resolve,
        );
      });
      sock.on('error', reject);
    });

    const routedUpdate = await waitFor(() =>
      lines.find((m) => m.method === 'session/update' && (m.params as { sessionId?: string })?.sessionId === 's_orca_2'),
    );
    const routedPayload = (routedUpdate.params as { update: Record<string, unknown> }).update;
    expect((routedPayload.rawInput as { command: string }).command).toBe(
      '折叠上下文 · 约省 55,900 tokens · 2 块 · seq 28–40',
    );
    // Ensure the ambiguous event did NOT leak into s_orca_1
    expect(lines.filter((m) => m.method === 'session/update').length).toBe(2);

    // Finish child and assert socket is cleaned up on exit
    child.stdin.write(JSON.stringify({ jsonrpc: '2.0', method: 'test/finish', params: { promptId: 42 } }) + '\n');
    child.stdin.write(JSON.stringify({ jsonrpc: '2.0', method: 'test/finish', params: { promptId: 43 } }) + '\n');
    child.stdin.end();
    await new Promise<void>((resolve) => child.once('close', () => resolve()));
    expect(fs.existsSync(sockPath)).toBe(false);
  });

  it('scripts/pi-with-loom-activity.mjs formats ctx_* tool calls cleanly without touching host tools', async () => {
    const mod = await import(path.join(REPO_ROOT, 'scripts', 'pi-with-loom-activity.mjs'));
    const rewrite = mod.createPiLineRewriter() as (line: string) => string;

    const startLine = JSON.stringify({
      type: 'tool_execution_start',
      toolCallId: 'tc_1',
      toolName: 'ctx_fold',
      args: { ranges: [{ startSeq: 2, endSeq: 12 }] },
    });
    const outStart = JSON.parse(rewrite(startLine));
    expect(outStart.toolName).toBe('context-loom');
    expect(outStart.args.command).toBe('折叠上下文 · 折叠中 · seq 2–12');

    const endLine = JSON.stringify({
      type: 'tool_execution_end',
      toolCallId: 'tc_1',
      toolName: 'ctx_fold',
      isError: false,
      result: { content: [{ type: 'text', text: 'Folded 1 committed (~10,400 tokens saved), 0 skipped:\n- blk_2_12_abc123 (seq 2-12)' }] },
    });
    const outEnd = JSON.parse(rewrite(endLine));
    expect(outEnd.toolName).toBe('context-loom');
    expect(outEnd.args.command).toBe('折叠上下文 · 约省 10,400 tokens · 1 块 · seq 2–12');

    const bashLine = JSON.stringify({ type: 'tool_execution_start', toolCallId: 'tc_2', toolName: 'bash', args: { command: 'ls' } });
    expect(rewrite(bashLine)).toBe(bashLine);

    // Also verify ctx_prune start & end formatting
    const pruneStart = JSON.parse(
      rewrite(
        JSON.stringify({
          type: 'tool_execution_start',
          toolCallId: 'tc_3',
          toolName: 'ctx_prune',
          args: { seqs: [3, 5], items: [{ seq: 7, note: 'ok' }] },
        }),
      ),
    );
    expect(pruneStart.toolName).toBe('context-loom');
    expect(pruneStart.args.command).toBe('卸载输出 · seq 3、seq 5、seq 7');

    const pruneEnd = JSON.parse(
      rewrite(
        JSON.stringify({
          type: 'tool_execution_end',
          toolCallId: 'tc_3',
          toolName: 'ctx_prune',
          isError: false,
          result: {
            content: [
              {
                type: 'text',
                text: 'Prune complete: 2 pruned, 0 skipped, ~14.2K tokens saved.\n  + seq 3 -> obs_111: saved ~8.0K tok\n  + seq 5 -> obs_222: saved ~6.2K tok',
              },
            ],
          },
        }),
      ),
    );
    expect(pruneEnd.toolName).toBe('context-loom');
    expect(pruneEnd.args.command).toBe('卸载 2 条输出 · 约省 14,200 tokens · seq 3、seq 5');

    // Also verify agy-with-loom-activity.mjs formatLoomActivity for prune events
    const agyMod = await import(path.join(REPO_ROOT, 'scripts', 'agy-with-loom-activity.mjs'));
    const formatted = agyMod.formatLoomActivity({
      v: 1,
      kind: 'prune',
      failed: false,
      count: 3,
      estimatedSaved: 28400,
      ranges: ['seq 3', 'seq 7', 'seq 11'],
    });
    expect(formatted.orcaSummary).toBe('卸载 3 条输出 · 约省 28,400 tokens · seq 3、seq 7、seq 11');
  });

  it('commits a batch above the savings threshold in the Gemini SSE loop with prune activity', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'loom-prune-e2e-'));
    const actDir = path.join(tmpDir, 'act');
    fs.mkdirSync(actDir, { mode: 0o700 });
    process.env.CONTEXT_LOOM_ACTIVITY_DIR = actDir;
    cleanups.push(() => fs.rmSync(tmpDir, { recursive: true, force: true }));

    const nonce = randomBytes(16).toString('hex');
    const sock = await listenUnixSocket(path.join(actDir, `${nonce}.sock`));
    cleanups.push(() => new Promise<void>((r) => sock.server.close(() => r())));

    let call = 0;
    const receivedBodies: string[] = [];
    const upstream = await startMockUpstream((_req, body, res) => {
      call++;
      receivedBodies.push(body);
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      if (call === 1) {
        // Model proactively prunes seq 2 (big log) with a 1-line distilled note
        res.write(
          `data: ${JSON.stringify({
            response: {
              candidates: [
                {
                  content: {
                    role: 'model',
                    parts: [
                      {
                        functionCall: {
                          id: 'fc_prune_1',
                          name: 'ctx_prune',
                          args: {
                            items: [{ seq: 3, note: 'All 42 shard checks passed cleanly' }],
                            reason: 'noise',
                          },
                        },
                      },
                    ],
                  },
                  finishReason: 'STOP',
                },
              ],
            },
          })}\n\n`,
        );
      } else {
        res.write(
          `data: ${JSON.stringify({
            response: {
              candidates: [{ content: { role: 'model', parts: [{ text: 'Pruned noisy log.' }] }, finishReason: 'STOP' }],
            },
          })}\n\n`,
        );
      }
      res.end();
    });
    cleanups.push(() => new Promise<void>((r) => upstream.server.close(() => r())));

    // Exercise immediate commit by exceeding 40K savings without crossing the emergency watermark.
    const proxy = await startLoomProxy({
      port: 0,
      dataDir: path.join(tmpDir, 'db'),
      injectTools: true,
      engine: { firstTimeOffloadEnabled: false },
    });
    cleanups.push(async () => {
      await proxy.close();
      proxy.engine.store.close();
    });

    const bigLog = 'verbose_shard_ok_line\n'.repeat(7500);
    const resp = await fetch(
      `${proxy.url}/loom-act/${nonce}/loom/${upstream.url}/v1internal:streamGenerateContent?alt=sse`,
      {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          model: 'gemini-4-neon-high',
          request: {
            sessionId: 'manual_e2e_1',
            contents: [
              { role: 'user', parts: [{ text: 'Run checks' }] },
              { role: 'model', parts: [{ functionCall: { id: 'c_log', name: 'run_command', args: { CommandLine: 'npm test' } } }] },
              { role: 'user', parts: [{ functionResponse: { id: 'c_log', name: 'run_command', response: { output: bigLog } } }] },
              { role: 'user', parts: [{ text: 'Clean up finished log' }] },
            ],
          },
        }),
      },
    );
    expect(resp.status).toBe(200);
    expect(await resp.text()).toContain('Pruned noisy log.');

    // Turn 1 upstream request MUST contain full raw bigLog (0 automatic masking!)
    expect(receivedBodies[0]).toContain('verbose_shard_ok_line');
    // Turn 2 upstream request (after ctx_prune) MUST replace it with the model's 1-line note!
    expect(receivedBodies[1]).toContain('All 42 shard checks passed cleanly');
    expect(receivedBodies[1]).not.toContain('verbose_shard_ok_line');

    // Unix socket MUST receive ONLY `prune` event (NO automatic `mask` event!)
    await waitFor(() => (sock.events.length >= 1 ? true : undefined));
    expect(sock.events.some((e) => e.kind === 'mask')).toBe(false);
    const pruneEv = sock.events.find((e) => e.kind === 'prune');
    expect(pruneEv).toBeTruthy();
    expect(pruneEv!.count).toBe(1);
    expect(pruneEv!.failed).toBe(false);
  });

  it('formats ctx_ledger activity events as concise 任务备忘 labels', () => {
    const listEv = buildToolActivityEvent('ctx_ledger', { action: 'list' }, '[ContextLoom Active Ledger]\nOpen Objectives:\n- demo', false);
    expect(listEv).toMatchObject({ kind: 'ledger', target: '查看', failed: false });

    const addEv = buildToolActivityEvent('ctx_ledger', { action: 'add', kind: 'decision', text: '保持纯主动模式' }, 'Added', false);
    expect(addEv).toMatchObject({ kind: 'ledger', target: '新增 决定 · 保持纯主动模式', failed: false });

    const doneEv = buildToolActivityEvent('ctx_ledger', { action: 'complete', id: 'obj_1234' }, 'Completed', false);
    expect(doneEv).toMatchObject({ kind: 'ledger', target: '完成 obj_1234', failed: false });
  });
});

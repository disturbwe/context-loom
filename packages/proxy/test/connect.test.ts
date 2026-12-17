import { execFileSync } from 'node:child_process';
import { once } from 'node:events';
import fs from 'node:fs';
import http from 'node:http';
import https from 'node:https';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import tls from 'node:tls';
import { afterEach, beforeAll, expect, it, vi } from 'vitest';
import { startLoomProxy } from '@context-loom/proxy';

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'loom-connect-'));
const key = path.join(dir, 'key.pem');
const cert = path.join(dir, 'cert.pem');
const cleanups: Array<() => void | Promise<void>> = [];

beforeAll(() => {
  execFileSync('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-days', '1',
    '-subj', '/CN=localhost', '-keyout', key, '-out', cert], { stdio: 'ignore' });
  return () => fs.rmSync(dir, { recursive: true, force: true });
});

afterEach(async () => {
  vi.restoreAllMocks();
  while (cleanups.length) await cleanups.pop()?.();
});

async function listen(server: net.Server) {
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  cleanups.push(() => { server.close(); });
  return (server.address() as net.AddressInfo).port;
}

async function setup(handler: http.RequestListener, timeout = false) {
  const seen = { connects: [] as string[], direct: 0, requests: 0, closed: 0 };
  const port = await listen(net.createServer((socket) => {
    seen.direct++;
    socket.destroy();
  }));
  const ca = fs.readFileSync(cert);
  const connect = tls.connect;
  // Trust only the temporary test CA on the tunnel, retaining hostname verification.
  vi.spyOn(tls, 'connect').mockImplementation(((options: tls.ConnectionOptions) => {
    const socket = connect({ ...options, ca });
    socket.once('close', () => seen.closed++);
    if (timeout) {
      // Accelerate the configured pre-header timer only if the proxy actually arms it.
      const setTimeout = socket.setTimeout.bind(socket);
      vi.spyOn(socket, 'setTimeout').mockImplementation((ms, callback) =>
        setTimeout(ms === 65_000 ? 50 : ms, callback));
    }
    return socket;
  }) as typeof tls.connect);
  const upstream = https.createServer({ cert: ca, key: fs.readFileSync(key) }, (req, res) => {
    seen.requests++;
    handler(req, res);
  });
  const upstreamPort = await listen(upstream);
  const proxy = http.createServer();
  proxy.on('connect', (req, socket) => {
    seen.connects.push(req.url!);
    const target = net.connect(upstreamPort, '127.0.0.1', () => {
      socket.write('HTTP/1.1 200 Connection Established\r\n\r\n');
      socket.pipe(target).pipe(socket);
    });
    socket.once('close', () => target.destroy());
    target.once('close', () => socket.destroy());
    cleanups.push(() => { socket.destroy(); target.destroy(); });
  });
  const proxyPort = await listen(proxy);
  const loom = await startLoomProxy({
    host: '127.0.0.1',
    port: 0,
    dataDir: dir,
    maxPreFirstByteRetries: 0,
    upstreamProxy: `http://127.0.0.1:${proxyPort}`,
  });
  cleanups.push(() => {
    loom.server.closeAllConnections();
    return loom.close();
  });
  const host = `localhost.:${port}`;
  return { seen, host, url: `${loom.url}/loom/https://${host}/stream?q=1` };
}

it('delivers the POST and incremental SSE on one CONNECT socket without dialing the target', async () => {
  let finish!: () => void;
  let received = '';
  const { seen, host, url } = await setup(async (req, res) => {
    received = `${req.method} ${req.url} ${req.headers.host} `;
    for await (const chunk of req) received += chunk;
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    res.write('data: first\n\n');
    finish = () => res.end('data: last\n\n');
  });
  const response = await fetch(url, { method: 'POST', body: 'hello', signal: AbortSignal.timeout(2500) });
  expect({ ...seen, status: response.status }).toMatchObject({ connects: [host], direct: 0, requests: 1, status: 200 });
  expect(received).toBe(`POST /stream?q=1 ${host} hello`);
  const reader = response.body!.pipeThrough(new TextDecoderStream()).getReader();
  expect((await reader.read()).value).toBe('data: first\n\n');
  finish();
  expect((await reader.read()).value).toBe('data: last\n\n');
  expect((await reader.read()).done).toBe(true);
  await vi.waitFor(() => expect(seen.closed).toBe(1));
});

it('rejects a trusted tunnel certificate for the wrong hostname', async () => {
  const { seen, url } = await setup((_, res) => res.end());
  const response = await fetch(url.replace('localhost.', 'wrong.invalid'), { signal: AbortSignal.timeout(2500) });
  expect(response.status).toBe(502);
  expect(await response.text()).toMatch(/does not match certificate/i);
  await vi.waitFor(() => expect(seen).toMatchObject({ requests: 0, direct: 0, closed: 1 }));
});

it('closes the tunnel on pre-header timeout', async () => {
  const { seen, url } = await setup(() => {}, true);
  const response = await fetch(url, { signal: AbortSignal.timeout(2500) });
  expect(response.status).toBe(502);
  expect(await response.text()).toContain('Upstream request timeout');
  await vi.waitFor(() => expect(seen).toMatchObject({ requests: 1, direct: 0, closed: 1 }));
});

it('releases the tunnel when the client cancels SSE', async () => {
  const { seen, url } = await setup((_, res) => res.write('data: first\n\n'));
  const response = await fetch(url, { signal: AbortSignal.timeout(2500) });
  expect(response.status).toBe(200);
  await response.body!.cancel();
  await vi.waitFor(() => expect(seen).toMatchObject({ requests: 1, direct: 0, closed: 1 }));
});

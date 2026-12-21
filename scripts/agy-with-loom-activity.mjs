#!/usr/bin/env node
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { lstatSync, mkdirSync, rmSync } from 'node:fs';
import { createServer } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { createInterface } from 'node:readline';

const upstream =
  process.env.ORCA_LOOM_AGY_BIN || path.join(os.homedir(), '.local', 'share', 'orca', 'agy-runtime', 'agy');
const proxyOrigin = (process.env.CONTEXT_LOOM_PROXY_ORIGIN || 'http://127.0.0.1:18790').replace(/\/+$/, '');
const args = process.argv.slice(2);
const env = { ...process.env };
delete env.ORCA_LOOM_AGY_DISPATCHED;
delete env.ORCA_BILI_AGY_DISPATCHED;

const prompts = new Map();
let listener;
let socketPath;

const legacyFailureReasons = new Map([
  ['gate:cannot-anchor', '消息范围无法定位'],
  ['gate:none-resolved', '消息范围无法定位'],
  ['superseded-ref', '消息编号已失效'],
  ['gate:no-visible-context', '当前没有可折叠的上下文'],
  ['gate:already-compressed', '所选范围已经压缩'],
  ['gate:too-small', '所选范围太短'],
  ['gate:summary-length', '摘要长度超限'],
  ['gate:source-requirements', '原文证据校验未通过'],
  ['gate:no-net-shrink', '摘要未能缩小上下文'],
  ['gate:coverage-regression', '摘要覆盖校验未通过'],
  ['out-of-recommendation', '所选范围不可折叠'],
  ['stub-resubmission', '提交的是摘要预览片段'],
  ['unprompted', '本轮未开放压缩'],
]);

function formatTokens(n) {
  return Number.isSafeInteger(n) && n > 0 ? `约省 ${n.toLocaleString('en-US')} tokens` : undefined;
}

function formatLegacyBiliEvent(event) {
  const { blocks, failed, ranges, estimatedSaved, reason } = event;
  if (!Number.isSafeInteger(blocks) || blocks < 0 || typeof failed !== 'boolean' || (!failed && blocks === 0)) {
    return null;
  }
  const spans = Array.isArray(ranges)
    ? ranges.slice(0, 3).filter((s) => typeof s === 'string' && /^[mb]\d{1,12}–[mb]\d{1,12}$/.test(s))
    : [];
  const outcome = failed ? (blocks ? '部分成功' : '失败') : '成功';
  const cause = !failed ? undefined : legacyFailureReasons.get(reason) ?? (blocks ? '部分范围未压缩' : '未生成压缩块');
  const savings = formatTokens(estimatedSaved);
  const shortCount = blocks > 0 ? `${blocks} 块` : undefined;
  const coverage = spans.length ? spans.join('、') + (blocks > spans.length ? ' 等' : '') : undefined;
  const orcaSummary = ['压缩上下文', failed ? outcome : undefined, cause, savings, shortCount, coverage]
    .filter(Boolean)
    .join(' · ');
  const text = [outcome, cause, savings, shortCount, coverage && `范围 ${coverage}`].filter(Boolean).join('\n');
  return { title: orcaSummary, orcaSummary, text, failed };
}

/**
 * Formats Context Loom structured IPC activity into an Orca/ACP tool_call card.
 * Keeps key numbers/targets up front because Orca single-line cards truncate around ~80 chars.
 */
export function formatLoomActivity(event) {
  if (!event || typeof event !== 'object') return null;

  // Backward-compatible legacy bili payload
  if (!event.kind && typeof event.blocks === 'number') {
    return formatLegacyBiliEvent(event);
  }

  const failed = Boolean(event.failed);
  const count = Number.isSafeInteger(event.count) ? event.count : undefined;
  const savings = formatTokens(event.estimatedSaved);
  const ranges = Array.isArray(event.ranges)
    ? event.ranges.filter((r) => typeof r === 'string' && r.length <= 40).slice(0, 3)
    : [];
  const coverage = ranges.length > 0 ? ranges.join('、') : undefined;
  const target = typeof event.target === 'string' && event.target.trim() ? event.target.trim() : undefined;
  const reason = typeof event.reason === 'string' && event.reason.trim() ? event.reason.trim() : undefined;
  const detail = typeof event.detail === 'string' && event.detail.trim() ? event.detail.trim() : undefined;

  let orcaSummary = '';
  switch (event.kind) {
    case 'mask': {
      const n = count && count > 0 ? `归档 ${count} 条输出` : '自动归档旧输出';
      orcaSummary = [n, savings].filter(Boolean).join(' · ');
      break;
    }
    case 'first_time_offload': {
      const n = count && count > 0 ? `首次直存 ${count} 条大日志` : '首次直存大日志';
      const savedNum =
        Number.isSafeInteger(event.estimatedSaved) && event.estimatedSaved > 0
          ? `省 ${event.estimatedSaved.toLocaleString('en-US')} tokens`
          : undefined;
      orcaSummary = [n, '零破前缀', savedNum].filter(Boolean).join(' · ');
      break;
    }
    case 'prune': {
      if (!failed && !count && reason) {
        orcaSummary = reason;
        break;
      }
      const n = count && count > 0 ? `卸载 ${count} 条输出` : '卸载输出';
      const outcome = failed ? (count && count > 0 ? '部分成功' : '失败') : undefined;
      orcaSummary = [n, outcome, failed ? reason : undefined, savings, coverage].filter(Boolean).join(' · ');
      break;
    }
    case 'fold': {
      const outcome = failed ? (count && count > 0 ? '部分成功' : '失败') : undefined;
      const blk = count && count > 0 ? `${count} 块` : undefined;
      orcaSummary = ['折叠上下文', outcome, failed ? reason : undefined, savings, blk, coverage]
        .filter(Boolean)
        .join(' · ');
      break;
    }
    case 'restore': {
      const prefix = target?.startsWith('blk_') ? '回溯折叠块' : '回溯归档';
      orcaSummary = [prefix, failed ? '失败' : undefined, target].filter(Boolean).join(' · ');
      break;
    }
    case 'search': {
      const hitLabel = typeof count === 'number' ? `命中 ${count} 条` : undefined;
      orcaSummary = ['检索归档', target ? `"${target}"` : undefined, hitLabel].filter(Boolean).join(' · ');
      break;
    }
    case 'ledger': {
      orcaSummary = ['任务备忘', target || '更新'].filter(Boolean).join(' · ');
      break;
    }
    case 'status': {
      orcaSummary = ['上下文状态', target].filter(Boolean).join(' · ');
      break;
    }
    case 'cache': {
      orcaSummary = ['缓存命中率', target].filter(Boolean).join(' · ');
      break;
    }
    default:
      return null;
  }

  const text = detail || orcaSummary;
  return {
    title: orcaSummary,
    orcaSummary,
    text,
    failed,
  };
}

function cleanupSocket() {
  try {
    listener?.close();
  } catch {
    // ignore
  }
  if (socketPath) {
    try {
      rmSync(socketPath, { force: true });
    } catch {
      // ignore
    }
    socketPath = undefined;
  }
}

async function startActivity() {
  const cloudUrl = env.CLOUD_CODE_URL || '';
  if (!args.includes('acp') || !cloudUrl.startsWith(`${proxyOrigin}/`)) {
    return false;
  }
  const uid = typeof process.getuid === 'function' ? process.getuid() : 0;
  const dir = process.env.CONTEXT_LOOM_ACTIVITY_DIR || `/tmp/context-loom-act-${uid}`;
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const stat = lstatSync(dir);
  if (!stat.isDirectory() || (typeof process.getuid === 'function' && stat.uid !== uid) || (stat.mode & 0o077) !== 0) {
    return false;
  }

  const nonce = randomUUID().replaceAll('-', '');
  socketPath = path.join(dir, `${nonce}.sock`);
  listener = createServer((peer) => {
    let body = '';
    peer.setEncoding('utf8');
    peer.setTimeout(350, () => peer.destroy());
    peer.on('error', () => {});
    peer.on('data', (chunk) => {
      body += chunk;
      if (body.length > 8192) peer.destroy();
    });
    peer.on('end', () => {
      try {
        const rawEvent = JSON.parse(body);
        const activity = formatLoomActivity(rawEvent);
        const sessions = new Set(prompts.values());
        const explicitSessionId = typeof rawEvent?.sessionId === 'string' ? rawEvent.sessionId.trim() : '';
        // Prefer exact ACP sessionId routing so concurrent chats sharing one agy process never drop or cross-wire;
        // fall back to unambiguous single-active-session routing for legacy events without sessionId.
        let sessionId;
        if (explicitSessionId && sessions.has(explicitSessionId)) {
          sessionId = explicitSessionId;
        } else if (sessions.size === 1) {
          [sessionId] = sessions;
        }
        if (!sessionId || !activity) return;
        const isOrca = process.env.ORCA_STRUCTURED_SESSION === '1';
        process.stdout.write(
          `${JSON.stringify({
            jsonrpc: '2.0',
            method: 'session/update',
            params: {
              sessionId,
              update: {
                sessionUpdate: 'tool_call',
                toolCallId: `context-loom-${randomUUID()}`,
                title: isOrca ? 'context-loom' : activity.title,
                kind: 'other',
                status: activity.failed ? 'failed' : 'completed',
                ...(isOrca ? { rawInput: { command: activity.orcaSummary } } : {}),
                rawOutput: activity.text,
                content: [{ type: 'content', content: { type: 'text', text: activity.text } }],
              },
            },
          })}\n`,
        );
      } catch {
        // Ignore malformed local IPC packets; never disrupt ACP stdio
      } finally {
        peer.end();
      }
    });
  });

  listener.listen(socketPath);
  listener.unref();
  await once(listener, 'listening');

  // Strip any existing activity prefix before adding `/loom-act/<nonce>`
  let rest = cloudUrl.slice(proxyOrigin.length);
  rest = rest.replace(/^\/(?:loom-act|t3-bili)\/[a-f0-9]{32}/, '');
  env.CLOUD_CODE_URL = `${proxyOrigin}/loom-act/${nonce}${rest}`;
  return true;
}

const isDirectRun =
  process.argv[1] && path.resolve(process.argv[1]) === path.resolve(new URL(import.meta.url).pathname);

if (isDirectRun) {
  let isActivity = false;
  try {
    isActivity = await startActivity();
  } catch (error) {
    process.stderr.write(`[context-loom-agy] activity channel disabled: ${error.message}\n`);
  }

  const child = spawn(upstream, args, { env, stdio: isActivity ? ['pipe', 'pipe', 'inherit'] : 'inherit' });
  child.once('error', (error) => {
    process.stderr.write(`[context-loom-agy] failed to launch agy: ${error.message}\n`);
    process.stdin.pause();
    cleanupSocket();
    process.exitCode = 1;
  });

  for (const signal of ['SIGINT', 'SIGTERM', 'SIGHUP']) {
    process.once(signal, () => {
      cleanupSocket();
      child.kill(signal);
    });
  }

  function observe(line) {
    try {
      return JSON.parse(line);
    } catch {
      return undefined;
    }
  }

  if (isActivity) {
    const incoming = createInterface({ input: process.stdin, crlfDelay: Infinity });
    const outgoing = createInterface({ input: child.stdout, crlfDelay: Infinity });

    incoming.on('line', (line) => {
      const msg = observe(line);
      if (msg?.method === 'session/prompt' && typeof msg.params?.sessionId === 'string' && msg.id != null) {
        prompts.set(msg.id, msg.params.sessionId);
      }
      if (!child.stdin.destroyed && !child.stdin.write(`${line}\n`)) incoming.pause();
    });
    child.stdin.on('drain', () => incoming.resume());
    child.stdin.on('error', () => incoming.close());
    incoming.on('close', () => child.stdin.end());

    outgoing.on('line', (line) => {
      const msg = observe(line);
      if (msg?.id != null && ('result' in msg || 'error' in msg)) {
        prompts.delete(msg.id);
      }
      if (!process.stdout.write(`${line}\n`)) outgoing.pause();
    });
    process.stdout.on('drain', () => outgoing.resume());
    child.once('close', () => {
      incoming.close();
      process.stdin.pause();
    });
  }

  child.once('close', (code, signal) => {
    cleanupSocket();
    process.exitCode = code ?? (signal ? 1 : 0);
  });
}

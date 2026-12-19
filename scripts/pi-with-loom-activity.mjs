#!/usr/bin/env node
import { spawn } from 'node:child_process';
import os from 'node:os';
import path from 'node:path';
import { createInterface } from 'node:readline';

const upstream = process.env.ORCA_LOOM_PI_BIN || path.join(os.homedir(), '.pi', 'agent', 'bin', 'pi');
const args = process.argv.slice(2);
const env = { ...process.env };
delete env.ORCA_LOOM_PI_DISPATCHED;
delete env.ORCA_BILI_PI_DISPATCHED;

const LOOM_TOOLS = new Set([
  'ctx_prune',
  'ctx_fold',
  'ctx_restore',
  'ctx_search',
  'ctx_status',
  'ctx_ledger',
  'ctx_cache',
  'compress',
]);

function extractResultText(result) {
  if (typeof result === 'string') return result;
  if (!result || typeof result !== 'object') return '';
  if (Array.isArray(result.content)) {
    return result.content
      .map((part) => (part && typeof part.text === 'string' ? part.text : ''))
      .filter(Boolean)
      .join('\n');
  }
  return '';
}

function formatStartSummary(toolName, argsObj) {
  const a = argsObj && typeof argsObj === 'object' ? argsObj : {};
  switch (toolName) {
    case 'ctx_prune': {
      const seqList = [
        ...(Array.isArray(a.seqs) ? a.seqs : []),
        ...(Array.isArray(a.items) ? a.items.map((x) => x?.seq) : []),
      ]
        .filter((n) => Number.isInteger(n))
        .slice(0, 4)
        .map((n) => `seq ${n}`);
      const range =
        seqList.length > 0
          ? seqList.join('、')
          : typeof a.throughSeq === 'number'
            ? `<= seq ${a.throughSeq}`
            : undefined;
      return ['卸载输出', range].filter(Boolean).join(' · ');
    }
    case 'ctx_fold':
    case 'compress': {
      const spans = [];
      if (Array.isArray(a.ranges)) {
        for (const r of a.ranges) {
          if (r && typeof r.startSeq === 'number' && typeof r.endSeq === 'number') {
            spans.push(`seq ${r.startSeq}\u2013${r.endSeq}`);
          }
        }
      }
      return ['折叠上下文', '折叠中', spans.slice(0, 3).join('、') || undefined].filter(Boolean).join(' · ');
    }
    case 'ctx_restore':
      return ['回溯归档', typeof a.id === 'string' ? a.id : undefined].filter(Boolean).join(' · ');
    case 'ctx_search':
      return ['检索归档', typeof a.query === 'string' ? `"${a.query.slice(0, 32)}"` : undefined]
        .filter(Boolean)
        .join(' · ');
    case 'ctx_ledger': {
      const act = typeof a.action === 'string' ? a.action : 'list';
      const actLabel =
        act === 'add' ? '新增' : act === 'complete' ? '完成' : act === 'supersede' ? '替换' : '查看';
      return ['任务备忘', actLabel].join(' · ');
    }
    case 'ctx_status':
      return '查看上下文状态';
    case 'ctx_cache':
      return '查看缓存命中率';
    default:
      return toolName;
  }
}

function parseSavedTokens(rawText) {
  const m = /~([\d.,]+)(K|M)?\s+tokens\s+saved/i.exec(rawText);
  if (!m?.[1]) return 0;
  const rawNum = Number.parseFloat(m[1].replaceAll(',', ''));
  if (!Number.isFinite(rawNum) || rawNum <= 0) return 0;
  const unit = m[2]?.toUpperCase();
  return Math.round(rawNum * (unit === 'M' ? 1_000_000 : unit === 'K' ? 1_000 : 1));
}

function formatEndSummary(toolName, argsObj, msg) {
  const rawText = extractResultText(msg.result);
  const a = argsObj && typeof argsObj === 'object' ? argsObj : {};
  const failed = Boolean(msg.isError);

  switch (toolName) {
    case 'ctx_prune': {
      const prunedMatch = /(\d+)\s+pruned/i.exec(rawText);
      const skippedMatch = /(\d+)\s+skipped/i.exec(rawText);
      const pruned = prunedMatch ? Number.parseInt(prunedMatch[1], 10) : 0;
      const skipped = skippedMatch ? Number.parseInt(skippedMatch[1], 10) : 0;
      const saved = parseSavedTokens(rawText);
      const savings = saved > 0 ? `约省 ${saved.toLocaleString('en-US')} tokens` : undefined;
      const seqs = [];
      for (const m of rawText.matchAll(/\+\s+seq\s+(\d+)\s+->/gi)) {
        const s = `seq ${m[1]}`;
        if (!seqs.includes(s)) seqs.push(s);
      }
      const isFail = failed || pruned === 0;
      return [
        pruned > 0 ? `卸载 ${pruned} 条输出` : '卸载输出',
        isFail ? '失败' : skipped > 0 ? '部分成功' : undefined,
        savings,
        seqs.slice(0, 3).join('、') || undefined,
      ]
        .filter(Boolean)
        .join(' · ');
    }
    case 'ctx_fold':
    case 'compress': {
      const committedMatch = /(\d+)\s+committed/i.exec(rawText);
      const skippedMatch = /(\d+)\s+skipped/i.exec(rawText);
      const committed = committedMatch ? Number.parseInt(committedMatch[1], 10) : 0;
      const skipped = skippedMatch ? Number.parseInt(skippedMatch[1], 10) : 0;
      const saved = parseSavedTokens(rawText);
      const spans = [];
      for (const m of rawText.matchAll(/seq\s+(\d+)\s*[-–]\s*(\d+)/gi)) {
        const s = `seq ${m[1]}\u2013${m[2]}`;
        if (!spans.includes(s)) spans.push(s);
      }
      const savings = saved > 0 ? `约省 ${saved.toLocaleString('en-US')} tokens` : undefined;
      const blk = committed > 0 ? `${committed} 块` : undefined;
      const isFail = failed || committed === 0;
      return [
        '折叠上下文',
        isFail ? '失败' : skipped > 0 ? '部分成功' : undefined,
        savings,
        blk,
        spans.slice(0, 3).join('、') || undefined,
      ]
        .filter(Boolean)
        .join(' · ');
    }
    case 'ctx_restore': {
      const id = typeof a.id === 'string' ? a.id : '';
      const prefix = id.startsWith('blk_') ? '回溯折叠块' : '回溯归档';
      const query = typeof a.query === 'string' && a.query.trim() ? `"${a.query.trim().slice(0, 20)}"` : undefined;
      return [prefix, failed ? '失败' : undefined, id || undefined, query].filter(Boolean).join(' · ');
    }
    case 'ctx_search': {
      const q = typeof a.query === 'string' ? `"${a.query.trim().slice(0, 30)}"` : undefined;
      const noHit = /No archive hits/i.test(rawText);
      const hits = noHit ? 0 : [...rawText.matchAll(/^\s*-\s+\[(obs|blk|ledger)/gim)].length;
      return ['检索归档', q, `命中 ${hits} 条`].filter(Boolean).join(' · ');
    }
    case 'ctx_ledger': {
      const action = typeof a.action === 'string' ? a.action : 'list';
      const kind = typeof a.kind === 'string' ? a.kind : '';
      const kindLabel =
        kind === 'objective'
          ? '目标'
          : kind === 'decision'
            ? '决定'
            : kind === 'constraint'
              ? '约束'
              : kind === 'artifact'
                ? '产出'
                : kind;
      const text = typeof a.text === 'string' ? a.text.trim().slice(0, 28) : '';
      const target =
        action === 'add'
          ? `新增${kindLabel ? ` ${kindLabel}` : ''}${text ? ` · ${text}` : ''}`
          : action === 'complete'
            ? `完成 ${a.id || ''}`.trim()
            : action === 'supersede'
              ? `替换 ${a.id || ''}`.trim()
              : '查看';
      return ['任务备忘', target].join(' · ');
    }
    case 'ctx_status': {
      const pct = /\((\d+(?:\.\d+)?)%\)/.exec(rawText)?.[1];
      return ['上下文状态', pct ? `${pct}%` : undefined].filter(Boolean).join(' · ');
    }
    case 'ctx_cache': {
      const rate = /hit rate:\s*([\d.]+%)/i.exec(rawText)?.[1];
      return ['缓存命中率', rate].filter(Boolean).join(' · ');
    }
    default:
      return toolName;
  }
}

export function createPiLineRewriter() {
  const activeCalls = new Map();

  return function rewriteLine(line) {
    if (!line.includes('"tool_execution_')) return line;
    let msg;
    try {
      msg = JSON.parse(line);
    } catch {
      return line;
    }
    if (!msg || typeof msg !== 'object') return line;
    const id = typeof msg.toolCallId === 'string' ? msg.toolCallId : undefined;
    const tracked = id ? activeCalls.get(id) : undefined;
    const toolName = tracked?.toolName ?? (typeof msg.toolName === 'string' ? msg.toolName : '');
    if (!LOOM_TOOLS.has(toolName)) return line;

    if (msg.type === 'tool_execution_start') {
      const command = formatStartSummary(toolName, msg.args);
      if (id) activeCalls.set(id, { toolName, args: msg.args, command });
      return JSON.stringify({
        ...msg,
        toolName: 'context-loom',
        args: { command },
      });
    }

    if (msg.type === 'tool_execution_update') {
      return JSON.stringify({
        ...msg,
        toolName: 'context-loom',
        ...(tracked ? { args: { command: tracked.command } } : {}),
      });
    }

    if (msg.type === 'tool_execution_end') {
      if (id) activeCalls.delete(id);
      const command = formatEndSummary(toolName, tracked?.args ?? msg.args, msg);
      return JSON.stringify({
        ...msg,
        toolName: 'context-loom',
        args: { command },
      });
    }

    return line;
  };
}

const isDirectRun =
  process.argv[1] && path.resolve(process.argv[1]) === path.resolve(new URL(import.meta.url).pathname);

if (isDirectRun) {
  const rewriteLine = createPiLineRewriter();
  const child = spawn(upstream, args, { env, stdio: ['pipe', 'pipe', 'inherit'] });

  child.once('error', (error) => {
    process.stderr.write(`[context-loom-pi] failed to launch pi: ${error.message}\n`);
    process.exitCode = 1;
  });

  for (const signal of ['SIGINT', 'SIGTERM', 'SIGHUP']) {
    process.once(signal, () => child.kill(signal));
  }

  process.stdin.pipe(child.stdin);
  child.stdin.on('error', () => {});

  const outgoing = createInterface({ input: child.stdout, crlfDelay: Infinity });
  outgoing.on('line', (line) => {
    const out = rewriteLine(line);
    if (!process.stdout.write(`${out}\n`)) outgoing.pause();
  });
  process.stdout.on('drain', () => outgoing.resume());

  child.once('close', (code, signal) => {
    process.stdin.unpipe(child.stdin);
    process.stdin.pause();
    process.exitCode = code ?? (signal ? 1 : 0);
  });
}

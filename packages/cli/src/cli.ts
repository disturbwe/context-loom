#!/usr/bin/env node
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  computeMetricsReport,
  createLoomStore,
  formatMetricsReport,
  openReadOnlyLoomStore,
  resolveDefaultDataDir,
  type CurrencyDisplay,
  type MetricsGroupBy,
  type MetricsWindowKey,
} from '@context-loom/core';
import { loadProxyConfig, startLoomProxy, type ProxyGatewayConfig } from '@context-loom/proxy';
import { runMcpStdioServer } from './mcp.js';
import { formatReplayReport, replaySessionFile } from './replay.js';

function printHelp(): void {
  console.log(`context-loom — Multi-agent context management engine (Pi, AGY, Claude Code, Codex, OpenCode)

Usage:
  context-loom serve [--host 127.0.0.1] [--port 18890] [--upstream <url>] [--proxy <url>] [--data-dir <path>] [--inject-tools | --no-inject-tools]
  context-loom mcp [--session <id>] [--data-dir <path>]
  context-loom doctor
  context-loom env <pi|agy|claude|codex|opencode> [--port 18890]
  context-loom install pi [--apply]
  context-loom install claude [--apply] [--port 18890] [--upstream https://api.anthropic.com]
  context-loom report [--since 24h|7d|30d|all] [--session <id>] [--by session|model|agent] [--currency both|usd|cny] [--pricing <file>] [--fx-rate <num>] [--cached-weight <0..1>] [--native-compaction-ratio <0..1>] [--json] [--data-dir <path>]
  context-loom replay <session.jsonl> [--window 272000]
`);
}

function getFlag(args: string[], flag: string): { present: boolean; value?: string } {
  const prefix = `${flag}=`;
  for (let i = 0; i < args.length; i++) {
    const token = args[i]!;
    if (token === flag) {
      return { present: true, value: i + 1 < args.length ? args[i + 1] : undefined };
    }
    if (token.startsWith(prefix)) {
      return { present: true, value: token.slice(prefix.length) };
    }
  }
  return { present: false };
}

function getArg(args: string[], flag: string): string | undefined {
  const res = getFlag(args, flag);
  return res.present ? res.value : undefined;
}

export function validateHttpUrl(raw: string, label: string): string {
  const trimmed = raw.trim();
  if (!trimmed) {
    throw new Error(`Invalid ${label} URL: value cannot be empty (expected http:// or https:// URL).`);
  }
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new Error(
      `Invalid ${label} URL "${raw}": expected a full http:// or https:// URL (for example http://127.0.0.1:9000).`,
    );
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new Error(
      `Invalid ${label} URL "${raw}": unsupported protocol "${parsed.protocol}" (expected http:// or https://).`,
    );
  }
  if (!parsed.hostname) {
    throw new Error(`Invalid ${label} URL "${raw}": missing hostname.`);
  }
  return trimmed;
}

/**
 * Parse ONLY explicitly supplied CLI flags for `context-loom serve`.
 * Omitted flags are left absent so `startLoomProxy` preserves values from `~/.context-loom/config.json`.
 */
export function parseServeOptions(args: string[]): Partial<ProxyGatewayConfig> {
  const overrides: Partial<ProxyGatewayConfig> = {};

  const hostFlag = getFlag(args, '--host');
  if (hostFlag.present) {
    const host = hostFlag.value?.trim();
    if (!host || host.startsWith('--')) {
      throw new Error('Missing value for --host.');
    }
    overrides.host = host;
  }

  const portFlag = getFlag(args, '--port');
  if (portFlag.present) {
    const rawPort = portFlag.value?.trim() ?? '';
    if (!rawPort || !/^\d+$/.test(rawPort)) {
      throw new Error(`Invalid --port value "${portFlag.value ?? ''}": expected an integer between 0 and 65535.`);
    }
    const port = Number(rawPort);
    if (!Number.isInteger(port) || port < 0 || port > 65535) {
      throw new Error(`Invalid --port value "${rawPort}": expected an integer between 0 and 65535.`);
    }
    overrides.port = port;
  }

  const dataDirFlag = getFlag(args, '--data-dir');
  if (dataDirFlag.present) {
    const dataDir = dataDirFlag.value?.trim();
    if (!dataDir || dataDir.startsWith('--')) {
      throw new Error('Missing value for --data-dir.');
    }
    overrides.dataDir = dataDir;
  }

  const upstreamFlag = getFlag(args, '--upstream');
  if (upstreamFlag.present) {
    if (upstreamFlag.value === undefined) {
      throw new Error('Missing value for --upstream.');
    }
    overrides.defaultUpstream = validateHttpUrl(upstreamFlag.value, '--upstream');
  }

  const proxyFlag = getFlag(args, '--proxy');
  const upstreamProxyFlag = getFlag(args, '--upstream-proxy');
  const activeProxyFlag = proxyFlag.present ? { flag: '--proxy', ...proxyFlag } : upstreamProxyFlag.present ? { flag: '--upstream-proxy', ...upstreamProxyFlag } : null;
  if (activeProxyFlag) {
    if (activeProxyFlag.value === undefined) {
      throw new Error(`Missing value for ${activeProxyFlag.flag}.`);
    }
    overrides.upstreamProxy = validateHttpUrl(activeProxyFlag.value, activeProxyFlag.flag);
  }

  if (args.includes('--no-inject-tools')) {
    overrides.injectTools = false;
  } else if (args.includes('--inject-tools')) {
    overrides.injectTools = true;
  }

  return overrides;
}

async function cmdDoctor(): Promise<void> {
  const dataDir = loadProxyConfig().dataDir;
  const store = await createLoomStore(dataDir);
  const piDir = path.join(os.homedir(), '.pi', 'agent', 'extensions');
  const agyDir = path.join(os.homedir(), '.gemini', 'antigravity-cli');
  const claudeDir = path.join(os.homedir(), '.claude');
  const codexDir = path.join(os.homedir(), '.codex');

  console.log('Context Loom Doctor');
  console.log(`- Node.js:        ${process.version}`);
  console.log(`- Storage engine: ${store.backend} (${dataDir})`);
  console.log(`- Detected agents:`);
  console.log(`  * Pi:           ${fs.existsSync(piDir) ? `found (${piDir})` : 'not found'}`);
  console.log(`  * Antigravity:  ${fs.existsSync(agyDir) ? `found (${agyDir})` : 'not found'}`);
  console.log(`  * Claude Code:  ${fs.existsSync(claudeDir) ? `found (${claudeDir})` : 'not found'}`);
  console.log(`  * Codex:        ${fs.existsSync(codexDir) ? `found (${codexDir})` : 'not found'}`);
  store.close();
}

function cmdEnv(agent: string, port: number): void {
  const base = `http://127.0.0.1:${port}`;
  switch (agent.toLowerCase()) {
    case 'agy':
    case 'antigravity':
      console.log(`# Antigravity (AGY) via Context Loom CloudCode gateway:`);
      console.log(`export CLOUD_CODE_URL="${base}/loom/https://daily-cloudcode-pa.googleapis.com"`);
      break;
    case 'claude':
    case 'claude-code': {
      const cliEntry = fileURLToPath(import.meta.url);
      console.log(`# Claude Code via Context Loom Anthropic gateway:`);
      console.log(`# 1. Start gateway with server-side ctx_* tool loop:`);
      console.log(`context-loom serve --port ${port} --inject-tools`);
      console.log(``);
      console.log(`# 2. Direct Anthropic API:`);
      console.log(`export ANTHROPIC_BASE_URL="${base}/loom/https://api.anthropic.com"`);
      console.log(``);
      console.log(`# 3. Custom Anthropic-compatible gateway / proxy:`);
      console.log(`export ANTHROPIC_BASE_URL="${base}/loom/https://your-gateway.example.com"`);
      console.log(``);
      console.log(`# 4. Or safely merge into ~/.claude/settings.json:`);
      console.log(`context-loom install claude --port ${port} --apply`);
      console.log(``);
      console.log(`# 5. Optional: expose ctx_* natively via Claude Code MCP:`);
      console.log(`claude mcp add context-loom -- node ${JSON.stringify(cliEntry)} mcp`);
      break;
    }
    case 'codex':
      console.log(`# OpenAI Codex via Context Loom Responses gateway:`);
      console.log(`export OPENAI_BASE_URL="${base}/loom/https://api.openai.com/v1"`);
      break;
    case 'opencode':
    case 'zcode':
      console.log(`# OpenCode / ZCode (OpenAI-compatible) via Context Loom gateway:`);
      console.log(`export OPENAI_BASE_URL="${base}/loom/https://api.openai.com/v1"`);
      break;
    case 'pi':
      console.log(`# Pi uses native in-process extension (no HTTP proxy needed!):`);
      console.log(`# Run: context-loom install pi --apply`);
      break;
    default:
      console.error(`Unknown agent "${agent}". Supported: pi, agy, claude, codex, opencode`);
      process.exitCode = 1;
  }
}

function cmdInstallPi(apply: boolean): void {
  const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..');
  const extEntry = path.join(repoRoot, 'packages/pi-extension/dist/index.js');
  const targetDir = path.join(os.homedir(), '.pi', 'agent', 'extensions');
  const targetFile = path.join(targetDir, 'context-loom.ts');
  const loaderContent = `// Managed by context-loom — native in-process Pi extension (no HTTP proxy, no fetch hijack).\nexport { default } from ${JSON.stringify(extEntry)};\n`;

  if (!apply) {
    console.log(`[dry-run] Would write Pi extension loader to: ${targetFile}`);
    console.log(loaderContent);
    console.log(`Note: If you currently use billion-context-gate.ts, disable or move it aside before enabling context-loom to avoid duplicate context tools.`);
    console.log(`Re-run with --apply to install.`);
    return;
  }

  fs.mkdirSync(targetDir, { recursive: true });
  fs.writeFileSync(targetFile, loaderContent, 'utf8');
  console.log(`Installed Pi native extension loader at ${targetFile}`);
}

export interface InstallClaudeOptions {
  apply: boolean;
  port: number;
  upstream: string;
  settingsPath?: string;
}

export function installClaudeSettings(options: InstallClaudeOptions): {
  settingsPath: string;
  baseUrl: string;
  merged: Record<string, unknown>;
  written: boolean;
} {
  const settingsPath = options.settingsPath || path.join(os.homedir(), '.claude', 'settings.json');
  const validatedUpstream = validateHttpUrl(options.upstream, '--upstream');
  const cleanUpstream = validatedUpstream.replace(/\/+$/, '');
  const baseUrl = `http://127.0.0.1:${options.port}/loom/${cleanUpstream}`;

  let existing: Record<string, unknown> = {};
  if (fs.existsSync(settingsPath)) {
    const raw = fs.readFileSync(settingsPath, 'utf8').trim();
    if (raw) {
      const parsed = JSON.parse(raw);
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
        throw new Error(`Expected JSON object in ${settingsPath}`);
      }
      existing = parsed as Record<string, unknown>;
    }
  }

  const existingEnv =
    existing.env && typeof existing.env === 'object' && !Array.isArray(existing.env)
      ? (existing.env as Record<string, unknown>)
      : {};

  const merged: Record<string, unknown> = {
    ...existing,
    env: {
      ...existingEnv,
      ANTHROPIC_BASE_URL: baseUrl,
    },
  };

  if (options.apply) {
    fs.mkdirSync(path.dirname(settingsPath), { recursive: true });
    fs.writeFileSync(settingsPath, `${JSON.stringify(merged, null, 2)}\n`, 'utf8');
  }

  return {
    settingsPath,
    baseUrl,
    merged,
    written: options.apply,
  };
}

function cmdInstallClaude(args: string[]): void {
  const apply = args.includes('--apply');
  const port = Number(getArg(args, '--port') || loadProxyConfig().port);
  const upstream = getArg(args, '--upstream') || 'https://api.anthropic.com';
  const settingsPath = getArg(args, '--settings');

  try {
    const result = installClaudeSettings({ apply, port, upstream, settingsPath });
    if (!apply) {
      console.log(`[dry-run] Would merge ANTHROPIC_BASE_URL into: ${result.settingsPath}`);
      console.log(`  env.ANTHROPIC_BASE_URL = ${result.baseUrl}`);
      console.log(`Existing hooks, permissions, and other env keys will be preserved untouched.`);
      console.log(`Start gateway with: context-loom serve --port ${port} --inject-tools`);
      console.log(`Re-run with --apply to write ${result.settingsPath}.`);
      return;
    }
    console.log(`Updated ${result.settingsPath}`);
    console.log(`  env.ANTHROPIC_BASE_URL = ${result.baseUrl}`);
    console.log(`Start gateway with: context-loom serve --port ${port} --inject-tools`);
  } catch (err) {
    console.error(`Failed to update Claude settings: ${err instanceof Error ? err.message : String(err)}`);
    process.exitCode = 1;
  }
}

export async function runCli(args: string[]): Promise<void> {
  const cmd = args[0];

  if (!cmd || cmd === '-h' || cmd === '--help') {
    printHelp();
    return;
  }

  if (cmd === 'mcp') {
    await runMcpStdioServer({
      defaultSessionId: getArg(args, '--session'),
      dataDir: getArg(args, '--data-dir'),
    });
    return;
  }

  if (cmd === 'doctor') {
    await cmdDoctor();
    return;
  }

  if (cmd === 'env') {
    const agent = args[1] || '';
    const port = Number(getArg(args, '--port') || loadProxyConfig().port);
    cmdEnv(agent, port);
    return;
  }

  if (cmd === 'install' && args[1] === 'pi') {
    cmdInstallPi(args.includes('--apply'));
    return;
  }

  if (cmd === 'install' && (args[1] === 'claude' || args[1] === 'claude-code')) {
    cmdInstallClaude(args.slice(2));
    return;
  }

  if (cmd === 'report') {
    const dataDir = getArg(args, '--data-dir') || resolveDefaultDataDir();
    const rawSince = (getArg(args, '--since') || '7d').toLowerCase();
    const validSince: MetricsWindowKey[] = ['24h', '7d', '30d', 'all'];
    if (!validSince.includes(rawSince as MetricsWindowKey)) {
      console.error(`Invalid --since value "${rawSince}": expected one of ${validSince.join(', ')}.`);
      process.exitCode = 1;
      return;
    }
    const rawBy = (getArg(args, '--by') || 'session').toLowerCase();
    const validBy: MetricsGroupBy[] = ['session', 'model', 'agent'];
    if (!validBy.includes(rawBy as MetricsGroupBy)) {
      console.error(`Invalid --by value "${rawBy}": expected one of ${validBy.join(', ')}.`);
      process.exitCode = 1;
      return;
    }
    const sessionId = getArg(args, '--session');
    const rawWeight = getArg(args, '--cached-weight');
    const cachedInputWeight = rawWeight !== undefined ? Number(rawWeight) : undefined;
    if (cachedInputWeight !== undefined && (!Number.isFinite(cachedInputWeight) || cachedInputWeight < 0 || cachedInputWeight > 1)) {
      console.error(`Invalid --cached-weight value "${rawWeight}": expected a number between 0 and 1.`);
      process.exitCode = 1;
      return;
    }
    const rawCurrency = (getArg(args, '--currency') || 'both').toLowerCase();
    const validCurrency: CurrencyDisplay[] = ['both', 'usd', 'cny'];
    if (!validCurrency.includes(rawCurrency as CurrencyDisplay)) {
      console.error(`Invalid --currency value "${rawCurrency}": expected one of ${validCurrency.join(', ')}.`);
      process.exitCode = 1;
      return;
    }
    const pricingFile = getArg(args, '--pricing');
    const rawFxRate = getArg(args, '--fx-rate');
    const fxRate = rawFxRate !== undefined ? Number(rawFxRate) : undefined;
    if (fxRate !== undefined && (!Number.isFinite(fxRate) || fxRate <= 0)) {
      console.error(`Invalid --fx-rate value "${rawFxRate}": expected a positive number.`);
      process.exitCode = 1;
      return;
    }
    const rawNativeRatio = getArg(args, '--native-compaction-ratio');
    const nativeCompactionRatio = rawNativeRatio !== undefined ? Number(rawNativeRatio) : undefined;
    if (
      nativeCompactionRatio !== undefined &&
      (!Number.isFinite(nativeCompactionRatio) || nativeCompactionRatio <= 0 || nativeCompactionRatio > 1)
    ) {
      console.error(`Invalid --native-compaction-ratio value "${rawNativeRatio}": expected a number in (0, 1].`);
      process.exitCode = 1;
      return;
    }
    const asJson = args.includes('--json');

    const store = await openReadOnlyLoomStore(dataDir);
    if (!store) {
      console.error(`No readable loom.sqlite found in ${dataDir} (read-only mode; requires Node 22.5+).`);
      process.exitCode = 1;
      return;
    }
    try {
      const report = computeMetricsReport(store, {
        since: rawSince as MetricsWindowKey,
        sessionId,
        cachedInputWeight,
        nativeCompactionRatio,
        currency: rawCurrency as CurrencyDisplay,
        pricingFile,
        fxRate,
      });
      if (asJson) {
        console.log(JSON.stringify(report, null, 2));
      } else {
        console.log(
          formatMetricsReport(report, {
            by: rawBy as MetricsGroupBy,
            currency: rawCurrency as CurrencyDisplay,
          }),
        );
      }
    } finally {
      store.close();
    }
    return;
  }

  if (cmd === 'replay') {
    const target = args[1];
    if (!target) {
      console.error('Usage: context-loom replay <session.jsonl> [--window 272000]');
      process.exitCode = 1;
      return;
    }
    const winArg = getArg(args, '--window');
    const stats = await replaySessionFile(
      path.resolve(target),
      winArg ? { contextWindowTokens: Number(winArg) } : {},
    );
    console.log(formatReplayReport(stats));
    return;
  }

  if (cmd === 'serve') {
    let overrides: Partial<ProxyGatewayConfig>;
    try {
      overrides = parseServeOptions(args.slice(1));
      const baseCfg = loadProxyConfig();
      const effectiveUpstream = overrides.defaultUpstream ?? baseCfg.defaultUpstream;
      if (effectiveUpstream && effectiveUpstream.trim()) {
        validateHttpUrl(effectiveUpstream, 'defaultUpstream');
      }
      const effectiveProxy = overrides.upstreamProxy ?? baseCfg.upstreamProxy;
      if (effectiveProxy && effectiveProxy.trim()) {
        validateHttpUrl(effectiveProxy, 'upstreamProxy');
      }
    } catch (err) {
      console.error(err instanceof Error ? err.message : String(err));
      process.exitCode = 1;
      return;
    }

    const handle = await startLoomProxy(overrides);
    console.log(`Context Loom gateway listening on ${handle.url} (store=${handle.engine.store.backend})`);
    console.log(
      `Health: ${handle.url}/__loom/health | Stats: ${handle.url}/__loom/stats | Report: ${handle.url}/__loom/report | Dashboard: ${handle.url}/__loom/dashboard`,
    );
    process.on('SIGINT', async () => {
      await handle.close();
      process.exit(0);
    });
    process.on('SIGTERM', async () => {
      await handle.close();
      process.exit(0);
    });
    return;
  }

  console.error(`Unknown command: ${cmd}`);
  printHelp();
  process.exitCode = 1;
}

async function main(): Promise<void> {
  await runCli(process.argv.slice(2));
}

function isExecutedDirectly(): boolean {
  if (!process.argv[1]) return false;
  try {
    return fs.realpathSync(process.argv[1]) === fs.realpathSync(fileURLToPath(import.meta.url));
  } catch {
    return path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
  }
}

if (isExecutedDirectly()) {
  main().catch((err) => {
    console.error(err);
    process.exit(1);
  });
}

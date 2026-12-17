#!/usr/bin/env node
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createLoomStore, resolveDefaultDataDir } from '@context-loom/core';
import { loadProxyConfig, startLoomProxy } from '@context-loom/proxy';
import { runMcpStdioServer } from './mcp.js';
import { formatReplayReport, replaySessionFile } from './replay.js';

function printHelp(): void {
  console.log(`context-loom — Multi-agent context management engine (Pi, AGY, Claude Code, Codex, OpenCode)

Usage:
  context-loom serve [--port 18890] [--upstream <url>] [--inject-tools]
  context-loom mcp [--session <id>]
  context-loom doctor
  context-loom env <pi|agy|claude|codex|opencode> [--port 18890]
  context-loom install pi [--apply]
  context-loom install claude [--apply] [--port 18890] [--upstream https://api.anthropic.com]
  context-loom replay <session.jsonl> [--window 272000]
`);
}

function getArg(args: string[], flag: string): string | undefined {
  const idx = args.indexOf(flag);
  return idx !== -1 && idx + 1 < args.length ? args[idx + 1] : undefined;
}

async function cmdDoctor(): Promise<void> {
  const dataDir = resolveDefaultDataDir();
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
  const cleanUpstream = options.upstream.replace(/\/+$/, '');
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

async function main(): Promise<void> {
  const args = process.argv.slice(2);
  const cmd = args[0];

  if (!cmd || cmd === '-h' || cmd === '--help') {
    printHelp();
    return;
  }

  if (cmd === 'mcp') {
    await runMcpStdioServer({ defaultSessionId: getArg(args, '--session') });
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
    const port = Number(getArg(args, '--port') || loadProxyConfig().port);
    const defaultUpstream = getArg(args, '--upstream');
    const injectTools = args.includes('--inject-tools');
    const handle = await startLoomProxy({ port, defaultUpstream, injectTools });
    console.log(`Context Loom gateway listening on ${handle.url} (store=${handle.engine.store.backend})`);
    console.log(`Health: ${handle.url}/__loom/health | Stats: ${handle.url}/__loom/stats`);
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

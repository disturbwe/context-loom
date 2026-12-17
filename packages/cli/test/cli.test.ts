import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { installClaudeSettings } from '../src/cli.js';
import { formatReplayReport, replaySessionFile } from '../src/replay.js';

const tempFiles: string[] = [];

afterEach(() => {
  while (tempFiles.length) fs.rmSync(tempFiles.pop()!, { recursive: true, force: true });
});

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

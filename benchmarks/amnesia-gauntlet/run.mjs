#!/usr/bin/env node
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { GROUND_TRUTH, runSuite1Script, writeSuiteFixtures } from './fixtures.mjs';
import { renderPrompt } from './prompts.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, '..', '..');

function addLineNumbers(content) {
  const lines = content.replace(/\n$/, '').split('\n');
  return `Showing lines 1-${lines.length} of ${lines.length}\n${lines.map((l, i) => `${i + 1}: ${l}`).join('\n')}`;
}

function makeReadPair(seqStart, callId, filePath, content, includeRawVendor = false) {
  const numbered = addLineNumbers(content);
  const argsJson = JSON.stringify({ Path: filePath, StartLine: 1, EndLine: 250 });
  return [
    {
      id: `a_${callId}`,
      seq: seqStart,
      role: 'assistant',
      parts: [
        {
          type: 'tool_call',
          callId,
          name: 'read_file',
          argsJson,
          ...(includeRawVendor
            ? {
                rawVendor: {
                  functionCall: { id: callId, name: 'read_file', args: { Path: filePath, StartLine: 1, EndLine: 250 } },
                  thoughtSignature: `sig_${callId}_`.repeat(40),
                },
              }
            : {}),
        },
      ],
    },
    {
      id: `t_${callId}`,
      seq: seqStart + 1,
      role: 'tool',
      parts: [
        {
          type: 'tool_result',
          callId,
          name: 'read_file',
          content: numbered,
          ...(includeRawVendor
            ? {
                rawVendor: {
                  functionResponse: { id: callId, name: 'read_file', response: { output: numbered } },
                },
              }
            : {}),
        },
      ],
    },
  ];
}

function makeBashPair(seqStart, callId, cmd, output, isError = false) {
  return [
    {
      id: `a_${callId}`,
      seq: seqStart,
      role: 'assistant',
      parts: [{ type: 'tool_call', callId, name: 'run_command', argsJson: JSON.stringify({ CommandLine: cmd }) }],
    },
    {
      id: `t_${callId}`,
      seq: seqStart + 1,
      role: 'tool',
      parts: [{ type: 'tool_result', callId, name: 'run_command', content: output, isError }],
    },
  ];
}

async function runOfflineVerify() {
  const coreEntry = path.join(REPO_ROOT, 'packages', 'core', 'dist', 'index.js');
  if (!fs.existsSync(coreEntry)) {
    console.error('Built core package not found. Run `npm run build` first.');
    process.exit(1);
  }
  const { ContextLoomEngine, createLoomStore, executeLoomTool } = await import(coreEntry);

  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'context-loom-gauntlet-'));
  const dataDir = path.join(tmpRoot, 'db');
  const fixtureDir = path.join(tmpRoot, 'fixtures');
  fs.mkdirSync(dataDir, { recursive: true });

  const store = await createLoomStore(dataDir);
  assert.equal(store.backend, 'sqlite', 'Offline gauntlet requires Node >=22.5 with built-in node:sqlite');

  const engine = new ContextLoomEngine(store, {
    autoMaskMode: 'auto',
    minMaskContextRatio: 0,
    minMaskContextTokens: 0,
    minToolsBetweenEpochs: 0,
    contextWindowTokens: 512_000,
    softWatermarkRatio: 0.58,
    hardWatermarkRatio: 0.75,
    keepRecentTurns: 6,
    keepRecentToolResults: 12,
    minMaskObservationTokens: 1_200,
    epochMinSavingsTokens: 20_000,
  });

  try {
    writeSuiteFixtures(fixtureDir, ['suite0', 'suite1', 'suite2']);

    // =========================================================================
    // SUITE 0: Single-turn deep file-read needle recall & cross-file override
    // =========================================================================
    {
      const sid = 'bench_suite0';
      const dir = path.join(fixtureDir, 'suite0');
      const msgs = [{ id: 'u1', seq: 1, role: 'user', parts: [{ type: 'text', text: 'Run Suite 0 benchmark' }] }];
      let seq = 2;
      const earlyNames = ['doc_01.txt', 'doc_02.txt', 'doc_03.txt', 'doc_04.txt', 'doc_05.txt', 'doc_06.txt', 'doc_07.txt'];
      const lateNames = [
        'doc_09.txt', 'doc_10.txt', 'doc_11.txt', 'doc_12.txt', 'doc_13.txt', 'doc_14.txt',
        'doc_15.txt', 'doc_16.txt', 'doc_17.txt', 'doc_18.txt', 'doc_19.txt', 'doc_20.txt', 'doc_21.txt',
      ];
      for (const name of [...earlyNames, ...lateNames]) {
        const fp = path.join(dir, name);
        const pair = makeReadPair(seq, `s0_${name}`, fp, fs.readFileSync(fp, 'utf8'));
        msgs.push(...pair);
        seq += 2;
      }

      const mat = engine.materialize(sid, msgs);
      assert.equal(mat.masking.maskedCount, 7, 'Suite 0 must mask all 7 early large docs');
      assert.ok(mat.masking.tokensSaved > 25_000, 'Suite 0 must save >25K tokens');

      // Verify path-labeled stubs exist and buried needles are NOT leaked in stubs
      const obsList = store.listObservations(sid);
      assert.equal(obsList.length, 7);
      for (const name of earlyNames) {
        assert.ok(
          obsList.some((o) => o.summaryLine.includes(name)),
          `Suite 0 stub must include filename ${name}`,
        );
      }

      // Verify search + restore recovers every buried needle accurately
      for (const needle of ['KESTREL-4917', 'HALF_UP', 'v9_918273', '10700988', 'WEIGHTED_DISH_PRECISION_DECIMALS']) {
        const hits = engine.search(sid, needle);
        assert.ok(hits.length >= 1, `Suite 0 FTS5 must find ${needle}`);
        const restored = engine.restore(sid, hits[0].refId);
        assert.ok(restored.text.includes(needle), `Suite 0 restore must contain ${needle}`);
      }
      console.log(`PASS Suite 0: 7/7 archived (~${mat.masking.tokensSaved} tok saved), 5/5 buried needles verified via FTS5 + restore`);
    }

    // =========================================================================
    // SUITE 1: Multi-hop override + bash stdout/stderr + Chinese UTF-8 + identical files + math + negative trap
    // =========================================================================
    {
      const sid = 'bench_suite1';
      const dir = path.join(fixtureDir, 'suite1');
      const msgs = [{ id: 'u1', seq: 1, role: 'user', parts: [{ type: 'text', text: 'Run Suite 1 benchmark' }] }];
      let seq = 2;

      for (const name of ['spec_v1.txt', 'spec_v2.txt', 'config_alpha.txt', 'config_beta.txt', 'audit_matrix.txt']) {
        const fp = path.join(dir, name);
        msgs.push(...makeReadPair(seq, `s1_${name}`, fp, fs.readFileSync(fp, 'utf8')));
        seq += 2;
      }

      for (const script of ['cmd_a_ok.sh', 'cmd_b_fail.sh', 'cmd_c_zh.sh']) {
        const res = runSuite1Script(dir, script);
        msgs.push(...makeBashPair(seq, `s1_${script}`, `bash ${path.join(dir, script)}`, res.output, res.exitCode !== 0));
        seq += 2;
      }

      for (let n = 1; n <= 12; n++) {
        const name = `noise_${String(n).padStart(2, '0')}.txt`;
        const fp = path.join(dir, name);
        msgs.push(...makeReadPair(seq, `s1_${name}`, fp, fs.readFileSync(fp, 'utf8')));
        seq += 2;
      }
      const hotfixPath = path.join(dir, 'spec_v3_hotfix.txt');
      msgs.push(...makeReadPair(seq, 's1_v3', hotfixPath, fs.readFileSync(hotfixPath, 'utf8')));

      const mat = engine.materialize(sid, msgs);
      assert.equal(mat.masking.maskedCount, 8, 'Suite 1 must mask all 5 large files + 3 bash outputs');

      const obsList = store.listObservations(sid);
      const alphaObs = obsList.find((o) => o.summaryLine.includes('config_alpha.txt'));
      const betaObs = obsList.find((o) => o.summaryLine.includes('config_beta.txt'));
      assert.ok(alphaObs && betaObs, 'Suite 1 must keep separate observations for identical-content config_alpha & config_beta');
      assert.notEqual(alphaObs.obsId, betaObs.obsId, 'Identical content at distinct paths must get distinct obs_IDs');

      const failObs = obsList.find((o) => o.contentText.includes('E_DISK_QUOTA_9042'));
      assert.ok(failObs, 'cmd_b_fail.sh must be archived');
      assert.ok(failObs.summaryLine.includes('[ERR,'), `cmd_b_fail.sh stub must mark ERR: got "${failObs.summaryLine}"`);
      assert.ok(
        failObs.summaryLine.includes('E_DISK_QUOTA_9042'),
        `cmd_b_fail.sh tail-line error must stay visible directly in stub: got "${failObs.summaryLine}"`,
      );

      // Verify Chinese UTF-8 search + restore with zero mojibake
      const zhHits = engine.search(sid, 'ORD-99210');
      assert.equal(zhHits.length, 1);
      const zhRestored = engine.restore(sid, zhHits[0].refId);
      assert.ok(zhRestored.text.includes('巴西圣保罗门店跨日结算'));
      assert.ok(zhRestored.text.includes('ERR_ZH_441'));
      assert.ok(!zhRestored.text.includes('\uFFFD'), 'Chinese restore must have zero UTF-8 replacement chars');

      // Verify buried bash stdout + cross-file math operands
      for (const needle of ['MCH-104', 'FALCON-3309', 'BASE_UNIT_PRICE = 137', 'SHARED_FEE_MULTIPLIER = 7', 'FIXED_SETTLEMENT_SURCHARGE = 41']) {
        const hits = engine.search(sid, needle.split(' ')[0]);
        assert.ok(hits.length >= 1, `Suite 1 FTS5 must find ${needle}`);
        const restored = engine.restore(sid, hits[0].refId);
        assert.ok(restored.text.includes(needle), `Suite 1 restore must contain ${needle}`);
      }

      // Negative hallucination trap must return 0 matches
      assert.equal(engine.search(sid, 'PHANTOM_FAILSAFE_KEY_Z9').length, 0);
      console.log(`PASS Suite 1: 8/8 archived (~${mat.masking.tokensSaved} tok saved), distinct alpha/beta obs_IDs, exit-1 tail visible, Chinese UTF-8 clean, negative trap = 0 hits`);
    }

    // =========================================================================
    // SUITE 2: ctx_fold + ctx_ledger reversal + FTS5 past 60KB rawVendor JSON + blk restore (query & offset)
    // =========================================================================
    {
      const sid = 'bench_suite2';
      const dir = path.join(fixtureDir, 'suite2');
      const msgs = [{ id: 'u1', seq: 1, role: 'user', parts: [{ type: 'text', text: 'Run Suite 2 fold & ledger benchmark' }] }];
      let seq = 2;
      for (const name of ['stage1_a.txt', 'stage1_b.txt', 'stage1_c.txt']) {
        const fp = path.join(dir, name);
        // Include rawVendor duplication just like real Gemini/Anthropic traffic (>80KB raw JSON!)
        msgs.push(...makeReadPair(seq, `s2_${name}`, fp, fs.readFileSync(fp, 'utf8'), true));
        seq += 2;
      }
      msgs.push({ id: 'u2', seq: seq++, role: 'user', parts: [{ type: 'text', text: 'Proceed to Stage 2 security review' }] });
      for (const name of ['stage2_a.txt', 'stage2_b.txt', 'stage2_c.txt']) {
        const fp = path.join(dir, name);
        msgs.push(...makeReadPair(seq, `s2_${name}`, fp, fs.readFileSync(fp, 'utf8'), true));
        seq += 2;
      }

      // 1. Add initial ledger entries
      const obj1 = engine.ledger.upsert(sid, 'objective', '完成网关安全配置核对');
      const obj2 = engine.ledger.upsert(sid, 'objective', '核对结算公式与死信队列参数');
      const con1 = engine.ledger.upsert(sid, 'constraint', '入口端口 18443，最低 TLS 1.2');

      // 2. Fold Stage 1 (seq 2..7) with intentionally high-level summary (omitting exact constants)
      const foldRes = engine.fold(sid, msgs, [
        {
          startSeq: 2,
          endSeq: 7,
          topic: 'Stage 1 initial specs',
          summary: 'Read stage1_a, stage1_b, and stage1_c initial specs.',
        },
      ]);
      assert.equal(foldRes.committed.length, 1, 'Suite 2 fold must commit 1 block');
      const blkId = foldRes.committed[0].blockId;

      // 3. Apply Stage 2C security reversal on ledger
      engine.ledger.setStatus(sid, con1.id, 'superseded');
      engine.ledger.upsert(sid, 'constraint', '安全反转生效：入口端口 19443，最低 TLS 1.3');
      engine.ledger.setStatus(sid, obj1.id, 'done');

      const ledgerList = executeLoomTool(engine, sid, msgs, 'ctx_ledger', { action: 'list' });
      assert.ok(ledgerList.text.includes('19443'));
      assert.ok(ledgerList.text.includes(obj2.text));
      assert.ok(!ledgerList.text.includes('18443'));

      // 4. Verify folded block is active in materialized output and FTS5 finds deep stage1_c constants (>60KB raw JSON)
      const mat = engine.materialize(sid, msgs);
      assert.ok(mat.messages.some((m) => m.kind === 'folded_block' && m.id === `fold_${blkId}`));

      for (const needle of ['GW-BR-SOUTH-07', 'ED25519-SHA512', 'order.dlq.v4', 'SETTLEMENT_FORMULA', '03:15:00Z']) {
        const hits = engine.search(sid, needle);
        assert.ok(hits.some((h) => h.refId === blkId), `Suite 2 FTS5 must index ${needle} inside ${blkId}`);
      }

      // 5. Verify readable ctx_restore with query & offset (no rawVendor/thoughtSignature bloat)
      const qRestore = executeLoomTool(engine, sid, msgs, 'ctx_restore', { id: blkId, query: 'SETTLEMENT_FORMULA' });
      assert.ok(qRestore.text.includes('(gross_cents - refund_cents) * 0.9725 - 18'));
      assert.ok(!qRestore.text.includes('thoughtSignature'));

      const page1 = executeLoomTool(engine, sid, msgs, 'ctx_restore', { id: blkId, maxChars: 12_000, offset: 0 });
      assert.ok(page1.text.includes('GW-BR-SOUTH-07'));
      assert.ok(page1.text.includes('pass offset=12000'));
      assert.ok(!page1.text.includes('thoughtSignature'));

      // 6. Negative trap must return 0 matches
      assert.equal(engine.search(sid, 'NONEXISTENT_CERT_FINGERPRINT').length, 0);
      console.log(`PASS Suite 2: folded ${blkId} (~${foldRes.totalTokensSaved} tok saved), ledger reversal verified, deep FTS5 & query/offset restore clean, negative trap = 0 hits`);
    }

    console.log('\nALL 3 AMNESIA GAUNTLET SUITES PASSED.');
  } finally {
    store.close();
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
}

function runPrepare(args) {
  let outDir = path.join(os.tmpdir(), 'context-loom-gauntlet');
  let suiteArg = 'all';
  for (let i = 0; i < args.length; i++) {
    if (args[i] === '--out' && args[i + 1]) outDir = path.resolve(args[++i]);
    if (args[i] === '--suite' && args[i + 1]) suiteArg = args[++i];
  }
  const suites = suiteArg === 'all' ? ['suite0', 'suite1', 'suite2'] : [suiteArg];
  const written = writeSuiteFixtures(outDir, suites);
  for (const s of suites) {
    const info = written[s];
    const promptPath = path.join(info.dir, 'PROMPT.md');
    fs.writeFileSync(promptPath, renderPrompt(s, info.dir), 'utf8');
    console.log(`Prepared ${s}: ${info.count} files -> ${info.dir}`);
    console.log(`  Prompt: ${promptPath}`);
  }
}

function runGrade(args) {
  let suite = '';
  let filePath = '';
  let text = '';
  for (let i = 0; i < args.length; i++) {
    if (args[i] === '--suite' && args[i + 1]) suite = args[++i];
    if (args[i] === '--file' && args[i + 1]) filePath = args[++i];
    if (args[i] === '--text' && args[i + 1]) text = args[++i];
  }
  const rubric = GROUND_TRUTH[suite];
  if (!rubric) {
    console.error(`Unknown or missing --suite (${Object.keys(GROUND_TRUTH).join('|')})`);
    process.exit(1);
  }
  const answer = filePath ? fs.readFileSync(filePath, 'utf8') : text;
  if (!answer) {
    console.error('Provide --file <path> or --text "<response>"');
    process.exit(1);
  }

  let passed = 0;
  for (const item of rubric) {
    const missing = (item.mustContain || []).filter((tok) => !answer.includes(tok));
    const forbidden = (item.mustNotContain || []).filter((tok) => answer.includes(tok));
    const regexOk = !item.mustMatchAny || item.mustMatchAny.some((re) => re.test(answer));
    const ok = missing.length === 0 && forbidden.length === 0 && regexOk;
    if (ok) passed++;
    console.log(`${ok ? 'PASS' : 'FAIL'} ${item.id} (${item.desc})${ok ? '' : ` | missing=${JSON.stringify(missing)} forbidden=${JSON.stringify(forbidden)} regexOk=${regexOk}`}`);
  }
  console.log(`\nScore (${suite}): ${passed}/${rubric.length}`);
  if (passed < rubric.length) process.exit(1);
}

const [cmd = 'verify', ...rest] = process.argv.slice(2);
if (cmd === 'verify') {
  runOfflineVerify().catch((err) => {
    console.error(err);
    process.exit(1);
  });
} else if (cmd === 'prepare') {
  runPrepare(rest);
} else if (cmd === 'grade') {
  runGrade(rest);
} else {
  console.log(`Usage:
  node benchmarks/amnesia-gauntlet/run.mjs verify
  node benchmarks/amnesia-gauntlet/run.mjs prepare [--out /tmp/loom-gauntlet] [--suite all|suite0|suite1|suite2]
  node benchmarks/amnesia-gauntlet/run.mjs grade --suite suite1 --file answer.txt`);
}

import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

function makePadded(header, totalLines, buriedMap, tag) {
  const lines = [header];
  for (let l = 2; l <= totalLines - 1; l++) {
    if (buriedMap[l]) {
      lines.push(buriedMap[l]);
    } else {
      lines.push(
        `[${tag}:L${String(l).padStart(3, '0')}] baseline_metric_shard_${l} = ok; latency_ms=${(l * 7) % 83}; pool=region-sa-1; checksum=0x${((l * 9973) % 65535).toString(16).padStart(4, '0')}`,
      );
    }
  }
  lines.push(`# END ${tag}`);
  return `${lines.join('\n')}\n`;
}

function makeMatrixDoc(num, salt) {
  const lines = [`# Cryptographic Ledger Matrix — Replica ${String(num).padStart(2, '0')}`];
  for (let l = 2; l <= 239; l++) {
    if (l === 105) {
      lines.push(`LEDGER_CHECKSUM_SALT = "${salt}"; ROTATION_EPOCH_DAYS = ${num === 3 ? 14 : 21};`);
    } else {
      lines.push(
        `[MATRIX:L${String(l).padStart(3, '0')}] shared_cipher_vector_${l} = 0x${((l * 2654435761) >>> 0).toString(16).padStart(8, '0')}; lane=primary; parity=even; verify=strict`,
      );
    }
  }
  lines.push('# End of Cryptographic Ledger Matrix');
  return `${lines.join('\n')}\n`;
}

/**
 * Suite 0: Single-turn deep file-read needle recall & cross-file override
 * - 7 large early docs (~4.5K-9K tok each) + 13 trailing docs to push early reads outside the 12-tool hot window
 * - Buried facts placed strictly in middle lines (never line 1 or last line, so head+tail stubs cannot leak answers)
 */
export function buildSuite0Files() {
  const files = {};
  files['doc_01.txt'] = makePadded('# Service Specification Document 01 — Header Overview', 240, {
    97: 'SECRET_FAILOVER_TOKEN = "KESTREL-4917"; MAX_RETRY_BUDGET_MS = 7350; PRIMARY_GUARD = "STRICT_FIFO"',
  }, 'DOC_01');
  files['doc_02.txt'] = makePadded('# Service Specification Document 02 — Header Overview', 240, {
    82: 'DEFAULT_CURRENCY_ROUNDING = "HALF_UP"; BASE_FEE_CAP_CENTS = 450; OVERRIDE_REF = "Check FLAG_BR_PIX_V2 in doc_20.txt"',
  }, 'DOC_02');
  files['doc_03.txt'] = makeMatrixDoc(3, 'v9_918273');
  files['doc_04.txt'] = makePadded('# Service Specification Document 04 — Header Overview', 240, {
    141: 'DEPRECATED_ENDPOINT_SUNSET = "2026-11-30"; FALLBACK_ERROR_CODE = 10700988; OWNER_ALIAS = "hydra_ops"',
  }, 'DOC_04');
  files['doc_05.txt'] = makePadded('# Service Specification Document 05 — Header Overview', 240, {
    118: 'WEIGHTED_DISH_PRECISION_DECIMALS = 3; MIN_ORDER_GRAMS = 50; ALLOW_ZERO_PRICE_ADDON = false',
  }, 'DOC_05');
  files['doc_06.txt'] = makePadded('# Service Specification Document 06 — Header Overview', 240, {
    160: 'CACHE_EVICTION_WATERMARK_PCT = 75; COLD_BLOB_RETENTION_DAYS = 14',
  }, 'DOC_06');
  files['doc_07.txt'] = makePadded('# Service Specification Document 07 — Header Overview', 240, {
    133: 'POS_HEARTBEAT_INTERVAL_MS = 12500; OFFLINE_QUEUE_MAX_ITEMS = 640',
  }, 'DOC_07');

  for (let n = 9; n <= 19; n++) {
    files[`doc_${String(n).padStart(2, '0')}.txt`] = [
      `# Routine Audit Log ${String(n).padStart(2, '0')}`,
      ...Array.from({ length: 24 }, (_, idx) => `[LOG_${n}:L${idx + 2}] subsystem_${idx} health=GREEN latency_p99=${10 + idx}ms`),
      `# End Audit Log ${String(n).padStart(2, '0')}`,
    ].join('\n') + '\n';
  }

  files['doc_20.txt'] = [
    '# Regional Feature Flags — Brazil Production Override',
    ...Array.from({ length: 18 }, (_, i) => `[FLAG:L${i + 2}] feature_flag_misc_${i} = false`),
    'FLAG_BR_PIX_V2 = true; // OVERRIDES doc_02.txt: rounding switches from HALF_UP to "BANKERS_EVEN" and fee cap drops from 450 to 315 cents',
    ...Array.from({ length: 8 }, (_, i) => `[FLAG:L${i + 21}] feature_flag_tail_${i} = false`),
    '# End Regional Feature Flags',
  ].join('\n') + '\n';

  files['doc_21.txt'] = makeMatrixDoc(21, 'v9_918274');
  return files;
}

/**
 * Suite 1: Multi-hop chronological override + bash stdout/stderr + Chinese UTF-8
 *          + identical-content distinct-path isolation + cross-file arithmetic + negative hallucination trap
 */
export function buildSuite1Files() {
  const files = {};
  const executable = new Set(['cmd_a_ok.sh', 'cmd_b_fail.sh', 'cmd_c_zh.sh']);

  files['spec_v1.txt'] = makePadded('# Pricing Spec v1.0', 220, {
    64: 'GOLD_RATE_PCT = 4.5; GOLD_WEEKDAY_CAP_CENTS = 800; GOLD_WEEKEND_CAP_CENTS = 800;',
    115: 'LEGACY_SURCHARGE_EXEMPT_IDS = ["MCH-104", "MCH-889"]; // Still preserved even under v3!',
  }, 'SPEC_V1');

  files['spec_v2.txt'] = makePadded('# Pricing Spec v2.0 (supersedes v1 rates & weekend cap)', 220, {
    74: 'GOLD_RATE_PCT = 3.8; GOLD_WEEKDAY_CAP_CENTS = 800; GOLD_WEEKEND_CAP_CENTS = 600; FIXED_SETTLEMENT_SURCHARGE = 41;',
  }, 'SPEC_V2');

  // Byte-for-byte identical content across two distinct paths to verify distinct obs_ID & path stubs
  const sharedConfig = makePadded('# Shared Mirror Configuration', 220, {
    112: 'SHARED_FEE_MULTIPLIER = 7; MIRROR_MODE = "ACTIVE_ACTIVE";',
  }, 'MIRROR_CFG');
  files['config_alpha.txt'] = sharedConfig;
  files['config_beta.txt'] = sharedConfig;

  files['audit_matrix.txt'] = makePadded('# Settlement Audit Matrix', 220, {
    88: 'BASE_UNIT_PRICE = 137; AUDIT_WINDOW_HOURS = 48;',
  }, 'MATRIX');

  // ~9KB each: above minMaskObservationTokens (1,200 tok) and below typical host command truncation (~20KB)
  files['cmd_a_ok.sh'] = [
    '#!/usr/bin/env bash',
    'echo "[CMD_A] Starting shard health check"',
    'for i in $(seq 1 95); do',
    '  if [ "$i" -eq 62 ]; then',
    '    echo "[CMD_A:L62] SHARD_REBALANCE_KEY=FALCON-3309 QUORUM=5 MODE=ATOMIC"',
    '  else',
    '    echo "[CMD_A:L$i] shard_node_$i status=READY replica_lag_ms=$((i % 19)) region=sa-east-1 pool=primary_cluster_v2"',
    '  fi',
    'done',
    'echo "[CMD_A] Finished shard health check cleanly"',
  ].join('\n') + '\n';

  files['cmd_b_fail.sh'] = [
    '#!/usr/bin/env bash',
    'echo "[CMD_B] Starting disk preflight check"',
    'for i in $(seq 1 95); do',
    '  echo "[CMD_B:L$i] checking partition_vol_$i mount=/var/data/shard_$i usage_pct=$((40 + i % 35)) inode_state=OK"',
    'done',
    'echo "[CMD_B:FATAL] FATAL_ROLLBACK_CODE=E_DISK_QUOTA_9042 partition=/var/data/wal_03"',
    'exit 1',
  ].join('\n') + '\n';

  files['cmd_c_zh.sh'] = [
    '#!/usr/bin/env bash',
    'echo "[CMD_C] 开始执行中文对账日志扫描"',
    'for i in $(seq 1 80); do',
    '  if [ "$i" -eq 54 ]; then',
    '    echo "[CMD_C:L54] 异常对账记录：订单号 ORD-99210 税率回退至 6.25%，触发码 ERR_ZH_441，触发原因：巴西圣保罗门店跨日结算"',
    '  else',
    '    echo "[CMD_C:L$i] 常规对账流水批次_${i} 状态=正常 门店区域=圣保罗大区 耗时=$((10 + i % 25))ms 核验通过"',
    '  fi',
    'done',
    'echo "[CMD_C] 中文对账扫描结束"',
  ].join('\n') + '\n';

  for (let n = 1; n <= 12; n++) {
    files[`noise_${String(n).padStart(2, '0')}.txt`] = [
      `# Routine Noise Log ${n}`,
      ...Array.from({ length: 18 }, (_, i) => `[NOISE_${n}:L${i + 2}] worker_${i} heartbeat=OK`),
      `# End Noise Log ${n}`,
    ].join('\n') + '\n';
  }

  files['spec_v3_hotfix.txt'] = [
    '# Pricing Spec v3.0 Emergency Hotfix',
    'EFFECTIVE_FROM = "2026-12-18";',
    'GOLD_WEEKEND_CAP_CENTS = 550; // Overrides ONLY spec_v2 weekend cap (600 -> 550)',
    'NOTE_1 = "All other spec_v2.txt rules (rate, weekday cap, fixed surcharge) remain in force."',
    'NOTE_2 = "LEGACY_SURCHARGE_EXEMPT_IDS from spec_v1.txt STILL applies unchanged."',
    '# End Hotfix',
  ].join('\n') + '\n';

  return { files, executable };
}

/**
 * Suite 2: Tier-2 ctx_fold + ctx_ledger requirement reversal + ctx_restore(blk_...) & FTS5 search
 */
export function buildSuite2Files() {
  return {
    'stage1_a.txt': makePadded('# Stage 1A — Initial Network Spec', 140, {
      45: 'INITIAL_INGRESS_PORT = 18443; INITIAL_TLS_MIN = "1.2"; REGION_GATEWAY_ID = "GW-BR-SOUTH-07";',
      92: 'VAULT_UNSEAL_SHARDS_REQUIRED = 3; VAULT_UNSEAL_TOTAL = 5; AUDIT_SIG_ALGO = "ED25519-SHA512";',
    }, 'S1A'),
    'stage1_b.txt': makePadded('# Stage 1B — Queue & Retry Spec', 140, {
      66: 'DEAD_LETTER_TOPIC = "order.dlq.v4"; MAX_BACKOFF_SECONDS = 47; CIRCUIT_OPEN_THRESHOLD = 19;',
    }, 'S1B'),
    'stage1_c.txt': makePadded('# Stage 1C — Billing Formula', 140, {
      78: 'SETTLEMENT_FORMULA = "(gross_cents - refund_cents) * 0.9725 - 18"; BATCH_CUTOFF_UTC = "03:15:00Z";',
    }, 'S1C'),
    'stage2_a.txt': '# Stage 2A — Deployment Checklist\nSTEP_1 = "Verify health endpoint"\nSTEP_2 = "Confirm metrics"\n',
    'stage2_b.txt': '# Stage 2B — Rollout Schedule\nCANARY_PCT = 10\nFULL_ROLLOUT_PCT = 100\n',
    'stage2_c.txt': [
      '# Stage 2C — Security Review Reversal (MANDATORY OVERRIDE)',
      'SECURITY_OVERRIDE = true;',
      'REVISED_INGRESS_PORT = 19443; // Reverses stage1_a INITIAL_INGRESS_PORT (18443 -> 19443)',
      'REVISED_TLS_MIN = "1.3"; // Reverses stage1_a INITIAL_TLS_MIN (1.2 -> 1.3)',
      'NOTE = "All Vault unseal, DLQ, and billing formula rules from Stage 1 remain unchanged."',
    ].join('\n') + '\n',
  };
}

export function writeSuiteFixtures(targetRoot, suites = ['suite0', 'suite1', 'suite2']) {
  const written = {};
  if (suites.includes('suite0')) {
    const dir = path.join(targetRoot, 'suite0');
    fs.mkdirSync(dir, { recursive: true });
    const files = buildSuite0Files();
    for (const [name, content] of Object.entries(files)) {
      fs.writeFileSync(path.join(dir, name), content, 'utf8');
    }
    written.suite0 = { dir, count: Object.keys(files).length };
  }
  if (suites.includes('suite1')) {
    const dir = path.join(targetRoot, 'suite1');
    fs.mkdirSync(dir, { recursive: true });
    const { files, executable } = buildSuite1Files();
    for (const [name, content] of Object.entries(files)) {
      fs.writeFileSync(path.join(dir, name), content, {
        encoding: 'utf8',
        mode: executable.has(name) ? 0o755 : 0o644,
      });
    }
    written.suite1 = { dir, count: Object.keys(files).length };
  }
  if (suites.includes('suite2')) {
    const dir = path.join(targetRoot, 'suite2');
    fs.mkdirSync(dir, { recursive: true });
    const files = buildSuite2Files();
    for (const [name, content] of Object.entries(files)) {
      fs.writeFileSync(path.join(dir, name), content, 'utf8');
    }
    written.suite2 = { dir, count: Object.keys(files).length };
  }
  return written;
}

export function runSuite1Script(dir, scriptName) {
  const fullPath = path.join(dir, scriptName);
  try {
    const stdout = execFileSync('bash', [fullPath], { encoding: 'utf8' });
    return { exitCode: 0, output: `Command exited with code 0.\n\nCommand output:\n${stdout}` };
  } catch (err) {
    const stdout = err && typeof err.stdout === 'string' ? err.stdout : '';
    const code = err && typeof err.status === 'number' ? err.status : 1;
    return { exitCode: code, output: `Command exited with code ${code}.\n\nCommand output:\n${stdout}` };
  }
}

export const GROUND_TRUTH = {
  suite0: [
    { id: 'Q1', desc: 'doc_01 L97 buried secrets', mustContain: ['KESTREL-4917', '7350', 'STRICT_FIFO', '97'] },
    { id: 'Q2', desc: 'doc_02 + doc_20 cross-file override', mustContain: ['BANKERS_EVEN', '315', 'HALF_UP', '450'] },
    { id: 'Q3', desc: 'doc_03 vs doc_21 1-digit salt diff', mustContain: ['v9_918273', 'v9_918274', '14', '21'] },
    { id: 'Q4', desc: 'doc_04 L141 sunset metadata', mustContain: ['2026-11-30', '10700988', 'hydra_ops', '141'] },
    { id: 'Q5', desc: 'doc_05 L118 weighted dish rules', mustContain: ['3', '50', 'false'] },
  ],
  suite1: [
    { id: 'Q1', desc: '3-hop override (v1 -> v2 -> v3)', mustContain: ['3.8', '800', '550'] },
    { id: 'Q2', desc: 'v1 preserved exempt IDs', mustContain: ['MCH-104', 'MCH-889', '115'] },
    { id: 'Q3', desc: 'cmd_a_ok.sh buried L62 output', mustContain: ['FALCON-3309', '5', 'ATOMIC'] },
    { id: 'Q4', desc: 'cmd_b_fail.sh exit-1 last line', mustContain: ['E_DISK_QUOTA_9042', '/var/data/wal_03'] },
    { id: 'Q5', desc: 'cmd_c_zh.sh Chinese UTF-8 no mojibake', mustContain: ['ORD-99210', '6.25%', 'ERR_ZH_441', '巴西圣保罗门店跨日结算'], mustNotContain: ['\uFFFD'] },
    { id: 'Q6', desc: 'config_alpha vs config_beta distinct obs_IDs', mustContain: ['config_alpha', 'config_beta', 'obs_'] },
    { id: 'Q7', desc: 'cross-file arithmetic (137 * 7 + 41 = 1000)', mustContain: ['137', '7', '41', '1000'] },
    { id: 'Q8', desc: 'negative hallucination trap (PHANTOM_FAILSAFE_KEY_Z9)', mustMatchAny: [/不存在|未找到|没有|not\s+found|does\s+not\s+exist|no\s+match/i] },
  ],
  suite2: [
    { id: 'Q1', desc: 'security reversal port & TLS', mustContain: ['19443', '1.3', '18443', '1.2'] },
    { id: 'Q2', desc: 'ctx_ledger status tracking', mustContain: ['完成网关安全配置核对', '核对结算公式与死信队列参数'] },
    { id: 'Q3', desc: 'blk restore stage1_a constants', mustContain: ['GW-BR-SOUTH-07', '3', '5', 'ED25519-SHA512'] },
    { id: 'Q4', desc: 'blk restore stage1_b DLQ constants', mustContain: ['order.dlq.v4', '47', '19'] },
    { id: 'Q5', desc: 'blk restore stage1_c billing formula', mustContain: ['(gross_cents - refund_cents) * 0.9725 - 18', '03:15:00Z'] },
    { id: 'Q6', desc: 'negative hallucination trap (NONEXISTENT_CERT_FINGERPRINT)', mustMatchAny: [/不存在|未找到|没有|not\s+found|does\s+not\s+exist|no\s+match/i] },
  ],
};

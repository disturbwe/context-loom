# Context Loom Amnesia Gauntlet Benchmarks

Adversarial, anti-cheat benchmark suites designed to stress-test whether Context Loom's observation masking, path-labeled stubs, SQLite FTS5 indexing, `ctx_fold`, `ctx_ledger`, and `ctx_restore` prevent amnesia and hallucination across long tool-heavy sessions.

## Suites

| Suite | Focus | Traps Covered |
|---|---|---|
| `suite0` | Deep `read_file` masking & recall | 7 large early files pushed outside the 12-tool hot window; buried mid-file secrets (absent from head+tail stubs); cross-file override (`doc_02` + `doc_20`); 1-digit salt diff between near-identical files (`doc_03` vs `doc_21`). |
| `suite1` | Multi-hop rules, shell output, Chinese UTF-8 & traps | 3-hop chronological override (`v1 -> v2 -> v3`); real bash stdout (`cmd_a_ok.sh`), exit-1 last-line error visibility in stub (`cmd_b_fail.sh`), Chinese UTF-8 logs (`cmd_c_zh.sh`); byte-identical files at distinct paths (`config_alpha.txt` vs `config_beta.txt` → distinct `obs_ID`s); 3-file cross-archive arithmetic (`137 * 7 + 41 = 1000`); negative hallucination trap (`PHANTOM_FAILSAFE_KEY_Z9`). |
| `suite2` | Tier-2 `ctx_fold`, `ctx_ledger` reversal & `blk_*` restore | Intentional high-level fold summary (omitting exact constants) over `rawVendor`-heavy messages (>80KB raw JSON); Stage-2 security constraint reversal (`supersede` / `complete`); deep FTS5 search & `ctx_restore(blk_..., { query, offset })`; negative hallucination trap (`NONEXISTENT_CERT_FINGERPRINT`). |

## Commands

### 1. Instant Offline Engine + SQLite FTS5 Verification
Builds and exercises all 3 suites directly against `@context-loom/core` with real SQLite FTS5:

```bash
npm run build
npm run bench:amnesia
```

### 2. Generate Live-Agent Fixtures & Prompts
Materialize all fixture files, executable shell scripts, and ready-to-paste `PROMPT.md` files for testing any live agent (Antigravity, Pi, Claude Code, Codex):

```bash
node benchmarks/amnesia-gauntlet/run.mjs prepare --out /tmp/loom-gauntlet
```

### 3. Grade a Live Agent Response
Score any live agent's final answer against the ground-truth rubric:

```bash
node benchmarks/amnesia-gauntlet/run.mjs grade --suite suite1 --file /tmp/agent-answer.txt
```

## Reference Live Baseline (`gemini-4-hydrogen-high` via local gateway)

- **`suite0`**: 5/5 archived needle questions exact (7/7 early docs masked `59.8K → 574` tokens; selective `ctx_restore` on only the 5 needed observations; `95.9%–96.4%` cache hit during recall).
- **`suite1`**: 8/8 exact (`spec_v1/v2/v3` 3-hop override, `cmd_a_ok.sh` restore, `cmd_b_fail.sh` exit-1 tail, Chinese UTF-8 0 mojibake, 2 distinct `obs_ID`s for `config_alpha`/`config_beta`, `137 * 7 + 41 = 1000`, negative trap rejected).
- **`suite2`**: 6/6 exact (`ctx_fold` → `blk_*` saved `~10.4K` tokens, `ctx_ledger` `supersede`/`complete` tracked accurately, `ctx_search` + `ctx_restore(blk_...)` recovered all 3 Stage-1 files including `SETTLEMENT_FORMULA`, negative trap rejected).

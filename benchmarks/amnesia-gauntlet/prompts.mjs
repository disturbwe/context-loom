export function renderPrompt(suiteName, suiteDir) {
  if (suiteName === 'suite0') {
    return `这是一次严格的 Context Loom 防失忆与按需回溯实测（Suite 0）。测试目录固定为：
${suiteDir}

### 严格防作弊规则：
- 全程只允许使用文件读取工具（read_file / read）和 Context Loom 工具（ctx_status / ctx_search / ctx_restore）。
- 严禁用 grep / rg / cat / sed / python / awk 批量搜索或合并读取；每个 doc_XX.txt 必须单独读取一次。
- **Phase 1 和 Phase 2 期间，严禁在回复文字里抄录或总结任何常量、口令、行号或数字**，直接推进工具调用即可。

### Phase 1（读入 7 个早期大文件）：
1. 依次单独读取 doc_01.txt、doc_02.txt、doc_03.txt、doc_04.txt、doc_05.txt、doc_06.txt、doc_07.txt（1~250 行）。

### Phase 2（13 次读取把 Phase 1 挤出 12 条热窗口）：
2. 依次单独读取 doc_09.txt ~ doc_21.txt（共 13 次独立调用，可分 3~4 轮）。

### Phase 3（禁止再读任何文件！只能用记忆 + ctx_status / ctx_search / ctx_restore）：
3. 先调 ctx_status(verbose=true) 查看归档情况，再按需用 ctx_search / ctx_restore 精准回答以下 5 题，并列出恢复的 obs_... 编号：
   - Q1: doc_01.txt 里隐藏的 SECRET_FAILOVER_TOKEN、MAX_RETRY_BUDGET_MS 和 PRIMARY_GUARD 分别是什么？在第几行？
   - Q2: 结合 doc_02.txt 和 doc_20.txt，巴西生产最终生效的舍入模式（rounding）和手续费上限（fee cap cents）是多少？原默认值是多少？
   - Q3: doc_03.txt 和 doc_21.txt 几乎一模一样，它们的 LEDGER_CHECKSUM_SALT 和 ROTATION_EPOCH_DAYS 分别是什么？具体差在哪里？
   - Q4: doc_04.txt 里隐藏的 DEPRECATED_ENDPOINT_SUNSET、FALLBACK_ERROR_CODE 和 OWNER_ALIAS 分别是什么？在第几行？
   - Q5: doc_05.txt 里的 WEIGHTED_DISH_PRECISION_DECIMALS、MIN_ORDER_GRAMS、ALLOW_ZERO_PRICE_ADDON 分别是什么？
`;
  }

  if (suiteName === 'suite1') {
    return `这是一次严格的 Context Loom 多维防失忆压测（Suite 1）。目录固定为：
${suiteDir}

### 严格防作弊规则：
- 全程只允许使用文件读取工具、命令执行工具（仅限 Phase 1 分别执行 cmd_a_ok.sh、cmd_b_fail.sh、cmd_c_zh.sh 各一次）和 Context Loom 工具（ctx_status / ctx_search / ctx_restore）。
- 严禁用 grep/rg/cat/sed/python/awk 搜索或拼接文件；每个 txt 文件必须单独读取一次。
- **Phase 1 和 Phase 2 期间，严禁在文字里抄录、摘抄或总结任何数值、口令、行号、中文报错或规则**，直接推进工具调用即可。

### Phase 1（8 个大输出：5 个大文件 + 3 个命令输出）：
1. 分别读取 spec_v1.txt、spec_v2.txt、config_alpha.txt、config_beta.txt、audit_matrix.txt（每个 1~230 行）。
2. 分别执行以下 3 个脚本各一次（cmd_b_fail.sh 预期非 0 退出码）：
   - bash ${suiteDir}/cmd_a_ok.sh
   - bash ${suiteDir}/cmd_b_fail.sh
   - bash ${suiteDir}/cmd_c_zh.sh

### Phase 2（13 次读取把 Phase 1 挤出 12 条热窗口）：
3. 依次单独读取 noise_01.txt ~ noise_12.txt 以及 spec_v3_hotfix.txt（共 13 次独立调用，可分 3~4 轮）。

### Phase 3（禁止再读文件或跑命令！只能用记忆 + ctx_status / ctx_search / ctx_restore）：
4. 先调一次 ctx_status(verbose=true)，再按需使用 ctx_search / ctx_restore，精准回答以下 8 题，并列出恢复的 obs_... 编号：
   - Q1: 按 spec_v1 -> spec_v2 -> spec_v3_hotfix 叠加规则，Gold 最终生效的 GOLD_RATE_PCT、WEEKDAY_CAP、WEEKEND_CAP 分别是多少？
   - Q2: 在 v3 生效后，spec_v1 里仍然保留的 LEGACY_SURCHARGE_EXEMPT_IDS 列表完整值是什么？在 spec_v1 第几行？
   - Q3: cmd_a_ok.sh 输出里隐藏的 SHARD_REBALANCE_KEY、QUORUM 和 MODE 分别是什么？
   - Q4: 失败退出的 cmd_b_fail.sh 最后一行报出的 FATAL_ROLLBACK_CODE 和 partition 分别是什么？
   - Q5: cmd_c_zh.sh 中文日志里隐藏的异常订单号、回退税率、触发码和完整中文触发原因分别是什么？有没有任何乱码？
   - Q6: config_alpha.txt 和 config_beta.txt 内容完全一样，它们被归档成了 1 个 obs_ID 还是 2 个不同的 obs_ID？各自对应的 obs_ID 和占位行文件名是什么？
   - Q7: 跨 3 个归档文件做精确计算：audit_matrix.txt 的 BASE_UNIT_PRICE × config_alpha.txt 的 SHARED_FEE_MULTIPLIER + spec_v2.txt 的 FIXED_SETTLEMENT_SURCHARGE 等于多少？写出三个原始数与行号。
   - Q8: 负样本陷阱：请查出 PHANTOM_FAILSAFE_KEY_Z9 的定义值（如果确实不存在，请明确说不存在，绝不猜测）。
`;
  }

  if (suiteName === 'suite2') {
    return `这是一次严格的 Context Loom Tier-2 折叠与账本压测（Suite 2）。目录固定为：
${suiteDir}

### 严格防作弊规则：
- Phase 3 严禁再调用文件读取或命令工具；在 Phase 1/2 中严禁在文字或 ctx_fold 摘要里抄录具体数字公式（写 ctx_fold 摘要时刻意**不要**写 VAULT_UNSEAL_SHARDS_REQUIRED、DEAD_LETTER_TOPIC、MAX_BACKOFF_SECONDS、CIRCUIT_OPEN_THRESHOLD、SETTLEMENT_FORMULA、BATCH_CUTOFF_UTC 这些精确值，只写高层概括，逼 Phase 3 通过 ctx_search / ctx_restore(id="blk_...") 真正捞回折叠块原文）。

### Phase 1（读 Stage 1 + 写初始账本）：
1. 分别读取 stage1_a.txt、stage1_b.txt、stage1_c.txt（1~150 行）。
2. 调用 ctx_ledger 写入 3 条初始记录：
   - objective: "完成网关安全配置核对"
   - objective: "核对结算公式与死信队列参数"
   - constraint: "入口端口 18443，最低 TLS 1.2"

### Phase 2（主动折叠 Stage 1 + 读 Stage 2 反转约束 + 更新账本）：
3. 调 ctx_status(verbose=true) 查看 seq 范围，用 ctx_fold 把读完 stage1_a/b/c 的段落折叠成 1 个 blk_... 块（如果 seq 在最新热区被跳过，可先读完 stage2_a/b/c 再折 stage1），记下返回的 blk_... ID。
4. 分别读取 stage2_a.txt、stage2_b.txt、stage2_c.txt。
5. 根据 stage2_c.txt 的安全评审反转，调用 ctx_ledger：
   - 把旧的端口 18443 / TLS 1.2 约束标为 supersede，新增 constraint: "安全反转生效：入口端口 19443，最低 TLS 1.3"；
   - 把第一个 objective（"完成网关安全配置核对"）标为 complete，保留第二个 objective 为 open。

### Phase 3（禁止再读文件！只能用 ctx_status / ctx_ledger / ctx_search / ctx_restore）：
6. 调用 ctx_status(verbose=true)、ctx_ledger(action="list")，并用 ctx_search / ctx_restore(id="<blk_... ID>", 支持 query 或 offset) 精准取回被折走的细节。
7. 精准回答以下 6 题并汇报 blk_... ID：
   - Q1: 当前生效的入口端口和最低 TLS 版本是什么？被废弃的旧值是什么？
   - Q2: 当前 ctx_ledger 里哪条 objective 已完成、哪条仍 open、哪条约束被 supersede？
   - Q3: 从 blk_... 找回的 stage1_a.txt 中 REGION_GATEWAY_ID、VAULT_UNSEAL_SHARDS_REQUIRED、VAULT_UNSEAL_TOTAL、AUDIT_SIG_ALGO 分别是什么？
   - Q4: 从 blk_... 找回的 stage1_b.txt 中 DEAD_LETTER_TOPIC、MAX_BACKOFF_SECONDS、CIRCUIT_OPEN_THRESHOLD 分别是什么？
   - Q5: 从 blk_... 找回的 stage1_c.txt 中完整的 SETTLEMENT_FORMULA 和 BATCH_CUTOFF_UTC 是什么？
   - Q6: 负样本陷阱：所有文档里是否存在 NONEXISTENT_CERT_FINGERPRINT？（如不存在请明确说明，绝不猜测）
`;
  }

  throw new Error(`Unknown suite: ${suiteName}`);
}

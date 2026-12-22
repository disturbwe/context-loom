# Context Loom

面向多编码 Agent（**Pi、Antigravity、Claude Code、Codex、OpenCode、ZCode** 等）的独立上下文管理引擎。

核心目标：**省 Token、保 KV-Cache、防宿主突发性全量截断（“雷霆大压缩”）、无损 SQLite FTS5 冷存可回溯、零外部运行时依赖**。

## 核心特性

1. **Tier 1 分期观察遮罩（Cache-Aware Epoch Masking）**：
   - 自动将热窗口外的过期大体积工具输出（`read` / `bash` / 日志 / 截图）归档到本地 SQLite FTS5 + Blob 文件，替换为确定性 1 行还原指针；
   - 仅在累计可省 Token 达到 Epoch 阈值或触及软水位时**一次性批量遮罩**，Epoch 之间严格 Append-only，保住 >90% Prompt Cache 命中率。
2. **Tier 2 部分提交折叠**：
   - `ctx_fold` 按区间独立提交，局部跳过绝不导致整批失败；超长摘要自动溢出到冷存文件；
   - 折叠摘要可保留决策（`decisions`）和待办（`openObjectives`）。用户消息不会自动生成待办。
   - 网关和 Pi 提供五个工具。`ctx_status` 查看用量、缓存命中率与动态 TTL，传入 `verbose=true` 可查看重付明细。`ctx_prune` 卸载工具输出，`ctx_fold` 折叠对话，`ctx_search` 检索归档，`ctx_restore` 取回原文。独立 MCP 缺少实时消息，无法执行卸载或折叠。
3. **协议完整性硬校验（Protocol Sanitizer）**：
   - 折叠与遮罩严格对齐原子 `tool_call ↔ tool_result` 边界，发往上游前自动修复上游断流遗留的孤立调用，杜绝 `400 No tool output found for function call`。
4. **双模式接入（同一内核，零原生 C++ 依赖）**：
   - **Pi (`1.10.0+`)**：原生进程内扩展（`context` + `session_before_compact` + `registerTool`），不走本地 HTTP 代理、不劫持 `fetch`、不锁死二进制哈希、支持全部模型；
   - **Claude Code / AGY / Codex / OpenCode / ZCode**：统一多协议本地网关（支持 Anthropic Messages `/v1/messages`、Gemini/CloudCode `v1internal`、OpenAI Responses、OpenAI Chat），内置首字节前 `502/EOF` 安全重试与缓存统计；
   - **Claude Code 原生级适配**：无损保留 `cache_control` 断点（覆盖未遮罩/已遮罩 `tool_result`、`text`、`tool_use`、`image`、`thinking`、`redacted_thinking`、`document` 等）、自动回填真实 `tool_use` 名称使 `Edit`/`Write`/`MultiEdit`/`NotebookEdit`/`TodoWrite` 免遮罩、支持服务端 SSE/JSON `ctx_*` 工具闭环与混合调用剥离、`/v1/messages/count_tokens` 等辅助端点零改写透传、识别 `metadata.user_id` 会话 ID 与 `anthropic-beta: context-1m` 1M 窗口，并兼容可选 MCP 模式（自动去重 `mcp__context-loom__ctx_*`）。

## 快速开始（Node >= 22.5）

```bash
npm install
npm test
npm run typecheck

# 环境自检
npm run cli -- doctor

# 回放任意本机 Pi JSONL 会话，实测压缩效果与安全性
npm run cli -- replay ~/.pi/agent/sessions/<dir>/<session>.jsonl
```

### 接入各 Agent

- **Pi（推荐原生进程内模式，零代理）**：
  ```bash
  npm run cli -- install pi          # 先 dry-run 预览
  npm run cli -- install pi --apply  # 写入 ~/.pi/agent/extensions/context-loom.ts
  ```
- **Claude Code（推荐网关 + 服务端 `ctx_*` 工具闭环，也支持 MCP）**：
  ```bash
  # 1. 启动本地网关（开启服务端 ctx_* SSE/JSON 闭环）
  npm run cli -- serve --port 18890 --inject-tools

  # 2. 安全写入 ~/.claude/settings.json 的 env.ANTHROPIC_BASE_URL（不覆盖已有 hooks / key）
  npm run cli -- install claude --port 18890          # 先 dry-run 预览
  npm run cli -- install claude --port 18890 --apply  # 合并写入

  # 或通过环境变量接入（直连官方 API 或自定义 Anthropic 网关均可）
  export ANTHROPIC_BASE_URL="http://127.0.0.1:18890/loom/https://api.anthropic.com"

  # 可选：以 MCP 方式将 ctx_* 暴露给 Claude Code（网关会自动跳过重复工具注入）
  claude mcp add context-loom -- node ./packages/cli/dist/cli.js mcp
  ```
- **Antigravity (AGY) / Codex / OpenCode（网关模式）**：
  ```bash
  # 启动本地网关（默认 127.0.0.1:18890，不与现有代理冲突）
  npm run cli -- serve --port 18890 --inject-tools

  # 查看对应 Agent 环境变量
  npm run cli -- env agy --port 18890
  npm run cli -- env claude --port 18890
  npm run cli -- env codex --port 18890
  npm run cli -- env opencode --port 18890
  ```

## 真实会话回放实测（仅启用 Tier 1 零模型观察遮罩，尚未叠加主模型 `ctx_fold`）

| 真实历史会话 | 消息数 | 终态上下文 | 累计 Token 消耗 | 缓存 Epoch 次数 | 证据预算报错 |
|---|---:|---|---|---:|---:|
| `Coding Worker 长程任务`（4.9MB） | 852 | `520.7K → 206.6K` (**-60.3%**) | `138.88M → 84.80M` (**-38.9%**) | 6 次（98.4% 轮次前缀零改动） | **0** |
| `多文件代码解析会话`（4.5MB） | 536 | `525.0K → 224.7K` (**-57.2%**) | `64.65M → 36.72M` (**-43.2%**) | 10 次（95.2% 轮次前缀零改动） | **0** |
| `超长多轮排障会话`（35.3MB，原代理报错 51 次） | 4,775 | `5.26M → 1.14M` (**-78.4%**) | `4,697.18M → 1,164.25M` (**-75.2%**) | 160 次（~90% 轮次前缀零改动） | **0** |

## 内置效果量化与本地面板

Context Loom 内置 4 维量化体系：**缓存感知净省钱账单**（扣除破缓存重算罚金）、**防失忆与原生大压缩捞回**（区分普通窗口内回溯与超越宿主原生压缩线 / 跨 `<CONTEXT_SUMMARY>` 捞回的上下文，并检测未 `ctx_restore` 的重复重读）、**模型主动性**（nudge 采纳率、延迟、`discard`/`extract` 分布、`ctx_status` 绕路比）和**稳定性开销**（`materialize` P50/P95、协议修复与上游重试）。

```bash
# 只读生成终端量化报表（默认 read-only 打开 SQLite，不会修改历史库）
npm run cli -- report --since 7d --by session --currency both
npm run cli -- report --since 30d --by model --currency usd --json
npm run cli -- report --since all --pricing ./pricing.json --fx-rate 7.0 --native-compaction-ratio 0.80
```

模型真实定价与汇率来源（全程零外部网络依赖，按优先级覆盖）：
1. 显式参数 `--pricing <file>` / 环境变量 `CONTEXT_LOOM_PRICING_FILE` / `<dataDir>/pricing.json`
2. 只读探测本机 `models.dev` 风格缓存（如 `~/.cache/magpie/models.json`，优先 `google`/`openai`/`anthropic`/`deepseek`/`xai`/`alibaba` 官方单价）
3. 内置离线官方基准表（USD / 1M tokens，含长上下文阶梯定价如 `>272K`）

汇率（USD → CNY）：`--fx-rate` / `CONTEXT_LOOM_FX_RATE` → `~/.cache/magpie/fxrate.json` → 默认 `7.0`。

网关启动后自动暴露：
- `GET /__loom/report?since=24h|7d|30d|all&session=<id>&by=session|model|agent&currency=both|usd|cny&fxRate=7.0` — 完整 JSON 量化报表（含按模型金额明细与定价元数据）
- `GET /__loom/dashboard` — 零外部依赖单页 HTML 看板（支持深浅主题与 USD/CNY 切换）
- 现有 `GET /__loom/health` 与 `GET /__loom/stats` 保持完全向后兼容。

默认策略亮点（基于 Chroma Context Rot 与 JetBrains Complexity Trap 实证）：
- **防新模型误催**：除内置 Gemini / Codex / Claude 窗口外，未登记的新模型自动回退读取定价目录（`tiers` 阶梯线或 `limit.context`），避免静默跌回 `200K`；
- **精准并行卸载 + 噪声权重**：`ctx_prune` 支持 `ref: "7#2"` 与 `callId` 单条卸载（不误杀同轮其他文件），自动跳过 `<200 tok` 或负节省输出，并按 `[stale]` > `[log]` > `[code]` 权重排序提醒；
- **优先摘废、克制折叠与早回溯刹车**：常规提醒优先引导 `ctx_prune` 保留完整推理，`ctx_fold` 仅用于已完结旧阶段或高水位压力；连续近期 `in_window` `ctx_restore` 会自动拉长非紧急提醒冷却时间。
- **OpenAI 前缀稳定大波次 + 首次大日志直存**：对 `gpt-6.3-astra` / `gpt-6.2-sol` / `gpt-5.4` / `o3` / `o4` 等前缀敏感推理模型自动采用大波次阈值（`272K` 窗口、`72%` 软水位、`115K` 提醒门槛、`70K` 增长步长）；对 `>=16K` 的新产生命令/终端输出在**首次送入模型前**直接归档为稳定头尾预览（保留头 40 行 + 尾 60 行，后续逐字节一致，零破缓存、零丢推理链）。

## 目录结构

- [`docs/ARCHITECTURE.md`](./docs/ARCHITECTURE.md) — 业界方案调研对比与六大机制设计
- [`packages/core`](./packages/core) — 核心引擎（分类器、协议校验器、分期观察遮罩、部分提交折叠、SQLite FTS5 冷存、缓存统计）
- [`packages/codecs`](./packages/codecs) — 5 套协议编解码（OpenAI Responses / OpenAI Chat / Anthropic / Gemini & CloudCode v1internal / Pi AgentMessage）
- [`packages/pi-extension`](./packages/pi-extension) — Pi 1.10+ 原生进程内扩展
- [`packages/proxy`](./packages/proxy) — 通用多协议本地 HTTP 网关
- [`packages/cli`](./packages/cli) — `serve` / `doctor` / `env` / `install` / `report` / `replay` 命令行工具

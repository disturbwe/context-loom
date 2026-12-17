# Context Loom

面向多编码 Agent（**Pi、Antigravity、Claude Code、Codex、OpenCode、ZCode** 等）的独立上下文管理引擎。

核心目标：**省 Token、保 KV-Cache、防宿主突发性全量截断（“雷霆大压缩”）、无损 SQLite FTS5 冷存可回溯、零外部运行时依赖**。

## 核心特性

1. **Tier 1 分期观察遮罩（Cache-Aware Epoch Masking）**：
   - 自动将热窗口外的过期大体积工具输出（`read` / `bash` / 日志 / 截图）归档到本地 SQLite FTS5 + Blob 文件，替换为确定性 1 行还原指针；
   - 仅在累计可省 Token 达到 Epoch 阈值或触及软水位时**一次性批量遮罩**，Epoch 之间严格 Append-only，保住 >90% Prompt Cache 命中率。
2. **Tier 2 部分提交折叠 + 锚定账本（Anchored Ledger）**：
   - `ctx_fold` 按区间独立提交，局部跳过绝不导致整批失败；超长摘要自动溢出到冷存文件；
   - 消息分类器自动隔离多 Agent 编排信封（如 Orca 邮件、`SOUL.md` 更新、宿主 `<CONTEXT_SUMMARY>`）与真实人类意图，独立维护可勾销的目标/决策/产物账本，彻底消除 `evidence budget` 死锁。
3. **协议完整性硬校验（Protocol Sanitizer）**：
   - 折叠与遮罩严格对齐原子 `tool_call ↔ tool_result` 边界，发往上游前自动修复上游断流遗留的孤立调用，杜绝 `400 No tool output found for function call`。
4. **双模式接入（同一内核，零原生 C++ 依赖）**：
   - **Pi (`1.10.0+`)**：原生进程内扩展（`context` + `session_before_compact` + `registerTool`），不走本地 HTTP 代理、不劫持 `fetch`、不锁死二进制哈希、支持全部模型；
   - **Claude Code / AGY / Codex / OpenCode / ZCode**：统一多协议本地网关（支持 Anthropic Messages `/v1/messages`、Gemini/CloudCode `v1internal`、OpenAI Responses、OpenAI Chat），内置首字节前 `502/EOF` 安全重试与缓存账本统计；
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

## 目录结构

- [`docs/ARCHITECTURE.md`](./docs/ARCHITECTURE.md) — 业界方案调研对比与六大机制设计
- [`packages/core`](./packages/core) — 核心引擎（分类器、协议校验器、分期观察遮罩、部分提交折叠、锚定账本、SQLite FTS5 冷存、缓存账本）
- [`packages/codecs`](./packages/codecs) — 5 套协议编解码（OpenAI Responses / OpenAI Chat / Anthropic / Gemini & CloudCode v1internal / Pi AgentMessage）
- [`packages/pi-extension`](./packages/pi-extension) — Pi 1.10+ 原生进程内扩展
- [`packages/proxy`](./packages/proxy) — 通用多协议本地 HTTP 网关
- [`packages/cli`](./packages/cli) — `serve` / `doctor` / `env` / `install` / `replay` 命令行工具

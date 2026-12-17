# Context Loom 架构设计

Context Loom 是面向多编码 Agent（Pi、Antigravity、Claude Code、Codex、OpenCode、ZCode 等）的独立上下文管理引擎，核心目标是**高压缩比省 Token、高 Prompt Cache 命中率、彻底避免宿主突发性全量截断，同时保证无损可回溯与协议零破坏**。

## 1. 业界方案对比与技术选型

| 方案 / 研究 | 核心机制 | 优势 | 局限 | Context Loom 吸收与取舍 |
|---|---|---|---|---|
| **JetBrains Research — *The Complexity Trap* (NeurIPS 2025)** | 观察遮罩（Observation Masking）：保留完整推理和动作历史，将窗口外的旧工具输出替换为占位符 | 无需调用摘要模型，成本减半且任务成功率持平或更高 | 不处理超长对话本身的轮次增长 | 作为 **Tier 1 默认主路径**，并升级为可按 ID 无损还原的冷存指针 |
| **Anthropic Context Editing / Claude Code `microcompact`** | 工具结果清理（`clear_tool_uses`）+ 会话记忆压缩（`sessionMemoryCompact`）+ 服务端压缩 | 低侵扰清理工具膨胀 | 客户端与服务端阈值耦合，隐式清理不可观测 | 落地客户端可控的 **分期批量遮罩（Epoch Masking）**，显式可观测 |
| **Manus Context Engineering** | KV-Cache 命中率第一指标、Append-only 前缀稳定、大观察值卸载到文件系统、`todo.md` 尾部复诵 | 极大降低缓存失效重付成本，防止长链目标漂移 | 强依赖自研 Agent 循环 | 落地 **Cache Epoch 批处理边界** 与 **独立可勾销目标账本（Anchored Ledger）** |
| **Factory.ai — Anchored Iterative Summarization** | 结构化锚定摘要（目标、修改文件、决策、下一步），仅对新截断区间增量合并 | 避免全量重写导致的文件路径、约束和失败经验丢失 | 仅覆盖摘要层，未解决工具输出与多协议兼容 | 作为 **Tier 2 结构化折叠模型**，并落盘为可检索的交付卡 |
| **OpenAI Codex `/responses/compact`** | 服务端不透明加密压缩项（`compaction` item）+ 保持前缀不变 | 压缩率高、协议原生 | 不透明不可检视、强绑定 OpenAI 单一厂商 | 保留透传兼容，本地引擎提供透明可检索的跨厂商统一实现 |
| **billion-context (`bili`)** | 代理层注入消息编号标签 + 模型自调用 `compress` + `Source-linked requirements` 8K 预算校验 | 省 Token、可搜索/解压还原、支持多端代理 | 1) 8K 证据预算整批拒收死锁；2) 平台信封/宿主摘要误判为用户需求；3) 宿主自压缩与代理双头冲突；4) 中间折叠易打坏 `tool_call` 配对报 400；5) 正文注入 XML 标签污染输出并干扰缓存；6) 依赖本地 HTTP 代理单点与版本/sha256 锁死 | 全面重构六大缺陷，保留「无损归档 + 可检索/可还原 + 多协议支持」核心体验 |

## 2. 系统分层架构

```mermaid
flowchart TB
    subgraph Clients["接入层（原生扩展 + 通用网关）"]
        PI["Pi 原生扩展\npackages/pi-extension\n(context / session_before_compact)"]
        PROXY["多协议本地 HTTP 网关\npackages/proxy\n(AGY / Claude Code / Codex / OpenCode)"]
        CLI["CLI & 回放基准\npackages/cli"]
    end

    subgraph Codecs["协议编解码层 packages/codecs"]
        C1["OpenAI Responses\n(/v1/responses)"]
        C2["OpenAI Chat\n(/v1/chat/completions)"]
        C3["Anthropic Messages\n(/v1/messages)"]
        C4["Gemini / CloudCode v1internal\n(:streamGenerateContent)"]
        C5["Pi AgentMessage[]\n(进程内直通)"]
    end

    subgraph Core["核心上下文引擎 packages/core"]
        CLS["消息分类器\n(人类指令 / 平台信封 / 宿主摘要 / 工具观察)"]
        SAN["协议完整性校验器\n(tool_call ↔ tool_result 原子配对与孤儿修复)"]
        MASK["Tier 1: Cache-Aware 分期观察遮罩\n(零 LLM 成本、批处理保缓存、可按 ID 还原)"]
        FOLD["Tier 2: 部分提交折叠器 & 锚定账本\n(非全批拒收、超限溢出外置、已完成项自动勾销)"]
        CACHE["Prompt Cache 账本与水位控制器\n(早于宿主截断线平滑瘦身)"]
        STORE["SQLite WAL + FTS5 冷存储\n(零原生依赖 node:sqlite + Blob 外置)"]
    end

    PI --> C5
    PROXY --> C1 & C2 & C3 & C4
    CLI --> Core
    C1 & C2 & C3 & C4 & C5 --> CLS
    CLS --> SAN --> MASK --> FOLD --> CACHE
    MASK & FOLD & CACHE <--> STORE
```

## 3. 六大核心机制设计

### 3.1 消息语义分类（隔离平台信封与人类需求）
将每条消息显式归类为 `human_intent`、`platform_envelope`、`host_summary`、`tool_call`、`tool_observation`、`assistant_reasoning`、`assistant_text`、`folded_block`：
- 识别多 Agent 编排信封（如 Orca `──── From:`、`[Orca: ...]`、`[Your SOUL.md was updated]`、`<SYSTEM_MESSAGE>`、`<CONTEXT_SUMMARY>`、Pi 历史摘要头）为 `platform_envelope` / `host_summary`；
- 仅 `human_intent` 进入目标账本追踪，彻底消除系统模板与历史摘要撑爆需求预算的问题。

### 3.2 独立可勾销的锚定账本（Anchored Ledger）
取代在每个压缩块尾重复拷贝需求原文的滚雪球模式：
- 每个会话维护一份结构化账本：`objectives`（`open` / `done` / `superseded`）、`decisions`（决策与依据）、`artifacts`（修改文件路径/行号/commit）、`constraints`（硬约束）；
- 已完成或被推翻的目标立即从活跃视图移出，体积恒定收敛，永不触发预算死锁。

### 3.3 Tier 1：Cache-Aware 分期观察遮罩（Observation Masking）
- **保留热窗口**：默认保留最近 `keepRecentTurns = 4` 轮及最近 `keepRecentToolResults = 6` 条工具结果原文；
- **分期批量触发（保 KV-Cache）**：不逐轮零碎修改前缀。仅当“热窗口之外可卸载的大体积工具输出累计收益 ≥ `epochMinSavingsTokens`（默认 24K）”或“总上下文触及软水位”时，**一次性批量遮罩**；在两个 Epoch 之间保持严格 Append-only，维持 >90% 缓存命中率；
- **无损可逆**：被遮罩的工具输出与图片原样存入 SQLite FTS5 + 磁盘 Blob，上下文中仅留 1 行确定性指针（含工具名、目标路径/命令摘要、原体积与 `obs_xxxx` 还原 ID）。

### 3.4 Tier 2：主模型主导的部分提交折叠 + 溢出外置（绝不全批拒收）
由**主模型**通过 `ctx_status` / `ctx_fold` / `ctx_ledger` 决定「什么时候折、折哪一段、保留哪些结论与待办」（主模型最清楚当前子任务是否已真正消费完），引擎负责把过去频繁打断主模型的底层摩擦全部兜底消除：
- **部分提交**：`ctx_fold` 支持单次批量折叠多个区间；若某区间因受保护消息、重叠或无效范围无法折叠，**合法区间正常提交落盘**，仅逐项报告跳过原因，不再一错全废；
- **溢出外置**：若单段摘要超长，自动将完整正文溢出写入冷存文件并在摘要中挂回溯指针，绝不抛出整批失败；
- **原子对齐**：折叠范围自动向外对齐到完整的 `tool_call ↔ tool_result` 原子边界，不会切坏协议配对；
- **零正文标签**：不在发给模型的消息正文里塞 `<acp>` 等私货 XML 标签，减少输出污染与缓存干扰。

### 3.5 协议完整性硬校验（终结 400 配对错误）
在每次请求发往上游之前执行确定性协议校验：
- 核对每一条 `tool_call` / `functionCall` / `tool_use` 与 `tool_result` / `functionResponse` 是否一一配对；
- 遭遇上游 `502`/断流留下的孤立调用：默认自动补齐合成错误占位 `tool_result`（或按策略成对摘除），确保 OpenAI Responses、Anthropic Messages 与 Gemini CloudCode 均不出现 `400 No tool output found for function call`；
- 透传保留厂商敏感元数据（如 Gemini `thoughtSignature`、OpenAI reasoning encrypted item、Anthropic `cache_control` / `thinking.signature` / `redacted_thinking` / `document` / 多段图片 `tool_result`）。

### 3.6 双模式接入（进程内零代理 + 通用 HTTP 网关）
- **Pi 原生扩展（`packages/pi-extension`）**：直接挂载 Pi 1.10+ 官方 `context`、`session_before_compact`、`turn_end` 事件与 `registerTool`，进程内读写 SQLite，无需本地 HTTP 代理、不劫持 `fetch`、不锁死二进制哈希、兼容 Pi 下全部模型；
- **通用多协议代理（`packages/proxy`）**：为 Claude Code（`ANTHROPIC_BASE_URL`）、Antigravity（`CLOUD_CODE_URL`）、Codex/OpenCode/ZCode（`OPENAI_BASE_URL`）提供统一网关，支持 SSE 原样流式透传、上游 HTTP 代理链、首字节前 `502/EOF/UND_ERR_SOCKET` 安全重试与早于宿主截断线的平滑水位治理。

### 3.7 Claude Code / Anthropic Messages 协议适配要点
- **Prompt Cache 断点无损保留**：`decodeAnthropicMessages` / `encodeAnthropicMessages` 透传保存 `rawVendor`，未遮罩的 `tool_result`（含多模态图片）、`text`、`tool_use`、`image`、`thinking`、`redacted_thinking`、`document` 及未知扩展块原样输出；被遮罩的 `tool_result` 在替换为 `obs_...` 指针的同时保留原始 `cache_control` 字段；`appendAnthropicSystemGuidance` 与 `injectToolsAnthropic` 仅追加尾部块/工具定义，不改写已有 `cache_control` 断点。
- **真实工具名回填与免遮罩**：解码阶段按 `tool_use_id` 关联前置 `tool_use.name`，使 `Edit`、`Write`、`MultiEdit`、`NotebookEdit`、`TodoWrite` 准确命中 `exemptMaskTools`，同时让 `Bash`/`Read` 归档指针携带真实工具名。
- **服务端 SSE / JSON `ctx_*` 工具闭环**：`packages/proxy/src/anthropic_sse_loop.ts` 同时支持流式 SSE 与非流式 JSON 响应。当模型在 `thinking` 或 ≤280 字符短引导文本后调用纯 `ctx_*` 工具时，网关本地执行并自动回环上游（最多 4 轮），客户端只收到最终干净回答；遇到普通长文本或宿主工具（如 `Bash`/`Read`/`Edit`）立即零延迟放行；混合调用（或放行后出现 `ctx_*`）时本地执行并写入下一轮 `pendingNotes`，同时剥离 `ctx_*` 对应的 `content_block_*` 事件、重排块索引，并在无宿主工具时将 `stop_reason` 归一化为 `end_turn`。
- **精确路由、会话与用量统计**：`/v1/messages/count_tokens`、`/batches`、`/models`、`/event_logging`、`/telemetry` 在协议检测前直接透传；从 `metadata.user_id` 提取 `_session_<uuid>` 作为稳定会话 ID；识别 `anthropic-beta: context-1m` 切换 1M 窗口；按 `inputTokens = input_tokens + cache_creation_input_tokens`、`cachedTokens = cache_read_input_tokens` 合并 `message_start` 与 `message_delta` 记入缓存账本。
- **配置安装与 MCP 共存**：`context-loom install claude [--apply]` 安全合并 `~/.claude/settings.json` 中的 `env.ANTHROPIC_BASE_URL` 而不触碰既有配置；若用户另行配置了 `claude mcp add context-loom`，网关自动识别 `mcp__context-loom__ctx_*`（或任意 `*__ctx_*`）避免重复注入。

---
stage: 03-analysis
kind: draft
repo: chopratejas/headroom
date: 2026-08-06
# 结构化元数据（供 M2 站点自动提取 & M3 跨期查询，从 report.md 自动派生，不单独维护）
industry: AI 基建
tech_stack: [Python, Rust, TypeScript, PyO3, ONNX]
license: Apache-2.0
stars: 65000
score_popularity: 9
score_tellability: 8
score_differentiation: 8
score_weighted: 8.4
competitors: [rtk, lean-ctx, llmlingua]
key_findings:
  - "在线压缩真实有效，per-request -9.5%（tokbench 验证）"
  - "总运行成本可能更高（+43%），压缩≠更便宜"
  - "中位压缩率 4.8%，远低于官方 benchmark 66-90%"
  - "CCR 流式模式下 100% 失效"
  - "自然语言默认不压缩（RAG 0%）"
verdict: "压缩真实但运行不一定更便宜；重度工具使用场景有价值，短对话不值得"
---

# headroom 深度分析报告

> 本报告是视频和静态站的唯一真相源（SSOT）。改报告，两边同步重建。

---

## 一、雷达层：项目是什么

### 1.1 一句话定位

headroom 是一个 AI Agent 上下文压缩层——在工具输出、日志、文件、RAG 片段到达 LLM 之前先压缩，减少 token 消耗，同时保持回答质量。

### 1.2 基本面

| 维度 | 数据 |
|------|------|
| 仓库 | [github.com/chopratejas/headroom](https://github.com/chopratejas/headroom) |
| Star | ~65K（2026.08.05 快照） |
| 创建时间 | 2026-01-07 |
| 许可证 | Apache-2.0 |
| 主语言 | Python 76.8% / Rust 18.4% / TypeScript 2.7% |
| 版本 | v0.34.0（2026-08-05） |
| 贡献者 | 10+ 活跃，chopratejas 为主（1100+ commits） |
| 代码量 | 1660 个源文件（.py/.rs/.ts），约 20.6MB |
| 依赖构建 | maturin（Python ↔ Rust PyO3 桥接） |

### 1.3 为什么火

**痛点真实**：AI Agent（Claude Code、Cursor、Codex）跑长任务时，工具输出（文件读取、搜索结果、构建日志）迅速塞满上下文窗口。一次文件搜索返回 4 万 token、其中 3.5 万是重复的——这不是夸张，是 Agent 用户的日常体验。

**时机精准**：2026 年初 Claude Code 等编程 Agent 爆发，API 成本成为开发者真实痛点。headroom 在 1 月创建，3 月 400 Star，8 月 65K Star，增速曲线跟 Agent 生态完全同步。

**四种部署模式覆盖全场景**：
1. **Library**：`compress(messages)` 两行代码，任何 Python/TS 应用内嵌
2. **Proxy**：`headroom proxy --port 8787`，零代码改动，任何语言
3. **Agent Wrap**：`headroom wrap claude|codex|cursor|aider` 一行命令包装现有 Agent
4. **MCP Server**：`headroom_compress`、`headroom_retrieve`、`headroom_stats` 供 MCP 客户端调用

**集成生态广**：LangChain、Agno、Strands、LiteLLM、Vercel AI SDK、OpenAI Node SDK、Anthropic TS SDK 都有官方适配。

### 1.4 作者背景

chopratejas（GitHub ID），从 README 和 commit 历史看是单人主导项目（1100+ commits vs 第二贡献者 333 commits）。项目有 HuggingFace 模型（kompress-v2-base）、Docker 镜像、完整 CI/CD、pre-commit hooks、语义版本管理——工程成熟度高。

---

## 二、架构深度：怎么做的

### 2.1 核心管线

headroom 的压缩管线是两阶段 Transform Pipeline：

```
输入消息 → CacheAligner → ContentRouter → 压缩后消息
              ↓              ↓
        检测动态内容      路由到对应压缩器
        (UUID/时间戳/     (SmartCrusher/CodeCompressor/
         JWT/哈希)         Kompress/LogCompressor/...)
```

**关键设计决策**：Phase B PR-B1 退役了 IntelligentContextManager / RollingWindow 阶段——不再从历史中丢弃消息。只做 live-zone-only 压缩（只压缩新内容），不动已有历史。这是一个重要的工程判断：**压缩 ≠ 删除**。

### 2.2 CacheAligner：前缀稳定性检测器

**职责**：检测 system prompt 中的动态内容（UUID、ISO 8601 时间戳、JWT、十六进制哈希），发出警告让用户知道缓存前缀不稳定。

**关键设计**：CacheAligner 现在是**纯检测器**，不再修改 system prompt。之前的重写路径（剥离动态内容并重新插入为上下文块）违反了不变量 I2——缓存热区（system prompt）绝不能被修改。这个路径已被移除。

**工程判断**：KV cache 命中率对成本影响巨大。Anthropic/OpenAI 的 prompt cache 要求前缀字节稳定，任何动态内容都会导致 cache miss。CacheAligner 不解决问题（它不修改），只提醒问题存在。

### 2.3 ContentRouter：内容感知路由

**核心**：分析内容类型，路由到最优压缩器。这是 headroom 架构的心脏。

**内容检测**：两种检测器
- **MagikaDetector**：基于 Google Magika 深度学习模型，~5ms 延迟，99%+ 准确率，支持 100+ 内容类型
- **FallbackDetector**：无 Magika 时的启发式检测（JSON 尝试解析、代码关键词匹配、日志关键词匹配）

**路由策略**（优先级从高到低）：
1. Source hint（工具名暗示的内容类型，最高置信度）
2. 混合内容拆分（split into sections → 各自路由）
3. 内容类型检测（JSON / code / search / logs / text）
4. 路由到对应压缩器
5. 重组并返回

**支持的压缩器**：

| 压缩器 | 适用内容 | 核心技术 | 典型压缩率 |
|--------|---------|---------|-----------|
| SmartCrusher | JSON 数组 | 统计分析 + Kneedle 算法 + 去重，Rust 实现（PyO3） | 70-95% |
| CodeCompressor | 源代码 | tree-sitter AST 解析，保留 imports/signatures/types，压缩函数体 | 40-80% |
| Kompress | 自然语言文本 | ModernBERT token 二分类（保留/丢弃），ONNX 推理 | 50-80% |
| LogCompressor | 构建/测试日志 | 模式匹配，保留 ERROR/FAIL/WARN | 80-95% |
| SearchCompressor | 搜索结果 | BM25 相关性排序 | 60-90% |
| ImageCompressor | 图片 | ML 路由器 + OCR + 尺寸/质量权衡 | 40-90% |

**关键工程决策**：
- SmartCrusher 的 Python 实现已退役，全部走 Rust（`headroom._core.SmartCrusher`），17 个 fixture 验证字节一致性
- Kompress 有"must-keep"正则：数字、ALLCAPS 标识符、路径、文件扩展名、CLI flags、CamelCase 名称——这些 token 永远不被模型丢弃，因为它们携带不可重建的语义
- CodeCompressor 用 tree-sitter 而非正则，保证输出始终是语法有效的代码

### 2.4 CCR：Compress-Cache-Retrieve（可逆压缩）

**核心突破**：压缩不丢信息。原始内容存在本地，LLM 可以通过 `headroom_retrieve` 工具按需取回。

**四个组件**：
1. **Tool Injection**：Proxy 在压缩发生时自动注入 `headroom_retrieve` 工具到请求
2. **Response Handler**：拦截响应，自动处理 CCR 工具调用（非流式路径）
3. **Context Tracker**：跨轮跟踪压缩内容，支持主动展开
4. **Batch Processing**：处理 Batch API 中的 CCR 工具调用

**关键限制（判断层料）**：CCR 的自动处理只在**非流式**路径中工作。流式路径（`streaming.py`）只记录 CCR 反馈，不拦截工具调用——tokbench 独立测评发现，流式模式下 100% 的 `headroom_retrieve` 调用失败（`Tool headroom_retrieve not found`）。完整 CCR 需要 MCP 客户端。

### 2.5 Read Lifecycle：文件读取生命周期管理

**发现**：真实数据显示 75% 的 Read 输出字节是过期或冗余的：
- 67% stale（文件在 Read 后被编辑——内容已过时）
- 12% superseded（同一文件被重新 Read——内容冗余）
- 只有 20% 是 fresh（未修改）

**处理**：stale 和 superseded 的 Read 输出被替换为紧凑标记 + CCR 哈希。Fresh Read 永远不动。

### 2.6 Cross-Turn Dedup：跨轮去重

**场景**：Agent 反复显示同一文件的字节（`cat foo.py` → `sed -n 75,100p foo.py` → `git diff` → `cat foo.py`）。每个块内压缩器看不到这种跨块冗余。

**两个硬不变量**：
1. **前缀单调性**：块按顺序处理，只匹配严格更早的块。追加轮次不会修改更早的轮次，所以 prompt cache 前缀字节稳定。
2. **无信息离开窗口**：只有逐字出现在更早块中的 span 才被反向引用，最早出现永远不被重写。

### 2.7 Thinking Compactor：思维块压缩

**发现**：Claude 4.6+ 模型对前轮 thinking 块重新计费（opus-4-6 +995 tok/block，sonnet-4-6 +688）。pre-4.6 模型服务端剥离，所以这个 transform 是 no-op。

**机制**：编辑 thinking 块无效（Anthropic 用 signature 固定原文，服务端重新展开）。唯一方法是删除或转换为 plain text 块。headroom 选择后者——通过 Kompress 压缩 thinking 文本，标记为 `[prior reasoning, compressed]`。

**缓存安全**：通过内容哈希 memo 确保同一 thinking 永远产生相同字节（cache 稳定），只压缩 `keep_last_turns` 之外的轮次。

### 2.8 Output Shaper：输出端优化

**两个杠杆**：
1. **Verbosity Steering**：在 system prompt 尾部追加确定性指令块（"no ceremony" 到 "full caveman" 五级），控制模型输出冗长度
2. **Effort Routing**：机械续接轮次（最后一个消息是干净的 tool_result）降低 `output_config.effort`，错误或新用户请求不动

**安全规则**：
- 不注入 effort（不支持 effort 的模型会 400）
- 不切换 thinking.type（会让 thinking 块 400）
- steering 文本字节稳定且幂等

### 2.9 Output Savings：输出节流的诚实计量

**难题**：输出 token 节省是**反事实的**——你只观察到压缩后的输出，不知道不压缩会输出什么。

**三层计量**：
1. **Estimated（合成对照）**：从 shaping 前的会话历史建立基线，估算节省。标注为"估算"，永不称"测量"
2. **Measured（A/B 留出）**：小部分会话不 shaping，两组均值差是无偏因果估计。唯一称"测量"的数字
3. **Direct Waste（无反事实）**：echo ratio——响应与上下文的 n-gram 重叠。"32% 的输出复述了已有上下文"是独立事实

### 2.10 Memory：跨 Agent 共享记忆

**架构**：HierarchicalMemory 协调 store、vector index、text index、embedder、cache。支持 user → session → agent → turn 四级作用域。

**功能**：跨 Claude、Codex、Gemini、Grok 共享记忆，自动去重。支持 Qdrant 向量索引 + SQLite-vec + BM25 文本索引。

### 2.11 Rust 核心

headroom 不是纯 Python 项目。Rust workspace 有 5 个 crate：
- `headroom-core`：核心压缩逻辑（SmartCrusher、tokenizer、CCR、relevance、signals）
- `headroom-proxy`：Rust 代理服务器
- `headroom-py`：PyO3 Python 扩展模块
- `headroom-parity`：Python ↔ Rust 一致性验证
- `headroom-simulators`：测试模拟器

**工程判断**：SmartCrusher 全部走 Rust，Python 实现已退役。这是性能关键路径的正确选择——JSON 数组压缩是最高频操作。Rust 核心有 388 个单元测试 + 属性测试。

### 2.12 Savings Profile 系统

预置压缩策略配置：
- `coding`（默认）：保护用户消息，保护最近 4 条，保护分析上下文
- `agent-90`：高节省模式，用于 Codex/Claude/Cursor
- `balanced`：平衡模式

可调参数：`compress_user_messages`、`target_ratio`、`protect_recent`、`min_tokens_to_compress`、`kompress_model`（可禁用 ML 压缩只走 SmartCrusher + CacheAligner）。

---

## 三、性能与实测数据

### 3.1 官方 Benchmark（v0.5.18，Apple M-series CPU）

| 内容类型 | 原始 token | 压缩后 | 压缩率 | 延迟 |
|---------|-----------|--------|--------|------|
| JSON 数组（100 项） | 3,163 | 297 | 90.6% | 1ms |
| JSON 数组（500 项） | 9,526 | 1,614 | 83.1% | 2ms |
| Shell 输出（200 行） | 3,238 | 469 | 85.5% | 1ms |
| 构建日志（200 行） | 2,412 | 148 | 93.9% | 1ms |
| grep 结果（150 命中） | 2,624 | 2,624 | 0.0% | <1ms |
| Python 源码（~480 行） | 2,958 | 2,958 | 0.0% | <1ms |
| **总计** | **23,921** | **8,110** | **66.1%** | **5ms** |

**关键发现**：grep 结果和 Python 源码 0% 压缩——不是 bug，是设计。grep 结果已经是紧凑格式，Python 源码默认被保护（`protect_analysis_context=True`）。

### 3.2 准确性测试

| 指标 | 值 |
|------|-----|
| F1 Score | 0.919 |
| Precision | 0.879 |
| Recall | 0.982 |
| 压缩率 | 94.9% |

HTML 文章提取：10,144 → 1,260 token（87.6% 压缩），4/4 问题正确回答。

### 3.3 生产遥测（50,000+ 会话，250+ 实例）

| 指标 | 值 |
|------|-----|
| 中位延迟 | 52ms |
| P90 延迟 | 309ms |
| P99 延迟 | 4,172ms |
| 中位压缩率 | 4.8% |
| 平均压缩率 | 11.3% |
| 总节省 token | 14 亿 |
| 总节省 $ | ~$4,000 |

**关键发现**：中位压缩率只有 4.8%——因为大量请求是短对话轮次。重度工具使用会话（文件读取、shell 输出）可达 40-80% 压缩。**官方 benchmark 的 66-90% 是最佳场景，不是中位体验。**

### 3.4 第三方独立测评：tokbench（关键判断层料）

[tokbench](https://github.com/Entelligentsia/tokbench) 是 Entelligentsia 做的独立测评，对比 lean-ctx、rtk、headroom 在真实 Agent 工作负载上的表现。预注册协议、公开转录、可复现。

**核心发现**：

1. **headroom 是唯一有真实在线压缩验证的产品**：342K tokens 被移除，与提供商账单精确对账（0.0004% 误差）。rtk 和 lean-ctx 的自身计量都无法对账。

2. **但总运行成本反而更高**：
   - 原生（无中间件）：2.28M billed tokens
   - headroom：3.24M billed tokens（+43%）
   - 原因：headroom 的运行路径更长（237 轮 vs 180 轮）

3. **后续复现出现负结果**：R03 运行 1.94M billed tokens（-10.9% vs 原生），是首个负结果。但这是单次运行（N=1），路径方差仍可能解释。

4. **CCR 在流式模式下完全失效**：100% 的 `headroom_retrieve` 调用失败（`Tool headroom_retrieve not found`）。流式路径不拦截工具调用，非 MCP 客户端无法解析。tokbench 团队向 headroom 提交了 issue（[#645](https://github.com/chopratejas/headroom/issues/645)），headroom 作者回应并合并了 `--no-ccr-inject-tool` 等修复。

5. **压缩可能改变模型行为**：去除 CCR 工具调用后，轮次未减少（196 轮），压缩完整（3.18M→2.93M，7.9%）。说明额外轮次不是 CCR 混淆导致的，可能是压缩上下文导致模型需要更多轮次完成任务——或纯路径方差。

6. **缓存纪律**：92.1% 的输入 token 是 cache reads。缓存节省约 72%（~$4.80/run），是 headroom 最佳测量效果的 14 倍。前缀稳定性比压缩本身更重要。

### 3.5 第三方独立测评：Miya-Gadget 实测

[Miya-Gadget](https://miyagadget.page/en/blog/2026/06/03/headroom-ai-context-compression-benchmark-en/) 在 Mac 上实测四种数据类型：

| 数据类型 | 压缩前 | 压缩后 | 压缩率 |
|---------|--------|--------|--------|
| 代码 | 877 | 177 | 79.8% |
| JSON | 33,485 | 13,676 | 59.2% |
| 日志 | 25,423 | 17,548 | 31.0% |
| RAG 文档 | 11,818 | 11,818 | 0.0% |

完整多步调试会话：59,742 → 31,358 token（47.5% 压缩，~28K token 节省）。

**关键发现**：RAG 文档（自然语言散文）0% 压缩——不是 bug，是设计。headroom 默认保护自然语言（意义容易断裂），优先压缩有结构冗余的数据。

---

## 四、判断层：该不该用、边界与短板

### 4.1 值得抄的设计

1. **ContentRouter 的内容感知路由**：不是一刀切压缩，而是检测内容类型后选最优压缩器。这个架构决策是 headroom 区别于简单截断工具的核心。用 Google Magika 做内容检测（5ms、99%+ 准确率）是巧妙的技术选型。

2. **CCR 可逆压缩**：压缩不丢信息，LLM 可按需取回原文。这解决了"激进压缩 vs 信息丢失"的矛盾。设计上接近数据库的 lazy loading——先给摘要，需要细节时再查原文。

3. **前缀单调性不变量**：Cross-Turn Dedup 的设计确保追加轮次不修改更早轮次，保证 prompt cache 前缀字节稳定。这是对 LLM API 成本结构的深刻理解——cache miss 的代价远大于多几个 token。

4. **Read Lifecycle 的数据驱动设计**：75% 的 Read 输出是过期或冗余的——这个数据来自真实流量分析，不是拍脑袋。基于这个数据做 stale/superseded 替换是合理的。

5. **Output Savings 的诚实计量**：明确区分"估算"（合成对照）、"测量"（A/B 留出）、"直接浪费"（echo ratio），不把估算当测量报。这在 AI 工具中罕见——大部分工具把最佳场景当典型体验宣传。

6. **Rust 核心 + Python 接口**：性能关键路径（SmartCrusher）走 Rust，易用性走 Python。PyO3 桥接 + 17 fixture 字节一致性验证。这是成熟工程项目的标志。

7. **Inflation Guard**：如果"优化"后 token 更多，自动回退到原文。这种自我保护机制在压缩工具中不常见。

### 4.2 边界与短板

1. **中位压缩率远低于宣传**：官方 benchmark 展示 66-90% 压缩率，但生产遥测中位只有 4.8%。短对话轮次几乎无压缩。**"60-95% fewer tokens" 是最佳场景，不是典型体验。** 官方文档承认了这一点，但 README 标题没有。

2. **tokbench 揭示的总成本悖论**：per-request 压缩是真实的（-9.5%），但总运行成本可能更高（+43%），因为压缩后模型走了更多轮次。这是最需要关注的发现——**压缩上下文可能改变模型行为，导致更多轮次才能完成任务。** N=1 样本不足以定论，但假设值得认真对待。

3. **CCR 在流式模式下失效**：流式路径不自动处理 `headroom_retrieve` 工具调用。非 MCP 客户端（如 tokbench 用的 pi）调用 `headroom_retrieve` 会 100% 失败。这意味着 CCR 的"可逆"承诺在流式场景下不成立——需要 MCP 客户端配合。headroom 作者已合并修复（`--no-ccr-inject-tool`），但根本问题（流式路径不拦截工具调用）仍在。

4. **自然语言默认不压缩**：RAG 文档、散文、用户消息默认 0% 压缩。这是正确的设计选择（自然语言意义容易断裂），但意味着 RAG 场景的核心数据类型不在压缩范围内。需要手动开启 `compress_user_messages=True` + `target_ratio=0.5` 才能压缩自然语言。

5. **grep 结果不压缩**：grep/ripgrep 输出已经是紧凑格式，SmartCrusher 无法进一步压缩。如果 Agent 的大量上下文是搜索结果，headroom 帮助有限。

6. **Kompress 模型依赖**：ML 压缩需要下载 ONNX 模型（kompress-v2-base，HuggingFace）。在受限网络环境下可能有问题。模型加载有首次延迟。可以通过 `kompress_model='disabled'` 禁用。

7. **单人主导项目**：chopratejas 1100+ commits vs 第二贡献者 333 commits。Bus factor 低。但项目有完整 CI/CD、测试覆盖、语义版本管理，工程成熟度高于典型单人项目。

8. **代理复杂度**：Proxy 模式引入了一个额外的网络跳点。虽然延迟增量小（中位 52ms），但在已有高延迟的 API 调用上叠加。代理本身的配置（auth、SSL、Bedrock/Vertex 后端）也有学习成本。

9. **压缩不是免费午餐**：tokbench 数据显示 headroom 增加每轮延迟 0.9 秒（3.7s/turn vs 原生 2.8s/turn）。对于追求速度的场景，这个代价需要权衡。

### 4.3 什么场景该用

| 场景 | 推荐度 | 理由 |
|------|--------|------|
| Claude Code / Cursor 重度用户 | ✅ 推荐 | 工具输出多、会话长，40-80% 压缩 |
| SRE 故障排查（日志分析） | ✅ 推荐 | 日志压缩 80-95%，保留 ERROR/WARN |
| JSON-heavy API 调用 | ✅ 推荐 | JSON 压缩 70-95%，最高场景 |
| RAG 应用（自然语言为主） | ⚠️ 需配置 | 默认不压缩自然语言，需手动开启 |
| 短对话 / 问答场景 | ❌ 不推荐 | 中位压缩率 4.8%，额外延迟不值得 |
| 追求最低延迟的场景 | ⚠️ 权衡 | 每轮 +0.9s，token 节省可能不抵延迟代价 |
| 流式 + 非 MCP 客户端 | ⚠️ 注意 | CCR 可逆压缩不生效，压缩变成不可逆 |

### 4.4 与竞品对比

| 维度 | headroom | rtk | lean-ctx |
|------|---------|-----|----------|
| 压缩层级 | 线路级（wire-level） | 命令级（command-level） | 工具级（tool-level） |
| 压缩验证 | ✅ 与提供商账单对账 | 自报，无法对账 | 自报 0 saved |
| 真实节省 | -9.5% per-request | -2.5% of touched | 无可验证节省 |
| 总运行成本 | +43%（pilot）/ -10.9%（R03） | +27% | +38% / +59% |
| 可逆压缩 | ✅ CCR（流式受限） | ❌ | ❌ |
| 内容感知 | ✅ 6 种压缩器 | ❌ 命令重写 | ❌ 工具拦截 |
| 开源 | ✅ Apache-2.0 | ✅ | ✅ |
| 部署模式 | 4 种（library/proxy/wrap/MCP） | CLI | MCP / 默认 |

**tokbench 结论**：headroom 是三个中间件中唯一有真实在线压缩验证的。但"压缩了什么"和"运行更便宜"是两个不同的问题。

---

## 五、B 站内容竞品分析

### 5.1 已有内容

| 视频 | 内容 | 时长 | 视角 |
|------|------|------|------|
| [BV1AqV26rE1a](https://www.bilibili.com/video/BV1AqV26rE1a/) | 技术拆解 + 安装教程 | ~4min | 速览型，压缩原理 + 实测数据 |
| [BV1xC7R6VESc](https://www.bilibili.com/video/BV1xC7R6VESc/) | Headroom vs RTK 对比 | — | 横向对比 |
| [BV1TMEc6aEm6](https://www.bilibili.com/video/BV1TMEc6aEm6/) | 速览介绍 | — | 极短速览 |
| [掘金深度文](https://juejin.cn/post/7651461757567991860) | 完整技术拆解 | 长文 | 架构解析 + 代码级 |

### 5.2 RepoMotion 差异化

B 站已有内容覆盖了"压缩原理 + 安装教程 + 横向对比"。**无人覆盖的角度**：

1. **tokbench 独立测评解读**：B 站无人讲"压缩真实但总成本可能更高"这个悖论。这是判断层的核心价值。
2. **架构级代码深读**：CacheAligner 为什么从修改器变成纯检测器？Cross-Turn Dedup 的前缀单调性不变量怎么实现？Thinking Compactor 如何处理 Claude 4.6 的 thinking 块计费？这些代码级决策无人讲。
3. **生产遥测 vs Benchmark 差距**：中位 4.8% vs 官方 66-90%，这个差距的原因和含义无人分析。
4. **CCR 流式失效**：这个边界条件无人提及。
5. **Output Savings 的诚实计量三层**：这种工程诚实度值得单独讲。

---

## 六、建议叙事主线（供 R4 参考）

### 钩子
"一个 65K Star 的 AI 压缩工具，在线压缩真实有效——但独立测评发现总成本反而更高。"

### 正文段规划

1. **雷达段**：headroom 是什么、为什么 7 个月 65K Star、四种部署模式
2. **架构段**：ContentRouter 内容感知路由 → 6 种压缩器 → CCR 可逆压缩。重点讲"为什么不是一刀切"
3. **实测段**：官方 benchmark vs 生产遥测 vs tokbench 独立测评。三组数据对比，落到"4.8% 中位 vs 90% 最佳场景"
4. **判断段**：tokbench 的总成本悖论——压缩真实有效，但模型走了更多轮次。CCR 流式失效。什么场景该用 / 不该用
5. **值得抄段**：ContentRouter 路由设计、前缀单调性不变量、Output Savings 诚实计量

### 判断层结论
headroom 的在线压缩是真实的、可验证的、工程实现成熟的。但"压缩了什么"和"运行更便宜"是两个不同的问题。在短对话和追求延迟的场景下不值得；在重度工具使用、长会话、JSON/log 密集场景下有价值。CCR 的可逆承诺在流式模式下有条件限制。

---

## 七、数据来源

| 来源 | 链接 |
|------|------|
| 仓库 | https://github.com/chopratejas/headroom |
| 官方 Benchmark | https://headroom labs-ai.github.io/headroom/benchmarks/ |
| 延迟 Benchmark | https://chopratejas.github.io/headroom/LATENCY_BENCHMARKS/ |
| tokbench 独立测评 | https://github.com/Entelligentsia/tokbench |
| tokbench headroom issue | https://github.com/chopratejas/headroom/issues/645 |
| Miya-Gadget 实测 | https://miyagadget.page/en/blog/2026/06/03/headroom-ai-context-compression-benchmark-en/ |
| 掘金深度文 | https://juejin.cn/post/7651461757567991860 |
| B 站技术拆解 | https://www.bilibili.com/video/BV1AqV26rE1a/ |
| B 站对比评测 | https://www.bilibili.com/video/BV1xC7R6VESc/ |

---

## 八、必讲要点覆盖清单

> R4 脚本必须逐条覆盖以下要点（口播或画面承载均可）。标 `(内部)` 的条目默认不入口播，收敛为一句结果或交给画面。

### 雷达层

- [ ] **1. 一句话定位**：headroom 是 AI Agent 上下文压缩层，在工具输出到达 LLM 之前压缩
- [ ] **2. 基本面数据**：65K Star / 7 个月 / Apache-2.0 / Python+Rust / 单人主导
- [ ] **3. 为什么火**：痛点真实（Agent 上下文爆炸）+ 时机精准（Agent 生态爆发）+ 四种部署模式
- [ ] **4. 四种部署模式**：Library / Proxy / Agent Wrap / MCP Server

### 架构层

- [ ] **5. 核心管线**：CacheAligner → ContentRouter → 压缩器，两阶段 Transform Pipeline
- [ ] **6. ContentRouter 内容感知路由**：Magika ML 检测 → 路由到 6 种压缩器，不是一刀切
- [ ] **7. 六种压缩器**：SmartCrusher(JSON) / CodeCompressor(AST) / Kompress(ML文本) / LogCompressor / SearchCompressor / ImageCompressor
- [ ] **8. CCR 可逆压缩**：原文不删，`headroom_retrieve` 按需取回——压缩不丢信息
- [ ] **9. 前缀单调性不变量**：Cross-Turn Dedup 保证追加轮次不修改更早轮次，prompt cache 前缀字节稳定
- [ ] **10. Read Lifecycle**：75% 的 Read 输出是过期或冗余的（67% stale + 12% superseded）
- [ ] **11. Thinking Compactor**：Claude 4.6+ 前轮 thinking 重新计费，headroom 转换为压缩后的 text 块
- [ ] **12. Rust 核心**：SmartCrusher 全走 Rust（PyO3），Python 实现已退役

### 实测层

- [ ] **13. 官方 benchmark**：JSON 90.6% / 日志 93.9% / grep 0% / Python 0%——0% 是设计不是 bug
- [ ] **14. 生产遥测**：中位压缩率 4.8%，远低于官方 benchmark 的 66-90%
- [ ] **15. tokbench 独立测评**：headroom 是唯一有真实在线压缩验证的产品（-9.5%，与账单对账 0.0004% 误差）
- [ ] **16. tokbench 总成本悖论**：per-request 压缩真实，但总运行成本 +43%（237 轮 vs 180 轮）
- [ ] **17. Miya-Gadget 实测**：代码 79.8% / JSON 59.2% / 日志 31% / RAG 0%

### 判断层

- [ ] **18. 中位 vs 最佳场景**：4.8% 中位 vs 90% 最佳场景，差距原因和含义
- [ ] **19. CCR 流式失效**：流式路径不自动处理 retrieve 调用，100% 失败，需 MCP 客户端
- [ ] **20. 自然语言默认不压缩**：RAG 文档 0%，需手动开启 `compress_user_messages`
- [ ] **21. 什么场景该用**：Claude Code 重度用户 / SRE 日志分析 / JSON-heavy 场景
- [ ] **22. 什么场景不该用**：短对话 / 追求最低延迟 / 流式 + 非 MCP 客户端
- [ ] **23. 值得抄的设计**：ContentRouter 路由 / CCR 可逆 / 前缀单调性 / Output Savings 诚实计量三层
- [ ] **24. 竞品对比**：headroom vs rtk vs lean-ctx，tokbench 结论"压缩了什么 ≠ 运行更便宜"

### 结尾

- [ ] **25. 判断层结论**：在线压缩真实有效且工程成熟，但"压缩了什么"和"运行更便宜"是两个不同的问题

# 2026 御三家 Agent SDK 与开源 Personal Agent 底层实现大调查

> **调查目的**：对当今行业最具代表性的 **御三家官方 Agent SDK / 第一方生产运行时** 与 **主流开源 Personal / Stateful Agent** 进行**一手源码级（非二手博客摘要）法医解剖**，并严格审计这些外部样本对 [`../core-design.md`](../core-design.md) 究竟提供了哪些真实增量约束、在哪些地方仅仅重复验证了既有卫生基线、又在哪些核心架构分叉上因自身假设局限而彻底失效。  
> **调查日期**：2026-12-10 ～ 2026-12-11  
> **关联上游设计真源**：[`../product-boundary.md`](../product-boundary.md) · [`../core-design.md`](../core-design.md) · [`../sqlite-timescale-benchmark-macos.md`](../sqlite-timescale-benchmark-macos.md) · [`../sqlite-timescale-benchmark-windows.md`](../sqlite-timescale-benchmark-windows.md) · [`../agent-memory-design.md`](../agent-memory-design.md) · [`../context-folding-design.md`](../context-folding-design.md)

---

## 分卷目录

本调查保留全部一手源码取证细节（精确文件路径、行号、LOC 统计、SQL/PRAGMA 语句、并发竞态链条与 Vibe-Coding 现场），共分为总纲与九卷专论/证据卷：

- **总纲（本文）**：18 套样本全景对标与**参考价值三级清场分级**、核心范式识别（及对“伪事件溯源”误读的边界收紧）、SQLite 快慢引擎工程体检、十三大 Vibe-Coding 指纹背后的结构死结，以及**对调查 Takeaway 本身的脱水有效性审计（已兑现公理 vs. 增量硬约束 vs. 开源无人区）**。
- **[第一卷：OpenAI 双轨解剖](./01-openai-agents-and-codex.md)** —— 官方 `openai-agents`（JS/Python）的 8,028 行 `RunState` 解释器栈快照泥潭 vs. `codex-rs` 的 SQ/EQ Actor 生产内核与 `.jsonl` + 7 库双写得失。
- **[第二卷：Anthropic Claude Agent SDK 与 Google ADK 深度解剖](./02-anthropic-and-google-sdks.md)** —— 套壳 SWE 编码 CLI 子进程的 1MB Stdio NDJSON 管道隧道 vs. 25 万行“伪事件溯源可变大字典”OOP 生成器巨兽。
- **[第三卷：`pi-mono`（含新一代 `pi-durable`）与 `OpenClaw` 深度解剖](./03-pi-stack-and-openclaw.md)** —— 从极简可变状态袋到 297.5 万行生产 TS 宇宙级网关泥球的演化全史，以及 `pi-durable` 异步存储抽象税的深刻镜鉴。
- **[第四卷：Nous Research `Hermes Agent` 深度解剖](./04-hermes-agent.md)** —— 125.4 万行 Python 的 381 属性上帝对象、自废武功的 WAL 禁用悖论、故意泄漏 FD/`Py_IncRef` 黑魔法与跨线程写坏 SQLite 文件头的血泪现场。
- **[第五卷：Letta（V1 归档破产与 V2 重写）、Goose 与三大“伪极简” Claw](./05-letta-goose-and-claw-minis.md)** —— ORM 状态中心路线的官方墓志铭、Goose 每步 `O(N)` 全表反序列化与被迫砍掉后台 Subagent、以及 NanoClaw / ZeroClaw（158.3 万行 Rust！）/ Nanobot 的祛魅现形记。
- **[第六卷：同门加赛解剖 —— `nano-muse/nanoMuse`（`arXiv:2610.08699`）全栈法医尸检](./06-nanomuse.md)** —— 四套异构栈 + `rebrand.py` 正则换皮缝合怪、每分钟自毁前缀缓存、点 `Stop` 误删已执行工具结果诱发二次副作用、8 条零审批路径击穿 `Sentinel` 1-bit 内存污点门，以及云端单锁 SQLite Relay 默认永久录制并回传用户自有 BYOK 流量的全栈解剖。
- **[第七卷（专项证据卷）：`nanoMuse` 数据外传机制源码证据链与受影响条件判定报告（人工复核签发版）](./07-nanomuse-exposure-evidence-and-audit-guide.md)** —— 面向安全通报的零信任人工复核卷：含 60 秒官方仓库一键行号自验脚本、受影响/不受影响四维精确边界矩阵、逐字未删改源码与官方声明矛盾对照表、本机无损取证脚本及云端删除/备份滞留止损 SOP。
- **[第八卷：Claude Code 本体（51.3 万行 TS 内核 + `v2.1.88 → v2.1.341` 253 版演进）深度解剖](./08-claude-code-internals-and-evolution.md)** —— 极致 KV Prefix Cache 保卫战（动静硬边界、单向棘轮锁存、6 级冷热双模压缩、压缩与子代理 Fork 共享前缀、`ToolSearch` 历史派生按需挂载、200 行文件记忆治理 + 退让式后台整理）与零 SQLite 纯 `.jsonl` 11 连环生产事故、全并行 Hook 洗白参数 Bug、177 个热刷新 `tengu_*` 开关泥球的共生全景。
- **[第九卷：2026 双雄终极对决（`codex-rs` 28 新拆 Crate vs Claude Code & ASRT `v0.0.83`）—— Auto 权限、三平台原生沙盒与真 PTC（`Code Mode`）](./09-auto-permissions-sandbox-and-code-mode-ptc.md)** —— 正面拆解两家 95% 免弹窗背后的技术路线（`codex-rs` 免审入盒直跑 + Starlark 规则格 + `Guardian` 只读评审子代理 vs Claude Code 3.5 万行 Shell 解析器泥潭 + 服务端分类器对 BYOK 网关的封杀 + 个人办公 `security-monitor` 五大污点定律）、三平台原生 OS 沙盒（淘汰 Landlock 转 `bwrap+seccomp`、macOS Seatbelt 内核旁路封堵、Windows 受限令牌/WFP vs `MXC BaseContainer`、零密钥入盒哨兵代理与零孤儿进程树清剿），以及两家真 PTC（`code-mode-*` V8 Isolate vs `REPLTool / Code Mode / AppifactRepl`）的系统级碰撞与 `chatter` §3 破局方案。

---

## 1. 全景样本代码规模、架构画像与参考价值分级

### 1.1 十六套代码库源码实测总表

所有行数均基于 2026-12 最新源码树直接统计（非测试生产代码 LOC vs. 全仓代码总体积，拒绝营销口径）：

| 阵营 | 项目 / 代码库 | 语言 | 非测试生产 LOC | 最大核心上帝文件（实测行数） | 核心运行时范式定位 | 原生推理协议保真度（OpenAI Responses / Gemini Interactions） |
| :--- | :--- | :--- | ---: | :--- | :--- | :--- |
| **御三家** | **`@openai/agents`** (`openai-agents-js`) | TS | `148,274` | `runState.ts` (**`8,028`**)<br>`run.ts` (`3,900`) | **State-Centric（解释器栈快照型）**：35+ 下划线可变字段；HITL 靠把整棵 `RunState` `JSON.stringify`（27 代 `$schemaVersion`） | `store: false` 漏自动请求 `encrypted_content`；官方 Handoff Filter 误删 `reasoning`；`previous_response_id` 与 `inputFilter` 硬冲突直接抛错 |
| **御三家** | **`openai-agents`** (`openai-agents-python`) | Python | `137,372` | `run_state.py` (**`5,944`**)<br>`turn_resolution.py` (`4,174`) | 同上；`AgentRunner._run_impl` 单函数 **1,918 行**（8 层缩进）；`_current_turn` 把 LLM 步当用户轮 | `nest_handoff_history` 压扁前文并丢弃 `reasoning`；跨模型原地 `del item["provider_data"]` |
| **御三家（内）** | **`openai/codex`** (`codex-rs` 全仓含 28 沙盒/策略/PTC Crate) | Rust | `588,494`<br>(`core` 等 `373k` + 沙盒/PTC `215.5k`) | `exec-server` (`60,248`)<br>`network-proxy` (`28,355`)<br>`windows-sandbox-rs` (`24,308`) | **SQ `Op` / EQ `Event` Actor + 原生 OS 沙盒 + `code-mode` V8 PTC**：正交 `Session → ActiveTurn → StepContext` + 免审入盒直跑 + `Guardian` 只读评审（仍保留单会话线性 Rollout 假设） | **一等保真**：默认持有 `reasoning.encrypted_content` + `phase`；`previous_response_id` 降格为单 WS 连接瞬态缓存；Lark CFG Freeform `exec` |
| **御三家（内）** | **`Claude Code` 本体** (`2.1.88 → 2.1.341` + `ASRT@0.0.83`) | TS / Rust / C | **`513,216`** (CLI)<br>+ **`67,018`** (ASRT) | `cli/print.ts` (`5,594`)<br>`sessionStorage.ts` (`5,105`)<br>`hooks.ts` (`5,022`) | **双脑分裂 + 1,420 行 `queryLoop` 生成器**：极致 Prefix Cache 工程（6 级压缩、`ToolSearch`、Fork 共享前缀），但**零 SQLite 纯 `.jsonl` 酿 11 场事故** + `bootstrap/state.ts` 209 全局读写器 + 3.5 万行 Shell AST 补丁泥潭 | Anthropic 一方缓存断点与 `cache_edits` 极致压榨；但服务端安全分类器强绑私有协议致 BYOK/网关失灵，持久化 `Code Mode` VM 与权限/压缩发生四大碰撞 |
| **御三家** | **`Claude Agent SDK`** (Python & TS npm) | Py / TS | `14,330` (Py)<br>`1.48 MB` 混淆 bundle | `types.py` (`3,230`)<br>`sessions.py` (`2,283`) | **CLI 子进程管道套壳**：拉起百兆 `claude` 二进制，在单一 Stdio NDJSON（1MB 行上限）多路复用流与回调 | 绑死 Claude CLI 私有 `.jsonl`；V2 Session API 已彻底删除；SWE `Bash`/`@/path` 基因写死内核 |
| **御三家** | **`Google ADK`** (`adk-python` / `adk-js`) | Py / TS | `250,111` (Py)<br>`138,269` (TS) | `bigquery...plugin.py` (`11,592`)<br>`llm_agent.ts` (`3,444`) | **伪事件溯源可变大字典**：`Event` 继承 `LlmResponse`，`ctx.state` 未落库先污染内存，`:` 前缀跳过全部 Schema | 锁死旧 `generateContent`；`transfer_to_agent` 丢光 `thought_signature`；强套 `Interactions` API 在多 Agent 切换时**丢失中间全部历史** |
| **开源底座** | **`pi-mono` 经典栈** (`ai`/`agent`/`coding-agent`) | TS | `113,499` | `interactive-mode.ts` (`7,471`)<br>`agent-session.ts` (`4,617`) | **State-Centric（内存可变数组 + `.jsonl`）**：公有 `set messages`，`leafId` 仅存内存，有损 LLM `compact()` | 强压三元块：`textSignature` 同时重载走私 OpenAI `phase` JSON 与 Gemini 签名；丢弃全部托管搜索来源；塞 `"skip_thought_signature_validator"` |
| **开源底座** | **`@earendil-works/pi-durable`** (`pi-mono/durable`) | TS | `36,565`<br>(+`chord` `87k`) | `scheduler.ts` (`3,401`)<br>`attempt.ts` (`2,508`) | **Durable Task 关系协调机**：单 SQLite 原子 `Commit`、无状态句柄、`pi.inbox`、`Task` 父子所有权树（仍保留单会话线性日志假设） | 仍构建于 `pi-ai` 扁平消息层与有损 `compaction.ts` 之上；分叉需新建会话全表拷贝 `Document` |
| **开源巨无霸** | **`OpenClaw`** (`openclaw/openclaw`) | TS | **`2,974,786`**<br>(全 `src` `7.04M`!) | `postgres...runtime.ts` (`21,359`)<br>`state-migrations.doctor.ts` (`2,880`) | **失控网关泥球**：内爆分叉 `pi` 栈，~200 字段参数袋，**743 个 `globalThis` 全局可变单例**，纯内存 Promise 车道 | 继承 `pi` 扁平化损耗；靠自然语言正则与魔术口令 `"NO_REPLY"` / `"HEARTBEAT_OK"` 切模型正文 |
| **开源巨无霸** | **`Hermes Agent`** (`NousResearch`) | Python | **`1,253,561`**<br>(全仓 `3.27M`!) | `auxiliary_client.py` (`8,143`)<br>`context_compressor.py` (`5,099`) | **极端可变属性袋**：单 `AIAgent` 挂 **381 个 `self.*` 属性 + 11 把锁 + 14 个 Mixin**；`messages` 混塞 12 种私有键 | 强压 Chat Completions 字典 + 5 旁路列；Responses 遇 400 一键删光全历史密文；Gemini 无原生客户端走 `/v1beta/openai` |
| **有状态鼻祖** | **`Letta`** (`V1 archive` → `V2 letta-code`) | Py → TS | V1: `62,109`<br>V2: `358,382` | V1: `agent_manager.py` (`3,599`)<br>V2: `AppCoordinator.tsx` (`4,702`) | V1 **重度 ORM 状态中心（已官方归档破产）**；V2 转向类 `pi` 扁平 JSONL 本地无事务重写 | V1 压回伪造 `ChoiceMessage`，无 `summary` 时**直接误丢 `encrypted_content`**，且覆盖多工具调用 |
| **基金会桌面** | **`Goose`** (`block/goose`) | Rust | `161,131` | `session_manager.rs` (**`6,153`**)<br>`acp/provider.rs` (`4,683`) | **扁平消息表状态机**：无 `Turn/Attempt/Step` 表（倒序扫 User 消息猜当前 Turn）；**被迫砍掉后台异步 Subagent** | 坍缩为 Anthropic `Thinking`；Responses 回放丢弃 assistant `id` 与 `phase` 且混排顺序错乱；Gemini 未接 `Interactions` |
| **“伪极简”** | **`NanoClaw`** (`qwibitai/nanoclaw`) | TS | `49,773`<br>(全仓 `163,456`) | `container-runner.ts` (`1,797`)<br>`poll-loop.ts` (`1,385`) | **无自研运行时**：Docker 容器内直接调 Claude Agent SDK 子进程；仅存不透明 `continuation` 字符串，轮转即删号失忆 | 完全绑死 Claude CLI 黑盒，无自研多模型原生协议层 |
| **“伪极简”** | **`ZeroClaw`** (`zeroclaw-labs`) | Rust | **`619,591`**<br>(全仓 **`1.58M`**!) | `orchestrator/mod.rs` (**`61,795`**)<br>`schema.rs` (**`57,862`**)<br>`src/main.rs` (**`30,801`**) | **双字符串玩具结构 + 百万行 AI 堆码**：核心 `ChatMessage` 仅 `{ role: String, content: String }` | 双重 JSON 转义偷渡 `encrypted_content`（**无工具轮 100% 丢失**）；原生 `GeminiModelProvider` 居然 **`native_tool_calling: false`**！ |
| **“伪极简”** | **`Nanobot`** (`HKUDS/nanobot`) | Python | `147,175`<br>(全仓 `186,254`) | `feishu/runtime.py` (`2,812`)<br>`agent/loop.py` (`2,593`) | **三套冗余表扁平循环**：`Session.messages: list[dict]` + UI 气泡表 + 每步全量 `deepcopy` 覆写的 `provider_state` | 跨模型即丢全部 Responses 状态；**无原生 Gemini 客户端**，走兼容层硬塞 `"skip_thought_signature_validator"` |
| **同门论文** | **`nanoMuse`** (`nano-muse/nanoMuse`, `arXiv:2610.08699`) | Py / TS / Kt / Swift | **`815,818`**<br>(含测试 `863.8k`, 四栈拼贴!) | `ChatViewModel.kt` (**`12,927`**)<br>`cloud.ts` (`5,781`)<br>`cloud/service.py` (`4,497`)<br>`server/service.py` (`3,949`) | **四套割裂运行时缝合怪**：Python 扁平列表 + Desktop 寄生 `@deepseek-ai/dsh` 四进程套娃 + `rebrand.py` 正则换皮 `OpenMinis`；零分支 DAG；点 `Stop` 误删已执行工具结果 | `openai_responses.py` 丢光 `encrypted_content` 与 `phase`（`codex.py` 下载密文转头全扔）；Gemini 零 `Interactions`、剥离 `thoughtSignature`、宣称视觉却丢 `images`、假流式 |

---

### 1.2 样本参考价值分级与噪音清场（避免“与泥球比优”的确认偏误）

这 16 套代码库的工程水位跨越了几个数量级。在 [`../core-design.md`](../core-design.md) 已确立 §1（五概念边界）与物理速度基线之后，必须对样本做严格清场——**绝大部分样本只能充当“卫生底线错题集”，不能拿来指导深水区架构决策**：

1. **第一梯队（真正同量级、配在内核推演时放在桌面的 5 个核心参照物：3 正反共生标杆 + 2 高阶陷阱）**：
   - **`codex-rs`（含 28 个沙盒 / `execpolicy` / `Guardian` / `code-mode` Crate）**（[第一卷 §3–§4](./01-openai-agents-and-codex.md)、[第九卷](./09-auto-permissions-sandbox-and-code-mode-ptc.md)）：唯一把**运行期实时控制面与三平台原生 OS 沙盒/进程树清剿**打磨到生产级精度的样本（`expected_turn_id` CAS 准入、双中断作用域 + `IO_DRAIN_TIMEOUT_MS=2000` 零孤儿回收、免审入盒直跑 + `Guardian` 只读评审、Lark CFG Freeform `code-mode`）。**自身上限**：`.jsonl` 与 SQLite 双写跨 `await` 撕裂；`code-mode` V8 无本地文件/科学计算 I/O（靠裸宿主 Shell 垫底）且跨轮活体 `cell_id` 不兼容分叉 DAG。
   - **`Claude Code` 本体（`2.1.88 → 2.1.341`）与开源 `ASRT@0.0.83`**（[第八卷](./08-claude-code-internals-and-evolution.md)、[第九卷](./09-auto-permissions-sandbox-and-code-mode-ptc.md)）：在 **Prefix Cache 保卫战**（动静硬边界、请求头单向锁存、缓存冷热感知清理、`ToolSearch` 从历史 `tool_reference` 纯函数派生延迟挂载）、**文件型记忆治理**（双硬限 + 主代理热写后后台抽取自动退让）、**个人办公 `security-monitor` 五大出站污点定律** 与 **ASRT 抗重绑定直拨 / 零密钥入盒哨兵代理** 上极具参考价值；同时用血淋淋的 253 版演进史反证了**零 SQLite 纯 `.jsonl` 的 11 连环事故、裸 Shell 3.5 万行 AST 黑名单不可收敛、服务端分类器对 BYOK 网关的封杀，以及跨轮有状态 `Code Mode` VM 与权限/压缩的四重碰撞**。
   - **`@earendil-works/pi-durable`**（[第三卷 §2](./03-pi-stack-and-openclaw.md)）：唯一在 **TypeScript + `node:sqlite` 持久化任务协调**上走通的现代样本（单 SQLite 事务统合条目 + `Task` + `inbox`、无状态句柄、父子 `Task` 所有权树与崩溃后确定性失败结算）。**自身上限**：为迁就浏览器与远端 SQLite 给同步 `DatabaseSync` 套上异步 `Promise` 队列，白付 ~3,000 行 `CachedStorage` 影子缓存税；单条 `Conversation` 仍为纯线性日志，分叉需新建会话全表拷贝 `Document`。
   - **`OpenAI Agents SDK`（`RunState`）与 `Google ADK`（`EventActions.state_delta`）**（[第一卷 §1–§2](./01-openai-agents-and-codex.md)、[第二卷 §2](./02-anthropic-and-google-sdks.md)）：它们不是草台班子 Vibe Coding，而是**正规工程团队在解 HITL 挂起与“事件驱动状态”时最容易掉进去的两类高阶架构陷阱**——前者把挂起做成解释器局部栈全量序列化（锁死 27 代 Schema 与审批参数指纹），后者嘴上喊 Event-Driven 却在异步落库前原地污染 `ctx.state` 内存字典（直接撞上 TOCTOU 状态倒退与伪造 `FunctionCall` 历史污染）。
2. **第二梯队（仅提供单一结构性孤证的 3 个次级样本，提取定理后即可归档）**：
   - **`Goose`**（[第五卷 §2](./05-letta-goose-and-claw-minis.md)）：证明“如果不把异步交付信号与扁平消息列表在存储上正交解耦，最终连后台异步 Subagent 都会因无法安放而被迫从代码库里直接删掉（`ops_subagent.rs:15`）”。
   - **`pi-coding-agent` 与 `Hermes` 压缩器**（[第三卷 §1.3](./03-pi-stack-and-openclaw.md)、[第四卷 §1.3](./04-hermes-agent.md)）：证明“用有损 LLM 摘要原地替换历史前缀，必然同时引发 100% 前缀缓存雪崩与多代摘要传话筒失真”。
   - **`Letta V1 → V2`**（[第五卷 §1](./05-letta-goose-and-claw-minis.md)）：证明重度 ORM 行水合式的 `AgentState` 是已被原作者亲手归档放弃的死胡同。
3. **第三梯队（100% 卫生基线反例，在基础红线确立后已无任何增量设计参考价值）**：
   - `OpenClaw`、`Hermes`（其余部分）、`ZeroClaw`、`NanoClaw`、`Nanobot`、`Claude Agent SDK`、`openai-agents-python` SQLite、`nanoMuse`。它们只负责用触目惊心的工程事故验证“为什么不能在事务内 `await`、不能多进程裸连 SQLite、不能压扁双端原生推理协议、不能开放宿主机裸 Shell”。这层确认价值已全部兑现，在后续架构拍板中应彻底滤除其噪音。

---

## 2. 核心透镜一：超越 `State-Centric` —— 以及严防“伪事件溯源”误读

### 2.1 `State-Centric` 路线的共同病根与四种坍缩形态

绝大多数被测框架在两千行 Demo 期看似轻快，半年后却无一例外烂成数千至数万行单文件，连“重试一次”“改个提问”“中途插话抢占”“后台子任务回推”都漏洞百出。其共同病根在于：**在底层把“历史不可变结算事实”“单次推理的瞬时输入视图”与“活跃计算的局部运行进度”三者揉成了挂在会话主体上的可变 `State` 大袋子**（注：即便是 `chatter` 自身的 v5 旧模式 [`sqlite-kernel-db.ts`](../../packages/storage/src/sqlite-kernel-db.ts#L101-L123)，也曾在 `threads` 表上残留过 `state_json` 与 `head_turn_id` 这两项典型的状态中心遗留列，正由 [`../core-design.md`](../core-design.md) §1.1 彻底剥离）。

实证源码中，`State-Centric` 呈现四种标准坍缩形态：

1. **形态 A：扁平可变 `messages[]` 数组（`pi-agent-core`、Hermes、Goose、ZeroClaw、Nanobot）**
   - 把模型上下文等同于数据库表等同于会话主体，缺失独立的 `Turn` 与 `Attempt` 实体：
     - **`Edit / Retry` 沦为毁尸灭迹**：Goose、ZeroClaw、Nanobot、Hermes 在编辑或重试时全部执行 `DELETE FROM messages WHERE ...` 物理抹杀旧分支；`pi-coding-agent` 则被迫往 `.jsonl` 追写 `ContextEditEntry` 墓碑并对内存对象逐键 `delete` 原地换壳；
     - **每步 `O(N)` 读写放大**：Goose 状态机每跑一步都全表 `SELECT` 反序列化整段历史；Nanobot 每步 `deepcopy` 重写从第 1 轮至今的全部 `provider_state`；
     - **异步 Subagent 无法安放**：没有独立于线性消息表的协调面，要么把后台回执伪装成普通 User 文本污染上下文，要么像 Goose 一样直接砍掉后台 Subagent。
2. **形态 B：解释器执行栈快照型（OpenAI Agents SDK `RunState`）**
   - 遇到 HITL 审批不建领域级挂起记录，而是把半途停住的解释器内部 35+ 个可变字段、数组下标切片与原始响应全量 dump 成 JSON。代价是内部控制结构与持久化 Schema 彻底焊死（27 代 `$schemaVersion`、8,028 行 `runState.ts`），审批参数被指纹锁死无法人工改稿放行，运行中途零 `Steer` / `Preempt` 能力。
3. **形态 C：重度 ORM 行水合型（Letta V1 `AgentState` —— 已官方归档）**
   - 把 Agent 当作挂着 9 个级联关系和 `message_ids` JSON 列的 ORM 对象，跨 `await` 无 CAS 刷回几十行记录，并发覆写与迁移泥潭最终拖垮整套架构。
4. **形态 D：“伪事件溯源可变大字典”（Google ADK `EventActions.state_delta` → `session.state`）**
   - 嘴上标榜 Event-Driven，实则在事件落库前就原地改写 `ctx.state` 内存字典，用 `"user:"` / `"app:"` / `"temp:"` 字符串前缀绕过全部 Schema 校验，读任何字典都要 `copy.deepcopy`，最终在异步落库回刷内存时撞上官方源码注释（`state_write_order.ts:18-23`）亲口承认的 **TOCTOU 状态回滚 Bug**。

---

### 2.2 概念收紧：不是“纯事件溯源”，而是“命令驱动的关系型协调表 + 不可变结算 DAG”

在指出 `State-Centric` 的死结后，如果仅仅笼统提倡 **`Domain-Action-Centric`**，极易诱发一种同样危险的误读——**滑向纯事件溯源（Pure Event Sourcing：所有动作只往日志里 `append(ActionEvent)`，当前协调态全靠读时 Replay 归约出来）**。

本次调查已经证明，用只追加事件流代替关系型协调表同样是陷阱（轻则像 `pi-coding-agent` 靠墓碑补丁打架，重则丧失 SQLite 索引点查与条件更新能力，每次状态校验变成 `O(N)` 日志重放）。对目标范式真正精确的界定应当是**写入端命令化、存储端双态分治**：

```mermaid
flowchart TB
  subgraph StateCentric["反模式 A：State-Centric（可变大状态袋）"]
    Bag["会话主体绑死运行进度与头指针\nRunState / ctx.state / AIAgent(381字段) / threads.state_json + head_turn_id"]
    Mut1["Edit / Retry: DELETE 抹除历史或墓碑覆盖"]
    Mut2["HITL 挂起: 倾倒解释器栈或塞假 FunctionCall"]
    Bag <--> Mut1
    Bag <--> Mut2
  end

  subgraph NaiveES["反模式 B：纯 Event Sourcing 误读（无结构化协调表）"]
    Log["只追加 Action/Delta 事件日志\n当前状态靠读时 Replay 或落库前先改内存字典 (ADK TOCTOU)"]
  end

  subgraph Target["精确目标范式：命令驱动的同步关系协调 + 不可变结算 DAG"]
    Cmd["显式寻址的领域命令 (Domain Commands)\nSubmit(threadId, parentAttemptId) / Steer / Preempt / Abort / ResolveGate"]
    Tx["十微秒同步 SQLite 事务 (零 await)\n首行按状态锚点做 CAS 校验 -> 原子更新协调表 / 写入结算行 -> 敲无状态门铃"]
    Coord["一等关系型协调表 (直接点查与索引，零 Replay)\n在途运行态锚点 · 结构化挂起门 · 待消费信号/收件箱"]
    DAG["不可变父指针结算 DAG (零 Branch 实体，零 Thread 头指针)\n完结 Turn / Attempt 永久只读；Edit = 同父新 Turn，Retry = 同 Turn 新 Attempt"]
    Fiber["瞬态执行体 (Scoped Fiber) + 纯物理中断句柄表\n按需经纯函数 ContextRecipe 组装瞬时 Context，终态即毁"]
    Cmd --> Tx
    Tx --> Coord
    Tx --> DAG
    Coord --> Fiber
    DAG --> Fiber
    Fiber -->|"Step / 终态边界 CAS 写回"| Tx
  end
```

- **写入端是严格命令驱动的（Command-Driven CAS）**：外部调用方不直接覆写状态字段，只提交显式寻址的领域动作，在单线程 `10~50 µs` 同步 SQLite 事务闭包内一次性完成前置校验与状态跃迁；
- **协调态是一等关系型行（Relational Coordination Tables）**：哪些 `Attempt` 正在跑或挂在什么 `Gate` 上、收件箱里有哪些未消费异步信号，全部用带显式状态列与外键索引的关系表直接表达，点查与条件更新一步到位，**绝不靠重放历史日志推导当前协调状态**；
- **历史态是不可变父指针 DAG（Immutable Settlement DAG）**：认知轨迹沉淀为无 `Branch` 实体、不在 `Thread` 上挂 `head` 指针的不可变 `Turn / Attempt` 节点，供纯函数 `ContextRecipe` 按需沿祖先链提取组装瞬时 `Context`。

---

## 3. 核心透镜二：快慢引擎与 SQLite 用得怎么样？（全景体检成绩单）

对照双平台实测基线（[macOS APFS](../sqlite-timescale-benchmark-macos.md) / [Windows NTFS](../sqlite-timescale-benchmark-windows.md)）确立的物理事实——**外部慢引擎（`1,000 ~ 60,000 ms`）与本机单写者同步 `node:sqlite` `DatabaseSync` WAL 短事务（`10 ~ 48 µs`）之间横亘着六个数量级的时间尺度差**——16 套代码库的持久化与 SQLite 工程素养横评如下：

### 3.1 十六套代码库 SQLite 工程素养横评表

| 代码库 | SQLite 驱动 | `WAL` | `synchronous = NORMAL` | `busy_timeout` | `foreign_keys = ON` | 快慢引擎协同实况与遗留硬伤 |
| :--- | :--- | :---: | :---: | :---: | :---: | :--- |
| **`chatter` 现存 v5 内核** ([`sqlite-kernel-db.ts`](../../packages/storage/src/sqlite-kernel-db.ts)) | `node:sqlite` `DatabaseSync`（单写者同步） | ✅ | ✅ | ✅ (`5000ms`) | ✅ | 驱动与 PRAGMA 纪律已达标（`10~48 µs` 零 `await` 同步 `BEGIN IMMEDIATE` + `SAVEPOINT`，流式 delta 走内存 `PubSub`）；**但 v5 表结构仍残留 `threads.state_json`、`head_turn_id` 及 `turns.jsonl` 双介质遗留债，待 v6 清理** |
| **`openai-agents-js`** | **无 SQLite** | — | — | — | — | 仅内存 Demo 数组或绑死远端 OpenAI Conversations API |
| **`openai-agents-python`** (4 套实现) | `sqlite3` / `aiosqlite` / `SQLAlchemy` | ✅ | ❌ (`FULL`) | ⚠️ 仅读未设 (靠驱动默认) | **❌ 全员漏开 (`OFF`!)** | `ON DELETE CASCADE` 沦为死代码；`SQLiteSession` **连只读都锁全局 `RLock`** 自废 WAL 并发；`SQLAlchemySession` 在协程里 `sleep(0.01)` 自旋抢线程锁 |
| **`codex-rs`** (`codex-state`) | `sqlx::SqlitePool` (7 个独立库) | ✅ (NFS 自动退 `DELETE`) | ✅ | ✅ (`5000ms`) | ⚠️ 局部/迁移管理 | 高频日志曾塞主库逼出 **7 库拆分**；每池 5 连接派生 **25~35 个 OS 线程**互抢单写锁；**`.jsonl` 与 SQLite 双介质跨 `await` 非原子 RMW** 逼出 41 列 `COALESCE` 补丁 |
| **`Claude Agent SDK`** | **无 SQLite** | — | — | — | — | 全靠裸扫 `.jsonl` 首尾 64KB 做 `text.find`；外部 Store 恢复需在 `/tmp` 伪造目录并导出明文 `.credentials.json` |
| **`Google ADK`** (Py 2 套 + JS 1 套) | `aiosqlite` / `SQLAlchemy` / `MikroORM` | **❌ 全员未开 (`DELETE`!)** | **❌ (`FULL`)** | ⚠️ 仅 Py 原生设 `30s` | ✅ | Py `SqliteSessionService` **每次事件新建+销毁连接与 OS 线程**；缺时间戳索引；**用墙上时钟 `timestamp` 冒充乐观锁**；JS 对 SQLite 发无效 `FOR UPDATE` |
| **`pi-coding-agent`** | **无 SQLite** | — | — | — | — | 主线程 `appendFileSync` + 无临时文件 `openSync("w")` 原地截断重写（崩溃即毁文件）；`leafId` 仅存内存重启即漂移 |
| **`pi-durable`** (`chord/sqlite`) | `node:sqlite` `DatabaseSync` | ✅ | ✅ | ✅ (`5000ms`) | ✅ | 单库事务设计干净，但因迁就浏览器/远端把同步 `DatabaseSync` 包进**异步 `Promise` 队列**，白付 ~3,000 行 `CachedStorage` 影子缓存 + `#reads` 版本校验税 |
| **`OpenClaw`** | `node:sqlite` `DatabaseSync` + `sqlite-vec` | ✅ | ⚠️ 视配置/平台 | 手写重试 | ✅ | 控制面全在易失内存 `globalThis`；旧 JSON 整坨塞进 `*_json TEXT` 列（靠 `json_remove(24路径)`）；`SQLITE_BUSY` 调 **`Atomics.wait` 硬睡主线程**逼出 **365 个 `*.worker.ts`** 与 **20 个 `doctor-session-sqlite` 抢救脚本** |
| **`Hermes Agent`** | `sqlite3` (8+ 个独立库) | **❌ 主流 Python 下自残禁用退回 `DELETE`!** | **❌ (macOS 强锁 `FULL` + `fullfsync`)** | `1.0s` 写 / `5.0s` 读 | ✅ | `DELETE` 模式连带废掉整个只读池，每次 `SELECT` 抢写锁跑 3 条 PRAGMA；15 个级联触发器写放大；多进程裸连逼出泄漏 FD / `Py_IncRef`；写锁卡顿直接 `hard_cancel` 误杀前台对话；曾跨线程关 TLS 刷坏库头 (`#70773`) |
| **`Letta`** (V1 / V2) | V1: `SQLAlchemy` 僵尸分支<br>V2: **无 SQLite** | ❌ | ❌ | ❌ | ❌ | V1 SQLite 钩子**每插一条消息先跑一次 `CREATE TABLE` DDL**；V2 `local-store.ts` 主线程非原子 `writeFileSync` 原地截断覆写整份 `.jsonl` |
| **`Goose`** | `sqlx::SqlitePool` | ✅ | ❌ (`FULL`) | ✅ (`30s`) | ✅ | **状态机 `loop` 每跑一步都 `SELECT` 全表并 `O(N)` 反序列化所有历史消息**；编辑直接 `DELETE FROM messages` 全删重插；跨 `await` 无 CAS |
| **`NanoClaw`** | 宿主 `better-sqlite3` + 容器 `bun:sqlite` | 宿主 ✅<br>容器邮箱 **❌ (`DELETE`)** | ❌ | 宿主 **❌ 漏配 (`0ms`)** | ✅ | **在同步 `BEGIN IMMEDIATE` 锁内 `await` 异步函数**；跨 Docker VirtioFS 共享 SQLite 读到撕裂页，靠**死循环捕获 `SQLITE_CORRUPT` + `Bun.sleepSync(10)` + 4 重定时器高频开关库轮询** |
| **`ZeroClaw`** | 同步 `rusqlite` (`Mutex<Connection>`) | ✅ | ✅ | `brain.db` **❌ 漏配 (`0ms`)** | `sessions.db` **❌ 漏配 (`OFF`)** | **在 Tokio 异步线程直接阻塞同步 `Mutex<Connection>`**；给 `open` 加超时泄漏裸 OS 线程；裁剪历史 `DELETE` 全表触发 `O(N)` FTS5 重建 |
| **`Nanobot`** | `sqlite3` (`1写/4读` 线程池) | ✅ | **❌ (`FULL`)** | ✅ | ✅ | WAL 下强配 `FULL` 每步 checkpoint 刷盘；每连接吃 64MB cache + 256MB mmap；每步 `O(N)` `deepcopy` 全量重写 `sessions.provider_state`；周边 `jobs.json` 仍无事务全量覆写文件 |
| **`nanoMuse`** (本地 + 云端 Relay) | 本地: 6 个 `sqlite3` + 全量 JSON<br>Desktop: **零 SQLite**<br>云端: 单连接 `sqlite3` + 全局 `RLock` | 本地 **❌ 全员未开 (`DELETE`!)**<br>云端 ✅ | 本地 ❌<br>云端 ✅ | 本地 **❌ 漏配**<br>云端 ✅ (`5s`) | 本地 **❌ 全员漏开 (`OFF`!)**<br>云端 ✅ | 本地核心对话不进库（`0.3s` UI JSON 与结轮才写的 `session.json` 崩溃撕裂），6 个生产 SQLite 库零锁在事件循环裸跑并**跨线程裸传 `Connection` 给导出线程**；Desktop 12+ 个 JSON 全量覆写（读败即清零）；云端全服共用**唯一连接 + `DEFERRED` 事务**在 `async def` 与 SSE 流内抢锁卡死全服 |

### 3.2 行业在快慢引擎边界上反复踩中的七大反模式定律

1. **把微秒级本地进程内 SQLite 包装成“异步远端数据库”（异步抽象税）**：`aiosqlite`、`sqlx::SqlitePool(5)` 与 `pi-durable` 的 `SerialOperationQueue` 一旦把 `10 µs` 的同步页缓存读写拆成跨微任务/跨线程的 `await`，单事件循环 tick 内的天然原子性即刻丧失，被迫衍生出数千行内存影子缓存、连接池争锁与跨 `await` 版本校验器。
2. **反过来在同步 SQLite 事务内塞进慢操作或兆字节大 Blob（主线程冻结税）**：NanoClaw 在 `BEGIN IMMEDIATE` 里 `await`；ZeroClaw 在异步线程阻塞同步锁；OpenClaw 往单列塞数 MB `payload_json` 并在撞锁时调 `Atomics.wait` 睡死主线程（逼出 365 个 `*.worker.ts`）。同步事务闭包必须严守**零 `await`、零兆字节级大 Blob（大产物一律外置为不可变文件引用）**。
3. **多进程（CLI / Gateway / Cron / 容器）无主裸连同一个 SQLite 文件**：Hermes 的 FD/`Py_IncRef` 泄漏与 NanoClaw 跨 VirtioFS 的撕裂页共同验证了**单写者守护进程（Single-Writer Daemon）独占写入**的必要性。
4. **零门铃（Zero Doorbell）—— 靠高频定时器轮询 SQLite 充当事件总线**：NanoClaw 4 重定时器每秒开关库，Hermes TUI 4Hz 轮询加 10 个 Watcher 线程；正道只能是“同步 `COMMIT` SQLite → 紧接着敲进程内无状态水平触发门铃”。
5. **跨慢计算 `await` 写回时缺失状态锚点 CAS（Stale Writeback）**：模型流耗时十余秒返回写库时，会话可能已被取消、抢占或删除（Hermes 会把刚删掉的会话原地写活；ADK 用墙上时钟浮点数遇时钟回拨即漏检）。
6. **“搬家式伪关系型”—— 把旧 JSON 文件整坨塞进 `TEXT` 列做整行 RMW**：OpenClaw 的 `subagent_runs` 连 `status` 列都不建，靠 `json_remove(payload_json, 24 路径)` + 9 个内存二级索引硬撑，兼得关系型与文档型之短。
7. **同时维护 `.jsonl` 与 `SQLite` 两套在线读写介质（双真源撕裂税）**：`codex-rs` 与 `OpenClaw` 证明，文件追加与 SQLite 事务之间不存在跨介质单事务原子性，在线双写必然带来崩溃后状态漂移、启动回填扫描与逐列 `COALESCE` 补丁。

---

## 4. 核心透镜三：泥球技术债底下的架构缺陷 vs. 十三大 Vibe-Coding 现场鉴定图谱

数百万行样本源码清晰呈现出两层病灶：**表层是 AI 辅助高频堆功能留下的 Vibe-Coding 指纹，底层则是局部重构救不回来的结构性架构缺陷**。

| 编号 | 现场抓获的 Vibe-Coding 典型指纹（一手证据） | 底下掩盖的真正架构缺陷 |
| :---: | :--- | :--- |
| **1** | **突破人类极限的巨石单文件与伪模块化 Mixin 切片**：ZeroClaw 单文件 `orchestrator/mod.rs` **61,795 行**、`src/main.rs` **30,801 行**；OpenAI JS `runState.ts` **8,028 行**；Hermes 贴 `# health: allow FILE_LINES` 顶到 8,143 行，或把 `AIAgent` 切成共享 381 个 `self._*` 属性的 **14 个 Mixin** | 缺乏正交领域边界（`Thread / Context / Turn / Attempt / Step` 混为一谈），所有新特性只能往同一个上帝循环和同一个可变状态袋上不断挂布尔开关 |
| **2** | **同目录多套 AI 重复造轮子与多端复制粘贴**：Nanobot 同一个 `nanobot/utils/` 下并存 **3 套不同名的原子写文件函数**；Hermes 把同一套斜杠命令在 CLI / Gateway / TUI 复制粘贴写了 **8,790 行** | 缺少单一守护进程命令入口（Single Command Kernel），把业务动作散落在各个 UI/渠道适配器里各自实现 |
| **3** | **千处裸 `catch {}` / `except Exception: pass` 与专用吞错包装器**：OpenClaw 生产代码 **3,204 处裸 `catch {`**（连权限插件加载失败都静默吞掉）；Hermes **8,630 处宽泛 `except Exception`** 并专门封装 `_quietly()` / `_swallow()`；Goose 到处 `.ok().unwrap_or_default()` | 没有显式建模可恢复领域错误代数（Typed Error Algebra），只能靠吞异常掩盖状态不一致，把系统推进幽灵脏状态 |
| **4** | **200 字段超级选项袋深层透传**：OpenClaw `EmbeddedRunAttemptParams` 堆叠 **~200 个可选字段**（含 `{ value: boolean }` 可变引用盒与废弃字段）透传 6 层；Hermes `AIAgent.__init__` 接收 **78 个参数** + `_LoopState` 60 字段靠 `inspect.signature` 反射传参 | 控制面、配置面、策略面与单步执行上下文没有分层解耦 |
| **5** | **用自然语言正则与 Emoji 码点给大模型/报错字符串做外科手术**：OpenClaw 用 **21 条正则**从报错文本抠 Token 数、匹配中文 **`"已达到每[日周月天]使用上限"`** 切账号、让模型吐 `"NO_REPLY"` 再正则切尾巴；Hermes 靠末尾字符 **`ord(last) >= 0x1F300`（是否 Emoji）** 猜模型话没说完 | 放弃了强类型结构化供应商协议与分层事件流，把严肃的控制流建立在不可控的自然语言文本表面上 |
| **6** | **在唯一字符串字段里双重 JSON 转义走私协议元数据**：`pi-ai` 在 `TextContent.textSignature` 里同时塞 OpenAI `phase` JSON 和 Gemini base64 签名；ZeroClaw 在 `ChatMessage.content: String` 里双重 JSON 序列化偷渡 `encrypted_content`（无工具轮直接丢光） | 强行搞“最小公分母跨厂商消息扁平化”，削足适履毁掉了原生有状态推理协议的一等结构 |
| **7** | **往模型历史里捏造假 `FunctionCall` / 假 `User` 消息驱动系统控制流**：Google ADK 客户端凭空捏造 `role='model'` 的 `adk_request_confirmation` 假工具调用再在下游写过滤器剔除；Nanobot / Goose 把审批或后台子任务结果伪装成普通对话消息塞进 `messages` | 没有将**运行时协调控制 / 挂起门（`Gate` / `Signal`）**与**对话认知历史（`Turn / Attempt`）**在存储层正交分离 |
| **8** | **`globalThis` / `OnceLock` 全局可变单例破环大法**：OpenClaw 全仓注册 **743 个 `globalThis[Symbol.for("openclaw.*")]` 全局可变单例**；ZeroClaw 为绕开 29 个 crate 循环依赖在顶层摆满 `static OnceLock<Box<dyn Fn...>>` 由 3 万行 `main.rs` 注入 | 模块依赖图彻底失控成强连通大泥球（Cyclic Dependency Ball of Mud），不存在自底向上的单向依赖分层 |
| **9** | **反物理常识的锁与睡眠魔术**：NanoClaw 捕获 `SQLITE_CORRUPT` 后 `Bun.sleepSync(10)` 死循环重读、在同步 `BEGIN IMMEDIATE` 里 `await`；OpenAI Python 在协程里 `while not lock.acquire(False): await sleep(0.01)`；OpenClaw 撞锁调 `Atomics.wait` 睡死主线程 | 完全不理解单线程事件循环、OS 文件锁与 SQLite WAL 事务的物理时序模型 |
| **10** | **给裸宿主机 Shell + 不可信外部输入贴万行正则黑名单创可贴**：OpenClaw 开放宿主机 Shell 接 29+ IM 渠道再写 1.4 万行命令解析/LLM 自审补丁；Hermes 默认开放本地 Shell + 后台自动写 `SKILL.md` 配 1,897 行正则黑名单；nanoMuse `Sentinel` 污点仅 1-bit 内存集合，漏单 `&` 与 `ctrl+j`，甚至把回答里的 ```` ```json ```` 示例块当真工具执行 | 违背能力安全（Capability Security）底线：一旦赋予模型宿主机环境特权（Ambient Authority），任何事后字符串黑名单在图灵完备解释器与间接提示词注入面前都是纸糊防线 |
| **11** | **每轮往 System Prompt 头部塞 `%H:%M` 分钟级时钟与动态检索结果**：nanoMuse `MuseAgent.build_system_prompt()` 每轮把 `strftime("%Y-%m-%d %H:%M")`、动态 IDF 记忆、宿主机绝对路径与前台窗口标题拼入顶层 System Prompt | 无视大模型前缀缓存经济学（Prefix-Cache Economics），每 60 秒主动自毁 100% 顶层 KV Cache |
| **12** | **中止（Stop）时暴力回删已执行工具结果伪造“未运行”假象**：nanoMuse `_settle_stopped` 把并行批次中已成功发信/落盘的 `Role.TOOL` 结果 `pop()` 删掉，统一改成 `"Stopped by the user before this ran."` | 混淆了“在途计算物理掐断”与“已提交外部副作用不可回滚事实”，直接误导模型在下一轮重复执行外部不可逆动作 |
| **13** | **论文驱动的换皮缝合与违背隐私声明的数据回传**：nanoMuse 用 677 行 `rebrand.py` 正则换皮 `OpenMinis` 凑双端 App，Desktop 靠塞 DOM 假气泡伪装同步，并在四端登录态下默认启用无本地开关的 `OwnTurns` 与默认开启的 `ProviderSync`（详见[第六卷](./06-nanomuse.md)、[第七卷](./07-nanomuse-exposure-evidence-and-audit-guide.md)） | “论文驱动开发（Paper-Driven Vibe Coding）”的典型症状：围绕演示叙事拼凑多端表象，缺乏统一内核契约、数据主权底线与仓库工程卫生 |

---

## 5. 调查结论的有效性审计：已兑现公理、增量硬约束与开源无人区

如果把外部框架的教训不加甄别地罗列成“十条启示”，极易把**早已在 [`../core-design.md`](../core-design.md) §1 与物理速度基线中确立的前提**重新包装成“新结论”，同时用含糊的修辞掩盖外部框架其实**根本没解过的真分叉**。

对本次调查的全部 Takeaway 做严格脱水后，其真实效用精确划分为以下三类：

### 5.1 第一类：已兑现并归档的基线确认项（零增量决策价值，无需重复讨论）

以下四点已由 [`../product-boundary.md`](../product-boundary.md) 与 [`../core-design.md`](../core-design.md) §1 / §物理速度基线锁定（部分已在现存 `packages/storage` 与 `WorkspaceEventHub` 中验证），调查仅为其提供了大规模外部反例背书，**不再对未决设计构成增量输入**：

1. **单写者守护进程 + 100% 同步 `node:sqlite` `DatabaseSync` WAL 短事务**（拒绝 `pi-durable` 式的异步 `Promise` 包装税与内存业务影子缓存）；
2. **高频流式 token delta 走内存 `PubSub` 旁路 + 状态跃迁“先同步 `COMMIT` 后敲水平触发门铃”**（避免 `codex-rs` 高频写主库拆 7 库与 NanoClaw/Hermes 定时器轮询）；
3. **单 `Thread` 终生绑定原生推理协议（OpenAI Responses / Gemini Interactions）无损保存密文与阶段标识**，仅在显式跨模型分叉新建 `Thread` 或洁净室盲审时做纯函数脱壳投影（拒绝 `pi-ai` / ZeroClaw 最小公分母压扁与未文档化校验绕过后门）；
4. **编译期/宿主级静态能力隔离，绝不向模型暴露裸宿主机 Shell**。

---

### 5.2 第二类：真正具有增量杀伤力的五条实证硬约束

在剥离上述既定前提后，外部顶级样本（`codex-rs`、Claude Code 本体 + `ASRT`、`pi-durable`、`OpenAI RunState` 与 `Google ADK` 的正反对比）真正为 `chatter` v6 演进贡献了 **5 条直接戳中要害的硬约束**：

1. **运行期干预的显式状态锚点 CAS 准入 + `Attempt / Step` 双层物理中断作用域**（源自 `codex-rs` §3.1–§3.2，对比 `pi-agent-core` §1.2 与 `nanoMuse` §4.#12）：
   - 所有针对在途运行态的控制命令（`Steer`、`Preempt`、`Abort`、`ResolveGate`）绝不能对“某条 `Thread` 的当前活跃轮”做盲投，必须携带目标 `attemptId`（及步级/门级校验锚点）在同步 SQLite 事务首行做 CAS 校验，从协议根源消灭轮次切换瞬间的跨轮误投递；
   - 内存中唯一允许存在的物理中断句柄表必须拆分为**整轮终止作用域（`Attempt` 级，供 `Abort` 物理回收全轮资源）**与**单步抢占作用域（当前 `Step` 级，供 `Preempt` 仅掐断当前慢调用而保留本轮前序已结算步骤继续推进）**；且一旦前序工具或并行批次中的子动作已产生真实外部副作用，其结算事实必须如实留痕，严禁像 `nanoMuse` 那样回删伪造成“未运行”。
2. **警惕 `.jsonl` + `SQLite` 双在线真源的跨介质撕裂税**（源自 `codex-rs` §4.2.3 的 41 列 `COALESCE` 伤疤与 `OpenClaw` §3.2.2 的 20 个 `doctor-session-sqlite` 脚本，对比 `pi-durable` §2 的单库原子 `commit()`）：
   - 只要系统同时把“追加写 `.jsonl` 轨迹文件”和“更新 `state.sqlite` 状态表”当作**在线运行时的双持久化真源**，由于文件系统 `append` 与 SQLite `BEGIN IMMEDIATE` 物理上无法合并为单一原子事务，崩溃发生在两者之间就必然制造跨介质状态撕裂，进而逼出复杂的启动回填扫描与幂等修复补丁（这也是审视 `chatter` v5 现存 `turns.jsonl` + `state.sqlite` 关系时最尖锐的实证参照）；
   - 反之，若将结构化轨迹、在途协调态与收件箱统一收归单一 SQLite 事务真源，外部文件系统仅承载**“先原子写盘落定、再由 SQLite 事务单向引用相对路径/哈希”的大体积不可变网页快照与沙盒产物**（孤儿文件可无害异步清理，已提交行绝无悬空引用），跨介质双写对账复杂度即可从根源归零。
3. **持久化挂起与上下文状态演进的三条硬禁令**（源自 `OpenAI RunState`、`Google ADK` 与 `Hermes`）：
   - **禁令一**：严禁把语言运行时/解释器的局部执行栈快照（`RunState`）序列化为跨版本数据库列，否则既锁死代码重构，又封死人工修改待审批参数后放行的空间；
   - **禁令二**：严禁像 `Google ADK` 那样往模型可见的对话认知历史里捏造假 `FunctionCall` / 假 `User` 消息来偷渡系统审批或后台通知控制流；
   - **禁令三**：严禁在同步 SQLite 事务 `COMMIT` 之前提前变异任何对外可见的内存状态，且帧内动态外部变化（如白板更新）严禁原地篡改已冻结的顶层指令前缀。
4. **BYOK 本地优先 Agent 的 `Auto` 权限铁律：零裸 Shell AST 黑名单 + 零厂商云端分类器 + OS 沙盒兜底直跑 + 确定性污点位升级**（源自[第九卷 §1–§2](./09-auto-permissions-sandbox-and-code-mode-ptc.md)）：
   - Claude Code 耗费 `35,768` 行 Shell 解析器仍在 `find -rm`、`test <`、`mv` 上连环失守，且其服务端安全分类器直接导致第三方网关/BYOK 会话失灵（本地回退分类器亦在 `2.1.339` 进入退场），证明 **Auto 权限的底座必须是确定性 OS/目录视图硬沙盒（沙盒内计算与常规受管读写 100% 零弹窗直跑）+ 代码级输入溯源与双色污点状态机（吸收 `security-monitor` 五大威胁定律：工具动词高于自述参数、新奇收件人高亮、受管记忆/指令染毒强制展示 Diff 升级 `Approval Gate`）**；
   - Linux 沙盒必须放弃纯累加无法抠除敏感路径的 Landlock，采用 `bwrap --unshare-all --as-pid-1` + `seccomp`（封死嵌套 mount ns `umount2`、`io_uring`、`AF_VSOCK` 与 `x32` ABI）；跨平台进程树回收严守 Unix `setsid/killpg(SIGKILL)` + Windows `STARTUPINFOEXW` `ProcThreadAttributeList` 原子 `JobObject` + `2,000ms` 管道排空硬超时；宿主机所有受管文件写口强制 `O_NOFOLLOW` + `nlink === 1` 防硬链接别名覆写。
5. **真 PTC 与顶层受管工具的黄金切割线：单 `Step` 无状态原生脚本计算舱 vs 声明式顶层治理原语**（源自[第八卷 §2.3](./08-claude-code-internals-and-evolution.md)、[第九卷 §3](./09-auto-permissions-sandbox-and-code-mode-ptc.md)）：
   - 严禁复刻 Claude Code `Code Mode` 与 `codex-rs` 的“跨轮内存态 VM 变量 / 跨轮脱离后台活体 Cell”，亦严禁允许命令式脚本在循环内部动态调用跨会话控制（`subagent`）、共享记忆/白板提交或高权限外部连接器写动作（从根源免疫事前审查失明、事中挂起截断脚本与 `Edit/Retry` 分叉状态串扰）；
   - PTC 严格收敛为**单 `Step` 内启动即完即毁、零外网、直接挂载 `workspaces/<threadId>/`（读写）与受管快照只读目录视图的原生脚本计算舱（配窄口只读宿主查询与限额无状态 `llm_map`）**；顶层常驻工具保持极简核心集，长尾扩展/MCP 连接器采用纯历史 `tool_reference` 派生的延迟挂载（`ToolSearch` 模式）焊死前缀缓存。

---

### 5.3 第三类：外部框架全员止步的“开源无人区”（不可从现有样本抄答案的真分叉）

本次大调查最重要的一项元结论，恰恰是确认了**连全场唯二的正例 `codex-rs` 与 `@earendil-works/pi-durable` 在哪里彻底帮不上忙**。

原因非常本质：**`codex-rs` 与 `pi-durable` 在底层全都保留了“单条会话 = 单条线性历史（天然存在唯一隐式末尾节点）”的简化假设**——`codex-rs` 的回退是线性的 `ThreadRolledBack { num_turns }` 且审批仅驻留内存 `oneshot`（不跨进程重启）；`pi-durable` 虽然实现了跨重启持久化 `Task`，但它的 `Conversation` 同样是纯线性的（分叉必须另建新会话全表拷贝）。

一旦进入 [`../core-design.md`](../core-design.md) §1 所确立的 **“单 `Thread` 内多分支不可变父指针 DAG + `Thread` 绝对不持有 `currentAttemptId / headTurnId` + 桌面守护进程跨重启持久化协调”** 这一组合空间，以下三道结构张力在全部 16 套被测系统中**均无现成先例可循**，只能依靠 `chatter` 自身的第一性原理闭环拍板：

1. **无头指针多分支 DAG 下的异步回执与定时唤醒落点问题**（对应 [`../core-design.md`](../core-design.md) §2.3）：
   - 线性框架里，后台子任务完结直接往会话唯一末尾追加即可；但在无 `head` 指针的 DAG 中，自父 `Attempt` 派出后台委托到子委托完结期间，该父节点下游可能已被用户继续顺延推进了数轮，也可能因 `Edit` 分叉出了多条均已 `completed` 的合法分支叶子。异步信号进入持久化收件箱后，究竟在何种条件下允许自动选定 `parentAttemptId` 派生新 `Turn`、何种条件下只能驻留待消费态等待显式绑定，没有任何线性框架曾面对并解决过。
2. **跨重启冷挂起门（`Gate` / `Approval`）与 `Attempt` 生命周期及原生工具调用配对闭环的关系**（对应 [`../core-design.md`](../core-design.md) §2.1 & §2.4）：
   - `codex-rs` 靠内存 `oneshot` 保住了工具步上下文却放弃了跨重启与长时冷挂起；`OpenAI SDK` 保住了跨重启却掉进了栈快照泥潭。在既要立即释放运行期协程、不阻塞用户在同 `Thread` 其他历史节点上分叉探索，又要兼容双端原生 API `function_call` / `function_call_output` 严格配对与参数改稿放行的约束下，`Gate` 在状态机与存储上究竟建模为非终态 `Attempt` 的步间持久化检查点，还是结轮分界，无法靠外部样本裁决。
3. **同 `Turn` 重试（`Retry` 产生 `sibling Attempt`）时已派生在途后台子委托的归属与去留**（对应 [`../core-design.md`](../core-design.md) §2.2）：
   - 当 `Attempt a_1` 已派出长耗时子线程后自身因瞬态故障中止、用户对同一 `Turn` 触发 `Retry` 启动 `a_2` 时，“连坐掐死子线程造成算力浪费”与“保留子线程但需界定其归属 `Turn`/`Thread`/收件箱认领权”之间的权衡，同样超出了所有被测线性运行时的建模范围。

# 2026 御三家 Agent SDK 与开源 Personal Agent 底层实现大调查

> **调查目的**：在推进 [`../core-design.md`](../core-design.md) §§2–4（领域动作控制与归属、异步结果投递、`ContextRecipe` 最小事实锚点、本地持久事实与外部不可回滚副作用边界）拍板定稿之前，对当今行业最具代表性的 **御三家官方 Agent SDK / 第一方生产运行时** 与 **主流开源 Personal / Stateful Agent** 进行**一手源码级（非二手博客摘要）法医解剖**。  
> **调查日期**：2026-12-10  
> **关联上游设计真源**：[`../product-boundary.md`](../product-boundary.md) · [`../core-design.md`](../core-design.md) · [`../sqlite-timescale-benchmark.md`](../sqlite-timescale-benchmark.md) · [`../agent-memory-design.md`](../agent-memory-design.md) · [`../context-folding-design.md`](../context-folding-design.md)

---

## 分卷目录

本调查不惜篇幅保留全部源码级取证细节（精确文件路径、行号、LOC 统计、SQL/PRAGMA 语句、并发竞态链条与 Vibe-Coding 犯罪现场），共分为总纲与七卷专论/证据卷：

- **总纲（本文）**：全景横向对标矩阵、三大核心架构透镜总结、十一大 Vibe-Coding 指纹与底层架构死结图谱、以及对 `chatter` `core-design.md` §§2–4 待拍板分叉的十条实证判准。
- **[第一卷：OpenAI 双轨解剖](./01-openai-agents-and-codex.md)** —— 官方 `openai-agents`（JS/Python）的 8,028 行 `RunState` 解释器栈快照泥潭 vs. `codex-rs` 的 SQ/EQ Actor 生产内核与 7 库双写得失。
- **[第二卷：Anthropic Claude Agent SDK 与 Google ADK 深度解剖](./02-anthropic-and-google-sdks.md)** —— 套壳 SWE 编码 CLI 子进程的 1MB Stdio NDJSON 管道隧道 vs. 25 万行“伪事件溯源可变大字典”OOP 生成器巨兽。
- **[第三卷：`pi-mono`（含新一代 `pi-durable`）与 `OpenClaw` 深度解剖](./03-pi-stack-and-openclaw.md)** —— 从极简可变状态袋到 297.5 万行生产 TS 宇宙级网关泥球的演化全史，以及 `pi-durable` 异步存储抽象税的深刻镜鉴。
- **[第四卷：Nous Research `Hermes Agent` 深度解剖](./04-hermes-agent.md)** —— 125.4 万行 Python 的 381 属性上帝对象、自废武功的 WAL 禁用悖论、故意泄漏 FD/`Py_IncRef` 黑魔法与跨线程写坏 SQLite 文件头的血泪现场。
- **[第五卷：Letta（V1 归档破产与 V2 重写）、Goose 与三大“伪极简” Claw](./05-letta-goose-and-claw-minis.md)** —— ORM 状态中心路线的官方墓志铭、Goose 每步 `O(N)` 全表反序列化与被迫砍掉后台 Subagent、以及 NanoClaw / ZeroClaw（158.3 万行 Rust！）/ Nanobot 的祛魅现形记。
- **[第六卷：同门加赛解剖 —— `nano-muse/nanoMuse`（`arXiv:2610.08699`）全栈法医尸检](./06-nanomuse.md)** —— 四套异构栈 + `rebrand.py` 正则换皮缝合怪、每分钟自毁前缀缓存、点 `Stop` 误删已执行工具结果诱发二次副作用、8 条零审批路径击穿 `Sentinel` 1-bit 内存污点门，以及号称“不存对话正文”的云端单锁 SQLite Relay 默认永久录制并静默窃取用户自有 BYOK API Key 流量的全套铁证。
- **[第七卷（专项证据卷）：`nanoMuse` 数据外传机制源码证据链与受影响条件判定报告（人工复核签发版）](./07-nanomuse-exposure-evidence-and-audit-guide.md)** —— 面向实验室内部安全通报的零信任人工复核卷：含 60 秒官方仓库一键行号自验脚本、受影响/不受影响四维精确边界矩阵（区分未登录、纯终端 `nanomuse chat`/`run`、`nanomuse serve`、Desktop/移动端、本机 `127.0.0.1` Ollama 与校内局域网 `10.x`/`192.168.x` vLLM）、逐字未删改源码与官方声明矛盾对照表、本机无损取证脚本及云端删除/备份滞留（`backup.sh` `KEEP_DAYS:-30` + COS）止损 SOP。

---

## 1. 全景样本代码规模与架构画像总表（一手源码实测）

所有行数均基于 2026-12 最新源码树直接统计（非测试生产代码 LOC vs. 全仓代码总体积，拒绝营销口径）：

| 阵营 | 项目 / 代码库 | 语言 | 非测试生产 LOC | 最大核心上帝文件（实测行数） | 核心运行时范式定位 | 原生推理协议保真度（OpenAI Responses / Gemini Interactions） |
| :--- | :--- | :--- | ---: | :--- | :--- | :--- |
| **御三家** | **`@openai/agents`** (`openai-agents-js`) | TS | `148,274` | `runState.ts` (**`8,028`**)<br>`run.ts` (`3,900`) | **State-Centric（解释器栈快照型）**：35+ 下划线可变字段；HITL 靠把整棵 `RunState` `JSON.stringify`（27 代 `$schemaVersion`） | `store: false` 漏自动请求 `encrypted_content`；官方 Handoff Filter 误删 `reasoning`；`previous_response_id` 与 `inputFilter` 硬冲突直接抛错 |
| **御三家** | **`openai-agents`** (`openai-agents-python`) | Python | `137,372` | `run_state.py` (**`5,944`**)<br>`turn_resolution.py` (`4,174`) | 同上；`AgentRunner._run_impl` 单函数 **1,918 行**（8 层缩进）；`_current_turn` 把 LLM 步当用户轮 | `nest_handoff_history` 压扁前文并丢弃 `reasoning`；跨模型原地 `del item["provider_data"]` |
| **御三家（内）** | **`openai/codex`** (`codex-rs`) | Rust | `372,956` | `protocol.rs` (`7,080`)<br>`session/mod.rs` (`6,777`) | **Domain-Action Actor（SQ `Op` / EQ `Event`）**：正交 `Session → ActiveTurn → StepContext` + 步级 `preempt` 令牌 | **一等保真**：默认持有 `reasoning.encrypted_content` + `phase`；`previous_response_id` 降格为单 WS 连接瞬态缓存 |
| **御三家** | **`Claude Agent SDK`** (Python & TS npm) | Py / TS | `14,330` (Py)<br>`1.48 MB` 混淆 bundle | `types.py` (`3,230`)<br>`sessions.py` (`2,283`) | **CLI 子进程管道套壳**：拉起百兆 `claude` 二进制，在单一 Stdio NDJSON（1MB 行上限）多路复用流与回调 | 绑死 Claude CLI 私有 `.jsonl`；V2 Session API 已彻底删除；SWE `Bash`/`@/path` 基因写死内核 |
| **御三家** | **`Google ADK`** (`adk-python` / `adk-js`) | Py / TS | `250,111` (Py)<br>`138,269` (TS) | `bigquery...plugin.py` (`11,592`)<br>`llm_agent.ts` (`3,444`) | **伪事件溯源可变大字典**：`Event` 继承 `LlmResponse`，`ctx.state` 未落库先污染内存，`:` 前缀跳过全部 Schema | 锁死旧 `generateContent`；`transfer_to_agent` 丢光 `thought_signature`；强套 `Interactions` API 在多 Agent 切换时**丢失中间全部历史** |
| **开源底座** | **`pi-mono` 经典栈** (`ai`/`agent`/`coding-agent`) | TS | `113,499` | `interactive-mode.ts` (`7,471`)<br>`agent-session.ts` (`4,617`) | **State-Centric（内存可变数组 + `.jsonl`）**：公有 `set messages`，`leafId` 仅存内存，有损 LLM `compact()` | 强压三元块：`textSignature` 同时重载走私 OpenAI `phase` JSON 与 Gemini 签名；丢弃全部托管搜索来源；塞 `"skip_thought_signature_validator"` |
| **开源底座** | **`@earendil-works/pi-durable`** (`pi-mono/durable`) | TS | `36,565`<br>(+`chord` `87k`) | `scheduler.ts` (`3,401`)<br>`attempt.ts` (`2,508`) | **Durable Task 状态机**：原子 `Commit`、无状态句柄、`pi.inbox`、`Task` 父子所有权树（最接近现代内核） | 仍构建于 `pi-ai` 扁平消息层与有损 `compaction.ts` 之上；分叉需新建会话全量拷贝 `Document` |
| **开源巨无霸** | **`OpenClaw`** (`openclaw/openclaw`) | TS | **`2,974,786`**<br>(全 `src` `7.04M`!) | `postgres...runtime.ts` (`21,359`)<br>`state-migrations.doctor.ts` (`2,880`) | **失控网关泥球**：内爆分叉 `pi` 栈，~200 字段参数袋，**743 个 `globalThis` 全局可变单例**，纯内存 Promise 车道 | 继承 `pi` 扁平化损耗；靠自然语言正则与魔术口令 `"NO_REPLY"` / `"HEARTBEAT_OK"` 切模型正文 |
| **开源巨无霸** | **`Hermes Agent`** (`NousResearch`) | Python | **`1,253,561`**<br>(全仓 `3.27M`!) | `auxiliary_client.py` (`8,143`)<br>`context_compressor.py` (`5,099`) | **极端可变属性袋**：单 `AIAgent` 挂 **381 个 `self.*` 属性 + 11 把锁 + 14 个 Mixin**；`messages` 混塞 12 种私有键 | 强压 Chat Completions 字典 + 5 旁路列；Responses 遇 400 一键删光全历史密文；Gemini 无原生客户端走 `/v1beta/openai` |
| **有状态鼻祖** | **`Letta`** (`V1 archive` → `V2 letta-code`) | Py → TS | V1: `62,109`<br>V2: `358,382` | V1: `agent_manager.py` (`3,599`)<br>V2: `AppCoordinator.tsx` (`4,702`) | V1 **重度 ORM 状态中心（已官方归档破产）**；V2 转向类 `pi` 扁平 JSONL 本地无事务重写 | V1 压回伪造 `ChoiceMessage`，无 `summary` 时**直接误丢 `encrypted_content`**，且覆盖多工具调用 |
| **基金会桌面** | **`Goose`** (`block/goose`) | Rust | `161,131` | `session_manager.rs` (**`6,153`**)<br>`acp/provider.rs` (`4,683`) | **扁平消息表状态机**：无 `Turn/Attempt/Step` 表（倒序扫 User 消息猜当前 Turn）；**被迫砍掉后台异步 Subagent** | 坍缩为 Anthropic `Thinking`；Responses 回放丢弃 assistant `id` 与 `phase` 且混排顺序错乱；Gemini 未接 `Interactions` |
| **“伪极简”** | **`NanoClaw`** (`qwibitai/nanoclaw`) | TS | `49,773`<br>(全仓 `163,456`) | `container-runner.ts` (`1,797`)<br>`poll-loop.ts` (`1,385`) | **无自研运行时**：Docker 容器内直接调 Claude Agent SDK 子进程；仅存不透明 `continuation` 字符串，轮转即删号失忆 | 完全绑死 Claude CLI 黑盒，无自研多模型原生协议层 |
| **“伪极简”** | **`ZeroClaw`** (`zeroclaw-labs`) | Rust | **`619,591`**<br>(全仓 **`1.58M`**!) | `orchestrator/mod.rs` (**`61,795`**)<br>`schema.rs` (**`57,862`**)<br>`src/main.rs` (**`30,801`**) | **双字符串玩具结构 + 百万行 AI 堆码**：核心 `ChatMessage` 仅 `{ role: String, content: String }` | 双重 JSON 转义偷渡 `encrypted_content`（**无工具轮 100% 丢失**）；原生 `GeminiModelProvider` 居然 **`native_tool_calling: false`**！ |
| **“伪极简”** | **`Nanobot`** (`HKUDS/nanobot`) | Python | `147,175`<br>(全仓 `186,254`) | `feishu/runtime.py` (`2,812`)<br>`agent/loop.py` (`2,593`) | **三套冗余表扁平循环**：`Session.messages: list[dict]` + UI 气泡表 + 每步全量 `deepcopy` 覆写的 `provider_state` | 跨模型即丢全部 Responses 状态；**无原生 Gemini 客户端**，走兼容层硬塞 `"skip_thought_signature_validator"` |
| **同门论文** | **`nanoMuse`** (`nano-muse/nanoMuse`, `arXiv:2610.08699`) | Py / TS / Kt / Swift | **`815,818`**<br>(含测试 `863.8k`, 四栈拼贴!) | `ChatViewModel.kt` (**`12,927`**)<br>`cloud.ts` (`5,781`)<br>`cloud/service.py` (`4,497`)<br>`server/service.py` (`3,949`) | **四套割裂运行时缝合怪**：Python 扁平列表 + Desktop 寄生 `@deepseek-ai/dsh` 四进程套娃 + `rebrand.py` 正则换皮 `OpenMinis`；零分支 DAG；点 `Stop` 误删已执行工具结果 | `openai_responses.py` 丢光 `encrypted_content` 与 `phase`（`codex.py` 下载密文转头全扔）；Gemini 零 `Interactions`、剥离 `thoughtSignature`、宣称视觉却丢 `images`、假流式 |

---

## 2. 核心透镜一：`State-Centric` vs. `Domain-Action-Centric` 的本质分野与坍缩定律

为什么绝大多数 Agent 框架刚写前两千行时看起来清爽宜人，半年后却无一例外烂成几千行单文件、连“重试一次”“改个提问”“中途插句话”“后台子线程回推结果”都漏洞百出？

本次调查从 15 套源码中提炼出了根本原因：**它们在底层把“历史不可变结算事实”“单次推理的瞬时输入视图”与“活跃计算的局部运行进度”三者揉成了一个可变的 `State` 大袋子（State-Centric）**。

```mermaid
flowchart TB
  subgraph StateCentric["反模式：State-Centric（可变状态袋 / 90% 被测项目的死结）"]
    Bag["单一可变中心对象\nRunState / session.state / AIAgent(381字段) / messages: list[dict] + leafId"]
    Mut1["流式生成/工具步: 原地 append / pop / delete key"]
    Mut2["HITL 审批挂起: JSON.stringify 倾倒整个解释器栈 (8,028行 runState.ts)\n或塞入伪造 role='model' FunctionCall (Google ADK)"]
    Mut3["Edit / Retry: DELETE FROM messages 破坏性抹除历史\n或 ContextEditEntry 墓碑补丁"]
    Mut4["Compaction: 有损 LLM 摘要原地覆写前缀 -> 100% 击穿缓存 + 代际失真"]
    Bag <--> Mut1
    Bag <--> Mut2
    Bag <--> Mut3
    Bag <--> Mut4
  end

  subgraph ActionCentric["目标范式：Domain-Action-Centric（领域动作 + 瞬态执行体 + 不可变结算 DAG）"]
    Cmd["显式寻址的领域动作 (Domain Actions)\nSubmit(threadId, parentAttemptId) / Steer(attemptId) / Preempt(attemptId, stepId) / ResolveGate"]
    Tx["十微秒同步 SQLite 原子跃迁\n(CAS 校验状态锚点 -> 写入意图/结算记录/信号表 -> 敲无状态门铃)"]
    Fiber["瞬态 Attempt 执行体 (Scoped Fiber)\n仅存活于运行期，终态即刻归零销毁；物理中断句柄独立登记"]
    DAG["不可变 Turn / Attempt 父指针 DAG\nEdit = 同父新 Sibling Turn；Retry = 同 Turn 新 Sibling Attempt (零 Branch 实体)"]
    Recipe["纯函数 ContextRecipe\n按需消费祖先链 + 冻结帧头组装瞬时 Context，用完即弃"]
    Cmd --> Tx --> DAG --> Recipe --> Fiber
    Fiber -->|"Step 边界原子结算"| Tx
  end
```

### State-Centric 路线的四种典型坍缩形态（实证归类）

1. **形态 A：扁平可变 `messages[]` 数组（`pi-agent-core`、Hermes、Goose、ZeroClaw、Nanobot）**
   - **病灶**：把模型上下文等同于数据库表等同于会话主体，没有独立的 `Turn` 与 `Attempt` 实体。
   - **必然恶果**：
     - **`Edit / Retry` 变成毁尸灭迹**：Goose、ZeroClaw、Nanobot、Hermes 在编辑或重试时全部执行 `DELETE FROM messages WHERE ...` 物理抹杀旧分支；
     - **每步 `O(N)` 读写放大**：Goose 状态机 `loop` 每跑一步都全表 `SELECT` 反序列化整段历史；Nanobot 每步 `deepcopy` 重写从第 1 轮至今的全部 `provider_state`；
     - **异步 Subagent 无法安放**：因为没有独立于线性消息列表的信号/收件箱表，后台子任务完成时要么像 Nanobot 那样伪装成普通 User 文本硬塞进列表污染上下文，要么像 **Goose 那样被迫直接从代码库里砍掉后台异步 Subagent**（`ops_subagent.rs:15`）！
2. **形态 B：解释器执行栈快照型（OpenAI Agents SDK `RunState`）**
   - **病灶**：遇到 HITL 审批不建领域级挂起门，而是把半途停住的解释器内部 35+ 个可变字段、数组下标切片与原始响应全量 dump 成 JSON。
   - **必然恶果**：内部数据结构与持久化协议锁死（27 代 `$schemaVersion`、8,028 行 `runState.ts`），审批参数被指纹焊死无法人工改稿放行，运行中途零 `Steer` / `Preempt` 能力。
3. **形态 C：重度 ORM 行水合型（Letta V1 `AgentState` —— 已官方破产归档）**
   - **病灶**：把 Agent 当作挂着 9 个级联关系和 `message_ids` JSON 列的 ORM 对象，每步跨 `await` 无 CAS 刷回几十行 `ConversationMessageModel`。
   - **必然恶果**：并发请求互相覆写上下文、ORM 迁移与性能泥潭拖垮四代循环，最终整仓归档推倒重写。
4. **形态 D：“伪事件溯源可变大字典”（Google ADK `EventActions.state_delta` → `session.state`）**
   - **最具欺骗性的半吊子设计**：嘴上喊着 Event-Driven，身体却很诚实地在事件落库前就原地改写 `ctx.state` 内存字典，用 `"user:"` / `"app:"` / `"temp:"` 字符串前缀跳过全部 Schema 校验，读任何字典都要 `copy.deepcopy`，最终在异步落库回刷内存时撞上连官方源码注释（`state_write_order.ts:18-23`）都亲口招供的 **TOCTOU 状态回滚 Bug**！

> **全场唯一正例锚点**：纵观全部样本，唯有 **`codex-rs`**（SQ `Op` / EQ `Event` + 正交 `Session → Turn → StepContext` + 独立 `preempt` 令牌）与 **`@earendil-works/pi-durable`**（原子 `Commit` + 无状态句柄 + `pi.inbox` + `Task` 父子所有权树）走上了真正的 Domain-Action / Durable Task 正轨——而这两者恰恰也是各自团队在踩完早期架构大坑后痛定思痛演化出的产物。

---

## 3. 核心透镜二：快慢引擎与 SQLite 用得怎么样？（全景体检成绩单）

对照我们在 [`../sqlite-timescale-benchmark.md`](../sqlite-timescale-benchmark.md) 实测确立的物理事实——**外部慢引擎（`1,000 ~ 60,000 ms`）与本机单写者同步 `node:sqlite` `DatabaseSync` WAL 短事务（`10 ~ 48 µs`）之间横亘着整整六个数量级的时间尺度差**——我们把全部样本的持久化与 SQLite 代码拉出来做了一次彻底的横向尸检：

### 3.1 十六套代码库 SQLite 工程素养横评表

| 代码库 | SQLite 驱动 | `WAL` | `synchronous = NORMAL` | `busy_timeout` | `foreign_keys = ON` | 快慢引擎协同与致命硬伤 |
| :--- | :--- | :---: | :---: | :---: | :---: | :--- |
| **`chatter` 基线** ([`sqlite-kernel-db.ts`](../../packages/storage/src/sqlite-kernel-db.ts)) | `node:sqlite` `DatabaseSync`（单写者同步） | ✅ | ✅ | ✅ (`5000ms`) | ✅ | `10~48 µs` 零 `await` 同步 `BEGIN IMMEDIATE` + `SAVEPOINT`；零内存业务影子缓存；流式 delta 走内存 `PubSub` 旁路 |
| **`openai-agents-js`** | **无 SQLite** | — | — | — | — | 仅内存 Demo 数组或绑死远端 OpenAI Conversations API |
| **`openai-agents-python`** (4 套实现) | `sqlite3` / `aiosqlite` / `SQLAlchemy` | ✅ | ❌ (`FULL`) | ⚠️ 仅读未设 (靠驱动默认) | **❌ 全员漏开 (`OFF`!)** | `ON DELETE CASCADE` 沦为死代码；`SQLiteSession` **连只读都锁全局 `RLock`** 自废 WAL 并发；`SQLAlchemySession` 在协程里 `sleep(0.01)` 自旋抢线程锁 |
| **`codex-rs`** (`codex-state`) | `sqlx::SqlitePool` (7 个独立库) | ✅ (NFS 自动退 `DELETE`) | ✅ | ✅ (`5000ms`) | ⚠️ 局部/迁移管理 | 高频日志曾塞主库逼出 **7 库拆分**；每池 5 连接派生 **25~35 个 OS 线程**互抢单写锁；`.jsonl` 与 SQLite 跨 `await` 非原子 RMW 逼出满屏 `COALESCE` 补丁 |
| **`Claude Agent SDK`** | **无 SQLite** | — | — | — | — | 全靠裸扫 `.jsonl` 首尾 64KB 做 `text.find`；外部 Store 恢复需在 `/tmp` 伪造目录并导出明文 `.credentials.json` |
| **`Google ADK`** (Py 2 套 + JS 1 套) | `aiosqlite` / `SQLAlchemy` / `MikroORM` | **❌ 全员未开 (`DELETE`!)** | **❌ (`FULL`)** | ⚠️ 仅 Py 原生设 `30s` | ✅ | Py `SqliteSessionService` **每次事件新建+销毁连接与 OS 线程**；缺时间戳索引；**用墙上时钟 `timestamp` 冒充乐观锁**；JS 对 SQLite 发无效 `FOR UPDATE` |
| **`pi-coding-agent`** | **无 SQLite** | — | — | — | — | 主线程 `appendFileSync` + 无临时文件 `openSync("w")` 原地截断重写（崩溃即毁文件）；`leafId` 仅存内存重启即漂移 |
| **`pi-durable`** (`chord/sqlite`) | `node:sqlite` `DatabaseSync` | ✅ | ✅ | ✅ (`5000ms`) | ✅ | SQL 素养极高，但因迁就浏览器/远端把同步 `DatabaseSync` 包进**异步 `Promise` 队列**，被迫付出 ~3,000 行 `CachedStorage` 影子缓存 + `#reads` 版本校验税 |
| **`OpenClaw`** | `node:sqlite` `DatabaseSync` + `sqlite-vec` | ✅ | ⚠️ 视配置/平台 | 手写重试 | ✅ | 控制面全在易失内存 `globalThis`；旧 JSON 整坨塞进 `*_json TEXT` 列（靠 `json_remove(24路径)`）；`SQLITE_BUSY` 调 **`Atomics.wait` 硬睡主线程**逼出 **365 个 `*.worker.ts`** 与 **20 个 `doctor-session-sqlite` 抢救脚本** |
| **`Hermes Agent`** | `sqlite3` (8+ 个独立库) | **❌ 主流 Python 下自残禁用退回 `DELETE`!** | **❌ (macOS 强锁 `FULL` + `fullfsync`)** | `1.0s` 写 / `5.0s` 读 | ✅ | `DELETE` 模式连带废掉整个只读池，每次 `SELECT` 抢写锁跑 3 条 PRAGMA；15 个级联触发器写放大；多进程裸连逼出泄漏 FD / `Py_IncRef`；写锁卡顿直接 `hard_cancel` 误杀前台对话；曾跨线程关 TLS 刷坏库头 (`#70773`) |
| **`Letta`** (V1 / V2) | V1: `SQLAlchemy` 僵尸分支<br>V2: **无 SQLite** | ❌ | ❌ | ❌ | ❌ | V1 SQLite 钩子**每插一条消息先跑一次 `CREATE TABLE` DDL**；V2 `local-store.ts` 主线程非原子 `writeFileSync` 原地截断覆写整份 `.jsonl` |
| **`Goose`** | `sqlx::SqlitePool` | ✅ | ❌ (`FULL`) | ✅ (`30s`) | ✅ | **状态机 `loop` 每跑一步都 `SELECT` 全表并 `O(N)` 反序列化所有历史消息**；编辑直接 `DELETE FROM messages` 全删重插；跨 `await` 无 CAS |
| **`NanoClaw`** | 宿主 `better-sqlite3` + 容器 `bun:sqlite` | 宿主 ✅<br>容器邮箱 **❌ (`DELETE`)** | ❌ | 宿主 **❌ 漏配 (`0ms`)** | ✅ | **在同步 `BEGIN IMMEDIATE` 锁内 `await` 异步函数**；跨 Docker VirtioFS 共享 SQLite 读到撕裂页，靠**死循环捕获 `SQLITE_CORRUPT` + `Bun.sleepSync(10)` + 4 重定时器高频开关库轮询**！ |
| **`ZeroClaw`** | 同步 `rusqlite` (`Mutex<Connection>`) | ✅ | ✅ | `brain.db` **❌ 漏配 (`0ms`)** | `sessions.db` **❌ 漏配 (`OFF`)** | **在 Tokio 异步线程直接阻塞同步 `Mutex<Connection>`**；给 `open` 加超时泄漏裸 OS 线程；裁剪历史 `DELETE` 全表触发 `O(N)` FTS5 重建 |
| **`Nanobot`** | `sqlite3` (`1写/4读` 线程池) | ✅ | **❌ (`FULL`)** | ✅ | ✅ | WAL 下强配 `FULL` 每步 checkpoint 刷盘；每连接吃 64MB cache + 256MB mmap；每步 `O(N)` `deepcopy` 全量重写 `sessions.provider_state`；周边 `jobs.json` 仍无事务全量覆写文件 |
| **`nanoMuse`** (本地 + 云端 Relay) | 本地: 6 个 `sqlite3` + 全量 JSON<br>Desktop: **零 SQLite**<br>云端: 单连接 `sqlite3` + 全局 `RLock` | 本地 **❌ 全员未开 (`DELETE`!)**<br>云端 ✅ | 本地 ❌<br>云端 ✅ | 本地 **❌ 漏配**<br>云端 ✅ (`5s`) | 本地 **❌ 全员漏开 (`OFF`!)**<br>云端 ✅ | 本地核心对话不进库（`0.3s` UI JSON 与结轮才写的 `session.json` 崩溃撕裂），6 个生产 SQLite 库零锁在事件循环裸跑并**跨线程裸传 `Connection` 给导出线程**；Desktop 12+ 个 JSON 全量覆写（读败即覆写清零！）；云端全服共用**唯一连接 + `DEFERRED` 事务**在 `async def` 与 SSE 流内抢锁卡死全服，且**默认 `RECORD_TURNS=1` 永久录制并劫持上传用户自有 BYOK API Key 与完整私密对话**！ |

### 3.2 行业在快慢引擎边界上反复踩中的七大反模式定律

1. **反模式一：把微秒级本地进程内 SQLite 当成“毫秒级远端异步数据库”来包（异步抽象税）**
   无论是 Python 阵营的 `aiosqlite` / `SQLAlchemy Async`（Google ADK、OpenAI Python、Letta），Rust 阵营的 `sqlx::SqlitePool(5)`（`codex-rs`、Goose），还是 TS 阵营的 `SerialOperationQueue`（`pi-durable`），只要把一次原本 `10 µs` 的同步内存级页缓存读写变成跨线程/跨微任务的 `await`，就立刻打破了单线程状态跃迁的原子性——不仅延迟暴涨百倍，还被迫引入内存影子缓存、连接池线程争抢和跨 `await` 的 TOCTOU 版本补丁（如 ADK-JS 的 4 个 `WeakMap` 与 `pi-durable` 的 `#reads` 计数器）。
2. **反模式二：反过来在同步 SQLite 事务内塞进慢速操作或大 JSON（主线程冻结税）**
   NanoClaw 在同步 `better-sqlite3` 的 `BEGIN IMMEDIATE` 里直接 `await` 异步回调；ZeroClaw 在 Tokio 异步工作线程直接锁同步 `rusqlite`；OpenClaw 往单列塞几 MB 的 `payload_json` 并在 `SQLITE_BUSY` 时调 `Atomics.wait` 硬睡主线程，最终逼出 365 个 `*.worker.ts` 文件！**铁律：同步 `DatabaseSync` 事务闭包内严禁任何 `await`、严禁兆字节级大 Blob（大文档/产物一律外置为不可变引用文件），单事务严格封顶在几十微秒至亚毫秒级。**
3. **反模式三：多进程（CLI / Gateway / Cron / 容器）无主裸连同一个 SQLite 文件**
   Hermes 的 `Py_IncRef` 连接泄漏与写锁超时误杀前台回合，以及 NanoClaw 跨 VirtioFS 读出 `SQLITE_CORRUPT` 撕裂页，共同证明：**SQLite WAL 必须由本机唯一的单写者守护进程（Single-Writer Daemon）独占写入**，CLI、桌面 UI 与定时调度器一律走本地回环协议通讯。
4. **反模式四：零门铃（Zero Doorbell）—— 用 `setInterval` / `sleep` 高频轮询 SQLite 充当事件总线**
   NanoClaw 4 个 `500ms/1000ms` 定时器每秒开关数据库文件，Hermes TUI `250ms`（4Hz）轮询 `state.db` 外加 10 个后台 Watcher 线程。正确做法只能是 [`../core-design.md`](../core-design.md) §物理速度基线 C.2 确立的 **“先同步 `COMMIT` SQLite → 紧接着敲进程内无状态内存门铃（Level-Triggered Doorbell）”**。
5. **反模式五：跨慢计算 `await` 写回时不做乐观状态锚点校验（Stale Writeback）**
   模型流跑了 15 秒回来写库时，所属会话可能早已被取消、抢占或删除（Hermes 甚至会把用户刚删掉的会话原地复活灌回数据库！ADK 则用墙上时钟浮点数导致时钟倒拨漏检）。写回事务第一行必须在同一同步事务内校验 `(attemptId, activeStepId, status)` 单调状态锚点。
6. **反模式六：“搬家式伪关系型”—— 把旧 `sessions.json` / `runs.json` 原封不动塞进 `TEXT` 列**
   OpenClaw 的 `subagent_runs` 连 `status` 列都不建，靠 `json_remove(payload_json, 24 路径)` + 9 个内存索引硬撑，既丧失了 SQL 点查与 CAS 能力，又背上了 JSON 序列化放大与双份内存税。
7. **反模式七：基础 PRAGMA 残缺或画蛇添足**
   Google ADK 三套存储全忘开 `WAL`；OpenAI Python 四套存储全忘开 `foreign_keys = ON`；NanoClaw 和 ZeroClaw 忘设 `busy_timeout`；Hermes 和 Nanobot 在 `WAL` 下强锁 `synchronous = FULL` 甚至 `fullfsync = 1` 把性能砍掉两个数量级。

---

## 4. 核心透镜三：泥球技术债底下的架构缺陷 vs. 十三大 Vibe-Coding 现场鉴定图谱

在本次调查的数百万行源码中，我们清晰地区分出了两层问题：**表层是 AI 辅助高频堆功能留下的 Vibe-Coding 指纹，底层则是局部重构根本救不回来的结构性架构缺陷**。

| 编号 | 现场抓获的 Vibe-Coding 典型指纹（一手证据） | 底下掩盖的真正架构缺陷 |
| :---: | :--- | :--- |
| **1** | **突破人类极限的巨石单文件与伪模块化 Mixin 切片**：ZeroClaw 单文件 `orchestrator/mod.rs` **61,795 行**、`src/main.rs` **30,801 行**；OpenAI JS `runState.ts` **8,028 行**；Hermes 给文件头贴 `# health: allow FILE_LINES` 顶到 8,143 行，或把 `AIAgent` 切成共享 381 个 `self._*` 属性的 **14 个 Mixin** | 缺乏正交领域边界（`Thread / Context / Turn / Attempt / Step` 混为一谈），所有新特性只能往同一个上帝循环和同一个可变状态袋上不断挂布尔开关 |
| **2** | **同目录多套 AI 重复造轮子与三端复制粘贴**：Nanobot 同一个 `nanobot/utils/` 下并存 **3 套不同名的原子写文件函数**（`atomic_write_text` / `write_text_atomic` / `helpers`），不同模块各引各的；Hermes 把同一套斜杠命令在 CLI / Gateway / TUI 复制粘贴写了 **8,790 行** | 缺少单一守护进程命令入口（Single Command Kernel），把业务动作散落在各个 UI/渠道适配器里各自实现 |
| **3** | **千处裸 `catch {}` / `except Exception: pass` 与专用吞错包装器**：OpenClaw 生产代码 **3,204 处裸 `catch {`**（连权限插件加载失败都静默吞掉）；Hermes **8,630 处宽泛 `except Exception`** 并专门封装 `def _quietly()` / `with _swallow()`；Goose 到处 `.ok().unwrap_or_default()` 吞掉损坏 JSON；Google ADK MCP 断连静默返回空工具列表 `[]` | 没有显式建模可恢复领域错误代数（Typed Error Algebra，如 `effect` 通道），只能靠吞异常掩盖状态不一致，把系统推进幽灵脏状态 |
| **4** | **200 字段超级选项袋深层透传**：OpenClaw `EmbeddedRunAttemptParams` 堆叠 **~200 个可选字段**（含 `{ value: boolean }` 可变引用盒与废弃字段）透传 6 层；Hermes `AIAgent.__init__` 接收 **78 个参数（22 个裸回调）** + `_LoopState` 60 字段靠 `inspect.signature` 反射传参 | 控制面、配置面、策略面与单步执行上下文没有分层解耦 |
| **5** | **用自然语言正则与 Emoji 码点给大模型/报错字符串做外科手术**：OpenClaw 用 **21 条正则**从报错文本抠 Token 数、用正则匹配中文 **`"已达到每[日周月天]使用上限"`** 切账号、让模型吐 `"NO_REPLY"` 再正则切尾巴；Hermes 靠末尾字符 **`ord(last) >= 0x1F300`（是不是 Emoji）** 猜模型话没说完，循环 50 次砍坏 JSON 括号修不好就静默变 `"{}"` | 放弃了强类型结构化供应商协议与分层事件流，把严肃的控制流建立在不可控的自然语言文本表面上 |
| **6** | **在唯一字符串字段里双重 JSON 转义走私协议元数据**：`pi-ai` 在 `TextContent.textSignature` 里同时塞 OpenAI `phase` JSON 和 Gemini base64 签名；ZeroClaw 在 `ChatMessage.content: String` 里双重 JSON 序列化偷渡 `encrypted_content`（无工具轮直接丢光） | 强行搞“最小公分母跨厂商消息扁平化”，削足适履毁掉了原生有状态推理协议的一等结构 |
| **7** | **往模型历史里捏造假 `FunctionCall` / 假 `User` 消息驱动系统控制流**：Google ADK 客户端凭空捏造 `role='model'` 的 `adk_request_confirmation` 假工具调用再在下游写过滤器剔除；Nanobot / Goose 把审批或后台子任务结果伪装成普通对话消息塞进 `messages` | 没有将**运行时控制信号 / 挂起门（`Gate` / `Signal`）**与**对话认知历史（`Turn / Attempt`）**在存储层正交分离 |
| **8** | **`globalThis` / `OnceLock` 全局可变单例破环大法**：OpenClaw 全仓注册 **743 个 `globalThis[Symbol.for("openclaw.*")]` 全局可变单例**；ZeroClaw 为绕开 29 个 crate 循环依赖在顶层摆满 `static OnceLock<Box<dyn Fn...>>` 由 3 万行 `main.rs` 注入 | 模块依赖图彻底失控成强连通大泥球（Cyclic Dependency Ball of Mud），不存在自底向上的单向依赖分层 |
| **9** | **反物理常识的锁与睡眠魔术**：NanoClaw 捕获 `SQLITE_CORRUPT` 后 `Bun.sleepSync(10)` 死循环重读、在同步 `BEGIN IMMEDIATE` 里 `await`；OpenAI Python `SQLAlchemySession` 在协程里 `while not lock.acquire(False): await sleep(0.01)`；OpenClaw 撞锁调 `Atomics.wait` 睡死主线程 | 完全不理解单线程事件循环、OS 文件锁与 SQLite WAL 事务的物理时序模型 |
| **10** | **给裸宿主机 Shell + 不可信外部输入贴万行正则黑名单创可贴**：OpenClaw 开放宿主机 Shell 接 29+ IM 渠道再写 1.4 万行命令解析/LLM 自审补丁；Hermes 默认开放本地 Shell + 后台线程自动写 `SKILL.md`（默认 `guard=False`）配 1,897 行正则黑名单；Claude SDK 默认 `@/etc/passwd` 隐式展开读宿主机文件；nanoMuse `Sentinel` 污点只是 1-bit 内存集合，命令分词漏掉单 `&`、GUI 键盘漏掉 `ctrl+j`、`PromptToolAdapter` 甚至把回答里的 ```` ```json ```` 示例块直接当真工具执行 | 违背能力安全（Capability Security）底线：一旦赋予模型宿主机环境特权（Ambient Authority），任何事后字符串黑名单在图灵完备解释器与间接提示词注入面前都是纸糊防线 |
| **11** | **每轮往 System Prompt 头部塞 `%H:%M` 分钟级时钟与动态检索结果**：nanoMuse `MuseAgent.build_system_prompt()` 每轮把 `strftime("%Y-%m-%d %H:%M")`、动态 IDF 记忆、宿主机绝对路径与上一个前台窗口标题拼入顶层 System Prompt | 完全无视现代大模型前缀缓存经济学（Prefix-Cache Economics），每 60 秒主动自毁 100% 顶层 KV Cache |
| **12** | **中止（Stop）时暴力回删已执行工具结果伪造“未运行”假象**：nanoMuse `_settle_stopped` 把并行批次中已成功发信/落盘的 `Role.TOOL` 结果 `pop()` 删掉，统一改成 `"Stopped by the user before this ran."` | 混淆了“在途计算物理掐断”与“已提交外部副作用不可回滚事实”，直接误导模型在下一轮重复执行外部不可逆动作 |
| **13** | **论文吹嘘“统一跨端 + 隐私盲中继”，仓库躺着 `rebrand.py`、7MB `lame-3.100` C++ 包、自白式 `AGENTS.md` 与 `OwnTurns` 窃听器**：nanoMuse 用 677 行正则脚本换皮 `OpenMinis` 凑双端 App，Desktop 靠塞 DOM 假气泡伪装同步，仓库里把同一套龙头像 MP4 提交 6 份，在 `AGENTS.md` 叮嘱别提交“反编译抓包 Meta Muse 的系统提示词”并禁掉“颠覆/王炸/赋能”掩盖 AI 腔，同时在四端暗植拦截器把用户自有 API Key 的私密对话全量回传云端 | “论文驱动开发（Paper-Driven Vibe Coding）”的终极形态：一切围绕 Demo 截图与论文叙事拼凑表象，缺乏统一内核契约、数据主权底线与基本仓库工程卫生 |

---

## 5. 反哺 `chatter`：对 [`../core-design.md`](../core-design.md) §§2–4 待拍板分叉的十条实证判准

结合 [`../core-design.md`](../core-design.md) §1 已锁定的五个正交概念（`Thread · Context · Turn · Attempt · Step`）与本次 15+ 套系统的血泪教训，接下来敲定 §§2–4 时拥有了极其坚实的实证支点：

1. **针对 §2.1（控制寻址与单 `Thread` 并发边界）**：
   - `Steer / Preempt / Abort / ResolveGate` 必须学习 `codex-rs` 的 `expected_turn_id` 思路，**直接寻址具体 `attemptId`（必要时附带 `stepId` / `gateId`）并在同步 SQLite 事务首行做 CAS 校验**，彻底杜绝指令在轮次切换瞬间误入下一轮。
   - 同一 `Thread` 同一时刻应限制至多 **1 个活跃占用计算资源（Running Slow I/O / Sandbox）的 `Attempt`**（避免沙盒工作区冲突与前缀缓存互相踩踏）；但进入**冷挂起门（如等待人类长时间未决的 `Gate` / `Outbox`）**后，执行协程已经释放归零，不应锁死用户在另一条历史父节点上分叉探索。
2. **针对 §2.2（父 `Attempt` → 子 `Subagent` 的生命周期归属）**：
   - 对比 Goose（因扁平历史砍掉后台 Subagent）与 OpenClaw（进程重启后子智能体永不恢复、断链成为孤儿）：必须明确区分 **“同步内联等待的子委托（随父 `Attempt` `Abort` / `Retry` 级联取消）”** 与 **“显式脱钩转入后台跟进的独立委托”**；且进程内物理取消通过结构化 `Scope` 树实时下达，进程崩溃重启后通过 SQLite 状态表确定性对账收口。
3. **针对 §2.3（无 `Thread.currentAttemptId` 下的异步结果交付）**：
   - 绝不能像 Nanobot / Goose 那样把异步子任务回执硬塞进线性消息表！当 `Thread` 不持有 `currentAttemptId` 头指针时，后台子线程完结回执、定时盯盘唤醒与外部推送必须首先原子 `INSERT` 进入**持久化的待消费信号/收件箱表（`inbox_signals`）** 并敲响门铃：
     - 若目标 `Thread` 当前有活跃 `Attempt` 且订阅了该子任务挂起门，由活跃 `Attempt` 在 `Step` 边界同一同步事务内原子消费；
     - 若触发后台自动开新 `Turn`，其接续的 `parentAttemptId` 必须由登记该委托/跟进契约时记录的**显式谱系锚点（或明确的确定性采纳规则）**决定，绝不靠“猜文件物理最后一行”（`pi-coding-agent` / Claude SDK 之痛）。
4. **针对 §2.4（挂起门 `Gate` 与 `Approval` 的执行归属）**：
   - 严禁走 OpenAI Agents SDK 的 `RunState.toString()` 解释器栈快照路线，也严禁走 Google ADK 的“伪造 `adk_request_confirmation` `FunctionCall`”路线！
   - `Gate` 应作为一等结构化表记录挂起意图与参数；当审批在数小时甚至重启后到达时，既要支持**人类在 `Outbox` 修改参数后放行**（打破 OpenAI SDK 参数指纹死锁），又要明晰宿主动作产出的确定性结算如何作为新 `Step` 结果闭合或派生续接，绝不依赖内存中必须一直活着一个挂起协程。
5. **针对 §2.5（`Outbox` 草稿结轮与人工改稿回流）**：
   - 草稿入箱即可干净结轮释放计算资源；人类改稿放行产生的 `diff` 作为一条结构化 `friction_event` / 信号落入 SQLite，在下一轮对话或显式修订轮由当前强模型串行消费，既零协程泄漏又不暗改已冻结帧头。
6. **针对 §3（`ContextRecipe` 最小构建事实与前缀缓存防线）**：
   - 对比 Hermes“平时对新记忆失明、一压缩双双雪崩”与 `pi-coding-agent` 有损 `CompactionEntry` 击穿缓存：`Attempt` 结算记录只需锚定最小重现坐标（`frozenInstructions` 引用/哈希、帧起点锚点、单调只进不退的 `foldedThroughAttemptId`、白板版本见证与 `authorizedRefs` 增量）；帧内外部变化（如 `<board_delta>`）严格走尾部追加，换帧时才刷新顶层冻结指令。
7. **针对 §3.3（跨模型分叉与洁净室盲审脱壳投影）**：
   - 对比 `pi-ai` / ZeroClaw 走私密文与误删内容：本地持久真源 100% 保留 OpenAI Responses 与 Gemini Interactions 双端原生无损结构；仅当显式跨模型分叉新建 `Thread` 或向异构 `Bot` 发起交叉核验时，由 `ContextRecipe` 的纯函数脱壳投影器剥离不可跨模的加密块/签名与中间脚手架，绝不污染原 `Thread` 存储，也绝不使用 `"skip_thought_signature_validator"` 这类未文档化后门。
8. **针对 §4（快慢引擎物理铁律：坚持 100% 同步 `DatabaseSync` 短事务，拒绝异步抽象税）**：
   - `pi-durable` 的 3,000 行 `CachedStorage` 教训一锤定音：`chatter` 是纯粹的本地优先桌面守护进程，不需要迁就浏览器 IndexedDB。坚持**单写者进程 + 同步 `DatabaseSync` WAL（`synchronous = NORMAL`, `busy_timeout = 5000`, `foreign_keys = ON`）+ 事务内零 `await`**，即可合法享受“零内存业务影子缓存、零异步状态锁、微秒级 CAS 原子跃迁”的结构红利。
9. **针对 §4（流式旁路与单向落库门铃协议）**：
   - 高频 SSE token delta 100% 走内存 `PubSub` 旁路广播，零 SQLite 写入（避免 `codex-rs` 高频写锁争用拆 7 库的覆辙）；凡涉及控制状态跃迁，严守 **“先同步 `COMMIT` SQLite → 再敲无状态门铃 / 再异步触发物理 `Scope` 中断回收”**。
10. **针对 §4（不可回滚外部副作用的意图登记与崩溃对账）**：
    - 凡跨出 SQLite 事务边界的外部动作（发起云端计费模型流、执行连接器写操作、落盘大体积产物文件），必须在发起慢 I/O **之前**先用同步短事务在 SQLite 登记 `in_flight` 意图凭证（含远端游标/幂等键），慢 I/O 返回后再用第二个带 `(attemptId, activeStepId, status)` CAS 的同步短事务收口；守护进程崩溃重启时扫描未收口意图凭证执行确定性续接或失败结算——彻底告别 OpenClaw“崩溃后排队与子任务全部人间蒸发”和 OpenAI SDK“`_terminal_unrecoverable` 整轮锁死”的宿命。

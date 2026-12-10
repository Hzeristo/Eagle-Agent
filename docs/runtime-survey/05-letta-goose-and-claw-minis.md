# 第五卷：状态机与“反泥球”阵营深度解剖 —— Letta（V1 归档破产与 V2 重写）、Goose 与三大“伪极简” Claw（NanoClaw / ZeroClaw / Nanobot）

> 所属专题：[御三家 SDK 与开源 Personal Agent 底层实现大调查](./README.md)  
> 审计源码快照（2026-12）：
> - `letta-ai/letta`（`main` 墓碑分支 + `archive` 归档分支 `62,109 LOC` Python）与 `letta-ai/letta-code`（非测试生产 TS/TSX **`358,382 LOC`**）
> - `block/goose`（`crates/goose` 非测试生产 Rust **`161,131 LOC`** / 全 `crates/` **`191,305 LOC`**）
> - `qwibitai/nanoclaw`（全仓 TS **`163,456 LOC`**；核心宿主机 `src/` + 容器 `container/` 非测试 **`49,773 LOC`**）
> - `zeroclaw-labs/zeroclaw`（全仓 `.rs` 高达 **`1,582,900 LOC`**！非测试纯生产 Rust **`619,591 LOC`** + 内联测试 **`963,309 LOC`**）
> - `HKUDS/nanobot`（全仓 Python **`186,254 LOC`**；非测试生产 Python **`147,175 LOC`**）

---

## 0. 这一组样本揭示的两条残酷行业真相

本卷把**老牌有状态记忆智能体（Letta）**、**基金会级 Rust 桌面/MCP 智能体（Goose）**以及 **2026 年在 GitHub 掀起狂潮的三大“反 OpenClaw 极简主义替代品”（NanoClaw、ZeroClaw、Nanobot）**放在一起审计，揭开了两条极具讽刺意味的行业真相：

1. **重度 ORM 状态中心路线（ORM State-Centric）已经由其鼻祖亲自宣告破产**：作为“OS 级有状态 Agent”旗手的 Letta（原 MemGPT），在叠了四代 Python `LettaAgent` 循环后，正式清空了 `letta-ai/letta` 主分支，留下 38 行墓碑 `README.md` 将整套 SQLAlchemy ORM V1 Server 打入 `archive` 冷宫，全面转向 TypeScript 重写的 `letta-code`——结果又矫枉过正，在本地存储层彻底扔掉 SQLite，退回到主线程非原子 `writeFileSync` 全量覆写 `.jsonl` 的另一个极端。
2. **“极简主义重写（Minimalist Claw）”在没有清晰领域代数与硬性模块边界的情况下，面对多渠道需求与 AI Vibe-Coding 辅助，短短数月全部反噬成了新一代超级泥球**：
   - 号称“500～700 行可审计 TS”的 **NanoClaw** 膨胀到了 **16.3 万行**（且根本没有自研 Agent 内核，只是在 Docker 里套壳跑 Claude Agent SDK 子进程，用 4 个定时器隔着 VirtioFS 轮询损坏的 SQLite 页！）；
   - 号称“~4,000 行极简 Python”的 **Nanobot** 膨胀了 **46 倍**至 **18.6 万行**（同一个 `utils/` 目录下躺着 3 套 AI 在不同会话重复生成的原子写文件函数）；
   - 最震撼的是号称“轻量极简 Rust 单二进制”的 **ZeroClaw**：实测全仓 `.rs` 代码高达 **158.3 万行**，**单个 `orchestrator/mod.rs` 文件 61,795 行、单个 `src/main.rs` 30,801 行**，创造了本次大调查中最夸张的 AI Vibe-Coding 失控纪录！

---

## 1. Letta 双代盛衰记：从 ORM 状态泥潭破产到无事务文件覆写

### 1.1 V1 (`letta-archive`) 死因尸检：当 `Agent` 变成一行挂着 9 条级联关系的 ORM 巨兽
在 `letta-ai/letta` 的 `AGENTS.md:3-7` 中，官方立下了醒目的墓志铭：
```markdown
## Stop: do not use this repository as a working Letta implementation
`main` is intentionally a small landing page. The retired Letta V1 server source is preserved on the `archive` branch for historical reference only.
```
检视 `letta-archive/letta/` 源码，其架构死结一目了然：

1. **单行巨型 ORM 水合与裸 JSON `message_ids` 数组（`letta/orm/agent.py:45-203`）**：
   `class Agent(SqlalchemyBase)` 通过 **9 个 `lazy="selectin"` 关系**级联加载工具、核心记忆块、数据源、环境变量等子表；而决定当前上下文窗口看到哪些消息的核心状态，竟然直接存在 `agents` 表的一列裸 JSON 数组里（连作者自己都在 `L69-71` 留下了绝望的 `TODO`）：
   ```python
   # TODO: This should be a separate mapping table
   # This is dangerously flexible with the JSON type
   message_ids: Mapped[Optional[List[str]]] = mapped_column(JSON, nullable=True)
   ```
2. **每步 `O(N)` 全表 ORM 更新与跨 `await` Stale Writeback（`letta_agent_v3.py:758-817`）**：
   在漫长的 LLM 流与工具执行 `await` 期间不持有任何 CAS 版本号；每步结束执行 `_checkpoint_messages` 时：
   - 默认模式直接 `agent.message_ids = message_ids` 无锁覆盖整列 JSON（并发请求直接互相抹杀上下文）；
   - 会话模式（`conversation_manager.py:752-798`）**每跑一步都把该会话自创建以来的全部 `ConversationMessageModel` 行 `SELECT` 出来（包含早已滑出窗口的旧消息）**，在 Python `for` 循环里逐行改 `in_context` 布尔位与 `position` 序号并发起 `O(N)` 次 `UPDATE`！
3. **令人窒息的 SQLite 僵尸代码：每插一条消息先跑一次 `CREATE TABLE` DDL！**
   `letta/server/db.py:21, 58` 后期其实已经硬编码绑死 `postgresql+asyncpg://`，但代码库残留的 SQLite 分支（无 WAL、无 `busy_timeout`）在 `letta/orm/message.py:139-265` 的 SQLAlchemy `before_insert` 同步事件钩子里写着：
   ```python
   @event.listens_for(Message, "before_insert")
   def set_sequence_id_for_sqlite(mapper, connection, target):
       if settings.database_engine is DatabaseChoice.SQLITE:
           connection.execute(text("CREATE TABLE IF NOT EXISTS message_sequence (id INTEGER PRIMARY KEY, next_val INTEGER NOT NULL DEFAULT 1)"))
           connection.execute(text("INSERT OR IGNORE INTO message_sequence (id, next_val) SELECT 1, COALESCE(MAX(sequence_id), 0) + 1 FROM messages"))
           result = connection.execute(text("UPDATE message_sequence SET next_val = next_val + 1 WHERE id = 1 RETURNING next_val - 1"))
   ```
   而 `letta/orm/sqlite_functions.py:158-160` 里加载 `sqlite_vec` 的代码已被注释掉，下一行却照常打印 `"sqlite-vec extension successfully loaded"`！
4. **拍扁 Responses API 导致无 `summary` 时误丢 `encrypted_content`（`llm_api/openai_client.py:908-939`）**：
   虽然请求带了 `include=["reasoning.encrypted_content"]`，但在把响应强行塞回伪造的 Chat Completions `ChoiceMessage` 时写出了致命的一行：
   ```python
   reasoning_content_signature = reasoning_content_signature if reasoning_summary_parts else None
   ```
   只要推理模型当步未输出明文 `summary`（在高频工具步中极为常见），**拿到的 `encrypted_content` 当场被置为 `None` 丢弃**！同时 `L912` `tool_calls = [ToolCall(...)]` 每次赋值覆盖而非 `append`，连并发多工具调用都会丢！
5. **四代循环同堂腐烂**：归档前夕，仓库里同时躺着 `agent.py`（1,758 行）、`letta_agent.py`（1,983 行）、`letta_agent_v2.py`（1,487 行）、`letta_agent_v3.py`（2,134 行）和 `agent_manager.py`（3,599 行），取消靠每步开头查库轮询 `run_id` 状态，最终不堪重负推倒重来。

### 1.2 V2 (`letta-code`) 的矫枉过正：35.8 万行 TS 与主线程裸 `writeFileSync`
重写后的 `letta-code`（非测试 TS/TSX **358,382 行**，单文件 `AppCoordinator.tsx` 4,702 行、`headless.ts` 4,367 行、`use-submit-handler.ts` 3,606 行）转向了类 `pi-ai` 的 JSONL 转录模型（`local-store.ts:2809` 明标 `migratedFrom: "versioned-pi-ai-message-jsonl"`）。
但在 `src/backend/local/local-store.ts`（**3,164 行**，`L2732-2872`）中，它**彻底抛弃了 SQLite**，每次保存状态直接在主线程同步调用 `writeFileSync(..., "conversation.json")`；且只要会话已在内存加载且非纯追加，就直接执行 `writeFileSync(messagesPath, jsonl(entries))`——**既无临时文件原子 `rename`、也无 `fsync`，在主线程原地截断重写整份 `.jsonl`**，并为此在同文件里堆了上千行 `repairSyntheticLocalMessageTimestamps`、`overlayResidentLocalMessageTail` 等缝补逻辑。

---

## 2. Goose（Block / Linux Foundation）：每步 `O(N)` 全表反序列化与被迫砍掉的后台 Subagent

`goose`（`crates/goose` 16.1 万行生产 Rust）工程规范度明显高于草根项目，但它依然深陷**“只有扁平线性 `messages` 表，缺失 `Turn / Attempt / Step` 领域实体”**的架构泥潭：

1. **没有 `Turn / Attempt / Step` 表，靠倒序扫数组盲猜当前 Turn（`tool_confirmation.rs:84-95`）**：
   6,153 行的超级上帝文件 `crates/goose/src/session/session_manager.rs` 里只有 `sessions` 和线性自增 `messages` 表（且 `sessions.working_dir` 直接持久化宿主机绝对路径）。为了判断哪些消息属于当前正在跑的这一轮，代码只能在内存 `Vec<Message>` 上倒序寻找最后一条可见 User 消息：
   ```rust
   fn active_turn_messages(conversation: &Conversation) -> &[Message] {
       let messages = conversation.messages();
       messages.iter().rposition(|message| {
           message.role == rmcp::model::Role::User
               && message.is_user_visible()
               && !message.is_tool_response()
       }).map(|start| &messages[start..]).unwrap_or(messages)
   }
   ```
2. **快慢引擎灾难：状态机 `loop` 每跑一步都 `SELECT` 全表并 `O(N)` 反序列化全部历史消息！**
   看 `crates/goose/src/agents/state_machine/session.rs:52-56, 293-311`：
   ```rust
   loop {
       let session = runtime.load(session_id).await?; // 每次循环调 get_session(session_id, true)!
       let mut result = machine.step(&session, emit).await?;
       // ...
       machine.apply(&runtime, &session, &mut result.effects, emit).await?;
       if result.status != RunStatus::Continuing { break; }
   }
   ```
   单轮任务里不管是跑工具步、推理步还是钩子步，**每迭代一次 `loop`，都要跑一遍 `SELECT ... FROM messages WHERE session_id = ?` 把该会话自诞生以来的所有 `N` 条消息（包括早已压缩隐藏的旧消息）全量查出来逐条 `serde_json::from_str`**！而在保存压缩结果 `save_compacted_conversation`（`session_manager.rs:2317-2370`）时，又在 `BEGIN IMMEDIATE` 写锁内跑 Rust `for` 循环发起 `N` 次 `SELECT` + `N` 次 `UPDATE`；一旦遇到编辑或替换（`ReplaceConversation`），更是直接 **`DELETE FROM messages WHERE session_id = ?` 全删重插**！
3. **因为扁平线性消息流接不住异步结果，官方被迫直接砍掉了后台异步 Subagent！**
   `crates/goose/src/agents/state_machine/ops_subagent.rs:15-17` 留下了极具架构警示价值的注释证词：
   ```rust
   // Predates background subagents' removal and lives on in session histories, where older
   // histories still hold background delegations marked `false`.
   pub(crate) const DELEGATED_META_KEY: &str = "foreground_subagent";
   ```
   这直接印证了 [`../core-design.md`](../core-design.md) §2.2–§2.3 的核心关切：如果没有将持久化收件箱/信号表与线性消息列表解耦，后台异步 Subagent 的完成回推在并发与生命周期上根本无法自洽，最终只能像 Goose 一样忍痛自断一臂退回同步阻塞父回合！
4. **其他工程瑕疵**：
   - `sqlx::SqlitePool` 开启了 `WAL`、`foreign_keys` 与 `30s busy_timeout`，但漏设 `synchronous = NORMAL`，且默认开 5 个连接争抢单写文件；
   - `persist_tool_confirmation_decision`（`tool_confirmation.rs:145-184`）先在事务外读全量会话检查审批状态，跨 `await` 后再开新事务写审批结果，存在无 CAS 的 TOCTOU 竞态；
   - `session_manager.rs:954-1031, 2208-2210` 大量使用 `.ok()` 与 `.unwrap_or_default()` 静默把损坏的数据库 JSON 列重置为空默认值；
   - `providers/chatgpt_codex.rs:325, 350-352` 回放 OpenAI Responses 时直接丢弃 assistant `id` 与 `phase`，且文本与思考混排时因未先 `flush_text` 会把块顺序搞反。

---

## 3. 三大“反 OpenClaw 极简主义”项目的祛魅与 Vibe-Coding 现形记

### 3.1 `NanoClaw`：无自研内核、同步 `BEGIN IMMEDIATE` 内 `await` 与跨 VirtioFS 硬扛 `SQLITE_CORRUPT`

NanoClaw 最初凭“几百行可审计 TS + 每群组独立容器隔离”走红，如今已膨胀至 **163,456 行 TS**（核心非测试代码近 5 万行），源码拆解揭示了它的真实底色：

1. **根本没有自研 Agent Runtime**：
   容器内 `container/agent-runner/src/providers/claude.ts:1` 唯一内置的引擎就是直接 `import { query as sdkQuery } from '@anthropic-ai/claude-agent-sdk'` 拉起 Claude Code CLI 子进程！NanoClaw 自己完全不建模 `Context / Turn / Attempt / Step`，只在 `outbound.db` 存一个不透明的 `continuation: string | undefined` 会话 ID。一旦 `.jsonl` 变大触发轮转（`poll-loop.ts:107-112`），直接 `clearContinuation()` **清空失忆从零重开**；遇到匹配 `STALE_SESSION_RE` 的报错（`poll-loop.ts:288-308`），不仅删会话，还直接 `markCompleted` 把用户的报错消息吞掉不重投（日志明写：`Errored batch will be acked completed — no redelivery`）！
2. **反模式奇观一：在同步 `better-sqlite3` 的 `BEGIN IMMEDIATE` 写锁内 `await` 异步 Promise！**
   看宿主机 `src/db/drivers/sqlite.ts:80-132`（同时 `src/db/compose.ts:17-20` 还漏配了 `busy_timeout`！）：
   ```ts
   this.raw.exec('BEGIN IMMEDIATE');
   began = true;
   const result = await this.scopes.run(scope, () =>
     withTransactionWatchdog(fn, this.transactionWatchdogMs),
   );
   // ...
   this.raw.exec('COMMIT');
   ```
   在单连接同步 `better-sqlite3` 上执行 `BEGIN IMMEDIATE` 锁死数据库后，竟然去 `await` 任意异步回调 `fn()`！导致进程内所有其他读请求只能在 `access()` 里 `while (this.activeTransaction) await this.activeTransaction;` 自旋干等，甚至不得不发明 `withTransactionWatchdog` 超时强行掐断挂死的异步事务！外加 `src/state-sqlite.ts:55-68` **每次 `get()` 读一个 KV 键之前都要先跑 3 条 `DELETE` 写语句清过期数据**！
3. **反模式奇观二：跨 Docker VirtioFS 共享 SQLite 导致撕裂读，靠死循环捕获 `SQLITE_CORRUPT` + 4 重定时器轮询硬撑！**
   宿主机（`better-sqlite3`）与容器（`bun:sqlite`）通过 Docker Desktop VirtioFS 共享挂载 `inbound.db` 与 `outbound.db`。因为 VirtioFS 根本不跨宿主机/VM 传递 POSIX 文件锁与 `mmap` 一致性，WAL 直接不可用被迫退回 `DELETE` 模式，且容器随时会读到宿主机写到一半的**撕裂损坏页（Torn Page）**！作者没有改成 Socket/RPC 通信，反而写出了 `container/agent-runner/src/mailbox/sqlite/connection.ts:15-64` 这段惊世骇俗的代码：
   ```ts
   const MID_WRITE_ERRORS = new Set(['SQLITE_READONLY_ROLLBACK', 'SQLITE_CORRUPT']);
   // ...
   for (;;) {
     const db = new Database(path, { readonly: true });
     try {
       db.exec('PRAGMA busy_timeout = 5000');
       db.exec('PRAGMA mmap_size = 0');
       return read(db);
     } catch (error) {
       // 捕获 SQLITE_CORRUPT 假装无事发生，同步硬睡 10ms 重开数据库再试！
       if (!MID_WRITE_ERRORS.has(code) || Date.now() >= deadline) throw error;
     } finally {
       db.close();
     }
     Bun.sleepSync(10);
   }
   ```
   并且全系统没有任何事件门铃，靠 **4 个 `500ms / 1000ms` 的 `setInterval` / `sleep` 死循环**每秒高频 `new Database()` + `close()` 轮询这两个库（连 HITL 向用户提问 `mcp-tools/interactive.ts:268` 都是在工具函数里 `while` 循环 `await sleep(1000)` 查库！）。

---

### 3.2 `ZeroClaw`：号称“极简轻量 Rust”，实为 158.3 万行、单文件 6.1 万行的 Vibe-Coding 巨兽

如果只看网上的宣传文章，你会以为 `ZeroClaw` 是一个精悍克制的微型 Rust 二进制；但当你真正把仓库 clone 下来跑 `wc -l`，看到的是一幅令人瞠目结舌的景象：

- **全仓 `.rs` 总行数：`1,582,900 行`（619,591 行生产 Rust + 963,309 行堆在各文件底部的 AI 生成测试代码）**！
- **单文件行数突破人类工程认知极限**：
  - `crates/zeroclaw-channels/src/orchestrator/mod.rs`：**`61,795 行`**
  - `crates/zeroclaw-config/src/schema.rs`：**`57,862 行`**
  - `crates/zeroclaw-runtime/src/rpc/dispatch.rs`：**`57,032 行`**（纯生产代码 14,896 行）
  - `apps/zerocode/src/chat.rs`：**`37,802 行`**
  - `src/main.rs`：**`30,801 行`**（仅 `main.rs` 纯生产代码就 17,186 行！）
  - `crates/zeroclaw-runtime/src/tools/delegate.rs`：**`26,333 行`**
  - `crates/zeroclaw-runtime/src/agent/loop_.rs`：**`26,137 行`**（`# [cfg(test)]` 之前有 **24,903 行纯生产代码**！）
  - `crates/zeroclaw-runtime/src/agent/agent.rs`：**`25,572 行`**

而在如此庞大的代码量底下，其核心 Agent Runtime 架构却粗糙得如同玩具：

1. **核心消息结构退化为只有两个 `String` 字段（`crates/zeroclaw-api/src/model_provider.rs:50-53`）**：
   ```rust
   pub struct ChatMessage {
       pub role: String,
       pub content: String,
   }
   ```
   没有 `Turn` 历史表、没有 `Attempt`、没有 `Step`、没有结构化内容块！
2. **双重 JSON 字符串转义偷渡 `encrypted_content`，无工具轮次 100% 丢失（`openai_codex.rs:510-566`）**：
   因为 `ChatMessage.content` 只能存纯字符串，当 OpenAI Responses 返回工具调用时，ZeroClaw 把 `{"tool_calls": [...], "content": "...", "reasoning_content": "<又一层 JSON 字符串>"}` 序列化塞进 `content: String`；**而只要该轮模型没有调工具（纯文本深思回复），`content` 就只存普通文本，当轮的 `encrypted_content` 与 `phase` 被 100% 丢弃**！
3. **158 万行代码里的原生 `GeminiModelProvider` 竟然 `native_tool_calling: false`！（`crates/zeroclaw-providers/src/gemini.rs:1475-1482`）**：
   2,907 行的原生 Gemini Provider 里赫然硬编码着：
   ```rust
   ProviderCapabilities {
       vision: true,
       native_tool_calling: false,
       prompt_caching: false,
       extended_thinking: false,
   }
   ```
   调原生 Gemini 时居然把工具定义拼成系统提示词用 XML 标签解析（`XmlToolDispatcher`），并直接跳过 `thoughtSignature`！
4. **SQLite 同步锁阻塞 Tokio 异步线程 + 漏配 `busy_timeout` + 泄漏裸 OS 线程 + `O(N)` FTS5 全删重建**：
   - 全仓把同步 `rusqlite::Connection` 包在 `parking_lot::Mutex` 里，**直接在 Tokio `async` 任务内 `.lock()` 跑磁盘 I/O 与 FTS5 更新，卡死异步运行时工作线程**；
   - 记忆库 `brain.db`（`zeroclaw-memory/src/sqlite.rs:130-190`）配了 WAL 却**忘配 `busy_timeout`**，初始化撞锁靠手写 `sleep` 循环重试，运行期撞锁直接报错；甚至在 `L150-166` 为了给 `Connection::open` 加超时，`std::thread::spawn` 一个裸 OS 线程——一旦超时该线程直接永久泄漏！
   - 会话库 `sessions.db`（`session_sqlite.rs:127-135, 331-349`）忘配 `foreign_keys = ON`；每次历史裁剪 `rewrite_messages_on` 直接 `DELETE FROM sessions WHERE session_key = ?1` 全删重插，触发 3 个 FTS5 触发器把所有未变消息全量重建索引，还在循环里连续 `N` 次无意义地递增 `session_metadata.message_count`！
   - 为绕过 29 个 crate 间混乱的循环依赖，`agent/loop_.rs:20-82` 顶层摆满了 `static CLI_CHANNEL_FN: OnceLock<Box<dyn Fn...>>` 全局静态函数指针，靠 3 万行的 `main.rs` 启动时手工塞回调。

---

### 3.3 `Nanobot`：膨胀 46 倍、三套冗余轨迹表与同目录三份重复原子写函数

`HKUDS/nanobot` 从最初宣传的“4,000 行教学级极简 Python Personal Agent”一路膨胀了 **46 倍**至 **186,254 行**（单飞书适配器 `feishu/runtime.py` 2,812 行，核心循环 `agent/loop.py` 2,593 行 + `runner.py` 1,766 行）：

1. **一套对话在 SQLite 里存三份冗余结构 + 每步 `O(N)` 全量重写 `provider_state`**：
   `nanobot/session/sqlite_store.py:66-118` 同时维护：
   - `messages` 表（扁平 Chat Completions `dict`）；
   - `history_heads / history_turns / history_entries`（专供 WebUI 渲染气泡的第二套表）；
   - `sessions.provider_state TEXT`（专供 OpenAI Responses 存原始 item 的大 JSON 列）。
   在 `providers/openai_responses/state.py:88-115` 中，**每跑一步工具 checkpoint，都要把从第 1 轮累积至今的全部 `[*input_items, *output_items]` 执行 `deepcopy` 并全量序列化覆盖 `UPDATE sessions SET provider_state = ?`**！且没有任何原生 Gemini 客户端，全走 OpenAI 兼容端点并硬塞 `"skip_thought_signature_validator"` 后门（`openai_compat_provider.py:63, 723-785`）。
2. **反常的 SQLite PRAGMA 与非事务周边文件**：
   - `sqlite_store.py:226-236, 293` 在 `WAL` 模式下强配 **`PRAGMA synchronous = FULL`**（每步 checkpoint 强制 `fsync`），同时给**每个连接**分配 `64 MiB cache_size` + `256 MiB mmap_size`（1 写 4 读线程池常驻 5 连接起步）；
   - 会话之外的 `MEMORY.md`、`dream_cursor`、`cron/jobs.json`、`triggers` 依然全靠无事务的全量文件覆写（甚至非原子 `write_text("")` 清空日志）；
   - `Edit / Retry` 依然是 `DELETE FROM messages WHERE session_key = ? AND position >= ?` 破坏性截断后缀；且**全仓零 HITL 人工审批机制**；后台 Subagent 靠往总线塞伪造的 User 文本回注，迫使列表预览专门写 `scrub_subagent_announce_body()` 洗脏文本。
3. **一眼识破的 AI Vibe-Coding 指纹——同一个 `nanobot/utils/` 目录下躺着 3 套不同命名的原子写文件函数**：
   - `nanobot/utils/atomic_file.py:131` → `def atomic_write_text(path: Path, content: str)`
   - `nanobot/utils/file_io.py:14` → `def write_text_atomic(path: Path, content: str)`
   - `nanobot/utils/helpers.py` 导出的另一套封装——`cron`、`triggers`、`config/loader`、`config/selectors` 在不同 PR 里各自 import 自己那次 Vibe-Coding 会话生成出来的版本！全仓更是堆了 **532 处 `except Exception`**。

---

## 4. 对 `chatter` 架构设计的直接启示

1. **没有正交领域原语（`Thread · Context · Turn · Attempt · Step`）的“代码行数少”只是假极简**：一旦真实需求（编辑分叉、重试、中途引导、审批门、后台异步子委托、原生加密推理块）压上来，扁平 `messages` 数组必然把系统逼进每步 `O(N)` 重写、删表重建、砍掉后台 Subagent（Goose）或百万行 AI 堆码泥球（ZeroClaw / OpenClaw）。
2. **严禁跨容器/网络文件共享挂载 SQLite，严禁在同步 SQLite 事务内混入异步等待，严禁在异步多线程池上裸抢同步连接**：单本机守护进程独占 `DatabaseSync` WAL（`synchronous = NORMAL`、`busy_timeout = 5000`、`foreign_keys = ON`）是兼顾微秒级速度与绝对数据完整性的唯一正解。

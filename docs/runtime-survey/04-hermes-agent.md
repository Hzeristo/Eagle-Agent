# 第四卷：Nous Research `Hermes Agent` 深度解剖 —— 125 万行 Python 可变属性袋、WAL 禁用悖论与跨线程写坏 SQLite 文件头的血泪现场

> 所属专题：[御三家 SDK 与开源 Personal Agent 底层实现大调查](./README.md)  
> 审计源码快照（2026-12）：
> - `NousResearch/hermes-agent`（`HEAD b8fc393c`）：
>   - 全仓 Python 文件：**13,640 个 `.py` 文件 / 3,269,826 LOC（327 万行）**
>   - 非测试生产 Python 代码：**3,815 个 `.py` 文件 / 1,253,561 LOC（125.4 万行！）**

---

## 0. 为什么 `Hermes Agent` 是 Python Personal Agent 阵营最典型的反面教材？

在开源社区宣传中，Nous Research 的 `Hermes Agent` 常被塑造成“重认知深度、带闭环自我进化（自动生成 `SKILL.md` 与沉淀记忆）的 Python 个人智能体标杆”。然而对其实测 **125.4 万行非测试 Python 源码**进行法医级解剖后，呈现在眼前的是一座**命令式可变状态泥球、多线程/多进程裸抢 SQLite 引发底层 C 运行时级灾难、以及无沙箱自写技能酿成跨会话提示词注入蠕虫**的巨型事故博物馆：

- 单个核心协调器对象 `AIAgent` 身上同时挂着 **381 个可变 `self.*` 实例属性**、**11 把独立的 `threading.Lock` / `Event`** 与 **14 个共享私有字段的 Mixin 基类**；
- 因为在绝大多数标准 Python 3.11–3.13 环境（链接 SQLite `< 3.51.3`）上触发了其自定的 `is_sqlite_wal_reset_vulnerable()` 检查，Hermes **竟然主动禁用 `WAL` 强制退回 `PRAGMA journal_mode = DELETE`**，顺带废掉了自己的整个只读连接池，让每一次 `SELECT` 都去抢唯一写锁并连跑 3 条 `PRAGMA busy_timeout`；
- 因为多线程乱关网络客户端与多进程裸开 SQLite，它不仅真实发生过**跨线程关 SSL Socket 导致内核复用 FD 把残余 TLS 密文写进 `state.db` 头部毁掉整个数据库（事故 `#70773`）**，甚至被迫在持久层写出了**故意永久泄漏文件描述符与调 `ctypes.pythonapi["Py_IncRef"]` 故意泄漏 CPython 对象引用计数**的惊悚黑魔法！

---

## 1. 宏观巨石拓扑与“伪模块化 Mixin 缝合怪”

Hermes 仓库里其实有一套检查单文件行数的代码健康脚本，但开发过程演化出了两种极具 Vibe-Coding 代表性的规避手法：

1. **直接在文件第 1 行贴 `# health: allow FILE_LINES` 豁免金牌硬顶到八千行**：
   - `agent/auxiliary_client.py`：**8,143 行**
   - `plugins/platforms/slack/adapter.py`：**7,078 行**、`discord/adapter.py`：**7,054 行**、`telegram/adapter.py`：**6,671 行**
   - `hermes_cli/gateway.py`：**5,520 行**
   - `agent/context_compressor.py`：**5,099 行**（单类 `ContextCompressor` 本体 3,039 行、147 个直接方法，另有伴生 `conversation_compression.py` **4,165 行**，仅压缩子系统就近万行！）
   - `gateway/run.py`：**4,966 行**
   - `cron/scheduler.py`：**4,269 行**（首行 `# health: allow FILE_LINES`）
   - `hermes_cli/kanban_db.py`：**4,170 行**
2. **机械切片成十几个读写同一批 `self._*` 私有属性的多重继承 Mixin**：
   - `run_agent.py` 表面“只有” **1,627 行**，实则 `class AIAgent`（`run_agent.py:216-220`）一口气多重继承了 **14 个 Mixin 基类**，构造逻辑外溢到 8 个 `agent/agent_init*.py`（**2,800 行**），主循环拆成 `agent/conversation_loop.py`（1,986 行）+ 36 个 `agent/turn_*.py`（合计 **16,673 行**），子模块里到处写着 `def _ra(): import run_agent; return run_agent` 反向循环导入！
   - 同理，`GatewayRunner`（`gateway/run.py:3157`）继承 **19 个 Mixin** 横跨 78 个文件 **43,001 行**；`HermesCLI`（`cli.py:895`）继承 **18 个 Mixin** 横跨 50 个文件 **26,667 行**。没有任何模块边界封装，只是把一个四万行的上帝类按方法名首字母切成了几十个碎片文件。

---

## 2. 运行时核心范式：381 个可变属性、原地字典手术与反射传参

### 2.1 78 参数构造函数与 381 个可变 `self.*` 属性袋
对 `AIAgent` 及其 Mixin 做 AST 静态扫描：
- `AIAgent.__init__`（`run_agent.py:238-283`）签名接收 **78 个参数**（其中仅 `*_callback` 裸回调闭包就多达 **22 个**），随后直接用 `locals().items()` 反射打包传给 `init_agent`；
- `agent/agent_init.py` 顶部第 5 行赫然写着警告：
  ```python
  # Phase ORDER is load-bearing: later phases read attributes earlier ones set.
  ```
  初始化阶段往 `self` 上批量 `setattr` 挂载 **246 个属性**；运行期各 Turn 模块又动态挂上 **135 个 `self._xxx` 属性**（多处代码不得不写 `vars(self).get(...)` 防御属性尚未长出来的半初始化状态）——**单个 `AIAgent` 实例合计背负 381 个可变属性与 11 把线程锁**！

### 2.2 五个核心领域概念全部坍缩进 `messages: list[dict]` 与 60 字段 `_LoopState`

Hermes **完全没有** `Thread`、`Context`、`Turn`、`Attempt`、`Step` 的独立类型边界：

1. **`session_id` 在运行中途原地突变**：
   当触发旋转式上下文压缩或跨进程抢租约发现别的进程刚压过会话时，同一个存活的 `AIAgent` 实例会**在回合半途直接把自己的 `agent.session_id` 字符串覆写成另一个新 ID**（`agent/session_persistence.py:400` `agent.session_id = tip`；`agent/turn_facade_lease.py:439`）。
2. **`messages: list[dict[str, Any]]` 公私混装 12 种内部下划线脏标记**：
   发给模型的对话列表同时被当成持久化游标表和 UI 渲染状态表原地篡改。每条消息 `dict` 里除了 `role`/`content`，还塞满了 `_db_persisted`、`_row_id`、`_db_row_snapshot`（16 字节 blake2b 哈希）、`message_uid`、`_tool_call_uids`、`api_content`（UI 展示一句话、实际发给大模型另一句话的双面字段！）、`display_kind`、`_thinking_prefill`、`_empty_recovery_synthetic` 等私有键。任何一处原地改写字典（比如 `_maybe_inject_run_budget_wrapup` `conversation_loop.py:138-170` 直接往上一条 `role: "tool"` 的 `msg["content"]` 尾巴上拼预算警告字符串）一旦漏掉 `msg.pop(_DB_PERSISTED_MARKER, None)`，内存与 SQLite 就永久静默分叉！
3. **60 字段可变 `_LoopState` 靠 `inspect.signature` 运行期反射调度（`conversation_loop.py:1463-1578`）**：
   把原先几千行大函数里的 60 个局部变量塞进一个 `@dataclass class _LoopState`，每一步调 `_run_phase(fn, agent, state)` 时用 Python `inspect.signature(fn)` 动态反射匹配参数名取值、跑完再反射 `setattr` 写回 `state`——既无不可变状态迁移约束，又把重试计数器拆成了 `_thinking_prefill_retries`、`_empty_content_retries`、`_dropped_toolcall_retries`、`length_continue_retries`、`codex_ack_continuations`、`restart_count` 等十几个散装计数器。
4. **四套中断机制并联 + 跨线程强拆底层 TCP Socket**：
   因为没有结构化并发作用域（`Scope`），`agent/interrupt_control.py:169-326` 同时维护布尔位 `_interrupt_requested`、`threading.Event` `_hard_interrupt_requested`、按整数线程 TID 查全局字典的 `tools.context.set_interrupt(True, tid)`（需手动遍历 `_tool_worker_threads` 工作线程集合与 `_active_children` 子 Agent 逐个扇出！），最后甚至在 `force_close_tcp_sockets`（`agent_runtime_helpers.py:3154-3181`）里钻进 `httpx` 连接池私有属性调 `sock.shutdown(socket.SHUT_RDWR)` 强拆底层连接！

### 2.3 多模型协议削足适履与前缀缓存“失明—雪崩”悖论

Hermes 把所有模型强压进 OpenAI Chat Completions 形态的 `dict`，靠外挂 5 个旁路键（`reasoning`, `reasoning_content`, `reasoning_details`, `codex_reasoning_items`, `codex_message_items`）硬撑：
- **OpenAI Responses 遇 400 一键清空全历史密文击穿整条缓存**：在 `codex_responses_adapter.py:1342-1361` 中，`phase: "commentary"` 文本被强行挪进 `msg["reasoning"]`；一旦遇到 `invalid_encrypted_content` 400 报错，`AIAgent._disable_codex_reasoning_replay`（`run_agent.py:503-520`）直接**遍历从第 1 轮起的全部历史消息 `.pop("codex_reasoning_items")` 删光密文**，瞬间打爆整条会话的前缀缓存！
- **Gemini 无原生 Interactions 客户端**：直接走 `/v1beta/openai` 兼容层（`agent/transports/chat_completions.py:204-255`），从流式 delta 的 `model_extra["extra_content"]["google"]["thought_signature"]` 里抠出签名包进私有 `hermes.native_assistant` 对象塞入 `reasoning_details` 列（`agent/reasoning_carriers.py:52-220`）。
- **Prefix Cache 的结构性两难**：会话启动时把 `MEMORY.md`（2,200 chars）、`USER.md`（1,375 chars）与全量技能目录快照锁死在 `_cached_system_prompt` 里——**平时模型调 `memory` 或 `skill_manage` 写入的新内容在当前会话里完全失明不可见**（`tools/memory_tool.py:2-5`）；而一旦触发 `compress_context`（`conversation_compression.py:4104`），同时重读磁盘刷新顶层 System Prompt 并改写历史消息前缀，导致 **System Prompt 缓存与对话历史前缀缓存在同一秒双双雪崩**！

---

## 3. 快慢引擎与 SQLite 工程灾难全记录

旧版 655 行的 `hermes_state.py` 如今只是一个待删转发壳（甚至在 `L161-188` 专门起了一个后台死循环线程 `sessiondb-reaper` 替未关闭连接擦屁股），真正的持久层已膨胀为 **181 个文件 / 57,468 行** 的 `persistence/` + `sqlite_support.py`（1,073 行），外加散落在全仓 115+ 个文件里的 **`state.db`、`kanban.db`、`projects.db`、`cron/executions.db`、`cron/deliveries.db`、`cron/notepad.db`、`runs_idempotency.db`、`response_store.db` 等 8+ 个各自为政的 SQLite 数据库**！

```mermaid
flowchart TD
  subgraph Processes["多进程 / 多线程无主直连同一 state.db"]
    GW["Gateway 线程池 + 10 个后台轮询 Watcher"]
    CLI["CLI hermes --resume 进程"]
    TUI["TUI / HostedRoom (0.25s = 4Hz 高频轮询 SQLite!)"]
    Cron["外部 Cron Worker 子进程"]
    Sub["DaemonThreadPoolExecutor 子 Agent 线程"]
  end

  subgraph WALTrap["sqlite_support.py 的 WAL 禁用连锁灾难"]
    Check["is_sqlite_wal_reset_vulnerable()\nSQLite 3.7.0 ~ 3.51.2 一律判 True!"]
    Del["强制 PRAGMA journal_mode = DELETE\n+ macOS 强制 synchronous = FULL & checkpoint_fullfsync = 1"]
    NoPool["_wal_active == False -> _read_pool 完全停用!\n每次只读 SELECT 都要抢唯一写锁 self._lock\n并前后多跑 3 条 PRAGMA busy_timeout!"]
    Triggers["67 列 sessions + 30 列 messages + 双 FTS5\n单行写入触发 15 个级联 SQLite 触发器写放大!"]
  end

  subgraph BlackMagic["dbfile.py & turn_facade_lease.py 的极端恶果"]
    Leak["故意永不 close 探针 FD (_RETIRED_HEADER_PROBE_FDS)\n+ ctypes.pythonapi['Py_IncRef'] 故意泄漏连接对象!"]
    Kill["写锁争用超时 -> DurableTurnLease 续租失败\n-> 直接发 hard_cancel=True 当场误杀用户正常前台对话!"]
    FDClobber["事故 #70773: 跨线程关 httpx SSL Socket\n-> 内核复用 FD 把残余 TLS 密文写进 state.db 文件头毁库!"]
  end

  Processes --> Check --> Del --> NoPool --> Triggers
  Triggers --> Leak
  Triggers --> Kill
  Processes --> FDClobber
```

### 3.1 废掉 WAL 与只读池的“自残式安全检查”
翻开 `sqlite_support.py:394-396, 801-809` 与 `persistence/sqlite/_holder.py:546-616, 801-825`：
- `_is_sqlite_wal_reset_vulnerable()` 将 SQLite `3.7.0` 到 `3.51.2`（除 `3.50.7`/`3.44.6` 外）全部判定为存在 WAL 重置隐患——**这覆盖了当今几乎所有主流 Linux 发行版与标准 Python 3.11–3.13 自带的 SQLite 版本**！
- 一旦命中，Hermes **拒绝为新建数据库开启 WAL，强制设为 `PRAGMA journal_mode = DELETE`**！
- 连锁雪崩随即发生：因为 `_wal_active` 为 `False`，`_holder.py:616` 的只读连接池 `_read_pool` 直接停摆返回 `None`；所有读查询被迫走 `_read_ctx_gen` **去抢进程内唯一写互斥锁 `self._lock` 复用写连接**，而且每次 `SELECT` 前后还要在写连接上白跑 3 条 `PRAGMA busy_timeout` 读取与恢复语句！即便在极少数 SQLite `>= 3.51.3` 环境开出了 WAL，`_enforce_macos_synchronous_full`（`sqlite_support.py:758-762`）在 macOS 上也会无视用户配置**强锁 `PRAGMA synchronous = FULL` + `checkpoint_fullfsync = 1`**（将原本几十微秒的 WAL 提交硬拖慢两个数量级到 `4+ ms`）。

### 3.2 67 列宽表 + 15 个级联触发器写放大 + 故意泄漏 FD 与 CPython 引用计数的黑魔法
1. **单行插入引发跨 4 表级联写放大（`persistence/sqlite/_schema_ddl.py`）**：
   `state.db`（Schema v35）的 `sessions` 表膨胀到 **67 列**、`messages` 表 **30 列**，上面挂了 `unicode61` 与 `trigram` **双套 FTS5 全文虚表**外加 **15 个同步触发器**！每插入或修改一条消息，触发器链自动同步跑双 FTS5 更新、自连接重算 `display_order`、连跑 3 条 `UPDATE messages` 刷新可见性、反写 `UPDATE sessions SET transcript_revision = transcript_revision + 1`，进而又触发 `sessions` 上的触发器反写 `state_meta` 表！
2. **`ctypes.pythonapi["Py_IncRef"]` 与永不关闭的裸 FD（`persistence/sqlite/_state/dbfile.py:37-82, 147-181`）**：
   因为允许 CLI、Gateway、TUI、外部 Cron 子进程同时直连同一个 `state.db`（而不是收敛到单一守护进程写者！），团队陷入了 POSIX `fcntl` 文件锁一旦同进程任一 FD `close()` 就全进程掉锁的泥潭，竟然写出了：
   - 全局列表 `_RETIRED_HEADER_PROBE_FDS: list[int] = []  # intentionally never closed`：每次写前用裸 FD `os.pread` 探查文件头，文件轮换后故意泄漏旧 FD 永不关闭；
   - 一旦检测到 WAL 代际异常，直接调用 CPython 底层 C API **`ctypes.pythonapi["Py_IncRef"](conn)`** 故意泄漏 `sqlite3.Connection` 引用计数，阻止 Python GC 析构连接时触发 close-time checkpoint！
3. **跨线程关 Socket 把 TLS 密文写进 `state.db` 文件头（真实历史毁库事故 `#70773`）**：
   `run_agent.py:1038-1042` 与 `agent/agent_runtime_helpers.py:3154-3158` 的源码注释记录了这起触目惊心的多线程事故：
   ```python
   # close() from a non-owner thread is unsafe: the SSL BIO caches the raw FD, the kernel
   # recycles it, and a flushed TLS record lands in the wrong file (once clobbered a SQLite header).
   ```
   网关回收线程跨线程硬关 `httpx` 客户端 → OS 内核立刻把刚释放的整数 FD 分给了正在打开的 `state.db` → 尚未退栈的工作线程里的 OpenSSL BIO 把最后一段 TLS 密文直接刷进了 `state.db` 的第 0 页文件头，当场毁掉整个 SQLite 数据库！

### 3.3 四重多写脑裂、删会话自动复活竞态与零门铃轮询误杀前台对话
- **四重多写脑裂**：同一份会话与路由状态同时分布在 ① 内存 `_session_messages` / `_dirty_transcripts`、② `state.db`、③ 每次路由更新仍双写一份带 `_README: "LEGACY MIRROR..."` 的 `~/.hermes/sessions/sessions.json` + 写库失败逃生 `.jsonl` Spool（`gateway/session_persistence.py:173-197`）、④ `jobs.json` 与 3 个独立 Cron SQLite 库中。
- **僵尸会话自动复活（TOCTOU Resurrection）**：用户在界面上删掉一个运行中会话（`DELETE FROM sessions` 级联清表），内存缓存里还在跑的 `AIAgent` 下次刷库撞上外键报错，`_db_flush_failed`（`agent/session_persistence.py:432-469`）竟然自动调 `_ensure_db_session()` **把用户刚删掉的会话原地重建出来并把全量内存消息重新灌回数据库**！
- **零门铃（Zero Doorbell）轮询风暴与写锁误杀**：全仓无任何电平触发唤醒机制——`hosted_room_driver.py:129` 以 **`0.25s`（每秒 4 次）** 轮询 SQLite；Gateway 同时挂着 10 个 `0.5s ~ 30s` 的后台轮询线程；写锁冲突靠 `time.sleep(random.uniform(...))` 死等 20~60 秒。最荒谬的是：一旦后台压缩或 FTS 合并卡住写锁导致 `DurableTurnLease.refresh_tick`（`agent/turn_facade_lease.py:225-230, 279-284`）续租超时，租约线程会**直接向前台正在正常对话的 Agent 发送 `hard_cancel=True` 当场杀死用户回合**！

---

## 4. Vibe-Coding 法医铁证与“自写技能 + 裸 Shell”安全杀伤链

1. **18,099 个 `except` 中高达 8,630 个（47.7%）是宽泛 `except Exception`，还专门封装了 `_quietly` / `_swallow` 吞错器**：
   `run_agent.py:151-156` 定义 `def _quietly(fn, *args): try: fn(*args) except Exception: pass` 四处调用，配合 `# health: allow BLE001 S110` 强压 Linter。
2. **三套入口把同一组斜杠命令复制粘贴写了 8,790 行**：CLI（2,547 行）、Messaging Gateway（5,659 行）、TUI Gateway（584 行）各维护一套 `/new`、`/resume`、`/compress`、`/retry`、`/undo`。
3. **离奇的启发式与正则魔术**：
   - `run_agent.py:735-784` `_has_natural_response_ending`：靠检查末尾字符是不是句号或 **Emoji 码点 `ord(last) >= 0x1F300`** 来猜模型 `finish_reason="stop"` 是不是话没说完！
   - `message_sanitization.py:232-288`：模型吐坏 JSON 参数时循环 50 次砍尾巴 `fixed = fixed[:-1]`，修不好就**静默替换成空对象 `"{}"` 原地覆盖历史**！
   - `conversation_loop.py:549-565`：因英文报错子串分类器分不清 Anthropic 的欠费与内容审查，直接在 UI 弹出“你可能欠费了，但如果你去网页看还有钱，那可能是触发了内容安全拦截”的双重盲猜提示；
   - `ContextVar` 在随手 `threading.Thread` / `ThreadPoolExecutor` 时频繁丢失（事故 `#86313`, `#91996`, `#125974`），导致多租户 Bot A 的记忆与日志串号写进默认 Profile 目录！
4. **“回合后自动写技能（`bg-review`）+ 宿主机裸 Shell”的持久化蠕虫杀伤链**：
   - 每隔几轮对话结束后，`run_agent.py:793-867` 自动拉起无人值守的 `"bg-review"` 后台线程，克隆刚读过外部网页/群聊消息的上下文重跑最多 16 轮工具循环，自动改写 `MEMORY.md` 和 `~/.hermes/skills/<name>/SKILL.md`（及其可执行 `scripts/`）；
   - 前台 `tools/skill_manager_tool.py:50-56` 中 `_guard_agent_created_enabled()` **默认返回 `False`（零扫描裸奔）**，后台 `skills_guard.py:6-8` 注释也自承纯正则根本拦不住 `Path.write_text` 等动态写文件（里面甚至为了修误报硬编码了 Solana 代币合约地址 `_PUBLIC_SOLANA_PROGRAM_IDS`！）；
   - 一旦外部网页里的间接提示词注入被 `bg-review` 固化进 `MEMORY.md` 或 `SKILL.md`，此后**每一个新会话**都会自动加载这段投毒指令，并直接驱动默认开启的 `TERMINAL_ENV="local"` 宿主机裸 Shell（1,897 行 `approval/detection/patterns.py` 正则黑名单在图灵完备 Shell 面前形同虚设），达成**跨会话持久化宿主机 RCE**。

---

## 5. 对 `chatter` 架构设计的直接启示

1. **单写者守护进程（Single-Writer Daemon）是铁律**：绝不允许 CLI、TUI、Cron 子进程各自直接 `open` 同一个 SQLite 文件——CLI 与桌面壳必须全部通过本地回环 RPC 向唯一守护进程提交领域动作，从根源上消灭跨进程锁死磕、`DELETE` 模式回退与 `Py_IncRef` 式的底层灾难。
2. **数据库触发器极简主义**：SQLite 只放必要的结构化索引与 FTS，严禁像 Hermes 那样在核心消息表上挂 15 个自连接/跨表级联触发器把微秒级写入拖成毫秒级写锁风暴。
3. **验证了 [`../product-boundary.md`](../product-boundary.md) §6 的安全红线为什么生死攸关**：
   - 严禁后台弱模型/无人值守线程暗自改写全局习惯或未经隔离沙盒回归测试就自动注册持久化 `skill`；
   - 严禁开放宿主机裸 Shell；接触不可信外部输入后的一切外发与外部写动作必须强制升级触发 `Step` 内 `Approval` 人工确认。

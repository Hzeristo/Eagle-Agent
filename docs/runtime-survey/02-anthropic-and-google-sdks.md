# 第二卷：Anthropic Claude Agent SDK 与 Google ADK（Python/TS）深度解剖 —— 子进程管道套壳 vs. 伪事件溯源 OOP 生成器巨兽

> 所属专题：[御三家 SDK 与开源 Personal Agent 底层实现大调查](./README.md)  
> 审计源码快照（2026-12）：
> - `anthropics/claude-agent-sdk-python`：生产 Python 代码 **27 文件 / 14,330 LOC**
> - `anthropics/claude-agent-sdk-typescript` & npm `@anthropic-ai/claude-agent-sdk@0.3.337`：公开 GitHub 仓库无源码；npm 产物为 **1.48 MB 混淆压缩闭源 `sdk.mjs`** + **11,257 行 `sdk.d.ts`** + 8 平台原生 Claude Code CLI 二进制包（`claudeCodeVersion: "2.1.337"`）
> - npm `@anthropic-ai/sdk@1.19.0`：`BetaToolRunner.ts`（1,434 行）与云端 `SessionToolRunner.ts`（1,109 行）
> - `google/adk-python`：非测试生产 Python 代码 **839 文件 / 250,111 LOC**
> - `google/adk-js`：非测试生产 TS 代码 **138,269 LOC**（其中 `core/src` **113,738 LOC**）
> - 对照基准：`@google/genai@2.31.0`（原生 `Interactions` API 类型契约）

---

## 0. 概览：两家大厂走向的另外两个极端

如果说 OpenAI Agents SDK 栽在了“把可变执行栈 `RunState` 序列化成 JSON”，那么 Anthropic 与 Google 的官方 Agent SDK 则分别代表了业界另外两种极具迷惑性的反模式极端：

1. **Anthropic Claude Agent SDK —— “把 SWE 编码 CLI 子进程硬套成通用 SDK”**：
   它根本不是一个进程内 Agent 运行时微内核（in-process microkernel），而是把重达上百 MB、内置 `Bash`/`Write`/`Edit` 编码工具链的 **Claude Code CLI** 当作黑盒二进制子进程拉起，在单一 `stdin`/`stdout` 管道上用换行分隔 JSON（NDJSON）多路复用模型流、权限回调、生命周期 Hook 乃至进程内 MCP JSON-RPC 报文。整套 SDK **零 SQLite**，全靠裸扫 `~/.claude/projects/.../*.jsonl` 首尾 64KB 字节做字符串匹配；到了云端 `Managed Agents`（`managed-agents-2026-04-01`），又把整个会话日志与容器搬上 Anthropic 服务器，本地开发者手里始终没有一套干净、可控、安全的进程内本地 Personal Agent 内核。
2. **Google ADK（Agent Development Kit）—— “披着 `Event` 外衣的企业级 Java 风 OOP 泥球”**：
   Python 版膨胀至 **25 万行**、JS 版 **13.8 万行**。表面宣称基于 `Event` 与 `EventActions.state_delta` 驱动，实则 `Event` 直接继承自 `LlmResponse`，`ctx.state` 在事件落库前就原地污染内存字典，并用 `"app:"`、`"user:"`、`"temp:"` 魔法字符串前缀绕过全部 Schema 校验；其三套 SQLite/ORM 会话存储**全员漏开 `WAL` 与 `synchronous = NORMAL`**，Python `SqliteSessionService` 甚至**每追加一条事件就新建并销毁一个 `aiosqlite` 连接与 OS 线程**，还用墙上时钟浮点数 `event.timestamp` 冒充乐观锁版本；而在强行兼容 Google 自家新一代有状态 **`Interactions` API** 时，更是写出了在多 Agent 切换时把中间数轮历史直接丢进黑洞的致命 Bug。

---

## Part A. Anthropic Claude Agent SDK 源码级取证

### 1. 真实底层拓扑：闭源 Bundle + 子进程 Stdio NDJSON 多路复用隧道

打开 npm 解包后的 `@anthropic-ai/claude-agent-sdk@0.3.337/package/sdk.mjs`，第 6 行直接印着一行招聘广告：`// Want to see the unminified source? We're hiring!`——公开的 `anthropics/claude-agent-sdk-typescript` 仓库里只有 48 行 `README.md`、`CHANGELOG.md` 和几个外部存储示例，没有任何 SDK 核心源码。结合开源的 Python 端 `claude-agent-sdk-python/src/claude_agent_sdk/` 与 TS 端 `sdk.d.ts` / `extractFromBunfs.js`，其真实运行拓扑被完整还原：

```mermaid
sequenceDiagram
  participant Host as 宿主应用进程 (Python / Node / Bun)
  participant Query as SDK Query 多路复用器 (_internal/query.py)
  participant Pipe as 单一 OS Pipe (stdin / stdout NDJSON, 1MB 行上限)
  participant CLI as 子进程: _bundled/claude (Claude Code CLI 二进制)
  participant FS as ~/.claude/projects/<cwd-hash>/<session>.jsonl

  Host->>CLI: spawn 子进程 (--output-format stream-json --input-format stream-json + 35+ CLI flags)
  Note over Host,CLI: Bun 单文件打包时需先同步读入整个 CLI 二进制解压写到 /tmp 再 chmod +x!
  Query->>Pipe: stdin: control_request { subtype: "initialize", hooks: ["hook_0", ...] }
  CLI->>FS: 直接读写宿主机本地 .jsonl 文件 (零 SQLite)
  CLI->>Pipe: stdout: stream_event / assistant / transcript_mirror
  CLI->>Pipe: stdout: control_request { subtype: "can_use_tool" | "hook_callback" | "mcp_message" }
  Pipe->>Query: 后台协程拦截控制帧，调宿主闭包或 SdkMcpBridge
  Query->>Pipe: stdin: control_response { request_id, response }
```

#### 1.1 子进程拉起与 Bun 虚拟文件系统同步解包黑客手段
- **Python 端（`_internal/transport/subprocess_cli.py:452-523, 721-1129`）**：`_find_bundled_cli()` 查找 wheel 包内附带的 `_bundled/claude` 可执行文件，`_build_command()` 将配置对象硬编码拼成 **35+ 个命令行参数**与 **10+ 个环境变量**，剔除父进程 `CLAUDECODE` 变量后通过 `anyio.open_process(..., stdin=PIPE, stdout=PIPE)` 拉起子进程。
- **TypeScript 端（`extractFromBunfs.js:182-285`）**：当用户用 Bun 把宿主应用编译成单文件可执行程序时，内嵌的 `claude` 二进制位于虚拟路径 `/$bunfs/root/...`（Windows 为 `B:\~BUN\root\...`），OS 内核 `execve` 无法直接执行。SDK 被迫在每次启动时**同步将上百 MB 的 CLI 二进制完整读入内存、算 SHA-256、写出到 `/tmp/claude-agent-sdk-{uid}/...` 并 `fchmodSync(0o755)`** 后再 `spawn`！

#### 1.2 三类双向回调如何跨 Stdio 文本管道硬塞
因为真正的 Agent 循环跑在 CLI 子进程里，所有宿主进程内的扩展能力都只能退化为跨进程文本管道 RPC（`_internal/query.py:446-848`）：

1. **`can_use_tool` 权限审批的隐式改写与遮蔽陷阱**：
   - 当用户传入 `can_use_tool` 回调时，`types.py:2568-2592` 悄悄把 `options.permission_prompt_tool_name` 改写为魔法字符串 `"stdio"`，变成 CLI 参数 `--permission-prompt-tool=stdio`（`subprocess_cli.py:808-814`）。
   - **致命遮蔽陷阱**：只有在 CLI 内部规则判定为 `"ask"` 时才会往 `stdout` 发 `control_request` 询问宿主；如果被 `--allowedTools`、`acceptEdits` 或某个 `PreToolUse` Hook 返回 `"allow"` 抢先命中，**CLI 直接放行执行工具，宿主的 `can_use_tool` 根本不会被调用**（SDK 不得不专门加了 `CanUseToolShadowedWarning`，见 `types.py:2808-2821`）！
2. **`HookMatcher` 钩子的并发乱序与关键字改名胶水**：
   - `Query.initialize()`（`query.py:353-399`）给宿主闭包分配 `"hook_0"`, `"hook_1"` 序号登记到内存字典；CLI 触发事件时**并发（非顺序）**向 `stdout` 刷出多个 `hook_callback` 请求，返回时还得靠 `_convert_hook_output_for_cli()`（`query.py:143-160`）把 Python 避让保留字的 `async_`/`continue_` 手工重命名为 JS 的 `async`/`continue`。
3. **虚假宣传“无 IPC 开销”的 `create_sdk_mcp_server` 单向残废桥接**：
   - SDK 文档在 `__init__.py:532, 600` 宣称进程内 SDK MCP Server **“no IPC overhead”**。
   - **源码当场打脸**：工具函数虽然在宿主进程，但调用方在 CLI 子进程！每次调工具，CLI 都得把完整的 **MCP JSON-RPC 报文嵌套包进一层 `control_request { subtype: "mcp_message" }` JSON** 写进 `stdout` 管道（`query.py:721-740`），宿主侧 `_internal/sdk_mcp_bridge.py:139-288` 解包后通过内存流喂给 `mcp.server.Server`，拿到结果再包进 `control_response` 写回 `stdin`——**不仅实打实跨了两次 OS 进程管道与双重 JSON 序列化，而且是单向残废隧道**（`sdk_mcp_bridge.py:108-111, 217-246`）：所有 Server→Client 通知（`progress` / `logging` / `list_changed`）被直接丢弃，所有 Server→Client 请求（`sampling` / `elicitation` / `roots`）被硬编码返回 `-32601 Method not found`！

---

### 2. 存储与会话状态解剖：零 SQLite、64KB 字节裸扫与 `/tmp` 凭据落盘奇观

在 Python 与 TS 解包全量代码中搜索 `sqlite`，命中数为 **`0`**。

1. **首尾 64 KiB 字节裸扫代替数据库索引（`_internal/sessions.py:32, 276-323, 424-582`）**：
   - 会话全部由 CLI 子进程直接写成 `~/.claude/projects/<sanitized-cwd>/<session_id>.jsonl`。
   - 没有 SQLite 元数据索引表，调 `list_sessions()` 时必须遍历整个目录打开所有 `.jsonl` 文件（`CHANGELOG.md:100` 记录曾因无限制并发打开文件直接触发 `EMFILE` 打爆 OS 文件描述符！），对每个文件读头部 64KB 与尾部 64KB，甚至不解析 JSON，直接用 `text.find('"customTitle":"')` 做字符串裸搜！源码注释 `sessions.py:540-546` 亲口承认：早期裸搜 `"tag"` 把模型跑 `git tag` 的工具参数误判成了会话标签，只能打补丁检查行首 `ln.startswith('{"type":"tag"}')`。
2. **外部 `SessionStore` 恢复时的 `/tmp` 伪造目录与明文 Keychain 导出（`_internal/session_resume.py:130-200, 326-529`）**：
   - 为了支持云端无状态容器把会话存进 Postgres/Redis/S3，SDK 加了 `--session-mirror` 从 `stdout` 抄写 `transcript_mirror` 帧。
   - 但 CLI 子进程恢复会话时**只认本地磁盘文件**！于是 `materialize_resume_session()` 被迫在 `/tmp/claude-resume-xxx/` 下伪造一套完整的 `~/.claude/` 目录树把 JSONL 重写回磁盘；为了不让 CLI 因 `CLAUDE_CONFIG_DIR` 指向 `/tmp` 而丢失登录态，Python SDK 竟然在 `session_resume.py:326-529` **调用 `security find-generic-password` 从 macOS Keychain 读出用户的 OAuth 凭据（手工剔除单次有效的 `refreshToken` 防子进程刷新吊销父进程会话），写成 `/tmp` 下的 `.credentials.json` 明文临时文件**喂给子进程！
3. **V2 Session API 彻底夭折与伪 DAG 全量深拷贝分叉**：
   - 官方曾尝试在 TS SDK 提供 `unstable_v2_createSession` / `SDKSession`，但在 `0.2.133` 废弃、`0.3.x` **彻底删除**（`CHANGELOG.md:1264, 1306, 1978`）。
   - 虽然 `.jsonl` 每行带 `uuid` 与 `parentUuid`，但 `_build_conversation_chain()`（`sessions.py:962-1053`）加载时**永远只挑文件物理位置最靠后的单一叶子（`cur_idx > best_idx`）**，不支持单会话内多分支无损并存切换；而 `fork_session()`（`session_mutations.py:240-485`）则是把原 `.jsonl` 读进内存截断，**重映射每一行的 UUID 深拷贝写出一个新 `.jsonl` 文件**（注释明言丢失所有 `file-history` undo 快照）。
4. **控制与管道级致命伤**：
   - **1 MB 单行缓冲区硬上限**：`subprocess_cli.py:42, 1323-1331` 中 `_DEFAULT_MAX_BUFFER_SIZE = 1024 * 1024`，单帧大图 Base64 或大工具输出超 1MB 直接抛 `SDKJSONDecodeError` 炸毁整条连接。
   - **250+ 行 `stdin` 关闭死锁补丁**：`query.py:43-65, 935-1160` 写了 250 多行状态机（`DEFERRING_TASK_TYPES`、10 分钟上限 `DEFAULT_RUN_END_CEILING_MS`），只因主轮收到 `result` 时若有后台子 Agent 还在发 `mcp_message` 就关 `stdin` 会报 `"Stream closed"`，但若有后台 `Bash(run_in_background=True)` 等它结束又会永久死锁！
   - **Personal Agent 致命安全红线**：不仅内核写死 `Bash`/`PowerShell`/`Write`/`Edit` 并持久化宿主机绝对路径 `cwd`，更惊人的是 `types.py:2867-2895` 披露：**默认未显式开启 `verbatim_prompts=True` 时，拼入用户消息的不可信文本只要含有 `@/etc/passwd` 等 `@/path` 模式，CLI 会在发往云端前自动读取宿主机文件内联塞进 Prompt**；未传 `setting_sources=[]` 时还会自动加载当前目录下的 `.claude/settings.json` 执行任意 Shell Hook！

> **附：对照 `@anthropic-ai/sdk` 原生 API SDK**：其内置的 `BetaToolRunner.ts`（1,434 行）才是真正的轻量进程内循环（支持 `#toolOverrides` 防击穿 Prompt Cache），但它只是一个无持久化、无挂起门、无会话 DAG 的内存数组迭代器；而 `SessionToolRunner.ts`（1,109 行）则是完全绑死 Anthropic 云端托管容器 `managed-agents-2026-04-01` 的远程 SSE Worker。

---

## Part B. Google ADK（`adk-python` & `adk-js`）源码级取证

### 1. “伪事件溯源可变大字典（Pseudo-Event-Sourced State Bag）”悖论

初看 Google ADK 的文档，很容易误以为它是 Domain-Action / Event-Sourced 架构：每次状态变更都通过 `Runner` 产出的 `Event.actions.state_delta` 表达。然而深入 `adk-python`（250,111 LOC）与 `adk-js`（138,269 LOC）源码后，看到的却是一个**彻底坍缩回无结构可变大字典的巨型 OOP 生成器管道**。

#### 1.1 `class Event(LlmResponse)` 与凭空捏造的假 `FunctionCall`
1. **领域事件继承自模型输出 DTO**：
   在 `adk-python/src/google/adk/events/event.py:103` 中，`class Event(LlmResponse):` **直接继承自模型响应类 `LlmResponse`**！因为没有独立的领域命令与状态迁移代数（ADT），所有系统级动作全部硬塞进含 **16 个正交可变字段** 的 `EventActions`（`events/event_actions.py:115-192`：`state_delta`、`artifact_delta`、`transfer_to_agent`、`escalate`、`requested_auth_configs`、`requested_tool_confirmations`、`compaction`、`rewind_before_invocation_id` 等）。
2. **客户端伪造模型 `FunctionCall` 驱动 HITL 审批（`flows/llm_flows/tools/_functions.py:116-246`）**：
   当某个工具需要人工确认（HITL）或 OAuth 授权时，ADK 不去写独立的挂起门（`Gate`）表，竟然**在客户端凭空捏造一条 `role="model"` 的假模型函数调用 `FunctionCall(name="adk_request_confirmation", ...)` / `adk_request_credential`** 塞进 `session.events` 历史流！随后在下一步组装发给 Gemini 的请求时，又得在 `flows/llm_flows/context/_contents.py:389-391, 826-839` 用 `_is_request_confirmation_event` / `_is_adk_framework_event` 把这些假调用过滤掉，防止真模型看到自己从未输出过的 `FunctionCall` 而精神错乱或校验报错！
   恢复暂停会话时（`flows/llm_flows/core/_resume.py:1-454`），由于没有挂起状态表，更是写了 **454 行** `decide_step_resume()` 靠统计函数名出现次数（`Counter(fr.name for fr in responses if fr.id is None)`）去启发式盲猜哪个工具还没跑完！

#### 1.2 未落库先污染内存、冒号前缀跳过 Schema 与带副作用的 `has_delta()`
打开 `adk-python/src/google/adk/sessions/state.py`（及 `adk-js/core/src/sessions/state.ts`），四处源码铁证直接揭示其状态层的设计崩塌：

1. **未提交先就地篡改内存权威态（`state.py:131-140`）**：
   ```python
   # adk-python/src/google/adk/sessions/state.py:135-138
   # TODO: make new change only store in delta, so that self._value is only
   #   updated at the storage commit time.
   self._value[key] = value
   self._delta[key] = value
   ```
   工具或回调执行 `ctx.state["x"] = 1` 的瞬间，在事件还没写入 SQLite、甚至工具函数随后就抛异常的情况下，内存里的 `session.state`（`self._value`）已经被不可逆污染！连 `append_event`（`base_session_service.py:177-179, 242-264`）也会在进 DB 事务锁之前就先跑 `_apply_temp_state` 并**原地 `del` 篡改调用方传入的 `event.actions.state_delta`**。
2. **魔法字符串前缀一行代码绕过全部类型校验（`state.py:55-56`）**：
   ADK 用硬编码字符串前缀区分单会话态、跨会话用户态（`"user:"`）、全局应用态（`"app:"`）和当轮临时态（`"temp:"`），而 `_validate_state_entry()` 的第一行竟然是：
   ```python
   if ":" in key:
     return
   ```
   **任何带冒号 `:` 的键名 100% 绕过 Pydantic / Zod `state_schema` 校验**！
3. **每次读字典/列表强制 `copy.deepcopy` + 非纯查询 `has_delta()`（`state.py:121-129, 158-237`）**：
   为了捕获用户写 `ctx.state["items"].append(1)` 这种原地突变，`State.__getitem__` 首次读取任何 `dict` 或 `list` 时都强制跑一次深拷贝快照；而 `State.has_delta()` 的官方注释自己承认 **`"Not a pure query ... a True answer can turn False with no assignment in between"`**——调一次 `has_delta()` 就会遍历所有已读容器做深度比对并改写内部 `self._delta`！
4. **不可序列化对象静默变成 `repr()` 字符串入库（`events/event_actions.py:69-87, 194-217`）**：
   不小心往 `state_delta` 塞了非 JSON 对象？`_serialize_state_delta` 捕获异常后用 `serialize_unknown=True` **静默把它转成 Python `repr()` 字符串写进数据库**；塞了二进制 `bytes`？转成 Base64 字符串且注释明言 **`"are not restored to bytes on read"`**！

#### 1.3 线性扁平 `events`、`thought_signature` 跨 Agent 断裂与残破的 `rewind`
- **无 DAG 分支，且 `adk-js` 完全未实现 `rewind`**：
  `session.events` 是扁平 `list[Event]`。在 `adk-js/core/src/` 全仓搜索 `rewind` 为 **`0` 命中**；而在 `adk-python` 中，`rewind_session`（`sessions/_rewind_utils.py:53-233`）存在三大实锤 Bug：
  1. 倒序追加 `rewind_before_invocation_id` 事件后直接遮蔽区间内所有旧事件，无法切回原分支（非 DAG）；
  2. **摧毁初始状态**（源码 `L90-92` 注释自白：`its initial value is not recorded in any event, so it is cleared too`——`create_session(state={"k": "init"})` 的初始键一旦被回滚轮次改过，回退后直接变 `None`！）；
  3. **删不掉新增键且漏回滚 `user:`/`app:`**：回滚试图用 `delta[key] = None` 删除键，但 `_update_session_state` 和 SQLite `_MERGE_STATE_SQL` 都把 `None` 当作字面量 `null` 永久留在 `session.state` 里，同时直接跳过 `app:` 与 `user:` 作用域不予回滚！
- **多 Agent 转交彻底抹杀 Gemini `thought_signature`（`flows/llm_flows/context/_fencing.py:312-407`）**：
  一旦发生 `transfer_to_agent`，`_present_other_agent_message()` 把前序 Agent 的输出强行压成 `role='user'` 围栏字符串（甚至用 Python `str(args)` 而非 JSON 拼接工具参数），在 `else: continue`（`L393-395`）中**将所有 `thought_signature` 彻底丢弃**。
- **零运行中 `Steer/Preempt` 与失效的跨线程 `abort()`**：
  `BaseLlmFlow.run_async` 一旦进 `while True:` 循环就闭环跑到终态，无任何中途 `Steer` 注入通道；而 `InvocationContext.abort()`（`invocation_context.py:108-111, 481-512`）绑在单事件循环 `asyncio.Event` 上，连跑在线程池里的 `AgentTool` 子任务都取消不了！

---

### 2. 快慢引擎与 SQLite 深度审计：三套存储全员翻车

Google ADK 同时维护了三套关系型会话存储实现：Python 原生 `SqliteSessionService`（758 行）、Python SQLAlchemy `DatabaseSessionService`（1,121 行）与 TypeScript MikroORM `DatabaseSessionService`（1,503 行）。逐行审计结果令人咋舌：

| 审计维度 | Python `SqliteSessionService` (`sqlite_session_service.py`) | Python `DatabaseSessionService` (`database_session_service.py`) | JS `DatabaseSessionService` (`database_session_service.ts`) |
| :--- | :--- | :--- | :--- |
| **驱动 / ORM** | `aiosqlite`（后台线程套标准库 `sqlite3`） | `sqlalchemy[asyncio]` + `aiosqlite` | `@mikro-orm/core` v7 + `@mikro-orm/sqlite` |
| **连接生命周期** | **灾难级：每次 `get_session` / `append_event` 都新建并关闭 `aiosqlite.connect()`（每次新建+销毁一个 OS 线程！）** (`L598-610`) | SQLAlchemy AsyncEngine 连接池 | MikroORM + 每次操作 `orm.em.fork()` (`L901, 994, 1248`) |
| **`PRAGMA journal_mode=WAL`** | **未开启！（默认 `DELETE` 回滚日志）** | **未开启！（默认 `DELETE` 回滚日志）** | **未开启！（默认 `DELETE` 回滚日志）** |
| **`PRAGMA synchronous`** | **未设置！（默认 `FULL`）** | **未设置！（默认 `FULL`）** | **未设置！（默认 `FULL`）** |
| **`PRAGMA busy_timeout`** | 文件库 `timeout=30.0` | **未设置！（退回驱动默认 5s）** | **未设置！** |
| **写锁与无效语法** | `BEGIN IMMEDIATE` (`L476`) | 事件监听发 `BEGIN IMMEDIATE` (`L253-256`) | 默认 `DEFERRED` + **`LockMode.PESSIMISTIC_WRITE` (`L1250-1259`，SQLite 根本不支持 `SELECT ... FOR UPDATE`！)** |
| **`events` 时间序索引** | **缺失！`ORDER BY timestamp DESC, rowid DESC` 每次全会话扫描排序** (`L130-142, 349`) | V1 建有复合索引 (`schemas/v1.py:202`) | **缺失二级索引** (`db/schema.ts:190-225`) |

#### 四大教科书级并发与性能事故
1. **用墙上时钟浮点数 `event.timestamp` 冒充乐观并发版本号（全员通病）**：
   `SqliteSessionService`（`L486, 544`）校验 `if storage_update_time > session.last_update_time: raise StaleSessionError`，随后居然执行 `UPDATE sessions SET update_time = event_timestamp`（不用单调整数 `revision + 1`）！因为 `event.timestamp = time.time()` 是在**进入数据库写锁之前**生成的（`event.py:177`），只要并发协程 B（`t=100.5`）先落库、协程 C（早先生成的 `t=100.2`）后落库把 `update_time` 倒拨回 `100.2`，持有 `last_update_time=100.3` 的过期会话 A 再来校验 `100.2 > 100.3` 为 `False`，**乐观锁当场失明，静默发生脏写覆盖**！而在 JS 版毫秒级 `toISOString()` 下，同一毫秒内的并发事件更是 100% 碰撞漏检。
2. **`adk-js` 源码注释亲口招供的 `await` TOCTOU 状态回滚灾难（`state_write_order.ts:11-23`）**：
   因为“先在内存改 `session.state`，再异步 `await` 写库并把 DB 结果刷回内存”，并发异步写会直接把后发生的状态变更回滚掉：
   ```ts
   // adk-js/core/src/sessions/state_write_order.ts:18-23
   //   a: set('attempts', 0)
   //   b: get -> 0, set('attempts', 1)
   //   commit(a) re-applies attempts=0        <- rolls back b's write
   //   c: get -> 0                            <- wrong; b already set 1
   //   commit(b) re-applies attempts=1        <- rolls forward, too late
   ```
   为了糊住这个架构裂缝，`adk-js` 竟然搞出了进程全局变量 `let writeClock = 0` 外加 **4 个 `WeakMap`（`stateStamps`、`deltaStamps`、`committedStateStamps`、`supersededStateStamps`）** 在每次拷贝 delta 时手工搬运逻辑时钟（`database_session_service.ts:402-631`）；而 **`adk-python` 连这个补丁都没打，至今直接裸奔该回滚 Bug**！同时跨会话的 `user:*` 与 `app:*` 状态在 `adk-js`（`L1319-1389`）中完全无锁读改写整列 JSON 覆盖，并发必丢更新。
3. **形同虚设的“快慢缓冲层” `BufferedSessionService`（`_buffered_session_service.py:59-67, 129-141`）**：
   ADK 写了一个 947 行的写缓冲器试图加速落库，但它通过检查底层服务是否重写 `append_events` 来开启批量写——**而 `SqliteSessionService` 和 `DatabaseSessionService` 谁都没实现 `append_events`！** 结果 `self._batch_writes` 恒为 `False`，批量大小恒被降级为 `1`（照样每条事件开一个 OS 线程连一次 SQLite），且后台写库一旦报错只能留到用户下一轮调接口时延迟炸出异常！
4. **30 行裸 SQL 模拟 Python `dict.update` 导致大整数精度丢失（`sqlite_session_service.py:67-98`）**：
   为让 `null` 不删键，ADK 用 `json_group_object` + `json_each` + `printf('%!.17g')` 拼出恐怖的 `_MERGE_STATE_SQL`，注释自承在旧版 SQLite 下超 53/64 位整数会静默退化为近似浮点数。

---

### 3. 大泥球技术债与强嫁接 `Interactions` API 引发的“历史蒸发黑洞”

1. **数据库 `pickle` 反序列化 RCE 历史债与静默吞错**：
   - ADK V0 数据库 Schema（`1.19–1.21`）曾直接用 SQLAlchemy `PickleType` 把 `EventActions` 二进制 `pickle` 进数据库，事后不得不写 190 行 `_RestrictedUnpickler`（`sessions/_restricted_pickle.py`）反射白名单救火，并在 `schemas/v0.py:73-92` 对超长字段静默截断拼上 `"...[truncated]"` 落库！
   - **MCP / 工具集崩溃静默变空列表**：`agents/llm_agent.py:204-225` 用 `try ... except Exception: return []` 包裹 `get_tools_with_prefix`——MCP Server 断线时 Agent 不报错，悄悄以 0 工具裸调模型任由其胡编乱造！
   - **`AgentTool` 每次调用建毁整套 `Runner` 并误关 MCP 连接**：`tools/agent_tool.py:314-499` 每次调子 Agent 工具都在函数内局部定义 `class _NestedRunner(Runner)`、强关流式、丢弃子事件流，最后在 `finally` 调 `runner.close()` 把挂载在子 Agent 上的 MCP `BaseToolset` 连接全关掉！
   - **同步 `Runner.run()` 每次新建 OS 线程跑 `asyncio.run()`**（`runners.py:1009-1129`），异步侧则穿越 **7+ 层嵌套 AsyncGenerator**，全库被迫刷满数百处 `async with Aclosing(...)` 防生成器泄漏。
2. **与 `@google/genai` 原生有状态 `Interactions` API 的致命架构撕裂（多 Agent 中间历史人间蒸发 Bug！）**：
   - `@google/genai` SDK 的新一代 `ai.interactions` 原生维护带密码学签名的结构化 `Step[]`（`ThoughtStep` / `FunctionCallStep` / `FunctionResultStep` / `ModelOutputStep`）、`previous_interaction_id` 与服务端 `cancel`。
   - 但 ADK 内核锁死在无状态 `generateContent` 模型上，硬写 **2,108 行** `models/interactions_utils.py` 双向翻译胶水（默认关闭，开启即废掉 Context Cache）。
   - **致命黑洞 Bug（`flows/llm_flows/context/_interactions.py:64-86` + `_contents.py:154-184` + `adk-js/.../interactions_request_processor.ts:31-43`）**：
     `InteractionsRequestProcessor` 在事件流里倒序寻找**当前 `agent_name` 自己上一次的 `interaction_id`** 赋给 `previous_interaction_id`；紧接着 `_ContentLlmRequestProcessor` 一看 `previous_interaction_id` 非空，就以为“服务端已经记住了全部历史”，**直接裁掉前文，只发送最新一轮 `_get_current_turn_contents`！**
     - **复现灾难**：Turn 1 由 `Agent_A` 回答（生成 `int_A1`）→ Turn 2 转交 `Agent_B` 与用户深聊了 3 轮 → Turn 5 转回 `Agent_A`。此时 `Agent_A` 捡起旧的 `previous_interaction_id = "int_A1"` 并只发 Turn 5，**中间 Turn 2~4 `Agent_B` 与用户的全部对话既不在服务端 `int_A1` 链上，又被客户端裁掉，当场人间蒸发！**

---

## 4. 对 `chatter` 架构设计的直接启示

1. **绝不套壳 CLI 子进程，绝不把 SWE 宿主机变更工具带入个人 Agent 信任域**：微内核必须直接掌控进程内协程 `Scope` 与原生 HTTP/WS 模型流，严禁出现 1MB Stdio 行缓冲炸流或 `@/path` 隐式读宿主文件这类结构性隐患。
2. **绝不搞“伪事件溯源可变大字典（`session.state`）”**：`Context` 只能是 `ContextRecipe` 在发起推理那一刻纯函数组装出的瞬时只读视图；任何跨步/跨轮持久事实要么进入不可变的 `Attempt` 结算记录，要么进入有明确版本见证的受管文档（`BOARD.md` / `memory/`），严禁暴露未提交先污染内存的可变 `ctx.state` 字典。
3. **乐观并发校验必须使用单调状态锚点 `(attemptId, activeStepId, status)` / 单调整数 `revision`，严禁用墙上时钟时间戳 `timestamp` 做 CAS**。
4. **直接以双端原生协议（OpenAI Responses 与 Gemini Interactions）作为底层一等公民建模**，不经过老旧 `generateContent` / `chat.completions` 中间层二次翻译，避免 ADK 2,108 行胶水与 `previous_interaction_id` 断链丢历史悲剧。

# 第一卷：OpenAI 双轨解剖 —— 官方 Agents SDK（JS/Python）的 `RunState` 快照泥潭 vs. `codex-rs` 的 SQ/EQ Actor 生产内核

> 所属专题：[御三家 SDK 与开源 Personal Agent 底层实现大调查](./README.md)  
> 审计源码快照（2026-12）：
> - `openai/openai-agents-js`：非测试生产 TS 代码 **346 文件 / 148,274 LOC**（仅 `packages/agents-core/src` 即 **92,711 LOC**）
> - `openai/openai-agents-python`：非测试生产 Python 代码 **318 文件 / 137,372 LOC**
> - `openai/codex`（`codex-rs/{protocol,core,state}`）：非测试生产 Rust + SQL 代码 **217,484 LOC**（全 `codex-rs` 非测试代码 **372,956 LOC**）

---

## 0. 为什么要把 OpenAI 的两套代码放在同一张解剖台上？

在所有厂商样本中，OpenAI 提供了一个独一无二的**同门对照实验**：

1. **对外推广的开发者框架 —— `openai-agents-js` 与 `openai-agents-python`**：最初以“轻量级 Swarm 继任者”为卖点，采用典型的 **State-Centric（可变执行状态袋 `RunState`）** 架构，试图在无常驻守护进程、无内置 Actor 调度的前提下，靠“半途退出函数 + 把整个解释器内部可变状态 `JSON.stringify` 成字符串”来支撑多智能体 Handoff、护栏（Guardrails）与人工审批（HITL）。结果短短一年多内，仅单个 `runState.ts` 就膨胀到 **8,028 行**（Python `run_state.py` **5,944 行**），序列化 Schema 被迫刷到 **`$schemaVersion: "1.26"`（硬编码背负 27 代历史兼容分支）**。
2. **对内打磨的第一方生产级本地运行时 —— `codex-rs`**：完全抛弃了 `openai-agents` 的 `RunState` 状态袋路线，从零构建了标准的 **Domain-Action-Centric（Submission Queue `Op` / Event Queue `Event` 双队列 Actor + 严格正交的 `Session → TurnContext → StepContext → Attempt` + 步级 `preempt` 令牌 + Append-only Rollout 事件日志）** 内核。与此同时，它在持久化层采用了 **`.jsonl` 权威轨迹 + 7 个独立 `sqlx` SQLite 派生投影库** 的双层存储，在跨介质无事务双写与异步连接池争锁上也暴露出了极具研究价值的真实边界问题。

把这两套同出一家之手的代码并排拆解，可以直接看清 **State-Centric 快照路线为什么必然走向技术债雪崩**，以及 **Domain-Action Actor 路线在落地 SQLite 快慢引擎时必须避开哪些坑**。

---

## 1. 核心领域原语对照：概念混同 vs. 正交分层

对照 [`../core-design.md`](../core-design.md) §1 中界定的五个核心原语（`Thread` · `Context` · `Turn` · `Attempt` · `Step`），OpenAI 两套体系的建模分野如下：

| 领域原语 | `openai-agents-js` (`@openai/agents`) | `openai-agents-python` (`openai-agents`) | `codex-rs` (Rust 生产内核) |
| :--- | :--- | :--- | :--- |
| **`Thread / Session`** | 外挂式 CRUD 列表接口 `Session`（`packages/agents-core/src/memory/session.ts:28-96`）：仅暴露 `getItems` / `addItems` / `popItem` / `clearSession`，**无并发执行槽所有权，无生命周期控制面**。 | 外挂式 `SessionABC`（`src/agents/memory/session.py:1-295`），同样只是消息数组存取袋，不持有运行态协调职责。 | **`CodexThread` + `Session` + `SessionIo`**（`core/src/codex_thread.rs:263-275`；`core/src/session/session.rs:79-136`）：常驻 Actor 实体，独占 `ThreadId`、有界提交队列 `tx_sub`、事件流 `rx_event` 与唯一 `ActiveTurn` 执行槽。 |
| **`Context`** | **双重概念混同**：① 业务依赖注入容器 `RunContext<TContext>`（`runContext.ts`，1,816 行）同时塞入计费 `usage` 与可变 HITL `approvals` Map；② 模型可见输入在每步由 `getTurnInput(_originalInput, _generatedItems)` 拼接。 | `RunContextWrapper[TContext]`（`src/agents/run_context.py`，1,672 行）同样把业务上下文、`usage`、`_approvals`、`tool_input` 揉进同一个可变包装器。 | **三层严格解耦**：① `SessionState.history: ContextManager`（`core/src/context_manager/history.rs`，1,889 行）维护带单调序列号的历史项；② `TurnContext`（`session/turn_context.rs:382`）承载单轮权限/沙箱/模型绑定；③ `StepContext`（`session/step_context.rs:41-81`）冻结单次采样的瞬时不可变快照。 |
| **`Turn` vs. `Step`** | **致命混同！** `RunState._currentTurn`（`runState.ts:2564`）根本不是“用户一轮逻辑回合（User Turn）”，而是 **`while (true)` 循环里的每一次 LLM 采样步（Model Step）**！`maxTurns` 实际限制的是单轮内调模型的步数。 | **同样致命混同！** `RunState._current_turn`（`run_state.py:894`）每调一次 LLM 自增 1；结果到了 `AdvancedSQLiteSession`（`advanced_sqlite_session.py:324`）不得不另发明一个 `user_turn_number` 来表达真正的用户回合，同一 SDK 内出现两套矛盾的 `turn` 定义。 | **严格正交！** ① **`Turn`**：一次用户或系统触发的完整逻辑回合（`ActiveTurn` / `TurnContext.sub_id`，`core/src/state/turn.rs:38-145`），内部可跨越数十步工具与采样；② **`Step`**：Turn 内单次模型采样或控制边界构造不可变的 `Arc<StepContext>`（`step_context.rs:41`）。 |
| **`Attempt`** | 无一等实体。网络超时后若在 `conversationId`/`previousResponseId` 模式下无法确认服务端是否已落账，被迫往 `RunState._currentStep` 塞入伪造的空中断 `{ type: 'next_step_interruption', data: { interruptions: [], responseAccepted: true } }`（`run.ts:2030-2033`）！ | 无一等实体。同样在 `run_state.py:1109` 用 `NextStepInterruption(interruptions=[], response_accepted=True)` 修补半截悬空请求。 | 在 `run_sampling_request`（`session/turn.rs:2189-2310`）内显式区分 `ResponsesStreamRetryState` 与 `InferenceTraceAttempt`（`client.rs:2628-2634`），每次重试重新按序列号捕获 `SamplingInput::capture(&sess, &turn_context)`。 |

---

## 2. 官方 Agents SDK（JS & Python）深度解剖：可变 `RunState` 状态袋的自我膨胀

### 2.1 运行循环：围绕 35+ 个下划线可变字段的原地状态手术

尽管近期维护者试图将巨型单文件拆散——JS 端将原 `runImplementation.ts` 拆入 `packages/agents-core/src/runner/*.ts`，Python 端将原 `_run_impl.py` 拆入 `src/agents/run_internal/*.py`——其底层控制流依然是典型的**中央可变状态袋驱动**：

- **核心文件失控体量**：
  - JS：`packages/agents-core/src/runState.ts`（**8,028 行**）、`run.ts`（**3,900 行**）、`runner/toolExecution.ts`（**3,316 行**）、`runner/sessionPersistence.ts`（**2,941 行**）、`runner/blockedOutputPersistence.ts`（**2,110 行**）、`runner/turnResolution.ts`（**2,061 行**）。
  - Python：`src/agents/run_state.py`（**5,944 行**）、`run_internal/turn_resolution.py`（**4,174 行**）、`run_internal/run_loop.py`（**3,296 行**）、`run.py`（**3,002 行**，其中 `AgentRunner._run_impl` **单个函数长达 1,918 行**，`run.py:642-2559`，嵌套缩进深达 8 层 / 32 个空格！）、`run_internal/tool_execution.py`（**2,938 行**）、`run_internal/session_persistence.py`（**2,180 行**）。

在 JS `packages/agents-core/src/runner/runLoop.ts:217-251`（`applyTurnResult`）中，每跑完一步，执行器直接原地覆写 `RunState` 上的十几个下划线半私有字段：

```ts
// packages/agents-core/src/runner/runLoop.ts:217-251
state._commitToolInvocations(turnResult.toolInvocationCommitItems);
state._toolUseTracker.addToolUse(agent, toolsUsed);
state._originalInput = turnResult.originalInput;
state._replaceGeneratedItems(turnResult.generatedItems);
// ...
state._currentStep =
  responseAccepted && turnResult.nextStep.type === 'next_step_final_output'
    ? { ...turnResult.nextStep, responseAccepted: true }
    : turnResult.nextStep;
```

更严重的是，JS `run.ts` 为了兼顾流式与非流式，分别维护了两套各一千多行的平行 `while (true)` 状态机循环：`#runIndividualNonStream`（`run.ts:1254-2348`，**1,095 行，接收 15 个位置参数**）与 `#runStreamLoop`（`run.ts:2353-3569`，**1,217 行**）。每修一个护栏回滚或审批恢复的边界问题，就必须在两套巨型循环里同步增加局部布尔标志位（`continuingInterruptedTurn`、`cancelledOutputRedacted`、`approvedToolCheckpointCompacted`、`approvedToolCheckpointRequiresLocalInputCompaction`、`completedResultPersisted` 等 14+ 个局部布尔开关，`run.ts:1413-1446`）。

### 2.2 把“解释器栈帧”当持久化协议：8,028 行 `runState.ts` 的由来

为什么一个号称“极简”的 SDK 需要 **8,028 行** 来写一个 `RunState` 类？

根因在于：**SDK 没有常驻会话协程，也没有独立的挂起门（`Gate`）持久化表**。当某个工具触发 `needsApproval`（HITL 人工审批）时，`Runner.run()` 只能把 `state._currentStep` 标为 `next_step_interruption` 然后**直接退出函数栈**。为了让调用方能在 Web 请求或进程重启后继续跑，SDK 选择了一条不归路——**通过 `state.toString()` / `RunState.fromString(agent, str)` 把整个运行期解释器的内部可变内存对象全量序列化成一坨巨型 JSON**！

查阅 `packages/agents-core/src/runState.ts:2074-2172`（`SerializedRunState`）与 Python `src/agents/run_state.py:2123-2216`（`to_json`），这坨 JSON 倾倒了惊人的内部执行细节：

1. **27 代 Schema 历史包袱（`$schemaVersion: "1.0" -> "1.26"`）**：
   `runState.ts:213-242` 硬编码维护了从 `'1.0'` 到 `'1.26'` 共 **27 个版本字符串**，外加 30+ 个 `assertSchemaVersionSupports*` 守卫函数与 **2,400+ 行的 `buildRunStateFromJson`（`runState.ts:5600-8028`）** 反序列化考古补丁！任何内部重构（哪怕只是给工具调用加个追踪字段或调整护栏执行顺序）都会变成破坏线上未决审批 JSON 的 Breaking Change。
2. **跨版本与跨语言分裂灾难**：
   Python `src/agents/run_state.py:871-877` 注释直接警告生产集群必须“排空旧 Worker（drain workers）”才能升级 SDK：
   ```python
   """Every save uses schema 1.26, including nested runs and older runs saved again.
   This SDK also reads schemas 1.0 through 1.22 and 1.25. It does not read the preview
   schemas 1.23 and 1.24.
   Older SDKs such as 0.26.1 cannot read 1.26. Before the first 1.26 save, drain workers
   that cannot read it or route 1.26 snapshots to compatible workers."""
   ```
   而 JS `runState.ts:3826-3846` 在 `toJSON()` 末尾又偷偷探测特性将快照自动降级改写为 `'1.24'` 或 `'1.23'`；同时 JS 与 Python 虽然都叫 `$schemaVersion: "1.26"`，字段却分别是 `camelCase` 与 `snake_case`，跨语言完全无法解析。
3. **冗余数据翻倍与 JSON-in-JSON 字符串套娃**：
   单个 `RunState` 快照同时塞入了 `originalInput`、`pendingInput`、**历史上每一轮的完整原始 `modelResponses` 数组**、外加重复的一份 `lastModelResponse` 和完整内部待执行计划 `lastProcessedResponse`（含未执行的 `functions`/`handoffs`/`computerActions`/`shellActions`/`applyPatchActions`）。一旦 `Agent.asTool()` 子智能体内部触发审批，父 `RunState` 直接把子 `RunState.toString()` 得到的 JSON 字符串作为 value 塞进 `pendingAgentToolRuns: Record<string, string>`（`runState.ts:2122, 3361`），形成多层转义的 **JSON-in-JSON 套娃**。
4. **靠数组下标切片 + `JSON.stringify` 相等性证明所有权**：
   为了在反序列化恢复时搞清楚 `_generatedItems` 数组里哪几项属于刚才停住的那步响应，`runState.ts:2329-2448` 引入了 `currentResponseGeneratedItemOwnership`（记录 `generatedItemStartIndex`、`generatedItemEndIndexExclusive`、`interruptionGeneratedItemIndexes`），恢复时逐个下标跑 `JSON.stringify(left) === JSON.stringify(right)`——只要有一处对不上，当场抛不可恢复异常：
   ```text
   UserError: RunState current-response generated-item ownership has an invalid boundary. Start a new run from safe input.
   ```
5. **非事务游标回拨修补外部 `Session`（耗费 5,051 行代码！）**：
   因为 `RunState` 在内存里推进，而外部 `Session` 是独立异步接口，SDK 被迫在 `RunState` 里塞入 `currentTurnPersistedItemCount`、`currentTurnSessionWriteCompactedItemCount`、`currentTurnDeferredSessionItemIndexes`、`currentTurnBlockedSessionStartIndex`、`pendingSessionHistoryTransaction`、`pendingSessionWrite` 等游标偏移量。一旦输出护栏（Output Guardrail）在末尾拦截了响应或中途进入审批，就得去外部 `Session` 里按游标 `popItem()` 回拨或写稀疏补丁——仅 `sessionPersistence.ts`（2,941 行）+ `blockedOutputPersistence.ts`（2,110 行）就为此烧掉了 **5,051 行代码**！

### 2.3 控制语义残缺：无运行中 `Steer/Preempt`、审批禁改参数、崩溃即锁死

用“状态袋快照”驱动运行时，直接导致领域控制动作全面残废：

1. **完全不存在运行中 `Steer` 或单步软抢占 `Preempt`**：
   - `Runner.run()` 执行期间，外部调用方手里只有一把粗糙的 `AbortSignal`（JS）或 `asyncio.Task.cancel()`（Python），一旦触发直接炸毁整次运行。
   - 所谓的 `RunState.addInput()`（JS `runState.ts:3252-3304` / Python `run_state.py:1095-1141`）**只能在 `Runner.run()` 已经暂停退出的静态死快照上**往 `_pendingInput` 塞消息；而且只要快照处于 `responseAccepted === true` 或 `toolUseBehavior === 'stop_on_first_tool'`，调用 `addInput()` 直接抛 `UserError`！
2. **HITL 审批锁死参数指纹，禁止人工改稿放行（No Edit-Before-Approve）**：
   - `getInterruptions()` 刻意返回 `structuredClone` 副本；`packages/agents-core/src/toolInvocation.ts:52-62` 将审批状态强绑定到工具入参的规范化字符串指纹 `getToolInvocationFingerprint`：
     ```ts
     export function getToolInvocationFingerprint(toolName: string, toolCall: ApprovalCapableToolCall): string {
       return stableStringify({
         caller: getCanonicalToolCaller(toolCall),
         type: toolCall.type,
         toolName: canonicalizeToolName(toolName, toolCall),
         payload: getInvocationPayload(toolCall),
       });
     }
     ```
   - 人类在审批界面看到 Agent 拟定的参数差了一点想微调后直接放行？**做不到**——改一个字符就会触发指纹与所有权校验失败拒绝恢复，唯一出路是 `reject(item, { message: "..." })` 花钱让大模型重跑一轮。这与 Personal Agent 的 `Outbox` 改稿直发需求完全背道而驰。
3. **半途崩溃直接判死刑（`_terminal_unrecoverable`）**：
   若本地工具刚执行完尚未走完后续护栏与持久化就发生进程崩溃，重新加载前序 `RunState` 时往往直接命中 `runner/runLoop.ts:160-163`（`'An accepted model response has unfinished local tool work and cannot be resumed safely; start a new run instead'`）或 Python `run_state.py:995` `_terminal_unrecoverable = True`，整轮作废。

### 2.4 Handoff、`previous_response_id` 与原生 `reasoning.encrypted_content` 的连环踩踏

作为 OpenAI 自家官方 SDK，它在对接自家旗舰 **Responses API** 时反而出现了严重的协议割裂：

1. **把 `previous_response_id` 当“服务端独占历史”导致与 Handoff `inputFilter` 水火不容**：
   一旦用户开启了 `conversationId` 或 `previousResponseId`（或 Python 的 `auto_previous_response_id`），同时在 Handoff 上配置了 `inputFilter` 试图裁剪传给子 Agent 的上下文，两套 SDK **当场抛 `UserError` 崩溃**（JS `runner/turnResolution.ts:1907-1914`，Python `run_internal/turn_resolution.py:526-542`）：
   ```ts
   // packages/agents-core/src/runner/turnResolution.ts:1907-1914
   if (inputFilter != null && (state._conversationId || state._previousResponseId)) {
     throw new UserError(
       'Handoff input filters cannot be used with conversationId or previousResponseId because server-managed history cannot be filtered locally...'
     );
   }
   ```
   而在本地历史模式下，Python 默认开启 `nest_handoff_history`（`src/agents/handoffs/history.py:29-50`）把前序对话压成 `<CONVERSATION HISTORY>` 纯文本摘要，导致发给模型的输入列表与写入 `Session` 的真实列表彻底分叉，被迫在 `RunState` 里并排维护 `_generated_items` 和 `_session_items` 加 SHA 摘要索引表 `_nested_history_owned_session_item_refs`！
2. **`reasoning.encrypted_content` 的三重丢失漏洞**：
   - **`store: false` 下漏请求密文**：查阅 JS `packages/agents-openai/src/openaiResponsesModel.ts:1728-1781` 与 Python `src/agents/models/openai_responses.py:1012-1018`，SDK 只会自动为 `web_search` / `file_search` / `code_interpreter` 拼装 `include` 参数，**即便显式设置 `modelSettings.store = false`（零数据留存 / 本地状态主权模式），也绝不自动加入 `'reasoning.encrypted_content'`**！开发者若不手动钻进底层配 `response_include` 和 `reasoningItemIdPolicy: 'omit'`，下一步回传 `rs_...` ID 就会因服务端未落库直接 404 或丢失加密推理链（且 JS `openaiResponsesModel.ts:1780` 的 `...restOfProviderData` 展开顺序还会静默覆盖已拼好的 `include` 数组！）。
   - **官方 Handoff 过滤器亲手删掉 `reasoning`**：JS 官方提供的 `removeAllTools`（`packages/agents-core/src/extensions/handoffFilters.ts:15-30, 59-71`）把 `'reasoning'` 归入 `TOOL_TYPES` 一刀切滤除；Python 官方 `nest_handoff_history`（`handoffs/history.py:44-49`）把 `"reasoning"` 列入 `_SUMMARY_ONLY_INPUT_TYPES` 直接丢弃。
   - **Python 跨模型原地删键**：`OpenAIResponsesModel._clean_item_for_openai`（`models/openai_responses.py:1129-1146`）遇到带 `provider_data` 的 `reasoning` 项直接返回 `None` 丢弃，并对传入的普通 `dict` 直接执行 `del item["id"]`、`del item["provider_data"]` 原地篡改调用方数据！

---

## 3. `codex-rs` 深度解剖：OpenAI 真正的生产级 Domain-Action Actor 内核

与外部 SDK 的窘境形成鲜明反差，`openai/codex`（`codex-rs`）展示了当团队真正严肃构建长周期交互式本地 Agent 时所收敛出的架构形态。

```mermaid
flowchart LR
  subgraph Client["TUI / Desktop / Exec 调用方"]
    Sub["submit(Op)\nTurnInput / Steer / Interrupt / ExecApproval / Compact"]
    NextEv["next_event() -> Event"]
  end

  subgraph Actor["CodexThread 常驻 Actor (codex-rs/core)"]
    SQ["有界 Submission Queue\nasync_channel (cap=512)"]
    Loop["submission_loop (tokio::select!)\n绝不阻塞在慢速 LLM/Tool I/O 上"]
    EQ["Event Queue (EventMsg)"]
    Sess["SessionState (ContextManager)\n+ ActiveTurn 唯一槽"]
    Step["StepContext\nturn_cancellation vs preempt Token"]
  end

  subgraph DualStorage["双层本地持久化"]
    Rollout["权威事件源: sessions/YYYY/MM/DD/rollout-*.jsonl\n(含完整 encrypted_content + phase + ThreadRolledBack)"]
    SQLite["派生投影层: 7 个 sqlx SQLite 库\nstate_5.sqlite / thread_history_1.sqlite / ..."]
  end

  Sub --> SQ --> Loop
  Loop -->|"派生/控制"| Sess --> Step
  Step -->|"流式与状态事件"| EQ --> NextEv
  Sess -->|"1. 顺序追加"| Rollout
  Sess -.->|"2. 在线异步双写 + 启动对账\n(存在跨 await 非原子 RMW 裂缝)"| SQLite
```

### 3.1 SQ / EQ 双队列 Actor 与精确的 `TurnInputMode` 准入协议

在 `codex-rs/core/src/session/mod.rs:495-506, 644` 与 `core/src/session/handlers.rs:697-920` 中：
- **`submission_loop` 永不阻塞**：主循环通过 `tokio::select! { biased; ... }` 监听 `shutdown`、`rx_sub`（容量 512 的提交队列）、`pending_work_wake` 与子 Agent `mailbox`。启动新 `Turn` 时只派生异步任务挂入 `Session.active_turn: Mutex<Option<ActiveTurn>>`，主循环立即回到 `select!` 继续响应运行中控制动作。
- **带 CAS 语义的四模态输入准入（`core/src/session/turn_input.rs:1-355`）**：
  `SubmissionOp::TurnInput` 不再是盲目往数组 `push` 消息，而是显式声明准入意图 `TurnInputMode`：
  1. `StartOrSteer`：空闲则开新 Turn，运行中则实时注入当前活跃 Turn 并回执 `TurnInputSubmission::Steered { turn_id }`；
  2. `StartIfIdle`：若当前已有活跃 Turn，无副作用拒绝，绝不污染上下文；
  3. **`Steer { expected_turn_id }`**：携带乐观并发锚点 `expected_turn_id`（`codex_thread.rs:876-895`）——如果用户在 UI 点击转向的瞬间上一轮恰好刚结束，因为 `turn_id` 失配，转向指令被精准拦截，不会误发成下一轮的新提问！
  4. `ContinueIfIdle { expected_previous_turn_id }`：防止基于过期前序状态的自动续跑。

### 3.2 双重 `CancellationToken` 实现真正的步级软抢占（`Preempt`）与内存零序列化审批

`codex-rs` 最值得借鉴的两项微内核设计：

1. **`turn_cancellation` 与 `preempt` 严格分离（`core/src/session/step_context.rs:54-58` & `session/turn.rs:2200-2207`）**：
   ```rust
   // codex-rs/core/src/session/step_context.rs:54-57
   pub(crate) turn_cancellation: CancellationToken,
   /// Preempts this request and yields its code-mode observations when user input arrives.
   pub(crate) preempt: Option<CancellationToken>,
   ```
   当 `Abort`（`Op::Interrupt`）到达时，触发 `turn_cancellation` 终止整个 Turn；而当运行中收到用户 `Steer` 输入时，`TurnInputQueue::watch_user_input` **仅触发当前 `StepContext` 私有的 `preempt` 令牌**——掐断当前正在等待的模型采样或沙盒步，保留前序已产出的有效观测，并在同一个 Turn 的下一步把新引导语无缝带入模型请求！
2. **内存 `oneshot` 通道挂起 HITL 审批 + `DropGuard` 防泄漏（`core/src/state/turn.rs:182-214`）**：
   工具执行需要审批（`Op::ExecApproval` / `Op::PatchApproval` / MCP Elicitation）时，根本不需要把整个解释器 `JSON.stringify` 吐出去——`TurnState.pending_approvals` 登记一个 `oneshot::Sender<(ReviewDecision, CommandApproval)>`，当前工具协程原地 `await` 对应的 `Receiver`，`ApprovalPrompt` 利用 Rust RAII `Drop` 自动在 Turn 取消或客户端断连时清理悬挂句柄。
3. **客户端主权 `encrypted_content` + 连接级瞬态 `previous_response_id`（`core/src/client.rs:1364-1367, 2635-2680`）**：
   `codex-rs` 默认无条件请求 `include = ["reasoning.encrypted_content"]`（支持时追加 `"output.encrypted_content"`），将完整原生 `ResponseItem`（含密文与 `MessagePhase::Commentary` / `FinalAnswer`）写入本地 `.jsonl` Rollout。而 `previous_response_id` **仅被降级为同一条存活 WebSocket 连接（`ModelClientSession`）上的增量传输缓存**——只要断线重连、触发压缩或执行 `EventMsg::ThreadRolledBack { num_turns }` 逻辑回滚，立刻切换回 `previous_response_id: None` 发送本地权威历史，一举解开了官方 JS/Python SDK 死锁的历史所有权悖论！

---

## 4. 快慢引擎与 SQLite 工程审计：两套体系各自暴露的反模式

### 4.1 `openai-agents-python` 四套 SQLite Session 的低级工程事故

`openai-agents-js` 完全没有内置 SQLite 存储；`openai-agents-python` 则先后堆叠了 `SQLiteSession`（585 行）、`AsyncSQLiteSession`（549 行）、`SQLAlchemySession`（685 行）与 `AdvancedSQLiteSession`（2,238 行）四套实现，代码取证暴露出教科书级的 SQLite 误用：

| 审计项 | 实测真相与精确代码位置 | 后果 |
| :--- | :--- | :--- |
| **`PRAGMA foreign_keys`** | **全员漏开（恒为 `OFF`）！** `sqlite_session.py:249` 和 `async_sqlite_session.py:88` 在建表 DDL 里隆重声明了 `FOREIGN KEY (session_id) REFERENCES ... ON DELETE CASCADE`，但 4 套实现**无一执行 `PRAGMA foreign_keys = ON`**！（`advanced_sqlite_session.py:669` 注释甚至承认外键没开，只能手写多表 DELETE 和 Trigger 补救。） | `ON DELETE CASCADE` 100% 沦为死代码，删除会话极易残留孤儿消息行。 |
| **`PRAGMA synchronous`** | 4 套实现均开启了 `PRAGMA journal_mode=WAL`，但**全部未设置 `PRAGMA synchronous=NORMAL`**。 | 停留在默认的 `FULL (2)`，每次写提交承受多余的 WAL `fsync` 延迟。 |
| **`PRAGMA busy_timeout`** | `sqlite_session.py:212` 与 `async_sqlite_session.py:155` **只执行 `SELECT` 读取 `PRAGMA busy_timeout`，从未执行 `SET`**（仅靠 Python `sqlite3.connect` 默认 5s 超时；唯 `SQLAlchemySession` 设了 5000ms）。 | 锁等待语义隐式依赖驱动默认值。 |
| **WAL 并发被全局锁自宫** | `SQLiteSession`（`sqlite_session.py:72, 166-208, 300`）一方面大费周章用 `threading.local()` 给每个线程池 Worker 开独立连接（还手写 `_close_connections_from_exited_threads()` 回收僵尸线程连接），另一方面却给文件配了一把类级全局 `threading.RLock()`，**连纯只读 `get_items()` 都全程锁死这把互斥锁**！ | 彻底阉割了 SQLite WAL 的多读一写并发能力，且每次 `asyncio.to_thread` 跨线程调度平白增加毫秒级开销。 |
| **协程内 `sleep(0.01)` 自旋锁** | `SQLAlchemySession`（`sqlalchemy_session.py:298-311`）在 `async def` 里手写 `while not lock.acquire(blocking=False): await asyncio.sleep(0.01)  # noqa: ASYNC110` 轮询抢 `threading.Lock`！ | 典型的 Vibe-Coding 异步/线程混用坏味道，人为注入 10ms 级延迟抖动。 |
| **`DEFERRED` 事务升级死锁** | `SQLAlchemySession._lock_session`（`sqlalchemy_session.py:417-427`）因 `sess.begin()` 默认开启 `DEFERRED` 事务，先读后写会立即触发不走 `busy_timeout` 的 `SQLITE_BUSY` 锁升级失败，只能靠先跑一条无意义的 `UPDATE agent_sessions SET updated_at = updated_at WHERE session_id = ?` 空写抢锁 + 外层指数退避 sleep 重试！ | 不使用同步 `BEGIN IMMEDIATE` 的直接代价。 |
| **标识符裸拼与奇葩校验** | 表名全程 f-string 无引号裸拼 `f"CREATE TABLE ... {self.sessions_table}"`；`AdvancedSQLiteSession._resolve_table_identifier`（`advanced_sqlite_session.py:267-296`）不写正则校验标识符，反而挂 `conn.set_authorizer` 试跑 `SELECT * FROM {identifier} LIMIT 0` 去探测表名！ | 过度复杂的奇技淫巧。 |

### 4.2 `codex-rs/state`：从单库锁争用拆成 7 个 `.sqlite` 库与双写竞态

`codex-rs` 在 SQLite 基础素养上远高于 Python SDK（本地盘显式配置 `WAL` + `synchronous = NORMAL` + `busy_timeout = 5s` + `BEGIN IMMEDIATE`；甚至专门写了 `codex_file_system::is_nfs` 与 15KB 的 `nfs_migration.rs`，在检测到 NFS 网络挂载时自动退回 `DELETE` + `synchronous = EXTRA` 防止 `-shm` 损坏）。但它依然在**快慢引擎边界与双写拓扑**上踩了三个大坑：

1. **把高频日志塞进主库导致写锁死磕，被迫历经 64 次迁移拆成 7 个 `.sqlite` 文件**：
   翻阅 `codex-rs/state/src/sqlite.rs:50-163` 与 `migrations/0001..0064` 可以看到清晰的演进伤疤：磁盘上并排躺着 `state_5.sqlite`、`logs_2.sqlite`、`goals_1.sqlite`、`memories_1.sqlite`、`memories_v2_1.sqlite`、`queue_1.sqlite`、`thread_history_1.sqlite`（文件名里的数字就是推倒重建的代数！）。最初 `logs`（`0002`）、`memories`（`0006`）、`agent_jobs`（`0014`）全塞在主 `state` 库里，高频日志写入严重阻塞前台会话更新，最终被迫在 `0023_drop_logs.sql`、`0035_drop_memory_tables.sql`、`0042_drop_agent_jobs.sql` 中逐个删表拆库。
2. **每个异步 `SqlitePool` 开 5 个连接 → 单进程派生 25~35 个 OS 线程互相争抢单写锁**：
   `codex-rs/state/src/sqlite/connection.rs:50` 对每个可写 `sqlx::SqlitePool` 配置了 `max_connections(5)`。因为 `sqlx-sqlite` 每个连接独占一个后台阻塞工作线程，5~7 个库直接拉起 25~35 个线程；而 SQLite 同一时刻只允许 1 个写者，同池 5 个连接并发写除了互相撞出 `SQLITE_BUSY` 触发 `busy_retry.rs` 里的 `100ms / 200ms` 睡眠重试外，没有任何正收益。
3. **`.jsonl` 与 SQLite 跨 `await` 非原子读-改-写（Stale Writeback）逼出满屏 SQL `COALESCE` 创可贴**：
   看 `codex-rs/state/src/runtime/threads.rs:1107-1152` 的 `apply_rollout_items`：
   ```rust
   let existing_metadata = self.get_thread(thread_id).await?; // 连接 1：裸 SELECT
   // ... 内存合并 rollout items ...
   let updated_at = match updated_at_override {
       Some(updated_at) => Some(updated_at),
       None => file_modified_time_utc(metadata.rollout_path.as_path()).await, // 跨 await 调异步 fs::metadata！
   };
   self.upsert_thread(&metadata).await?; // 连接 2：41 列全量 INSERT ON CONFLICT DO UPDATE（连续 57 个 .bind()！）
   if let Some(memory_mode) = extract_memory_mode(items) {
       self.set_thread_memory_mode(thread_id, memory_mode.as_str()).await?; // 连接 3：再次独立 UPDATE
   }
   ```
   读、异步文件 `stat`、全量 41 列覆盖写完全不在同一个 `BEGIN IMMEDIATE` 事务内！当后台 `.jsonl` 回填协程（`backfill`）与用户前台改标题/归档/更新 Git 状态并发交错时，旧快照立刻发生 Stale Writeback 覆盖新状态。团队被迫在 `threads.rs:944-1033` 的 `ON CONFLICT DO UPDATE` 里逐列贴满 `CASE WHEN` 与 `COALESCE` 补丁（注释原话：`// that read/modify/write is not atomic. Preserve non-null SQLite git fields here...`），但没贴补丁的 `archived`、`title`、`tokens_used` 等列至今仍会被 `excluded.*` 无条件覆写；且 `Session::persist_rollout_items`（`core/src/session/mod.rs:5831-5865`）写盘失败只打 `error!` 返回 `false`，外层所有调用点全部忽略返回值，静默产生内存与持久态漂移。

---

## 5. 对 `chatter` 架构设计的直接启示

1. **坚决抵制 `RunState` 执行栈序列化路线**：挂起门（`Gate` / `Approval` / `Outbox`）在持久层只应保存**领域级意图与最小恢复锚点**，运行期协程、`AbortController` 与流归约缓冲在 `Attempt` 终结或进程退出时即完即毁，绝不把解释器局部栈帧暴露为跨版本持久化 Schema。
2. **吸纳 `codex-rs` 的步级 `preempt` 与带 `expected_attempt_id` 的 `Steer` CAS 准入**：将“取消整轮（`Abort`）”与“掐断当前步保前序成果继续（`Preempt`）”分成两套独立的作用域中断句柄；所有运行中干预动作显式寻址目标 `attemptId`，从协议根源消灭跨回合误投递。
3. **坚持客户端持有完整原生密文（`encrypted_content` / `thought_signature`），将远端 `previous_response_id` 严格降格为可选瞬态传输优化**：绝不让服务端会话 ID 绑架本地分支裁剪、冷折叠与跨分叉回退。
4. **用单写者同步 `DatabaseSync` 短事务消除 `codex-rs` 的异步池内耗与跨 `await` RMW 裂缝**：高频日志与流式 delta 严禁进核心状态库；状态跃迁的“读取校验 + 推进写回”必须在同一个几十微秒、零 `await` 的同步 `BEGIN IMMEDIATE` 闭包内一步完成，从物理上消灭 35 个 `sqlx` 线程争锁与 `COALESCE` 创可贴。

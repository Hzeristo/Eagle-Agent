# 全 Agent 事件驱动架构规范：闭合代数、按需活化信箱与零胶水流管道

状态：Architecture Locked（Slice 5.7+ Pre-Coding Event Contract）  
日期：2026-11-29  
关联基线：[personal-agent-v5-design.md](./personal-agent-v5-design.md)（Schema v5.0 总纲）、[daemon-architecture-design.md](./daemon-architecture-design.md)（同心三环与安全红线）、[implementation-plan.md](./implementation-plan.md)（批次计划与清理清单）

---

## 1. 设计准则与冗余机制裁剪

### 1.1 事件准入判准与 `Thread` 术语边界
- **`Thread` 术语澄清**：本规范及全仓库中的 `Thread` 统一指**一条持久化的 Agent 会话与执行串**（对应独立日志 `threads/<threadId>/turns.jsonl` 与虚拟控制块 `AgentCell`），**绝非操作系统层面的多线程（`worker_threads`）**。在运行期，活跃执行串仅作为单进程 Node.js 事件循环上的轻量 `Effect Fiber` 按需调度，处于 `Idle` 或 `Suspended` 时占 `0` 个 Fiber 与 `0` 个内存队列。
- **事件准入判准**：一个状态变化只有满足以下条件时，才允许建模为跨模块事件：**系统内存在另一个独立的异步执行单元或外部客户端视图，必须因该变化发生而改变自身控制流或状态投影。**

纯统计、日志、离线审计素材（如单次记忆读取、网页快照落盘、Token 扣减）一律走 `turns.jsonl` 原生记录或 `Effect` 可观测性切面（`Tracer` / `Metric`），禁止伪装成总线事件制造投影胶水。

### 1.2 从源头物理裁剪的六类历史冗余机制
在编写任何 Slice 5.7 代码前，先从架构上永久废除以下六套由单会话 CLI 与早期多物种假设衍生的机制（完整 22 个旧源码/提示词/测试文件删除清单见 [implementation-plan.md](./implementation-plan.md) §3）：

1. **废除 `SubscriptionRouter`、`subscriptions` 表与 `<scope_event>`**：
   常驻根线程感知 `BOARD.md` 变化仅需在步首比较 `thread.seenBoardRev < board.headRev` 纯函数生成 `<board_delta>`（零事件路由）；子线程方向调整由父线程或人类显式 `steer` 完成，不再维护 M:N 作用域订阅表。
2. **废除 `TriggerBatcher`、`signals` 表、`<trigger_batch>` 与 `stage_silent / promote`**：
   子线程委派默认通过父线程未决工具调用 `pendingCallId -> function_result` 同步闭环；显式脱钩后台运行的子线程在完结或提问时，直接向父线程 `Mailbox` 投递一条标准 `Submit` 命令（未来主动例程产出的待审草案进入 `Action Outbox`，不设独立的待晋升信号队列）。
3. **压平 `bots`、`epochs`、`jobs`、`dream` 多物种拆分与多级目录**：
   全系统仅保留单一 `threads` 表与扁平日志路径 `threads/<threadId>/turns.jsonl`。不仅废除 `Worker/Job` 第二物种，同时废除 `DreamRunner`（`actor: "dream"` / `registerEphemeralRun` / `dream.lock`）第三执行物种——记忆巩固降维为薄快照/简报纯函数 + 标准系统 `Thread`；“无感换帧”简化为推进线程上的 `contextStartTurnId` 游标与 `frozenInstructions` 快照。
4. **废除同步流式 `POST /say`、局部 SSE 流及专用 `<neutral_review_packet>` 动作**：
   写操作全部改为微秒级入信箱即返回 `202 Accepted`（CQRS 命令端）；流式观测收敛至全系统唯一一条 `GET /api/events` SSE 通道，物理删除 `driveBotTurnStream`。面向大模型暴露的子执行串工具统一锁定为 **`subagent`**（`action: "spawn" | "send" | "steer" | "abort" | "inspect"`）配 `ask_parent` 与 `await_threads`；跨模型去身份盲审直接通过派生异构强模型隔离 Subagent（`subagent` `spawn` 指定跨供应商 `provider / model`、`mountPersonalMemory: false`、仅挂载一手证据 `refs`，拥有独立单供应商 `turns.jsonl`）完成，彻底删除专用 `<neutral_review_packet>` 信封、`sayNeutralReview` 与 `/review` 路由。
5. **废除旁路摘要模型（`title.ts` / `turn.digest` / `session.titled`）与 `# Following` 假拆分**：
   彻底删除轮末暗中追加日志的旁路摘要 LLM、`titleModel`、单会话标题记录以及拼回同一字符串的 `# System / # Following` 拆分链；`turns.jsonl` 严格只剩 `session.created` 与 `turn.committed` 两种确定性记录，冷轮折叠 100% 依赖 0-Token 机械工具桩 + 按需 `recall`（全仓 `Inline & Spill` 默认内联预算统一收敛为 `DEFAULT_INLINE_CHAR_BUDGET = 2_400` 字符）。
6. **废除 `memory/` 内第二套 SQLite（`memory-index.sqlite`）、薄客户端直连 `@mas-chat/storage`、`backends` 越权拼装及全量 `<live_state>` `<bots>` 注入**：
   `state.sqlite` 作为全系统唯一微秒级内核库由 `@mas-chat/storage` → `@mas-chat/daemon-core` → `apps/daemon` 独占持有；`MemoryStore` 改用 `(mtimeMs, size)` 指纹纯内存解析缓存，保持 `memory/` 零二进制污染；薄客户端 `apps/cli` 与 `apps/web` 彻底卸除 `@mas-chat/storage` 依赖；`@mas-chat/backends` 退回纯传输注册表，`ToolHost` 装配与单一顶层 `SnapshotStore` 收归 `daemon-core`；当前执行串无在途后台 Subagent 时 `<live_state>` 保持 0 字节零注入，重复调用守卫直接内聚进 `TurnChannel`（物理删除独立 `watchdog.ts`）。

### 1.3 Slice 5.7 施工零迁就准则（宁残缺勿胶水）
Slice 5.7 执行期间，**架构纯度高于一切外围功能完整度**：允许外围非核心功能暂时残缺留白；绑定已删旧架构假设的存量测试直接物理删除或按新契约重写，**绝对禁止为迁就陈旧代码或凑绿旧测试编写任何兼容垫片、双向转换胶水、伪造默认字段或双轨分支**，同时确保保留在仓内的测试集与 `pnpm test`（含 AST Gates 1–9）100% 全绿退出。

---

## 2. 无全局队列的三层响应式拓扑（Level-Triggered State over Global Queues）

系统**不设任何全局事件消息队列（无论内存或 SQLite）**，也不设持久化信箱表或持久化事件环形表：
- **内部协调走水平触发状态（Level-Triggered）**：跨线程汇合直接观察目标子线程的 `SubscriptionRef<CellState>`（及重启兜底的 `threads` 表当前行），白板同步直接比对 `seenBoardRev < board.headRev` 版本水位——从原理上免疫边沿队列“先跑完、后订阅”的漏唤醒竞态与全局队头阻塞；
- **命令缓冲走按需局部内存队列**：仅在线程活跃期间于该 `AgentCell` 内部持有轻量内存 `Queue<ThreadCommand>`（`inflight.json` 负责在途轮崩溃恢复，`threads` 表负责 `Suspended` 态持久化，无需额外的 `mailbox_messages` 表）；
- **对外同步走纯内存 `PubSub`**：`WorkspaceEvent` 仅经内存 `PubSub`（带进程 `bootId` 与内存 `ReplayWindow`）扇出至 SSE，零磁盘写入；守护进程重启或游标滑出内存窗口时，客户端直接拉取一次最新状态快照对齐。

```text
  [ Web Workbench / Thin CLI / OS File Watcher / WakeClock ]
       │                                           ▲
       │ 1. CQRS Write (202 Accepted)              │ 4. Single SSE Stream (GET /api/events)
       ▼    ThreadCommand (5 tags)                 │    WorkspaceEvent (4 tags, RAM PubSub)
┌──────────────────────────────────────────────────┴──────────────────────────────────────┐
│ Layer 4 Kernel (@mas-chat/daemon-core)                                                  │
│                                                                                         │
│  ┌─────────────────────────┐     SubscriptionRef.changes     ┌───────────────────────┐  │
│  │ Per-Cell RAM Queue      │ ◄──── (ResolveCall on Gate) ─── │ SubscriptionRef       │  │
│  │ (Allocated ONLY active) │                                 │ <CellState> per Thread│  │
│  └────────────┬────────────┘                                 └───────────▲───────────┘  │
│               │ Managed by FiberMap<ThreadId>                            │              │
│               ▼ (Virtual Actor: 0 Fiber & 0 Queue when Idle/Suspended)   │              │
│  ┌───────────────────────────────────────────────────────────────────────┴───────────┐  │
│  │ AgentCell Loop (Match.tagsExhaustive(state, command))                             │  │
│  │   └─► runScopedCellBurst(TurnChannel)  [YieldGateSignal -> Close Scope -> 0 RAM]  │  │
│  └───────────────────────────┬───────────────────────────────────────────────────────┘  │
└──────────────────────────────┼──────────────────────────────────────────────────────────┘
                               │ Stream<ProviderFrame> / Open & Cancel
                               ▼
            Layer 2 Thin SDK Adapters (runtime-openai / runtime-gemini)
```

---

## 3. 闭合事件与状态代数（`@mas-chat/protocol` 单一真源）

所有跨层代数类型、标识符校验 Schema（`SafeIdSchema` / `assertSafeId`）与客户端纯展示快照 DTO（`ThreadSummarySnapshot`、`BoardSnapshotDto`、`UsageSummaryDto`）统一在 Layer 0 `@mas-chat/protocol` 中以 `Data.TaggedEnum` 与 `Effect.Schema` 定义，确保薄客户端 `apps/cli`、`apps/web` 与路由解码层无需依赖 `@mas-chat/storage`，严禁在下游各包重新包装或使用无 Schema 约束的 `JsonObject` 信封。

### 3.1 线程状态与 OS 进度面（`CellState` & `WaitChannel`）

```ts
export type WaitChannel = Data.TaggedEnum<{
  ProviderTtft:   {};                                                   // 等待首包或推理思考中
  ProviderStream: { readonly cursor?: string | number };                // 正在接收流式输出
  ToolIo:         { readonly toolName: string; readonly count: number };// 等待本地工具 I/O
  SandboxCpu:     { readonly pid: number; readonly utimeMs: number };   // [Slice 6] 沙盒真实 CPU 时间采样
  Gate:           { readonly watchId?: string };                        // 零内存挂起等待外部条件
}>;

export interface RetiredWork {
  readonly completedSteps: number;
  readonly uniqueDocsRead: number;
  readonly artifactsWritten: number;
  readonly stateCommits: number;
}

export type ThreadGateSpec = Data.TaggedEnum<{
  All:            { readonly threadIds: readonly string[] };
  Quorum:         { readonly threadIds: readonly string[]; readonly required: number };
  FirstSuspended: { readonly threadIds: readonly string[] }; // 任一子线程提问或结案即唤醒父线程
}>;

export type SuspendReason = Data.TaggedEnum<{
  AskingParent:     { readonly question: string; readonly options?: readonly string[]; readonly refs?: readonly EntityRef[] };
  AskingUser:       { readonly question: string; readonly options?: readonly string[] };
  AwaitingThreads:  { readonly gate: ThreadGateSpec };
  AwaitingApproval: { readonly ticketId: string; readonly actionSummary: string }; // [Slice 8]
}>;

export type ThreadExitKind =
  | "completed"
  | "stalled"
  | "cancelled"
  | "budget_exhausted"
  | "faulted";

export type CellState = Data.TaggedEnum<{
  Idle:      { readonly turnCount: number };
  Queued:    { readonly pendingCount: number };
  Running:   { readonly turnId: string; readonly stepIndex: number; readonly wchan: WaitChannel; readonly retired: RetiredWork };
  Suspended: { readonly turnId: string; readonly pendingCallId: string; readonly reason: SuspendReason; readonly deadlineAt?: string };
  Archived:  { readonly exitKind: ThreadExitKind; readonly diagnostic?: ErrorRecord };
}>;
```

### 3.2 线程信箱命令（`ThreadCommand` —— 全系统仅 5 个变体）

```ts
export type BusySubmitPolicy =
  | "coalesce_or_steer" // 默认：首步未出字则无感合并重发，已出字则转步边界 <steer_update>
  | "steer"             // 推入步边界缓冲
  | "preempt"           // 中断当前单步，保留前序已封存步缓存并注入新指令
  | "queue";            // 严格排在本轮结束后作为新轮输入

export type ThreadCommand = Data.TaggedEnum<{
  Submit: {
    readonly commandId: string;
    readonly prompt: string;
    readonly source: "user" | "parent" | "schedule" | "workflow";
    readonly refs?: readonly EntityRef[];
    readonly busyPolicy: BusySubmitPolicy;
    readonly rollover?: boolean;        // 用户显式换帧：推进 contextStartTurnId 并刷新 frozenInstructions（零 <prior_epoch_cushion>）
    readonly autoHop?: number;
  };
  Interrupt: {
    readonly commandId: string;
    readonly mode: "coalesce" | "preempt_step" | "abort_turn";
    readonly text?: string;
    readonly actorId: string;
  };
  ResolveCall: {
    readonly commandId: string;
    readonly callId: string;
    readonly output: JsonObject;
    readonly source: "parent" | "user" | "watch" | "approval" | "timeout";
  };
  Rewind: {
    readonly commandId: string;
    readonly toTurnId: string;          // 仅限人工调用：回拨 headTurnId 指针，原始 turns.jsonl 不删改
    readonly resetContextStart?: boolean;
  };
  Archive: {
    readonly commandId: string;
    readonly exitKind?: ThreadExitKind;
  };
}>;
```

**命令裁决完备性（消除客户端 TOCTOU `409` 竞态）**：
客户端无需先猜测 `Thread` 当前处于 `Idle`、`Running` 还是 `Suspended` 再挑选不同 URL。同一条 `Submit` 或 `ResolveCall` 进入该执行串的单写者循环后，由 `(CellState, ThreadCommand)` 纯函数穷尽表原子裁决：
- `Idle` + `Submit` → 若 `rollover === true`（或命中静默过期 / `> 240k` 字符换帧条件），先将 `contextStartTurnId` 推进至新轮起点并按最新 `MEMORY.md + BOARD.md` 刷新 `frozenInstructions`（零 `<prior_epoch_cushion>` 垫片，旧帧细节按需 `recall`），随后进入 `Running` 开启新轮；
- `Running` + `Submit(coalesce_or_steer)` → 若 `rollover === true` 则自动排入本轮结束后的下一帧新轮，否则当 `stepIndex === 0 && visibleChars === 0` 自动走 Gear 1 合流，已出字则无损转为当前轮 Gear 2 `steer`；
- `Suspended(AskingParent | AskingUser)` + `Submit`（人类在输入框直接打字回复）→ 自动等价转换为对当前 `pendingCallId` 的 `ResolveCall`，原地续跑；
- `Running` + `Rewind` → 先执行 `abort_turn` 收束当前在途轮，再原子回拨 `headTurnId`。

### 3.3 单轮流转换器与统一工具挂起（`TurnChannel` & `ToolOutcome`）

本地工具执行结果统一建模为二元和类型，不再按工具名硬编码特判，且 `YieldGateSignal` 与 `runScopedCellBurst` 统一下沉至 **Layer 0 `@mas-chat/protocol`**（彻底废除早期 Layer 4 `effect-kernel.ts` 中的 `CellGateSpec` 与文档残留的 `CellSuspendEffect`）：

```ts
export type ToolOutcome = Data.TaggedEnum<{
  Immediate: { readonly output: JsonObject };
  Deferred:  { readonly reason: SuspendReason; readonly deadlineMs?: number };
}>;

export class YieldGateSignal extends Data.TaggedError("YieldGateSignal")<{
  readonly callId: string;
  readonly reason: SuspendReason;
  readonly deadlineAt?: string;
}> {}
```

- **纯函数单轮转换器（`TurnChannel`）、Layer 2/3 零存储解耦与原生结构保真**：
  Layer 2（`@mas-chat/runtime-openai`、`@mas-chat/runtime-gemini`）与 Layer 3（`@mas-chat/backends`）**完全不持有 `TurnRunStore` 且不在 `dependencies / devDependencies` 中依赖 `@mas-chat/storage`**；Layer 2 仅负责将官方 SDK 流块映射为标准 `ProviderFrame`（`Created | ReasoningDelta | TextDelta | FunctionCalls | StepCompleted | Disconnected | Failed`）及执行各后端原生请求拼装、`open / resume / cancel`（其中 `StepCompleted` 原封不动携带各后端无损原生 `NativeItem[]`——含 OpenAI `encrypted_content`/`phase` 与 Gemini `ThoughtStep.signature`——及分供应商游标，绝不压平为最小公分母消息）；单轮状态推进、连续 `read_only` 工具并发批次、`identicalCallStreak >= 3` 重复调用熔断、`<steer_update>` 排空与 `inflight.json` 5 个里程碑落盘点全部收口至 `@mas-chat/protocol` 单一 `TurnChannel`，由 Layer 4 `AgentCell` 注入 `RunJournalStore` 持久化端口驱动。
- **代数中断冷挂起（Layer 0 `YieldGateSignal` + `runScopedCellBurst`）**：
  当任意工具返回 `ToolOutcome.Deferred({ reason, deadlineMs })` 时，`TurnChannel` 先将包含该未决 `function_call(callId)` 的前缀刷入 `inflight.json`，随即触发 `YieldGateSignal({ callId, reason, deadlineAt })`。外层 `runScopedCellBurst` 捕获信号并逆序关闭当前运行 `Scope`（释放网络连接、计时器与沙盒子进程，归零运行内存），将 `SubscriptionRef<CellState>` 翻转为 `Suspended({ turnId, pendingCallId: callId, reason, deadlineAt })`。

### 3.4 对外唯一同步事件流（`WorkspaceEvent` —— 全系统仅 4 个变体）

守护进程 `GET /api/events`（W3C SSE）是面向 `apps/web` 与 `apps/cli` 的**唯一流式出口**，事件代数严格封顶为以下 4 个标签：

```ts
export type TurnStreamDeltaPayload = Data.TaggedEnum<{
  Reasoning:    { readonly stepIndex: number; readonly itemId: string; readonly text: string };
  AssistantText:{ readonly stepIndex: number; readonly itemId: string; readonly phase: "commentary" | "final_answer"; readonly text: string };
  ToolActivity: { readonly callId: string; readonly toolName: string; readonly phase: "started" | "subcall" | "completed"; readonly summary?: string };
}>;

export type WorkspaceEvent = Data.TaggedEnum<{
  // 1. 线程状态/进度/回退/归档快照变更（带持久化单调 seq）
  ThreadStateChanged: {
    readonly seq: number;
    readonly at: string;
    readonly causationCommandId?: string;
    readonly thread: ThreadSummarySnapshot; // 含 state (含 wchan & retired), headTurnId, parentThreadId
  };

  // 2. 单轮高频流式增量（纯内存瞬态帧，不占持久化 seq，零磁盘写入）
  TurnStreamDelta: {
    readonly at: string;
    readonly threadId: string;
    readonly turnId: string;
    readonly delta: TurnStreamDeltaPayload;
  };

  // 3. 单轮封存完成（带持久化单调 seq，turns.jsonl 追加成功后发射一次）
  TurnCommitted: {
    readonly seq: number;
    readonly at: string;
    readonly causationCommandId?: string;
    readonly threadId: string;
    readonly turn: ProjectedTurn;
    readonly usage?: TurnUsageSummary;
  };

  // 4. 共享工作区资源变更（带持久化单调 seq：白板合并、外部改盘、Dream、Outbox/Approval）
  WorkspaceResourceChanged: {
    readonly seq: number;
    readonly at: string;
    readonly resource: "board" | "memory" | "prompts" | "outbox" | "approval";
    readonly revisionOrId: number | string;
    readonly author?: string;
    readonly changedKeys?: readonly string[];
  };
}>;
```

**纯内存传输与快照兜底契约（零事件落盘开销）**：
- 序号与重放窗口：`ThreadStateChanged`、`TurnCommitted` 与 `WorkspaceResourceChanged` 共享当次进程（`bootId`）内的内存单调序号 `seq`，缓存在 `PubSub.makeAtomicBounded({ capacity, replay: 512 })` 的内存 `ReplayWindow` 中以吸收短暂网络闪断；`TurnStreamDelta` 为纯实时流帧，不进入重放窗口，全链路**不在 SQLite 中建立任何事件队列表**。
- 客户端恢复：Web 工作台首次加载获取一次初始快照与 `(bootId, latestSeq)`，随后订阅 `GET /api/events?afterSeq=latestSeq` 进行纯函数 `(store, event) => nextStore` 折叠（若 `bootId` 变化或游标滑出内存窗口，重新拉取一次快照覆盖即可）；CLI 执行交互命令时，先 `POST /api/threads/:id/commands` 取得 `commandId`，再连接 `GET /api/events?threadId=:id&afterSeq=...` 实时渲染 `TurnStreamDelta`，直至收到匹配的 `TurnCommitted` 或 `ThreadStateChanged(Suspended)` 即干净退出。

---

## 4. Virtual Actor 生命周期、响应式汇合与外部文件感知

### 4.1 `FiberMap<ThreadId>` 按需活化（零空闲 Fiber、零空闲队列）
- 内核维护单个 `FiberMap<ThreadId>` 托管当前正在执行单轮的活跃线程。
- 处于 `Idle`、`Suspended` 或 `Archived` 的线程在内存中**占 0 个 Fiber 与 0 个 `Queue`**（`Suspended` 状态直接保存在 `threads` 表行中，在途单轮恢复点保存在 `inflight.json` 中）。
- 当 `Submit`（针对 `Idle`）或 `ResolveCall`（针对 `Suspended`）到达时，直接在 `FiberMap` 中按需活化该线程执行循环并分配其局部内存 `Queue<ThreadCommand>`（仅用于暂存运行期间以 `busyPolicy: "queue"` 追加的下一轮跟进消息）；一旦局部内存队列排空且收敛至 `Idle / Suspended / Archived`，Fiber 自动退出并释放局部队列与 `Scope`。

### 4.2 `SubscriptionRef<CellState>` 跨线程响应式监听（零轮询）
- 父线程调用 `await_threads({ gate })` 挂起后，内核根据 `ThreadGateSpec` 直接对目标子线程的 `SubscriptionRef<CellState>.changes` 进行 `Stream` 组合：
  - `All`: 所有目标子线程进入 `Idle`（已完成当前委派轮）或 `Archived`；
  - `Quorum(k)`: 至少 `k` 个目标子线程完结；
  - `FirstSuspended`: 任一子线程进入 `Suspended(AskingParent)` 或完结时立即触发。
- 条件满足瞬间，监听流自动将子线程摘要（经 `≤ 2,400` 字符 `Inline & Spill` 截断并附 `thread:<id>` 引用）封装为 `ThreadCommand.ResolveCall` 写入父线程信箱并唤醒父线程；同时删除 `thread_watches` 持久化边。
- **防后台自激**：脱钩后台子线程或定时任务向常驻根线程投递非人工 `Submit` 时，携带递增的 `autoHop` 计数（人类真实输入重置 `autoHop = 0`）；若连续自动唤醒 `autoHop >= 3`，仅更新子线程状态而不自动拉起父线程新轮。

### 4.3 受管白板/记忆变更双通道收口（内核受管写 ⊕ 外部编辑 `fs.watch`）
- **内部工具与 HTTP 写操作统一走 `DaemonKernel` 受管方法**：由于 `*Store` 严禁携带 `onXxx` 回调（Gate 9），模型工具与 `apps/daemon` HTTP 路由严禁绕过内核直接裸调 `boardStore / memoryStore` 写方法，一律调用 `DaemonKernel` 受管 `Effect` 写入口——在单次操作内完成原子写盘、登记守护进程自写 `(mtimeMs, size)` 指纹、按需记录 `board_user_override` 摩擦，并立即向 `PubSub` 发射 `WorkspaceResourceChanged`。
- **外部编辑器改盘监听流**：对 `<MAS_CHAT_DATA_DIR>/board/BOARD.md`、`memory/` 与 `prompts/` 挂载单个基于 `fs.watch` + `Stream.debounce("300 millis")` 的作用域文件流，过滤上述已登记的守护进程自写回声指纹；当检测到用户在外部编辑器直接保存文件时，立即同步版本号、发射 `WorkspaceResourceChanged({ author: "external_fs" })`，并对 `BOARD.md` 写入 `board_user_override` 至 `friction_events`。

---

## 5. 函数式可观测性切面与防胶水 AST 门禁

### 5.1 旁路可观测性 `Layer`（将记账移出控制流）
`AgentCell` 与 `BoardStore` / `MemoryStore` 内部禁止手写散落的记账调用与观察者回调：
1. **封轮一站式派生（`JournalCommitSink`）**：单轮向 `threads/<threadId>/turns.jsonl` 追加成功后，由持久化 `Layer` 在单次 SQLite 事务内同步写入 `usage_ledger`、`turns_fts` 与 `entity_edges`（从本轮原生工具调用与文本提取 `doc:/mem:/artifact:/thread:` 引用边），并发射 `WorkspaceEvent.TurnCommitted`。
2. **仅记录真实纠偏摩擦（`friction_events`）**：删除高频无意义的在线 `recall_hit` 写入；仅在发生人类干预纠偏（`Interrupt(coalesce | preempt_step)`、`Rewind`、外部或人工覆写 `BOARD.md`、驳回子线程/草稿/审批）时记录 `friction_events`。离线 `Dream` 巩固直接作为标准系统 `Thread` 消费增量 `turns.jsonl` 与未消费 `friction_events`。
3. **运行期指标与追踪**：调用链耗时、重试次数、缓存命中率与活跃 `Fiber` 数统一通过 `Effect.withSpan` 与 `Metric.*` 采集。

### 5.2 静态 AST 门禁（`architecture-dag.test.ts` Gates 6–9）
除既有的分层依赖与厂商 SDK 隔离门禁（Gates 1–6）外，新增三道门禁防止胶水代码回潮：
- **Gate 7（穷尽模式匹配）**：协议与内核状态模块严禁对 `Data.TaggedEnum` 的 `_tag` 编写级联 `if / else` 或带模糊 `default` 的 `switch`，强制经 `Match.tagsExhaustive` 处理。
- **Gate 8（虚拟化时钟主权）**：`Layer 0–4` 及服务端 `apps/daemon`、`apps/cli` 生产源码严禁裸调 `setTimeout` / `setInterval`（仅 `SleepWakeMonitor` 物理休眠跳变探针单点豁免），统一走 `Effect` `Schedule` + `Clock`。
- **Gate 9（零 `*Store` 观察者回调、薄客户端隔离与单一事件出口）**：禁止在 `@mas-chat/storage`、`@mas-chat/memory`、`@mas-chat/web-tools` 的 `*Store` / 数据库连接构造选项中声明 `onXxx` 回调钩子（如已废除的 `onTurnCommitted`、`onRecallHit`、`onMutation` 与 `SqliteKernelDb.onOpen`；纯同步文本解析局部参数如 `html.ts` 的 `onLink` 不在此列）；禁止薄客户端 `@mas-chat/{cli,web}` 依赖 `@mas-chat/storage`（`state.sqlite` 严格仅归服务端守护进程与内核持有）；禁止在 `@mas-chat/protocol` 的 `WorkspaceEvent` 之外私自构造跨包 SSE 事件种类；已物理删除的 22 个旧代码/提示词/测试模块路径永久列入禁止复活名单。

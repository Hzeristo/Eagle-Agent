# 桌面常驻 Personal Agent 总体架构规范：同心三环、闭合事件微内核与原生系统借力

状态：Architecture Locked（Schema v5.0 Baseline · Slice 6 Runtime Microkernel & Resident AgentCell Design）  
关联文档：[architecture-diagrams.md](./architecture-diagrams.md)（分层 DAG 与状态/时序图）、[agent-memory-design.md](./agent-memory-design.md)（四层记忆与 `BOARD.md`）、[context-folding-design.md](./context-folding-design.md)（`180k` 冷热折叠）、[implementation-plan.md](./implementation-plan.md)（端口活性矩阵与待建切片）、[technical-route.md](./technical-route.md)（ADR 决策台账）

> **阅读与维护约定**：本文是内核边界、事件代数、进程模型与安全门禁的**唯一现行总纲**（合并原总体架构、全 Agent 事件架构与 Schema v5.0 规范）。具体类型与 JSON Schema 一律以 `packages/protocol/src/*.ts` 编译器真源为准，不在文档手抄函数签名。

---

## 1. 系统定位、同心三环边界与统一 `Thread` 模型

### 1.1 核心定位与同心三环（Three Concentric Rings）

本系统是运行在 macOS、Linux 与 Windows 11 上的本地优先**桌面常驻 Personal Agent**，直连官方 `openai`（Responses API）与 `@google/genai`（Interactions API）原生流式底座，以无子依赖 `"effect"`（`Effect 4`）作为跨层唯一函数式微内核标准库，**不引入第三方通用 Agent 框架，也不作为自动扫描篡改代码仓库的 SWE Coding Agent**。

全系统按副作用半径严格划分为同心三环：

```text
┌─────────────────────────────────────────────────────────────────────────────────┐
│ Ring 2 — 受控宿主机系统服务桥与带外审批环 (OS-as-a-Service & Approval Gate)     │
│  [Slices 8–9 插件化扩展]                                                        │
│  • 守护底座：系统钥匙串读密钥 (Keychain/DPAPI/libsecret) | caffeinate 防闲置休眠│
│  • 只读感知 (mutability="read_only", 可并发批处理 & 进只读 PTC)：               │
│      Spotlight/mdfind 索引 | textutil & Vision OCR | 应用只读 SQLite | 宿主机遥测│
│  • 特权动作闸门 (mutability="approval_required", 仅限 top_level, 严禁进 PTC)：   │
│      固定 argv 无 Shell 意图 -> 挂起 ApprovalTicket -> Touch ID/Web/CLI 拍板    │
│  ┌───────────────────────────────────────────────────────────────────────────┐  │
│  │ Ring 1 — 近存受控算力舱 (@mas-chat/sandbox-compute — Slice 7)             │  │
│  │  • Node.js 24 原生 `node --permission` C++ 沙盒（禁网/禁子进程/锁工作目录）│  │
│  │  • 隔离 Python：`python3 -I -B` + PEP 578 + macOS `sandbox-exec` 禁网     │  │
│  │    + `taskpolicy -b` 能效核钳制 (Linux `bwrap` / Windows Job Object)       │  │
│  │  • CQS `PtcHostBridge`：仅暴露受权 `read_only` 工具 + 有界单步 `llm_map`   │  │
│  │  ┌─────────────────────────────────────────────────────────────────────┐  │  │
│  │  │ Ring 0 — 函数式认知与事件微内核 (effect@4 单一底座 — Slice 6 原位重铸) │  │  │
│  │  │  • 双原生薄 ProviderFrame 流适配器 (WS 热池 / H2 Keep-Alive)        │  │  │
│  │  │  • 纯值 Thread 整体状态代数 + 单发 Step 异步回流 + Effect.Schema    │  │  │
│  │  │  • 统一存储提交 (@mas-chat/storage) + 常驻轻量 AgentCell 调度壳     │  │  │
│  │  │  • 127.0.0.1 零信任守护进程 (`apps/daemon`) + 薄 CLI + 三栏 Web 台  │  │  │
│  │  └─────────────────────────────────────────────────────────────────────┘  │  │
│  └───────────────────────────────────────────────────────────────────────────┘  │
└─────────────────────────────────────────────────────────────────────────────────┘
```

**四条永久安全红线（任何环严禁突破）**：
1. **严禁裸宿主机 Shell**：禁止向 LLM 暴露 `bash`/`zsh`/`pwsh`、任意宿主机文件读写或代码仓自动扫改；所有系统工具调用必须经 `execFile(bin, fixedArgv, { shell: false, env: sanitizedEnv })` 且硬编码拦截敏感路径（`~/.ssh`、`~/.aws`、`~/.gnupg`、`~/.kube`、钥匙串、浏览器 Profile 及 `.env*`/`*.pem`/`*.key`）。
2. **凭据零落盘零入模**：密码、API Key、Cookie 严禁进入提示词、`turns.jsonl` 或云端请求；带外生物/管理员鉴权 100% 停留在 OS 原生安全代理进程内。
3. **严禁常驻根线程私聊（无 `peer` 工具）**：跨常驻席位的长期同步仅走人类可读的 `board/BOARD.md`，防止跨模顺从回音室（Framing Bias）。
4. **严禁持久化机器特定绝对路径**：`turns.jsonl` 与 `state.sqlite` 内一律使用可移植 `EntityRef`。

### 1.2 统一 `Thread` 执行串与异构模型分工

> **术语边界（`Thread`）**：全仓 `Thread` 统一指**一条持久化的 Agent 会话与执行轨迹**（`threads/<threadId>/turns.jsonl`，运行期控制块为 `AgentCell`），**绝非 OS 多线程（`worker_threads`）**。每条 `Thread` 创建时永久绑定 `provider + api + model`，严禁跨供应商混发原生历史。

系统仅设唯一执行实体 `Thread`，通过创建时的 `ThreadMountPolicy` 正交区分角色：

| 维度 | **Root Resident Thread（常驻主席位）** | **Isolated Subagent / System Thread（隔离子执行串）** |
| --- | --- | --- |
| **`parentThreadId`** | `null`（顶层常驻，按 `contextStartTurnId` 游标换帧） | 父 `threadId`（经 `subagent` 工具委派，或作为无父系统 `Dream` 执行串） |
| **个性化边界** | `mountPersonalMemory: true`（挂载 `memory/` 与 `BOARD.md` 读写，`authorizedRefs = null`） | 默认 `mountPersonalMemory: false`（`CapPersonalMemory` 物理缺席；`recall` 严格锁在持久单调 `authorizedRefs = allowedRefs ∪ rubricRefs ∪ mintedRefs` 闭包内） |
| **单轮步预算** | 默认 `maxToolRounds = 6`（轻量统筹与自然对话） | 默认 `maxToolRounds = 24`（多跳查证、交叉核验，受并发信号量与每日预算护栏约束） |
| **模型复杂度分工** | 前沿强推理基模并列常驻（如 `gpt-6-astra`、`gemini-4-argon`、`gemini-4-carbon`） | **默认继承父席位同级强模型，支持显式指定跨供应商强模型**执行去身份洁净室盲审（父子仅传纯文本与 `EntityRef`）；机械枚举交由 Ring 1 PTC 脚本，批量单点初筛交由无状态单步 `llm_map`（如 `gemini-4-hydrogen`） |

---

## 2. 闭合状态代数、单步异步回流与对外事件流（`Thread × Step × 4 事件`）

**事件准入判准**：仅当另一异步执行单元或外部客户端视图必须据此改变控制流/投影时，才建模为事件；统计与审计一律走 `turns.jsonl` 或可观测性切面。系统**不设任何全局内存或 SQLite 事件队列表**。

### 2.1 `Thread` 整体合法状态代数（`Identity × TitleState × AuthorizedRefs × TrajectoryState`）

`Thread` 是 100% 纯值的完整内存实体，严禁将历史位置、上下文帧、动态引用授权与运行状态拆成可独立涂改的平铺字段（物理消灭空历史挂帧、半途换帧毁缓存、回退游标越界及挂起恢复丢权限等非法组合）：

1. **不可变身份基座（`ThreadIdentity`）**：创建时一次性绑定并终生只读——`threadId`、`parentThreadId`、`sourceTurnRef`、`binding (provider + api + model)`、`objective`、`maxToolRounds`、`createdAt` 以及**静态能力拓扑**（功能挂载布尔开关与初始只读 `rubricRefs`，**不含**运行期可变引用白名单）。
2. **正交命名三态（`ThreadTitleState`）**：`Untitled` | `AutoTitled(title)` | `UserTitled(title)`（人工重命名可随时覆盖，异步自动命名仅在非 `UserTitled` 时生效；全程零触碰 `frozenInstructions` 前缀缓存）。
3. **单调引用授权集（`authorizedRefs: ReadonlySet<EntityRef> | null`）**：`mountPersonalMemory === true` 时为 `null`（本地受管记忆与白板无引用白名单锁）；受限隔离子线程由初始 `allowedRefs ∪ rubricRefs` 播种，仅在纯函数状态跃迁内随受理的 `Submit.refs`、`Suspended -> Running` 恢复补发 `refs` 及纪元命中的 `ToolStepFinished.mintedRefs`（`doc:* / artifact:* / thread:*`）**单调并入**，并随 `saveThreadSnapshot` 持久化跨过挂起与重启。
4. **耦合轨迹状态（`TrajectoryState` —— 4 态包裹只读 `CommittedBase`）**：
   - **`CommittedBase`（融合已提交历史位置与上下文帧）**：
     - `Genesis`：`0` 轮已完成主干，物理不存在 `headTurnId` 或 `ContextFrame`；
     - `Branched { headTurnId, turnCount, frame }`：`headTurnId` 必指向 `completed` 轮，绑定 `SealedFrame { startTurnId, frozenInstructions, foldedThroughTurnId, seenBoardRev }`（`startTurnId` 恒为非空 `TurnId` 且落在活跃主干路径上）或显式换帧标记 `RolloverArmed`；每条主干 `TurnCommittedRecord` 自包含当轮生效的帧坐标，使任意节点 `Rewind(toTurnId)` 可 1:1 精确还原当时的 `SealedFrame`。
   - **顶层 4 运行态（物理砍除冗余的 `Queued` 顶层态）**：
     - **`Idle { base }`**：零瞬态负载（`0` Fiber、`0` Socket、`0` Timer）；
     - **`Running { base, draft }`**：整轮运行期 `base` 只读冻结不变；`draft` 独占持有唯一 `turnId`、由 `base` 派生的 `parentTurnId`、候选帧计划 `framePlan`（`OpenFreshFrame | AdvanceSealedFrame`）、当前活跃单调 `stepEpoch`、在途流/工具累加草稿、步边界 `pendingSteers` 与排队 `pendingFollowUps`；
     - **`Suspended { base, paused, gate }`**：`base` 只读冻结，`paused` 完整保存挂起草稿与 `framePlan`，`gate` 持有 `pendingCallId`、`reason`、`deadlineAt`、可选单调 `watchEpoch` 与 `parkedFollowUps`。**挂起合法性由纯跃迁守卫与 `ThreadIdentity` 强绑定**：`AskingParent` 仅允许 `parentThreadId !== null`；`AskingUser` 仅允许 `parentThreadId === null`；`AwaitingThreads` 仅允许 `mountSubagentControl === true`；`AwaitingApproval` 仅允许 `mountApprovalGate === true`；
     - **`Archived { base, archivedAt, exitKind, diagnostic }`**：保留只读 `base` 供检索与检视，终结一切状态迁移（若该线程拥有未完结子线程，级联派发 `Archive(cancelled)` 结清后台配额）。
   - **OS 级正交进度面**：`wchan`（`WaitingPermit | ProviderTtft | ProviderStream(cursor) | ToolIo(toolName, count) | SandboxCpu(pid, utimeMs) | Gate(watchId)`）与单调实绩 `retired`（`{ completedSteps, uniqueDocsRead, artifactsWritten, stateCommits }`）。
   - **外部信箱命令（`ThreadCommand` 5 变体，面向外部 HTTP/CLI 暴露物理剥离特权字段的 `UserThreadCommand`）**：`Submit`、`Interrupt (coalesce | preempt_step | abort_turn)`、`ResolveCall`、`Rewind`（仅限人工）、`Archive`。

### 2.2 同构单发 `Step` 异步回流、单调纪元与自包含副作用铁律（废除 `TurnRunner / Burst / Attempt`）

- **Layer 2/3 零存储解耦与纯 `Step` 粒度**：`@mas-chat/runtime-openai` 与 `@mas-chat/runtime-gemini` 不持有任何存储状态，仅暴露单步原生 `ProviderFrame` 流接口（`prepareInitialStep / prepareContinuationStep / openStep / resumeStep / cancelStep`），无损保留 `encrypted_content`/`phase` 与 Gemini `ThoughtStep.signature`。
- **运行期唯一执行单元 `Step` 与全生命周期单调纪元**：彻底废除多层嵌套的长协程 `TurnChannel`、`Burst`（`runScopedCellBurst` / `YieldGateSignal`）、`Attempt` 换号循环与影子 `TurnStateMachine`。`AgentCell` 维护**跨轮次绝不清零回拨的单调递增纪元（`stepEpoch / watchEpoch = 1, 2, 3, ...`）**，所有异步 I/O 均作为同构单发 `Step` 派发，完成后携 `(turnId, stepEpoch)`（或 `watchEpoch`）按值回流驱动 `Thread` 纯跃迁（每个纪元至多触发一次状态迁移，后续同纪元重复/迟到信号 `0` 状态变更丢弃）：
  1. **`ModelStep(turnId, stepEpoch)`**：执行单次模型推理流，流中仅旁路广播瞬态 `TurnStreamDelta`；**远端后台取消内聚于 `runModelStep` 自身的 `Scope` 中断终结器（`Effect.onInterrupt`）**——若 `stepScope` 被关闭时已拿到远端 `responseId`，由 `runModelStep` 自行发起有界 `adapter.cancelStep(responseId)` 并产出唯一一次终态结算，防止刚诞生的远端后台任务漏杀成孤儿，也杜绝宿主与算子双头取消竞态；
  2. **`ToolStep(turnId, stepEpoch)`**：接收只读快照（`authorizedRefs`、`retired`、`loopState`），执行单批本地工具（`read_only` 并行、`append_only / state_mutating` 串行），将新铸造 `mintedRefs`、`retiredDelta` 与工具输出（或纯意图 `ToolOutcome.Deferred`）**纯值回流**（拔除 `mintAuthorizedRef` 等旁路可变回调）；
  3. **`WatchStep(watchEpoch)` & `AuxStep`**：子线程汇合等待与后台小模型自动命名同样作为单发异步任务按值回流。
- **异步纪元失效 ≠ 外部副作用回滚（工具自包含四铁律）**：`stepEpoch` 失配仅丢弃进入 `Thread` 草稿的认知返回值，**绝不撤销已发生的外部变更**，所有工具实现必须自包含：
  1. **`Deferred` 挂起前零持久写**：凡返回 `ToolOutcome.Deferred` 的工具在返回前必须 `100%` 零持久副作用（仅做纯参数校验与挂起意图描述）；`thread_watches` 与 Slice 9 `approval_tickets` 严禁在工具 `execute()` 内提前落库，而是在 `Thread` 真正提交进入 `Suspended` 时随 `saveThreadSnapshot` 同事务原子物化、离开 `Suspended` 时同事务核销，根绝迟到 `Deferred` 留下的悬空票据/监听行；
  2. **零旁路状态回调**：禁止工具通过上下文回调原地偷改宿主集合或计数器，一律随 `Step` 结果按值交割；
  3. **外部状态可自愈收敛**：`board_patch` 在本轮中途取消时因 `CommittedBase.seenBoardRev` 未推进，下轮自动由 `<board_delta>` 补齐认知；`subagent(spawn)` 落库即具名绑定 `parent_thread_id`，由 `<live_state>` 投影自洽可见，并在父线程 `Archived` 时级联收口；
  4. **文件/产物原子发布**：`artifacts/<threadId>/*`、`BOARD.md`、`inbox/*.md`、`SnapshotStore` 一律采用 `write temp + atomic rename`（或 `wx` 独占新建），确保 `stepScope` 随时中断均不残留半截损坏文件。
- **串行持久提交与主干纯净律（收敛于 `@mas-chat/storage`）**：
  - 轮内仅在 5 个恢复里程碑无状态刷写 `inflight.json`（零 `#active / #lastSealed` 内存副本）；
  - **唯有 `completed` 完结轮才原子前滚 `CommittedBase`**（此时方将 `OpenFreshFrame` 的新 `startTurnId` 与 `frozenInstructions` 正式封入基座）；`cancelled / failed / incomplete` 或 `coalesce` 废弃尝试仅向 `turns.jsonl` 追加挂在原 `head(base)` 下的旁支审计叶子并幂等入账 `usage_ledger`（按 `(thread_id, turn_id, step_epoch)` 防重计费），`Thread` 直接退回原封不动的 `Idle { base }`（UI 详情页是否附加展示末尾失败/取消叶子由只读投影层正交独立决定，绝不污染模型重放主干）；
  - 落盘遵循 **`turns.jsonl`（Write-Ahead 事实源）→ `state.sqlite` 全状态快照 `saveThreadSnapshot` 单事务同步派生（`threads + thread_watches + fts + usage + edges`）**，启动校准幂等前滚补齐跨介质崩溃窗口。

### 2.3 对外唯一同步流（`WorkspaceEvent` —— 仅 4 变体）

`GET /api/events`（W3C SSE）是面向 `apps/web` 与 `apps/cli` 的唯一流出口，由内存 `PubSub` + `512` 条 `ReplayWindow`（绑定当次 `bootId` 单调 `seq`）驱动，零 SQLite 落盘：
1. `ThreadStateChanged`（带 `seq`，投影自 `SubscriptionRef<Thread>`）
2. `TurnStreamDelta`（纯内存瞬态帧 `Reasoning | AssistantText | ToolActivity`，不占 `seq`）
3. `TurnCommitted`（带 `seq`）
4. `WorkspaceResourceChanged`（带 `seq`：`board | memory | prompts | outbox | approval`）

客户端首次加载拉取初始快照与 `(bootId, latestSeq)` 后订阅 `?afterSeq=latestSeq` 单源投影；若 `bootId` 变化或游标滑出窗口，重拉一次快照覆盖对齐。

---

## 3. 常驻 `AgentCell` 调度壳、解耦一致性与可观测性

### 3.1 常驻轻量 `AgentCell` ⊕ 三域一致性边界
- **常驻 `AgentCell` ≠ 常驻执行资源**：不做分布式 Orleans 式的闲置驱逐与反复水合重建。每个 `Thread` 对应一个常驻内存的轻量 `AgentCell`（持有单一完整真源 `SubscriptionRef<Thread>`、全生命周期单调纪元计数器与单线程 1-permit 串行转换门），在 `Idle / Suspended / Archived` 态天然保持 **`0` Fiber、`0` Queue、`0` Socket、`0` Timer**。
- **严格划分三类一致性域（不为本机 SQLite 造伪异步同步协议）**：
  1. **`Thread` 内部内存态（门内严格串行 · 确定性）**：单线程串行门保证所有命令与异步回流逐一按纯函数转换，零并发交错；
  2. **跨重启保留的持久事实（门内同步串行落盘）**：`node:sqlite`（`DatabaseSync` WAL）与本地 `turns.jsonl / inflight.json` 均在串行门内**当场同步落盘完结**后再更新 `SubscriptionRef<Thread>` 与广播 `WorkspaceEvent`（纯流式 `TurnStreamDelta` 与流中高频 `wchan` 跳变非跨重启事实，零写 SQLite；消灭全局 `#statePublishMutex` 与后台异步刷库脑裂）；
  3. **`Thread` 与外部网络/子进程资源（最终一致性）**：关闭旧 `stepScope`（由 `runModelStep` 终结器内聚执行远端 `cancelStep`）、本地工具子进程收尾及 `AuxModelPool` 推理均异步执行，绝不让慢网络反锁 `AgentCell` 串行门；在途旧纤程稍后携过期 `(turnId, stepEpoch)` 回流时，状态机确定性 `NoOp` 丢弃，仅按 `(thread_id, turn_id, step_epoch)` 幂等补记最多一次已消耗账单。
- **`SubscriptionRef<Thread>` 零轮询汇合**：父线程调用 `await_threads`（`All | Quorum | FirstSuspended`）进入 `Suspended` 时，在 `saveThreadSnapshot` 同事务物化 `thread_watches` 行并派生 `WatchStep(watchEpoch)` 监听归属子线程的 `SubscriptionRef.changes`，达标或超时后携 `watchEpoch` 回流父 `AgentCell` 校验纪元、同事务核销监听行并恢复运行。

### 3.2 `BOARD.md` 快慢解耦、`Inline & Spill` 与受管文件双通道
1. **单帧前缀冻结与尾部增量**：上下文帧首轮将基础提示词 + `MEMORY.md` + `BOARD.md` 锁入候选帧 `frozenInstructions`，完结提交后在帧内逐字节冻结（保住 95% Token-0 前缀缓存）；帧内 `BOARD.md`（≤ 120 行 / ≤ 8 KB，保留 32 版快照执行 `##` 小节级确定性三路合并）变更时，步首以微秒级比对 `seenBoardRev < headRev` 追加 `<board_delta>` 至输入尾部；当前线程无在途后台 Subagent 时 `<live_state>` 保持 **0 字节零注入**。
2. **`Inline & Spill` 链式召回（`recall`）**：统一遵守 `DEFAULT_INLINE_CHAR_BUDGET = 2,400` 字符内联上限与 `offset` 游标续读；支持 `thread:`、`turn:`、`board#`、`archive:`、`mem:`、`doc:`、`artifact:` 及预留只读槽 `vault:`、`ext:`、`kg:`、`skill:`。
3. **受管写与外部改盘防抖**：`*Store` 不携带任何 `onXxx` 回调，工具与 HTTP 路由写白板/记忆一律经 `DaemonKernel` 受管 `Effect` 方法（原子写盘 → 登记 `(mtimeMs, size)` 自写指纹 → 发 `WorkspaceResourceChanged`）；外部编辑器直改磁盘由 `fs.watch` + `Stream.debounce` 捕获（过滤自写回声，外部覆写 `BOARD.md` 自动记入 `friction_events`）。

### 3.3 正交可观测性 `Layer`、虚拟时钟与休眠自愈
- **封轮单事务派生**：`turns.jsonl` 追加成功后，由 `@mas-chat/storage` 单事务落盘全量 `Thread` 快照并派生更新 `usage_ledger`、`turns_fts` 与 `entity_edges`，配合 `Effect.withSpan` 与 `Metric.*` 采集遥测；`friction_events` 仅记录真实人类纠偏（`coalesce / preempt_step / rewind / board_user_override / disposition_rejected`）。
- **挂钟休眠安全**：全服务端重试、探活、WS 回收、锁续期与 Cron 统一走 `Effect` `Schedule` + `Clock`（AST Gate 8）；`daemon.lock` 坚持 `PID` 存活优先于 `mtime` 防休眠脑裂，`SleepWakeMonitor` 检测到唤醒跳变时先续租锁再触发在途后台流 `attach_or_cancel` 恢复。

### 3.4 四类受控薄宿主叶子边界（防教条化抽象事故）
1. **`node:sqlite` (`DatabaseSync`) 事务体内严禁异步挂起**：`SqliteKernelDb.runInTransaction`（`BEGIN IMMEDIATE ... COMMIT` 与嵌套 `SAVEPOINT`）回调 `() => T` 必须 100% 同步跑完（内部列编解码使用 `Schema.decodeUnknownSync` / `Schema.encodeSync`），仅在 `StateStore` 最外层方法边界包为原子 `Effect`；禁止在事务中途 `yield*` 异步操作，防止多 Fiber 交错重入同一连接击穿 `#txDepth`。
2. **Layer 2 厂商 SDK 与 `WebSocket` 单跳微边界**：仅允许 `runtime-*/src/*transport.ts` 直接调用官方 SDK 与 `WebSocket`，通过 `Effect.tryPromise({ try: (signal) => sdkCall(..., { signal }), catch })`（直接复用 Fiber 中断 `AbortSignal`）、`Stream.fromAsyncIterable` / `Stream.callback` 与 `RcRef.make({ acquire, idleTimeToLive })` 一跳桥接为 `Effect` / `Stream`；严禁向外泄漏 `AbortSignal` / `AsyncIterable`，严禁在传输层内部调 `Effect.run*` 切断外层 `TestClock` / `Context` / `Scope`。
3. **OS 系统调用、SSRF 钉死、局部 HTML 归一化与背压叶子原语**：`open("wx", 0o600) + sync + rename`（失败必自动清理 `.tmp`）、`lstat + realpath`、`process.kill(pid, 0)`、`undici` 回调式 `LookupFunction`、Node `http` `pause`/`drain` 背压及局部 `cheerio` 实例归一化，统一收拢在 `Effect.acquireUseRelease` / `Effect.callback` 叶子内，对外仅交付不可变值与具名 `Data.TaggedError`。
4. **`apps/web` 引用记忆化 DOM 补丁壳与原生协议无损透传**：`apps/web/src/client/*` 无虚拟 DOM 框架，仅作为按引用相等短路（`prevSlice === nextSlice`）的薄 DOM/TipTap/KaTeX 补丁器挂载在纯函数 `WorkbenchStore`（`TaggedEnum` + `Match.tagsExhaustive` + `Optic` 恒等短路，零 `Date.now()`）之上；`NativeItem` 未知厂商字段（`encrypted_content`、`ThoughtStep.signature`）须经 `Optic`（`Prism`/`Optional`）局部读写（禁封闭 `Schema.Struct` 剥离未知键），流式 token 帧维持 `lazySnapshot` O(1) 惰性物化。

---

## 4. 全双工 Runtime、四级工具门禁与 Slices 7–10 扩展契约

### 4.1 双原生流铁律与四档抢占（Gear 1–4）
- **OpenAI Responses**：强制 `store: false` + 确定性 `prompt_cache_key` + 无 `previous_response_id` 本地全量重放（优先 WS/SSE `background: true`，仅在全局策略允许且显式返回 HTTP 400 不支持 `background` 时降级前台）。
- **Gemini Interactions**：采用 `background: true` + `store: true` 且不传 `previous_interaction_id`，持久化任务 ID 与不透明字符串 `event_id` 游标后发布，取消必经服务端确认。
- **Gear 1–4 `Scope` 边界**：Gear 1 `coalesce`（首步 `0` 可见字撤回合并）、Gear 2 `steer`（`STEP_BOUNDARY` 注入 `<steer_update>` 并固化为 `SteerTurnPart`）、Gear 3 `preempt_step`（仅关当前 `stepScope` 合成残局输出，100% 保住前 $0 \dots k-1$ 步缓存）、Gear 4 `abort_turn`（服务端确认取消并封存 `cancelled`）。

### 4.2 单真源工具中台与四级可变性门禁（`Effect.Schema` SSOT）

`ToolHost` 由 `daemon-core` 按 `ThreadMountPolicy` 装配，从同一份 `Effect.Schema` 自动导出顶层 JSON Schema 与 `.d.ts`/`.pyi` SDK 类型桩：

| 可变性 (`mutability`) | 暴露面 (`exposure`) | 同批并发 | 进 PTC 脚本？ | 代表工具操作 |
| --- | --- | --- | --- | --- |
| **`read_only`** | `"both" \| "sdk_only" \| "top_level"` | 自动并发批次 | ✅ **允许** | `recall`、`read_web`、`baka_tsuki`、`memory_{index,read,search}`、`board_read`、`subagent(inspect)`、`vault_*`、`host_telemetry` |
| **`append_only`** | 仅 `"top_level"` | 单步串行 | ❌ **拦截** | `memory_note`（独占新建 `memory/inbox/*.md`） |
| **`state_mutating`** | 仅 `"top_level"` | 单步串行 / `Deferred` | ❌ **拦截** | `board_{patch,archive}`、`subagent(spawn\|send\|steer\|abort)`、`ask_parent`、`await_threads`、`workbench_exec` |
| **`approval_required`** | 强制仅 `"top_level"` | 返回 `Deferred(AwaitingApproval)` | ❌ **绝对禁止** | 受控宿主机固定 `argv` 动作与外部写操作 |

### 4.3 Slices 7–10 外环模块契约
1. **Ring 1 受控算力舱（Slice 7 `@mas-chat/sandbox-compute`）**：挂载于 `"sandbox_artifact"`，提供绑定 `Thread` 生命周期的 `<MAS_CHAT_DATA_DIR>/workspaces/<threadId>/`（支持 `reset`，产物导出至 `artifacts/<threadId>/`）：
   - 双原生执行器（`ComputeRunner` 窄接口）：Node.js 24 `node --permission --allow-fs-read/write=<workspace> --max-old-space-size=256`（三端一致禁网/禁子进程/禁插件）与净空环境的 `python3 -I -B` + PEP 578（macOS `sandbox-exec` 禁网 + `taskpolicy -b` 绑 E-cores；Linux `bwrap --unshare-net`；Windows Job Object `KILL_ON_JOB_CLOSE`）；
   - `PtcHostBridge` 五重护栏：只读 `executeSdkOperation` + 受配额无状态单步 `llm_map`、跨桥/抓取/超时/`stdout` 字节硬顶、6 类正交 `PtcRunFailure`（`parse_failure | thrown_exception | invalid_completion | output_overflow | budget_expiry | aborted`）、`subcall` 进度广播与重复调用熔断、`stepScope` 终结器秒杀进程树。认识论上专司结构测绘与定量对勘，严禁拿 `grep` 替代文学潜台词顺读。
2. **跨重启汇合、`Dream` 闭环与 `WakeClock`（Slice 8）**：冷启动扫描 `thread_watches` 重挂监听；`Dream` 作为标准系统 `Thread` 运行；`schedules` 基于 `Schedule.cron` 联动 `SleepWakeMonitor`（`catch_up_once | skip_if_stale | fire_immediately`）投递 `Submit` 或超时 `ResolveCall`。
3. **三级可治理 Action 与 OS 原生借力（Slice 9）**：
   - `outbox_items` 草稿箱承接可逆行动草案与 `preview / diff`；`approval_required` 工具在返回前保持零持久副作用（仅返回纯意图 `ToolOutcome.Deferred(AwaitingApproval)`），随 `Thread` 提交进入 `Suspended` 时在 `saveThreadSnapshot` 单事务内原子物化 `approval_tickets`（若在途被取消/回退则离开 `Suspended` 时同事务核销），经 Web/CLI/原生生物鉴权（macOS Touch ID / Windows Hello / Polkit）拍板后执行固定 `argv` 并投递 `ResolveCall`；
   - `local_vault_ro`（`vault:`）封装跨平台只读原语（macOS `mdfind`/`textutil`/Vision OCR、Windows Search/OCR、Linux `plocate`/`rg`/`pdftotext` 及只读 `node:sqlite`）。
4. **可演化 `workflows/*.md` 与三级 Proactive Service（Slice 10）**：基于 `effect/HKT` Selective 双解释器实现发车前 `0-Token` 静态权限/预算上界预检 ⊕ 动态 `Thread` 编排（工作流修订走 `Action Outbox` Diff 提案）；外部传感器遵循「Tier 0 零 Token 水位比对 → Tier 1 后台静默草稿入 `Outbox` → Tier 2 免打扰/冷却窗/驳回率自适应收敛」三级降噪漏斗。

---

## 5. 换帧、回退、财务护栏与 Schema v5 目录拓扑

- **滚动换帧与分支回退**：常驻根 `Thread` 在静默过期（Idle > 2h 且白板/记忆已变）、正文硬顶（`> 240k` 字符）或显式 `Submit({ rollover: true })` 时前移 `contextStartTurnId` 并刷新 `frozenInstructions`（零旧帧摘要垫片，历史细节按需 `recall`）；走偏时仅限人工执行 `Rewind(toTurnId)` 回拨 `headTurnId`（保住分叉前前缀缓存并记入 `friction_events`）。
- **Subagent 三重护栏**：并发信号量 `MAS_CHAT_MAX_CONCURRENT_SUBAGENTS`（默认 `2`）、单轮上限 `24` 步结合 `retired` 进展熔断、以及基于 `usage_ledger` 的后台每日总花费上限（默认 `\$2.00`，超限仅暂停新派生子线程，不影响主对话）。
- **`.chat-runtime-v2`（Schema v5）物理布局**（由 `apps/daemon` 独占写租约，`0600` Bearer + 回环 `Host/Origin` 校验）：

```text
.chat-runtime-v2/
├── format.json                  # { "schemaVersion": 5 }（拒绝静默覆写非空未标记目录）
├── daemon.lock / daemon.json    # PID 活性单写者锁与 0600 鉴权端点元数据
├── state.sqlite                 # WAL 单写者内核库：threads, thread_watches, board_state, board_revisions,
│                                #   entity_edges, friction_events, turns_fts(_meta), usage_ledger
│                                #   [Slices 8–9 预留]: schedules, outbox_items, approval_tickets
├── web-documents/               # 不可变网页快照缓存 (SnapshotStore, doc:<id>)
├── artifacts/<thread-id>/       # 持久化结构化产物 (artifact:<thread>/<file>)
├── workspaces/<thread-id>/      # [Slice 7] 受控算力舱线程工作目录
├── workflows/*.md / vaults.json # [Slices 9–10] 受管常规例程与本地只读文献库白名单
├── board/                       # BOARD.md (<=120L / <=8KB) + archive/YYYY-MM.md
├── memory/                      # 纯 Markdown 四层记忆 (MEMORY.md / user.md / topics/ / inbox/)
└── threads/<thread-id>/         # turns.jsonl (session.created + turn.committed) + inflight.json
```

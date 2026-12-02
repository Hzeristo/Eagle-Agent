# 架构边界、状态生命周期与数据流全景图

> **定位与反腐化准则**：本文件只维护代码自身难以一目了然的 **6 张拓扑、状态机与并发时序图**。  
> - **零手抄签名**：具体接口/Schema 以 `packages/protocol/src/*.ts` 编译器真源为准；核心文字规范见 [daemon-architecture-design.md](./daemon-architecture-design.md)；跨切片预留槽位见 [implementation-plan.md](./implementation-plan.md) §2；  
> - **术语边界**：图中 `Thread` 均指持久化 Agent 执行串（`threads/<threadId>/turns.jsonl`），而非 OS 线程；  
> - **机器锁死**：图 1 的分层依赖与全仓 13 道反胶水约束由 [`packages/protocol/src/architecture-dag.test.ts`](../packages/protocol/src/architecture-dag.test.ts) 在每次 `pnpm test` 时自动校验。

---

## 1. 包职责边界与单向依赖 DAG（Layer 0 → Layer 5）

实线节点为已封板包（Slices 1–5.8），虚线节点为计划新增包（Slice 6 `@mas-chat/sandbox-compute`）。依赖方向严格自上而下（仅允许向更低 Layer 引用）：

```mermaid
flowchart TB
  subgraph L0["Layer 0 — 纯协议与只读配置（零厂商 SDK / 零全局可变状态 / 唯一底层标准库 effect）"]
    PROTO["@mas-chat/protocol (Pure Thread State Algebra / Stateless Step Operators / Effect.Schema SSOT / EntityRef / Folding)"]
    CFG["@mas-chat/config (Dual-Provider Env, Daemon Guardrails & Prompt Loader)"]
    CFG --> PROTO
  end

  subgraph L1["Layer 1 — 环回边界、沙箱工具包与内核持久化存储（零厂商 SDK）"]
    LOOPBACK["@mas-chat/loopback (Loopback Perimeter, Schedule Discovery & Stream Proxy)"]
    WEBTOOLS["@mas-chat/web-tools (SSRF-Checked read_web, baka_tsuki & SnapshotStore)"]
    MEM["@mas-chat/memory (Pure Markdown 4-Layer Memory & 3-Way BOARD.md ToolPack)"]
    STORE["@mas-chat/storage (Unified Thread Persistence: turns.jsonl + inflight.json + Schema v5 state.sqlite)"]
    SANDBOX["@mas-chat/sandbox-compute [Slice 6] (Tier-2 Controlled Workbench & Read-Only PTC Bridge)"]
  end

  subgraph L2["Layer 2 — 原生双引擎薄协议流适配器（彼此隔离 / 无损保真原生结构 / 零存储依赖）"]
    RTOA["@mas-chat/runtime-openai (Official openai SDK / Responses store:false + Warm WS Pool)"]
    RTGM["@mas-chat/runtime-gemini (Official @google/genai SDK / Interactions store:true + Keep-Alive Pool)"]
  end

  subgraph L3["Layer 3 — 纯双厂商传输注册表（不自建 SDK 客户端 / 不持有业务 Store 或 ToolHost）"]
    BACKENDS["@mas-chat/backends (Pure SessionBinding -> ProviderAdapter Factory Registry)"]
  end

  subgraph L4["Layer 4 — 统一 Thread 微内核、常驻 AgentCell 与函数式可观测性（零厂商 SDK）"]
    CORE["@mas-chat/daemon-core (DaemonKernel / Resident AgentCell / SubscriptionRef<Thread> / ocap Facets)"]
  end

  subgraph L5["Layer 5 — 端应用入口（零厂商 SDK；@mas-chat/storage 仅归 daemon-core 独占，apps/* 零 storage 依赖）"]
    DAEMON["@mas-chat/daemon (127.0.0.1:4319 Single-Writer HTTP + Stream SSE)"]
    WEB["@mas-chat/web (127.0.0.1:8787 Thin Loopback Gateway & Full-TS 3-Pane Workbench)"]
    CLI["@mas-chat/cli (Thin HTTP/SSE Client)"]
  end

  LOOPBACK --> PROTO
  LOOPBACK --> CFG
  WEBTOOLS --> PROTO
  MEM --> PROTO
  STORE --> PROTO
  SANDBOX -.-> PROTO

  RTOA --> PROTO
  RTGM --> PROTO

  BACKENDS --> CFG
  BACKENDS --> PROTO
  BACKENDS --> RTOA
  BACKENDS --> RTGM

  CORE --> PROTO
  CORE --> CFG
  CORE --> WEBTOOLS
  CORE --> MEM
  CORE --> STORE
  CORE -.-> SANDBOX
  CORE --> BACKENDS

  CLI --> CFG
  CLI --> LOOPBACK
  CLI --> PROTO
  WEB --> CFG
  WEB --> LOOPBACK
  WEB --> PROTO

  DAEMON --> CORE
  DAEMON --> CFG
  DAEMON --> LOOPBACK
  DAEMON --> PROTO
  WEB -.->|"HTTP/SSE (daemon.json :4319)"| DAEMON
  CLI -.->|"HTTP/SSE (daemon.json :4319)"| DAEMON

  style SANDBOX stroke-dasharray: 5 5
```

**AST 架构棘轮速查表（`architecture-dag.test.ts` Gates 1–13）**：

| Gate | 机器强制约束摘要 |
| --- | --- |
| **Gate 1–2** | 严格单向 `PACKAGE_LAYER_RANK`；`@mas-chat/protocol` 唯一运行时外部依赖为 `["effect"]`；`openai` / `@google/genai` 仅限各自 Layer 2 包；`@mas-chat/storage` 唯一工作区消费方锁死为 `@mas-chat/daemon-core`；DOM 类型库仅限 `@mas-chat/web` |
| **Gate 3–5** | `@mas-chat/protocol` 禁 Node I/O 与硬编码业务工具名；生产源码禁模块级有状态 `/g`、`/y` 正则单例；薄客户端禁引内核/后端/运行时；全仓强制 8 项严格编译标志 |
| **Gate 6** | 服务端仅 `apps/daemon` 持有唯一 `ManagedRuntime`（禁内部 `Effect.run*` 逃逸）；禁裸 `new AbortController()` 与内核层裸 `new Promise` Waiter |
| **Gate 7** | 核心协议与状态机模块严禁手写 `_tag` 级联 `if/else` 或含模糊 `default:` 的 `switch`，强制 `Match.tagsExhaustive` |
| **Gate 8** | `Layer 0–4` 与 `apps/{daemon,cli}` 禁裸 `setTimeout` / `setInterval`（仅 `SleepWakeMonitor` 挂钟跳变探针单点豁免），统一走 `Schedule` + `Clock` |
| **Gate 9** | 禁 `storage/memory/web-tools` 的 `*Store` 声明 `onXxx` 构造回调；禁私设 4 类 `WorkspaceEvent` 之外的跨包 SSE 事件；永久封禁已退役模块路径复活 |
| **Gate 10–13** | 协调器 `*Store` 强制 `#private`、生命周期宿主 `private constructor`、禁全可选 `Update*Patch` 宽表补丁、禁 `_param` 吞参与 `AppConfig` 100% 活性、外围窄能力 Facet（禁 `apps/*` 引 `ThreadCommandSchema` 与伪角色字段）、严格 CQS/CQRS 与 `protocol` 默认纯代数隔离 |

---

## 2. `Thread` 整体耦合状态代数（`CommittedBase × 4-State Trajectory`）

历史位置、上下文帧与执行状态合成为不可拆散的嵌套代数和类型（物理根绝空历史挂帧、半途换帧毁缓存、回退游标越界与 `TurnRunner / Burst / Attempt` 多层嵌套）：

```mermaid
flowchart TB
  subgraph ThreadTruth["Thread 纯值完整内存实体 (SubscriptionRef<Thread>)"]
    ID["ThreadIdentity (终生不可变)<br/>threadId · parentThreadId · binding · maxToolRounds · 静态能力开关 · rubricRefs"]
    TITLE["ThreadTitleState (正交三态)<br/>Untitled | AutoTitled(title) | UserTitled(title)"]
    AUTH["authorizedRefs (正交单调授权集)<br/>null (个人记忆全开) | ReadonlySet&lt;EntityRef&gt; (随 Submit.refs / Resume / ToolStep.mintedRefs 单调并入)"]

    subgraph Traj["TrajectoryState (4 顶层运行态 · 包裹只读 CommittedBase)"]
      BASE["CommittedBase (已提交基座)<br/>• Genesis (0 轮: 无 headTurnId, 无 ContextFrame)<br/>• Branched { headTurnId, turnCount, frame }:<br/>  - SealedFrame { startTurnId, frozenInstructions, foldedThroughTurnId, seenBoardRev }<br/>  - RolloverArmed (显式 Rewind+换帧预约)"]

      IDLE["Idle { base }<br/>(0 Fiber / 0 Socket / 0 Timer)"]
      RUN["Running { base (只读冻结), draft }<br/>• turnId + parentTurnId === head(base)<br/>• framePlan: OpenFreshFrame | AdvanceSealedFrame<br/>• 全生命周期单调 stepEpoch + phase (ModelStep | ToolStep)<br/>• pendingSteers + pendingFollowUps"]
      SUSP["Suspended { base (只读冻结), paused, gate }<br/>• 保留完整 paused 草稿与 framePlan<br/>• pendingCallId + reason (强校验 ThreadIdentity) + watchEpoch? + parkedFollowUps"]
      ARCH["Archived { base, archivedAt, exitKind, diagnostic }"]
    end
  end

  IDLE -->|"Submit -> 并入 refs, 派生 parentTurnId & framePlan, 派发 ModelStep"| RUN
  RUN -->|"最终文本 Step Completed -> 唯一原子前滚 base"| IDLE
  RUN -->|"Abort / Fail / Coalesce -> 写旁支审计叶子, 退回原 base"| IDLE
  RUN <-->|"纯意图 Deferred (同事务物化 watch/ticket) / ResolveCall 或 Submit 唤醒 (并入 refs)"| SUSP
  SUSP -->|"Interrupt(abort_turn) -> 同事务核销 watch/ticket, 退回原 base"| IDLE
  IDLE & RUN & SUSP -->|"Rewind(T) -> 从记录 T 自包含坐标 1:1 还原 Branched"| IDLE
  IDLE & RUN & SUSP -->|"Archive (级联归档未完结子线程)"| ARCH
```

> **Gear 1–4 与三域一致性映射**：
> - **门内串行 + 同步落盘（域 1 & 域 2）**：所有状态跃迁、5 里程碑 `inflight.json`、`turns.jsonl` 追加与 `saveThreadSnapshot`（含 `thread_watches` 原子派生及 `(thread_id, turn_id, step_epoch)` 幂等记账）均在 `AgentCell` 单线程门内同步完成；流式 `TurnStreamDelta` 与流内高频 `wchan` 仅走内存广播、零写 SQLite；
> - **Gear 1（`coalesce`）**：`stepIndex === 0 && visibleChars === 0` 时单调递增 `stepEpoch`、替换 `draft` 输入重派 `ModelStep`（旧 `stepScope` 异步关闭，内聚 `onInterrupt -> cancelStep`）；
> - **Gear 2（`steer`）**：追加至 `draft.pendingSteers` 纯数组，当前 `Step` 回流后自动拼入 `<steer_update>` 进入下一 `ModelStep`；
> - **Gear 3（`preempt_step`）**：单调递增 `stepEpoch`（若在 `ToolStep` 则为未结调用合成 `preempted` 结果），拼入 `<steer_update>` 立即派发下一 `ModelStep`；
> - **Gear 4（`abort_turn`）**：单调递增 `stepEpoch` 并后台异步关闭当前 `stepScope`（`runModelStep` 终结器自行完成远端 `cancelStep`），门内同步写旁支 `cancelled` 审计叶子并无损退回原 `Idle { base }`。

---

## 3. 常驻 `AgentCell`、三域一致性与单调纪元 `Step` 异步回流时序图

```mermaid
sequenceDiagram
  autonumber
  participant Caller as User / Parent Facet
  participant Cell as Resident AgentCell (1-Permit Gate + Monotonic Epoch + SubscriptionRef<Thread>)
  participant Step as Stateless Step Fiber (ModelStep / ToolStep / WatchStep)
  participant SDK as ProviderFrame Adapter / Self-Contained ToolHost
  participant Store as Unified Thread Storage (turns.jsonl + inflight.json + state.sqlite)

  Caller->>Cell: Submit(prompt, refs)
  Note over Cell,Store: 门内同步: Idle -> Running(turnId, stepEpoch=E1), 单调并入 authorizedRefs<br/>刷写 Milestone 1 inflight.json + saveThreadSnapshot -> 广播 ThreadStateChanged
  Cell->>Step: fork ModelStep(turnId, stepEpoch=E1) in stepScope (注册 onInterrupt -> cancelStep)

  Step->>SDK: openStep(nativeRequest) -> Stream<ProviderFrame>
  SDK-->>Step: Created(responseId) + ReasoningDelta / TextDelta
  Step-->>Cell: StepCursorAcquired(turnId, E1, responseId) -> 命中纪元则刷写 Milestone 2 inflight.json
  Step-->>Caller: 瞬态旁路广播 TurnStreamDelta (零写 SQLite, 失配纪元静默丢弃)
  SDK-->>Step: StepCompleted(items, functionCalls, usage)
  Step->>Cell: 回流唯一终态包 ModelStepFinished(turnId, E1, ToolCalls, usage)

  Note over Cell,Store: 校验 (turnId, E1) 命中 -> 推进 phase=ToolStep(stepEpoch=E2)<br/>刷写 Milestone 3 inflight.json (后续任何重发 E1 均失配丢弃)
  Cell->>Step: fork ToolStep(turnId, stepEpoch=E2, readonly authorizedRefs)
  Step->>SDK: read_only 并行 / state_mutating 串行 (零旁路回调, Deferred 前零持久写)

  alt 全部返回 ToolOutcome.Immediate
    Step->>Cell: 纯值回流 ToolStepFinished(turnId, E2, outputs, mintedRefs, retiredDelta)
    Note over Cell,Store: 命中 E2 -> 单调并入 mintedRefs, 拼入工具结果与 pendingSteers (<steer_update>)<br/>刷写 Milestone 4 inflight.json -> fork 下一 ModelStep(turnId, stepEpoch=E3)
  else 命中纯意图 ToolOutcome.Deferred (ask_parent / ask_user / await_threads / approval)
    Step->>Cell: 纯值回流 ToolStepFinished(turnId, E2, Deferred(callId, reason), mintedRefs)
    Note over Cell,Store: 校验 reason 匹配 ThreadIdentity -> Running -> Suspended(base, paused, gate)<br/>门内同步写 inflight.json + saveThreadSnapshot (同事务原子物化 thread_watches / ticket)
  end

  Note over Cell,Step: 最终 ModelStep 回流 Completed(finalItems, usage)
  Cell->>Store: 门内同步: 1. 追加 turns.jsonl (自包含帧坐标) & 删 inflight.json<br/>2. 单事务 saveThreadSnapshot(Branched) + fts + 幂等 usage + edges
  Cell-->>Caller: TurnCommitted -> ThreadStateChanged(Idle)
```

---

## 4. 同心三环运行时数据流（Ring 0 微内核 ⊕ Ring 1 算力舱 ⊕ Ring 2 系统桥）

```mermaid
flowchart LR
  subgraph Inputs["输入与感知源"]
    USER["User (Web Workbench / Thin CLI)"]
    ADAPTER["TriggerSourceAdapter [Slices 7-9] (FSEvents / Sensor / Cron Schedule)"]
  end

  subgraph Ring0["Ring 0 — @mas-chat/daemon-core + state.sqlite 微内核"]
    BUS["CQRS Command Ingress + FiberMap<ThreadId> + PubSub<WorkspaceEvent>"]
    ROOT_A["Root Resident Thread A (e.g. gpt-6-astra, maxToolRounds=6, Personal Memory ON)"]
    ROOT_B["Root Resident Thread B (e.g. gemini-4-argon, maxToolRounds=6, Personal Memory ON)"]
    SUB_POOL["Isolated Subagent & System Threads (parentThreadId!=null | Dream, Same or Cross-Provider, Personal Memory OFF, maxToolRounds=24)"]
    OBS["Observability & Journal Commit Layer (Tracer Spans / Metrics / Zero Store Callbacks)"]
  end

  subgraph Ring1["Ring 1 — @mas-chat/sandbox-compute 受控算力舱 [Slice 6]"]
    PTC["Tier-2 Workbench (node --permission | python3 + sandbox-exec + taskpolicy -b) + Read-Only PtcHostBridge + Stateless llm_map"]
  end

  subgraph Ring2["Ring 2 — OS-as-a-Service 原生桥与带外审批环 [Slices 7-8]"]
    OS_RO["Read-Only OS Adapters (Spotlight mdfind / textutil / Vision OCR / RO-SQLite / vm_stat)"]
    APPROVAL["ApprovalGate Ticket + Out-of-Band OS Auth (Touch ID / SecurityAgent / Polkit / UAC)"]
  end

  subgraph Sandbox["MAS_CHAT_DATA_DIR 受管状态层"]
    BOARD["board/BOARD.md + archive/YYYY-MM.md (<=120 lines, 3-Way Section Merge + fs.watch)"]
    MEM_IDX["memory/MEMORY.md (<=200 lines Neutral 1-Hop Router)"]
    TOPICS["memory/topics/*.md (kind: topic | rubric) & user.md & inbox/ (Pure Markdown + mtimeMs/size Cache)"]
    SQLITE["state.sqlite (threads / thread_watches / entity_edges / friction_events / turns_fts / usage_ledger)"]
    JOURNALS["threads/<threadId>/turns.jsonl (session.created + turn.committed + headTurnId Rewind + 180k Folding)"]
    ARTIFACTS["web-documents/* & artifacts/* + workspaces/* [Slice 6]"]
  end

  USER -->|"POST /commands (202) & Single GET /api/events"| BUS
  ADAPTER -->|"Debounced ResourceChanged / Scheduled Submit"| BUS
  BUS -->|"Virtual Actor Wake"| ROOT_A
  BUS -->|"Virtual Actor Wake"| ROOT_B
  BUS -->|"Direct Inspect / Steer / ResolveCall"| SUB_POOL

  ROOT_A -->|"subagent.spawn / send / steer / await_threads"| SUB_POOL
  SUB_POOL -->|"Capability-Locked recall(authorizedRefs) + web-tools"| TOPICS
  ROOT_A -.->|"workbench_exec (Read-Only PTC)"| PTC
  SUB_POOL -.->|"workbench_exec (Compute + Stateless llm_map)"| PTC
  PTC -.->|"executeSdkOperation(read_only) & Emit artifact:"| ARTIFACTS
  PTC -.->|"Read-Only Telemetry & Vault Queries"| OS_RO
  ROOT_A -.->|"mutability == approval_required (Pure Deferred -> Suspended Ticket)"| APPROVAL
  USER -.->|"Out-of-Band Biometric / UI Approve -> ResolveCall"| APPROVAL
  SUB_POOL -->|"SubscriptionRef<Thread>.changes -> WatchStep(watchEpoch)"| ROOT_A

  ROOT_A <-->|"board patch/archive + tail board_delta (Frozen Top Instructions)"| BOARD
  ROOT_B <-->|"Cross-Provider Continuity ONLY via Human-Readable Markdown"| BOARD

  ROOT_A <-->|"Panorama Search + Span Read + Append Inbox"| MEM_IDX
  MEM_IDX --- TOPICS
  ROOT_A -->|"Seal Native Turns & SteerTurnPart"| JOURNALS
  SUB_POOL -->|"Seal Native Turns & Pending function_call"| JOURNALS
  ROOT_A -->|"Effect.withSpan & Audit Sinks"| OBS
  SUB_POOL -->|"Effect.withSpan & Audit Sinks"| OBS
  OBS -->|"usage_ledger / friction_events / entity_edges"| SQLITE
  SQLITE -->|"friction_events + Dream Brief"| SUB_POOL

  style PTC stroke-dasharray: 5 5
  style OS_RO stroke-dasharray: 5 5
  style APPROVAL stroke-dasharray: 5 5
```

---

## 5. 四层扁平记忆守门与 `BOARD.md` 小节级三路合并决策流

```mermaid
flowchart TB
  subgraph MemFlow["A. memory/ 四层单层扁平沙箱守门与权限隔离"]
    M_IN["Caller Request (Root Thread / Subagent Thread / User / Dream)"]
    M_PATH{"lstat + realpath Containment & Flat Layout?"}
    M_DENY["Reject: path_escape / forbidden_target (Blocks .., symlinks, .dream, topics/a/b.md)"]
    M_ROLE{"mountPersonalMemory == false?"}
    M_RUBRIC{"kind == rubric & ref in allowedRefs?"}
    M_LIVE{"Live Thread memory Tool vs Dream Maintenance?"}
    M_INBOX["appendInboxNote ONLY (wx inbox/YYYY-MM-DD-slug.md)"]
    M_GATE["Strict Write Gate: MEMORY.md <=200L Neutral Router | topics/*.md kind+summary<=120c"]
    M_READ["Lenient Read & (mtimeMs, size) Panorama Card (Top-12 summary + headings + CJK/Unicode relatedRefs)"]

    M_IN --> M_PATH
    M_PATH -->|"Invalid / Nested"| M_DENY
    M_PATH -->|"Valid 1-Hop .md"| M_ROLE
    M_ROLE -->|"Yes (Isolated Subagent)"| M_RUBRIC
    M_RUBRIC -->|"No (user.md / topic / unauth)"| M_DENY
    M_RUBRIC -->|"Yes"| M_READ
    M_ROLE -->|"No (Root Thread / User / Dream)"| M_LIVE
    M_LIVE -->|"Live Thread Note"| M_INBOX
    M_LIVE -->|"Live Read / Search"| M_READ
    M_LIVE -->|"Dream / User Write"| M_GATE
  end

  subgraph BoardFlow["B. board/BOARD.md 小节级确定性三路合并 (baseRev vs headRev)"]
    B_IN["board.patch / archive (baseRev, candidate)"]
    B_RING{"baseRev Valid & Retained in Ring?"}
    B_FAST{"base == head?"}
    B_SEC{"Per ## Section Slug Comparison"}
    B_ORTH["Orthogonal Section Add / Edit / Delete -> Auto-Take Changed Side"]
    B_SAME{"Both Modified Same ## Section: Any Base Line Deleted/Rewritten?"}
    B_ADD["Pure Additive Bullet Appends -> Deterministic Union Preserving Order"]
    B_CONF["Return board_conflict + Latest headContent Snapshot (Zero Silent Clobber)"]
    B_CAP{"Merged <= 120 Lines & <= 8 KB?"}
    B_COMMIT["Atomic Write BOARD.md -> rev = headRev + 1 -> Emit Compact <board_delta>"]

    B_IN --> B_RING
    B_RING -->|"Future Invalid / Evicted"| B_CONF
    B_RING -->|"Found"| B_FAST
    B_FAST -->|"Yes"| B_CAP
    B_FAST -->|"No (Concurrent Edit)"| B_SEC
    B_SEC -->|"Only 1 Side Changed Section"| B_ORTH
    B_ORTH --> B_CAP
    B_SEC -->|"Both Changed Same Section"| B_SAME
    B_SAME -->|"No (headRemoved==0 & candRemoved==0)"| B_ADD
    B_SAME -->|"Yes (Premise Deleted or Line Rewritten)"| B_CONF
    B_ADD --> B_CAP
    B_CAP -->|"Exceeds Ceiling"| B_CONF
    B_CAP -->|"Within Budget"| B_COMMIT
  end
```

---

## 6. 常驻 `AgentCell` 4 态生命周期与纪元解耦（0 空闲执行资源）

```mermaid
stateDiagram-v2
  state "Idle { base: Genesis | Branched } (常驻轻量 AgentCell · 0 Fiber / 0 Socket / 0 Timer)" as IDLE
  state "Running { base (只读冻结), draft, stepEpoch } (单发 ModelStep | ToolStep + wchan + retired)" as RUNNING
  state "Suspended { base (只读冻结), paused, gate } (0 执行纤程: Pending callId + 可选 WatchStep)" as SUSPENDED
  state "Archived { base, archivedAt, exitKind } (只读历史与检索保留 · 终结状态迁移)" as ARCHIVED

  [*] --> IDLE: createRootThread / spawnChild
  IDLE --> IDLE: Rewind(toTurnId) 从记录自包含坐标精确还原 Branched

  IDLE --> RUNNING: Submit -> 构造 draft(framePlan) & 派发首步 ModelStep
  RUNNING --> RUNNING: ModelStep <-> ToolStep 单步回流推进 / Gear 1-3 (coalesce | steer | preempt)
  RUNNING --> SUSPENDED: ToolStep 回流纯意图 Deferred -> 同事务落盘 inflight.json + watches/ticket
  
  SUSPENDED --> RUNNING: ResolveCall / Submit(并入 refs) / WatchStep(watchEpoch) 命中纪元 -> 派发下一 ModelStep
  SUSPENDED --> IDLE: Interrupt(abort_turn) / Rewind -> 同事务核销 watches/ticket 退回 base

  RUNNING --> IDLE: 终态 Completed 原子前滚 Branched (或 Abort/Fail 写旁支叶子退回原 base)
  IDLE --> ARCHIVED: Archive (级联归档未完结子线程)
  RUNNING --> ARCHIVED: Archive (异步关闭旧 stepScope + 级联归档子线程)
  SUSPENDED --> ARCHIVED: Archive (同事务核销 watches + 级联归档子线程)
  ARCHIVED --> [*]
```

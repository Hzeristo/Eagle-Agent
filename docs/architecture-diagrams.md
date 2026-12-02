# 架构边界、状态生命周期与数据流全景图

> **定位与反腐化准则**：本文件只维护代码自身难以一目了然的 **6 张拓扑、状态机与并发时序图**。  
> - **零手抄签名**：具体接口/Schema 以 `packages/protocol/src/*.ts` 编译器真源为准；核心文字规范见 [daemon-architecture-design.md](./daemon-architecture-design.md)；跨切片预留槽位见 [implementation-plan.md](./implementation-plan.md) §2；  
> - **术语边界**：图中 `Thread` 均指持久化 Agent 执行串（`threads/<threadId>/turns.jsonl`），而非 OS 线程；  
> - **机器锁死**：图 1 的分层依赖与全仓 9 道反胶水约束由 [`packages/protocol/src/architecture-dag.test.ts`](../packages/protocol/src/architecture-dag.test.ts) 在每次 `pnpm test` 时自动校验。

---

## 1. 包职责边界与单向依赖 DAG（Layer 0 → Layer 5）

实线节点为已封板包（Slices 1–5.7），虚线节点为计划新增包（Slice 6 `@mas-chat/sandbox-compute`）。依赖方向严格自上而下（仅允许向更低 Layer 引用）：

```mermaid
flowchart TB
  subgraph L0["Layer 0 — 纯协议与只读配置（零厂商 SDK / 零全局可变状态 / 唯一底层标准库 effect）"]
    PROTO["@mas-chat/protocol (Pure ADT FSM / TurnChannel / YieldGateSignal / Effect.Schema SSOT / EntityRef / Folding)"]
    CFG["@mas-chat/config (Dual-Provider Env, Daemon Guardrails & Prompt Loader)"]
    CFG --> PROTO
  end

  subgraph L1["Layer 1 — 环回边界、沙箱工具包与内核持久化存储（零厂商 SDK）"]
    LOOPBACK["@mas-chat/loopback (Loopback Perimeter, Schedule Discovery & Stream Proxy)"]
    WEBTOOLS["@mas-chat/web-tools (SSRF-Checked read_web, baka_tsuki & SnapshotStore)"]
    MEM["@mas-chat/memory (Pure Markdown 4-Layer Memory & 3-Way BOARD.md ToolPack)"]
    STORE["@mas-chat/storage (Kernel-Only Schema v5 state.sqlite + Thread RunJournalStore)"]
    SANDBOX["@mas-chat/sandbox-compute [Slice 6] (Tier-2 Controlled Workbench & Read-Only PTC Bridge)"]
  end

  subgraph L2["Layer 2 — 原生双引擎薄协议流适配器（彼此隔离 / 无损保真原生结构 / 零存储依赖）"]
    RTOA["@mas-chat/runtime-openai (Official openai SDK / Responses store:false + Warm WS Pool)"]
    RTGM["@mas-chat/runtime-gemini (Official @google/genai SDK / Interactions store:true + Keep-Alive Pool)"]
  end

  subgraph L3["Layer 3 — 纯双厂商传输注册表（不自建 SDK 客户端 / 不持有业务 Store 或 ToolHost）"]
    BACKENDS["@mas-chat/backends (Pure SessionBinding -> ProviderAdapter Factory Registry)"]
  end

  subgraph L4["Layer 4 — 统一 Thread 事件微内核与函数式可观测性（零厂商 SDK）"]
    CORE["@mas-chat/daemon-core (DaemonKernel / Thread AgentCell / ThreadMountPolicy ToolHost / SubscriptionRef / Observability Layer)"]
  end

  subgraph L5["Layer 5 — 端应用入口（零厂商 SDK；state.sqlite 仅归 daemon 独占，cli/web 薄客户端零 storage 依赖）"]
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
  DAEMON --> STORE
  WEB -.->|"HTTP/SSE (daemon.json :4319)"| DAEMON
  CLI -.->|"HTTP/SSE (daemon.json :4319)"| DAEMON

  style SANDBOX stroke-dasharray: 5 5
```

**AST 架构棘轮速查表（`architecture-dag.test.ts` Gates 1–9）**：

| Gate | 机器强制约束摘要 |
| --- | --- |
| **Gate 1–2** | 严格单向 `PACKAGE_LAYER_RANK`；`@mas-chat/protocol` 唯一运行时外部依赖为 `["effect"]`；`openai` / `@google/genai` 仅限各自 Layer 2 包；`@mas-chat/storage`（含 `devDependencies`）仅限 `daemon-core` 与 `apps/daemon` 依赖；DOM 类型库仅限 `@mas-chat/web` |
| **Gate 3–5** | `@mas-chat/protocol` 禁 Node I/O 与硬编码业务工具名；生产源码禁模块级有状态 `/g`、`/y` 正则单例；薄客户端禁引内核/后端/运行时 |
| **Gate 6** | 服务端仅 `apps/daemon` 持有唯一 `ManagedRuntime`（禁内部 `Effect.run*` 逃逸）；禁裸 `new AbortController()` 与内核层裸 `new Promise` Waiter |
| **Gate 7** | 核心协议与状态机模块严禁手写 `_tag` 级联 `if/else` 或含模糊 `default:` 的 `switch`，强制 `Match.tagsExhaustive` |
| **Gate 8** | `Layer 0–4` 与 `apps/{daemon,cli}` 禁裸 `setTimeout` / `setInterval`（仅 `SleepWakeMonitor` 挂钟跳变探针单点豁免），统一走 `Schedule` + `Clock` |
| **Gate 9** | 禁 `storage/memory/web-tools` 的 `*Store` 声明 `onXxx` 构造回调；禁私设 4 类 `WorkspaceEvent` 之外的跨包 SSE 事件；永久封禁已退役模块路径复活 |

---

## 2. 单轮 8 状态 `TurnStateMachine` 与四档交互控制（Gear 1–4 + `Scope` 收口）

```mermaid
stateDiagram-v2
  [*] --> PREPARING: open turnScope
  PREPARING --> STEP_QUEUED_OR_THINKING: turnStarted(turnId, idx=0)
  [*] --> STEP_QUEUED_OR_THINKING: resume/attach(visibleChars==0)
  [*] --> STEP_STREAMING_TEXT: resume/attach(visibleChars>0)

  STEP_QUEUED_OR_THINKING --> STEP_STREAMING_TEXT: visibleTextDelta(chars>0)
  STEP_QUEUED_OR_THINKING --> EXECUTING_LOCAL_TOOLS: requiresAction / functionCalls
  STEP_STREAMING_TEXT --> EXECUTING_LOCAL_TOOLS: requiresAction / functionCalls

  STEP_QUEUED_OR_THINKING --> CANCELLING_TURN: Gear 1 coalesce (idx==0 & visibleChars==0)
  CANCELLING_TURN --> STEP_QUEUED_OR_THINKING: coalesceRestarted(replacementTurnId, idx=0)

  STEP_STREAMING_TEXT --> PREEMPTING_STEP: Gear 3 preempt_step (closes stepScope only)
  STEP_QUEUED_OR_THINKING --> PREEMPTING_STEP: Gear 3 preempt_step (idx>0)
  EXECUTING_LOCAL_TOOLS --> PREEMPTING_STEP: Gear 3 preempt_step (synthesizes code=preempted for unfinished call_id)

  PREEMPTING_STEP --> STEP_BOUNDARY: cancel active step & seal 0..k-1 prefix
  EXECUTING_LOCAL_TOOLS --> STEP_BOUNDARY: all Immediate batch toolResults persisted
  STEP_STREAMING_TEXT --> STEP_BOUNDARY: step completed & pendingSteerCount > 0
  STEP_QUEUED_OR_THINKING --> STEP_BOUNDARY: step completed & pendingSteerCount > 0

  STEP_BOUNDARY --> STEP_QUEUED_OR_THINKING: drain <steer_update> -> beginInteraction(idx+1) -> open fresh stepScope

  PREPARING --> CANCELLING_TURN: Gear 4 abort_turn
  STEP_QUEUED_OR_THINKING --> CANCELLING_TURN: Gear 4 abort_turn
  STEP_STREAMING_TEXT --> CANCELLING_TURN: Gear 4 abort_turn
  EXECUTING_LOCAL_TOOLS --> CANCELLING_TURN: Gear 4 abort_turn
  STEP_BOUNDARY --> CANCELLING_TURN: Gear 4 abort_turn
  PREEMPTING_STEP --> CANCELLING_TURN: Gear 4 abort_turn

  STEP_QUEUED_OR_THINKING --> TERMINAL: terminal step (pendingSteerCount==0)
  STEP_STREAMING_TEXT --> TERMINAL: terminal step (pendingSteerCount==0)
  EXECUTING_LOCAL_TOOLS --> TERMINAL: tool_round_limit / identicalCallStreak>=3 / YieldGateSignal(Deferred)
  CANCELLING_TURN --> TERMINAL: remote cancel or localStop sealed
  PREPARING --> TERMINAL: Scope finalizer settles cleanly on error/interrupt
  TERMINAL --> [*]
```

> **Gear 2（`steer`）**：在非取消/终态收到 `Submit(steer / coalesce_or_steer)` 时暂存至步边界缓冲，抵达 `STEP_BOUNDARY` 时包裹 `<steer_update>` 注入 `interactionIndex + 1`。

---

## 3. 单轮流式管道（`TurnChannel`）、只读并发批处理与代数挂起时序图

```mermaid
sequenceDiagram
  autonumber
  participant Caller as AgentCell Loop (runScopedCellBurst)
  participant Chan as TurnChannel (@mas-chat/protocol)
  participant Store as RunJournalStore (inflight.json / turns.jsonl)
  participant SDK as Thin ProviderFrame Adapter (OpenAI / Gemini)
  participant Tools as LocalToolHost (ToolPacks)

  Caller->>Chan: runScopedCellBurst(TurnChannel)
  Chan->>Store: beginTurn (Milestone 1: create inflight.json, wchan=ProviderTtft)
  Chan->>SDK: open(nativeRequest, stepScope) -> Stream<ProviderFrame>

  SDK-->>Chan: ProviderFrame.Created(responseId / taskId)
  Chan->>Store: checkpointTurn (Milestone 2: persist responseId + cursor, wchan=ProviderStream)
  Chan-->>Caller: WorkspaceEvent.ThreadStateChanged(wchan=ProviderStream)

  loop Streaming Reasoning & Commentary / Text
    SDK-->>Chan: ProviderFrame (ReasoningDelta / TextDelta)
    Note over Chan: Pure ADT Reduce in RAM (zero per-delta disk fsync)
    Chan-->>Caller: WorkspaceEvent.TurnStreamDelta
  end

  alt Step Requests Immediate Read/Write Tools
    SDK-->>Chan: ProviderFrame.FunctionCalls + StepCompleted(nativeItems)
    Chan->>Store: checkpointTurn(flush=true, wchan=ToolIo)
    Note over Chan,Tools: partitionToolCallsByMutability(name, args.action)
    par Contiguous mutability == "read_only" batch
      Chan->>Tools: execute(call_1, stepScope)
      Chan->>Tools: execute(call_2, stepScope)
    and Serial state_mutating / append_only batch
      Chan->>Tools: execute(call_3, stepScope)
    end
    Tools-->>Chan: ToolOutcome.Immediate(output) (+ increment retired counters)
    Chan->>Store: recordToolResult (Milestone 3: durable per call_id)
    Chan->>Store: beginInteraction(idx+1, prefix + <steer_update>) (Milestone 4)
    Chan->>SDK: continuation open(full local native history, store:false / no prev_id)
  else Tool Returns ToolOutcome.Deferred (ask_parent / await_threads / approval_required)
    Tools-->>Chan: ToolOutcome.Deferred(reason, deadlineMs?)
    Chan->>Store: flush pending function_call(callId) to inflight.json
    Chan-->>Caller: fail(YieldGateSignal(callId, reason)) -> close Scope (0 RAM / 0 Socket)
    Note over Caller: SubscriptionRef -> CellState.Suspended(pendingCallId, reason)
  end

  alt Mid-Stream Mailbox Delivers Preempt / Coalesce / Abort
    Caller->>Chan: close stepScope / turnScope (+ server cancel if background)
  end

  SDK-->>Chan: ProviderFrame.StepCompleted (final step)
  Chan->>Store: recordTurnOutput (Milestone 5: append 1 line to turns.jsonl & unlink inflight.json)
  Note over Store: JournalCommitSink atomically updates usage_ledger + turns_fts + entity_edges
  Chan-->>Caller: WorkspaceEvent.TurnCommitted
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
  SUB_POOL -->|"Capability-Locked recall(refs U rubricRefs U runMinted) + web-tools"| TOPICS
  ROOT_A -.->|"workbench_exec (Read-Only PTC)"| PTC
  SUB_POOL -.->|"workbench_exec (Compute + Stateless llm_map)"| PTC
  PTC -.->|"executeSdkOperation(read_only) & Emit artifact:"| ARTIFACTS
  PTC -.->|"Read-Only Telemetry & Vault Queries"| OS_RO
  ROOT_A -.->|"mutability == approval_required (ToolOutcome.Deferred)"| APPROVAL
  USER -.->|"Out-of-Band Biometric / UI Approve -> ResolveCall"| APPROVAL
  SUB_POOL -->|"SubscriptionRef<CellState>.changes -> ResolveCall"| ROOT_A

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

## 6. 统一 `Thread (AgentCell)` 状态迁移与冷挂起恢复生命周期

```mermaid
stateDiagram-v2
  state "Idle (0 Active Fiber / 0 RAM Queue / headTurnId & contextStartTurnId Ready)" as IDLE
  state "Queued (Waiting Concurrency Permit)" as QUEUED
  state "Running (Active Scope + wchan: ProviderTtft|ProviderStream|ToolIo|SandboxCpu + Monotonic retired)" as RUNNING
  state "Suspended (0 Fiber / 0 Socket: Pending function_call[callId] — AskingParent | AskingUser | AwaitingThreads | AwaitingApproval)" as SUSPENDED
  state "Archived (ExitKind: completed | stalled | cancelled | budget_exhausted | faulted)" as ARCHIVED

  [*] --> IDLE: POST /api/threads (Root Seat)
  [*] --> QUEUED: subagent.spawn (Initial Submit Enqueued)

  IDLE --> QUEUED: ThreadCommand.Submit
  IDLE --> IDLE: ThreadCommand.Rewind(toTurnId) moves headTurnId pointer (Raw turns.jsonl Intact)

  QUEUED --> RUNNING: FiberMap Activates Loop & Acquires Permit / Warm Lease

  RUNNING --> RUNNING: Read-Only Parallel Batch / Submit(coalesce_or_steer) / Interrupt(preempt_step)
  RUNNING --> SUSPENDED: ToolOutcome.Deferred -> YieldGateSignal -> Seal Pending Call & Close Scope

  SUSPENDED --> QUEUED: ThreadCommand.ResolveCall(callId, output) [Parent/User Reply | SubscriptionRef Gate | Approval | Timeout]

  RUNNING --> IDLE: TurnCommitted & Mailbox Empty (Fiber Exits FiberMap -> 0 RAM)
  RUNNING --> ARCHIVED: ThreadCommand.Archive or Subagent Terminal ExitKind
  SUSPENDED --> ARCHIVED: ThreadCommand.Archive / Interrupt(abort_turn)
  ARCHIVED --> [*]
```

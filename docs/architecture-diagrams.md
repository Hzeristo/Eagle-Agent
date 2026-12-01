# 架构边界、状态生命周期与数据流全景图

> **定位与反腐化准则**：本文件只维护代码自身难以一目了然的 **6 张结构、并发时序与守门决策流图**（包依赖有向无环图、`TurnStateMachine` 全双工状态迁移图、单轮并发背压与落盘时序图、同心三环多 `Thread` 执行串内核数据流图、四层记忆守门与 `BOARD.md` 三路合并决策流图，以及 Schema v5.0 统一 `Thread (AgentCell)` 状态迁移、代数挂起恢复与响应式监听状态图）。  
> - **术语边界**：图中 `Thread` 均指**一条 Agent 执行串 / 会话轨迹**（`threads/<threadId>/turns.jsonl`），而非操作系统线程（`worker_threads`）；  
> - **严禁在此维护手绘 UML 接口/方法签名图**（以 `packages/protocol/src/*.ts` 编译器类型为唯一权威）；  
> - **跨切片字段是否空转**不在图中连线，统一由 `docs/implementation-plan.md` §2.2「跨切片协议字段与端口活性矩阵」跟踪；  
> - 图 1 的分层依赖方向由 `packages/protocol/src/architecture-dag.test.ts` 在每次 `pnpm test` 时自动扫描全仓 `package.json` 与 AST 强制锁死。

---

## 1. 包职责边界与单向依赖 DAG（Layer 0 → Layer 5）

实线节点为当前已落地包（Slice 1–5.6 已封板，Slice 5.7 执行破坏性收口），虚线节点为计划新增包（Slice 6 `@mas-chat/sandbox-compute`）。任何同层互引、跨层逆向引用、越权直连厂商 SDK、薄客户端直连内核/存储库、双栈并发逃逸、手写 `_tag` 级联分支或裸定时器均由 `architecture-dag.test.ts`（现行 Gates 1–6 已在线，Slice 5.7 合龙至 9 道 AST 门禁）红灯拦截。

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
    STORE["@mas-chat/storage (Kernel-Only Schema v5 state.sqlite + Thread RunJournalStore + Schedule Lease)"]
    SANDBOX["@mas-chat/sandbox-compute [Slice 6] (Tier-2 Controlled Workbench & Read-Only PTC Bridge)"]
  end

  subgraph L2["Layer 2 — 原生双引擎薄协议流适配器（彼此隔离 / 无损保真原生结构）"]
    RTOA["@mas-chat/runtime-openai (Official openai SDK / Responses store:false + Warm WS Pool)"]
    RTGM["@mas-chat/runtime-gemini (Official @google/genai SDK / Interactions store:true + Keep-Alive Pool)"]
  end

  subgraph L3["Layer 3 — 纯双厂商传输注册表（不自建 SDK 客户端 / 不持有业务 Store 或 ToolHost）"]
    BACKENDS["@mas-chat/backends (Pure SessionBinding -> ProviderAdapter Factory Registry)"]
  end

  subgraph L4["Layer 4 — 统一 Thread 事件微内核与函数式可观测性（零厂商 SDK）"]
    CORE["@mas-chat/daemon-core (DaemonKernel / Thread AgentCell & Mailbox [5.7] / ThreadMountPolicy ToolHost / SubscriptionRef / Observability Layer)"]
  end

  subgraph L5["Layer 5 — 端应用入口（零厂商 SDK；state.sqlite 仅归 daemon 独占，cli/web 薄客户端不依赖 storage）"]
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

**硬性架构红线**（由 `packages/protocol/src/architecture-dag.test.ts` 9 道 AST 门禁实时锁死，详见 [agent-event-architecture.md](./agent-event-architecture.md)）：
1. `@mas-chat/protocol` 严禁引入任何厂商 SDK、Node 专属 I/O、模块级可变单例或硬编码具名业务工具（唯一允许外部运行时依赖为无子依赖标准库 `["effect"]`）；全仓跨端共享的 `SafeIdSchema` 与客户端纯展示快照 DTO 统一收敛于此；全仓生产源码严禁模块级有状态 `/g` 或 `/y` 正则单例。
2. `@mas-chat/loopback` 仅依赖 `@mas-chat/protocol`、`@mas-chat/config` 与 `effect`；`state.sqlite`（`@mas-chat/storage`）严格只归服务端内核与守护进程（`daemon-core` + `apps/daemon`）持有——`runtime-openai`、`runtime-gemini`、`backends`、`apps/cli` 与 `apps/web` 在 `dependencies` 与 `devDependencies` 中均严禁依赖 `@mas-chat/storage`（`apps/daemon` 亦不再直连 `@mas-chat/memory` 或 `@mas-chat/runtime-*`，白板/记忆路由统一经 `DaemonKernel` 受管方法调用）；且全仓所有包必须具备独立 `tsconfig.test.json`（DOM 类型库严格隔离在 `@mas-chat/web`）。
3. `@mas-chat/runtime-openai` 与 `@mas-chat/runtime-gemini` 严禁互相引用，严禁直接依赖 `@mas-chat/web-tools`、`@mas-chat/memory` 或 `@mas-chat/storage`，且不持有 `TurnRunStore`（Layer 2 仅暴露无状态 `ProviderFrame` 流与 `open/resume/cancel`，单轮里程碑落盘统一由 Layer 4 驱动 `TurnChannel` 对接 `RunJournalStore`）；除这两个包外全仓严禁出现 `openai` 或 `@google/genai`。
4. **反双栈、函数式纯度与反胶水棘轮（Gates 6–9）**：
   - **Gate 6（已在线）**：`Layer 0 / 1 / 3 / 4` 与 `apps/daemon` 生产源码严禁 `Effect.run*` 逃逸（唯一持有 `ManagedRuntime`），服务端与内核各层严禁裸 `new AbortController()`，`@mas-chat/{protocol,storage,daemon-core}` 严禁裸 `new Promise(...)` Waiter，已退役模块路径永久禁止复活；
   - **Gate 7（Slice 5.7）**：状态机与控制协议核心模块严禁对 `Data.TaggedEnum` 手写级联 `if (x._tag === ...)` 或缺省 `default:` 的 `switch`，强制经 `Match.tagsExhaustive` 穷尽匹配；
   - **Gate 8（Slice 5.7）**：`Layer 0–4` 及服务端应用（`apps/daemon`、`apps/cli`）生产源码严禁裸调 `setTimeout` / `setInterval`（除 `SleepWakeMonitor` 物理挂钟跳变探针单点豁免外），所有退避、轮询、空闲淘汰、锁续期与日程统一走 `Effect` `Schedule` + `Clock`；
   - **Gate 9（Slice 5.7）**：禁止 `@mas-chat/{storage,memory,web-tools}` 的 `*Store` / 数据库连接构造选项声明 `onXxx` 回调钩子，禁止薄客户端依赖 `@mas-chat/storage`，禁止在 `@mas-chat/protocol` 的 4 种 `WorkspaceEvent` 之外私设跨包 SSE 事件类型，并永久封禁全部 22 个已物理删除的旧模块路径。

---

## 2. 单轮 8 状态 `TurnStateMachine` 与四档交互控制（Gear 1–4 + `Scope` 终结收口）

双原生薄流适配器共享 `@mas-chat/protocol` 纯函数八态状态机与 `TurnChannel`（双层 `Effect` `Scope`：`turnScope` + 每步旋转的 `stepScope`）。无论正常完结、网络/鉴权抛错、`YieldGateSignal` 代数挂起还是外层 `Fiber` 中断，`Effect.acquireUseRelease` 终结器均确定性收束至终态并释放全部底层连接与资源。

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

> **Gear 2（步间顺滑注入 `steer`）说明**：在除 `CANCELLING_TURN` 与 `TERMINAL` 外的任意状态收到 `Submit(steer / coalesce_or_steer)`，均暂存至当轮步边界缓冲而不打断当前步流或本地只读工具；待自然抵达 `STEP_BOUNDARY` 时统一包裹 `<steer_update>` 注入下一段 `interactionIndex + 1`。

---

## 3. 单轮流式管道（`TurnChannel`）、只读并发批处理与代数挂起落盘时序图

展示 Layer 2 薄 `ProviderFrame` 流适配器（无损携带原生结构）与 Layer 0 `TurnChannel` 零逐帧 `fsync` 归约、5 个恢复里程碑落盘点（`inflight.json`）、只读工具 `Effect.forEach(..., { concurrency: "unbounded" })` 并发执行、`ToolOutcome.Deferred -> YieldGateSignal` 代数冷挂起以及 `turns.jsonl` 单行封存的完整闭环：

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

## 4. Schema v5.0 同心三环架构：统一 `Thread` 微内核（Ring 0）、受控算力舱（Ring 1）与原生系统服务环（Ring 2）

展示系统如何在坚守「严禁裸宿主机 Shell、严禁跨根线程私聊、严禁明文凭据入上下文」的前提下，将统一 `Thread (AgentCell)` 微内核与正交可观测性层（Ring 0）、零外网近存算力舱（Ring 1）及桌面 OS 原生系统服务借力与带外审批闸门（Ring 2）分层闭合：

```mermaid
flowchart LR
  subgraph Inputs["输入与感知源"]
    USER["User (Web Workbench / Thin CLI)"]
    ADAPTER["TriggerSourceAdapter [Extension Slot] (FSEvents / Sensor / Cron Schedule)"]
  end

  subgraph Ring0["Ring 0 — @mas-chat/daemon-core + state.sqlite 微内核 [Slice 5.7 Clean-Slate]"]
    BUS["CQRS Command Ingress + FiberMap<ThreadId> + PubSub<WorkspaceEvent>"]
    ROOT_A["Root Resident Thread A (e.g. gpt-6-astra, maxToolRounds=6, Personal Memory ON)"]
    ROOT_B["Root Resident Thread B (e.g. gemini-4-argon, maxToolRounds=6, Personal Memory ON)"]
    SUB_POOL["Isolated Subagent & System Threads (parentThreadId=Some | Dream, Same or Cross-Provider, Personal Memory OFF by default, maxToolRounds=24)"]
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
    TOPICS["memory/topics/*.md (kind: topic | rubric) & user.md & inbox/ (Pure Markdown + mtimeMs/size Cache, 0 SQLite)"]
    SQLITE["state.sqlite (threads / thread_watches / entity_edges / friction_events / turns_fts / usage_ledger — 0 Queue/Event Tables)"]
    JOURNALS["threads/<threadId>/turns.jsonl (session.created + turn.committed ONLY + headTurnId Rewind + 180k Mechanical Folding)"]
    ARTIFACTS["web-documents/* & artifacts/* + workspaces/* [Slice 6]"]
  end

  USER -->|"POST /commands (202: Submit | Interrupt | ResolveCall | Rewind) & Single GET /api/events"| BUS
  ADAPTER -->|"Debounced ResourceChanged / Scheduled Submit"| BUS
  BUS -->|"Virtual Actor Wake"| ROOT_A
  BUS -->|"Virtual Actor Wake"| ROOT_B
  BUS -->|"Direct Inspect / Steer / ResolveCall"| SUB_POOL

  ROOT_A -->|"subagent.spawn(same or cross-provider) / send / steer / await_threads"| SUB_POOL
  SUB_POOL -->|"Capability-Locked recall(refs U rubricRefs U runMinted) + web-tools"| TOPICS
  ROOT_A -.->|"workbench_exec (Read-Only PTC)"| PTC
  SUB_POOL -.->|"workbench_exec (Compute + Stateless llm_map)"| PTC
  PTC -.->|"executeSdkOperation(read_only) & Emit artifact:"| ARTIFACTS
  PTC -.->|"Read-Only Telemetry & Vault Queries"| OS_RO
  ROOT_A -.->|"mutability == approval_required (ToolOutcome.Deferred)"| APPROVAL
  USER -.->|"Out-of-Band Biometric / UI Approve -> ResolveCall"| APPROVAL
  SUB_POOL -->|"SubscriptionRef<CellState>.changes (All | Quorum | FirstSuspended) -> ResolveCall"| ROOT_A

  ROOT_A <-->|"board patch/archive + tail board_delta (Frozen Top Instructions)"| BOARD
  ROOT_B <-->|"Cross-Provider Continuity ONLY via Human-Readable Markdown"| BOARD

  ROOT_A <-->|"Broad Panorama Search + Span Read + Append Inbox"| MEM_IDX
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

展示 `@mas-chat/memory` 如何在沙箱文件边界同时保证「严格单层扁平披露、默认零个人画像泄漏至隔离 Subagent、手工编辑容错」与「`BOARD.md` 亚毫秒级三路自动合入 vs 语义覆写冲突拦截」：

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

## 6. Schema v5.0 统一 `Thread (AgentCell)` 状态迁移、代数挂起恢复与 `wchan ⊕ retired` 状态面（Slice 5.7+）

展示根常驻线程与隔离 Subagent 线程如何共用同一套 `Data.TaggedEnum` 驱动的 `AgentCell` 状态机、`FiberMap<ThreadId>` 按需活化信箱与 5 种 `ThreadCommand`，以 `ToolOutcome.Deferred -> ResolveCall` 和 `SubscriptionRef<CellState>` 流组合替代旧版正则阻塞、信号表与一次性任务表（详规见 [agent-event-architecture.md](./agent-event-architecture.md)）：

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

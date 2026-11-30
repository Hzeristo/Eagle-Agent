# 架构边界、状态生命周期与数据流全景图

> **定位与反腐化准则**：本文件只维护代码自身难以一目了然的 **6 张结构、并发时序与守门决策流图**（包依赖有向无环图、`TurnStateMachine` 全双工状态迁移图、单轮并发背压与落盘时序图、同心三环多 Bot 内核数据流图、四层记忆守门与 `BOARD.md` 三路合并决策流图，以及 Schema v5.0 一等 `AgentCell` 进程与纯因果 `ContinuationTicket` 挂起唤醒状态图）。  
> - **严禁在此维护手绘 UML 接口/方法签名图**（以 `packages/protocol/src/*.ts` 编译器类型为唯一权威）；  
> - **跨切片字段是否空转**不在图中连线，统一由 `docs/implementation-plan.md` §2.4「跨切片协议字段与端口活性矩阵」跟踪；  
> - 图 1 的分层依赖方向由 `packages/protocol/src/architecture-dag.test.ts` 在每次 `pnpm test` 时自动扫描全仓 `package.json` 强制锁死。

---

## 1. 包职责边界与单向依赖 DAG（Layer 0 → Layer 5）

实线节点为当前已落地包（Slice 1–5.6，历史过渡包 `@mas-chat/application` 及 10 个手搓/v3 遗留模块已物理删除），虚线节点为计划新增包（Slice 6 `@mas-chat/sandbox-compute`）。任何同层互引、跨层逆向引用、越权直连厂商 SDK 或双栈并发逃逸均由 `architecture-dag.test.ts`（6 道 AST 门禁）红灯拦截。

```mermaid
flowchart TB
  subgraph L0["Layer 0 — 纯协议与只读配置（零厂商 SDK / 零全局可变状态 / Slice 5.6 起唯一底层库 effect）"]
    PROTO["@mas-chat/protocol (Pure FSM / Effect.Schema SSOT [5.6] / EntityRef / Tool Stub Compiler / Folding)"]
    CFG["@mas-chat/config (Dual-Provider Env, Daemon Guardrails & Prompt Loader)"]
    CFG --> PROTO
  end

  subgraph L1["Layer 1 — 环回边界、沙箱工具包与持久化存储（零厂商 SDK）"]
    LOOPBACK["@mas-chat/loopback (Zero-SQLite Loopback Perimeter, CLI Discovery & Backpressure Proxy)"]
    WEBTOOLS["@mas-chat/web-tools (SSRF-Checked read_web, baka_tsuki & SnapshotStore)"]
    MEM["@mas-chat/memory (Flat 4-Layer Memory & 3-Way BOARD.md ToolPack)"]
    STORE["@mas-chat/storage (Schema v4->v5 state.sqlite + RunJournalStore + Migrator)"]
    SANDBOX["@mas-chat/sandbox-compute [Slice 6] (Tier-2 Controlled Workbench & Read-Only PTC Bridge)"]
  end

  subgraph L2["Layer 2 — 原生双引擎运行时（彼此隔离 / 仅认识 LocalToolHost 端口）"]
    RTOA["@mas-chat/runtime-openai (Official openai SDK / Responses store:false + Warm WS Pool)"]
    RTGM["@mas-chat/runtime-gemini (Official @google/genai SDK / Interactions store:true + Keep-Alive Pool)"]
  end

  subgraph L3["Layer 3 — 后端注册与按角色能力装配（不自建 SDK 客户端）"]
    BACKENDS["@mas-chat/backends (BackendRegistry + createToolHostForRole)"]
  end

  subgraph L4["Layer 4 — 常驻多 Bot 事件微内核（零厂商 SDK）"]
    CORE["@mas-chat/daemon-core (DaemonKernel / Unified AgentCell [5.6] / PubSub / recall / DreamRunner)"]
  end

  subgraph L5["Layer 5 — 端应用入口（零厂商 SDK）"]
    DAEMON["@mas-chat/daemon (127.0.0.1:4319 Single-Writer HTTP + Multiplexed SSE)"]
    WEB["@mas-chat/web (127.0.0.1:8787 Lock-Free Loopback Gateway & Full-TS 3-Pane Workbench)"]
    CLI["@mas-chat/cli (Zero-SQLite Thin HTTP/SSE Client)"]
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
  BACKENDS --> WEBTOOLS
  BACKENDS --> MEM
  BACKENDS -.-> SANDBOX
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
  WEB --> STORE

  DAEMON --> CORE
  DAEMON --> CFG
  DAEMON --> LOOPBACK
  DAEMON --> MEM
  DAEMON --> PROTO
  DAEMON --> STORE
  WEB -.->|"HTTP/SSE (daemon.json :4319)"| DAEMON
  CLI -.->|"HTTP/SSE (daemon.json :4319)"| DAEMON

  style SANDBOX stroke-dasharray: 5 5
```

**硬性架构红线**（由 `packages/protocol/src/architecture-dag.test.ts` 6 道 AST 门禁实时锁死）：
1. `@mas-chat/protocol` 严禁引入任何厂商 SDK、Node 专属 I/O、模块级可变单例或硬编码具名业务工具（唯一允许外部运行时依赖为无子依赖标准库 `["effect"]`，手搓 `optics.ts` / `boundary.ts` / `tool-schema-gate.ts` / `sidecar.ts` 已物理删除）；全仓生产源码严禁模块级有状态 `/g` 或 `/y` 正则单例。
2. `@mas-chat/loopback` 仅依赖 `@mas-chat/protocol`、`@mas-chat/config` 与 `effect`（零 SQLite、零厂商 SDK）；薄客户端 `@mas-chat/cli` 与 `@mas-chat/web` 严禁依赖内核/后端/运行时包，且全仓所有包必须具备独立 `tsconfig.test.json`（DOM 类型库严格隔离在 `@mas-chat/web`）。
3. `@mas-chat/runtime-openai` 与 `@mas-chat/runtime-gemini` 严禁互相引用，严禁直接依赖 `@mas-chat/web-tools`、`@mas-chat/memory` 或 `@mas-chat/storage`（运行时持久化统一走 `@mas-chat/protocol` 定义的单一端口 `TurnRunStore`）；除这两个包外全仓严禁出现 `openai` 或 `@google/genai`。
4. **反双栈逃逸棘轮（Gate 6 已在线）**：`Layer 0 / 0.5 / 1 / 3 / 4` 与 `apps/daemon` 生产源码严禁出现 `Effect.run*` 逃逸（执行权统一收口至 `apps/daemon` 全进程唯一 `ManagedRuntime` 与 Layer 2 原生流边界桥），服务端与内核各层严禁新建裸 `new AbortController()`，`@mas-chat/{protocol,storage,daemon-core}` 严禁新建裸 `new Promise(...)` Waiter，且 10 个已退役历史文件路径永久禁止复活。

---

## 2. 单轮 8 状态 `TurnStateMachine` 与四档交互控制（Gear 1–4 + RAII 收口）

双原生运行时共享同一套纯状态机与 `TurnExecutionController`。无论正常完结、网络/鉴权抛错还是消费者 `return()` 提前脱钩，最外层 `try / catch / finally` 均强制收束至 `TERMINAL` 并清退全部未决 `interrupt()` Promise Waiter。

```mermaid
stateDiagram-v2
  [*] --> PREPARING: backend.start()

  PREPARING --> STEP_QUEUED_OR_THINKING: turnStarted(turnId, idx=0)
  [*] --> STEP_QUEUED_OR_THINKING: backend.attach(visibleChars==0)
  [*] --> STEP_STREAMING_TEXT: backend.attach(visibleChars>0)

  STEP_QUEUED_OR_THINKING --> STEP_STREAMING_TEXT: visibleTextDelta(chars>0)
  STEP_QUEUED_OR_THINKING --> EXECUTING_LOCAL_TOOLS: requiresAction / functionCalls
  STEP_STREAMING_TEXT --> EXECUTING_LOCAL_TOOLS: requiresAction / functionCalls

  STEP_QUEUED_OR_THINKING --> CANCELLING_TURN: Gear 1 coalesce (idx==0 & visibleChars==0)
  CANCELLING_TURN --> STEP_QUEUED_OR_THINKING: coalesceRestarted(replacementTurnId, idx=0)

  STEP_STREAMING_TEXT --> PREEMPTING_STEP: Gear 3 preempt_step (aborts stepController only)
  STEP_QUEUED_OR_THINKING --> PREEMPTING_STEP: Gear 3 preempt_step (idx>0)
  EXECUTING_LOCAL_TOOLS --> PREEMPTING_STEP: Gear 3 preempt_step (synthesizes code=preempted for unfinished call_id)

  PREEMPTING_STEP --> STEP_BOUNDARY: cancel active step & seal 0..k-1 prefix
  EXECUTING_LOCAL_TOOLS --> STEP_BOUNDARY: all batch toolResults persisted
  STEP_STREAMING_TEXT --> STEP_BOUNDARY: step completed & pendingSteerCount > 0
  STEP_QUEUED_OR_THINKING --> STEP_BOUNDARY: step completed & pendingSteerCount > 0

  STEP_BOUNDARY --> STEP_QUEUED_OR_THINKING: drain <steer_update> -> beginInteraction(idx+1) -> rotateStepController

  PREPARING --> CANCELLING_TURN: Gear 4 abort_turn
  STEP_QUEUED_OR_THINKING --> CANCELLING_TURN: Gear 4 abort_turn
  STEP_STREAMING_TEXT --> CANCELLING_TURN: Gear 4 abort_turn
  EXECUTING_LOCAL_TOOLS --> CANCELLING_TURN: Gear 4 abort_turn
  STEP_BOUNDARY --> CANCELLING_TURN: Gear 4 abort_turn
  PREEMPTING_STEP --> CANCELLING_TURN: Gear 4 abort_turn

  STEP_QUEUED_OR_THINKING --> TERMINAL: terminal step (pendingSteerCount==0)
  STEP_STREAMING_TEXT --> TERMINAL: terminal step (pendingSteerCount==0)
  EXECUTING_LOCAL_TOOLS --> TERMINAL: tool_round_limit / activeTurnId superseded
  CANCELLING_TURN --> TERMINAL: remote cancel or localStop sealed
  PREPARING --> TERMINAL: RAII finally settleRemainingWaiters on error/detach
  TERMINAL --> [*]
```

> **Gear 2（步间顺滑注入 `steer`）说明**：在除 `CANCELLING_TURN` 与 `TERMINAL` 外的任意状态调用 `exec.steer(items)`，均无锁推入内存 `steerQueue` 而不打断当前步流或本地只读工具；待自然抵达 `STEP_BOUNDARY` 时统一包裹 `<steer_update>` 注入下一轮 `interactionIndex + 1`。

---

## 3. 单轮异步背压、只读并发批处理与落盘里程碑时序图

展示内存中流式增量零 `fsync` 归约、5 个关键恢复里程碑落盘点（`inflight.json`）、只读工具 `Effect.forEach(..., { concurrency: "unbounded" })` 并发执行以及 `turns.jsonl` 单行封存的完整闭环：

```mermaid
sequenceDiagram
  autonumber
  participant Caller as Caller / Supervisor
  participant Exec as TurnExecutionController & Channel
  participant Store as RunStore (inflight.json / turns.jsonl)
  participant SDK as Native Transport (OpenAI / Gemini)
  participant Tools as LocalToolHost (ToolPacks)

  Caller->>Exec: start(input) -> TurnExecution
  Caller->>Exec: next() / for await
  Exec->>Store: beginTurn (Milestone 1: create inflight.json)
  Exec->>SDK: create(request, stepSignal)

  SDK-->>Exec: created (responseId / taskId)
  Exec->>Store: checkpointTurn (Milestone 2: persist responseId + cursor)
  Exec-->>Caller: emit(lifecycle: in_progress) [demand backpressure]

  loop Streaming Reasoning & Commentary / Text
    SDK-->>Exec: SSE delta
    Note over Exec: Reduce in RAM (zero per-delta disk fsync)
    Exec-->>Caller: emit(reasoning / assistant_text)
  end

  alt Step Requests Local Tools
    SDK-->>Exec: step terminal with function_calls
    Exec->>Store: checkpointTurn(flush=true)
    Note over Exec,Tools: partitionToolCallsByMutability(name, args.action)
    par Contiguous mutability == "read_only" batch
      Exec->>Tools: execute(call_1, stepSignal)
      Exec->>Tools: execute(call_2, stepSignal)
    and Serial state_mutating / append_only batch
      Exec->>Tools: execute(call_3, stepSignal)
    end
    Tools-->>Exec: JsonObject results (or synthesized {code: "preempted"})
    Exec->>Store: recordToolResult (Milestone 3: durable per call_id)
    Exec-->>Caller: emit(local.tool.result)
    Exec->>Store: beginInteraction(idx+1, prefix + <steer_update>) (Milestone 4)
    Exec->>Exec: rotateStepController()
    Exec->>SDK: continuation create(full local history, store:false / no prev_id)
  end

  alt Mid-Stream Caller Preempts / Coalesces / Aborts
    Caller->>Exec: interrupt(coalesce | preempt_step | abort_turn)
    Exec->>Exec: notifyInterrupt() wakes channel backpressure immediately
    Exec->>SDK: abort stepController (+ server cancel if background)
  end

  SDK-->>Exec: final step completed
  Exec->>Store: recordTurnOutput (Milestone 5: append 1 line to turns.jsonl & unlink inflight.json)
  Exec-->>Caller: emit(terminal)
  Note over Exec: Outer try/catch/finally -> settleRemainingWaiters() guarantees zero hung Promises
```

---

## 4. Schema v4.2 同心三环架构：微内核（Ring 0）、受控算力舱（Ring 1）与原生系统服务环（Ring 2）

展示系统如何在坚守「严禁裸宿主机 Shell、严禁 Bot-to-Bot 私聊回音壁、严禁明文凭据入上下文」的前提下，将自研认知微内核（Ring 0）、零外网近存算力舱（Ring 1）与桌面 OS 原生系统服务借力及带外审批闸门（Ring 2）有机分层闭合：

```mermaid
flowchart LR
  subgraph Inputs["输入与感知源"]
    USER["User (Web Workbench / Thin CLI)"]
    ADAPTER["TriggerSourceAdapter [Extension Slot] (FSEvents / Sensor / Cron)"]
  end

  subgraph Ring0["Ring 0 — @mas-chat/daemon-core + state.sqlite 微内核 [Live: Unified AgentCell & PubSub]"]
    ROUTER["TriggerBatcher & SubscriptionRouter & PubSub (ReplayWindow) [Live]"]
    BOT_A["Resident Bot Cell A (e.g. gpt-6-astra, maxToolRounds=6)"]
    BOT_B["Resident Bot Cell B (e.g. gemini-4-argon, maxToolRounds=6)"]
    WPOOL["Scoped Worker Cell Pool (Zero-Persona, Multi-Turn [5.6/7], maxSteps=24)"]
    DREAM["Manual DreamRunner (Cascade Invalidation & Consolidation)"]
  end

  subgraph Ring1["Ring 1 — @mas-chat/sandbox-compute 受控算力舱 [Slice 6]"]
    PTC["Tier-2 Workbench (node --permission | python3 + sandbox-exec + taskpolicy -b) + Read-Only PtcHostBridge"]
  end

  subgraph Ring2["Ring 2 — OS-as-a-Service 原生桥与带外审批环 [Post-Slice 6 扩展]"]
    OS_RO["Read-Only OS Adapters (Spotlight mdfind / textutil / Vision OCR / RO-SQLite / vm_stat)"]
    APPROVAL["ApprovalGate Ticket + Out-of-Band OS Auth (Touch ID / SecurityAgent / Polkit / UAC)"]
  end

  subgraph Sandbox["MAS_CHAT_DATA_DIR 受管状态层"]
    BOARD["board/BOARD.md + archive/YYYY-MM.md (<=120 lines, 3-Way Section Merge) [Live]"]
    MEM_IDX["memory/MEMORY.md (<=200 lines Neutral 1-Hop Router) [Live]"]
    TOPICS["memory/topics/*.md (kind: topic | rubric) & user.md & inbox/ [Live]"]
    MEM_FTS["memory/.dream/memory-index.sqlite (FTS5 trigram + Top-12 Panorama) [Live]"]
    SQLITE["state.sqlite (bots / epochs / jobs / signals / entity_edges / friction_events / turns_fts / usage_ledger) [Live]"]
    JOURNALS["bots/*/epochs/*/turns.jsonl & jobs/*/turns.jsonl (Native Sealed History + 180k Cold Folding) [Live]"]
    ARTIFACTS["web-documents/* & artifacts/* [Live] + workspaces/* [Slice 6]"]
  end

  USER -->|"Say / Gear 1-4 Steer & Preempt"| BOT_A
  USER -->|"Neutral Cross-Bot Review Packet"| BOT_B
  USER -->|"Direct Job / Steer"| WPOOL
  ADAPTER --> ROUTER
  ROUTER -->|"Fast-Path M:N Scope Subscription"| WPOOL
  ROUTER -->|"trigger_batch Envelope"| BOT_A

  BOT_A -->|"worker.spawn(JobBrief: refs + rubricRefs)"| WPOOL
  WPOOL -->|"Capability-Locked recall(refs U rubricRefs U runMinted) + web-tools"| TOPICS
  BOT_A -.->|"workbench_exec (Read-Only PTC)"| PTC
  WPOOL -.->|"workbench_exec (Zero-Net Compute-to-Data)"| PTC
  PTC -.->|"executeSdkOperation(read_only) & Emit artifact:"| ARTIFACTS
  PTC -.->|"Read-Only Telemetry & Vault Queries"| OS_RO
  BOT_A -.->|"mutability == approval_required (Top-Level ONLY)"| APPROVAL
  USER -.->|"Out-of-Band Biometric / UI Approve"| APPROVAL
  WPOOL -->|"Deliverable: Inline <=2400 chars + Spill Cursor"| BOT_A
  WPOOL -->|"Persist Full Trace & Deliverable"| SQLITE

  BOT_A <-->|"board patch/archive + tail board_delta (Frozen Top Instructions)"| BOARD
  BOT_B <-->|"Cross-Provider Continuity ONLY via Human-Readable Markdown"| BOARD

  BOT_A <-->|"Broad Panorama Search + Span Read + Append Inbox"| MEM_IDX
  MEM_IDX --- TOPICS
  TOPICS -->|"Direct In-Memory Diff + Lazy Sync"| MEM_FTS
  BOT_A -->|"Seal Native Turns & SteerTurnPart"| JOURNALS
  BOT_A -->|"coalesce / preempt / override / recall_hit"| SQLITE
  SQLITE -->|"friction_events + entity_edges"| DREAM
  DREAM -->|"Snapshot Backup + Neutral Router Gate"| TOPICS

  style PTC stroke-dasharray: 5 5
  style OS_RO stroke-dasharray: 5 5
  style APPROVAL stroke-dasharray: 5 5
```

---

## 5. 四层扁平记忆守门与 `BOARD.md` 小节级三路合并决策流（Slice 2 已落地）

展示 `@mas-chat/memory` 如何在沙箱文件边界同时保证「严格单层扁平披露、零个人画像泄漏至 Worker、手工编辑容错」与「`BOARD.md` 亚毫秒级三路自动合入 vs 语义覆写冲突拦截」：

```mermaid
flowchart TB
  subgraph MemFlow["A. memory/ 四层单层扁平沙箱守门与角色隔离"]
    M_IN["Caller Request (Bot / Worker / User / Dream)"]
    M_PATH{"lstat + realpath Containment & Flat Layout?"}
    M_DENY["Reject: path_escape / forbidden_target (Blocks .., symlinks, .dream, topics/a/b.md)"]
    M_ROLE{"Actor == worker?"}
    M_RUBRIC{"kind == rubric & ref in allowedRefs?"}
    M_LIVE{"Live Bot memory Tool vs Dream Maintenance?"}
    M_INBOX["appendInboxNote ONLY (wx inbox/YYYY-MM-DD-slug.md)"]
    M_GATE["Strict Write Gate: MEMORY.md <=200L Neutral Router | topics/*.md kind+summary<=120c"]
    M_READ["Lenient Read & FTS5 Panorama Card (Top-12 summary + headings + CJK/Unicode relatedRefs)"]

    M_IN --> M_PATH
    M_PATH -->|"Invalid / Nested"| M_DENY
    M_PATH -->|"Valid 1-Hop .md"| M_ROLE
    M_ROLE -->|"Yes (Zero-Persona Worker)"| M_RUBRIC
    M_RUBRIC -->|"No (user.md / topic / unauth)"| M_DENY
    M_RUBRIC -->|"Yes"| M_READ
    M_ROLE -->|"No (Bot / User / Dream)"| M_LIVE
    M_LIVE -->|"Live Bot Note"| M_INBOX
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

## 6. Schema v5.0 一等 `AgentCell` 进程生命周期与纯因果 `ContinuationTicket` 汇合图（Slices 5.5–9 目标态）

展示常驻 `Bot` 与受限 `Worker` 如何收敛至统一的 `Effect<A, E, R>` 驱动 `AgentCell` 底座，将秒～分钟级内存热 `Fiber + Scope` 与跨小时/跨重启零内存驻留的 SQLite `ContinuationTicket`（`all / quorum / race / approval` 纯因果边触发，零时间戳轮询）无缝闭合（详规见 [personal-agent-v5-design.md](./personal-agent-v5-design.md) §2）：

```mermaid
stateDiagram-v2
  state "IDLE / READY (Queued with Input or Continuation Frame)" as READY
  state "RUNNING (Active Fiber + RAII Scope + 8-State TurnStateMachine)" as RUNNING
  state "SUSPENDED (0 RAM / 0 Socket: Persisted ContinuationTicket in state.sqlite)" as SUSPENDED
  state "TRAMPOLINE (tail_continue: Clean Context Frame under Same JobHandle & Budget)" as TRAMPOLINE
  state "TERMINAL (Worker Sealed Deliverable | Bot Returns to IDLE)" as DONE

  [*] --> READY: User say / Routine Trigger / worker.spawn

  READY --> RUNNING: Acquire Concurrency Slot & Warm Transport Lease (OpenAI WS / Gemini H2 Pool)

  RUNNING --> RUNNING: Read-Only Parallel Tool Batch / Ring-1 Sandbox Exec (Bound to Scope)
  RUNNING --> TRAMPOLINE: tail_continue(nextObjective, carryRefs)
  TRAMPOLINE --> RUNNING: Archive Prior Slice & Start Fresh Turn Frame

  RUNNING --> SUSPENDED: awaitGate(all | quorum | race) / [BLOCKED] / approval_required -> Close Scope
  SUSPENDED --> READY: SQLite SAVEPOINT Causal Edge Satisfied (0-Polling Gate Flip / worker.resume / Approval Commit)
  SUSPENDED --> READY: Optional WakeClock Deadline Edge Fired (SleepWakeMonitor Catch-Up Safe)

  RUNNING --> DONE: Turn Completed (Silent Convergence or Visible Delivery) / Cancelled / Failed
  SUSPENDED --> DONE: Explicit Cancel or Ticket Expired
  DONE --> [*]
```

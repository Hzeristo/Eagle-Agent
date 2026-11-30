# Schema v4.2 → v5.0 垂直切片实施计划与活性台账

> **关联架构基线**：[personal-agent-v5-design.md](./personal-agent-v5-design.md)（Post-Slice 5 / Schema v5.0 演进总纲）、[daemon-architecture-design.md](./daemon-architecture-design.md)（同心三环与 v4.2 底座）、[architecture-diagrams.md](./architecture-diagrams.md)（包分层 DAG / 状态机 / 并发落盘时序与数据流图）、[agent-memory-design.md](./agent-memory-design.md) & [agent-memory-reference.md](./agent-memory-reference.md)（扁平四层记忆与 `BOARD.md` 规格）、[context-folding-design.md](./context-folding-design.md)（`180k` 冷热轨迹折叠）、[technical-route.md](./technical-route.md)（ADR 决策台账）。  
> **维护约定**：每个垂直切片（Slice）封板前必须同时满足：① 构建、类型检查（`tsgo` / `tsc`）与全量单测全绿；② 本切片**实现期技术债清零**；③ 跨切片预留端口显式登记于 §2.4 活性矩阵，目标切片封板时实测翻转为 `🟢 Live`。

---

## 1. 全局进度矩阵

| 切片 | 核心交付范围 | 当前状态 | 验证基线 | 封板阻塞项 |
| --- | --- | --- | --- | --- |
| **Slice 1** | Runtime Infra 换代（8 态 `TurnStateMachine` / `TurnExecution` / `ToolPack` / Gear 1–4 抢占 / `<steer_update>` 折叠保真）与提示词体系切换 | 🟢 **已清债验收封板** | 29 files / 276 tests | 无 |
| **Slice 2** | `@mas-chat/memory`（四层单层扁平记忆沙箱、`kind: "rubric"`、全景题要检索、`BOARD.md` 小节级三路合并、`memory`/`board` `ToolPack`） | 🟢 **已清债验收封板** | 31 files / 285 tests | 无 |
| **Slice 3 & 3.5** | `@mas-chat/storage` Schema v4（`state.sqlite`）、`@mas-chat/daemon-core` 与单真源透明工具中台（`.pyi`/`.d.ts` 桩编译 + `doc:`/`artifact:` 血缘闭包） | 🟢 **已清债验收封板** | 34 files / 300 tests | 无 |
| **Slice 4** | `apps/daemon`（`127.0.0.1` 单写者守护进程 + 多路复用 SSE + 休眠唤醒自愈）与无本地锁薄客户端 `apps/cli` | 🟢 **已清债验收封板** | 37 files / 307 tests | 无 |
| **Slice 4.5** | 全仓构造性整固（Fix-by-Construction 七大支柱、深模块重聚与 3 道 CI 架构棘轮，见 [slice-4.5-arch-remediation-plan.md](./slice-4.5-arch-remediation-plan.md)） | 🟢 **已清债验收封板** | Pillar 1–7 全绿 | 无 |
| **Slice 5** | `apps/web` 三栏常驻多 Bot 与全双工任务桌面工作台（同源零信任回环网关 + 纯 TS 单源 `WorkbenchStore` 投影 + 5 道 AST 架构棘轮，物理删除 `packages/application`） | 🟢 **已清债验收封板** | 40 files / 331 tests | 无 |
| **Slice 5.5** | 编译器与函数式传输筑基（`typescript@7.0.2` 原生并行检查链 + `effect@4.1.7` 微内核原语验证 + OpenAI `/v1/responses` WS 热池 & Gemini 受管 Keep-Alive 连接复用） | 🟢 **已清债验收封板** | 44 files / 347 tests | 无 |
| **Slice 5.6** | **全栈 `Effect 4` 替换式清仓重构**（「打扫干净屋子再接客」零新业务功能切片：Batch A/B/C 统一 `Effect.Schema` 单真源、物理删除 10 个手搓/历史过渡文件、主从合流 `AgentCell`、启用第 6 道反双栈 AST 棘轮） | 🟢 **已清债验收封板** | 50,463 prod LOC（净减 2,253 行，43 files / 344 tests，6-Gate 全绿） | 无 |
| **Slice 6** | `@mas-chat/sandbox-compute`（`Effect` `Scope` 托管 `node --permission` + Python PEP 578/`sandbox-exec`/`taskpolicy -b` + 只读 `PtcHostBridge` + 母语级 SDK） | ⚪ **待启动** | Slice 5.6 底座已就绪 | 合龙 `sandbox_artifact` 与 `workspaces/` |
| **Slice 7** | 零轮询代数 `ContinuationTicket`（`all/quorum/race/state_edge`）、Worker 多轮挂起冷恢复、`tail_continue` 与日志投影 `WakeClock`（Schema v5） | ⚪ **待启动** | Slice 5.6 `AgentCell` 已就绪 | 闭合 `idle` 自治唤醒、多轮冷恢复与尾续接 |
| **Slice 8** | 三级可治理 Action 体系（`Action Outbox` 草稿箱 + 第四档 `approval_required` `ApprovalGate` + `local_vault_ro` 等首批个人只读连接器） | ⚪ **待启动** | — | 合龙审批票据流与个人真实语境连接器 |
| **Slice 9** | 可演化 `workflows/*.md` 例程引擎（Selective 静态图预检 ⊕ 动态执行）与三级降噪 Proactive Service 闭环 | ⚪ **待启动** | — | 合龙 `TriggerSourceAdapter`、投机预备与多端触达 |

---

## 2. 已封板清债摘要、过渡接缝与端口活性矩阵

### 2.1–2.2 已封板切片 SWE 清债闭环摘要（Slices 1–5）

- **Runtime 与协议层（Slice 1 & 4.5）**：单出口 `finally` 统一清退未决 `interrupt()` Waiter；`GeminiBackend` 取消撞上 `requires_action` 强制 `stopTurn` 封存且里程碑惰性求值消除逐增量 `O(N²)` 克隆；全仓零裸 `as TerminalStatus` 强转；6 个业务 `ProtocolToolSpec` 归位各自 `ToolPack`，Layer 0 保持零运行时依赖与零业务工具名硬编码。
- **记忆、存储与守护微内核（Slice 2–3 & 4.5）**：`BoardStore` 实施宽读严写与纯追加小节自动合并；`MemoryStore` 单写者串行化并采用保留并发新增 `inbox/*.md` 的差集快照回滚；`SqliteKernelDb` 支持 `SAVEPOINT` 嵌套事务与具名 CAS 状态转移；`BotSupervisor` 落地单 Bot `KeyedMutex`、`Prepared*` 先验密钥校验与主动后台泵 `RunCell`；`WorkerPoolScheduler` 闭合取消盲窗并挂载 `ToolHub` 标准指纹幂等死循环熔断；`DreamRunner` 接入 `acquirePidSafeFileLock`、精确摩擦消费与 UTF-8 `Buffer` 字节尾切片。
- **守护网关、薄 CLI 与三栏 Web 工作台（Slice 4–5）**：首行 `enforceLoopbackZeroTrust` 覆盖 `/api/ping` 等全部端点，`CodedDomainError` + `assertNever` 消除跨层 `instanceof` 与漏映射 `500`，`createBoundedSseSink` 限制慢客户端积压，CLI `runWithCliArgs` 自封口拦截未知 `--flag`，`apps/web` 完成无锁同源网关切换。

### 2.3 跨切片架构过渡接缝状态（Category B）

早期 v3 单会话向 v4 多 Bot 守护进程演进登记的 **6 项过渡接缝（`B1`–`B6`）已于 Slice 2–5 全部回收清零**（其中最后一项 `B1` 已在 Slice 5 物理删除 `packages/application`、`proper-lockfile` 与 `RunBackend.cancel`）。当前无未结历史过渡壳。

### 2.4 跨切片协议字段与端口活性矩阵（Field Liveness & Wiring Matrix）

| 协议字段 / 端口槽位 | 定义位置 | 生产写入方（Producer） | 消费读取方（Consumer） | 当前状态与合龙切片 |
| --- | --- | --- | --- | --- |
| `TurnRunStore` (`TurnCheckpoint` / `TurnOutputCommit`) | `protocol/src/types.ts` | `@mas-chat/storage` `RunJournalStore`（`Effect` `Semaphore` 单键串行化；已物理删除 `journal-turn-engine.ts`） | `OpenAIBackend` / `GeminiBackend` | 🟢 **Live（Batch C 已收口）** |
| `executeSandboxedToolBatches` | `protocol/src/tool-batch-driver.ts` | `executeOpenAILocalToolStep` / `executeGeminiLocalToolStep` | 双引擎本地工具轮次驱动（`Effect.forEach` 读写并行批次、抢占/预算闭合、归属权校验） | 🟢 **Live（Batch B 已合龙）** |
| `TurnExecution.{inspectState, steer, interrupt, turnId}` & `makeManagedAbortSignal` & `TurnEventChannel` | `protocol/src/{turn-execution,turn-state-machine,turn-driver}.ts` | `OpenAIBackend` / `GeminiBackend` | `AgentCell`、`SubscriptionRouter`、`KernelWatchdog` | 🟢 **Live（Batch B–C 已合龙至 `AgentCell`）** |
| `SteerTurnPart` & `<steer_update>` | `protocol/src/{anatomy,folding}.ts` | 双引擎 `STEP_BOUNDARY` 注入器 | `analyzeTurn`、`180k` 冷折叠保真器、`DreamRunner` 脱水器与 Web 过程卡片 | 🟢 **Live** |
| `LocalToolDefinition.{capability, mutability, exposure, parameterSchema, returnSchema}` & `defineTool` / `defineToolOperation` | `protocol/src/{tool-host,schema}.ts` | `web-tools` / `memory` / `board` / `worker` / `recall` / `dream` `ToolPack` | `composeLocalToolHost`（`Effect.Schema` 单真源入参/出参守门、JSON Schema 派生、并行分批、`executeSdkOperation` 只读门禁；已物理删除 `tool-schema-gate.ts`） | 🟢 **Live（Batch A 已合龙）** |
| `compilePythonToolStubs` / `compileTypeScriptToolStubs` / `BackendRegistry.{describeToolCatalogForRole, compileSdkStubsForRole}` | `protocol/src/tool-stub-compiler.ts` & `backends/src/index.ts` | `LocalToolHost.sdkOperations`（由 `Effect.Schema` 自动派生） | `/api/tools/catalog` `.pyi` / `.d.ts` SDK 桩生成与 Slice 6 提示注入 | 🟢 **Live** |
| `ToolInvocationContext.{mintAuthorizedRef, emitProgress}` & `ToolPreemptedError` & `PtcRunFailure` | `protocol/src/tool-host.ts` | `createWebToolPack`（铸造 `doc:*`）与复合/工作台工具 | `AgentCell`（动态扩充 `allowedRefs` + `cites` 边）、`executeSandboxedToolBatches`（`:sub:n` 进度流） | 🟢 **Live** |
| `LocalToolHost.specs` & `customSpecs` | `protocol/src/{tool-host,tool-specs}.ts` | 各业务 `ToolPack.specs` | `formatToolMechanicalStub` / `folding.ts` / `inspectSessionContext` | 🟢 **Live** |
| `Data.TaggedError` 领域异常体系 / `CodedDomainError` / `createSchemaDecoders` / `exhaustiveTuple` | `protocol/src/{domain-errors,schema}.ts` | 全仓 `Data.TaggedError` 异常类与 `Effect.Schema` 边界解码器（已物理删除 `boundary.ts` 及 `memory`/`storage`/`daemon-core` 独立 `errors.ts`） | `apps/daemon` `statusForHttpError`、`@mas-chat/config`、各包边界入参校验 | 🟢 **Live（Batch A 已合龙）** |
| 官方 `effect/Optic`（`Optic.id / key / optionalKey / at / refine / forEach` + `modifyOptionalEffect`） | `effect/Optic` & `daemon-core/src/effect-kernel.ts` | 官方 `effect@4.0.0-beta.48`（已物理删除自建 `protocol/src/optics.ts`） | `protocol/src/folding.ts`、`apps/web/src/workbench-store.ts`、`daemon-core` 并发树穿透 | 🟢 **Live（Batch A 已合龙）** |
| 单一参数化 `AgentCell`、`PartitionedSemaphore` / `Semaphore`、`KernelEventBus`（`effect/PubSub` `ReplayWindow`）与 `runScopedSseEffect` | `daemon-core/src/{agent-cell,trigger-bus}.ts` & `apps/daemon/src/turn-stream.ts` | Slice 5.6 Batch C 官方 `Effect` 并发与重放原语（已物理删除 `keyed-mutex.ts`、`bot-supervisor.ts`、`worker-pool.ts`、`sse-sink.ts`） | `DaemonKernel.cells`、`apps/daemon` 全进程单一 `ManagedRuntime` 与多路复用 SSE | 🟢 **Live（Batch C 已合龙）** |
| `BotCapabilityEnv` / `WorkerCapabilityEnv` / `PtcReadOnlyCapabilityEnv` / `runScopedCellBurst` / Selective 双解释器 | `daemon-core/src/effect-kernel.ts` | 官方 `Effect` 编译期权限环境与四态 `Scope` 执行器 | `AgentCell.#runCellBurstPumpEffect`（全量在线）；Selective 双解释器预留至 Slice 9 `workflows/` 静态预检 | 🟢 **Live（`AgentCell` 主路径在线；Selective → Slice 9）** |
| `SEED_READING_CRAFT_TOPIC_PATH` & `"personal_memory" \| "working_board"` | `config/src/prompt-file.ts` & `protocol/src/tool-host.ts` | `@mas-chat/config` & `@mas-chat/memory` | `MemoryStore.initialize`、`DaemonKernel` / `createBackendRegistry`（Bot 开启，Worker 剥离） | 🟢 **Live** |
| `MemoryStore.buildEpochMemorySnapshot` / `onRecallHit` / `InboxIndexEntry.sourceTurnRef` & `BoardStore.{buildEpochBoardSnapshot, computeDeltaSince}` | `memory/src/{memory-store,board-store,frontmatter}.ts` | `@mas-chat/memory` | `AgentCell.say`（冻结 `frozen_instructions` + 尾部 `<board_delta>`）、`friction_events`、`DreamRunner` | 🟢 **Live** |
| `BackendStartOptions.{toolHost, toolContext, maxToolRounds}` & `ToolInvocationContext.{actor, actorId, allowedCapabilities, allowedRefs}` | `protocol/src/{types,tool-host}.ts` | `AgentCell`（Bot `6` / Worker `24`）& `DreamRunner` | 双引擎、`composeLocalToolHost` 与 `createRecallToolPack` 越权守卫 | 🟢 **Live** |
| `formatInlineAndSpill` & `EntityRef`（`mem:` / `board#` / `archive:` / `turn:` / `epoch:` / `job:` / `group:` / `doc:` / `artifact:`） | `protocol/src/entities.ts` | `MemoryStore` / `BoardStore` / `AgentCell` / `web-tools` | `createRecallToolPack`（含 `artifact:` 读取器）、`entity_edges`、`apps/web` 交付与召回抽屉（注：`artifact:` 文件写入方在 Slice 6 落地） | 🟢 **Live（`artifact:` 写入方 → Slice 6）** |
| `"worker_control" \| "graph_recall"`、`DaemonKernel.{inspectStatus, subscribeEvents}`、`listSignals`/`promoteStagedSignal`/`recordDeliverableDisposition`/`sayNeutralReview` | `daemon-core/src/*` & `storage/src/*` | `@mas-chat/storage` & `@mas-chat/daemon-core` | 常驻 Bot / Worker、`apps/daemon`、`apps/cli` 与 `apps/web` 三栏工作台 | 🟢 **Live** |
| `renderCompactToolSdkBlock` / `formatPtcFailureResult` & `ToolCapabilityScope`: `"sandbox_artifact"` | `protocol/src/{tool-stub-compiler,tool-host}.ts` | `@mas-chat/sandbox-compute`（Tier-2 受控工作台 + 只读 `PtcHostBridge`） | Slice 6 `<tool_hub_sdk>` 注入、`PtcRunFailure` 封装与常驻 Bot / Worker 近存计算 | 🟡 **Reserved → Slice 6 合龙** |
| `TriggerSourceAdapter` 及远期非代码工具槽：`local_vault_ro` / `academic_api` / `state_kg` / `skill_bank`（`vault:` / `ext:` / `kg:` / `skill:`） | `daemon-core/src/trigger-bus.ts` & `protocol/src/{tool-host,entities}.ts` | Slice 8–9 Ring 2 受管连接器、例程与主动传感器 | `TriggerBatcher`、`composeLocalToolHost` & `recall` | 🟡 **Reserved → Slice 8–9 合龙** |

---

## 3. 待实施垂直切片与准出门禁（Slices 5.5 → 9，详规见 [personal-agent-v5-design.md](./personal-agent-v5-design.md)）

### Slice 5.5 — `typescript@7.0.2` 原生编译器、`effect@4.1.7` 底座验证与双端长连接传输升级（✅ 已封板）
- [x] 升级至 `typescript@7.0.2`（原生 Go 编译器 `tsc`）并迁移 `architecture-dag.test.ts` 至 TS 7 原生 `typescript/unstable/sync` + `ast`，全仓 `pnpm run typecheck` 从 `7.39s` 压降至 `~1.0s`（五道架构 AST 棘轮全绿）。
- [x] 在 `@mas-chat/daemon-core` 接入官方 `effect@4.1.7`，落地编译期角色 `CapabilityEnv`（`R`）、领域 `TaggedError`（`E`）、四态 `Scope` 挂起执行器（`runScopedCellBurst`）、`effect/Optic` 并发效应穿透及 `effect/HKT` Selective 双解释器验证。
- [x] 升级 Layer 2 双原生运行时长连接传输：① OpenAI `/v1/responses` 持久化双向 WebSocket 热租约池（`OpenAIWarmWebSocketPool`，支持 `stream_id` 多路复用、`generate: false` 预热、握手失败无损回退 HTTP SSE 及 `background: true` 持久流隔离）；② Gemini 切换为受管 Keep-Alive 套接字复用（修复流正常结束误触发 `abort()` 断连缺陷），并通过 `DaemonKernel.resetTransports()` 与 `SleepWakeMonitor` 唤醒排空联动。

### Slice 5.6 — 全栈 `Effect 4` 替换式清仓重构（「打扫干净屋子再接客」，✅ 已封板，`50,463` prod LOC，累计净减 `2,253` 行）
- [x] **Batch A（Layer 0–1 协议真源与工具/配置大瘦身，✅ 已完成，净减 `808` 行生产代码）**：
  - 在 `@mas-chat/protocol` 放行 `"effect"` 作为唯一外部运行时依赖（同步更新 `architecture-dag.test.ts` Gate 1）；
  - **已物理删除 `packages/protocol/src/optics.ts` 与 `optics.test.ts`**，`folding.ts` 与 `apps/web` `WorkbenchStore` 已切换至官方 `effect/Optic`（并通过浏览器 `esbuild` 摇树打包）；
  - 新增 `packages/protocol/src/schema.ts`（`Effect.Schema` 单真源 `defineTool` / `defineToolOperation` / `createSchemaDecoders`），全量重写 `web-tools`、`memory`、`board`、`worker`、`recall`、`dream` 工具定义与 `@mas-chat/config` 环境变量校验；**已物理删除 `packages/protocol/src/boundary.ts`、`packages/protocol/src/tool-schema-gate.ts`、`packages/memory/src/errors.ts`、`packages/storage/src/errors.ts` 与 `packages/daemon-core/src/errors.ts`**，并将全仓领域异常统一至 `Data.TaggedError`。
- [x] **Batch B（Layer 0 并发原语 & Layer 2–3 双原生运行时流与结构化取消收口，✅ 已完成，阶段 `51,897` prod LOC，累计净减 `819` 行）**：
  - 将 `TurnEventChannel`、`createTurnExecutionController`、`executeSandboxedToolBatches`、`OpenAIBackend`、`GeminiBackend`、`OpenAIWarmWebSocketPool` 与 `GoogleInteractionsTransport` 的裸 Promise Waiter 数组、`Promise.all`、手写 `#wait` 定时器及双层 `new AbortController()` 全量替换为官方 `Effect` / `Scope` / `Deferred` / `Queue` / `makeManagedAbortSignal`（严格保留 8 态纯 `TurnStateMachine`、Gear 1–4 抢占不变量与 5 个 `inflight.json` 落盘里程碑）；
  - 将 `TurnEventChannel.detachConsumer` 原生收口至 `#driverSettled` `Deferred`，消除 `OpenAIBackend` `111` 行手写 `attachConsumerDetachHook` 包装层并使双引擎消费者断连回收对等一致；提炼跨引擎公共 `runCoalescibleTurnStartLoop` / `advanceTurnInteractionEffect` / `createTurnPartAccumulator`；
  - **已物理删除 `packages/runtime-openai/src/projection.ts`**（内聚并入 `reducer.ts`），并将 `usage.ts`、`parse-journal.ts` 与 `GeminiAssembler.fromCheckpoint` 统一收口至 `Effect.Schema` 单真源；实现 Layer 0 / 2 / 3 生产源码 **`0` 处 `new AbortController()`** 且 Layer 0 / 1 / 3 **`0` 处 `Effect.run*` 逃逸**。
- [x] **Batch C（Layer 4–5 微内核 `AgentCell` 合流、`PubSub` 重放总线与第 6 道 AST 棘轮，✅ 已完成，收官 `50,463` prod LOC，累计净减 `2,253` 行）**：
  - 以 `effect/PubSub`（`makeAtomicBounded` + `SlidingStrategy` + `ReplayWindow` 承接 `Last-Event-ID` 断线续传与 O(1) 水位查询）、`PartitionedSemaphore` / `Semaphore`、`Queue.sliding` 与 `runScopedSseEffect`（`Effect.scoped` 保活与 `1 MiB` 慢消费者驱逐）替换手写环形总线、键控锁与 SSE 水池；同时清理 Schema v3 残余标题边车与过渡双存储适配器，**物理删除 `packages/daemon-core/src/{keyed-mutex,bot-supervisor,worker-pool}.ts`、`apps/daemon/src/sse-sink.ts`、`packages/storage/src/journal-turn-engine.ts` 与 `packages/protocol/src/sidecar.ts`**（`RunJournalStore` 直接收敛至 `Semaphore` + `ManagedRuntime`）；
  - 将高度同构的 `BotSupervisor` 与 `WorkerPoolScheduler` 物理合流为单一参数化 **`AgentCell`** 执行引擎（`packages/daemon-core/src/agent-cell.ts`，暴露为 `DaemonKernel.cells`，由 `BotCapabilityEnv` / `WorkerCapabilityEnv` 编译期隔离权限并统一复用 `runScopedCellBurst`）；修复 `ManagedRuntime.runFork` 同步完结 Fiber 追踪竞态（`trackForkedFiber`）与 `DaemonKernel.close()` 幂等释放；
  - 在 `apps/daemon`（`startDaemonServer`）设立全进程唯一 `ManagedRuntime` 边界，并在 `packages/protocol/src/architecture-dag.test.ts` **正式启用 Gate 6（反双栈 AST 棘轮）**：禁止 `Layer 0 / 0.5 / 1 / 3 / 4` 与 `apps/daemon` 生产源码出现 `Effect.run*` 逃逸，禁止服务端与内核各层新建裸 `new AbortController()`，禁止 `@mas-chat/{protocol,storage,daemon-core}` 新建裸 `new Promise(...)` Waiter，并锁死全部 10 个已退役历史文件路径防止复活；
  - **验收实测**：全仓生产代码由 Slice 5.5 基线 `52,716` 行压降至 **`50,463` 行（净削减 `2,253` 行，达成 `≥ 2,000` 行净减与 `< 50,500` 行双红线）**，13 包构建 / 26 项 `tsc` 类型检查 / `43 files / 344 tests` 100% 全绿。

### Slice 6 — `@mas-chat/sandbox-compute` Ring 1 近存受控算力舱与母语级只读 `PtcHostBridge`
- [ ] 新建零厂商 SDK 依赖包 `packages/sandbox-compute`（Layer 1），挂载至 `ToolCapabilityScope = "sandbox_artifact"`，直接复用清仓后的 `Effect.acquireRelease`（`Scope`）托管子进程生命周期。
- [ ] 落地双原生零外网执行器：① Node.js 24 `node --permission --allow-fs-read=<workspace> --allow-fs-write=<workspace> --max-old-space-size=256`；② Python 3 `python3 -I -B` + PEP 578 + macOS `sandbox-exec` 禁网锁路径 + `taskpolicy -b` 能效核钳制（Linux `bwrap --unshare-net` / Windows Job Object）。
- [ ] 落地宿主侧 `PtcHostBridge`（编译期 `PtcReadOnlyLayer` + 运行期 `Effect.Schema` 只读门禁、配额/字节硬顶、6 类 `PtcRunFailure` 与 Gear 3 `Fiber.interrupt` 秒杀零僵尸残留），向模型提供由 `Effect.Schema` 自动生成的母语级 `.d.ts` / `.pyi` SDK，合龙 `workspaces/` 与 `artifacts/`。

### Slice 7 — 零轮询代数 `ContinuationTicket`、多轮挂起冷恢复与日志投影 `WakeClock`（Schema v5）
- [ ] 在 Slice 5.6 已合流的五态 `AgentCell` 内核上正式激活受限 Worker 多轮持久化轨迹、`[BLOCKED]` 零内存挂起（`CellOutcome.suspended`）、`worker.resume` 原地冷恢复及 `tail_continue` 尾递归换帧。
- [ ] 演进 `state.sqlite` 至 Schema v5（含显式 v4 → v5 事务迁移）：落地 `continuation_tickets` 与 `gate_dependencies`，通过 SQLite `SAVEPOINT` 状态钩子微秒级驱动 `all / quorum / race / state_edge` 纯因果唤醒（全链路零时间戳轮询）。
- [ ] 修复常驻主脑 `idle` 态唤醒断路，落地自治接续三道护栏（微批合并窗、`silent_complete` 静默结轮、连续自治轮数熔断），并落地与 `SleepWakeMonitor` 联动的日志投影 `schedules` 时钟（`catch_up_once | skip_if_stale | fire_immediately`）。

### Slice 8 — 三级可治理 Action 体系（`Action Outbox` + `ApprovalGate` + 首批个人只读连接器）
- [ ] 落地 `outbox_items`（免批可逆行动草稿箱，含结构化参数与 `preview / diff`）与第四档可变性 `mutability: "approval_required"`（顶层调用生成持久化 `approval_tickets` 并经 `ContinuationTicket` 挂起释放 `Scope`，零流阻塞）。
- [ ] 在 `apps/daemon`、`apps/web` 与 `apps/cli` 打通草稿审阅与审批拍板通道（`Approve / Edit & Commit / Reject`，可选接入 macOS Touch ID 带外确认），并将修订/驳回行为记入 `friction_events`。
- [ ] 挂载 `local_vault_ro`（`vault:` 本地授权文献/笔记仓）等首批个人真实语境只读连接器（严守 `execFile(..., { shell: false })` 与敏感宿主机路径硬黑名单）。

### Slice 9 — 可演化 `workflows/` 例程引擎、Selective 双解释器与三级 Proactive Service 闭环
- [ ] 落地 `.chat-runtime-v2/workflows/*.md` 受管例程规范与基于 `effect/HKT` 的双解释器（发车前 `StaticPlanAnalyzer` 0-Token 提取拓扑/权限/预算上界 ⊕ 运行期 `LiveKernelInterpreter` 调度 `AgentCell` 与汇合门），支持对话驱动生成工作流修订草稿。
- [ ] 落地具体 `TriggerSourceAdapter`（本地目录 `FSEvents` 差量、网页/订阅 `ETag` 水位线、日程窗口）与三级主动漏斗（Tier 0 零 Token 水位过滤 → Tier 1 `gemini-4-hydrogen` 静默分诊与投机预备 → Tier 2 注意力预算治理器分流至 `Briefing Inbox` 或系统通知/轻量跨端快拍桥），补齐 `launchd` / `caffeinate -i` 桌面无感保活。

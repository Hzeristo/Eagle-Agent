# Schema v4.2 → v5.0 垂直切片实施计划与活性台账

> **关联架构基线**：[personal-agent-v5-design.md](./personal-agent-v5-design.md)（Schema v5.0 与 Slice 5.7 破坏性重铸总纲）、[daemon-architecture-design.md](./daemon-architecture-design.md)（同心三环与安全隔离边界）、[architecture-diagrams.md](./architecture-diagrams.md)（包分层 DAG / 状态机 / 并发落盘时序与数据流图）、[agent-memory-design.md](./agent-memory-design.md) & [agent-memory-reference.md](./agent-memory-reference.md)（扁平四层记忆与 `BOARD.md` 规格）、[context-folding-design.md](./context-folding-design.md)（`180k` 冷热轨迹折叠）、[technical-route.md](./technical-route.md)（ADR 决策台账）。  
> **维护约定**：每个垂直切片（Slice）封板前必须同时满足：① 构建、类型检查（`tsc`）与全量单测 + 属性测试（PBT）全绿；② 本切片**实现期技术债与遗留兼容壳清零**；③ 跨切片预留端口显式登记于 §2.4 活性矩阵，目标切片封板时实测翻转为 `🟢 Live`。

---

## 1. 全局进度矩阵

| 切片 | 核心交付范围 | 当前状态 | 验证基线 | 封板阻塞项 |
| --- | --- | --- | --- | --- |
| **Slice 1** | Runtime Infra 换代（8 态 `TurnStateMachine` / `TurnExecution` / `ToolPack` / Gear 1–4 抢占 / `<steer_update>` 折叠保真）与提示词体系切换 | 🟢 **已清债验收封板** | 29 files / 276 tests | 无 |
| **Slice 2** | `@mas-chat/memory`（四层单层扁平记忆沙箱、`kind: "rubric"`、全景题要检索、`BOARD.md` 小节级三路合并、`memory`/`board` `ToolPack`） | 🟢 **已清债验收封板** | 31 files / 285 tests | 无 |
| **Slice 3 & 3.5** | `@mas-chat/storage` Schema v4（`state.sqlite`）、`@mas-chat/daemon-core` 与单真源透明工具中台（`.pyi`/`.d.ts` 桩编译 + `doc:`/`artifact:` 血缘闭包） | 🟢 **已清债验收封板** | 34 files / 300 tests | 无 |
| **Slice 4** | `apps/daemon`（`127.0.0.1` 单写者守护进程 + 多路复用 SSE + 休眠唤醒自愈）与无本地锁薄客户端 `apps/cli` | 🟢 **已清债验收封板** | 37 files / 307 tests | 无 |
| **Slice 4.5** | 全仓构造性整固（Fix-by-Construction 七大支柱、深模块重聚与 3 道 CI 架构棘轮，见 [slice-4.5-arch-remediation-plan.md](./slice-4.5-arch-remediation-plan.md)） | 🟢 **已清债验收封板** | Pillar 1–7 全绿 | 无 |
| **Slice 5** | `apps/web` 三栏常驻桌面工作台（同源零信任回环网关 + 纯 TS 单源 `WorkbenchStore` 投影 + 5 道 AST 架构棘轮，物理删除 `packages/application`） | 🟢 **已清债验收封板** | 40 files / 331 tests | 无 |
| **Slice 5.5** | 编译器与函数式传输筑基（`typescript@7.0.2` 原生并行检查链 + `effect@4.1.7` 微内核原语验证 + OpenAI `/v1/responses` WS 热池 & Gemini 受管 Keep-Alive 连接复用） | 🟢 **已清债验收封板** | 44 files / 347 tests | 无 |
| **Slice 5.6** | 全栈 `Effect 4` 外围替换清仓（`Effect.Schema` 单真源、物理删除 10 个手搓/历史文件、初步合流 `AgentCell`、启用第 6 道反双栈 AST 棘轮） | 🟢 **已清债验收封板** | 50,463 prod LOC（净减 2,253 行，43 files / 344 tests，6-Gate 全绿） | 无 |
| **Slice 5.7** | **纯响应式 `AgentCell`（统一 `Thread / Subagent`）、全栈 ADT、`Stream / Channel`、`Schedule / TestClock`、函数式可观测性与 PBT 破坏性重铸** | 🟡 **待发车（方案已锁定）** | 零兼容旧壳切入 Schema v5 | 完成 Batch A/B/C，合龙 8 道 AST 棘轮与 4 组 PBT |
| **Slice 6** | `@mas-chat/sandbox-compute`（`Effect` `Scope` 托管 `node --permission` + 系统隔离 Python + 只读 `PtcHostBridge` & 受配额单步 `llm_map` + 母语级 SDK） | ⚪ **待启动** | 依赖 Slice 5.7 纯 `Channel/Scope` 底座 | 合龙 `sandbox_artifact`、`workspaces/` 与 `sandbox.cpu` `wchan` |
| **Slice 7** | 跨重启因果监听恢复、休眠感知 `WakeClock`（`Schedule.cron` + `schedules` 投影）与常驻线程自治唤醒闭环 | ⚪ **待启动** | 依赖 Slice 5.7 `SubscriptionRef` & `thread_watches` | 闭合跨重启条件唤醒与合盖错峰补跑 |
| **Slice 8** | 三级可治理 Action 体系（`Action Outbox` 草稿箱 + 第四档 `approval_required` 代数挂起 `ApprovalGate` + `local_vault_ro` 只读连接器） | ⚪ **待启动** | — | 合龙审批票据流与个人真实语境连接器 |
| **Slice 9** | 可演化 `workflows/*.md` 例程引擎（Selective 静态图预检 ⊕ 动态执行）与三级降噪 Proactive Service 闭环 | ⚪ **待启动** | — | 合龙 `TriggerSourceAdapter`、草稿预备与注意力自适应分流 |

---

## 2. 已封板清债摘要与端口活性矩阵

### 2.1–2.3 已封板切片摘要（Slices 1–5.6）
- **Slices 1–5**：完成双原生流式引擎、8 态单轮状态机、四层扁平记忆、`BOARD.md` 小节级三路合并、`127.0.0.1` 零信任守护进程、薄 CLI 与全 TS 三栏 Web 工作台，清零早期 v3→v4 全部过渡接缝（物理删除 `packages/application`）。
- **Slices 5.5–5.6**：切换至 `typescript@7.0.2` 原生并行编译器（`~1.0s` 全仓检查）、双端热连接池（OpenAI WS + Gemini Keep-Alive）与官方 `effect@4.1.7`（`Effect.Schema` SSOT、`effect/Optic`、`PubSub` `ReplayWindow`、`PartitionedSemaphore`），物理删除 10 个手搓旧文件并启用 6 道 AST 棘轮。
- **Slice 5.7 演进动因**：清退 Batch C 后仍残留的命令式双轨包袱（`Bot vs Worker/Job` 双物种表与路由、`BLOCKED_MARKER_RE` 正则猜阻塞、手写 `TurnEventChannel` 与 `AsyncIterable` 倒手层、服务端裸定时器及内联命令式记账），一步到位切入干净的 Schema v5 统一 `Thread / AgentCell` 响应式内核。

### 2.4 跨切片协议字段与端口活性矩阵（Field Liveness & Wiring Matrix）

| 协议字段 / 端口槽位 | 定义位置 | 生产写入方（Producer） | 消费读取方（Consumer） | 当前状态与合龙切片 |
| --- | --- | --- | --- | --- |
| `TurnRunStore` (`TurnCheckpoint` / `TurnOutputCommit`) | `protocol/src/types.ts` | `@mas-chat/storage` `RunJournalStore` | `OpenAIBackend` / `GeminiBackend` | 🟢 **Live → Slice 5.7 升级为 `JournalSinkLayer` 切面** |
| `executeSandboxedToolBatches` | `protocol/src/tool-batch-driver.ts` | 双引擎本地工具轮次驱动 | 读写并行批次、抢占闭合与代数 `CellSuspendEffect` 捕获 | 🟢 **Live → Slice 5.7 接入 `CellSuspendEffect`** |
| `TurnExecution` / `TurnEventChannel` / `forEachStream` | `protocol/src/turn-execution.ts` | Slice 1–5.6 手写 `Deferred` 缓冲与 `AsyncGenerator` 包装层 | 双引擎与 `AgentCell` | 🟠 **Scheduled Deletion → Slice 5.7 Batch A 物理删除，替换为原生 `Stream` & `Channel`** |
| `CellState` / `SuspendReason` / `CellCommand` / `WaitChannel` (`wchan`) ADT | `protocol/src/` & `daemon-core/src/` | `Data.TaggedEnum` + `Match.tagsExhaustive` 纯状态转移表 | `AgentCell`、`SubscriptionRef` 监听流、`<live_state>` 与 Web 监控台 | 🟡 **Target → Slice 5.7 Batch A–B 落地（AST Gate 7 守卫）** |
| `Schedule` + `Clock`（重连退避、探活、锁心跳、`groupedWithin` 防抖） | `protocol` / `storage` / `loopback` / `runtime-*` / `daemon-core` | 官方 `effect/Schedule` & `Clock`（清零服务端裸 `setTimeout / setInterval`） | 双运行时传输恢复、守护进程与 `TestClock` 毫秒级单测 | 🟡 **Target → Slice 5.7 Batch A–B 落地（AST Gate 8 守卫）** |
| `PersistenceAndObservabilityLayer`（`Tracer` Span + `Metric` + `AuditEvent` Sink） | `daemon-core/src/` & `storage/src/` | `Effect.withSpan`、`Metric.*` 与 `Channel.tap` 领域事件发射 | `SqliteProjectionLayer`（状态/账单/血缘边/摩擦）与内存测试 `Layer` | 🟡 **Target → Slice 5.7 Batch B 落地** |
| 历史分裂物种：`jobs` 表、`jobs-repo.ts`、`worker-tool.ts`、`job-routes.ts`、`job-cmd.ts`、`deliverable.json`、`BLOCKED_MARKER_RE`、`migrate-v3-to-v4.ts` | `storage` / `daemon-core` / `apps/*` | Slice 3–5 遗留 `Worker / Job` 二等公民实现 | — | 🔴 **Scheduled Deletion → Slice 5.7 Batch B–C 物理删除，统一为 Schema v5 `threads`（Root + Subagent）** |
| `SteerTurnPart` & `<steer_update>` + 显式分支回退（`rewind`） | `protocol/src/{anatomy,folding}.ts` & `daemon-core` | 步边界注入器与人类显式切废枝操作 | `180k` 冷折叠保真器、`friction_events` 与 `DreamRunner` | 🟢 **Live（显式 `rewind` → Slice 5.7 Batch C 接通）** |
| `LocalToolDefinition` & `Effect.Schema` SSOT + `.pyi`/`.d.ts` 桩编译 | `protocol/src/{tool-host,schema,tool-stub-compiler}.ts` | 各业务 `ToolPack`（Slice 5.7 起 `worker` 升级为统一 `subagent` + `ask_parent` / `await_threads` 控制工具） | `composeLocalToolHost`、`/api/tools/catalog` 与 Slice 6 PTC | 🟢 **Live** |
| `EntityRef`（`mem:` / `board#` / `archive:` / `thread:` / `turn:` / `epoch:` / `group:` / `doc:` / `artifact:`） | `protocol/src/entities.ts` | `MemoryStore` / `BoardStore` / `AgentCell` / `web-tools` | `createRecallToolPack`、`Tracer` 血缘投影与 Web 抽屉（`job:` 统一收敛为 `thread:`） | 🟢 **Live → Slice 5.7 收敛 `job:` 为 `thread:`** |
| `ToolCapabilityScope`: `"sandbox_artifact"` & 单步只读 `llm_map` | `protocol` & `packages/sandbox-compute` | `@mas-chat/sandbox-compute`（Node Permission + 系统隔离 Python + `PtcHostBridge`） | Slice 6 近存确定性计算与受配额浅层语义批处理 | 🟡 **Reserved → Slice 6 合龙** |
| `WakeClock` (`schedules`)、`Action Outbox` (`outbox_items`)、`ApprovalGate` (`approval_tickets`)、`vault:` & `workflows/*.md` | `storage` / `daemon-core` / `apps/*` | Slice 7–9 跨时间日程、三级受控行动与 Selective 例程双解释器 | `AgentCell` 代数挂起恢复、Web/CLI/Touch ID 拍板台与主动降噪漏斗 | 🟡 **Reserved → Slice 7–9 合龙** |

---

## 3. 待实施垂直切片与准出门禁（Slices 5.7 → 9，详规见 [personal-agent-v5-design.md](./personal-agent-v5-design.md)）

### Slice 5.7 — 纯响应式 `AgentCell`（统一 `Thread / Subagent`）、ADT、`Stream / Channel`、`Schedule`、函数式可观测性与 PBT 破坏性重铸

> **核心纪律**：本切片不保留任何 Schema v3/v4 迁移兼容壳或 `Job / Worker` 过渡别名，直接按干净的 Schema v5 `threads` 模型一步到位重构。

- [ ] **Batch A（Layer 0 & Layer 2：纯 ADT 状态机、全链路 `Stream / Channel` 与 `Schedule / TestClock` 接管）**：
  - 用 `Data.TaggedEnum` + `Match.tagsExhaustive` 重写单轮与线程级状态空间（`CellState`、`SuspendReason`、`CellCommand`、`TurnExit`、`WaitChannel` `wchan`），清零 `cancelledBeforeStart` / `uncachedBudgetTripped` 等可变布尔标志；
  - 将 `@mas-chat/runtime-openai` 与 `@mas-chat/runtime-gemini` 的流消费与本地工具批次改写为原生 `Stream` & `Channel` 管道，支持工具处理器直接抛出代数中断 `CellSuspendEffect({ reason, callId })` 短路收束为挂起态；**物理 `git rm` `TurnEventChannel` 与 `forEachStream`**；
  - 将重连退避、快照轮询、守护进程探活（`discovery.ts`）、代理排空（`proxy.ts`）、WS 空闲回收（`ws-transport.ts`）与文件锁续期（`file-lock.ts`）全量切换至 `Effect` `Schedule` + `Clock`，将 `background.test.ts` 等慢测试切换至 `TestClock.adjust`；
  - 在 `architecture-dag.test.ts` 开启 **AST Gate 7**（禁止协议与内核状态模块对判别联合写级联 `if / else` 或非穷举 `default`）与 **AST Gate 8**（禁止 `Layer 0–4` 及服务端 `apps/daemon`、`apps/cli` 生产源码使用裸 `setTimeout / setInterval`）。
- [ ] **Batch B（Layer 1 & Layer 4：Schema v5 统一 `threads` 存储、函数式可观测性 `Layer` 与响应式 `AgentCell`）**：
  - `@mas-chat/storage` 一步到位切换至干净的 Schema v5 `state.sqlite`（统一 `threads` 表承载根常驻席位与 Subagent 子线程 + `epochs` + `thread_watches` 因果监听表；`EntityRef` 统一为 `thread:<id>`），**物理 `git rm` `migrate-v3-to-v4.ts`、`repos/jobs-repo.ts` 与 `deliverable.json` 读写逻辑**；
  - 落地独立的 `PersistenceAndObservabilityLayer`：以 `Effect.withSpan`（自定义 `Tracer` 自动从父子 Span 投影 `entity_edges`）、原生 `Metric`（Token、缓存命中、步耗时、摩擦计数）与类型化 `AuditEvent` `Sink` 剥离 `AgentCell` 内联记账代码；
  - 重写瘦身 `packages/daemon-core/src/agent-cell.ts`：落地常驻 `Mailbox`（`Stream.groupedWithin` 微批防抖）、`SubscriptionRef<CellState>` + `FiberMap` 响应式互监听（`all / quorum / first_suspended`）、`CellSuspendEffect (pendingCallId -> function_result)` 原地挂起续跑、`wchan ⊕ retired` 实况探针，以及统一 `subagent` + `ask_parent` / `await_threads` `ToolPack`（**物理 `git rm` `worker-tool.ts`、`prompts/worker-executor.md` 并清零 `BLOCKED_MARKER_RE`**）。
- [ ] **Batch C（Layer 5 端应用统一 Thread 监控台切换 & 四大 `Arbitrary` 属性测试封板）**：
  - `apps/daemon` 统一收敛至 `/api/threads/*`（**物理 `git rm` `routes/job-routes.ts`**），`Stream.runForEach` 直驱多路复用 SSE；`apps/cli` 合并 `bot / job` 为统一的线程与子线程命令（**物理 `git rm` `commands/job-cmd.ts`**，新增显式分支回退 `rewind`）；
  - `apps/web` 右栏升级为统一的 **Subagent Threads 监控台**：点开任意子线程展示同构推理/工具流与实时 `wchan ⊕ retired` 指标，同一个输入框在运行中发 `steer`、在 `Suspended(AskingParent/AskingUser)` 或 `Idle` 态直接发 `send/reply` 回填续跑；中栏支持显式 `rewind` 切掉走歪废枝（废枝原样留存 `turns.jsonl` 并记入 `friction_events`）；
  - 基于 `effect/Arbitrary`（`Arbitrary.schema` + `Arbitrary.checkEffect`）落地 **4 组核心属性测试（每组 ≥ 200 次随机序列）**：① `AgentCell` & `TurnStateMachine` 随机命令完备性与 `Scope`/纤程归零律；② 双引擎流随机断点切分 + 重复帧恢复幂等律；③ `180k` 冷折叠逐字保真与幂等律；④ `BOARD.md` 小节三路合并代数律。

### Slice 6 — `@mas-chat/sandbox-compute` Ring 1 近存受控算力舱与母语级只读 `PtcHostBridge`
- [ ] 新建零厂商 SDK 依赖包 `packages/sandbox-compute`（Layer 1），挂载至 `ToolCapabilityScope = "sandbox_artifact"`，复用 `Effect.acquireRelease`（`Scope`）托管子进程并实时上报 `SandboxCpu(pid, utimeMs)` `wchan` 指标。
- [ ] 落地双原生零外网执行器（Node.js 24 `node --permission` + 系统隔离 Python PEP 578 / `sandbox-exec` / `taskpolicy -b`）。
- [ ] 落地宿主侧 `PtcHostBridge`（编译期 `PtcReadOnlyLayer` + `Effect.Schema` 只读门禁、受总配额钳制的单步无状态语义算子 `llm_map`、母语级 `.d.ts` / `.pyi` SDK），合龙 `workspaces/<threadId>/` 与 `artifacts/`。

### Slice 7 — 跨重启因果监听恢复、休眠感知 `WakeClock` 与自治唤醒闭环
- [ ] 打通 `state.sqlite` `thread_watches` 跨守护进程重启的挂起汇合冷恢复，以及常驻根线程自治唤醒三道防自激护栏端到端验证。
- [ ] 落地基于 `Schedule.cron` 与事件日志投影的 `schedules` 世界时间时钟（联动 `SleepWakeMonitor` 实施 `catch_up_once | skip_if_stale | fire_immediately` 错峰自愈）。

### Slice 8 — 三级可治理 Action 体系（`Action Outbox` + `ApprovalGate` + 首批个人只读连接器）
- [ ] 落地 `outbox_items`（免批可逆行动草稿箱与 `preview / diff`）与第四档 `mutability: "approval_required"`（顶层调用触发 `CellSuspendEffect(AwaitingApproval)` 释放 `Scope` 落盘审批单，Web/CLI/Touch ID 拍板后以固定无 Shell 参数执行并回填 `function_result` 恢复线程）。
- [ ] 挂载 `local_vault_ro`（`vault:` Spotlight / `textutil` / Vision OCR / 只读 SQLite）等个人真实语境只读连接器。

### Slice 9 — 可演化 `workflows/` 例程引擎、Selective 双解释器与三级 Proactive Service 闭环
- [ ] 落地 `.chat-runtime-v2/workflows/*.md` 受管例程规范与基于 `effect/HKT` 的双解释器（发车前 `StaticPlanAnalyzer` 0-Token 提取拓扑/权限/预算上界 ⊕ 运行期 `LiveKernelInterpreter` 调度 `AgentCell`），支持对话向 `Action Outbox` 提交工作流 Diff 修订提案。
- [ ] 落地具体 `TriggerSourceAdapter`（本地目录 `FSEvents`、网页 `ETag`、日程窗口）与三级主动漏斗（0-Token 水位比对 → 后台静默草稿预备 → 注意力治理分流与冷却/驳回率自适应收敛）。

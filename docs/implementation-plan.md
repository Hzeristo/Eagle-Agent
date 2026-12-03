# Schema v5.0 垂直切片台账与跨切片端口活性矩阵

> **关联规范**：[capability-checklist.md](./capability-checklist.md)（全量 Agent 能力与防遗忘 Checkbox 总表）、[daemon-architecture-design.md](./daemon-architecture-design.md)（总体架构与事件/安全契约）、[architecture-diagrams.md](./architecture-diagrams.md)（包分层 DAG 与状态时序图）、[agent-memory-design.md](./agent-memory-design.md)（四层记忆与 `BOARD.md`）、[context-folding-design.md](./context-folding-design.md)（`180k` 冷热折叠）、[technical-route.md](./technical-route.md)（ADR 台账）。  
> **切片推进与封板纪律**：遵守 [AGENTS.md](../AGENTS.md) **原位替换与显式可删除性铁律**（严禁水平跨层双轨预切，先删淘汰对象/旧测试再就地替换）；封板须满足 `pnpm run typecheck`、`pnpm test`（含属性测试与 [architecture-dag.test.ts](../packages/protocol/src/architecture-dag.test.ts) 结构门禁 Gates 1–8）全绿，同步将 §2 对应槽位翻转为 `🟢 Live` 并勾选 [capability-checklist.md](./capability-checklist.md) 对应条目。

---

## 1. 全局切片进度总览

| 切片 | 核心交付范围 | 当前状态 | 基线水位 |
| --- | --- | --- | --- |
| **Slices 1–5** | 双原生流式底座、运行中途介入（Gear 1–4）、四层扁平记忆与 `BOARD.md` 三路合并、`127.0.0.1` 单写者守护进程、薄 CLI 与三栏 Web 工作台 | 🟢 **已封板** | 单源 `WorkbenchStore` 投影 |
| **Slices 5.5–5.6** | `typescript@7.0.2` 原生并行编译链、双端热连接池（OpenAI WS / Gemini Keep-Alive）、`Effect.Schema` SSOT 与 Gate 6 反双栈棘轮 | 🟢 **已封板** | `50,463` prod LOC |
| **Slice 5.7** | **Schema v5 清洁架构重铸**：统一扁平 `Thread` 执行串、闭合事件代数（`5 命令 × SubscriptionRef × 4 事件`）、`Schedule/TestClock`、零回调可观测性 `Layer`、物理清除 22 个旧双物种/旁路模块与薄客户端 `storage` 依赖 | 🟢 **已封板** | `41,870` prod LOC（-17.0%） |
| **Slice 5.8** | **外围对象能力门禁与存储私有化**：`DaemonKernel` `#private` 存储句柄与原子启动工厂 `DaemonKernel.boot()`、外围窄能力句柄（`UserWorkbenchFacet` / `ParentSubagentFacet` / `OwnedChildFacet`）、剥离特权字段的 `UserThreadCommandSchema`、手动重命名（`PATCH /api/threads/:id` + CLI `thread rename` + `title_source` 锁）及纯结构化 AST Gates 1–8 收敛 | 🟢 **已封板** | 根绝跨线程越权与伪角色标签 |
| **Slice 5.9** | **全栈深度 `effect@4` 函数式清债与双栈归零（Layers 0–5）**：清零跨层 `Promise` 端口/临时 `ManagedRuntime.make` 逃逸与 Layer 2 `Effect -> AsyncIterable -> Stream` 双栈乒乓（`RcRef` 热连接池 + 纯 `Result` 归约器 + `Redacted` 密钥）、双向 `Schema`/`SchemaTransformation` 消灭手写 `typeof` 与 `as unknown as` 强转、`Optic`/`Brand`/`Combiner` 归位、清理零调用死代码与 `WorkbenchStore` 纯函数切片投影 | ⚪ **待启动（下一主攻）** | 为 Slice 6 扫清全仓历史反 FP 债 |
| **Slice 6** | **运行时微内核与 `Thread` 全生命周期原位替换重铸**：纯值耦合 `Thread` 状态与 `TurnDraft` / 一等公民 `ToolCallBatch` 代数、真 4 通道 `Effect` 流与 `Scope` 资源生命周期、统一快照落盘（`saveThreadSnapshot` + 无损 `inflight.json`）、常驻 `AgentCell` 单调纪元异步回流、受管 `AuxModelPool` 自动命名与声明式 `HKT` `PromptRecipe` 上下文组装 | ⚪ **待启动（紧随 5.9）** | 原位淘汰 `TurnChannel / TurnStateMachine / RunJournalStore` |
| **Slice 7** | `@mas-chat/sandbox-compute`（`Scope` 托管 `node --permission` + 系统隔离 Python + 只读 `PtcHostBridge` & 无状态单步 `llm_map` + `.d.ts`/`.pyi` SDK） | ⚪ **待启动** | 合龙 `sandbox_artifact`、`workspaces/` 与 `SandboxCpu` `wchan` |
| **Slice 8** | `thread_watches` 跨重启冷恢复、标准系统 `Thread` 形态 `Dream` 巩固闭环、休眠感知 `WakeClock`（`Schedule.cron` + `schedules`）与自治唤醒 | ⚪ **待启动** | 闭合跨重启条件唤醒、`Dream` 执行串与合盖错峰补跑 |
| **Slice 9** | 三级可治理 Action（`Action Outbox` 草稿箱 + 第四档 `approval_required` `ToolOutcome.Deferred` 审批单 + `local_vault_ro` 只读连接器） | ⚪ **待启动** | 合龙审批票据流与个人真实语境连接器 |
| **Slice 10** | 可演化 `workflows/*.md` 例程引擎（Selective 静态图预检 ⊕ 动态执行）与三级降噪 Proactive Service 闭环 | ⚪ **待启动** | 合龙 `TriggerSourceAdapter`、草稿预备与注意力自适应分流 |

---

## 2. 跨切片协议字段与端口活性矩阵（Field Liveness Matrix）

| 协议字段 / 端口槽位 | 定义位置 | 生产写入方（Producer） | 消费读取方（Consumer） | 当前状态 |
| --- | --- | --- | --- | --- |
| 4 态耦合 `TrajectoryState` (`CommittedBase × TurnDraft`) / `ToolCallBatch` / `ThreadCommand` (5) / `WorkspaceEvent` (4) | `protocol/src/` | `Data.TaggedEnum` + `Effect.Schema` | Layer 2–5 全栈直通（砍除顶层 `Queued`，Gate 7 守卫） | 🟡 **Slice 6 原位替换合龙** |
| 四通道 `Effect` 单步算子（`ModelStep` + `ToolStep`）与常驻轻量 `AgentCell` | `protocol/src/` & `daemon-core/src/` | 薄 `ProviderFrame` 适配器 + 本地工具中台 + 单线程串行门 | 单调 `(turnId, stepEpoch)` 回流、0 空闲资源与 `Scope` 远端取消（物理删除 `TurnChannel / Burst / TurnStateMachine`） | 🟡 **Slice 6 原位替换合龙** |
| `@mas-chat/storage` 统一全状态快照提交 (`saveThreadSnapshot`) + 无损 `inflight.json` | `storage/src/` & `daemon-core/src/` | `turns.jsonl` Write-Ahead 追加 + `AgentCell` 门内同步 SQLite 单事务 | 原子同步 `threads / thread_watches / usage_ledger / turns_fts / entity_edges`（物理删除 `RunJournalStore` 与 `JournalCommitSink`） | 🟡 **Slice 6 原位替换合龙** |
| 受管 `AuxModelPool` + 声明式 `PromptRecipe` 上下文组装与自动换帧 | `backends` / `daemon-core` | 无状态轻量生成端口 + `frame_prefix / turn_tail` 分段管线 | 首轮零阻塞自动命名、持久 `authorizedRefs`、`2h / 240k` 自动换帧与 `Live === Inspect` 对齐 | 🟡 **Slice 6 合龙** |
| `Schedule` + `Clock` / `TestClock` | `protocol` / `storage` / `loopback` / `runtime-*` / `daemon-core` | `effect/Schedule` & `Clock` | 退避重试、探活、空闲回收、锁心跳、`fs.watch` 防抖与虚拟时钟单测 | 🟢 **Live（Slice 5.7，Gate 8 守卫）** |
| `EntityRef`（`mem:` / `board#` / `archive:` / `thread:` / `turn:` / `doc:` / `artifact:`）与 `2_400` 内联预算 | `protocol/src/entities.ts` | `MemoryStore` / `BoardStore` / `AgentCell` / `web-tools` | `recall` 工具包、封轮引用边提取与 Web 抽屉 | 🟢 **Live（Slice 5.7）** |
| `ToolCapabilityScope`: `"sandbox_artifact"`、`PtcRunFailure`、`WaitChannel.SandboxCpu` & 无状态 `llm_map` | `protocol/src/` & `packages/sandbox-compute` | `@mas-chat/sandbox-compute`（Node Permission + 隔离 Python + `PtcHostBridge`） | Slice 7 近存计算、`workspaces/<id>/`、`artifacts/<id>/` 与真实 CPU 采样 | 🟡 **Reserved → Slice 7 合龙** |
| `thread_watches` 冷启动恢复、`Dream` 系统 `Thread` & `WakeClock` (`schedules`) | `storage` / `daemon-core` / `apps/*` | 启动扫描器、`Dream` 脱水简报器与 `Schedule.cron` 日程投影 | `ResolveCall` 恢复流、`POST /api/dream` 重接与合盖错峰补跑 | 🟡 **Reserved → Slice 8 合龙** |
| `Action Outbox` (`outbox_items`)、`SuspendReason.AwaitingApproval` (`approval_tickets`) & `local_vault_ro` (`vault:`) | `protocol` / `storage` / `daemon-core` / `apps/*` | 草稿预备器、`approval_required` 顶层拦截与本地只读连接器 | Web/CLI/Touch ID 带外拍板 -> `ResolveCall` 及个人文献秒查 | 🟡 **Reserved → Slice 9 合龙** |
| `workflows/*.md` Selective 双解释器 & `TriggerSourceAdapter` | `daemon-core` / `apps/*` | `StaticPlanAnalyzer` ⊕ `LiveKernelInterpreter` 与外部传感器 | 发车前 `0-Token` 权限/预算预检、工作流 Diff 提案与三级主动降噪漏斗 | 🟡 **Reserved → Slice 10 合龙** |

---

## 3. 待实施垂直切片与准出门禁（Slices 5.9 → 10）

### Slice 5.9 — 全栈深度 `effect@4` 函数式清债与双栈归零（Full-Stack Deep FP Purification Across Layers 0–5）
> **定位**：在启动 Slice 6 微内核重铸前，先将 Layers 0–5 既有模块的历史反 FP 债（`Promise` 双栈乒乓、手写 `typeof` / `as unknown as` 强转、可变归约器、手搓连接池/队列锁、缺陷洗白与零调用橱窗代码）分小步彻底清零，使 Slice 6 直接建立在 100% 纯净的 `effect@4` 底座之上。
- [ ] **Layer 0 (`protocol` & `config`) 纯代数、双向 `Schema` 与 `Redacted` 归位**：为核心坐标引入 `Brand` 与 `Schema.optionalKey`（清零 `agent-events / entities / usage / schema` 全部 `as unknown as`）；用 `Struct.makeReducer` 收敛 `TokenUsage / RetiredWork`，用 `SchemaTransformation` 收敛 `EntityRef / StrictLineAnchor / TurnEnvelope`；用 `SchemaAST` 单趟解释收敛 `.d.ts`/`.pyi` 桩编译，合并 `anatomy` 与 `folding` 终态边界判定；`config` 全量切至 `Redacted<string>` 密钥与纯 `Result`/`Schema` 解析，清零跨包重导出。
- [ ] **Layer 1 (`loopback`, `web-tools`, `memory`, `storage`) 双向编解码、`Effect` 化与零临时 `ManagedRuntime`**：移除 `loopback / storage` 全部每调用 `ManagedRuntime.make(Layer.empty)` 逃逸与 `loopback` `export *`；共享单一 `Effect.acquireUseRelease` 原子写原语（异常自动清理 `.tmp`）；用 `Schema.fromJsonString` / `SchemaTransformation` 替换 `parse-journal`、`snapshot-store`（85 行 `typeof`）、`web-tools/commands`（290 行手写校验）、`baka-tsuki-api`、`frontmatter`、`board-store` 与 SQLite JSON 列强转；以 `Semaphore` / `SynchronizedRef` / `Equivalence` / `Order` 替换 `MemoryStore`/`BoardStore` 手搓 `#opQueue` 与比较器，根除 `ToolPack` 吞吃 `Cause.Die` 缺陷洗白（保持 `DatabaseSync` 事务内部 100% 同步非让出）。
- [ ] **Layers 2–3 (`runtime-openai`, `runtime-gemini`, `backends`) 单跳 SDK 微边界、`RcRef` 热池与纯 `Result` 归约器**：将双端 `transport` 改为 `Effect.tryPromise({ try: (signal) => ..., catch })` + `Stream` 单跳桥接（清零 Layer 2 全部 `Effect.run*` 并收紧 Gate 6 `sanctionedSdkRunPackages` 豁免，从 `ProviderAdapter` 移除 `AbortSignal`）；用 `RcRef.make({ acquire, idleTimeToLive })` 原位替换手搓 `OpenAIWarmWebSocketPool`；将 `GeminiAssembler` 与 `reduceResponseEvent` 重写为无 `throw`、无原地涂改的纯函数 `(State, Event) => Result<Transition, DomainError>`（对齐双端 `lazySnapshot` 与 `ForegroundInteractionNotResumableError` 独立 `_tag`）；`backends` 切至 `Redacted` 与单一 `Effect` 生命周期接口，收窄 Layer 1–3 `index.ts` 死导出。
- [ ] **Layers 4–5 (`daemon-core`, `apps/{daemon,cli,web}`) `Effect` 贯通、零调用清理与纯前端 `Optic` 切片投影**：物理清除 `effect-kernel.ts` 中零生产调用的 `trackForkedFiber` 及未到期 `SelectivePlanAlgebra`（`Cap*` 与 `Optic` 在 Slice 5.9/6 真实接通生产调用链），清理 `cli/renderEvent` 与 `web` 死导出；在 `apps/{daemon,cli,web}` 边界全量用 `Schema` 解码请求/响应与 `WorkspaceEvent`（清零客户端 `as unknown as`）；将 `WorkbenchStore` 升级为纯 `TaggedEnum` + `Match.tagsExhaustive` + `Optic` 恒等短路（移除 reducer 内 `Date.now()`）并配派生引用记忆化视图切片，修复流式 token 全量重建 DOM 失焦/吞选区与主题键名错位。
- **准出门禁**：`architecture-dag.test.ts` 中 `ManagedRuntime.make` 逃逸白名单、`sanctionedSdkRunPackages` 豁免、跨包 `export *`/死导出白名单与生产 `as unknown as` 白名单收敛清零（仅保留极少数第三方 SDK/DOM 窄边界若编译器确需），核心纯模块补齐 `Arbitrary.make(schema)` 往返/幂等属性定律测试，`pnpm run typecheck` 与 `pnpm test` 全绿。

### Slice 6 — 运行时微内核与 `Thread` 全生命周期原位替换重铸（Runtime Microkernel, Resident `AgentCell`, `AuxModelPool` & `PromptRecipe`）
> **拆解原则**：拒绝「先横切 `protocol + storage` 造平行孤岛、留 `daemon-core` 跑旧引擎」的双轨施工；每一步均须遵守**唯一在位与减法先行**，先物理删除绑定旧对象的淘汰单测与冗余分支，保持全仓单套模型端到端绿灯演进。
- [ ] **耦合 `Thread` 纯数据状态代数与一等公民 `ToolCallBatch`**：以 `ThreadIdentity × ThreadTitleState × authorizedRefs × TrajectoryState (Idle | Running | Suspended | Archived)` 原位替代平铺游标与 `Queued` 顶层态；将 `TurnDraft` 与 `ToolCallBatch` 建成 100% 纯数据领域模型（唯有 `completed` 结轮前滚 `CommittedBase`，`Rewind` 精确还原历史帧坐标，`SuspendReason` 与身份能力强对齐，父线程 `Archive` 级联收口子线程）。
- [ ] **真 `Effect` 资源生命周期、统一快照存储与常驻 `AgentCell`**：保持 `Effect<A, E, R>` 四通道纯净（`Scope` 终结器内聚远端 `cancelStep`、中断走 `Effect.interrupt`、无损双射 `inflight.json`）；在 `@mas-chat/storage` 收敛 `turns.jsonl` Write-Ahead 与单事务 `saveThreadSnapshot`（随进入/离开 `Suspended` 同事务物化/核销 `thread_watches`，按 `(thread_id, turn_id, step_epoch)` 幂等计费）；落地常驻轻量 `AgentCell` 单调纪元回流，**连根物理删除 `TurnChannel`、`TurnStateMachine`、`RunJournalStore`、`JournalCommitSink`、`YieldGateSignal` 与平行 `Map` 状态袋**。
- [ ] **受管 `AuxModelPool` 与声明式 `PromptRecipe` 上下文组装**：落地绑定根 `Scope` 与 `Semaphore(4)` 的无状态轻量生成池（首轮完结后零阻塞派发自动命名，经 `AuxStep` 回流按 `TitleState != UserTitled` 乐观写入）；将提示词与上下文拼装收敛为 `PromptRecipe`（严格切分 `frame_prefix` 与 `turn_tail`，修复 Subagent `objective / rubricRefs / authorizedRefs` 注入与跨挂起保留，接通 `frameIdleRolloverMs` 与 `frameCeilingChars` 自动换帧，`inspect` 100% 复用同一管线）。
- **准出门禁**：旧引擎与旧状态机文件/单测 100% 物理清零；换帧取消/报错不污染旧帧缓存、`authorizedRefs` 跨挂起与重启零丢失、迟到纪元回流零串扰且账单至多入账一次、`Live === Inspect` 与三方持久化一致性 `effect/Arbitrary` 属性测试全绿。

### Slice 7 — `@mas-chat/sandbox-compute` Ring 1 近存受控算力舱与只读 `PtcHostBridge`
- [ ] 新建零厂商 SDK 依赖包 `packages/sandbox-compute`（Layer 1），挂载至 `ToolCapabilityScope = "sandbox_artifact"`，经 `Effect.acquireRelease`（绑定 `stepScope`）托管子进程并实时采样更新 `WaitChannel.SandboxCpu(pid, utimeMs)`。
- [ ] 落地双原生零外网执行器：Node.js 24 `node --permission` 跨三端权限沙盒 + 系统隔离 Python（`python3 -I -B` + PEP 578 + macOS `sandbox-exec` 禁网 & `taskpolicy -b` E-core 钳制 / Linux `bwrap --unshare-net` / Windows Job Object）。
- [ ] 落地宿主侧 `PtcHostBridge`：编译期 + 运行期双层强制仅暴露 `mutability === "read_only"` 操作、受总配额钳制的无状态单步语义算子 `llm_map`、确定性 `.d.ts`/`.pyi` SDK、6 类 `PtcRunFailure` 及 `workspaces/<threadId>/` → `artifacts/<threadId>/` 产物闭环。
- **准出门禁**：越界读写/联网拦截、非 `read_only` 编译期+运行期双拒绝、Gear 3/4 抢占秒杀进程树零僵尸残留单测全绿。

### Slice 8 — 跨重启因果监听冷恢复、系统 `Dream` 执行串闭环与休眠感知 `WakeClock`
- [ ] 打通 `state.sqlite` `thread_watches` 跨进程重启冷恢复、基于标准系统 `Thread` 的 `Dream` 记忆巩固闭环（重接守护进程/CLI/Web 触发入口，前置 `.dream/snapshots/` 失败回滚与隐式级联失效裁决），以及 `autoHop < 3` 端到端防自激验证。
- [ ] 落地基于 `Schedule.cron` 的 `schedules` 世界时间日程表（联动 `SleepWakeMonitor` 实施 `catch_up_once | skip_if_stale | fire_immediately` 错峰自愈，触发时投递标准 `Submit` 或超时 `ResolveCall`）。
- **准出门禁**：`All / Quorum / FirstSuspended` 跨重启零轮询唤醒 PBT、`Dream` 级联失效巩固单测、合盖错峰补跑 `TestClock` 单测与连续自治熔断单测全绿。

### Slice 9 — 三级可治理 Action 体系（`Action Outbox` + `ApprovalGate` + 首批个人只读连接器）
- [ ] 落地 `outbox_items`（免批可逆行动草稿箱与 `preview / diff`）与第四档 `mutability: "approval_required"`（顶层工具保持零预落库副作用返回纯意图 `ToolOutcome.Deferred(AwaitingApproval)`，在 `Thread` 提交进入 `Suspended` 时随 `saveThreadSnapshot` 同事务原子物化 `approval_tickets`、离开 `Suspended` 时同事务核销，经 Web/CLI/原生生物鉴权拍板后以固定无 Shell `argv` 执行并投递 `ResolveCall` 恢复原线程；驳回自动记入 `friction_events`）。
- [ ] 挂载 `local_vault_ro`（`vault:` Spotlight `mdfind` / `textutil` / Vision OCR / 只读 SQLite）等受权白名单（`vaults.json`）只读连接器。
- **准出门禁**：`approval_required` 物理禁入 PTC、挂起零驻留、批准幂等执行唤醒、敏感路径黑名单拦截与驳回摩擦记录闭环测试全绿。

### Slice 10 — 可演化 `workflows/` 例程引擎、Selective 双解释器与三级 Proactive Service 闭环
- [ ] 落地 `.chat-runtime-v2/workflows/*.md` 受管例程规范与基于 `effect/HKT` 的双解释器（发车前 `StaticPlanAnalyzer` `0-Token` 提取拓扑/权限/预算上界 ⊕ 运行期 `LiveKernelInterpreter` 编排标准 `Thread`），支持对话向 `Action Outbox` 提交工作流 Diff 提案。
- [ ] 落地 `TriggerSourceAdapter`（受权目录 `FSEvents`、网页 `ETag`、日程窗口）与三级主动降噪漏斗（`0-Token` 水位比对 → 后台静默草稿入 `Outbox` → 注意力治理分流与冷却/驳回率自适应收敛）。
- **准出门禁**：工作流静态越界拦截、对话生成工作流 Diff 草案与三级降噪主动漏斗集成测试全绿。

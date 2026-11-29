# Post-Slice 5 演进总纲（Schema v5.0）：`Effect` 函数式微内核、一等 `AgentCell`、零轮询因果接续与可治理 Personal Agent 架构规范

状态：Architecture Locked（Post-Slice 5 / Schema v5.0 Evolution Baseline）  
日期：2026-11-28  
前置与协同基线：[daemon-architecture-design.md](./daemon-architecture-design.md)（同心三环与 v4.2 已落地底座）、[architecture-diagrams.md](./architecture-diagrams.md)（包分层与状态时序图）、[agent-memory-design.md](./agent-memory-design.md)（四层扁平记忆与 `BOARD.md`）、[implementation-plan.md](./implementation-plan.md)（垂直切片台账）、[technical-route.md](./technical-route.md)（ADR 决策记录）

---

## 0. 背景与断层诊断：为什么 Slice 5 之后必须重构内核心智？

Slices 1–5 已经把单轮全双工状态机（8 态 `TurnStateMachine` + Gear 1–4 保前缀抢占）、单写者微秒级 `state.sqlite`（WAL + `SAVEPOINT` CAS）、四层扁平个人记忆、`BOARD.md` 小节级三路合并以及 `127.0.0.1` 零信任三栏桌面工作台全部清债封板。

但以「真正能改变个人日常 Action、沉淀并演化 Workflow、提供可靠 Continuation Service 与不扰民 Proactive Service 的常驻 Personal Agent」衡量，现行 v4.2 代码仍存在 **五处结构性断层**：

1. **Idle 态自治接续断路（Human-Clocked Dead End）**：
   `TriggerBatcher.onBotWake` 仅调用 `BotSupervisor.tryDeliverPendingTriggersMidTurn(botId)`；当常驻 Bot 处于 `idle` 状态时直接返回 `false` 丢弃唤醒。后台 Worker 交卷（`deliveryPolicy: "notify"`）或人类手动晋升信号后，若无人类再次手动发起 `/say`，系统永远不会自主拉起接续轮。
2. **Subagent 二等公民化（One-Shot Disposable Wrapper）**：
   `BotSupervisor` 与 `WorkerPoolScheduler` 双轨割裂。Worker 虽承担重度执行，却被写死为单轮一次性调用（`turnCount = 1`），无独立邮箱、无多轮续接、遇 `[BLOCKED]` 即永久封死并清空订阅，更缺乏内核级零轮询多路汇合门（Join Barrier）。
3. **远端传输层短连接税（Per-Step Handshake Tax）**：
   `@mas-chat/runtime-gemini` 传输层硬编码 `Connection: "close"`，导致每步本地工具续轮均重建 TCP + TLS 连接；`@mas-chat/runtime-openai` 尚未接入 `/v1/responses` 原生持久化双向 WebSocket 管道。
4. **行动面停留在「只读玻璃缸」（Action Poverty）**：
   缺少近存确定性算力舱（Ring 1）、个人数字语境只读连接器（本地文献仓 `vault:`、日程/待办/收件流），以及区分「免批草稿箱投机预备（Outbox Staging）」与「带外事务审批（`mutability: "approval_required"`）」的副作用治理闭环。
5. **缺少一等工作流与注意力受控的主动服务（Workflow & Proactive Gap）**：
   仅有静态认知标尺 `memory/topics/*.md`（`kind: "rubric"`），缺乏描述「触发源 → 确定性初筛 → 并行核查汇合 → 草稿挂单/通知」的可演化工作流载体（`workflows/`），也尚未落地持久化世界时钟与三级降噪主动漏斗。

本规范锁定 Schema v4.2 → v5.0 的完整架构升级契约。

---

## 1. 语言与函数式内核底座：全栈官方 `effect@4`（OpenCode 路线）+ TypeScript 7 原生编译器 + 六条替换式重构铁律

### 1.1 全栈 `effect@4` 路线锁定：单一标准库主权，终结「半步隔离缴税」

> **架构修正说明（退役早期“Layer 0 零依赖手搓原语”折中方案）**：Slice 5.5 实证表明，若仅在 `daemon-core` 局部引入 `effect` 而强迫 `@mas-chat/protocol` 维持 `dependencies: []`，会导致协议与工具层继续手搓同步光学库（`optics.ts`）、边界解码器（`boundary.ts`）、JSON Schema 校验器（`tool-schema-gate.ts`）并承受「TS 接口 + JSON Schema 字面量 + 运行期校验器」三重重复缴税。`effect@4.1.7` 本身 **零外部运行时子依赖** 且原生支持 `esbuild` ESM Tree-shaking（`apps/web` 已内置 `esbuild` 浏览器打包链），无需再维持人为双栈隔离。

1. **确立 `effect@4` 为全仓唯一授权底层函数式标准库（Layer 0 → Layer 5）**：
   在 `@mas-chat/protocol` 正式放行 `"effect"` 作为**唯一外部运行时依赖**，全栈统一复用经过大规模生产验证的 `Effect<A, E, R>`、`Scope`、`Fiber`、`Deferred`、`Schema`、`JsonSchema`、`Optic`、`PubSub`（含内置 `ReplayWindow`）、`Semaphore` / `PartitionedSemaphore`、`Cron` 与 `HKT`，物理清退历史手搓并发、锁、背压队列、边界解码与错误基类轮子。
2. **坚守两条真正决定产品生死的架构红线（由 `architecture-dag.test.ts` 六道门禁锁死）**：
   - **严禁引入第三方通用 LLM Agent 框架**：`effect` 仅承担宿主机微内核的并发、资源生命周期、单真源 Schema 与类型级权限治理；底层大模型通信 **100% 直连官方 `openai`（Responses API）与 `@google/genai`（Interactions API）SDK**，且厂商 SDK 严格隔离在 Layer 2 双运行时包内，无损保留全部密码学推理签名与游标恢复语义。
   - **Layer 0 纯净无副作用与薄客户端边界**：`@mas-chat/protocol` 严禁出现模块级可变状态单例、具名业务工具硬编码、Node 专属 I/O（`node:fs` / `node:sqlite`）或未收口的 `Effect.runPromise` 执行器；`apps/web` 浏览器端仅经 `esbuild` 按需摇树打包所需的纯 `Schema` / `Optic` / 状态投影模块。

### 1.2 `Effect<A, E, R>`、`Effect.Schema` 与 `PubSub` 的全栈构造性映射

```ts
// 服务端微内核统一计算签名：成功产出 A | 预期可判别领域错误 E | 协变能力环境需求 R
type KernelProgram<A, E = never, R = never> = Effect.Effect<A, E, R>;
```

1. **`R`（协变能力掩码 `CapabilityEnv` —— 将权限黑名单前移至编译期）**：
   - 将工具与内核能力建模为独立 `Context.Service` / `Context.Tag`（`CapPublicWeb`、`CapGraphRecall`、`CapSandboxArtifact`、`CapPersonalMemory`、`CapWorkingBoardWrite`、`CapWorkerSpawn`、`CapApprovalGate`、`CapSuspendGate`）。
   - 常驻主脑装配 `BotEnvLayer`，后台 Worker 装配物理剔除个人画像与白板写权限的 `WorkerEnvLayer`（`CapPersonalMemory ∉ WorkerCapabilityEnv`），PTC 跨桥调用装配仅含只读服务的 `PtcReadOnlyLayer`（`CapSuspendGate ∉ PtcReadOnlyCapabilityEnv` 且一切写服务不在环境中）。
   - 跨越角色边界的非法调用在 `Effect.provide` 闭合阶段直接触发编译期类型错误。
2. **`E`（`Schema.TaggedError` 可判别领域错误 —— 清退 6 套手写异常类）**：
   - 全仓预期领域分支统一建模为 `Schema.TaggedErrorClass` / `Data.TaggedError`（携带确定性 `category` 与错误码），通过 `Effect.catchTag` / `Effect.catchTags` 精确消去联合分支，在守护进程 HTTP / 薄 CLI 出口以编译期 `E = never` 强制证明全部分支已完成状态码映射。
3. **`Effect.Schema` 单一真源契约（根除「三重 Schema 缴税」）**：
   - 工具动作规约（`ToolOperationSpec`）、HTTP 控制面入参/出参、`.env` 配置快照与日志持久化条目全部以 **`Effect.Schema` 作为唯一真源（SSOT）**；
   - 由同一份 `Schema` 自动编译派生：① TypeScript 编译期静态类型；② 严闭边界解码器（替代手写 `boundary.ts`）；③ 工具入参/返回值守门器与 OpenAI/Gemini 原生 JSON Schema（经 `effect/JsonSchema` 生成，替代 `tool-schema-gate.ts` 与各 `ToolPack` 上千行手写 JSON Schema 字面量）；④ `.pyi` / `.d.ts` PTC 母语级 SDK 类型桩。
4. **热内存 `Fiber + Scope + PubSub` ⊕ 冷 SQLite 定界挂起（`CellTurnOutcome` 四态终结代数）**：
   - **核心物理准则：内存里的 `Fiber` 绝不充当跨小时/跨重启持久化容器**。
   - 活跃突发期内由 `Fiber` + `Scope` 托管只读工具并发批次与沙盒子进程树（Gear 3 `preempt_step` / Gear 4 `abort_turn` 触发 `Fiber.interrupt` 时，`Scope` 逆序秒杀子进程树，零僵尸残留）；单连接多路复用事件流与 `Last-Event-ID` 断线重放直接交由 `effect/PubSub`（内置 `ReplayWindow` + 有界策略）与 `PartitionedSemaphore` 承担（物理清退手写 `KeyedMutex`、`TurnStreamTap` 与 `sse-sink.ts`）。
   - 一旦算子触及外部长等待原语（`yieldContinuationGate(gateSpec)` 或顶层 `approval_required` 拦截），当轮运行以 **`CellOutcome.suspended`** 正常收束，**立即关闭当前 `Fiber` 与 `Scope`（归零 V8 内存、子进程与空闲流）**，仅在 `state.sqlite` 落盘几百字节的因果票据；待因果边解锁时在全新 `Scope` 中冷恢复拉起下一轮。

### 1.3 TypeScript 7 原生并行编译器（已落地实测）与三条防退化纪律

全仓已在 Slice 5.5 正式升级至 **`typescript@7.0.2`（Go 原生共享内存并行编译器 `tsc`）**，13 个子包全量类型检查耗时从 TS 5.9 的 **`7.39s` 压降至 `1.03s`（提速 `7.2x`）**，彻底扫清全栈引入 `Effect.gen`、`Layer`、`Schema` 与 `Optic` 的编译性能顾虑。后续演进强制执行三条编译器纪律：

1. **跨包导出强制 `isolatedDeclarations` 风格显式类型签名**：
   包内部充分享受 `Effect.gen` 与 `pipe` 的自动并集推导；但**所有跨 workspace 子包 `export` 的函数、服务接口、`Schema` 与 `Layer` 必须声明显式类型签名**，使 TS 7 原生编译器能全核并行独立合成各包 `.d.ts`，杜绝跨包深层类型推断链雪崩。
2. **`dual` 双态算子与受控组合阶数**：
   自建组合子统一使用 `Function.dual` 提供 Data-First 与 Pipeable 双调用形态，禁止编写超过 8 重函数重载的高阶管道工具。
3. **原生 TS 7 规范优先，零历史兼容胶水**：
   测试期 AST 门禁统一基于 TS 7 原生 `typescript/unstable/sync` 与 `typescript/unstable/ast` 维护，不保留 TS 5 旧 API 兼容分支。

### 1.4 统一 `effect/Optic` 光学组合子与 `effect/HKT` 的克制使用边界

1. **光学组合子：全栈统一采用官方 `effect/Optic`（退役自建 `protocol/src/optics.ts`）**
   - **禁止手写 Profunctor HKT 轮子，亦不维护双套光学库**：既然 `effect` 已进入 Layer 0，Slice 5.5 临时手写的同步 `protocol/src/optics.ts` 在 Slice 5.6 Batch A 直接物理删除，客户端与服务端统一使用官方具体表示光学库 **`effect/Optic`**。
   - **两类核心落点**：
     - 纯同步不可变聚焦与定律化外科手术：① 双引擎 `TurnCommittedRecord` 的 `180k` 冷折叠与出口脱敏（聚焦中间工具步与推理签名，结构性保证不动 `user`、`<steer_update>` 与 `final_answer`）；② `apps/web` `WorkbenchStore` 多层不可变状态投影；
     - 服务端并发效应穿透遍历（`modifyOptionalEffect` / `modifyTraversalEffect`）：直接聚焦结构化计划树或长文档切片，原地受控并发调度多个 `hydrogen` Worker Cell 并按原树坐标不可变回填。
2. **Type Lambda（`effect/HKT`）：严格封锁在工作流双解释器代数内部**
   - **隔离红线**：严禁在业务仓储、HTTP 路由或工具协议面暴露 `HKT.Kind` / `TypeLambda`。
   - **唯一授权场景 —— Selective Applicative 编排双解释器**：
     在工作流阶段编排底座内部使用 `HKT.TypeLambda` 抽象承载子 `F`，使同一套阶段组合描述既能喂给 **`analyzeSelectiveWorkflowStatic`（0 Token、0 IO 静态提取依赖拓扑、最小权限闭包 `requiredCapabilities`、审批断点与最坏轮次/预算上界）**，又能喂给 **`executeSelectiveWorkflowEffect`（真机 `Effect` 执行）**。
   - **形式边界对齐**：编译期严格区分静态可分析的 **Applicative / Selective 阶段**（`parAll`、`quorum`、`race`、`select`）与依赖运行时大模型自由输出的 **Monad 动态跳转边界**——后者在物理实现上一对一落地为写入 `state.sqlite` 的 `ContinuationTicket`。

### 1.5 内重外简铁律：内核重装 FP vs 大模型母语表面（Host FP vs LLM Mother-Tongue）

> **核心工程判断**：`Effect<A, E, R>`、`Schema`、`Optic` 与 `TypeLambda` 是**宿主机微内核的防弹衣**，绝不是塞进提示词逼大模型现场手写的外语。

向大模型暴露的交互面必须 100% 贴合前沿基模预训练最纯熟的**双母语形态**：
1. **算力舱内脚本表面（PTC 代码模式）**：平实直观的现代 TypeScript（`async/await`、`Promise.all`、数组 `.map/.filter/.reduce`）与 Python（列表推导、标准库），跨桥调用由 `Effect.Schema` 自动生成类型桩的扁平函数（如 `await sdk.read_web(...)`、`await sdk.recall(...)`），由宿主桥在底层无缝转译进受配额与只读 `R` 约束的 `Effect` 管线；
2. **顶层协同与工作流表面（声明式模式）**：极简 JSON 工具动作（`spawn_group`、`await_gate`、`resume`、`stage_outbox`）与 Markdown 阶段规约（`workflows/*.md`），由内核编译为 `Effect` + SQLite 因果门执行。

### 1.6 「打扫干净屋子再接客」：六条替换式重构铁律（Slice 5.6 Charter）

为根治「旧手搓轮子不拆、新原语继续往上叠屋架屋」的膨胀惯性，在启动 Slice 6–9 任何新业务能力前，强制执行以下 **六条替换式重构铁律**：

1. **铁律一 · 不拆旧房不盖新楼（Dedicated Zero-Feature Cutover Slice）**：
   专门设立零新增业务功能的纯替换切片 **`Slice 5.6`（分 Batch A / B / C 三批推进）**。未完成全仓旧轮子清退与主从执行器合流前，严禁合入 Slice 6–9 的新工具或新表结构。
2. **铁律二 · 同批物理 `git rm`，严禁兼容包装层过夜（Replace & Delete in Same Batch）**：
   禁止编写诸如 `LegacyErrorToEffectAdapter` 或新旧双写桥接壳。每一批 `Effect` 原语接管既有职责的同一提交内，必须**物理删除（`git rm`）**对应的手搓旧文件（如 `protocol/src/optics.ts`、`protocol/src/boundary.ts`、`protocol/src/tool-schema-gate.ts`、`daemon-core/src/keyed-mutex.ts`、`loopback/src/sse-sink.ts` 及散落的自定义 `Error` 类文件）。
3. **铁律三 · `Effect.Schema` 唯一真源（Zero Hand-Written JSON Schema / Boundary Boilerplate）**：
   严禁新增任何手写 JSON Schema 字面量对象或命令式字段类型检查函数；所有工具、配置与 HTTP 边界一律收敛为单一 `Effect.Schema` 声明。
4. **铁律四 · 第六道编译期反双栈 AST 棘轮（Anti-Dual-Stack AST Gate 6）**：
   在 `packages/protocol/src/architecture-dag.test.ts` 新增静态 AST 门禁：① 严禁 `Layer 1–4` 生产源码出现 `Effect.runPromise` / `Effect.runSync` 破壳逃逸（仅限 `Layer 5` 进程入口 `ManagedRuntime` 及 Layer 2 原生 SDK 流边界收口）；② 严禁业务与内核层新建裸 `new AbortController()` 或手写 Promise Waiter 队列（统一由 `Fiber` / `Scope` / `Deferred` 托管）。
5. **铁律五 · 先合流 `AgentCell`，再建挂起票据（Unify Harness Before Features）**：
   在 `Slice 5.6 Batch C` 即将高度同构的 `BotSupervisor`（`1,146` 行）与 `WorkerPoolScheduler`（`1,082` 行）物理合并为单一参数化 `AgentCell` 引擎，先砍掉 ~1,000 行重复的启动、流广播、活跃槽与落盘样板，再在干净底座上推进 Slice 6–7。
6. **铁律六 · 净负代码量硬门槛（Net-Negative Prod LOC Gate）**：
   `Slice 5.6` 整体验收时，全仓生产源码总行数必须较 Slice 5.5 基线（`52,716` 行）**净削减 ≥ 2,000 行**（压回 `< 50,500` 行），且全部既有行为契约单测 100% 绿灯。

---

## 2. 一等公民 `AgentCell` 进程模型与零时间戳轮询的 `ContinuationService`

### 2.1 统一 `AgentCell`：抹平主脑与 Subagent 的运行时鸿沟

废除 `BotSupervisor` 与 `WorkerPoolScheduler` 各自维护半套执行逻辑的割裂设计，下沉为统一的 **`AgentCell`（一等智能体进程控制块与 Harness 驱动器）**。常驻 `Bot` 与受限 `Worker` 共享完全一致的多轮轨迹、上下文折叠、全双工抢占、邮箱队列与挂起续接机制，仅通过策略描述符正交区分：

| 策略维度 (`CellPolicy`) | **Resident Bot Cell（常驻个人主脑）** | **Scoped Worker Cell（受限无偏子智能体）** |
| --- | --- | --- |
| **`memoryMount`** | 挂载个人四层记忆（`MEMORY.md` / `user.md` / `topics/`）与 `BOARD.md` 读写合并 | 零个人画像（`PersonalMemory ∉ R`），仅按 `rubricRefs` 只读挂载指定客观方法论标尺 |
| **`lifetimePolicy`** | 永久常驻，水下按 `Epoch` 无感滚动换帧（单帧冻结顶层 `instructions`） | 绑定目标生命周期，但**原生支持多轮持久化续跑**（挂起唤醒、阻塞恢复）及**尾递归换帧（`tail_continue`）** |
| **`budgetEnvelope`** | 轻量前台单轮上限（默认 `maxToolRounds = 6`），推进重活向子层委派 | 独立信封 `{ maxTurns, maxStepsPerTurn = 24, uncachedTokenCap, childSpawnQuota }`，由父信封严格扣减 |
| **`defaultModelTier`** | 强推理旗舰常驻（`gpt-6-astra` / `gemini-4-argon` / `gemini-4-carbon`） | 按复杂度分层选配：高频检索/初筛/监测默认 `gemini-4-hydrogen`，深度核查用 `carbon`/`astra` |

每个 `AgentCell` 遵循统一的五态内核进程状态机：

```text
IDLE / READY ──▶ RUNNING (8-state TurnStateMachine, Fiber + Scope)
   ▲                │
   │                ├──▶ [正常结轮 / 交付收束] ──▶ IDLE (Bot) 或 COMPLETED (Worker)
   │                │
   │                └──▶ [触发 awaitGate / BLOCKED / approval_required]
   │                            │
   │                            ▼  释放 Fiber Scope (0 RAM / 0 Socket)，原子落盘 Ticket
   └──── [SQLite 因果边微秒级解锁] ◀── SUSPENDED (Persisted in state.sqlite)
```

**智能体尾递归换帧（`tail_continue` Trampoline）**：当长链路 Worker 完成阶段一（例如扫完 15 篇原始网页提取出结构化中间产物 `artifact:job-1/raw-table.json`），其当前上下文已被大量原始过程塞满时，可调用 `tail_continue({ nextObjective, carryRefs: ["artifact:job-1/raw-table.json"] })`——内核在**保持同一外部 `jobId`、订阅关系与剩余预算信封不变**的前提下，归档旧轨迹分片并以干净窗口启动阶段二，实现常数级上下文占用下的深水长程执行。

### 2.2 一等公民 `ContinuationTicket` 与纯因果代数汇合门（Zero-Polling Algebraic Gates）

在借鉴 DeepSeek Harness `Ticket` + `continueChild` 冷恢复思想的基础上，我们将挂起续接升级为**彻底不依赖时间戳轮询的纯因果代数图**。`state.sqlite`（Schema v5）引入 `continuation_tickets` 与 `gate_dependencies` 表：

```sql
CREATE TABLE continuation_tickets (
  ticket_id        TEXT PRIMARY KEY,
  owner_kind       TEXT NOT NULL,            -- 'bot' | 'job' | 'workflow_run'
  owner_id         TEXT NOT NULL,
  status           TEXT NOT NULL,            -- 'waiting' | 'ready' | 'consumed' | 'expired' | 'cancelled'
  gate_expr_json   TEXT NOT NULL,            -- 代数门规格: all | quorum | race | state_edge
  resume_frame_json TEXT NOT NULL,           -- 唤醒时注入的上下文信封模板或下一步阶段指针
  deadline_clock_id TEXT,                    -- 可选：绑定 WakeClock 超时兜底叶节点（非轮询！）
  created_at       TEXT NOT NULL,
  resolved_at      TEXT
);

CREATE TABLE gate_dependencies (
  ticket_id        TEXT NOT NULL REFERENCES continuation_tickets(ticket_id) ON DELETE CASCADE,
  dep_edge_key     TEXT NOT NULL,            -- 如 'job:job-a1' | 'approval:ap-9' | 'scope:board#focus'
  satisfied        INTEGER NOT NULL DEFAULT 0,
  resolution_json  TEXT,
  PRIMARY KEY (ticket_id, dep_edge_key)
);
CREATE INDEX idx_gate_deps_edge ON gate_dependencies(dep_edge_key) WHERE satisfied = 0;
```

**支持的四类代数汇合原语**：
1. **`all(jobRefs)`（全汇合栅栏）**：父节点并行扇出 $N$ 个子 Worker 后挂起；每当任一子任务在 `SAVEPOINT` 事务内封存结案，内核沿 `idx_gate_deps_edge` 微秒级标记 `satisfied = 1`；当最后一个子任务落盘瞬间，票据原子翻转为 `ready` 并把 $N$ 份 `Inline & Spill` 交付一次性打包唤醒父节点。
2. **`quorum(jobRefs, k)`（法定人数汇合）**：满足前 $k$ 个有效结果即刻解锁推进。
3. **`race(all(group), any_blocked(group))`（阻塞短路快车道）**：正常等待全组收齐，但若任一子 Worker 撞上权限缺失或核心前提冲突进入 `SUSPENDED (blocked)`，立即短路唤醒父主脑执行补授权（`worker.resume`）或改道，绝不傻等其余慢节点跑完。
4. **`state_edge(approvalTicketId | scopeKey)`（审批与作用域状态边）**：等待人类拍板 `ApprovalTicket` 或等待特定 `board#<slug>` / `sensor:<id>` 水位推进。

**常驻 Bot 自治唤醒三道防自激护栏**：
- **微批合并窗（Coalesce Debounce，`1.5s–3.0s`）**：`idle` 主脑收到 `notify` 唤醒时，短窗吸纳同一时刻密集到达的多路完成信号，合并为单次 Prefill；
- **静默结轮出口（Silent Convergence）**：自治唤醒轮允许主脑在完成 `BOARD.md` 归并、草稿箱入库或子任务续派后，若无需打断人类则显式静默收束，不在对话流吐出无意义寒暄；
- **自治链深度硬顶（`maxAutonomousTurnsWithoutHuman = 3`）**：无新人类输入介入时，连续自治唤醒达到上限即自动降级为 `staged` 待阅卡片，从根源上杜绝跨组件死循环烧钱。

### 2.3 日志投影的 `WakeClock`：把时间还原为纯粹的世界语义叶节点

- **职责正交隔离**：**严禁使用定时器轮询内部 Worker 或票据状态**；`WakeClock`（持久化于 `schedules` 表，并可由追加事件日志确定性重建投影）仅承载真实世界时间语义：
  1. `ContinuationTicket` 的可选超时兜底分支（例如 *“审批单挂起超 24 小时未处理则转为归档提醒”*）；
  2. 显式延迟跟进（`FollowUpLease`，如 *“明早 09:00 复核进展”*）与常规例程 Cron 调度。
- **笔电休眠错峰自愈**：与 `SleepWakeMonitor` 深度绑定，每条调度显式声明 `misfirePolicy`：
  - `"catch_up_once"`（默认用于晨报/定期巡检：合盖错过原定时刻，开盖唤醒后立即合并补跑 **1 次**，绝不漏跑也不积压连发）；
  - `"skip_if_stale"`（强时效提醒过期即跳过）；
  - `"fire_immediately"`（一次性跟进到期必达）。

---

## 3. 远端 API 双层长连接架构与 `gemini-4-hydrogen` 异构经济学

### 3.1 热突发层（Burst Layer）：Layer 2 传输端口内的协议级真实长连接

在不泄漏任何连接状态至 Layer 3/4 的前提下，直接升级双原生运行时的 `Transport` 实现：

1. **OpenAI `/v1/responses` 原生持久化双向 WebSocket（`@mas-chat/runtime-openai`）**：
   - 新增实现 `ResponsesTransport` 窄接口的受管 WebSocket 热管道（连接 `wss://api.openai.com/v1/responses`），保持 `store: false`（零服务端数据留存兼容），支持单连接多路流复用（`stream_id`）及输入阶段 `generate: false` 连接与工具预热，大幅削减 6～24 步连续工具调用的握手与序列化往返延迟。
   - **本地真源兜底不变量**：WebSocket 仅视作**有租约热传输加速层（空闲超时自动回收）**；任何网络闪断、租约到期或笔电合盖休眠导致连接断开时，下一步自动在新 WebSocket 或标准 HTTP SSE 上基于本地权威 `turns.jsonl`（含 `180k` 冷折叠）无缝续跑。
2. **Gemini 受管 HTTP/2 Keep-Alive 连接池 ⊕ 服务端后台游标流（`@mas-chat/runtime-gemini`）**：
   - *(注：不采用面向短会话实时音视频、缺乏 `thought` 签名保真与后台存活能力的 Gemini Live API。)*
   - 移除 `packages/runtime-gemini/src/transport.ts` 中硬编码的 `Connection: "close"`，替换为受管 Undici HTTP/2 多路复用长连接池（配置合理 `keepAliveTimeout`，并在收到 `SleepWakeMonitor` 唤醒事件时立即主动排空销毁休眠前遗留的半开死套接字）；
   - 单步长耗时推理（最长 30 分钟）继续依托 Interactions API `background: true` + `store: true` + `last_event_id` 不透明游标续传，兼顾热步间零握手复用与断网不丢任务。

### 3.2 冷静默层（Dormant Layer）：零保活税挂起与 `gemini-4-hydrogen` 算力分层

**严禁为了维持远端 5～60 分钟 KV 缓存而发送周期性伪心跳**（全天保活重刷成本远超冷启动本身）。跨小时/跨天在线完全依靠 **「静默期零驻留落盘 + 因果触发冷唤醒 + 异构模型成本分层」**：

- 依据现行费率基线（`pricing.ts`），**`gemini-4-hydrogen`** 未缓存输入仅 **\$0.15 / 1M tokens**，命中隐式缓存输入低至 **\$0.015 / 1M tokens**，输出 **\$0.60 / 1M tokens**（约为旗舰模型的 **1/15**）：
  - 一个挂起了 10 小时、远端缓存早已过期的 `hydrogen` Worker Cell（携带 `30k` 折叠上下文）被因果边冷唤醒时，首步冷重装成本仅为 **`0.03 × $0.15 = $0.0045`（不到半美分）**；
  - 一旦进入该轮热突发执行（第 2～24 步工具与沙盒交互），H2 长连接池与 `\$0.015/M` 隐式缓存同时生效，后续每步边际成本趋近于零。
- **全系统默认异构路由策略**：
  - **高频先遣与常驻监测层（`gemini-4-hydrogen`）**：主动传感器语义分诊（Tier 1 Triage）、后台投机预备抓取、大规模并行扇出初筛、长挂起等待续跑；
  - **深层判断与交互主脑层（`gpt-6-astra` / `gemini-4-argon` / `gemini-4-carbon`）**：面向用户的直接交流、多源分歧综合裁决、高要求文稿起草与工作流架构修订。

---

## 4. 三级可治理 Action、可演化 `workflows/` 与三级降噪 Proactive Service

### 4.1 改变 Action：从只读问答到「感知 → 草稿箱预备 → 带外审批提交」三级行动闭环

在坚守「严禁向大模型开放任意非结构化宿主机裸 Shell（`bash`/`zsh`/`pwsh`）」红线的前提下，构建完整的个人行动面：

1. **Level 1 — 近存确定性算力与持久产物（Ring 1：`@mas-chat/sandbox-compute`）**：
   以 `Effect` `Scope` 托管 `node --permission` 跨三端权限沙盒与 Python（`python3 -I -B` + PEP 578 + macOS `sandbox-exec` 禁网 + `taskpolicy -b` 能效核钳制），配齐只读 `PtcHostBridge`、`workspaces/<cellId>/` 跨步工作目录与 `<MAS_CHAT_DATA_DIR>/artifacts/<owner>/<file>` 结构化产物出口。
2. **Level 2 — 个人数字语境只读连接器（Personal Context Connectors）**：
   按模块化 `read_only` `ToolPack` 渐进接入用户显式授权的真实语境源（天然支持并发批次与 PTC 脚本批量聚合）：
   - 本地文献与笔记仓 `local_vault_ro`（`vault:<mount>/<relpath>`，借力 Spotlight `mdfind`、`textutil`、Vision OCR 与只读 SQLite）；
   - 个人日程、待办清单、订阅源/书签与收件摘要只读适配器（`ext:<provider>:<id>`）。
3. **Level 3 — `Action Outbox`（投机草稿箱）⊕ 第四档可变性 `mutability: "approval_required"`（`ApprovalGate`）**：
   - **物理拆解「准备（Stage）」与「执行（Commit）」**：模型在后台或主动服务中可无摩擦向 `outbox_items` 表写入**可逆行动草案**（拟好的回复/邮件草稿、带冲突核查的日程调整单、待办重排建议、受管笔记补丁），附带完整结构化参数与人类可读 `preview / diff`；
   - **非阻塞持久化审批闸门**：正式在 `ToolMutability` 中激活第四档 `"approval_required"`（强制仅限顶层调用，物理禁止进入 PTC）。调用触发时，内核校验参数后写入 `approval_tickets` 表，并立即通过 `ContinuationTicket(state_edge: approvalTicketId)` 将调用方 `AgentCell` 转入 `SUSPENDED`；
   - **多端一键拍板与摩擦闭环**：人类在 Web 三栏审批区、薄 CLI、跨端快拍卡或 macOS 原生 Touch ID 做出 `Approve / Edit & Commit / Reject` 决断后，守护进程以固定无 Shell 参数模板幂等执行外部副作用并唤醒挂起票据；`Edit` 差量与 `Reject` 原因自动写入 `friction_events`，驱动下次 `Dream` 沉淀授权边界。

### 4.2 改变 Workflow：受管沙箱内的可演化常规例程（`.chat-runtime-v2/workflows/*.md`）

在 `memory/topics/*.md`（管“认知品味与评判标尺”）旁平级建立 **`.chat-runtime-v2/workflows/<slug>.md`（Standing Routines，管“触发条件、多步编排与交付出口”）**：

```markdown
---
id: "weekly-research-triage"
status: "active" # active | paused | draft
triggers:
  - kind: "schedule"
    cron: "0 20 * * 0"
    misfirePolicy: "catch_up_once"
  - kind: "manual"
capabilities: ["public_web", "local_vault_ro", "sandbox_artifact", "graph_recall"]
rubricRefs: ["mem:topics/reading-craft.md"]
workerModel: "gemini-4-hydrogen"
synthesisBotId: "carbon"
joinPolicy: "all"
deliveryPolicy: "stage_silent"
maxBudgetUsd: 0.25
---
## Stage 1: Deterministic Intake & Diff
拉取本周新增收藏链接与授权知识库增量笔记，通过工作台脚本过滤已归档重复条目并生成待核查清单。

## Stage 2: Parallel Unbiased Verification
按条目并行派发隔离 Worker 对照原文核查核心论据、实验边界与潜在冲突。

## Stage 3: Synthesis & Outbox Staging
汇总核查结论：与当前 `BOARD.md` 在研判断构成实质反例或推进的条目晋升提醒；其余合成为周度简报草稿放入 Briefing Outbox。
```

- **发车前静态预检**：加载或修改 `workflows/<slug>.md` 时，先经 Selective 双解释器的 `StaticPlanAnalyzer` 校验权限闭包、阶段合法性与预算上界；
- **对话即工作流演化（Workflow Co-evolution）**：用户在日常对话中口头总结或修改做事习惯时，常驻 Bot 直接向 `Action Outbox` 提交对 `workflows/<slug>.md` 的新建/修订 Diff 提案，用户一键确认即成为持久在线的个人自动化例程。

### 4.3 Proactive Service：三级降噪漏斗、投机预备与双带宽跨端触达

```mermaid
flowchart LR
  SRC["WakeClock & Deterministic Sensors (FSEvents / ETag / Calendar Window)"]
  T0{"Tier 0: Zero-Token Hash / Watermark Diff"}
  DROP0["No Meaningful Change -> 0 Token Drop"]
  T1["Tier 1: Hydrogen Silent Triage & Speculative Prep (Pre-fetch + Verify + Stage Outbox Draft)"]
  T1_DEC{"Actionable & Above Signal Bar?"}
  DROP1["Noise -> Silent Log Only"]
  GOV{"Tier 2: Attention Governor (Urgency x Quiet Hours x Cooldown x Dismissal Rate)"}
  BRIEF["Briefing Inbox (Ambient Workbench Card / Daily Digest)"]
  PUSH["Active Push (macOS Notification / Lightweight Mobile-IM Quick-Decision Card <=100 words)"]

  SRC --> T0
  T0 -->|"Unchanged"| DROP0
  T0 -->|"Changed / Due"| T1
  T1 --> T1_DEC
  T1_DEC -->|"No"| DROP1
  T1_DEC -->|"Yes (Draft Ready)"| GOV
  GOV -->|"Ambient / Quiet Hours"| BRIEF
  GOV -->|"High Value & Timely"| PUSH
```

1. **投机预备先行（Speculative Preparation）**：主动服务的黄金准则是**「先在后台把活干到 80% 备进草稿箱，再决定要不要敲门」**——绝不发“检测到某处有变化，请问需要我看看吗？”这类把注意力负担甩回给人类的空洞通知。
2. **注意力治理与摩擦负反馈**：内置免打扰时段（Quiet Hours）、同主题冷却窗与主动预算上限；用户对主动简报/推送的每一次 `adopted / snoozed / dismissed` 均写入 `friction_events`，连续被 `dismissed` 的触发模式在内核层自动拉高阈值并在 `Dream` 中提示修剪对应例程。
3. **破壳常驻与双带宽触达**：
   - 桌面守护层补齐 `launchd` / `systemd --user` 常驻保活与活跃任务期 `caffeinate -i` 防闲置断流；
   - 触达层实行严格信道塑形：桌面三栏工作台承载全景证据链、`BOARD.md` 三路合并与 Diff 审阅；系统原生通知与可选外部轻量信道桥（如 Telegram / 邮件摘要 / 快捷指令安全网关）严格限制在百字结论 + `[批准执行 / 稍后看 / 驳回]` 拍板动作。

---

## 5. Post-Slice 5 垂直切片实施路线图（Slices 5.5 → 9）

每个切片继续严守「构建 + TS 7 类型检查 + 全量单测全绿、当期实现债清零、架构图与活性矩阵同步翻转」封板标准：

| 切片 | 核心交付范围 | 关键准出门禁 |
| --- | --- | --- |
| **Slice 5.5** *(✅ 已封板)* | **编译器与函数式传输筑基**：切换 `typescript@7.0.2` 原生并行编译器（`1.03s` 全仓检查）；引入官方 `effect@4.1.7` 验证 `CapabilityEnv` / `TaggedError` / `Scope` 挂起执行器与 Selective 双解释器；落地 OpenAI `/v1/responses` 持久化 WebSocket 热池与 Gemini 受管 Keep-Alive 连接复用（联动唤醒排空） | `44` 测试文件 / `347` 单测全绿；双引擎热连接复用、握手失败无损回退与合盖死连接排空验证通过 |
| **Slice 5.6** *(当前优先)* | **全栈 `Effect 4` 替换式清仓重构（「打扫干净屋子再接客」，零新业务特性，分 Batch A/B/C）**：① **Batch A（Layer 0–1）**：`@mas-chat/protocol` 唯一放行 `"effect"`，以 `Effect.Schema` + `JsonSchema` 统一工具/配置/边界唯一真源，物理 `git rm` `optics.ts`、`boundary.ts`、`tool-schema-gate.ts`、各包手写异常类与大段裸 JSON Schema 字面量；② **Batch B（Layer 2–3）**：双引擎流管道与 `TurnExecution` 迁入 `Effect`/`Stream`/`Scope`；③ **Batch C（Layer 4–5 + Gate 6）**：以 `PubSub`（`ReplayWindow`）+ `PartitionedSemaphore` 物理 `git rm` `keyed-mutex.ts` 与 `sse-sink.ts`，将 `BotSupervisor` + `WorkerPoolScheduler` 合流为单一 `AgentCell` 执行引擎，`apps/daemon` 唯一持有 `ManagedRuntime`，开启 `architecture-dag.test.ts` 第 6 道反双栈 AST 棘轮 | 全仓生产源码较 Slice 5.5 基线（`52,716` 行）**净减少 ≥ 2,000 行**；零新旧兼容包装层残留；6 道 AST 架构棘轮与全量等价行为测试 100% 全绿 |
| **Slice 6** | **Ring 1 近存受控算力舱（`@mas-chat/sandbox-compute`）**：在清仓后的 `Effect` + `Scope` 底座上托管 `node --permission` 与 Python PEP 578 / Seatbelt / `taskpolicy -b` 双底座、只读 `PtcHostBridge`、`workspaces/` 跨步目录与 `artifact:` 血缘导出，向模型暴露由 `Effect.Schema` 自动生成的母语级 `.d.ts` / `.pyi` SDK | 越界读写/联网拦截、非 `read_only` 跨桥调用编译期与运行期双拒绝、Gear 3 `Fiber.interrupt` 秒杀进程树零僵尸残留单测全绿 |
| **Slice 7** | **零轮询 `ContinuationTicket`、多轮挂起冷恢复与日志投影 `WakeClock`（Schema v5）**：在 `AgentCell` 上接通 Worker 多轮轨迹、`SUSPENDED -> READY` 冷恢复、`worker.resume` 与 `tail_continue` 尾续接；升级 Schema v5 落地 `continuation_tickets` / `gate_dependencies`（`all / quorum / race / state_edge` 微秒级因果唤醒）、主脑 `idle` 自治唤醒三道护栏及休眠感知 `schedules` 时钟投影 | 主脑 `idle` 态收到 Worker 交卷自动防抖唤醒续轮单测、`all / first_blocked` 零轮询汇合单测、Worker 阻塞冷恢复与合盖 `catch_up_once` 时钟单测全绿 |
| **Slice 8** | **三级可治理 Action 体系（`Action Outbox` + `ApprovalGate` + 首批个人只读连接器）**：激活第四档 `mutability: "approval_required"`、`outbox_items` 草稿箱与 `approval_tickets` 挂起续接闭环；在 `apps/web` 与 `apps/cli` 落地草稿 Diff 预览与拍板台（含可选 macOS Touch ID 带外确认），挂载 `local_vault_ro`（`vault:`）等个人语境只读连接器 | 顶层 `approval_required` 挂起释放 `Scope` 零阻塞、批准后幂等提交并因果唤醒原 `AgentCell`、拒绝写入 `friction_events` 及敏感路径黑名单拦截单测全绿 |
| **Slice 9** | **可演化 `workflows/` 例程引擎与三级 Proactive Service 闭环**：落地 `.chat-runtime-v2/workflows/*.md` 受管例程规范与基于 `effect/HKT` 的「静态拓扑预算预检 ⊕ 动态 `AgentCell` 执行」双解释器；打通 0-Token 水位传感器、`hydrogen` 静默分诊与投机预备、注意力预算治理器、Briefing Inbox 及桌面原生保活/多信道快拍桥 | 工作流静态权限/预算越界发车前拦截、对话生成工作流修订草稿、0-Token 无变化静默跳过及投机预备分流全链路集成测试全绿 |

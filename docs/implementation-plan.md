# Schema v5.0 垂直切片实施计划、破坏性清理清单与端口活性台账

> **关联架构基线**：[agent-event-architecture.md](./agent-event-architecture.md)（全 Agent 闭合事件代数与零胶水流管道规范）、[personal-agent-v5-design.md](./personal-agent-v5-design.md)（Schema v5.0 总纲）、[daemon-architecture-design.md](./daemon-architecture-design.md)（同心三环与安全隔离边界）、[architecture-diagrams.md](./architecture-diagrams.md)（包分层 DAG / 状态机 / 并发落盘时序与数据流图）、[agent-memory-design.md](./agent-memory-design.md) & [agent-memory-reference.md](./agent-memory-reference.md)（扁平四层记忆与 `BOARD.md` 规格）、[context-folding-design.md](./context-folding-design.md)（`180k` 冷热轨迹折叠）、[technical-route.md](./technical-route.md)（ADR 决策台账）。  
> **术语边界**：本计划及全仓代码中的 `Thread` 统一指**一条持久化的 Agent 会话与执行串**（`threads/<threadId>/turns.jsonl`），而非操作系统多线程（`worker_threads`）；`state.sqlite`（`@mas-chat/storage`）作为全系统唯一状态真源内核严格由 `daemon-core` 与 `apps/daemon` 独占持有，薄客户端 `apps/cli` 与 `apps/web` 不依赖 `@mas-chat/storage`。  
> **常规切片维护约定**：常规功能切片（Slice 6–9）封板前须满足构建、类型检查（`tsc`）与全量单测 + 属性测试全绿，且跨切片预留端口登记于 §2.2 活性矩阵并在目标切片封板时翻转为 `🟢 Live`。  
> **⚠️ Slice 5.7 专属最高准则（零迁就铁律 · 宁残缺勿胶水）**：Slice 5.7 是彻底清除历史架构包袱的外科重铸切片。执行期间**架构纯粹性绝对优先于外围功能完整度**：**显式允许最终外围非主干功能暂时残缺留白；绑定已删旧架构假设的存量测试直接物理删除或按新契约重写，严禁为了凑齐旧功能或让旧测试通过，编写任何兼容垫片（shim）、双向转换胶水、伪造默认字段或迁就陈旧代码实现的妥协逻辑；保留在仓内的测试集与 `pnpm test`（含 AST Gates 1–9）必须 100% 全绿退出。**

---

## 1. 全局进度矩阵

| 切片 | 核心交付范围 | 当前状态 | 验证基线 | 封板阻塞项 |
| --- | --- | --- | --- | --- |
| **Slice 1** | Runtime Infra 换代（8 态 `TurnStateMachine` / `TurnExecution` / `ToolPack` / Gear 1–4 抢占 / `<steer_update>` 折叠保真）与提示词体系切换 | 🟢 **已清债验收封板** | 29 files / 276 tests | 无 |
| **Slice 2** | `@mas-chat/memory`（四层单层扁平记忆沙箱、`kind: "rubric"`、全景题要检索、`BOARD.md` 小节级三路合并、`memory`/`board` `ToolPack`） | 🟢 **已清债验收封板** | 31 files / 285 tests | 无 |
| **Slice 3 & 3.5** | `@mas-chat/storage`、`@mas-chat/daemon-core` 与单真源透明工具中台（`.pyi`/`.d.ts` 桩编译 + `doc:`/`artifact:` 血缘闭包） | 🟢 **已清债验收封板** | 34 files / 300 tests | 无 |
| **Slice 4** | `apps/daemon`（`127.0.0.1` 单写者守护进程 + 多路复用 SSE + 休眠唤醒自愈）与薄客户端 `apps/cli` | 🟢 **已清债验收封板** | 37 files / 307 tests | 无 |
| **Slice 4.5** | 全仓构造性整固（Fix-by-Construction 七大支柱、深模块重聚与 3 道 CI 架构棘轮） | 🟢 **已清债验收封板** | Pillar 1–7 全绿 | 无 |
| **Slice 5** | `apps/web` 三栏常驻桌面工作台（同源零信任回环网关 + 纯 TS 单源 `WorkbenchStore` 投影 + 5 道 AST 架构棘轮，物理删除 `packages/application`） | 🟢 **已清债验收封板** | 40 files / 331 tests | 无 |
| **Slice 5.5** | 编译器与函数式传输筑基（`typescript@7.0.2` 原生并行检查链 + `effect@4.1.7` 微内核原语验证 + OpenAI `/v1/responses` WS 热池 & Gemini Keep-Alive 复用） | 🟢 **已清债验收封板** | 44 files / 347 tests | 无 |
| **Slice 5.6** | 全栈 `Effect 4` 外围替换清仓（`Effect.Schema` 单真源、物理删除 12 个已跟踪手搓/遗留文件［10 条核心退役路径入 Gate 6］、启用第 6 道反双栈 AST 棘轮） | 🟢 **已清债验收封板** | 50,463 prod LOC（净减 2,253 行，43 files / 344 tests，6-Gate 全绿） | 无 |
| **Slice 5.7** | **闭合全 Agent 事件架构（`5 命令 × SubscriptionRef × 4 事件`）、统一扁平 `Thread` 执行串、全栈 ADT、原生 `Stream/Channel`、`Schedule/TestClock`、零回调可观测性与大清洗** | 🟡 **进行中（Batch A 已封板，待推进 Batch B–C）** | 允许外围功能留白；删/重写旧测确保仓内 `pnpm test` 全绿；零兼容胶水切入 Schema v5 | 100% 物理清零 §3 全部 22 个旧代码/提示词/测试文件与内部遗骸，合龙 AST Gates 1–9 |
| **Slice 6** | `@mas-chat/sandbox-compute`（`Effect` `Scope` 托管 `node --permission` + 系统隔离 Python + 只读 `PtcHostBridge` & 无状态单步 `llm_map` + 母语级 SDK） | ⚪ **待启动** | 依赖 Slice 5.7 纯 `TurnChannel/Scope` 底座 | 合龙 `sandbox_artifact`、`workspaces/` 与 `SandboxCpu` `wchan` |
| **Slice 7** | 跨重启因果监听冷恢复、标准系统 `Thread` 形态 `Dream` 巩固闭环、休眠感知 `WakeClock`（`Schedule.cron` + `schedules`）与自治唤醒 | ⚪ **待启动** | 依赖 Slice 5.7 `SubscriptionRef` & `thread_watches` | 闭合跨重启条件唤醒、`Dream` 执行串与合盖错峰补跑 |
| **Slice 8** | 三级可治理 Action 体系（`Action Outbox` 草稿箱 + 第四档 `approval_required` `ToolOutcome.Deferred` 审批单 + `local_vault_ro` 只读连接器） | ⚪ **待启动** | — | 合龙审批票据流与个人真实语境连接器 |
| **Slice 9** | 可演化 `workflows/*.md` 例程引擎（Selective 静态图预检 ⊕ 动态执行）与三级降噪 Proactive Service 闭环 | ⚪ **待启动** | — | 合龙 `TriggerSourceAdapter`、草稿预备与注意力自适应分流 |

---

## 2. 已封板摘要与跨切片端口活性矩阵

### 2.1 Slices 1–5.6 已封板基线
- 完成双原生流式引擎、8 态单轮状态机、四层扁平记忆、`BOARD.md` 三路合并、`127.0.0.1` 零信任守护进程、薄 CLI、三栏 Web 工作台、`typescript@7.0.2` 编译链、双端长连接池、`Effect.Schema` SSOT 与 `PubSub` 滑动重放窗。
- Slice 5.7 在不加新外部依赖的前提下，遵循**「宁可边缘外围功能暂时留白，绝不写一行迁就陈旧实现的代码；旧测直接物理删除或按新契约重写」**铁律，将 `Worker/Job` 第二物种、`DreamRunner` 第三物种、旁路摘要 `title.ts / turn.digest`、第二套 SQLite `memory-index-db.ts`、薄客户端对 `@mas-chat/storage` 的残留依赖、`signals / subscriptions / epochs` 多表胶水与 `# Following` 历史拆分一次性连根拔除。

### 2.2 跨切片协议字段与端口活性矩阵（Field Liveness & Wiring Matrix）

| 协议字段 / 端口槽位 | 定义位置 | 生产写入方（Producer） | 消费读取方（Consumer） | 当前状态与合龙切片 |
| --- | --- | --- | --- | --- |
| `CellState` / `ThreadCommand` (5，含 `Submit.rollover?`) / `ToolOutcome` (2) / `WorkspaceEvent` (4) / `WaitChannel` (`wchan`) | `protocol/src/` | `Data.TaggedEnum` + `Effect.Schema` + `Match.tagsExhaustive` | Layer 2–5 全栈直通（零中间重包装） | 🟡 **Target → Slice 5.7 Batch A–C 落地（AST Gates 7 & 9 守卫）** |
| `TurnChannel` + `YieldGateSignal` + `runScopedCellBurst` | `protocol/src/`（自 `daemon-core/src/effect-kernel.ts` 下沉至 Layer 0，删除旧 `CellGateSpec`） | 双引擎薄 `ProviderFrame` 流适配器（无损保留原生结构）+ 本地工具执行器 | `AgentCell` 按需活化循环与 `inflight.json` 5 个里程碑刷盘 | 🟡 **Target → Slice 5.7 Batch A–B 合龙（物理删除 `TurnEventChannel` / `forEachStream` / `driveBotTurnStream`）** |
| `Schedule` + `Clock` / `TestClock` | `protocol` / `storage` / `loopback` / `runtime-*` / `daemon-core` | 官方 `effect/Schedule` & `Clock` | 退避重试、探活、空闲回收、锁心跳、`fs.watch` 防抖与毫秒级单测 | 🟡 **Target → Slice 5.7 Batch A–B 落地（AST Gate 8 守卫）** |
| `FiberMap<ThreadId>` + `SubscriptionRef<CellState>` + 活跃局部内存 `Queue` / `thread_watches` | `daemon-core/src/` & `storage/src/` | CQRS 命令入口与子执行串状态变迁 | 按需活化 Virtual Actor（空闲 0 Fiber / 0 Queue）与水平触发 `All / Quorum / FirstSuspended` 汇合 | 🟡 **Target → Slice 5.7 Batch B 落地** |
| 零回调封轮派生切面（`JournalCommitSink` + `Tracer` + `Metric`） | `daemon-core/src/` & `storage/src/` | `turns.jsonl` 追加与人类纠偏动作 | 同事务更新 `usage_ledger` / `turns_fts` / `entity_edges` / 极简 `friction_events` | 🟡 **Target → Slice 5.7 Batch B 落地（AST Gate 9 禁 `*Store` `onXxx` 回调）** |
| 多物种、信号订阅、旁路摘要、双 SQLite 与旧拆分遗骸（详见 §3） | 全仓 22 个旧代码/提示词/测试文件及存留模块内部 | Slice 1–5 历史实现 | — | 🔴 **Scheduled Deletion → Slice 5.7 Batch A–C 100% 物理删除** |
| `EntityRef`（`mem:` / `board#` / `archive:` / `thread:` / `turn:` / `doc:` / `artifact:`）与 `DEFAULT_INLINE_CHAR_BUDGET = 2_400` | `protocol/src/entities.ts` | `MemoryStore` / `BoardStore` / `AgentCell` / `web-tools` | `createRecallToolPack`、封轮引用边提取与 Web 抽屉（移除 `job:` / `epoch:` / `group:`，统一 `2,400` 字符预算） | 🟢 **Live → Slice 5.7 Batch A 收敛命名空间与预算** |
| `ToolCapabilityScope`: `"sandbox_artifact"` & 无状态单步 `llm_map` | `protocol` & `packages/sandbox-compute` | `@mas-chat/sandbox-compute`（Node Permission + 隔离 Python + `PtcHostBridge`） | Slice 6 近存计算、`SandboxCpu` `wchan` 与批量浅层语义过滤 | 🟡 **Reserved → Slice 6 合龙** |
| `WakeClock` (`schedules`)、`Action Outbox` (`outbox_items`)、`ApprovalGate` (`approval_tickets`)、`vault:` & `workflows/*.md` | `storage` / `daemon-core` / `apps/*` | Slice 7–9 日程投影、草稿箱、带外审批与 Selective 双解释器 | `ResolveCall` 恢复流、Web/CLI/Touch ID 拍板与主动降噪漏斗 | 🟡 **Reserved → Slice 7–9 合龙** |

---

## 3. Slice 5.7 破坏性清理清单（Clean-Slate Purge Manifest）

> **执行红线（反迁就原则）**：
> 1. 下表列出的 **22 个源码/提示词/测试文件（`6,230` 行）** 必须经 `git rm` 物理删除并写入 `architecture-dag.test.ts` 禁止复活列表；列出的 SQLite 表、磁盘目录、日志类型、HTTP 路由、CLI 子命令与内部遗留符号必须在全仓 `rg` 扫描下彻底归零。
> 2. **允许边缘功能留白、删/重写旧测，严禁迁就旧实现**：凡旧外围功能（如旧版 `Dream` 独立执行流、旧版 CLI/Web 次要面板或统计分支）与旧测试阻碍清理或尚未重铸时，直接砍掉旧入口并物理删除或重写旧测试，**严禁保留任何兼容转换层、过时重载、伪造字段或双轨分支**；保留在仓内的测试与 AST Gates 1–9 必须全绿。

### 3.1 整文件物理删除清单（`git rm`，共 22 个源码/提示词/测试文件：`6,230` 行）

| 所属层级 / 目录 | 待物理删除文件路径 | 当前行数 | 删除原因与新架构归宿 |
| --- | --- | ---: | --- |
| **Layer 1 (`@mas-chat/memory`)** | `packages/memory/src/memory-index-db.ts` | 369 | 废除 `memory/` 内第二套 SQLite 库（`memory-index.sqlite`）与静态 `#openInstances`；改用 `(mtimeMs, size)` 指纹纯内存 Markdown 解析缓存 |
| **Layer 1 (`@mas-chat/storage`)** | `packages/storage/src/migrate-v3-to-v4.ts` | 491 | 零历史旧库包袱，直接初始化干净的 Schema v5 `format.json` |
| **Layer 1 (`@mas-chat/storage`)** | `packages/storage/src/metadata.ts` | 91 | 旧单会话 `metadata.json` 读写器；`Thread` 元数据统一归口 `state.sqlite` `threads` 表 |
| **Layer 1 (`@mas-chat/storage`)** | `packages/storage/src/repos/bots-epochs-repo.ts` | 419 | 废除 `bots + epochs` 双表拆分，由单一扁平 `repos/threads-repo.ts` 替代 |
| **Layer 1 (`@mas-chat/storage`)** | `packages/storage/src/repos/jobs-repo.ts` | 552 | 废除独立 `jobs` 第二物种表，Subagent 统一作为 `parent_thread_id IS NOT NULL` 行存入 `threads` |
| **Layer 1 (`@mas-chat/storage`)** | `packages/storage/src/repos/signals-subscriptions-repo.ts` | 344 | 整块砍除 `signals` 待晋升表与 `subscriptions` M:N 路由表；不建队列表，仅留跨重启汇合边 `thread_watches` |
| **Layer 2 (`@mas-chat/runtime-openai`)** | `packages/runtime-openai/src/title.ts` | 56 | 废除旁路 LLM `turn.digest` 摘要器与单会话自动标题生成器 |
| **Layer 2 (`@mas-chat/runtime-gemini`)** | `packages/runtime-gemini/src/title.ts` | 133 | 废除旁路 LLM `turn.digest` 摘要器与单会话自动标题生成器 |
| **Layer 4 (`@mas-chat/daemon-core`)** | `packages/daemon-core/src/trigger-bus.ts` | 586 | 砍除 `SubscriptionRouter`、`TriggerBatcher` 及旧 7 类 `KernelStreamEvent`；换为纯内存 `PubSub<WorkspaceEvent>` |
| **Layer 4 (`@mas-chat/daemon-core`)** | `packages/daemon-core/src/worker-tool.ts` | 342 | 废除 `JobBrief` 式 `worker` 工具；换为 `thread-tools.ts`（模型侧暴露 `subagent`、`ask_parent`、`await_threads`） |
| **Layer 4 (`@mas-chat/daemon-core`)** | `packages/daemon-core/src/dream-runner.ts` | 641 | 废除 `actor: "dream"` 第三执行物种、`dream.lock` 与重复 5 工具包；降维为薄快照/简报纯函数 + 标准系统 `Thread` |
| **Layer 4 (`@mas-chat/daemon-core`)** | `packages/daemon-core/src/watchdog.ts` | 384 | 废除外部可变 `LoopState` 反向回调看门狗与双物种孤儿对账器；循环守卫内聚进 `TurnChannel`，启动对账并入 `AgentCell` |
| **Prompts** | `prompts/worker-executor.md` | 18 | 废除廉价盲跑 Worker 提示词；换为强模型隔离调查/复核提示词 `prompts/subagent.md` |
| **Layer 5 (`@mas-chat/daemon`)** | `apps/daemon/src/routes/bot-routes.ts` | 312 | 废除流式 `POST /say`、`/review`、`/signals`、`/rollover` 等旧端点；换为纯 CQRS `routes/thread-routes.ts` |
| **Layer 5 (`@mas-chat/daemon`)** | `apps/daemon/src/routes/job-routes.ts` | 238 | 废除 `/api/jobs*` 全套双轨端点 |
| **Layer 5 (`@mas-chat/daemon`)** | `apps/daemon/src/turn-projection.ts` | 32 | 删除无实质逻辑的 32 行透传重导出包装壳 |
| **Layer 5 (`@mas-chat/daemon`)** | `apps/daemon/src/api-smoke.ts` | 159 | 移除混入守护进程生产 `src/` 的早期独立实网冒烟脚本（同步移除根 `package.json` `smoke:*` 脚本） |
| **Layer 5 (`@mas-chat/daemon`)** | `apps/daemon/src/gemini-smoke.ts` | 279 | 移除混入守护进程生产 `src/` 的早期独立实网冒烟脚本 |
| **Layer 5 (`@mas-chat/cli`)** | `apps/cli/src/commands/bot-cmd.ts` | 362 | 废除旧 `bot` / `review` / `signals` CLI 分支；合并至统一 `commands/thread-cmd.ts` |
| **Layer 5 (`@mas-chat/cli`)** | `apps/cli/src/commands/job-cmd.ts` | 205 | 废除 `job spawn/list/show/steer/cancel` 独立命令族 |
| **Layer 5 (`@mas-chat/web`)** | `apps/web/src/turn-envelope.ts` | 7 | 废除客户端 `<neutral_review_packet>` / `<trigger_batch>` / `<prior_epoch_cushion>` 解析重导出 |
| **Layer 5 (`@mas-chat/web`)** | `apps/web/src/turn-envelope.test.ts` | 210 | 随旧客户端信封解析胶水一并物理删除 |

### 3.2 SQLite 表、日志记录与磁盘目录清理清单

| 类别 | 物理移除项 | 替代结构（Schema v5） |
| --- | --- | --- |
| **SQLite 表（删除 6 张表 + 删除第 2 个 SQLite 库，零新增队列/事件表）** | `state.sqlite` 中的 `bots`、`epochs`、`epoch_turns`、`jobs`、`signals`、`subscriptions`；以及 `memory/.dream/memory-index.sqlite*` | 全仓唯一内核库 `state.sqlite`（仅服务端守护进程与内核独占）线程调度仅留 **`threads` + `thread_watches` 两张表**（不建 `workspace_events_ring`，不建 `mailbox_messages`）；`memory/` 保持 100% 纯 Markdown 零二进制库污染 |
| **SQLite 字段瘦身** | `turns_fts_meta(owner_kind, owner_id, bot_id)`、`usage_ledger(role="bot"\|"worker"\|"dream"\|"sidecar", owner_id)` | 统一简化为 `thread_id`（消除四物种分账枚举） |
| **`turns.jsonl` 记录种类净化** | `SessionTitledRecord` (`kind: "session.titled"`)、`TurnDigestRecord` (`kind: "turn.digest"`)、`SessionForkMetadata` | `turns.jsonl` 严格只剩 **`session.created` 与 `turn.committed`** 两类确定性记录，零事后追加竞态、零隐藏旁路 LLM 调用 |
| **磁盘目录树压平与清理** | `.chat-runtime-v2/bots/<botId>/epochs/<epochId>/`、`.chat-runtime-v2/jobs/<jobId>/{turns.jsonl, deliverable.json}`、`memory/.dream/{dream.lock, state.json, ledger.jsonl, runs/}` | 统一扁平路径 `.chat-runtime-v2/threads/<threadId>/{turns.jsonl, inflight.json}`（`Dream` 游标入 `state.sqlite`，轨迹入标准 `threads/`） |

### 3.3 存留文件内部胶水、协议类型与端点切除清单

| 所在模块 | 待切除的内部符号 / 端点 / 逻辑 | 替代方案 |
| --- | --- | --- |
| `packages/config/src/{index,prompt-file}.ts`、`.env.example` & `prompts/personal-agent.md` | `# Following` 解析分支与 `sessionFollowingInstruction` 全链路透传；`OPENAI_TITLE_MODEL` / `GEMINI_TITLE_MODEL`（`titleModel`）；`readWorkerPrompt` / `dailyWorkerBudgetUsd` / `workerMaxToolRounds` / `maxConcurrentWorkers` 旧命名；嵌套在各家 `ConnectionConfig` 下的双份 `OPENAI_LOCAL_WEB_*` / `GEMINI_LOCAL_WEB_*` | 提示词文件除 YAML `version` 头外即为单一 `developerPrompt`；同步净化 `.env.example` 移除旁路摘要模型与旧 `worker-executor.md` 说明；本地 Web 工具配置提至工作区顶层（共享单一 `SnapshotStore`）；守护进程子执行串护栏统一按 `subagent` 命名 |
| `packages/protocol/src/{folding,types,utils,session-inspector,turn-envelope,entities,tool-host,architecture-dag.test}.ts` | `TURN_DIGEST_INSTRUCTIONS`、`TurnDigestPromptSlice`、`shouldPrewarmTurnDigest`、`SidecarGeneratedText`、`SessionTitledRecord`、`TurnDigestRecord`、`SessionForkMetadata`、`sidecars` 计费分桶；`buildSessionInstructions`；`TurnEventChannel`、`forEachStream`、`sleepWithSignal`、`TurnRunStore`（旧运行时直持持久化接口）与可变布尔位；`encodeTriggerBatchXml`、`encodeScopeEventXml`、`encodeNeutralReviewPacket`、`parseNeutralReviewBlock`、`encodePriorEpochCushionXml`；`job:` / `epoch:` / `group:` 引用前缀及旧 `1_200` 默认内联预算；`ToolActorKind = "bot" \| "worker" \| "dream"` 与 `"worker_control"`；`architecture-dag.test.ts` 中硬编码的 `"apps/web/src/turn-envelope.ts"` 与 `"worker_spawn"` | 将 `YieldGateSignal({ callId, reason })`、`runScopedCellBurst`、`SafeIdSchema`（`assertSafeId`）及纯展示 DTO（`ThreadSummarySnapshot`、`BoardSnapshotDto`、`UsageSummaryDto`）统一下沉至 `@mas-chat/protocol`；纯函数 `TurnChannel` + `Schedule/Clock`；冷轮折叠 100% 依赖 0-Token 机械工具桩 + `foldHint` + 按需 `recall`；仅保留极简 `<board_delta>` 与按需 `<live_state>`；统一 `thread:<id>` 与 `DEFAULT_INLINE_CHAR_BUDGET = 2_400`；Gate 1 锁死仅 `daemon-core` 与 `apps/daemon` 允许依赖 `@mas-chat/storage`（含 `devDependencies`） |
| `packages/storage/src/{run-journal-store,sqlite-kernel-db,state-store,repos/graph-friction-repo}.ts` | `registerEphemeralRun`（`kind: "ephemeral"` 临时运行后门）、`setTurnDigest`、`setSessionTitle`；`ensureColumnIfMissing` 旧表补列补丁；`markFrictionEventsConsumed` 双顺序参数兼容重载；`getRecallHitCounts`（随在线 `recall_hit` 移除）；`RunJournalStore.onTurnCommitted` 与 `SqliteKernelDb.onOpen` 构造回调 | 干净的一次性 `V5_SCHEMA_DDL`、扁平 `threads/<id>/turns.jsonl` 单一持久化路径、无 `onXxx` 回调的纯粹仓储构造（配合 `MemoryStore.onRecallHit` / `BoardStore.onMutation` 一并移除，满足 AST Gate 9） |
| `packages/backends/src/index.ts` & `package.json` | 越权构造并持有 `BackendRunStore` (`TurnRunStore`)、`MemoryStore` / `BoardStore`、`createToolHostForRole` / `describeToolCatalogForRole` / `compileSdkStubsForRole`、按厂商拆分的 `webPacks`、`generateTurnDigest` / `openaiDigest` / `geminiDigest`、`inspectOpenAIModels`，以及 `package.json` `devDependencies` 中的 `@mas-chat/storage` | Layer 3 `@mas-chat/backends` 退回 ~100 行纯粹的无存储 `SessionBinding -> ProviderAdapter` 传输实例缓存与连接重置表（零 `storage / web-tools / memory` 依赖）；`ToolHost` 按 `ThreadMountPolicy` 组装完全收归 Layer 4 `daemon-core` |
| `packages/runtime-{openai,gemini}/{src/*,package.json}` & `loopback/src/*` & `storage/src/file-lock.ts` | 双端构造函数持有的 `TurnRunStore`、各自维护的工具批次循环、`steerQueue` 排空胶水、双端 `package.json` `devDependencies` 中的 `@mas-chat/storage`，以及全部裸 `setTimeout` / `setInterval` 定时器 | 纯无状态薄 `ProviderFrame` 流适配器（零 `TurnRunStore`、零 `@mas-chat/storage` 测试依赖，`StepCompleted` 无损保留各后端原生 `NativeItem[]` 与独立游标）+ `Effect` `Schedule` + `Clock`（受 AST Gate 8 强锁） |
| `packages/daemon-core/src/{agent-cell,effect-kernel,daemon-tool-specs,kernel,live-state}.ts` | `effect-kernel.ts` 中的旧 `CellGateSpec`（`race / state_edge`）、`CapWorkerControl` / `BotCapabilityEnv` / `WorkerCapabilityEnv`；`daemon-tool-specs.ts` 中的旧 `worker` 存根规约；`agent-cell.ts` 下半部整套 Worker 调度、`sayNeutralReview`、`BLOCKED_MARKER_RE`、`deliverable.json`、`#maybePrewarmEpochDigestEffect`、`tryDeliverPendingTriggersMidTurn`、跨目录 `rolloverEpoch`、内联记账与全部 Store `onXxx` 回调；`live-state.ts` 每轮无差别注入全量兄弟 `<bots>` 列表 | `CapSubagentControl("subagent_control")` / `RootCapabilityEnv` / `SubagentCapabilityEnv`；`DaemonKernel` 提供统一受管白板/记忆写方法（原子写盘 → 登记 `(mtimeMs, size)` 自写指纹防 `fs.watch` 重发 → 发射 `WorkspaceResourceChanged`）；`FiberMap<ThreadId>` 按需活化单循环 + 活跃期局部内存 `Queue<ThreadCommand>` + `subagent` / `ask_parent` / `await_threads` + `YieldGateSignal` / `ResolveCall` + `SubscriptionRef<CellState>`；当前 `Thread` 无在途后台 Subagent 时 `<live_state>` **0 字节零注入** |
| `apps/daemon`（含 `routes/{board-memory,inspect}-routes.ts` & `package.json`）、`apps/cli`（含 `package.json`）、`apps/web`（含 `package.json`） & 根 `package.json` | `driveBotTurnStream`、`/api/bots/*`、`/api/jobs/*`、`/api/signals/*`、0 调用的 `GET /api/tools/catalog`、手动 `POST /api/reconcile`、`inspect-routes.ts` 旧物种分支、`board-memory-routes.ts` 绕过内核裸调 `boardStore/memoryStore`、调用旧全量 `buildLiveStateXml` 及调用已删 `dreamRunner` 的 `POST /api/dream`；`apps/daemon/package.json` 中冗余的 `@mas-chat/memory` 依赖与 `@mas-chat/runtime-*` `devDependencies`；CLI `migrate` / `daemon reconcile` / 旧 `dream` 与旧 `events` 参数；Web `POST /api/workbench/migrate` + 迁移横幅、双流读取器、旧 Job 面板与旧 Dream 按钮；`apps/cli` 与 `apps/web` `package.json` 中的 `@mas-chat/storage` 依赖；根 `package.json` `smoke:*` | 纯 CQRS `POST /api/threads/:id/commands` (`202 Accepted`，含 `Submit.rollover?`) + 唯一纯内存 `GET /api/events` `WorkspaceEvent` 流；白板/记忆路由经 `DaemonKernel` 受管方法写盘并发事件，`Dream` 入口在 Slice 5.7 直接裁剪或返回显式 `501`（留待 Slice 7 系统 `Thread` 重接）；`cli/web` 100% 卸除 `@mas-chat/storage` 依赖，直接复用 `@mas-chat/protocol` 的 `SafeIdSchema` 与纯展示 DTO |

---

## 4. 待实施垂直切片与准出门禁（Slices 5.7 → 9）

### Slice 5.7 — 闭合事件架构、统一扁平 `Thread` 执行串、全栈 ADT、`Stream/Channel`、`Schedule/TestClock`、零回调可观测性与大清洗

> **Slice 5.7 施工铁律（必须严格执行）**：
> - **宁缺毋滥，严禁迁就旧代码**：允许最终外围非主干功能（如 `Dream` 新执行串编排细节、次要 CLI/Web 检视子面板等）暂时残缺留白；绑定旧双物种/旧路由/旧回调假设的存量测试直接物理删除或按新契约重写，**绝对禁止为了保住旧功能或凑绿旧测试而保留旧接口、写新旧转换垫片、塞伪造字段或留双轨分支**。
> - **唯一硬门槛**：§3 清单中的 22 个旧源码/提示词/测试文件与全部内部陈旧遗骸 100% 物理清零，新落地的核心模块与保留在仓内的测试集通过 `tsc`、`pnpm test` 及 **AST Gates 1–9** 静态架构门禁。

- [x] **Batch A（Layer 0 & Layer 2：闭合协议 ADT、纯函数 `TurnChannel`、Layer 2 零存储解耦与 `Schedule / TestClock` 接管）**：
  - `git rm` 双端 `title.ts`；在 `@mas-chat/config`、`.env.example` 与 `@mas-chat/protocol` 彻底切除 `# Following / sessionFollowingInstruction`、`TURN_DIGEST_INSTRUCTIONS / turn.digest / session.titled / SessionForkMetadata / titleModel`、旧 XML 信封编解码器及 `bot | worker | dream` 硬编码物种枚举，将本地 Web 工具配置提至工作区顶层；
  - 落地 [agent-event-architecture.md](./agent-event-architecture.md) §3 闭合代数：`CellState`、`WaitChannel` (`wchan`)、`RetiredWork`、`SuspendReason`、`ThreadGateSpec`、`ThreadCommand`（5 变体，含 `Submit.rollover?: boolean`）、`ToolOutcome`（`Immediate | Deferred`）、`WorkspaceEvent`（4 变体），以及供全栈复用的 `SafeIdSchema`（`assertSafeId`）与纯展示 DTO（`ThreadSummarySnapshot`、`BoardSnapshotDto`、`UsageSummaryDto`）；将 `YieldGateSignal({ callId, reason })` 与 `runScopedCellBurst` 下沉至 `@mas-chat/protocol`；收敛 `EntityRef` 至 `thread:<id>` 并将 `DEFAULT_INLINE_CHAR_BUDGET` 统一调至 `2_400`；
  - 将单轮流归约、只读工具并发批处理、`identicalCallStreak >= 3` 连续重复工具调用守卫、`<steer_update>` 排空、`ToolOutcome.Deferred -> YieldGateSignal` 短路挂起与 `inflight.json` 里程碑收口为纯函数 `TurnChannel`；将 `@mas-chat/runtime-openai` 与 `@mas-chat/runtime-gemini` 瘦身为**完全不持有 `TurnRunStore`** 的无状态薄 `ProviderFrame` 流适配器，并同步从双端 `package.json` `devDependencies` 移除 `@mas-chat/storage`（确保 Batch A 单测完全独立于 `StateStore`）；切除 `TurnEventChannel`、`forEachStream` 与 `sleepWithSignal`；
  - 将重连退避、探活、代理排空、WS 空闲回收与文件锁心跳全量切换至 `Effect` `Schedule` + `Clock`，上线 **AST Gate 7**（核心状态与协议模块强制 `Match.tagsExhaustive`）与 **AST Gate 8**（服务端零裸 `setTimeout / setInterval`）。
- [ ] **Batch B（Layer 1, Layer 3 & Layer 4：Schema v5 扁平存储、纯无存储 `backends`、Virtual Actor `AgentCell` 与零回调可观测性 `Layer`）**：
  - `git rm` `memory-index-db.ts`（改为 `(mtimeMs, size)` 纯内存解析缓存）及存储层 5 个旧文件（`migrate-v3-to-v4.ts`、`metadata.ts`、`bots-epochs-repo.ts`、`jobs-repo.ts`、`signals-subscriptions-repo.ts`）；切换至干净的 Schema v5 `state.sqlite`（全系统唯一内核库，线程调度仅留 `threads` + `thread_watches` 两张表，零新增队列/事件表）与扁平 `threads/<threadId>/turns.jsonl`；切除 `registerEphemeralRun`、`setTurnDigest`、`setSessionTitle`、`SqliteKernelDb.onOpen` 及全部 `*Store` `onXxx` 回调；
  - 将 `@mas-chat/backends` 净身为 ~100 行纯无存储双厂商传输注册表（移除 `TurnRunStore / MemoryStore / BoardStore / ToolHost / webPacks / generateTurnDigest / inspectOpenAIModels`，并从 `backends/package.json` `devDependencies` 移除 `@mas-chat/storage`），`ToolHost` 按 `ThreadMountPolicy`（`RootCapabilityEnv` / `SubagentCapabilityEnv` / `CapSubagentControl`）装配收归 `daemon-core`；
  - `git rm` `trigger-bus.ts`、`worker-tool.ts`、`dream-runner.ts`、`watchdog.ts`、`prompts/worker-executor.md`（新建 `prompts/subagent.md` 与暴露 `subagent / ask_parent / await_threads` 的 `thread-tools.ts`，同步更新 `daemon-tool-specs.ts` 并移除 `effect-kernel.ts` 旧 `CellGateSpec`）；在 `DaemonKernel` 收口受管白板/记忆写方法（原子写盘 → 登记自写指纹防 `fs.watch` 双发 → 发射 `WorkspaceResourceChanged`）；落地封轮单事务派生切面（`JournalCommitSink` + `Effect.withSpan` + `Metric` + 受管文件 `fs.watch` 防抖流）、无在途 Subagent 时 0 字节的 `<live_state>`、以及 `FiberMap<ThreadId>` + `SubscriptionRef<CellState>` 驱动的精简 `agent-cell.ts`；上线 **AST Gate 9**（锁死零 `*Store` 回调、唯一 4 类 `WorkspaceEvent` 与全部 22 个已删文件防复活名单）。
- [ ] **Batch C（Layer 5 纯 CQRS 端应用切换、全仓收敛 `@mas-chat/storage` 依赖边界与新底座契约验证）**：
  - `apps/daemon` 执行 `git rm` `bot-routes.ts`、`job-routes.ts`、`turn-projection.ts`、`api-smoke.ts`、`gemini-smoke.ts`（同步清理根 `package.json` `smoke:*` 脚本及 `apps/daemon/package.json` 中的 `@mas-chat/memory` 与 `@mas-chat/runtime-*` 依赖），切除 `driveBotTurnStream`、`/api/tools/catalog` 与手动 `/api/reconcile`；`board-memory-routes.ts` 改为调用 `DaemonKernel` 受管写方法（移除旧全量 `buildLiveStateXml`，`POST /api/dream` 直接裁剪或返回显式 `501` 留待 Slice 7），`inspect-routes.ts` 面向单一 `Thread` 重构：上线纯 CQRS `POST /api/threads/:id/commands`（`202 Accepted`）与唯一纯内存 `GET /api/events` SSE 流；
  - `apps/cli` 执行 `git rm` `bot-cmd.ts`、`job-cmd.ts`（清理 `daemon-cmd.ts` 中的 `migrate` / `reconcile`、`board-memory-cmd.ts` 旧 `dream` 与 `query-cmd.ts` 旧过滤参数），切换至统一 `commands/thread-cmd.ts`（含 `Submit.rollover` 与人工 `rewind`）；`apps/web` 执行 `git rm` `turn-envelope.ts`、`turn-envelope.test.ts` 并移除 `/api/workbench/migrate` 迁移桥与横幅、双流 `/say & /review` 读取器、盲审弹窗、信号晋升卡片、旧 Job 面板与旧 Dream 触发器，从 `apps/cli/package.json` 与 `apps/web/package.json` 彻底移除 `@mas-chat/storage` 依赖（直接消费 `@mas-chat/protocol` 的 `SafeIdSchema` 与展示 DTO，并在 `architecture-dag.test.ts` Gate 1 锁死全仓仅 `daemon-core` 与 `apps/daemon` 允许依赖 `@mas-chat/storage`），切至基于 4 类 `WorkspaceEvent` 的单源 `WorkbenchStore` 与统一 `Thread` 工作台（未重铸的边缘视图允许裁剪留白，严禁写兼容旧 DTO 的垫片）；
  - 基于 `effect/Arbitrary` 为新核心纯代数建立属性测试（`(CellState, ThreadCommand)` & `TurnChannel` 状态与资源归零律、流断点重放幂等律、`180k` 零旁路折叠保真幂等律、`BOARD.md` 三路合并代数律）；物理清理绑定已删旧架构的陈旧测试，确保仓内 `pnpm test` 与 9 道 AST 门禁 100% 全绿。

### Slice 6 — `@mas-chat/sandbox-compute` Ring 1 近存受控算力舱与母语级只读 `PtcHostBridge`
- [ ] 新建零厂商 SDK 依赖包 `packages/sandbox-compute`（Layer 1），挂载至 `ToolCapabilityScope = "sandbox_artifact"`，复用 `Effect.acquireRelease`（`Scope`）托管子进程并实时采样更新 `WaitChannel.SandboxCpu(pid, utimeMs)`。
- [ ] 落地双原生零外网执行器（Node.js 24 `node --permission` + 系统隔离 Python PEP 578 / `sandbox-exec` / `taskpolicy -b`）。
- [ ] 落地宿主侧 `PtcHostBridge`（编译期 `PtcReadOnlyCapabilityEnv` + `Effect.Schema` 只读门禁、受总配额钳制的无状态单步语义算子 `llm_map`、母语级 `.d.ts` / `.pyi` SDK），合龙 `workspaces/<threadId>/` 与 `artifacts/<threadId>/`。

### Slice 7 — 跨重启因果监听冷恢复、系统 `Dream` 执行串闭环、休眠感知 `WakeClock` 与自治唤醒
- [ ] 打通 `state.sqlite` `thread_watches` 跨重启冷恢复、基于标准系统 `Thread` 的 `Dream` 记忆巩固闭环，以及 `autoHop < 3` 自治防自激端到端验证。
- [ ] 落地基于 `Schedule.cron` 的 `schedules` 世界时间日程（联动 `SleepWakeMonitor` 实施 `catch_up_once | skip_if_stale | fire_immediately` 错峰自愈，触发时向目标执行串投递标准 `Submit` 或超时 `ResolveCall`）。

### Slice 8 — 三级可治理 Action 体系（`Action Outbox` + `ApprovalGate` + 首批个人只读连接器）
- [ ] 落地 `outbox_items`（免批可逆行动草稿箱与 `preview / diff`）与第四档 `mutability: "approval_required"`（顶层调用返回 `ToolOutcome.Deferred(AwaitingApproval)` 释放 `Scope` 落盘审批单，Web/CLI/Touch ID 拍板后以固定无 Shell 参数执行并投递 `ResolveCall` 恢复执行串）。
- [ ] 挂载 `local_vault_ro`（`vault:` Spotlight / `textutil` / Vision OCR / 只读 SQLite）等个人真实语境只读连接器。

### Slice 9 — 可演化 `workflows/` 例程引擎、Selective 双解释器与三级 Proactive Service 闭环
- [ ] 落地 `.chat-runtime-v2/workflows/*.md` 受管例程规范与基于 `effect/HKT` 的双解释器（发车前 `StaticPlanAnalyzer` 0-Token 提取拓扑/权限/预算上界 ⊕ 运行期 `LiveKernelInterpreter` 编排 `Thread`），支持对话向 `Action Outbox` 提交工作流 Diff 提案。
- [ ] 落地具体 `TriggerSourceAdapter`（外部受权目录 `FSEvents`、网页 `ETag`、日程窗口）与三级主动漏斗（0-Token 水位比对 → 后台静默草稿预备 → 注意力治理分流与冷却/驳回率自适应收敛）。

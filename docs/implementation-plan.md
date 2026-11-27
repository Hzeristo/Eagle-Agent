# Schema v4.1 五阶段垂直切片实施计划与进度台账

> **关联架构基线**：`docs/architecture-diagrams.md`（包分层 DAG / 状态机 / 并发落盘时序与数据流图）、`docs/daemon-architecture-design.md`（内核与双引擎 Runtime 规格）、`docs/agent-memory-design.md`（单层扁平记忆与 `BOARD.md` 规格）、`docs/agent-memory-reference.md`（2026 实证消融约束）、`docs/technical-route.md`（架构演进路由）。  
> **维护约定**：每个垂直切片（Slice）在正式提交封板前，必须同时满足：① `pnpm build && pnpm typecheck && pnpm test` 全绿；② 本切片名下的**实现期技术债（Implementation Tech Debt）清零**；③ 属于后续切片的过渡接缝显式登记至跨切片回收表，严禁混淆“写脏了的本轮实现”与“按阶段演进的架构接缝”。

---

## 1. 全局进度矩阵

| 切片 | 核心交付范围 | 当前状态 | 验证基线 | 封板阻塞项 |
| --- | --- | --- | --- | --- |
| **Slice 1** | Runtime Infra 换代（`TurnStateMachine` / `TurnExecution` / `ToolPack` / Gear 1–4 抢占 / `<steer_update>` 折叠保真）与提示词体系切换 | 🟢 **已清债验收封板** | 29 test files / 276 tests 通过，`build` & `typecheck` 零错误 | 无（6 项实现期技术债已全部清零） |
| **Slice 2** | `@mas-chat/memory`（四层单层扁平记忆沙箱、`kind: "rubric"`、广度题要检索、`BOARD.md` 小节级三路合并、`memory`/`board` `ToolPack`） | 🟢 **已实现并清债验收** | 31 test files / 285 tests 通过，`build` & `typecheck` 零错误 | 无（6 项 Slice 2 审阅技术债已全部清零） |
| **Slice 3** | `@mas-chat/storage` Schema v4（`state.sqlite`）与 `@mas-chat/daemon-core`（`BotSupervisor` / `WorkerPoolScheduler` / `recall` / `DreamRunner`） | ⚪ 待启动 | — | 依赖 Slice 1–2 封板；回收 §2.3 过渡接缝 B1–B4 |
| **Slice 4** | `apps/daemon`（`127.0.0.1` 单实例守护进程 + 多路复用 SSE）与无锁薄客户端 `apps/cli` | ⚪ 待启动 | — | 依赖 Slice 3 封板 |
| **Slice 5** | `apps/web` 三栏常驻多 Bot 与全双工任务桌面工作台 | ⚪ 待启动 | — | 依赖 Slice 4 封板 |

---

## 2. Slice 1 进度与 SWE 审阅台账

### 2.1 已完成功能清单

- [x] **协议层原语（`@mas-chat/protocol`）**：
  - 8 状态显式有限状态机 `TurnStateMachine`、`TurnExecution` 全双工运行句柄、支持按需拉取与中断唤醒的双模通道 `TurnEventChannel`；
  - 全命名空间强校验 `EntityRef`（覆盖 `bot:` / `turn:` / `job:` / `board:` / `mem:` / `snap:` / `vault:` / `artifact:` / `ext:` / `kg:` / `skill:`，拦截宿主机路径泄漏）与 `formatInlineAndSpill` 纯函数；
  - 模块化 `ToolPack` / `LocalToolHost` 组合器（`ToolCapabilityScope` 能力白名单 + `mutability: "read_only"` 连续批次并行分组器 `partitionToolCallsByMutability`）；
  - `anatomy.ts` 与 `folding.ts` 升级：轮内 `<steer_update>` 用户纠偏节点提取为一级 `SteerTurnPart`，在 `180k` 冷折叠时与首条用户提问及最终回复一并原样保留。
- [x] **双原生运行时与工具解耦（`@mas-chat/runtime-openai`、`@mas-chat/runtime-gemini`、`@mas-chat/web-tools`、`@mas-chat/backends`）**：
  - 彻底移除两个运行时包对 `@mas-chat/web-tools` 的编译期与运行期直接依赖，统一经由 `LocalToolHost` 端口注入；
  - `@mas-chat/web-tools` 输出自描述 `createWebToolPack`（声明 `capability: "public_web"` 与 `mutability: "read_only"`）；
  - 双引擎落地拆分式 `stepController` / `turnController` 与四档交互控制（Gear 1 `coalesce` 无感合流重发、Gear 2 `steer` 步间顺滑注入、Gear 3 `preempt_step` 保前缀外科手术抢占与未决 `call_id` `{ code: "preempted" }` 闭合、Gear 4 `abort_turn` 硬急停封存），并覆盖双引擎合成流单测。
- [x] **提示词正式迁移（`@mas-chat/config`、`prompts/`）**：
  - 上线任务无关常驻提示词 `prompts/personal-agent.md` 与后台执行提示词 `prompts/worker-executor.md`；
  - 原阅读方法论剥离为带 `kind: "rubric"` 头部的种子资产 `prompts/topics/reading-craft.md`；
  - 正式删除 `prompts/literature-reader.md`，并在日志校验层放行 `fork.kind === "coalesce"`。

---

### 2.2 Slice 1 实现期技术债清单（Category A — 已在封板前全部清零）

以下 Slice 1 编写过程中引入的工程实现缺陷与坏味道已在提交前全部原地清偿并补齐回归单测：

- [x] **A1 [P1 · 并发活性缺陷] `interrupt()` Waiter 统一 `finally` RAII 生命周期收口**
  - **落地**：在 `packages/protocol/src/turn-execution.ts` 的 `createTurnExecutionController` 最外层 `try / catch / finally` 统一调用 `settleRemainingWaiters(...)`，无论正常完结、Gemini/OpenAI 抛错还是消费者 `return()` 脱钩，均确保状态机进入 `TERMINAL` 并确定性清退全部未决 Waiter。

- [x] **A2 [P1 · 契约断路 Bug + 死代码] `SessionService.attach()` 显式绑定 `TurnExecution` 并清除死代码**
  - **落地**：移除 `packages/application/src/session-service.ts` 中的无副作用死表达式，在 `#ownedStream` 暴露 `bindExecution` 并在 `attach()` 取得运行句柄瞬间完成注册，补齐重连后台轮次实时 `steerSession` 单测。

- [x] **A3 [P1 · DRY / SRP 违背] 下沉重复控制骨架并拆分双引擎本地工具批次执行器**
  - **落地**：将厂商无关的 `createTurnExecutionController`、`unpackAttachOptions` 及工具预算/抢占合成辅助下沉至 `@mas-chat/protocol`；在双引擎分别拆出独立的 `packages/runtime-openai/src/local-tool-runner.ts` 与 `packages/runtime-gemini/src/local-tool-runner.ts`，消除 ~220 行逐字重复并显著压薄两个 `backend.ts`。

- [x] **A4 [P2 · 状态时序失真] Gear 1 `coalesce` 重启时先行原子分配替换 `turnId`**
  - **落地**：双引擎在唤醒 `coalesceWaiters` 前预先生成 `replacementTurnId` 并传入 `ctx.resolveCoalescedRestart(replacementTurnId, mergedInput, 0)`，确保 `await exec.interrupt({ kind: "coalesce" })` 返回瞬间 `outcome.turnId` 与 `exec.turnId` 立即指向新轮次。

- [x] **A5 [P2 · 分层纯度 / OCP 违背] 剥离 Layer 0 业务工具名硬编码与模块级可变全局 `Map`**
  - **落地**：移除 `packages/protocol/src/tool-host.ts` 中对 `"read_web" | "baka_tsuki" | "recall"` 的具名字符串特判（未注册定义严格保守回退为 `"state_mutating"` 串行）；移除 `packages/protocol/src/tool-specs.ts` 的 `dynamicToolSpecs` 全局可变 `Map`，改为纯函数可选参数传入与 `LocalToolHost.specs` 挂载。

- [x] **A6 [P3 · 死字段与千行文件拆分] 删除 `preemptTargetIndex` 死字段并按职责拆分协议层文件**
  - **落地**：彻底移除只写不读的 `preemptTargetIndex`；将原千行文件拆分为纯状态机与编解码模块 `packages/protocol/src/turn-state-machine.ts` 及异步通道与控制器模块 `packages/protocol/src/turn-execution.ts`。

---

### 2.2b Slice 2 SWE 审阅与实现期技术债清单（Category A — 已在封板前全部清零）

对 Slice 2 初版代码执行同等严格 SWE 走查后抓出的 6 项边界缺陷，均已原地修复并补齐回归单测：

- [x] **S2-A1 [P1 · 静默丢数据风险] `BoardStore` 对已淘汰或越界 `baseRevision` 错误回退至 `history.at(0)`**
  - **落地**：移除 `?? state.history.at(0)!` 危险兜底；对负数/超前 `baseRevision` 直接抛 `invalid_arguments`，对已滑出 32 版本保留环的陈旧 `baseRevision` 明确返回 `board_conflict` 附最新 `headContent`，彻底杜绝将保留窗口间新增的小节误判为删除。

- [x] **S2-A2 [P1 · 手工编辑毒丸崩溃] 用户手写未带扉页的草稿文件会击穿整个 `memory.index` 与 `memory.search`**
  - **落地**：贯彻严写宽读（Postel's Law）——`writeManagedFile` 维持严格 `parseTopicDocument` 扉页守门；读取与索引路径改用 `parseTopicDocumentLenient`，对用户随手保存在 `topics/` 下的无扉页草稿标记 `frontmatterValid: false` 并安全降级为 `kind: "topic"`（绝不误提权为 Worker 可读的 `"rubric"`），保障单文件瑕疵零全局雪崩。

- [x] **S2-A3 [P1 · 并发序列化缺口与重入死锁预防] `MemoryStore` 写操作统一纳入单写者队列**
  - **落地**：将 `appendInboxNote`、`writeManagedFile`、`removeInboxNote`、`createSnapshot`、`restoreSnapshot` 全部纳入 `#serialized` 串行队列，内部索引同步直接调用无锁 `#syncIndexUnlocked()` 消除重入死锁与 `restoreSnapshot` 期间的半清空竞态。

- [x] **S2-A4 [P2 · 同小节三路合并语义健全性漏洞] 一方删前提、另一方追加结论时的孤儿推论风险**
  - **落地**：收紧 `tryMergeSectionBodyLines`——同一 `##` 小节并发修改仅在双方均为纯追加（`headRemoved === 0 && candRemoved === 0` 且基线行相对次序未变）时自动合并；一旦任一方删除或改写了既有行，立即返回结构化 `BoardSectionConflict` 交调用方重审。

- [x] **S2-A5 [P2 · 中文锚点漏提取] `extractRelatedEntityRefs` 正则仅匹配 ASCII，漏掉中文白板引用**
  - **落地**：升级 `INLINE_ENTITY_REF_RE` 为 Unicode 感知正则并剥离中英文句末标点，确保 `board#当前焦点`、`archive:2026-11#当前焦点` 等中文小节引用完整进入一跳 `relatedRefs`。

- [x] **S2-A6 [P3 · 亚毫秒同尺寸覆写漏索引] 同一毫秒内等字节长度修改绕过 `(mtimeMs, size)` 水位检查**
  - **落地**：在 `MemoryStore` 内部维护进程内写脏集 `#dirtyPaths` 与快照恢复全量刷新标记 `#forceFullResync`，确保同毫秒等长覆写 100% 实时重算 FTS5 索引。

---

### 2.3 跨切片架构过渡接缝登记表（Category B — 职责明确归属 Slice 2–5，当前严禁越界硬改）

以下“表面不对称之处”均系 v3 单会话架构向 v4 常驻多 Bot 守护进程演进的**受控过渡接缝**，有明确的下游切片回收计划：

| 编号 | 当前过渡形态 | 为何不在 Slice 1 强改 | 计划回收切片与验收判据 |
| --- | --- | --- | --- |
| **B1** | `RunBackend` 并存 `cancel(session)` 与 `cancelOrphaned(session)`；`SessionService.cancel` 仍走 `backend.cancel(snapshot)` | `packages/application`（`SessionService`）属于 v3 单会话壳，现有测试集锁定其离线 `TurnStoppedByUser` 契约，且整个包将在 Slice 3 退役 | **Slice 3**：`@mas-chat/daemon-core` 上线后，在线运行统一由 `BotSupervisor` / `WorkerPoolScheduler` 调 `execution.interrupt({ kind: "abort_turn" })`，`cancelOrphaned` 专供 `KernelWatchdog` 冷启动扫尾，退役 `packages/application` |
| **B2** | Provider 级默认 `DEFAULT_MAX_TOOL_ROUNDS = 24`，而 `DEFAULT_BOT_MAX_TOOL_ROUNDS = 6` 仅导出常量与按运行 `maxToolRounds` 覆盖口 | v3 单会话模式尚无后台 `Worker` 分流通道，若直接把单会话默认砍至 `6` 会损伤过渡期长文本阅读能力 | **Slice 3**：`BotSupervisor` 启动前台轮次固定注入 `maxToolRounds = 6`，`WorkerPoolScheduler` 启动后台作业固定注入 `maxToolRounds = 24` |
| **B3** | `PROTOCOL_TOOL_SPECS` 与 `apps/web/src/process-format.ts` 预置了 `worker` / `recall` 机械摘要规格（`memory` 与 `board` 已在 Slice 2 正式挂载） | `worker` 与 `recall` 执行体依赖 Slice 3 内核调度器 | **Slice 3** 挂载 `worker` 与 `recall` `ToolPack` |
| **B4** | Gear 1 `coalesce` 与 Gear 3 `preempt_step` 仅完成运行时流控制，尚未写入 `friction_events` 表 | Layer 2 Runtime 严禁耦合 SQLite 业务表；摩擦信号属于内核级观测职责 | **Slice 3**：`BotSupervisor` 在调度 `TurnExecution.interrupt` 并收到 `coalesced` / `preempted_step` 结果时自动写入 `state.sqlite` 的 `friction_events` 表 |
| **B5** | ✅ **已在 Slice 2 回收**：`MemoryStore.initialize` 消费 `SEED_READING_CRAFT_TOPIC_PATH` 幂等物化 `memory/topics/reading-craft.md` | — | **已完成（Slice 2）** |
| **B6** | `BoardStore` 当前将最近 32 版修订环持久化在 `board/.revisions.json`，尚未迁入 `state.sqlite` 的 `board_revisions` 表 | Schema v4 单写者内核库 `state.sqlite` 归属 Slice 3 `@mas-chat/storage` 升级范围 | **Slice 3**：`state.sqlite` 落地后将修订历史与 `board_state` 统一纳入内核事务，并平滑读取/迁移既有 `BOARD.md` |

---

### 2.4 跨切片协议字段与端口活性矩阵（Field Liveness & Wiring Matrix）

为防止分阶段开发中出现“写了没人读的死字段”或“预留了但下游切片忘接的僵尸槽位”，所有跨包协议字段与扩展端口在此集中登记。目标切片封板时，对应 `🟡 Reserved` 条目必须实测翻转为 `🟢 Live`（长期非代码工具扩展槽除外）：

| 协议字段 / 端口槽位 | 定义位置 | 生产写入方（Producer） | 消费读取方（Consumer） | 当前状态与合龙切片 |
| --- | --- | --- | --- | --- |
| `TurnRunStore` (`TurnCheckpoint` / `TurnOutputCommit`) | `protocol/src/index.ts` | `@mas-chat/storage` `SessionStore`；Slice 3 起由 `BotSupervisor` / `WorkerPoolScheduler` 共享实现 | `OpenAIBackend` / `GeminiBackend` | 🟢 **Live（Slice 3 前收口合龙）** |
| `executeSandboxedToolBatches` | `protocol/src/tool-host.ts` | `executeOpenAILocalToolStep` / `executeGeminiLocalToolStep` | 双引擎本地工具轮次驱动（读写并行批次、抢占/预算闭合、归属权校验） | 🟢 **Live（Slice 3 前收口合龙）** |
| `TurnExecution.{inspectState, steer, interrupt, turnId}` | `protocol/src/turn-execution.ts` | `OpenAIBackend` / `GeminiBackend` | `SessionService`（v3）；Slice 3 起由 `BotSupervisor` / `WorkerPoolScheduler` 消费 | 🟢 **Live** |
| `InterruptOutcome.turnId` (`kind: "coalesced"`) | `protocol/src/turn-state-machine.ts` | 双引擎 `#driveStart` 预分配器 | 单测与上层会话控制器；Slice 3 起写入 `friction_events` | 🟢 **Live** |
| `SteerTurnPart` & `<steer_update>` | `protocol/src/{anatomy,folding}.ts` | 双引擎 `STEP_BOUNDARY` 注入器 | `analyzeTurn`、`180k` 冷折叠保真器与 Web 过程卡片 | 🟢 **Live** |
| `LocalToolDefinition.{capability, mutability}` | `protocol/src/tool-host.ts` | `createWebToolPack` 及后续 `ToolPack` | `composeLocalToolHost`（白名单过滤）与 `partitionToolCallsByMutability`（`Promise.all` 并行批次） | 🟢 **Live** |
| `LocalToolHost.specs` & `customSpecs` | `protocol/src/{tool-host,tool-specs}.ts` | 各 `ToolPack.specs` | `formatToolMechanicalStub` / `buildMechanicalToolStubsFromParts` | 🟢 **Live** |
| `SEED_READING_CRAFT_TOPIC_PATH` | `config/src/prompt-file.ts` | `@mas-chat/config` 路径解析 | `@mas-chat/memory` `MemoryStore.initialize`（由 `createBackendRegistry` 注入） | 🟢 **Live（Slice 2 合龙）** |
| `ToolCapabilityScope`: `"personal_memory" \| "working_board"` | `protocol/src/tool-host.ts` | `@mas-chat/memory`（`memory` / `board` `ToolPack`） | `createBackendRegistry.createToolHostForRole`（Bot 默认开启，Worker 自动剥离） | 🟢 **Live（Slice 2 合龙）** |
| `EntityRef` 命名空间：`mem:` / `board#` / `archive:` | `protocol/src/entities.ts` | `MemoryStore` / `BoardStore` | `memory.search` 全景卡片、`board.archive` 与 Slice 3 `recall` / `entity_edges` | 🟢 **Live（Slice 2 生产 & 检索已合龙，Slice 3 接入 `recall`）** |
| `MemoryStore.buildEpochMemorySnapshot` & `BoardStore.buildEpochBoardSnapshot` | `memory/src/{memory-store,board-store}.ts` | `@mas-chat/memory`（单测已验证） | `BotSupervisor` 在新开 Epoch 首轮组装并逐字节冻结顶层 `instructions` | 🟡 **Reserved → Slice 3**（v3 `SessionService` 暂不改写单会话 Prompt） |
| `BoardStore.computeDeltaSince(seenRevision)` | `memory/src/board-store.ts` | `@mas-chat/memory`（单测已验证） | `BotSupervisor` 在新轮起点与 `STEP_BOUNDARY` 比对 `seenBoardRev` 注入尾部 `<board_delta>` | 🟡 **Reserved → Slice 3** |
| `MemoryStoreOptions.onRecallHit` | `memory/src/memory-store.ts` | `MemoryStore.readSpan` 触发遥测回调 | `BotSupervisor` / 内核总线写入 `state.sqlite` `friction_events(kind='recall_hit')` 供 `Dream` 修剪死重记忆 | 🟡 **Reserved → Slice 3** |
| `BackendStartOptions.{toolHost, toolContext, maxToolRounds}` | `protocol/src/index.ts` | 单测已覆盖；生产由 `BotSupervisor (6)` / `WorkerPoolScheduler (24)` 注入 | `OpenAIBackend` / `GeminiBackend` | 🟡 **Reserved → Slice 3**（双引擎消费端已 Live） |
| `ToolInvocationContext.{actor, actorId, allowedCapabilities, allowedRefs}` | `protocol/src/tool-host.ts` | `WorkerPoolScheduler` 注入 `JobBrief` 的 `refs ∪ rubricRefs` 闭包 | `composeLocalToolHost`（已 Live）与 `recall` `ToolPack` 越权守卫 | 🟡 **Reserved → Slice 3** |
| `InboxIndexEntry.sourceTurnRef` | `memory/src/{frontmatter,memory-store}.ts` | `memory.note` (`sourceSessionId` + `sourceTurnId` 组装 `turn:` 指针) | `memory.index`、`memory.search` 一跳 `relatedRefs` 与 Slice 3 `DreamRunner` | 🟢 **Live（Slice 3 前溯源合龙）** |
| `formatInlineAndSpill` & `ToolActivityDescriptor.{jobId, refs, spilledChars}` | `protocol/src/{entities,tool-specs}.ts` | `WorkerPoolScheduler` 交付封包器与 `recall` `ToolPack`（Slice 3） | `apps/web/src/process-format.ts`（已接线）与常驻 Bot 上下文注入 | 🟡 **Reserved → Slice 3**（Web 消费端已 Live） |
| `ToolCapabilityScope`: `"worker_control" \| "graph_recall"` & `EntityRef`: `turn:` / `job:` / `doc:` | `protocol/src/{tool-host,entities}.ts` | `@mas-chat/daemon-core`（`worker` / `recall` `ToolPack`） | 常驻 Bot（派单/纠偏）与无面具 Worker（链式召回） | 🟡 **Reserved → Slice 3** |
| 远期非代码工具槽：`local_vault_ro` / `academic_api` / `sandbox_artifact` / `state_kg` / `skill_bank`（对应 `vault:` / `ext:` / `artifact:` / `kg:` / `skill:`） | `protocol/src/{tool-host,entities}.ts` | Slice 5 之后的独立受管 `ToolPack` | `composeLocalToolHost` & `recall`（无需改动内核表结构） | 🔵 **Extension Slot（Post-Slice 5 按需启用）** |

---

## 3. 后续切片实施大纲与准出质量门禁（Slice 2–5）

### Slice 2 — `@mas-chat/memory`（受管四层记忆沙箱与 `BOARD.md` 三路合并引擎）
- [x] 创建零厂商 SDK 依赖包 `packages/memory`（`@mas-chat/memory`）。
- [x] 落地单层扁平 `memory/` 沙箱：`MEMORY.md`（≤ 200 行中性路由守门，拦截事实剧透与多级摘要层）、`user.md`、`topics/*.md`（扉页 `summary` + `kind: "topic" | "rubric"` 校验，物化 `reading-craft.md` 种子）、`inbox/*.md` 追加日志与修改前快照备份。
- [x] 落地独立可重建索引 `memory-index.sqlite`（FTS5 `trigram`）：`memory.search` 单次宽进返回题要 + 一跳 `relatedRefs` 全景卡片（严禁正文截断预览），`memory.read` 按需拉取全文或行段。
- [x] 落地 `board/BOARD.md`（≤ 120 行 / ≤ 8 KB）小节级确定性三路合并器、冲突块提取、`board/archive/` 归档与 `<board_delta>` 生成器。
- [x] 导出自描述 `createMemoryToolPack` 与 `createBoardToolPack` 并接入 `@mas-chat/backends`。
- **准出门禁**：并发写合并单测、中性索引守门拒绝越界写入单测、Windows/macOS/Linux 路径逃逸拦截单测全绿。

### Slice 3 — Storage v4 微秒级 SQLite 内核与 `@mas-chat/daemon-core`
- [ ] `@mas-chat/storage` 升级至 Schema v4（单写者 `state.sqlite`：`bots`、`epochs`、`jobs`、`board_state`、`board_revisions`、`signals`、`subscriptions`、`entity_edges`、`friction_events`、`turns_fts`、`usage_ledger`），实现 `.chat-runtime-v2` v3 单会话无损显式迁移器（绝不静默改写未标记目录）。
- [ ] 新建 `@mas-chat/daemon-core`（正式替代并移除 `packages/application`）：
  - `TriggerSourceAdapter`、`TriggerBatcher`、`SubscriptionRouter`（M:N 范围订阅 Fast Path 直通 Worker）；
  - `BotSupervisor`（`maxToolRounds = 6`、Epoch 顶层指令冻结、`<board_delta>` 尾部注入、Gear 1–4 摩擦信号自动落库）；
  - `WorkerPoolScheduler`（`depth = 1`、`maxToolRounds = 24`、`groupId` 同组双盲隔离、`blocked` 结构化升级、轮数/Token/日消费硬熔断、`worker.steer` 空中纠偏）；
  - 能力闭包锁定的 `recall` `ToolPack`（`refs ∪ rubricRefs` + `Inline & Spill` 2,400 字符内联与游标分页）；
  - `KernelWatchdog` 冷启动孤儿恢复与消费 `friction_events` 执行显式/隐式级联失效裁决的手动 `DreamRunner`。
- **准出门禁**：回收 §2.3 接缝 B1–B4；v3→v4 迁移回放测试、Worker 越权 `recall` 拦截测试、预算熔断与孤儿恢复测试全绿。

### Slice 4 — `apps/daemon` 常驻守护进程与无锁薄客户端 `apps/cli`
- [ ] 新建 `apps/daemon`：`127.0.0.1` 单实例守护进程（端口锁/鉴权令牌、HTTP `POST` 控制面、单连接多路复用 SSE `Last-Event-ID` 断点续传、系统休眠唤醒自愈）。
- [ ] 重写 `apps/cli` 为零本地存储锁薄客户端（`daemon` / `bot` / `say` / `steer` / `job` / `board` / `memory` / `dream` / `inspect`）。
- **准出门禁**：跨进程 SSE 断线重连无丢包无重放重复测试、CLI 全子命令端到端集成测试全绿。

### Slice 5 — `apps/web` 三栏常驻多 Bot 与全双工任务桌面工作台
- [ ] 左栏常驻多 Bot 席位切换、运行态脉冲与未读交付徽章。
- [ ] 中栏跨 Epoch 连续对话流、内嵌 `Inline & Spill` 交付卡片、全双工输入框（`Enter` 步间 Steer / `Ctrl+Enter` 保前缀抢占 / `Esc` 急停 / 一键中性打包交另一 Bot 独立审阅）。
- [ ] 右栏 `BOARD.md` 实时编辑器 + `<live_state>` 看板、Worker 任务台（直投 / 实时流偷看 / 空中纠偏）、Memory & Dream 审阅面板、按 Bot/Worker/Sidecar 分账的立体计费面板。
- **准出门禁**：前后端全链路交互测试与构建产物零警告验收。

# Schema v4.1 六阶段垂直切片实施计划与进度台账

> **关联架构基线**：`docs/architecture-diagrams.md`（包分层 DAG / 状态机 / 并发落盘时序与数据流图）、`docs/daemon-architecture-design.md`（内核与双引擎 Runtime 规格）、`docs/agent-memory-design.md`（单层扁平记忆与 `BOARD.md` 规格）、`docs/agent-memory-reference.md`（2026 实证消融约束）、`docs/technical-route.md`（架构演进路由）。  
> **维护约定**：每个垂直切片（Slice）在正式提交封板前，必须同时满足：① `pnpm build && pnpm typecheck && pnpm test` 全绿；② 本切片名下的**实现期技术债（Implementation Tech Debt）清零**；③ 属于后续切片的过渡接缝显式登记至跨切片回收表，严禁混淆“写脏了的本轮实现”与“按阶段演进的架构接缝”。

---

## 1. 全局进度矩阵

| 切片 | 核心交付范围 | 当前状态 | 验证基线 | 封板阻塞项 |
| --- | --- | --- | --- | --- |
| **Slice 1** | Runtime Infra 换代（`TurnStateMachine` / `TurnExecution` / `ToolPack` / Gear 1–4 抢占 / `<steer_update>` 折叠保真）与提示词体系切换 | 🟢 **已清债验收封板** | 29 test files / 276 tests 通过，`build` & `typecheck` 零错误 | 无（6 项实现期技术债已全部清零） |
| **Slice 2** | `@mas-chat/memory`（四层单层扁平记忆沙箱、`kind: "rubric"`、广度题要检索、`BOARD.md` 小节级三路合并、`memory`/`board` `ToolPack`） | 🟢 **已清债验收封板** | 31 test files / 285 tests 通过，`build` & `typecheck` 零错误 | 无（6 项 Slice 2 审阅技术债已全部清零） |
| **Slice 3** | `@mas-chat/storage` Schema v4（`state.sqlite`）、`@mas-chat/daemon-core` 与 Slice 3.5 单真源透明工具中台（`.pyi`/`.d.ts` 桩编译） | 🟢 **已清债验收封板** | 34 test files / 300 tests 通过，`build` & `typecheck` 零错误 | 无（回收 B1–B4 & B6，8 项 Slice 3 审阅技术债已全部清零） |
| **Slice 4** | `apps/daemon`（`127.0.0.1` 零信任单实例守护进程 + 多路复用 SSE + 休眠自愈）与无锁薄客户端 `apps/cli` | 🟢 **已清债验收封板** | 37 test files / 307 tests 通过，`build` & `typecheck` 零错误 | 无（6 组 Slice 4 审阅技术债已全部清零） |
| **Slice 4.5** | 全仓构造性整固（Fix-by-Construction：7 大编译期/运行期原语、正交领域模块解耦与深模块封装、CI 依赖与纯度棘轮，详见 [slice-4.5-arch-remediation-plan.md](./slice-4.5-arch-remediation-plan.md)） | 🟢 **已清债验收封板** | Pillar 1–7 全绿，3 道 CI 架构棘轮锁死，`build` & `typecheck` 零错误 | 无（Slice 5 启动前置质量门禁已全部清零） |
| **Slice 5** | `apps/web` 三栏常驻多 Bot 与全双工任务桌面工作台（同源会话承载并正式删除旧 `packages/application`） | 🟢 **已清债验收封板** | 39 test files / 323 tests 通过，`build` & `typecheck` 零错误 | 无（接缝 `B1` 已彻底清退，前后端全链路验收通过） |
| **Slice 6** | `@mas-chat/sandbox-compute`（Ring 1 近存受控算力舱：`node --permission` + Python PEP 578/`sandbox-exec`/`taskpolicy -b` + 只读 `PtcHostBridge`） | ⚪ 待启动 | — | 依赖 Slice 5 封板（已就绪）；合龙 `sandbox_artifact` 与 `workspaces/` |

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

### 2.2c Slice 3 SWE 审阅与实现期技术债清单（Category A — 已在封板前全部清零）

对 Slice 3 初版代码按六项刚性准则（零死代码、CQS、闭包信任、DRY/SRP、单出口 RAII、规格对齐）走查抓出的 8 项实现期缺陷，均已在提交前原地清零并补齐回归单测：

- [x] **S3-A1 [P1 · DRY 违背 + 写后重读磁盘 + 幂等漂移] 下沉共享 `JournalTurnEngine`**
  - **落地**：新增 `packages/storage/src/journal-turn-engine.ts` 统一承载 v3 `SessionStore` 与 v4 `RunJournalStore` 的单 key 互斥锁、inflight 槽位累加、纯内存封账推导与 `setTurnDigest` 冷水位校验；彻底消除 `RunJournalStore` 封账后重读整份 `turns.jsonl` 的自不信任 I/O 与 `recordToolResult` 重复 `callId` 漂移。

- [x] **S3-A2 [P1 · 热路径冗余 I/O 与写后自检] 全链路模块间闭包信任加固**
  - **落地**：消除 `BotSupervisor.say` 首轮双读 `BOARD.md`、同函数双读 `readPrompt()` 及第 2..N 轮双调 `inspectRun`；`WorkerPoolScheduler` 步间未缓存预算熔断改为读取 `RunJournalStore.getActiveInflightUsages` 纯内存活跃槽位（步间磁盘读取降为 0）；`StateStore` 的 `createEpoch` / `updateEpoch` / `createJob` / `updateJob` / `updateBotState` 直接信任内存闭包构造返回值，移除写后冗余 `SELECT *`。

- [x] **S3-A3 [P1 · 因果图谱脏边 + 召回遥测断路] 修正真实 `delivers_to` 边并打通全命名空间 `recall_hit`**
  - **落地**：移除 `WorkerPoolScheduler` 误将 Worker 自身 `turnId` 拼入 `turn:<botId>/<workerTurnId>` 的悬空边，改由 `BotSupervisor` 在真正排空信号注入目标 Bot Turn 时绑定真实 `turn:<botId>/<botTurnId>`；在 `createRecallToolPack` 对非 `mem:` 命名空间补记 `recall_hit`（与 `MemoryStore.onRecallHit` 精确互补、零双重计数）。

- [x] **S3-A4 [P1 · 规格对齐] 接线运行中 `STEP_BOUNDARY` 动态注入与 Dream 白板归档采集**
  - **落地**：在 `DaemonKernel` 正式挂载 `TriggerBatcher.onBotWake` 与 `#handleBoardMutation`，对运行中 Resident Bot 通过 `steer()` 在下一个 `STEP_BOUNDARY` 实时注入 `<trigger_batch>` 与 `<board_delta>`（收尾态拒收时无损回退信号队列）；`DreamRunner` 补齐 `board/archive/*.md` 增量采集与只读 `read_board_archive` 工具。

- [x] **S3-A5 [P2 · 分层纯度] 移除 `DreamRunner` 对旧版 v3 `SessionStore` 及重复 SDK 构造的跨代依赖**
  - **落地**：在 `RunJournalStore` 提供 `registerEphemeralRun` 临时运行目录挂载，使 `DreamRunner` 直接复用内核级 `journalStore` 与单一 `BackendRegistry`（零 v3 `index.sqlite` 产物，零重复创建 OpenAI/Gemini 客户端）。

- [x] **S3-A6 [P2 · RAII 并发收口] 纳管全部异步协程并在 `DaemonKernel.close()` 严格保序收尾**
  - **落地**：孤儿重连流消费协程、Worker 执行协程、范围路由任务及感知源摄取任务全部纳入受控集合，`close()` 先中止活跃轮次、再 `await Promise.allSettled` 等待全部后台任务落定后才关闭 `stateStore` SQLite 连接。

- [x] **S3-A7 [P2 · 时钟确定性] 贯穿 `now: () => Date` 消除真实墙钟泄漏**
  - **落地**：将测试/内核时钟闭包统一注入 `StateStore`、`WorkerPoolScheduler`、`KernelWatchdog`、`KernelEventBus`，确保跨 UTC 零点日预算熔断重置（\$2.00 上限）100% 确定可测。

- [x] **S3-A8 [P3 · 零死方法] 删除 3 个零调用裸句柄读取器**
  - **落地**：删除 `SubscriptionRouter.getActiveJob`、`BotSupervisor.getLiveExecution`、`WorkerPoolScheduler.getLiveExecution`，保持 `TurnExecution` 严格封装于监督器内部。

---

### 2.2d Slice 4 SWE 审阅与实现期技术债清单（Category A — 已在封板前全部清零）

对 Slice 4 初版代码按分层纯度、单写者互斥安全、入口严格校验、CQS 写前校验与反上帝文件准则走查抓出的 6 组实现期缺陷，均已在提交前原地清零并补齐回归测试：

- [x] **S4-A1 [P0 · Layer 0 纯度违背 + 并发流乱码] 移除 `sse.ts` 模块顶层可变 `TextDecoder`**
  - **落地**：在 `parseSseStream()` 每次调用内部独立实例化 `new TextDecoder()` 并剥离首包 UTF-8 BOM，新增并发双流按 2 字节撕裂中文/Emoji UTF-8 序列的单元测试，杜绝跨流多字节状态串扰。

- [x] **S4-A2 [P0 · 休眠唤醒脑裂双写防护] 修复 `daemon.lock` 存活进程误判过期与非原子抢锁**
  - **落地**：`inspectExistingLock` 对 `isProcessAlive(pid) === true` 的锁无条件保留（绝不因系统合盖休眠导致 `mtime` 超过 15 秒而强拆活跃单写者锁），`SleepWakeMonitor` 唤醒时立即 `lease.touch()` 刷新心跳，陈旧死锁回收改用原子 `rename` + `ownerToken` 复核。

- [x] **S4-A3 [P1 · 本地回环安全门禁 + 错误码映射] 补齐 DNS Rebinding `Host` 校验与存储异常映射**
  - **落地**：新增 `verifyLoopbackHost(req.headers.host)` 拦截非回环主机名（`403`）；`safeDecodePathParam` 捕获畸形百分号编码转 `400`；`statusForDaemonError` 完整映射 `InvalidSessionIdError -> 400` 与 `SessionStateError -> 404/409`。

- [x] **S4-A4 [P1 · 入口枚举强校验 + 写前校验 + 零冗余流缓冲] 消除静默吞错与空消息脏写**
  - **落地**：全路由统一使用 `optionalEnum` / `requireEnum` 拒绝非法枚举值（修正 CLI `--status pending|staged|consumed`）；`POST /api/bots/:id/say` 先校验非空 `prompt` 与合法 `botId` 再触发自动建 Bot；`promoteStagedSignal` 仅允许从 `staged` 晋升（重复晋升返 `409`）；`driveBotTurnStream` 移除 JSON 模式无用流增量数组驻留。

- [x] **S4-A5 [P2 · 薄客户端健壮性] 修复死地址 `MAS_CHAT_DAEMON_URL` 轮询阻塞、非 JSON 包装与 `SIGINT` 收口**
  - **落地**：`startDetachedDaemon` 直接轮询新写入的 `daemon.json` 端点；`readResponseJson` 将截断/非 JSON 响应包装为 `DaemonClientError`；CLI 提取 `takeNonNegativeIntOption` / `takePositiveIntOption` / `takeEnumOption` / `assertNoUnknownFlags`；`consumeBotTurnSse` 增加 `AbortController` 兜底断开保障。

- [x] **S4-A6 [P2 · 反上帝文件 SRP 拆分] 拆解守护进程与薄客户端单文件膨胀**
  - **落地**：`apps/daemon/src/` 拆分为 `server.ts`、`turn-stream.ts`、`routes.ts`、`http-utils.ts`、`lease.ts`、`sleep-monitor.ts`；`apps/cli/src/` 拆分为 `index.ts`、`args.ts`、`format.ts`、`daemon-client.ts`。

---

### 2.2e Slice 4.5 构造性整固（Fix-by-Construction）清债台账

按 [slice-4.5-arch-remediation-plan.md](./slice-4.5-arch-remediation-plan.md) 在启动 Slice 5 前对全仓实施 Batch A → B → C 构造性整固，落地 7 大编译期/运行期原语与 CI 架构适应度棘轮：

- [x] **Pillar 1 · 自携带语义分类的领域错误协议（`CodedDomainError` + `assertNever`）**：`@mas-chat/protocol` 定义 9 类 `DomainErrorCategory`、`CodedDomainError` 与 `isCodedDomainError`；Layer 0–4 全领域异常类在构造器内以 `assertNever` 穷尽绑定 `domainCategory`，`apps/daemon` 的 `statusForDaemonError` 收敛为零跨层 `instanceof` 耦合的穷尽 `switch`。
- [x] **Pillar 2 · 双向完备元组 + 单一严闭解码器 + `ToolHub` 单真源闸门 + 自封口 CLI**：`exhaustiveTuple<U>()` 编译期双向锁死协议枚举元组；`createBoundaryDecoders` 统一 HTTP / Store / 内核严闭边界解码（Parse, Don't Coerce）；`composeLocalToolHost` 单咽喉执行 `ToolOperationSpec` 入参/返回 Schema 守门并硬拦顶层直调 `sdk_only` 工具；CLI 落地自封口 `runWithCliArgs` 杜绝漏检未知 `--flag`。
- [x] **Pillar 3 · `SAVEPOINT` 可重入事务 + 具名 CAS 转移仓储 + `Prepared*` 两阶段提交**：`SqliteKernelDb.runInTransaction` 原生支持嵌套 `SAVEPOINT`，`migrateV3ToV4` 末步原子写入 `format.json (v4)`；移除任意状态覆写，全面切换为 `WHERE status IN (...)` 具名 CAS 转移方法；`prepareBotTurn` / `prepareJobDispatch` 先完成纯校验与密钥解析再落盘副作用，`BoardStore` 实施宽读严写解除超限手工编辑自锁。
- [x] **Pillar 4 · `KeyedMutex` + 主动后台泵 RAII 句柄 + 唯一休眠安全锁 `acquirePidSafeFileLock`**：`BotSupervisor` 以 `KeyedMutex<BotId>` 串行化单 Bot 操作并同步启动后台流泵（断连绝不卡死 `bot_busy`）；`WorkerPoolScheduler` 同步登记活跃槽闭合取消盲窗，`DaemonKernel.close()` 严格保序收尾；`MemoryStore` 采用差集快照回滚保留并发新增 `inbox/*.md`；`acquirePidSafeFileLock` 统一合盖休眠保活与原子 `rename` 死锁回收。
- [x] **Pillar 5 · 里程碑惰性 `O(1)` 归约 + `ToolHub` 标准指纹看门狗 + 有界 `SseSink` + 强制有界查询**：`GeminiAssembler` 仅在里程碑物化输出消除逐增量 `O(N²)` 克隆；重复调用熔断看门狗下沉至 `ToolHub` 执行口对 `(toolName, canonicalJsonStringify(rawArgs))` 计次并稳定配对 `:sub:n` 序号；SSE 全链路收敛至有界 `createBoundedSseSink`（慢客户端防爆）与 W3C `parseSseStream`；`listJobs({ limit })` 强制有界查询，`DreamRunner` 采用 `Buffer` 字节尾切片。
- [x] **Pillar 6 · 首行单咽喉回环零信任门卫（`enforceLoopbackZeroTrust`）**：`apps/daemon` 在请求入口首行统一净化校验回环 `Host`/`Origin` 与恒定时间 Bearer Token（含 `/api/ping` 探活与 `dataDirectory` 核验），为 Slice 5 同源桌面工作台铺平通道。
- [x] **Pillar 7 · Layer 0 业务零耦合归位、正交深模块内聚与 3 道 CI 架构适应度棘轮**：6 个业务 `ProtocolToolSpec` 归位各自 `ToolPack`，补齐 IPv6 NAT64/6to4/Teredo SSRF 段与 `#anchor` 守门；全仓 `tsconfig.json` 排除测试产物污染，按领域正交边界（仓储/路由/命令/流与取消原语）解耦混杂模块并保持类私有状态深模块内聚，由 `architecture-dag.test.ts` 自动强锁全依赖字段/静态导入单向 DAG、厂商 SDK 隔离与 Layer 0 零工具名硬编码（不设机械行数熔断）。

---

### 2.2f Slice 5 三栏全双工桌面工作台与接缝清退台账（已验收封板）

- [x] **无锁同源零信任回环网关（`apps/web/src/{server,http,daemon-bridge}.ts`）**：`apps/web` 彻底卸除本地 SQLite / 文件锁与 `@mas-chat/backends` 依赖，通过单飞互斥自动探活或拉起唯一单写者 `apps/daemon`（与 `mas-chat` CLI 零锁冲突共存）；入口首行校验回环 `Host`（阻断 DNS Rebinding）、`Origin`、`Sec-Fetch-Site` 及恒定时间 `X-Mas-Workbench-Token`（由同源 `GET /` 注入 `<meta name="mas-wb-token">` 并配 `HttpOnly; SameSite=Strict` 会话 Cookie），人类浏览器访问 `http://127.0.0.1:8787` 零手工粘令牌即开即用；遇到旧版 Schema v3 目录不静默改写，提供显式一键事务迁移面板（`POST /api/workbench/migrate`）。
- [x] **脱敏时间线投影与内核信封解析（`apps/daemon/src/turn-projection.ts` + `apps/web/src/turn-envelope.ts`）**：守护进程新增 `GET /api/bots/:botId/timeline`、增强 `GET /api/jobs/:jobId?includeTurns=1` 与 `GET /api/board`（含 `<live_state>`），在服务端出口物理剥离 Gemini/OpenAI 推理签名、原始 `code_execution` 代码/报错与巨型工具原始返回值；前端 `parseComposedUserEnvelope` 干净剥离 `<prior_epoch_cushion>` / `<board_delta>` / `<live_state>` 并将 `<trigger_batch>` 与 `<neutral_review_packet>` 还原为结构化交付卡片与 `EntityRef` 链式召回芯片。
- [x] **单向纯状态机 Store 与三栏全双工桌面工作台（`workbench-store.ts` + `public/{left-rail,center-pane,right-workbench,recall-drawer}.js`）**：严格遵守单源状态投影与单调 `Last-Event-ID` 幂等去重；落地左栏多模常驻席位切换、信号晋升（`Promote`）与手动换帧（`Rollover`），中栏跨 Epoch 连续流、运行中不锁编辑器的四档全双工输入台（Gear 1 `coalesce` / Gear 2 `Enter` 步间引导 / Gear 3 `Ctrl+Enter` 保前缀抢占 / Gear 4 `Esc` 急停）及一键跨席位中性二审，右栏四合一工作台（`BOARD.md` 三路合并与冲突处理、Worker 直投与实时流偷看/纠偏/处置、四层记忆浏览编辑与手动 `Dream` 反刍、三维分账与 `180k` 冷热折叠水位仪）。
- [x] **正式物理清退过渡接缝 `B1`**：物理删除 `packages/application`（同步从 `pnpm-lock.yaml` 清退 `proper-lockfile`），删除 `RunBackend.cancel` 历史兼容别名（统一收敛至运行期 `TurnExecution.interrupt` 与冷恢复 `RunBackend.cancelOrphaned`）。

---

### 2.3 跨切片架构过渡接缝登记表（Category B — 职责明确归属 Slice 2–5，当前严禁越界硬改）

以下“表面不对称之处”均系 v3 单会话架构向 v4 常驻多 Bot 守护进程演进的**受控过渡接缝**，有明确的下游切片回收计划：

| 编号 | 当前过渡形态 | 为何不在 Slice 1 强改 | 计划回收切片与验收判据 |
| --- | --- | --- | --- |
| **B1** | ✅ **已在 Slice 5 全面回收**：`apps/web` 与 `apps/cli` 全部切换为无本地锁薄客户端，已物理删除 `packages/application` 与 `RunBackend.cancel` | — | **已完成（Slice 5）** |
| **B2** | ✅ **已在 Slice 3 回收**：`BotSupervisor` 注入 `DEFAULT_BOT_MAX_TOOL_ROUNDS = 6`，`WorkerPoolScheduler` 注入 `DEFAULT_WORKER_MAX_TOOL_ROUNDS = 24` | — | **已完成（Slice 3）** |
| **B3** | ✅ **已在 Slice 3 回收**：`worker` 与 `recall` `ToolPack` 已在 `@mas-chat/daemon-core` 正式实现并挂载至 `BackendRegistry` | — | **已完成（Slice 3）** |
| **B4** | ✅ **已在 Slice 3 回收**：`BotSupervisor` 与 `WorkerPoolScheduler` 在触发 Gear 1 `coalesce` / Gear 3 `preempt_step` 时自动写入 `state.sqlite` `friction_events` | — | **已完成（Slice 3）** |
| **B5** | ✅ **已在 Slice 2 回收**：`MemoryStore.initialize` 消费 `SEED_READING_CRAFT_TOPIC_PATH` 幂等物化 `memory/topics/reading-craft.md` | — | **已完成（Slice 2）** |
| **B6** | ✅ **已在 Slice 3 回收**：`BoardStore` 通过 `BoardRevisionBackend` 将修订环与头状态落入 `state.sqlite`（`board_state` + `board_revisions`），并自动记录 `board_user_override` 摩擦信号 | — | **已完成（Slice 3）** |

---

### 2.4 跨切片协议字段与端口活性矩阵（Field Liveness & Wiring Matrix）

为防止分阶段开发中出现“写了没人读的死字段”或“预留了但下游切片忘接的僵尸槽位”，所有跨包协议字段与扩展端口在此集中登记。目标切片封板时，对应 `🟡 Reserved` 条目必须实测翻转为 `🟢 Live`（长期非代码工具扩展槽除外）：

| 协议字段 / 端口槽位 | 定义位置 | 生产写入方（Producer） | 消费读取方（Consumer） | 当前状态与合龙切片 |
| --- | --- | --- | --- | --- |
| `TurnRunStore` (`TurnCheckpoint` / `TurnOutputCommit`) | `protocol/src/index.ts` | `@mas-chat/storage` `SessionStore` & `RunJournalStore` | `OpenAIBackend` / `GeminiBackend` | 🟢 **Live** |
| `executeSandboxedToolBatches` | `protocol/src/tool-host.ts` | `executeOpenAILocalToolStep` / `executeGeminiLocalToolStep` | 双引擎本地工具轮次驱动（读写并行批次、抢占/预算闭合、锁权威归属权校验） | 🟢 **Live** |
| `TurnExecution.{inspectState, steer, interrupt, turnId}` | `protocol/src/turn-execution.ts` | `OpenAIBackend` / `GeminiBackend` | `BotSupervisor`、`WorkerPoolScheduler`、`SubscriptionRouter` 与 `KernelWatchdog` | 🟢 **Live（Slice 3 全面合龙）** |
| `InterruptOutcome.turnId` (`kind: "coalesced"`) | `protocol/src/turn-state-machine.ts` | 双引擎 `#driveStart` 预分配器 | `BotSupervisor.interrupt` 写入 `state.sqlite` `friction_events` | 🟢 **Live（Slice 3 合龙）** |
| `SteerTurnPart` & `<steer_update>` | `protocol/src/{anatomy,folding}.ts` | 双引擎 `STEP_BOUNDARY` 注入器 | `analyzeTurn`、`180k` 冷折叠保真器、`DreamRunner` 脱水器与 Web 过程卡片 | 🟢 **Live** |
| `LocalToolDefinition.{capability, mutability, exposure, returns}` & `ToolOperationSpec` | `protocol/src/tool-host.ts` | `web-tools` / `memory` / `board` / `worker` / `recall` `ToolPack` | `composeLocalToolHost`、`resolveCallMutability`（动作级 `Promise.all` 并行）与 `executeSdkOperation`（CQS 只读门禁） | 🟢 **Live（Slice 3.5 工具中台合龙）** |
| `compilePythonToolStubs` / `compileTypeScriptToolStubs` / `BackendRegistry.{describeToolCatalogForRole, compileSdkStubsForRole}` | `protocol/src/tool-stub-compiler.ts` & `backends/src/index.ts` | `LocalToolHost.sdkOperations` | 工具中台 `.pyi` / `.d.ts` SDK 类型桩生成与 Slice 6 `sandbox-compute` 提示注入 | 🟢 **Live（Slice 3.5 合龙）** |
| `ToolInvocationContext.{mintAuthorizedRef, emitProgress}` & `ToolPreemptedError` & `PtcRunFailure` | `protocol/src/tool-host.ts` | `createWebToolPack`（铸造 `doc:*`）与复合/工作台工具 | `WorkerPoolScheduler`（动态扩充 `allowedRefs` + `cites` 边）、`executeSandboxedToolBatches`（`local.tool.subcall` 流与保残局抢占）与 `KernelWatchdog` | 🟢 **Live（Slice 3.5 合龙）** |
| `LocalToolHost.specs` & `customSpecs` | `protocol/src/{tool-host,tool-specs}.ts` | 各 `ToolPack.specs` | `formatToolMechanicalStub` / `buildMechanicalToolStubsFromParts` | 🟢 **Live** |
| `SEED_READING_CRAFT_TOPIC_PATH` | `config/src/prompt-file.ts` | `@mas-chat/config` 路径解析 | `@mas-chat/memory` `MemoryStore.initialize`（由 `DaemonKernel` / `createBackendRegistry` 注入） | 🟢 **Live** |
| `ToolCapabilityScope`: `"personal_memory" \| "working_board"` | `protocol/src/tool-host.ts` | `@mas-chat/memory`（`memory` / `board` `ToolPack`） | `DaemonKernel` / `createBackendRegistry`（Bot 开启，Worker 剥离） | 🟢 **Live** |
| `CodedDomainError` / `DomainErrorCategory` / `BoundaryDecoders` (`createBoundaryDecoders` & `exhaustiveTuple`) | `protocol/src/{domain-errors,boundary}.ts` | Layer 0–4 全领域异常类与严闭边界解码器 | `apps/daemon` 穷尽 `statusForDaemonError`、`StateStore` / `MemoryStore` / `DaemonKernel` 入参守门 | 🟢 **Live — Slice 4.5** |
| `EntityRef` 命名空间：`mem:` / `board#` / `archive:` / `turn:` / `epoch:` / `job:` / `group:` / `doc:` / `artifact:` | `protocol/src/entities.ts` | `MemoryStore` / `BoardStore` / `BotSupervisor` / `WorkerPoolScheduler` / `web-tools`（注：`artifact:` 文件生产写入方在 Slice 6 `@mas-chat/sandbox-compute` 落地） | `createRecallToolPack`（含 `artifact:` 行段切片读取器已 Live）、`StateStore.entity_edges` 与 `memory.search` 全景卡片 | 🟢 **Live（`artifact:` 召回读取器已 Live；文件生产方 → Slice 6 合龙）** |
| `MemoryStore.buildEpochMemorySnapshot` & `BoardStore.buildEpochBoardSnapshot` | `memory/src/{memory-store,board-store}.ts` | `@mas-chat/memory` | `BotSupervisor.say` 在新开 Epoch 首轮组装并逐字节冻结 `epochs.frozen_instructions` | 🟢 **Live（Slice 3 合龙）** |
| `BoardStore.computeDeltaSince(seenRevision)` | `memory/src/board-store.ts` | `@mas-chat/memory` | `BotSupervisor.say` 与 `DaemonKernel.#handleBoardMutation` 注入 `<board_delta>` | 🟢 **Live（Slice 3 合龙）** |
| `MemoryStoreOptions.onRecallHit` | `memory/src/memory-store.ts` | `MemoryStore.readSpan` 触发遥测回调 | `DaemonKernel` 写入 `state.sqlite` `friction_events(kind='recall_hit')`，由 `DreamRunner` 统计 | 🟢 **Live（Slice 3 合龙）** |
| `BackendStartOptions.{toolHost, toolContext, maxToolRounds}` | `protocol/src/index.ts` | `BotSupervisor (6)` / `WorkerPoolScheduler (24)` / `DreamRunner` | `OpenAIBackend` / `GeminiBackend` | 🟢 **Live（Slice 3 合龙）** |
| `ToolInvocationContext.{actor, actorId, allowedCapabilities, allowedRefs}` | `protocol/src/tool-host.ts` | `WorkerPoolScheduler` 注入 `JobBrief` 的 `refs ∪ rubricRefs` 闭包 | `composeLocalToolHost` 与 `createRecallToolPack` 越权守卫 | 🟢 **Live（Slice 3 合龙）** |
| `InboxIndexEntry.sourceTurnRef` | `memory/src/{frontmatter,memory-store}.ts` | `memory.note` (`sourceSessionId` + `sourceTurnId` 组装 `turn:` 指针) | `memory.index`、`memory.search` 一跳 `relatedRefs` 与 `DreamRunner` 简报 | 🟢 **Live** |
| `formatInlineAndSpill` & `assertEntityRef` & `ToolActivityDescriptor.{jobId, refs, spilledChars}` | `protocol/src/{entities,tool-specs}.ts` | `WorkerPoolScheduler` 交付封包器与 `createRecallToolPack` | `apps/web/src/process-format.ts` 与常驻 Bot `<trigger_batch>` 注入 | 🟢 **Live（Slice 3 合龙）** |
| `ToolCapabilityScope`: `"worker_control" \| "graph_recall"` | `protocol/src/tool-host.ts` | `@mas-chat/daemon-core`（`worker` / `recall` `ToolPack`） | 常驻 Bot（派单/纠偏）与无面具 Worker（受限链式召回） | 🟢 **Live（Slice 3 合龙）** |
| `DaemonKernel.{inspectStatus, subscribeEvents}` & `KernelEventBus.replayAfter` | `daemon-core/src/{kernel,trigger-bus}.ts` | `DaemonKernel` 单写者状态与事件环 | `apps/daemon` HTTP `GET /api/status` 与 `GET /api/events`（支持 `Last-Event-ID` & `?afterSeq=`） | 🟢 **Live（Slice 4 合龙）** |
| `StateStore.{listSignals, promoteStagedSignal}`、`WorkerPoolScheduler.recordDeliverableDisposition`、`BotSupervisor.sayNeutralReview` | `storage/src/state-store.ts` & `daemon-core/src/{worker-pool,bot-supervisor}.ts` | `@mas-chat/storage` & `@mas-chat/daemon-core` | `apps/daemon`、`apps/cli` 与 `apps/web`（信号晋升、交付件三态处置、跨模无偏二审三端全面贯通） | 🟢 **Live（Slice 4–5 合龙）** |
| `TriggerBatcher.{registerAdapter, pollAdapter}` & `TriggerSourceAdapter` | `daemon-core/src/trigger-bus.ts` | 外部感知源适配器 | `TriggerBatcher` 去重批处理入队 | 🔵 **Extension Slot（Post-Slice 6 按需挂载）** |
| `renderCompactToolSdkBlock` / `formatPtcFailureResult` | `protocol/src/tool-stub-compiler.ts` | `LocalToolHost.sdkOperations` & `@mas-chat/sandbox-compute` `PtcHostBridge` | Slice 6 工作台系统提示 `<tool_hub_sdk>` 注入与 `PtcRunFailure` 结构化错误结果封装 | 🟡 **Reserved → Slice 6 合龙** |
| `ToolCapabilityScope`: `"sandbox_artifact"` | `protocol/src/tool-host.ts` | `@mas-chat/sandbox-compute`（Tier-2 受控工作台 + 只读 `PtcHostBridge`） | 常驻 Bot / Worker（Compute-to-Data，`artifact:` 召回读取器与动态血缘已在 Slice 3.5 就绪） | 🟡 **Reserved → Slice 6 合龙** |
| 远期非代码工具槽：`local_vault_ro` / `academic_api` / `state_kg` / `skill_bank`（对应 `vault:` / `ext:` / `kg:` / `skill:`） | `protocol/src/{tool-host,entities}.ts` | Slice 6 之后的独立受管 `ToolPack` | `composeLocalToolHost` & `recall`（无需改动内核表结构） | 🔵 **Extension Slot（Post-Slice 6 按需启用）** |

---

## 3. 后续切片实施大纲与准出质量门禁（Slice 2–6）

### Slice 2 — `@mas-chat/memory`（受管四层记忆沙箱与 `BOARD.md` 三路合并引擎）
- [x] 创建零厂商 SDK 依赖包 `packages/memory`（`@mas-chat/memory`）。
- [x] 落地单层扁平 `memory/` 沙箱：`MEMORY.md`（≤ 200 行中性路由守门，拦截事实剧透与多级摘要层）、`user.md`、`topics/*.md`（扉页 `summary` + `kind: "topic" | "rubric"` 校验，物化 `reading-craft.md` 种子）、`inbox/*.md` 追加日志与修改前快照备份。
- [x] 落地独立可重建索引 `memory-index.sqlite`（FTS5 `trigram`）：`memory.search` 单次宽进返回题要 + 一跳 `relatedRefs` 全景卡片（严禁正文截断预览），`memory.read` 按需拉取全文或行段。
- [x] 落地 `board/BOARD.md`（≤ 120 行 / ≤ 8 KB）小节级确定性三路合并器、冲突块提取、`board/archive/` 归档与 `<board_delta>` 生成器。
- [x] 导出自描述 `createMemoryToolPack` 与 `createBoardToolPack` 并接入 `@mas-chat/backends`。
- **准出门禁**：并发写合并单测、中性索引守门拒绝越界写入单测、Windows/macOS/Linux 路径逃逸拦截单测全绿。

### Slice 3 — Storage v4 微秒级 SQLite 内核与 `@mas-chat/daemon-core`
- [x] `@mas-chat/storage` 升级至 Schema v4（单写者 `state.sqlite`：`bots`、`epochs`、`jobs`、`board_state`、`board_revisions`、`signals`、`subscriptions`、`entity_edges`、`friction_events`、`turns_fts`、`usage_ledger`），实现 `.chat-runtime-v2` v3 单会话无损显式迁移器（绝不静默改写未标记目录）。
- [x] 新建 `@mas-chat/daemon-core`：
  - `TriggerSourceAdapter`、`TriggerBatcher`、`SubscriptionRouter`（M:N 范围订阅 Fast Path 直通 Worker）；
  - `BotSupervisor`（`maxToolRounds = 6`、Epoch 顶层指令冻结、`<board_delta>` 尾部注入、Gear 1–4 摩擦信号自动落库）；
  - `WorkerPoolScheduler`（`depth = 1`、`maxToolRounds = 24`、`groupId` 同组双盲隔离、`blocked` 结构化升级、轮数/Token/日消费硬熔断、`worker.steer` 空中纠偏）；
  - 能力闭包锁定的 `recall` `ToolPack`（`refs ∪ rubricRefs` + `Inline & Spill` 2,400 字符内联与游标分页）；
  - `KernelWatchdog` 冷启动孤儿恢复 / 重复调用熔断与消费 `friction_events` 执行显式/隐式级联失效裁决的手动 `DreamRunner`。
- **准出门禁**：回收 §2.3 接缝 B1–B4 & B6，§2.4 Slice 3 预留字段全部翻转 `Live`；v3→v4 迁移回放测试、Worker 越权 `recall` 拦截测试、预算熔断与孤儿恢复测试全绿。

### Slice 4 — `apps/daemon` 常驻守护进程与无锁薄客户端 `apps/cli`
- [x] 新建 `apps/daemon`：`127.0.0.1` 单实例守护进程（`daemon.lock` 独占租约、`daemon.json` 鉴权令牌与同源校验、HTTP `POST` 控制面、单连接多路复用 SSE `Last-Event-ID` 断点续传、`SleepWakeMonitor` 系统休眠唤醒漂移自愈、拒绝对未标记 v3 目录静默覆写）。
- [x] 重写 `apps/cli` 为零本地存储锁薄客户端（`daemon` / `bot` / `say` / `steer` / `review` / `job` / `board` / `memory` / `dream` / `recall` / `inspect` / `search` / `events` / `migrate` / `config`）并升级 v4 烟测脚本。
- **准出门禁**：跨进程 SSE 断线重连无丢包无重放重复测试、CLI 全子命令端到端集成测试全绿。

### Slice 5 — `apps/web` 三栏常驻多 Bot 与全双工任务桌面工作台
- [x] 左栏常驻多 Bot 席位切换、运行态脉冲与未读交付徽章（含 `staged` 信号一键 `Promote` 与手动换帧）。
- [x] 中栏跨 Epoch 连续对话流、内嵌 `Inline & Spill` 交付卡片、全双工输入框（Gear 1 `coalesce` / Gear 2 `Enter` 步间 Steer / Gear 3 `Ctrl+Enter` 保前缀抢占 / Gear 4 `Esc` 急停 / 一键中性打包交另一 Bot 独立审阅）。
- [x] 右栏 `BOARD.md` 实时编辑器 + `<live_state>` 看板、Worker 任务台（直投 / 实时流偷看 / 空中纠偏 / 交付处置）、Memory & Dream 审阅面板、按 Bot/Worker/Sidecar 分账的立体计费与 `180k` 冷热折叠水位面板。
- **准出门禁**：前后端全链路交互测试与构建产物零警告验收（已通过，并正式物理删除 `packages/application` 与 `RunBackend.cancel`）。

### Slice 6 — `@mas-chat/sandbox-compute` Ring 1 近存受控算力舱与只读受限 `Programmatic Tool Calling`
- [ ] 新建零厂商 SDK 依赖包 `packages/sandbox-compute`（Layer 1），挂载至 `ToolCapabilityScope = "sandbox_artifact"`，将底层执行器抽象为可插拔 `ComputeRunner` 端口（预留远期 `MicroVmRunner` 升级缝）。
- [ ] 落地借力 OS 与运行时原生隔离原语的双底座零外网执行器：① **Node.js 24 原生权限沙盒底座**（`node --permission --allow-fs-read=<workspace> --allow-fs-write=<workspace> --max-old-space-size=256`，跨 macOS / Linux / Windows 三端 C++ 层一致禁网、禁子进程、锁路径）；② **Python 3 科学/文本底座**（`python3 -I -B` + PEP 578 `sys.addaudithook` 拦截 `socket.*` / `subprocess.*` / 越界 `open`，macOS 叠加系统内置 `/usr/bin/sandbox-exec` 禁网锁路径与 `/usr/sbin/taskpolicy -b` 能效核后台钳制，Linux 叠加 `bwrap --unshare-net` 与进程组清理，Windows 绑定 Job Object，净空 `env`）。
- [ ] 落地宿主侧 `PtcHostBridge`：严格遵循 CQS，复用 `toolHost.executeSdkOperation` **仅向脚本暴露当前角色受权的 `mutability === "read_only"` 工具**（物理屏蔽 `board_patch`、`memory_note`、`worker_spawn` 及未来 `approval_required` 等一切变更动作）；内置单脚本跨桥调用配额、外网请求配额、`stdout`/`stderr` 硬字节上限、挂钟超时与 `stepController.signal` 毫秒级抢占联动，实时广播带 `parentCallId` 的 `KernelEventBus` 子进度事件。
- [ ] 打通工作台持久化目录 `<MAS_CHAT_DATA_DIR>/workspaces/<epochId|jobId>/`（同 Epoch/Job 跨步复用、`reset` 显式净空）与持久产物导出 `<MAS_CHAT_DATA_DIR>/artifacts/<owner>/<file>`（复用 Slice 3.5 已就绪的 Run-Minted `EntityRef` 动态授权闭包与 `recall` `artifact:` 分支），并更新 `prompts/topics/reading-craft.md` 固化「代码定位验算 vs 连续顺读语境」认识论护栏。
- **准出门禁**：沙盒越界打开宿主机文件/联网连接拦截单测、脚本尝试调用非 `read_only` 工具拒绝单测、跨桥调用配额熔断与 Gear 3 `preempt_step` 瞬间杀进程树零僵尸残留单测全绿；§2.4 `sandbox_artifact` 翻转为 `🟢 Live`。

---

## 4. Post-Slice 6 扩展阶梯：Ring 2 原生系统服务借力（Personal Agent → Desktop Super Agent）

待 Slice 5 与 Slice 6 完成 Ring 0–1 核心封板后，系统在不改动微内核与协议表结构的前提下，可按需挂载 [daemon-architecture-design.md](./daemon-architecture-design.md) §5 定义的 Ring 2 原生系统服务适配器（严守 `execFile(..., { shell: false })` 零拼接、敏感路径硬黑名单与零明文密码入上下文铁律）：

1. **无感常驻与秘钥底座增强**：活跃后台任务绑定系统防闲置休眠锁（macOS `caffeinate -i -w <pid>` / Windows `SetThreadExecutionState` / Linux `systemd-inhibit`），配置层可选接入系统钥匙串（Keychain / DPAPI / `secret-tool`）读取 API Key，并提供 `launchd` / `systemd --user` 按需自启模板。
2. **`local_vault_ro`（`vault:` 本地文献与知识仓工具包）**：借力 macOS `mdfind`（Spotlight 毫秒级全文索引）、`textutil`、Apple `Vision` 本地神经引擎 OCR 及 `node:sqlite` 只读模式直连 Zotero/Apple Books 等本地知识库。
3. **`host_telemetry` 与 `ApprovalGate` 带外审批通道**：将只读宿主机健康探针（`vm_stat` / `sysctl` 等固定 `argv` JSON 化）并入 `read_only` PTC 诊断流；对高危宿主机/外部写动作激活第四档 `mutability: "approval_required"`（仅限顶层调用 -> 守护进程挂起 `ApprovalTicket` -> Web 审批卡与系统级 Touch ID / `SecurityAgent` 带外确认执行）。

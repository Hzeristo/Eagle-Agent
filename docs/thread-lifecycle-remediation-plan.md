# Slice 5.8（`5.8.0 → 5.8.4`）：`Thread` 生命周期、对象能力门禁（ocap Facets）、状态主权与异步回流、小模型池及 `PromptRecipe` 分步实施计划

> **执行模式**：手工逐刀拆解、肉眼审计推进（拒绝大跨度批发重写）。每完成一个独立 Step 立即停步，交由人工逐文件审阅 Diff 与测试，确认无误后再进入下一 Step。  
> **关联台账**：对应 [capability-checklist.md](./capability-checklist.md) §1（`Thread` 生命周期、命名、换帧与 `inspect` 对齐）及 §5（`subagent` 跨线程隔离边界与异步回流）；遵守 [AGENTS.md](../AGENTS.md) 全部红线（不在本文手抄冗长 TS 接口签名，契约真源归代码与 `tsc`）。

---

## 1. 现网根因审计汇总（7 处实锤缺陷）

1. **跨线程越权漏洞（[kernel.ts](../packages/daemon-core/src/kernel.ts) / [thread-tools.ts](../packages/daemon-core/src/thread-tools.ts)）**：`subagent` 工具的 `inspectSubagents`、`sendToSubagent`、`abortSubagent` 未限定在 `parent_thread_id = caller.threadId` 命名空间内，直接调用了全局 `dispatchCommand(input.threadId, ...)`，导致任一持 `subagent` 工具的模型可窥探、转向甚至归档无关的常驻根线程。
2. **底层存储裸露与命令入口混杂（[kernel.ts](../packages/daemon-core/src/kernel.ts) / [thread-routes.ts](../apps/daemon/src/routes/thread-routes.ts) / [inspect-routes.ts](../apps/daemon/src/routes/inspect-routes.ts)）**：`DaemonKernel` 对外暴露了 `public readonly stateStore` 与 `journalStore`；`POST /api/threads/:id/commands` 直接用内部 `ThreadCommandSchema` 解码外部请求（允许伪造 `source: "parent"` 或 `autoHop`）；`stateStore.updateThread` 散落在 5 处各自调用。
3. **执行串命名链路断绝**：移除 `turns.jsonl` 内 `session.titled` 后，既无手动改名通道（缺 `PATCH /api/threads/:id`、CLI `thread rename` 与 `title_source` 锁），也失去了非阻塞小模型自动命名池，未手填标题的新建会话永久显示为 `thr_xxxxxxxxxxxx`。
4. **提示词身份硬猜与白板挂载条件错位（[agent-cell.ts](../packages/daemon-core/src/agent-cell.ts) / [kernel.ts](../packages/daemon-core/src/kernel.ts) / [inspect-routes.ts](../apps/daemon/src/routes/inspect-routes.ts)）**：两处重复用 `parentThreadId === null` 二元硬猜读取 `personal-agent.md` 还是 `subagent.md`（无父系统线程如 `Dream` 无法独立配置）；帧首锁 `BOARD.md` 看 `mountPersonalMemory`，轮尾注 `<board_delta>` 却看 `mountWorkingBoardWrite`，只读白板场景前后矛盾。
5. **Subagent 任务授权盲区与挂起丢权限 Bug（[agent-cell.ts](../packages/daemon-core/src/agent-cell.ts)）**：子线程的 `objective`、`rubricRefs` 与初始 `allowedRefs` 从未注入 `frozenInstructions`（模型看不见自己获授的标尺与证据 ID）；中途通过 `Submit.refs` 补发的引用仅存在当次内存临时 `Set`，一旦触发 `ask_parent` 挂起再走 `Resume` 恢复即刻丢失并报 `403 forbidden`。
6. **自动换帧配置空转与 `inspect` 游标失真（[config/src/index.ts](../packages/config/src/index.ts) / [inspect-routes.ts](../apps/daemon/src/routes/inspect-routes.ts)）**：配置层已有的 `frameIdleRolloverMs`（`2h`）与 `frameCeilingChars`（`240k`）在内核中完全未接线；`GET /api/inspect/:threadId` 漏传 `thread.contextStartTurnId` 与默认 `thread.headTurnId`。
7. **`Thread` 状态变更主权撕裂与异步结果逆向回流（[agent-cell.ts](../packages/daemon-core/src/agent-cell.ts) / [run-journal-store.ts](../packages/storage/src/run-journal-store.ts) / [turn-channel.ts](../packages/protocol/src/turn-channel.ts) · Slice 5.8.1 双路 Neon 盲审透视发现）**：`AgentCellEngine` 并非真单实例 Actor，而是用 7 张平行 `Map<ThreadId, ...>` 手工拼凑运行态（导致各分支拆卸不一致，如挂起态 `Rewind` 易漏清 `watches` 与 `parkedFollowUps`）；`.jsonl` 与 SQLite `threads` 拆成两套独立存储并靠 `#lastSealed` 内存暗袋事后捞取；`TurnChannel` 轮转 `turnId`（`coalesce / fallback`）未通过返回值上交权威 ID，且子线程汇合、后台自动命名等异步计算缺少带纪元凭证（Epoch Witness）的统一结果回流入口。

---

## 2. 微切片分步方案（Slice `5.8.0 → 5.8.4`，逐片盲审与人工验收）

### Slice 5.8.0（Step 0 · 已完成）— 13-Gate 编码治理棘轮与双路 Gemini 4 Neon 盲审套件（`step-audit`）

- **核心原则**：在动任何业务代码之前，先把「深模块与 Parnas 信息隐藏、闭合世界净切反遮蔽、反 Codex 空转假校验、严格 DIP / SoC / CQS / CQRS」全部硬化为死编译门禁，对存量历史违规点建立**双向只减不增基线棘轮（`assertShrinkOnlyBaseline`）**——新增 `1` 处违规即刻报错，后续 Step 每消掉 `1` 处旧债必须同步从基线剔除。
- **已落盘改动**：
  1. **[tsconfig.base.json](../tsconfig.base.json)**：全局开启 `noUnusedLocals`、`noUnusedParameters`、`noImplicitOverride`、`noImplicitReturns`、`noFallthroughCasesInSwitch`（清理全仓 6 处未读局部导入与隐式返回），并由 Gate 5 永久锁死全部 8 项严格编译标志。
  2. **[architecture-dag.test.ts](../packages/protocol/src/architecture-dag.test.ts)（新增 Gates 10–13，均附合成 AST 自检单测）**：
     - **Gate 10（Deep Modules & Information Hiding）**：锁死 `@mas-chat/daemon-core` 对 `@mas-chat/storage` 的唯一宿主地位（10a）、禁止跨包重导出与 `Layer 1–4` 玻璃盒未消费导出（10b）、强制协调器 `*Store` 属性 `#private` 与禁止 `apps/*` 直触 `inspectSessionContext / readPrompt* / isErrnoCode`（10c）、强制多阶段生命周期宿主 `private constructor` 与禁止全可选 `Update*Patch` 宽表补丁袋（10d）、禁止 `DaemonKernel` 1:1 透传胶水方法（10e）；
     - **Gate 11（Zero Syntactic Theater & 100% Liveness）**：禁止尾部 `_param` 与业务端口任意位置 `_param` 吞参（当场锁住 `evaluateGateImmediate._watcherId`）、强制 `create*ToolPack` 端口方法对多字段入参解构（锁住 `sendToSubagent(input)` 等 6 处整包漏读隐患）、锁死 `AppConfig` / `DaemonRuntimeConfig` 100% 字段消费活性（锁住 `frameIdleRolloverMs` 等 3 项未接线配置）、禁止 `{ ok: Schema.Boolean } + strictReturns: false` 空壳返回 Schema；
     - **Gate 12（Closed-World Anti-Masking & ocap）**：禁止 `apps/*` 引入内部特权 `ThreadCommandSchema`（12a）、零容忍 `actorRole / isAdmin / bypassAuth` 伪角色鉴权参数（12b）、禁止内部游标/归属/策略契约用 `?:` 遮蔽漏传（12c，强制显式 `T | null`）；
     - **Gate 13（Strict CQS, CQRS & Pure-Algebra SoC）**：锁死 HTTP `GET` 路由与存储/记忆/内核全部读查询方法 `100%` 零磁盘/SQLite/命令写副作用，锁死 `@mas-chat/protocol` 纯状态机/折叠/投影模块与有状态并发原语物理隔离。
  3. **[AGENTS.md](../AGENTS.md)**：正式写入上述四大编码铁律并对齐 AST Gates 1–13。

---

### Slice 5.8.1（Step 1 · 外围边界已就绪）— 存储句柄私有化、外围对象能力门禁句柄（ocap Facets）与执行串手动重命名（Storage Custody, Outer ocap Facets & Thread Rename）

- **核心原则**：**绝不引入伪造的 `role` 字段做运行时 `if/else` 角色对比**；先在存储、协议与 HTTP/CLI/Web 边界按调用方入口配发窄能力对象（Facet），斩断跨线程越权与外部伪造字段；`AgentCellEngine` 内部的单写者状态主权与异步结果回流重构不在此步糊补丁，完整移交 `Slice 5.8.2` 正本清源。
- **涉及模块与具体改动**：
  1. **`@mas-chat/protocol` & `@mas-chat/storage`**：
     - Schema v5 `threads` 表补充 `title_source TEXT`（`'auto' | 'user' | NULL`）；`ThreadsRepo` 移除宽表 `UpdateThreadPatch`，落地 `getOwnedChildThread(parentThreadId, childThreadId)`、`setUserTitle` 与乐观条件写 `trySetAutoTitle(threadId, title)`（SQL 硬约束 `WHERE thread_id = ? AND (title IS NULL OR title_source != 'user')`）。
     - 拆分面向外部 HTTP/CLI/Web 的 `UserThreadCommandSchema`（物理剔除 `source`、`autoHop` 与 `actorId` 字段）。
  2. **`@mas-chat/daemon-core`（外围能力边界）**：
     - 将 `DaemonKernel` 的 5 个 `*Store` 全部改为 `#private`，收敛原子启动工厂 `DaemonKernel.boot()`，清理 92 项 AST 历史基线违规。
     - 配发外围隔离句柄：`ParentSubagentFacet` & `OwnedChildFacet`（闭包锁死 `parentId`，根线程/兄弟线程/自身越界一律报 `unknown_subagent`；无 `rewind`、无 `rename`）、`UserWorkbenchFacet`（承载 `createRootThread`、全状态零阻塞 `renameThread`、唯一 `Rewind` 入口与受管读写查询）及 `AutoTitleSink`。
  3. **`apps/daemon`、`apps/cli` & `apps/web`**：
     - `apps/daemon` 彻底卸除 `@mas-chat/storage` 依赖，新增 `PATCH /api/threads/:id`（`{ title }`）；`apps/cli` 新增 `thread rename <threadId> <title>`；`apps/web` 对接 `UserThreadCommand` 与 `renameThread`。
- **本步验收判据（停步人工审阅点 #1）**：
  - 根线程与子线程工具越界访问根线程、外族子线程、父线程或兄弟子线程（含混合汇合门）单测 `100%` 报 `unknown_subagent`；
  - `Running`、`Suspended` 与 `Archived` 状态下执行 `PATCH /api/threads/:id` 与 CLI `thread rename` 零延迟生效，且 SSE 广播完整保留实时运行态与前缀缓存；
  - `pnpm run typecheck` 与全量单测（含 AST Gates 1–13）全绿。

---

### Slice 5.8.2（Step 2 · 新增插入）— `Thread` 状态变更主权收敛、单一 `ThreadLedger` 与异步计算结果回流（`Thread` State Authority & Async Result Ingress）

- **核心原则**：彻底拆解 `1,880` 行的散装 `Map` 上帝类 `AgentCellEngine`，建立**「单一持久账本 `ThreadLedger` + 真单实例 `AgentCell` 唯一状态写者 + 带纪元凭证（Epoch Witness）的闭合异步结果回流代数」**——禁止任何外部模块或工具回调绕过 `AgentCell` 偷改 `threads / .jsonl` 或逆向 `runtime.runPromise` 重入。
- **涉及模块与具体改动**：
  1. **`@mas-chat/protocol` & `@mas-chat/storage`（权威 `turnId` 直返与去暗袋化）**：
     - `CellBurstOutcome` 各分支显式携带历经 Gear 1 `coalesce_restart` / `transport_fallback` 后的**最终权威 `turnId`** 与封盘 `TurnCommittedRecord`，使 `TurnChannel` 成为纯粹上报进度与结果的执行算子（零 `runtime.runPromise` 逆向写库回调）。
     - 删除 `RunJournalStore.#lastSealed` / `takeLastSealedTurn` 内存可变暗袋；封轮方法直接按值返回 `TurnCommittedRecord | undefined`。
  2. **`@mas-chat/daemon-core`（新建 `thread-ledger.ts` 与真单实例 `agent-cell.ts` + `cell-registry.ts`）**：
     - **单一持久账本 `ThreadLedger`**：合并封装 `StateStore`（`threads / turns_fts / usage_ledger / entity_edges / thread_watches`）与 `RunJournalStore`（`turns.jsonl / inflight.json`）的多介质写序列（建串先落 `.jsonl` 再入库防孤儿行；任何完结/取消/故障/重启结轮必经唯一原子提交入口 `commitSealedTurn`，物理根绝“只封 `.jsonl` 漏写 SQLite/SSE”）。
     - **真单实例 `AgentCell` 与单一 `SubscriptionRef<ThreadSummarySnapshot>` 真源**：`AgentCellRegistry` 仅维护按需激活的 `Map<ThreadId, AgentCell>`（`Idle / Suspended / Archived` 态自动析构归零，严格占 `0` Fiber / `0` Queue），消除 7 张平行 `Map` 手工同步与全局互斥补丁；单一快照真源同时持有标题/游标元数据与实时 `CellState`，并由统一的生命周期拆卸函数（`teardownActiveOrSuspended`）一次性清理 `watches / parkedFollowUps / controller`。
     - **闭合异步计算结果回流代数（`ThreadAsyncIngress`）**：所有脱离当前执行纤程的异步结果——① 单轮 `BurstProgress / BurstOutcome`、② `await_threads` 监听器的 `WatchConverged / WatchTimedOut(watchId, turnId, callId)`、③ 脱钩后台子线程完结/提问回推信号 `ChildSettled`（带 `autoHop` 核算）、④ 后台无状态任务结果（如 `AuxTitleCandidate(threadId, sourceTurnId, title, usage)`）——统一携带因果纪元凭证 `(turnId / callId / watchId)` 投递至 `AgentCell` 状态机；若目标线程在异步等待期间已发生 `Rewind / Cancel / Archive` 导致纪元推进，旧回流结果按 `StaleEpochIgnored` 确定性丢弃，零幽灵覆写。
- **本步验收判据（停步人工审阅点 #2）**：
  - `coalesce_restart` 与 `transport_fallback` 轮转 `turnId` 后转入 `Suspended / Failed / Completed` 全路径 `turnId`、`inflight.json`、`threads.head_turn_id` 与 SSE 事件 `100%` 一致；
  - 对处于 `Suspended(AwaitingThreads | AskingParent)` 的线程执行 `Rewind / Interrupt / Archive` 后，在途异步 `watch` 或迟到 `ResolveCall` 回流 `100%` 命中纪元失效安全丢弃（零残留 `thread_watches`、零幽灵唤醒）；
  - 通过 `effect/Arbitrary` 随机并发交织属性测试（`Submit / Steer / Preempt / Rename / AutoTitle / WatchConverge / Rewind / Archive`）验证内存 `ThreadSummarySnapshot`、`state.sqlite` 与 `turns.jsonl` 三方零分叉，且双路 Gemini 4 Neon 盲审全绿。

---

### Slice 5.8.3（Step 3 · 原 `5.8.2` 顺延）— 受管异步无状态小模型池（`AuxModelPool`）与首轮零阻塞自动命名（Managed `AuxModelPool` & Non-Blocking Auto-Title）

- **核心原则**：无状态轻量模型调用（首轮自动命名、后续 Slice 6 `llm_map`、Slice 9 初筛）绝不阻塞主轮次封盘与 `TurnCommitted` 推送，绝不污染 `turns.jsonl`，受全局并发信号量与根 `Scope` 统辖，完成结果直接走 `Slice 5.8.2` 的 `ThreadAsyncIngress.AuxTitleCandidate` 原子回流并 `100%` 记入 `usage_ledger`。
- **涉及模块与具体改动**：
  1. **`@mas-chat/config` & [`.env.example`](../.env.example)**：
     - 新增可选 `MAS_CHAT_AUX_MODEL`（默认在配置了 Gemini Key 时取 `gemini-4-hydrogen`，仅配置 OpenAI Key 时回退至对应轻量模型，设为 `off` 显式关闭）。
  2. **`@mas-chat/protocol`、`@mas-chat/runtime-openai`、`@mas-chat/runtime-gemini` & `@mas-chat/backends`**：
     - 在双端 Runtime 复用既有 HTTP/2 Keep-Alive / SDK 客户端池，暴露极薄的单发无状态文本生成端口 `generateStatelessText`（固定 `background: false`、零工具、最低推理档位 `thinkingLevel: "low"` / `reasoningEffort: "minimal"`，防止 `thought` token 挤爆短输出上限）。
  3. **`@mas-chat/daemon-core`（新建 `aux-model-pool.ts` 并接入首轮完结回流切面）**：
     - 构建绑定 `DaemonKernel` 根 `Scope` 的 `AuxModelPool`（`private constructor` + 原子作用域工厂）：内置 `Effect.Semaphore(4)` 并发阀门与 `FiberMap<string>` 去重后台纤程托管（`kernel.close()` 自动中断回收在途请求）。
     - 当未命名的常驻根执行串（`parentThreadId === null && !thread.title`）完成首轮（`status === "completed"`）时：**在 `turns.jsonl` 落盘且 `TurnCommitted` 已发出之后**，向 `AuxModelPool` 异步派生 `autotitle:${threadId}` 任务（对主链路 `0 ms` 延迟）；返回后封装为 `AuxTitleCandidate` 回流至目标 `Thread`（无条件记入 `usage_ledger`，标题经 `title_source` 乐观守卫更新并广播）。
- **本步验收判据（停步人工审阅点 #3）**：
  - 验证首轮 `TurnCommitted` 在小模型慢响应挂起期间已先行返回；
  - 验证小模型返回前若人类已调 `renameThread`（或线程已归档/改名），消耗照常入账而标题被原子丢弃、绝不覆盖人工标题；
  - 验证异常或超时不影响主线程状态，且双路 Neon 盲审全绿。

---

### Slice 5.8.4（Step 4 · 原 `5.8.3` 顺延）— 声明式单线程 `PromptRecipe` 上下文组装器、授权持久化与自动换帧（`PromptRecipe` Context Assembler & Auto-Rollover）

- **核心原则**：在 `Slice 5.8.2` 理顺的 `AgentCell` + `ThreadLedger` 之上，将单线程提示词与输入信封拼装彻底剥离为声明式 `PromptRecipe`（每个 Section 自主声明落位 `frame_prefix` 或 `turn_tail`），由同一套纯组装管线同时驱动在线推理与 `/api/inspect/:id` 离线诊断，并为后续按需插入时间锚点或沙盒类型桩留好配置化插槽。
- **涉及模块与具体改动**：
  1. **`@mas-chat/protocol` & `@mas-chat/storage`**：
     - `ThreadMountPolicy` 增加显式 `promptProfile: "personal_agent" | "subagent" | "dream"` 与正交 `mountWorkingBoardRead: boolean`（解开 `mountPersonalMemory` 与 `mountWorkingBoardWrite` 的历史错配）。
  2. **`@mas-chat/daemon-core`（新建独立 `thread-context.ts` 收敛 `live-state.ts` 与帧/轮拼装逻辑）**：
     - 定义由有序 `ContextSection` 构成的 `PromptRecipe` 管线（区分帧首只算一次锁入 `frozenInstructions` 的 `frame_prefix` 与每轮/每次恢复动态生成的 `turn_tail`）：
       - `base_prompt`（`frame_prefix`）：严格按 `promptProfile` 取提示词模板，彻底删除 `parentThreadId === null` 二元猜测；
       - `thread_mandate`（`frame_prefix` + `turn_tail`）：帧首将 `objective`、`rubricRefs` 与初始 `allowedRefs` 格式化锁入前缀（修复 Subagent 看不见标尺与授权引用的盲区）；轮中 `Submit.refs` 补发新引用时，**先经 `ThreadLedger` 单调并入 `thread.mountPolicy.allowedRefs` 持久化落库**（根治 `ask_parent` 挂起 `Resume` 恢复后 `403` 丢权限 Bug），再在 `turn_tail` 输出增量授权提示；
       - `personal_memory`（`frame_prefix`）：当 `mountPersonalMemory === true` 时挂载 `<memory_index>`；
       - `working_board`（`frame_prefix` + `turn_tail`）：当 `mountWorkingBoardRead === true` 时，帧首挂载 `<working_board rev="R0">` 并记录初始水位，轮尾（统一覆盖 `Start` 与 `Resume`）按水位差注入 `<board_delta>`；
       - `live_subagents`（`turn_tail`）：存在在途子线程时注入 `<live_state>`，否则严格 `0` 字节；
       - *(模块化预留)*：后续客观时间锚点或沙盒 SDK 类型桩仅需新增独立 `ContextSection` 注册入对应 Recipe，无需改动 `AgentCell`。
     - 接通自动换帧纯判定 `shouldRolloverFrame`：激活已闲置的 `frameIdleRolloverMs`（根线程静默超阈值且白板/记忆已推进）与 `frameCeilingChars`（单帧明文超 `240k` 硬顶）。
     - `UserWorkbenchFacet.inspectThreadContext` 统一复用该组装器。
- **本步验收判据（停步人工审阅点 #4）**：
  - Subagent 首帧明确包含 `objective / rubricRefs / allowedRefs`，且中途追加 `Submit.refs` 后经历 `ask_parent -> Suspended -> ResolveCall -> Resume`（含跨重启）仍可正常 `recall`；
  - 只读白板策略可正常获取帧首白板与轮尾 `<board_delta>` 且不暴露白板写工具；
  - `TestClock` / 受控时钟验证 `2h` 静默变更换帧与 `240k` 字符硬顶自动换帧生效，`/api/inspect/:id` 与真实出站请求 `100%` 一致，同步勾选 [capability-checklist.md](./capability-checklist.md) 对应已完成项。

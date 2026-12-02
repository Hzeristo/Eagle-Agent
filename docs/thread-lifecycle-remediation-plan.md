# Slice 5.8（`5.8.0 → 5.8.3`）：`Thread` 生命周期、对象能力门禁（ocap Facets）、异步小模型池与 `PromptRecipe` 分步实施计划

> **执行模式**：手工逐刀拆解、肉眼审计推进（拒绝大跨度批发重写）。每完成一个独立 Step 立即停步，交由人工逐文件审阅 Diff 与测试，确认无误后再进入下一 Step。  
> **关联台账**：对应 [capability-checklist.md](./capability-checklist.md) §1（`Thread` 生命周期、命名、换帧与 `inspect` 对齐）及 §5（`subagent` 跨线程隔离边界）；遵守 [AGENTS.md](../AGENTS.md) 全部红线（不在本文手抄冗长 TS 接口签名，契约真源归代码与 `tsc`）。

---

## 1. 现网根因审计汇总（6 处实锤缺陷）

1. **跨线程越权漏洞（[kernel.ts](../packages/daemon-core/src/kernel.ts) / [thread-tools.ts](../packages/daemon-core/src/thread-tools.ts)）**：`subagent` 工具的 `inspectSubagents`、`sendToSubagent`、`abortSubagent` 未限定在 `parent_thread_id = caller.threadId` 命名空间内，直接调用了全局 `dispatchCommand(input.threadId, ...)`，导致任一持 `subagent` 工具的模型可窥探、转向甚至归档无关的常驻根线程。
2. **底层存储裸露与命令入口混杂（[kernel.ts](../packages/daemon-core/src/kernel.ts) / [thread-routes.ts](../apps/daemon/src/routes/thread-routes.ts) / [inspect-routes.ts](../apps/daemon/src/routes/inspect-routes.ts)）**：`DaemonKernel` 对外暴露了 `public readonly stateStore` 与 `journalStore`；`POST /api/threads/:id/commands` 直接用内部 `ThreadCommandSchema` 解码外部请求（允许伪造 `source: "parent"` 或 `autoHop`）；`stateStore.updateThread` 散落在 5 处各自调用。
3. **执行串命名链路断绝**：移除 `turns.jsonl` 内 `session.titled` 后，既无手动改名通道（缺 `PATCH /api/threads/:id`、CLI `thread rename` 与 `title_source` 锁），也失去了非阻塞小模型自动命名池，未手填标题的新建会话永久显示为 `thr_xxxxxxxxxxxx`。
4. **提示词身份硬猜与白板挂载条件错位（[agent-cell.ts](../packages/daemon-core/src/agent-cell.ts) / [kernel.ts](../packages/daemon-core/src/kernel.ts) / [inspect-routes.ts](../apps/daemon/src/routes/inspect-routes.ts)）**：两处重复用 `parentThreadId === null` 二元硬猜读取 `personal-agent.md` 还是 `subagent.md`（无父系统线程如 `Dream` 无法独立配置）；帧首锁 `BOARD.md` 看 `mountPersonalMemory`，轮尾注 `<board_delta>` 却看 `mountWorkingBoardWrite`，只读白板场景前后矛盾。
5. **Subagent 任务授权盲区与挂起丢权限 Bug（[agent-cell.ts](../packages/daemon-core/src/agent-cell.ts)）**：子线程的 `objective`、`rubricRefs` 与初始 `allowedRefs` 从未注入 `frozenInstructions`（模型看不见自己获授的标尺与证据 ID）；中途通过 `Submit.refs` 补发的引用仅存在当次内存临时 `Set`，一旦触发 `ask_parent` 挂起再走 `Resume` 恢复即刻丢失并报 `403 forbidden`。
6. **自动换帧配置空转与 `inspect` 游标失真（[config/src/index.ts](../packages/config/src/index.ts) / [inspect-routes.ts](../apps/daemon/src/routes/inspect-routes.ts)）**：配置层已有的 `frameIdleRolloverMs`（`2h`）与 `frameCeilingChars`（`240k`）在内核中完全未接线；`GET /api/inspect/:threadId` 漏传 `thread.contextStartTurnId` 与默认 `thread.headTurnId`。

---

## 2. 微切片分步方案（Slice `5.8.0 → 5.8.3`，逐片盲审与人工验收）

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

### Slice 5.8.1（Step 1）— 存储句柄私有化、四大对象能力门禁句柄（ocap Facets）与执行串手动重命名（Storage Custody, ocap Facets & Thread Rename）

- **核心原则**：**绝不引入伪造的 `role` 字段做运行时 `if/else` 角色对比**；直接按调用方生命周期与物理入口配发不同方法集的窄能力对象（Facet），让越权动作在类型与闭包层面物理不可调用、不可寻址。
- **涉及模块与具体改动**：
  1. **`@mas-chat/protocol` & `@mas-chat/storage`**：
     - Schema v5 `threads` 表补充 `title_source TEXT`（`'auto' | 'user' | NULL`）；`ThreadsRepo` 增加带归属过滤的 `getOwnedChildThread(parentThreadId, childThreadId)` 与乐观条件写 `setAutoTitleIfUntitled(threadId, title)`（SQL 硬约束 `WHERE thread_id = ? AND (title IS NULL OR title_source != 'user')`）。
     - 拆分面向外部 HTTP/CLI 的 `UserThreadCommandSchema`（物理剔除 `source` 与 `autoHop` 字段，防外部报文伪造内部来源）。
  2. **`@mas-chat/daemon-core`（封装唯一写闸门，派生 4 类隔离 Facet）**：
     - 将 `DaemonKernel` 的 `stateStore` 与 `journalStore` 改为 `#private`，`threads` 表一切写操作收拢至 `AgentCellEngine` 内部。
     - 按生命周期配发 4 个隔离句柄：
       - **`TurnBurstFacet`（单轮执行期闭包句柄）**：绑定固定 `(threadId, turnId)`，无 `threadId` 入参，仅暴露本轮步进状态上报与封轮游标推进，随 `runScopedCellBurst` `Scope` 关闭即销毁。
       - **`ParentSubagentFacet` & `OwnedChildFacet`（父线程 `ToolHost` 闭包句柄）**：构造时闭死 `parentId`；`spawnChild` 内部写死 `parentThreadId = parentId`；存量子线程操作必须先经 `getOwnedChildThread(parentId, childId)` 解析出 `OwnedChildFacet`（根线程或他人子线程物理不可寻址，直接报 `unknown_subagent`），且 `OwnedChildFacet` 仅暴露 `submitFromParent / interruptFromParent / archiveChild / inspect` 四个方法（无 `rewind`、无 `rename`）。
       - **`AutoTitleSink`（后台自动命名唯一写口）**：仅含单方法 `trySetAutoTitle(threadId, title)`，条件写成功后合并内存最新 `SubscriptionRef<CellState>` 发射 `WorkspaceEvent.ThreadStateChanged`。
       - **`UserWorkbenchFacet`（回环鉴权工作台句柄）**：供 HTTP 路由调用，承载 `createRootThread`、`renameThread`（硬编码 `titleSource = "user"`，在 `Idle / Running / Archived` 任意状态立即生效并结合内存实时 `SubscriptionRef` 广播，不阻塞在途流、不破前缀缓存）、全仓唯一的 `rewindThread`，以及用户态 `submit / interrupt / resolve / archive` 与只读查询/诊断方法。
  3. **`apps/daemon` & `apps/cli`**：
     - `thread-routes.ts` 改为消费 `UserWorkbenchFacet`，新增 `PATCH /api/threads/:id`（`{ title }`）；`inspect-routes.ts` 改为调 `UserWorkbenchFacet.inspectThreadContext`（彻底斩断 `apps/daemon` 对 `stateStore` 的直触）。
     - `apps/cli` `thread-cmd.ts` 新增 `thread rename <threadId> <title>`。
- **本步验收判据（停步人工审阅点 #1）**：
  - 子线程工具越界访问根线程或兄弟线程单测 `100%` 报 `unknown_subagent`；
  - `Running` 与 `Archived` 状态下执行 `PATCH /api/threads/:id` 与 CLI `thread rename` 零延迟生效，且 SSE 广播不丢失实时 `Running { stepIndex, wchan, retired }`；
  - `pnpm run typecheck` 与全量单测（含 AST Gates 1–9）全绿。

---

### Slice 5.8.2（Step 2）— 受管异步无状态小模型池（`AuxModelPool`）与首轮零阻塞自动命名（Managed `AuxModelPool` & Non-Blocking Auto-Title）

- **核心原则**：无状态轻量模型调用（首轮自动命名、后续 Slice 6 `llm_map`、Slice 9 初筛）绝不阻塞主轮次封盘与 `TurnCommitted` 推送，绝不污染 `turns.jsonl`，受全局并发信号量与根 `Scope` 统辖，且真实 Token 开销 `100%` 记入 `usage_ledger`。
- **涉及模块与具体改动**：
  1. **`@mas-chat/config` & [`.env.example`](../.env.example)**：
     - 新增可选 `MAS_CHAT_AUX_MODEL`（默认在配置了 Gemini Key 时取 `gemini-4-hydrogen`，仅配置 OpenAI Key 时回退至对应轻量模型，设为 `off` 显式关闭）。
  2. **`@mas-chat/protocol`、`@mas-chat/runtime-openai`、`@mas-chat/runtime-gemini` & `@mas-chat/backends`**：
     - 在双端 Runtime 复用既有 HTTP/2 Keep-Alive / SDK 客户端池，暴露极薄的单发无状态文本生成端口 `generateStatelessText`（固定 `background: false`、零工具、最低推理档位 `thinkingLevel: "low"` / `reasoningEffort: "minimal"`，防止 `thought` token 挤爆短输出上限）。
  3. **`@mas-chat/daemon-core`（新建 `aux-model-pool.ts` 并接入首轮完结切面）**：
     - 构建绑定 `DaemonKernel` 根 `Scope` 的 `AuxModelPool`：内置 `Effect.Semaphore(4)` 并发阀门与 `FiberMap<string>` 去重后台纤程托管（`kernel.close()` 自动中断回收在途请求）。
     - 当未命名的常驻根执行串（`parentThreadId === null && !thread.title`）完成首轮（`status === "completed"`）时：**在 `turns.jsonl` 落盘且 `TurnCommitted` 已发出之后**，向 `AuxModelPool` 异步派生 `autotitle:${threadId}` 任务（对主链路 `0 ms` 延迟）；返回后先将消耗记入 `usage_ledger`，清洗单行标题后交由 Step 1 的 `AutoTitleSink.trySetAutoTitle` 乐观写回（异常或超时静默忽略）。
- **本步验收判据（停步人工审阅点 #2）**：
  - 验证首轮 `TurnCommitted` 在小模型慢响应挂起期间已先行返回；
  - 验证小模型返回前若人类已调 `renameThread`，小模型结果被 `AutoTitleSink` 原子丢弃、绝不覆盖人工标题；
  - 验证小模型消耗准确落入 `usage_ledger`，且异常/超时不影响主线程状态。

---

### Slice 5.8.3（Step 3）— 声明式单线程 `PromptRecipe` 上下文组装器、授权持久化与自动换帧（`PromptRecipe` Context Assembler & Auto-Rollover）

- **核心原则**：将单线程提示词与输入信封拼装从 `AgentCellEngine` 控制流中彻底剥离为声明式 `PromptRecipe`（每个 Section 自主声明落位 `frame_prefix` 或 `turn_tail`），由同一套组装逻辑同时驱动在线推理与 `/api/inspect/:id` 离线诊断，并为后续按需插入时间锚点或沙盒类型桩留好配置化插槽。
- **涉及模块与具体改动**：
  1. **`@mas-chat/protocol` & `@mas-chat/storage`**：
     - `ThreadMountPolicy` 增加显式 `promptProfile: "personal_agent" | "subagent" | "dream"` 与正交 `mountWorkingBoardRead: boolean`（解开 `mountPersonalMemory` 与 `mountWorkingBoardWrite` 的历史错配）。
  2. **`@mas-chat/daemon-core`（新建独立 `thread-context.ts` 收敛 `live-state.ts` 与 `agent-cell.ts` 拼装逻辑）**：
     - 定义由有序 `ContextSection` 构成的 `PromptRecipe` 管线（区分帧首只算一次锁入 `frozenInstructions` 的 `frame_prefix` 与每轮/每次恢复动态生成的 `turn_tail`）：
       - `base_prompt`（`frame_prefix`）：严格按 `promptProfile` 取提示词模板，彻底删除 `parentThreadId === null` 二元猜测；
       - `thread_mandate`（`frame_prefix` + `turn_tail`）：帧首将 `objective`、`rubricRefs` 与初始 `allowedRefs` 格式化锁入前缀（修复 Subagent 看不见标尺与授权引用的盲区）；轮中 `Submit.refs` 补发新引用时，**先单调并入 `thread.mountPolicy.allowedRefs` 持久化落库**（根治 `ask_parent` 挂起 `Resume` 恢复后 `403` 丢权限 Bug），再在 `turn_tail` 输出增量授权提示；
       - `personal_memory`（`frame_prefix`）：当 `mountPersonalMemory === true` 时挂载 `<memory_index>`；
       - `working_board`（`frame_prefix` + `turn_tail`）：当 `mountWorkingBoardRead === true` 时，帧首挂载 `<working_board rev="R0">` 并记录初始水位，轮尾（统一覆盖 `Start` 与 `Resume`）按水位差注入 `<board_delta>`；
       - `live_subagents`（`turn_tail`）：存在在途子线程时注入 `<live_state>`，否则严格 `0` 字节；
       - *(模块化预留)*：后续客观时间锚点或沙盒 SDK 类型桩仅需新增独立 `ContextSection` 注册入对应 Recipe，无需改动 `AgentCellEngine`。
     - 接通自动换帧纯判定 `shouldRolloverFrame`：激活已闲置的 `frameIdleRolloverMs`（根线程静默超阈值且白板/记忆已推进）与 `frameCeilingChars`（单帧明文超 `240k` 硬顶）。
     - `UserWorkbenchFacet.inspectThreadContext` 统一复用该组装器并传入 `thread.contextStartTurnId` 与默认 `thread.headTurnId`。
- **本步验收判据（停步人工审阅点 #3）**：
  - Subagent 首帧明确包含 `objective / rubricRefs / allowedRefs`，且中途追加 `Submit.refs` 后经历 `ask_parent -> Suspended -> ResolveCall -> Resume` 仍可正常 `recall`；
  - 只读白板策略可正常获取帧首白板与轮尾 `<board_delta>` 且不暴露白板写工具；
  - `TestClock` / 受控时钟验证 `2h` 静默变更换帧与 `240k` 字符硬顶自动换帧生效，且 `/api/inspect/:id` 在换帧与 `Rewind` 后与真实出站请求 `100%` 一致；
  - 同步勾选 [capability-checklist.md](./capability-checklist.md) 对应已完成项。

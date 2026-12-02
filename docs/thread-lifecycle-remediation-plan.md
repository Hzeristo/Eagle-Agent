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

### Slice 5.8.2（Step 2 · 分 `5.8.2a` / `5.8.2b` 两小刀推进）— `Thread` 整体耦合状态代数、三域一致性、单发 `Step` 纪元回流与常驻 `AgentCell`（`Thread` Coupled State Algebra, Single-Step Ingress & Resident `AgentCell`）

- **核心原则**：拒绝继续靠新增互斥锁、内部回调 Facet、二道贩子协调器或手工清理清单维持旧引擎——重新确立四大基础语义：
  1. **`Thread` 整体合法状态代数（`Identity × TitleState × AuthorizedRefs × TrajectoryState`）**：
     - 将静态拓扑与动态授权物理拆开：不可变 `ThreadIdentity`（创建时一次性绑定 `threadId / parentThreadId / sourceTurnRef / binding / objective / maxToolRounds / createdAt` 及静态能力布尔开关 + `rubricRefs`）+ `ThreadTitleState`（`Untitled | AutoTitled | UserTitled`）+ 单调持久授权集 `authorizedRefs: ReadonlySet<EntityRef> | null`（随创建、`Submit.refs`、`Suspended -> Running` 恢复补发 `refs` 及纪元命中的 `ToolStep.mintedRefs` 单调并入）+ **耦合轨迹状态 `TrajectoryState`**；
     - 顶层运行态从 5 态精简为 **4 态（`Idle | Running | Suspended | Archived`，砍除冗余顶层 `Queued`）**，并在纯跃迁守卫中强制 `SuspendReason` 与 `ThreadIdentity` 对齐（`AskingParent` 仅限 `parentThreadId !== null`；`AskingUser` 仅限 `parentThreadId === null`；`AwaitingThreads` 仅限 `mountSubagentControl === true`；`AwaitingApproval` 仅限 `mountApprovalGate === true`）；
     - 历史位置与上下文帧合体为只读基座 **`CommittedBase`**：`Genesis`（0 轮：无 `headTurnId`、无 `ContextFrame`） | `Branched { headTurnId, turnCount, frame: SealedFrame | RolloverArmed }`；`Running / Suspended` 内嵌只读冻结的 `base`，所有未完结换帧、折叠水位与白板水位均存于 `draft.framePlan`（`OpenFreshFrame | AdvanceSealedFrame`），**唯有 `completed` 结轮才原子前滚 `base`**（`cancelled / failed / incomplete / coalesce` 仅写 `turns.jsonl` 旁支审计叶子并幂等入账 `usage_ledger`，绝不污染主干或摧毁旧帧缓存；UI 是否附加展示末尾失败/取消叶子由只读投影层正交独立决定）；
     - 每条主干 `TurnCommittedRecord` 自包含当轮帧坐标（`startTurnId`、`instructions`、`foldedThroughTurnId`、`seenBoardRev`），使任意历史节点 `Rewind(T)` 可 1:1 精确还原当时的 `SealedFrame`。
  2. **常驻轻量 `AgentCell` ⊕ 三类一致性边界（不搞 Orleans 闲置驱逐，不为本机 SQLite 造伪异步同步协议）**：
     - 每个 `Thread` 对应常驻内存的轻量 `AgentCell`（持有单一完整真源 `SubscriptionRef<Thread>`、**全生命周期严格单调递增不回拨的 `stepEpoch / watchEpoch`** 及单线程 1-permit 串行转换门），在 `Idle / Suspended / Archived` 时天然占 `0` Fiber / `0` Socket / `0` Timer；
     - **域 1（`Thread` 内存态）**门内严格单线程串行确定性转换；**域 2（跨重启持久事实：`turns.jsonl + inflight.json + state.sqlite`）**直接在门内当场同步提交完结后再发布 `SubscriptionRef` 与 `WorkspaceEvent`（流式 `TurnStreamDelta` 与流内高频 `wchan` 非持久事实，零写 SQLite，消灭全局 `#statePublishMutex`）；**域 3（外部网络流、工具子进程与小模型）**异步最终一致收敛，回流凭 `(turnId, stepEpoch)` 双重校验（每纪元至多触发一次状态迁移；迟到回流 `0` 状态变更丢弃，`usage_ledger` 按 `(thread_id, turn_id, step_epoch)` 幂等防重计费）。
  3. **单发 `Step` 回流彻底到底 + 异步失效 ≠ 撤销下的「工具自包含四铁律」**：
     - 彻底退役长协程 `TurnChannel`、`Burst`（`runScopedCellBurst` / `YieldGateSignal`）、`Attempt` 换号循环、影子 8 态 `TurnStateMachine`、`TurnChannelController`、`TurnBurstFacet`、`JournalCommitSink` 与 `mintAuthorizedRef` 旁路回调；运行期唯一异步执行粒度为同构单发 **`Step`**（`ModelStep | ToolStep | WatchStep | AuxStep`）；
     - **远端取消内聚于 `runModelStep`**：由 `runModelStep` 自身的 `Scope` 终结器（`Effect.onInterrupt`）对已获 `responseId` 执行有界 `adapter.cancelStep(responseId)` 并产出唯一终态结算，杜绝刚诞生的远端后台任务漏杀成孤儿及双头取消竞态；
     - **清剿破坏工具自包含的吸引子**：① 凡返回 `ToolOutcome.Deferred` 的工具在返回前必须 `100%` 零持久写（`thread_watches` 及未来 `approval_tickets` 一律在 `Thread` 进入/离开 `Suspended` 时随 `saveThreadSnapshot` 同事务原子物化与核销）；② `runToolBatchStep` 仅收只读快照并按值回流 `mintedRefs / retiredDelta`；③ `board_patch` 靠未推进的 `CommittedBase.seenBoardRev` 下轮自动补 `<board_delta>`，父线程 `Archive` 级联归档未完结子线程；④ 对外可见文件/产物一律 `write temp + atomic rename`（或 `wx` 独占新建）；
     - 不在 `daemon-core` 另造 `ThreadLedger` 二道贩子，直接在 `@mas-chat/storage` 内部统一无状态 5 里程碑 `inflight.json`、`turns.jsonl` 追加与单事务全状态快照 `saveThreadSnapshot`（含启动前滚校准）。
- **两小刀拆分（零临时兼容层，每刀独立盲审停步）**：
  - **`Slice 5.8.2a`（`@mas-chat/protocol` + `@mas-chat/storage` 终态契约一步到位，绝不为迁就未改写的上层留过渡兼容层）**：
    1. `@mas-chat/protocol`：落地 `ThreadIdentity ⊕ ThreadTitleState ⊕ authorizedRefs ⊕ 4-State TrajectoryState` 纯函数状态跃迁代数（直接砍除 `CellState.Queued`；覆盖 Gear 1–4、`Deferred -> Suspended -> ResolveCall/Submit` 授权合入、`SuspendReason` 身份守卫、`Rewind` 精确帧还原）及无状态单步算子（内聚 `onInterrupt -> cancelStep` 的 `runModelStep` + 纯值回流 `mintedRefs` 的 `runToolBatchStep`）；
    2. `@mas-chat/storage`：合并收敛无状态 `.jsonl / inflight.json` 与 `state.sqlite` 全状态快照 `saveThreadSnapshot`（同事务同步 `thread_watches` + `(thread_id, turn_id, step_epoch)` 幂等账单 + 启动前滚校准；直接移除 `RunJournalStore.#active / #lastSealed` 及 `ThreadsRepo` 碎片更新接口），独立跑绿 `protocol` 与 `storage` 的 `typecheck`、单测与 `effect/Arbitrary` 属性测试。
  - **`Slice 5.8.2b`（`@mas-chat/daemon-core` + `apps/*` 常驻 `AgentCell` 净切与旧套娃清场）**：
    1. `@mas-chat/daemon-core`：落地常驻 `AgentCell`（门内同步持久提交 + 单调 `(turnId, stepEpoch)` 异步回流 + 父线程 `Archive` 级联收口）；物理删除 `TurnChannel` 长协程、`TurnStateMachine`、`TurnChannelController`、`runScopedCellBurst`、`YieldGateSignal`、`TurnBurstFacet`、`JournalCommitSink` 与 `#statePublishMutex`；
    2. 同步迁移 `protocol` / `runtime-*` / `apps/*` 测试与视图适配 4 态 `CellState` 与单步算子，恢复全仓 `pnpm run typecheck && pnpm test` 全绿。
- **本步验收判据（停步人工审阅点 #2a & #2b）**：
  - 换帧轮中途 `abort_turn` / 报错、`coalesce` 替换、`Suspended` 期间 `Rewind / Cancel / Archive` 及父线程带 `refs` 回答 `ask_parent` 全路径下，旧帧缓存水位零污染、`authorizedRefs` 跨挂起/重启零丢失、`thread_watches` 零残留；
  - 同纪元多条迟到消息（含流中断瞬间刚到达的 `responseId` 与重复 `usage`）验证：远端后台任务必被 `runModelStep` 终结器取消、跨轮纪元绝不回拨碰撞、账单严格至多入库一次；
  - 任意历史节点 `Rewind(toTurnId)` 后，`SealedFrame` 折叠水位与白板水位精确还原至目标轮时刻；`effect/Arbitrary` 属性测试验证内存 `Thread`、`state.sqlite` 与 `turns.jsonl` 三方强一致零分叉，双路 Gemini 4 Neon 盲审全绿。

---

### Slice 5.8.3（Step 3 · 原 `5.8.2` 顺延）— 受管异步无状态小模型池（`AuxModelPool`）与首轮零阻塞自动命名（Managed `AuxModelPool` & Non-Blocking Auto-Title）

- **核心原则**：无状态轻量模型调用（首轮自动命名、后续 Slice 6 `llm_map`、Slice 9 初筛）绝不阻塞主轮次封盘与 `TurnCommitted` 推送，绝不污染 `turns.jsonl`，受全局并发信号量与根 `Scope` 统辖，完成结果作为单发 `AuxStep` 回流至目标常驻 `AgentCell`（无条件记入 `usage_ledger`，标题按 `TitleState != UserTitled` 纯函数守卫更新）。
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

- **核心原则**：在 `Slice 5.8.2` 理顺的纯值 `Thread` 耦合状态代数与常驻 `AgentCell` 之上，将单线程提示词与输入信封拼装彻底剥离为声明式 `PromptRecipe`（每个 Section 自主声明落位 `frame_prefix` 或 `turn_tail`），由同一套纯组装管线同时驱动在线推理与 `/api/inspect/:id` 离线诊断，并为后续按需插入时间锚点或沙盒类型桩留好配置化插槽。
- **涉及模块与具体改动**：
  1. **`@mas-chat/protocol` & `@mas-chat/storage`**：
     - `ThreadMountPolicy` 增加显式 `promptProfile: "personal_agent" | "subagent" | "dream"` 与正交 `mountWorkingBoardRead: boolean`（解开 `mountPersonalMemory` 与 `mountWorkingBoardWrite` 的历史错配）。
  2. **`@mas-chat/daemon-core`（新建独立 `thread-context.ts` 收敛 `live-state.ts` 与帧/轮拼装逻辑）**：
     - 定义由有序 `ContextSection` 构成的 `PromptRecipe` 管线（区分帧首只算一次锁入 `frozenInstructions` 的 `frame_prefix` 与每轮/每次恢复动态生成的 `turn_tail`）：
       - `base_prompt`（`frame_prefix`）：严格按 `promptProfile` 取提示词模板，彻底删除 `parentThreadId === null` 二元猜测；
       - `thread_mandate`（`frame_prefix` + `turn_tail`）：帧首将 `objective`、`rubricRefs` 与当前已持久化的 `authorizedRefs` 格式化锁入前缀（修复 Subagent 看不见标尺与授权引用的盲区）；轮中随 `Submit.refs` 或 `Resume` 单调并入 `Thread.authorizedRefs`（已在 `Slice 5.8.2` 随 `saveThreadSnapshot` 持久化）的新增引用，在 `turn_tail` 输出增量授权提示；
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

# Post-Slice 5 演进总纲（Schema v5.0）：纯响应式 `Effect` 微内核、统一 `Thread / AgentCell`、函数式可观测性与可治理 Personal Agent 架构规范

状态：Architecture Locked（Post-Slice 5.6 / Schema v5.0 Clean-Slate Baseline）  
日期：2026-11-29（封板 Slice 5.6；确立 **Slice 5.7 零向后兼容内核重铸宪章**，全面退役 `Worker / Job / BLOCKED_MARKER_RE / TurnEventChannel` 双物种命令式遗留）  
前置与协同基线：[agent-event-architecture.md](./agent-event-architecture.md)（全 Agent 闭合事件代数与零胶水流管道契约）、[daemon-architecture-design.md](./daemon-architecture-design.md)（同心三环与安全隔离红线）、[architecture-diagrams.md](./architecture-diagrams.md)（包分层与状态流图）、[agent-memory-design.md](./agent-memory-design.md)（四层扁平记忆与 `BOARD.md`）、[implementation-plan.md](./implementation-plan.md)（垂直切片台账与清理清单）、[technical-route.md](./technical-route.md)（ADR 决策记录）

---

## 0. 背景与演进脉络：从 Slice 5.6 外围清仓到 Slice 5.7 内核彻底函数式重铸

Slices 1–5.6 已经完成了双原生运行时长连接（OpenAI WebSocket 热池 + Gemini Keep-Alive 复用）、`typescript@7.0.2` 原生并行编译链（`~1.0s` 全仓类型检查）、`Effect.Schema` 单真源契约、四层扁平记忆与 `BOARD.md` 三路合并，并将生产源码压降至 `50,463` 行。

但对 Slice 5.6 Batch C 后的核心代码（`agent-cell.ts` `2,065` 行、`turn-execution.ts` `600` 行、`trigger-bus.ts` `586` 行）做深层审视，仍暴露出 **五处必须靠破坏性重构根除的命令式遗留病灶**（严禁带着这些历史惯性进入 Slice 6–9）：

1. **`Bot vs Worker/Job` 人为双物种分裂与伪需求夹心层**：
   在引入计算沙盒（PTC）后，机械遍历与定量统计直接归 PTC 脚本，高并发单点浅判断归 PTC 内的无状态单步 `llm_map`，而复杂多跳查证必须使用同级强模型的隔离上下文——所谓“让廉价小模型独立闷头跑 24 步循环的 `Worker` 物种”在复杂度光谱上是伪生态位。底层根本只需唯一执行串实体 **`Thread`（指一条持久化的 Agent 会话/执行轨迹 `threads/<threadId>/turns.jsonl`，绝非 OS 多线程；运行期内核控制块为 `AgentCell`，根执行串为常驻席位，子执行串为隔离 Subagent）**，不因“一次跑完交差还是中途停步提问”而在创建时拆成两套表、两套路由与两套状态枚举。
2. **非一等的转向、阻塞与互监听（甚至靠字符串正则刮状态）**：
   阻塞曾靠 `BLOCKED_MARKER_RE` 在模型输出纯文本里正则匹配 `[BLOCKED: ...]` 并永久封死；信号投递靠 `tryDeliverPendingTriggersMidTurn(): boolean`（遇 `idle` 或启动间隙直接返回 `false` 丢信号）；监听靠手写 `#jobWaiters` Map 与可变回调绑定，从未将信箱（`Mailbox`）、代数中断挂起/恢复与响应式互监听设计为一等原语。
3. **命令式 `if / else` 分支树与可变布尔补丁**：
   状态空间未全面建模为互斥代数数据类型（ADT），充斥 `cancelledBeforeStart`、`uncachedBudgetTripped`、`detached` 等可变布尔标志与级联 `if / else` 判断。
4. **未贯通 `Stream` & `Channel` 与 `Schedule` / `Clock`**：
   Layer 2 手写 200 行 `TurnEventChannel` 伪装 `AsyncGenerator`，Layer 4 再用 `forEachStream` 拆进 `Queue` 后又包回 `#createDetachedStreamIterable`；重连退避、探活与锁心跳仍使用裸 `setTimeout / setInterval / sleepWithSignal`，导致断流恢复单测真睡十余秒。
5. **业务逻辑与持久化/观测紧耦合（缺乏 Functional Observability）**：
   在控制流中间到处手插 `recordUsage`、`recordFrictionEvent`、`recordEntityEdges` 与 `eventBus.publish`，既把 `AgentCell` 撑成两千行上帝类，又使核心状态流转无法脱离 15 字段依赖包做高速属性测试（Property-Based Testing）。

本规范正式锁定 **Slice 5.7 破坏性重构宪章** 与 **Schema v5.0** 全景契约：**不维护过渡兼容壳，不迁就旧 `jobs` / `dream` 多物种、旁路摘要 `title.ts` 或旧路由；在 Slice 5.7 施工期间显式允许最终外围功能暂时残缺，绑定旧假设的存量测试直接物理删除或按新契约重写，绝对禁止编写任何迁就陈旧代码实现的兼容胶水，并确保保留在仓内的测试与 9 道 AST 门禁 100% 全绿**。

---

## 1. 函数式微内核六大支柱（Slice 5.7 Clean-Slate Charter）

### 1.1 单一标准库主权与「宿主强类型 FP vs 模型自然母语」边界

1. **`effect@4` 全栈贯通（Layer 0 → Layer 5）**：
   `@mas-chat/protocol` 唯一外部运行时依赖锁定为无子依赖标准库 `"effect"`，全栈直接使用官方 `Effect<A, E, R>`、`Data.TaggedEnum`、`Match`、`Stream`、`Channel`、`Sink`、`Scope`、`Fiber`、`FiberMap`、`SubscriptionRef`、`PubSub`、`PartitionedSemaphore`、`Schedule`、`Clock`、`Schema`、`JsonSchema`、`Optic`、`Tracer`、`Metric`、`Arbitrary` 与 `HKT`。
2. **两条不可逾越的产品与分层红线**：
   - **零第三方 LLM Agent 框架**：底层大模型通信 100% 隔离在 Layer 2（`@mas-chat/runtime-openai`、`@mas-chat/runtime-gemini`），直连官方 SDK，保留全部加密推理内容、阶段标记、原生步签名与后台流游标恢复；
   - **宿主强约束与模型自然表面分离**：`Effect<A, E, R>`、ADT、`Channel` 与 `HKT` 严格限于宿主机微内核内部；向大模型暴露的永远是普通现代 TypeScript / Python 异步函数（PTC SDK）与简明 JSON 工具参数，绝不向提示词暴露函数式抽象语法。

### 1.2 全栈 ADT（`Data.TaggedEnum`）与闭合三层事件语法（详见 [agent-event-architecture.md](./agent-event-architecture.md)）

全仓核心状态机、信箱命令、工具挂起返回与对外同步流统一定义为互斥和类型（Sum Types），禁止用多个可变 `boolean` 拼凑隐式状态，并同步物理废除 `signals`、`subscriptions`、`epochs` 独立表及局部流 `driveBotTurnStream` 等历史胶水层：

- **线程状态 `CellState`（5 变体，根执行串与 Subagent 完全共用）**：
  `Idle` | `Queued` | `Running { turnId, stepIndex, wchan, retired }` | `Suspended { turnId, pendingCallId, reason, deadlineAt? }` | `Archived { exitKind, diagnostic? }`；
- **线程信箱命令 `ThreadCommand`（仅 5 变体，CQRS `202 Accepted` 入口）**：
  `Submit(prompt, busyPolicy, rollover?)` | `Interrupt(mode)` | `ResolveCall(callId, output, source)` | `Rewind(toTurnId)` | `Archive(exitKind?)`；
- **工具返回二元和类型 `ToolOutcome`（及下沉至 Layer 0 `@mas-chat/protocol` 的 `YieldGateSignal` + `runScopedCellBurst`）**：
  `Immediate(output)` | `Deferred(reason, deadlineMs?)`——将父子提问（`ask_parent`）、多子执行串汇合（`await_threads`）、人类确认（`ask_user` / `approval_required`）与超时唤醒统一收敛至 `YieldGateSignal({ callId, reason }) -> Suspended(pendingCallId) -> ResolveCall` 单一原语；
- **对外唯一同步流 `WorkspaceEvent`（仅 4 变体，经 `GET /api/events` 输出）**：
  `ThreadStateChanged` | `TurnStreamDelta` *(纯内存高频帧，不占持久化 `seq`)* | `TurnCommitted` | `WorkspaceResourceChanged`；
- **纯状态转移与 AST 门禁（Gates 7 & 9）**：所有 `(state, cmd)` 裁决强制通过 `Match.tagsExhaustive` 编写（**AST Gate 7** 拦截手写 `_tag` 级联 `if / else`）；**AST Gate 9** 禁止 `*Store` 构造期声明 `onXxx` 回调、禁止薄客户端 `cli/web` 依赖 `@mas-chat/storage`、禁止私设跨包 SSE 事件类型。

### 1.3 全链路原生 `Stream` & `Channel` 管道（清退 `TurnEventChannel`、`forEachStream` 与 `driveBotTurnStream`）

彻底删除手写的 `TurnEventChannel`、`forEachStream`、`#createDetachedStreamIterable` 及同步流式 `POST /say` 驱动器 `driveBotTurnStream`：

1. **Layer 2 薄协议流适配（无损保真原生结构）**：OpenAI WS/SSE 与 Gemini SSE 仅负责产出标准 `ProviderFrame` 流（在 `StepCompleted` 中原封不动携带各后端原生 `NativeItem[]` 与独立游标，绝不压平推理密文或 `thought_signature`）并执行原生打开/恢复/取消请求，不再各自维护命令式工具循环与 `steerQueue`；
2. **Layer 0 纯函数单轮转换器 `TurnChannel`**：
   统一处理流式增量内存归约、连续 `read_only` 工具并发批处理、`identicalCallStreak >= 3` 重复调用守卫、`<steer_update>` 步边界排空与 `inflight.json` 5 个里程碑刷盘；遇到 `ToolOutcome.Deferred` 即抛出同在 `@mas-chat/protocol` 定义的 `YieldGateSignal` 交由 `runScopedCellBurst` 逆序关闭运行 `Scope`；
3. **Layer 4 → Layer 5 单一 CQRS 流出口**：所有写操作微秒级入信箱返回 `202 Accepted`；`PubSub<WorkspaceEvent>` 直接对接唯一 `GET /api/events` SSE 路由，客户端断开即关闭请求 `Scope`。

### 1.4 一等 `Schedule` + 虚拟化 `Clock / TestClock`（AST Gate 8）

1. **声明式时间与重试策略**：
   全仓瞬态重连指数退避（`Schedule.exponential |> Schedule.jittered |> Schedule.while |> Schedule.recurs`）、守护进程发现探活、WebSocket 空闲租约回收、PID 安全文件锁续期心跳、休眠跳跃探测、信号微批防抖合并（`Stream.groupedWithin`）及常规例程 Cron（`Schedule.cron`）统一由 `Effect` `Schedule` 与 `Clock` 驱动；
2. **AST Gate 8（零裸定时器棘轮）**：禁止 `Layer 0–4` 及服务端 `apps/daemon` / `apps/cli` 生产源码调用裸 `setTimeout` / `setInterval`（浏览器端 DOM 动画/输入法防抖除外）；测试集统一通过 `TestClock.adjust` 虚拟拨表在毫秒级确定性验证超时、退避与跨天调度。

### 1.5 函数式可观测性与持久化解耦（Functional Observability `Layer`）

将散落在业务控制流中的 `recordUsage`、`recordFrictionEvent`、`recordEntityEdges` 与 `eventBus.publish` 全部剥离为正交切面：

1. **因果 `Span` 树（`Effect.withSpan` + 自定义 `Tracer` `Layer`）**：
   `thread.turn` → `provider.interaction` → `tool.batch` → `subagent.spawn` 自动携带 `parentSpan` 构成因果调用树；引用血缘边（`spawned_by`、`cites`、`delivers_to`）直接从 Span 属性与类型化领域事件流确定性投影，业务代码零手写拼边；
2. **声明式指标（`Metric`）**：
   输入/缓存/推理/输出 Token、缓存命中率、未缓存预算水位、步延迟分布、抢占/覆写/驳回摩擦次数全部定义为 `Metric.counter` / `Metric.gauge` / `Metric.histogram`；
3. **封轮一站式派生 + 极简纠偏摩擦（零存储层回调）**：
   彻底移除 `RunJournalStore.onTurnCommitted`、`MemoryStore.onRecallHit`、`BoardStore.onMutation` 等构造期回调钩子；单轮向 `threads/<threadId>/turns.jsonl` 追加成功后，由独立持久化 `Layer` 在同一 SQLite 事务内同步写入 `usage_ledger`、`turns_fts` 与 `entity_edges` 并发射 `WorkspaceEvent.TurnCommitted`；`friction_events` 仅记录真实人类负反馈纠偏（`coalesce / preempt_step / rewind / board_user_override / disposition_rejected`），离线 `Dream` 直接扫描增量 `turns.jsonl` 与 `friction_events`。

### 1.6 基于 `Arbitrary.schema` 的属性测试（Property-Based Testing）

依托 `effect` 内置的 `Arbitrary.schema` 与 `Arbitrary.checkEffect`，对四类核心纯代数与状态不变量建立随机生成属性测试（每项 ≥ 200 组随机序列）：

1. **`AgentCell` & `TurnStateMachine` 状态完备与资源归零律**：任意随机 `CellCommand` 交错序列下无非法状态异常、无死锁挂起，序列收束或取消后活跃 `Fiber` 与 `Scope` 数量严格归零；
2. **流归约断点续传幂等律**：任意合法上游事件流 $E$ 在随机位置切分并混入重复重放帧后，恢复归约结果与一次性无断流归约结果严格等价（`Equal.equals`）；
3. **`180k` 光学冷折叠保真与幂等律**：任意 `TurnCommittedRecord` 序列经冷折叠后，所有 `user`、`<steer_update>` 与 `final_answer` 原文逐字不变，且二次折叠严格幂等；
4. **`BOARD.md` 小节三路合并代数律**：任意基底与双边并发小节修改下，正交修改或纯追加必无损合入双边行，同小节删改必返回显式冲突而不静默丢数据。

---

## 2. 统一 `Thread / AgentCell` 进程模型、代数挂起与 OS 级实况观测

### 2.1 退役 `Worker / Job` 双物种：统一为 `Thread`（常驻主席位 + 隔离 Subagent）

彻底删除 `jobs` 表、`deliverable.json`、`/api/jobs`、`job-cmd.ts`、`worker-tool.ts` 与暴露给模型的 `tail_continue` 自续命工具（批量枚举由 Slice 6 PTC 确定性代码循环承担，从根源上消除模型自按按钮无限换帧空转）。全系统只存在唯一会话实体 **`Thread`（运行时控制块 `AgentCell`）**，通过创建时的挂载配置正交区分角色：

| 配置维度 (`ThreadMountPolicy`) | **Root Thread（常驻主席位执行串）** | **Subagent Thread（隔离派生子执行串）** |
| --- | --- | --- |
| **`parentThreadId`** | `Option.none()`（顶层常驻，水下按 `contextStartTurnId` 游标换帧，单帧冻结顶层 `frozenInstructions`，支持 `Submit({ rollover: true })` 显式换帧） | `Option.some(parentId)`（经 `subagent` 工具绑定委派上下文，拥有完整多轮 `turns.jsonl` 与 `180k` 冷折叠，停步或跑完后保留 `threadId` 可随时续聊） |
| **`mountPersonalMemory`** | 默认 `true`（挂载 `MEMORY.md` / `user.md` / `topics/` 与 `BOARD.md` 读写） | 默认 `false`（`CapPersonalMemory ∉ SubagentCapabilityEnv`，去偏洁净室隔离，仅按显式授权读取 `refs` 与 `rubricRefs`；特殊个人任务可按配置显式开启） |
| **`defaultModel`** | 强推理旗舰模型（`gpt-6-astra` / `gemini-4-argon` / `gemini-4-carbon`） | **默认继承父席位同级强模型，且支持显式指定跨供应商异构强模型**（如 OpenAI 根执行串通过 `subagent(spawn)` 派生无个人记忆、仅持有一手证据 `refs` 的 Gemini Subagent 执行去身份洁净室盲审，彻底替代旧 `<neutral_review_packet>` 专用动作；子执行串拥有独立绑定目标供应商的 `turns.jsonl`，父子边界仅传递纯文本与 `EntityRef`；高频浅层分诊与 PTC 单步 `llm_map` 才使用 `gemini-4-hydrogen`） |
| **`capabilityAndBudget`** | `RootCapabilityEnv`（含 `CapSubagentControl("subagent_control")`，前台默认单轮 `maxToolRounds = 6`） | `SubagentCapabilityEnv`（默认单轮 `maxToolRounds = 24`、受父预算信封扣减的 `uncachedTokenCap`、递归深度限制与无人工介入时的连续父子自动往返轮数硬顶 `autoHop < 3`） |

### 2.2 Virtual Actor 按需活化、统一 `ToolOutcome.Deferred` 挂起与水平触发 `SubscriptionRef`

1. **零全局消息队列 + `FiberMap<ThreadId>` 按需活化（空闲占 0 Fiber / 0 Queue）**：
   - 物理删除 `signals` 表、`subscriptions` 表、`TriggerBatcher`、`SubscriptionRouter` 及 `bots/epochs` 双表拆分，且**不引入任何全局事件队列表或持久化信箱表**；每个线程日志统一位于 `threads/<threadId>/turns.jsonl`（换帧仅前移线程表上的 `contextStartTurnId` 游标并刷新 `frozenInstructions`）；
   - 处于 `Idle`、`Suspended` 或 `Archived` 的线程占 **0 个常驻 Fiber 与 0 个内存队列**；仅在 `FiberMap<ThreadId>` 活化运行期间挂载线程局部内存 `Queue<ThreadCommand>`，排空或挂起后即刻销毁；对外 `WorkspaceEvent` 仅走纯内存 `PubSub`（超窗或重启拉快照兜底，零事件落盘）。
2. **统一 `ToolOutcome.Deferred` 代数挂起与 `ResolveCall` 恢复（零正则、零按工具名特判）**：
   - 任意需要等待外部事件的工具（`ask_parent`、`ask_user`、`await_threads`、`approval_required`）返回 `ToolOutcome.Deferred({ reason, deadlineMs? })`；
   - `TurnChannel` 先在 `inflight.json` 落盘该未决 `function_call(callId)`，随即经 `YieldGateSignal` 由 `runScopedCellBurst` 逆序关闭当前运行 `Scope`（0 RAM / 0 Socket），更新 `SubscriptionRef<CellState>` 为 `Suspended({ pendingCallId: callId, reason })`；
   - 无论是父线程答复、人类在监控台直接输入回复、子线程组汇合、Touch ID 审批通过还是超时触发，一律收敛为向该线程投递 `ThreadCommand.ResolveCall({ callId, output, source })`，回填原生 `function_result(callId)` 原地续跑。
3. **`SubscriptionRef<CellState>` 响应式汇合与受管文件监听**：
   - 热运行期内，父线程 `await_threads`（`All | Quorum | FirstSuspended`）直接通过 `Stream` 组合订阅目标子线程的 `SubscriptionRef<CellState>.changes`，达标瞬间自动投递 `ResolveCall`（摘要经 `≤ 2,400` 字符 `Inline & Spill` 定额阀门截断），跨重启恢复边持久化于 `thread_watches`；
   - 受管沙箱（`board/BOARD.md`、`memory/`、`prompts/`）挂载 `fs.watch` + `Stream.debounce` 流，外部手工保存自动触发版本同步、`WorkspaceResourceChanged` 推送与人工覆写摩擦记录；脱钩后台任务向根线程投递自动消息受 `autoHop < 3` 硬顶约束。

### 2.3 OS 级进程观测：`wchan`（等待通道）⊕ `retired`（退役实绩计数）

为从架构上根除「只看进程名/布尔 `running` 就误判停摆任务存活」的盲区，`<live_state>` 与监控台彻底废除裸 `status: "running"`，模仿操作系统内核暴露正交双指标：

- **`wchan`（`WaitChannel` ADT —— 当前物理阻塞点）**：
  `ProviderTtft`（等首包/深思中） | `ProviderStream(seq)`（收流中） | `ToolIo(toolName)` | `SandboxCpu(pid, utimeMs)`（直接采样 OS 子进程真实 CPU 时间增量判别死锁） | `Gate(watchId)`（零资源挂起等待外部条件）；
- **`retired`（`RetiredWork` 单调实绩计数）**：
  `{ completedSteps, uniqueDocsRead, artifactsWritten, stateCommits }`；
- **历史废枝零风险切除（Tree Rewind on `turns.jsonl`）**：针对长对话自回归错误惯性，提供仅限人类显式触发的回退分叉操作（移动当前线程 `headTurnId` 指针切掉最近走歪轮次，磁盘 `turns.jsonl` 原样保留废枝并记入 `friction_events` 供离线 `Dream` 审计，同时 100% 保留分叉点之前的全部主干前缀缓存）。

---

## 3. 远端双层长连接与异构模型分工策略

1. **热突发层（Layer 2 长连接池，已在 Slice 5.5 落地）**：
   - OpenAI `/v1/responses` 持久化双向 WebSocket 热租约池（`store: false`、`stream_id` 多路复用、断连自动回退本地 `turns.jsonl` 重放）；
   - Gemini 受管 HTTP/2 Keep-Alive 连接池 + `background: true` / `event_id` 游标续传（合盖唤醒自动排空半开死连接）。
2. **异构模型职责校准（告别“小模型独立跑长循环”误区）**：
   - **强推理旗舰层（`gpt-6-astra` / `gemini-4-argon` / `gemini-4-carbon`）**：承担全部常驻主席位对话，以及需要多跳推理、动态改道或跨供应商洁净室交叉复核的 **隔离 Subagent 子线程**；
   - **轻量高速算子层（`gemini-4-hydrogen` 等）**：不担任开放多步循环 Agent，也不再用于已废除的会话标题或 `turn.digest` 旁路摘要，专门承担确定性边界内的**单步过滤算子**——主动传感器 Tier-1 相关性单步分诊，以及 Slice 6 PTC 脚本循环内的受配额单步语义抽取函数（`llm_map`）。

---

## 4. 三级可治理 Action、可演化 `workflows/` 与三级降噪 Proactive Service

1. **Level 1 — 近存确定性算力舱（Ring 1：`@mas-chat/sandbox-compute`，Slice 6）**：
   以 `Effect` `Scope` 托管 Node.js 24 `node --permission` 跨三端权限沙盒与系统隔离 Python（`python3 -I -B` + PEP 578 + macOS `sandbox-exec` 禁网 + `taskpolicy -b` 能效核钳制），配齐只读 `PtcHostBridge`（暴露由 `Effect.Schema` 自动派生的 `.d.ts` / `.pyi` SDK 与受配额单步只读语义 `llm_map`）、`workspaces/<threadId>/` 跨步工作目录与 `artifact:` 产物出口。
2. **Level 2 — 个人数字语境只读连接器（Slice 8）**：
   模块化 `read_only` `ToolPack` 接入授权本地文献/笔记仓 `local_vault_ro`（`vault:`，借力 Spotlight `mdfind`、`textutil`、Vision OCR 与只读 SQLite）及日程/订阅源只读适配器。
3. **Level 3 — `Action Outbox`（草稿箱）⊕ `ApprovalGate`（带外审批，Slice 8）**：
   后台或主动任务先将可逆操作草案与人类可读 `preview / diff` 写入 `outbox_items`；涉及外部副作用的第四档 `mutability: "approval_required"` 工具物理禁止进入 PTC 脚本，仅限顶层调用并直接返回 `ToolOutcome.Deferred(AwaitingApproval)` 释放 `Scope` 落盘审批单，经 Web、CLI 或系统原生 Touch ID 带外确认后以固定无 Shell 参数执行并经 `ResolveCall` 恢复原线程；修订与驳回自动记入 `friction_events` 驱动离线 `Dream` 演化。
4. **可演化 `workflows/*.md` 与三级 Proactive Service（Slice 9）**：
   基于 `effect/HKT` Selective 双解释器实现 `workflows/*.md` 发车前 0-Token 静态权限/预算上界预检与对话式 Diff 提案修订；外部传感器遵循「Tier 0 零 Token 水位比对 → Tier 1 后台静默预备草稿进 `Action Outbox` → Tier 2 注意力预算分流（免打扰/冷却窗/驳回率自适应收敛）」三级降噪闭环。

---

## 5. 垂直切片实施路线图（Slices 5.5 → 9）

| 切片 | 核心交付范围 | 关键准出门禁 |
| --- | --- | --- |
| **Slice 5.5** *(✅ 已封板)* | **编译器与函数式传输筑基**：切换 `typescript@7.0.2` 原生并行编译器；验证 `effect@4.1.7` 微内核原语；落地 OpenAI `/v1/responses` WebSocket 热池与 Gemini Keep-Alive 连接复用 | `44` 测试文件 / `347` 单测全绿 |
| **Slice 5.6** *(✅ 已封板)* | **全栈 `Effect 4` 外围清仓重构**：`@mas-chat/protocol` 唯一放行 `"effect"`，`Effect.Schema` 单真源，物理删除 12 个已跟踪手搓/遗留源文件（10 条核心退役路径锁入 Gate 6），开启 Gate 6 反双栈 AST 棘轮，生产源码净减 `2,253` 行至 `50,463` 行 | `43` 测试文件 / `344` 单测与 6 道 AST 棘轮全绿 |
| **Slice 5.7** *(当前优先 · 破坏性重铸)* | **闭合全 Agent 事件架构（`5 命令 × SubscriptionRef × 4 事件`，零全局队列，见 [agent-event-architecture.md](./agent-event-architecture.md)）、统一 `Thread` 执行串、全栈 ADT、`Stream / Channel`、`Schedule / TestClock`、可观测性 `Layer` 与 22 个旧代码文件大清洗（详见 [implementation-plan.md](./implementation-plan.md) §3）**：遵循**「允许外围功能暂时残缺，绝不写兼容胶水迁就陈旧代码；绑定旧架构的存量测试直接物理删除或重写」**铁律：① **Batch A（Layer 0 & 2）**：切除双端 `title.ts`、`turn.digest / session.titled`、`# Following` 拆分与旧 XML 信封，将 `YieldGateSignal + runScopedCellBurst` 下沉至 `@mas-chat/protocol` 并统一 `DEFAULT_INLINE_CHAR_BUDGET = 2_400`，锁死闭合 ADT、纯函数 `TurnChannel`（内聚重复调用守卫）与 `Schedule + Clock`（AST Gates 7–8）；② **Batch B（Layer 1, 3 & 4）**：切换极简 Schema v5（`state.sqlite` 线程调度仅留 `threads + thread_watches`，删除 6 张旧表及 `memory-index-db.ts` 第二套 SQLite、`dream-runner.ts` 第三物种、`watchdog.ts`、`trigger-bus.ts`、`worker-tool.ts`），将 `backends` 净身为纯传输注册表，落地 `FiberMap` 按需局部内存信箱、`SubscriptionRef<CellState>` 汇合、无活跃 Subagent 时 0 字节 `<live_state>`、零回调可观测性 `Layer` 及 **AST Gate 9**；③ **Batch C（Layer 5 & 核心 PBT）**：纯 CQRS `POST /api/threads/:id/commands (202)` + 唯一纯内存 `GET /api/events`（删除局部流、Web `migrate` 横幅、`/api/tools/catalog` 与冒烟脚本），薄客户端 `cli/web` 卸除 `@mas-chat/storage` 依赖，切换核心 `Thread` 视图与核心代数 PBT | 22 个旧源码/提示词/测试文件与陈旧遗骸 100% 物理归零；零兼容胶水；`tsc`、仓内 `pnpm test` 与 9 道 AST 棘轮 100% 全绿 |
| **Slice 6** | **Ring 1 近存受控算力舱（`@mas-chat/sandbox-compute`）**：在 Slice 5.7 纯 `Stream/Scope` 底座上托管 `node --permission` 与系统隔离 Python、只读 `PtcHostBridge`（含 `.d.ts`/`.pyi` SDK 与受配额单步只读 `llm_map`）、`SandboxCpu` `wchan` 采样、`workspaces/` 与 `artifact:` 闭环 | 越界读写/联网拦截、非 `read_only` 编译期+运行期双拒绝、抢占秒杀进程树零僵尸残留单测全绿 |
| **Slice 7** | **跨重启持久化因果汇合、系统 `Dream` 执行串闭环与休眠感知 `WakeClock`**：打通 SQLite `thread_watches` 跨进程重启冷恢复、基于标准系统 `Thread` 的 `Dream` 记忆巩固闭环、`schedules` 世界时间日程投影（`Schedule.cron` + `SleepWakeMonitor` `catch_up_once \| skip_if_stale \| fire_immediately`）与 `autoHop < 3` 自治防自激端到端闭环 | `All / Quorum / FirstSuspended` 零轮询唤醒 PBT、`Dream` 级联失效巩固单测、合盖错峰补跑 `TestClock` 单测与连续自治熔断单测全绿 |
| **Slice 8** | **三级可治理 Action 体系（`Action Outbox` + `ApprovalGate` + 首批个人只读连接器）**：落地 `outbox_items` 草稿箱 Diff 预览、第四档 `approval_required` 顶层代数挂起票据（Web/CLI/Touch ID 带外确认后回填 `function_result` 唤醒原线程）与 `local_vault_ro`（`vault:`）连接器 | `approval_required` 禁入 PTC、挂起零驻留、批准幂等执行唤醒与驳回记入 `friction_events` 闭环测试全绿 |
| **Slice 9** | **可演化 `workflows/` 例程引擎与三级 Proactive Service 闭环**：落地 `.chat-runtime-v2/workflows/*.md` Selective 双解释器（发车前 0-Token 静态权限/预算上界预检 ⊕ 动态 `AgentCell` 编排）、0-Token 水位传感器、后台草稿预备与注意力治理分流 | 工作流静态越界拦截、对话生成工作流 Diff 草案与三级降噪主动漏斗集成测试全绿 |

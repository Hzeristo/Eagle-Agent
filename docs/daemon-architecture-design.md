# 桌面常驻 Personal Agent 总体架构规范：同心三环、闭合事件微内核与原生系统借力

状态：Architecture Locked（Schema v5.0 Baseline · Post-Slice 5.7）  
关联文档：[architecture-diagrams.md](./architecture-diagrams.md)（分层 DAG 与状态/时序图）、[agent-memory-design.md](./agent-memory-design.md)（四层记忆与 `BOARD.md`）、[context-folding-design.md](./context-folding-design.md)（`180k` 冷热折叠）、[implementation-plan.md](./implementation-plan.md)（端口活性矩阵与待建切片）、[technical-route.md](./technical-route.md)（ADR 决策台账）

> **阅读与维护约定**：本文是内核边界、事件代数、进程模型与安全门禁的**唯一现行总纲**（合并原总体架构、全 Agent 事件架构与 Schema v5.0 规范）。具体类型与 JSON Schema 一律以 `packages/protocol/src/*.ts` 编译器真源为准，不在文档手抄函数签名。

---

## 1. 系统定位、同心三环边界与统一 `Thread` 模型

### 1.1 核心定位与同心三环（Three Concentric Rings）

本系统是运行在 macOS、Linux 与 Windows 11 上的本地优先**桌面常驻 Personal Agent**，直连官方 `openai`（Responses API）与 `@google/genai`（Interactions API）原生流式底座，以无子依赖 `"effect"`（`Effect 4`）作为跨层唯一函数式微内核标准库，**不引入第三方通用 Agent 框架，也不作为自动扫描篡改代码仓库的 SWE Coding Agent**。

全系统按副作用半径严格划分为同心三环：

```text
┌─────────────────────────────────────────────────────────────────────────────────┐
│ Ring 2 — 受控宿主机系统服务桥与带外审批环 (OS-as-a-Service & Approval Gate)     │
│  [Slices 7–8 插件化扩展]                                                        │
│  • 守护底座：系统钥匙串读密钥 (Keychain/DPAPI/libsecret) | caffeinate 防闲置休眠│
│  • 只读感知 (mutability="read_only", 可并发批处理 & 进只读 PTC)：               │
│      Spotlight/mdfind 索引 | textutil & Vision OCR | 应用只读 SQLite | 宿主机遥测│
│  • 特权动作闸门 (mutability="approval_required", 仅限 top_level, 严禁进 PTC)：   │
│      固定 argv 无 Shell 意图 -> 挂起 ApprovalTicket -> Touch ID/Web/CLI 拍板    │
│  ┌───────────────────────────────────────────────────────────────────────────┐  │
│  │ Ring 1 — 近存受控算力舱 (@mas-chat/sandbox-compute — Slice 6)             │  │
│  │  • Node.js 24 原生 `node --permission` C++ 沙盒（禁网/禁子进程/锁工作目录）│  │
│  │  • 隔离 Python：`python3 -I -B` + PEP 578 + macOS `sandbox-exec` 禁网     │  │
│  │    + `taskpolicy -b` 能效核钳制 (Linux `bwrap` / Windows Job Object)       │  │
│  │  • CQS `PtcHostBridge`：仅暴露受权 `read_only` 工具 + 有界单步 `llm_map`   │  │
│  │  ┌─────────────────────────────────────────────────────────────────────┐  │  │
│  │  │ Ring 0 — 函数式认知与事件微内核 (effect@4 单一底座 — 已封板)        │  │  │
│  │  │  • 双原生薄 ProviderFrame 流适配器 (WS 热池 / H2 Keep-Alive)        │  │  │
│  │  │  • 纯函数 8 态 TurnStateMachine + TurnChannel + Effect.Schema SSOT  │  │  │
│  │  │  • 单写者 node:sqlite 内核库 + 统一 Thread AgentCell (按需 FiberMap)│  │  │
│  │  │  • 127.0.0.1 零信任守护进程 (`apps/daemon`) + 薄 CLI + 三栏 Web 台  │  │  │
│  │  └─────────────────────────────────────────────────────────────────────┘  │  │
│  └───────────────────────────────────────────────────────────────────────────┘  │
└─────────────────────────────────────────────────────────────────────────────────┘
```

**四条永久安全红线（任何环严禁突破）**：
1. **严禁裸宿主机 Shell**：禁止向 LLM 暴露 `bash`/`zsh`/`pwsh`、任意宿主机文件读写或代码仓自动扫改；所有系统工具调用必须经 `execFile(bin, fixedArgv, { shell: false, env: sanitizedEnv })` 且硬编码拦截敏感路径（`~/.ssh`、`~/.aws`、`~/.gnupg`、`~/.kube`、钥匙串、浏览器 Profile 及 `.env*`/`*.pem`/`*.key`）。
2. **凭据零落盘零入模**：密码、API Key、Cookie 严禁进入提示词、`turns.jsonl` 或云端请求；带外生物/管理员鉴权 100% 停留在 OS 原生安全代理进程内。
3. **严禁常驻根线程私聊（无 `peer` 工具）**：跨常驻席位的长期同步仅走人类可读的 `board/BOARD.md`，防止跨模顺从回音室（Framing Bias）。
4. **严禁持久化机器特定绝对路径**：`turns.jsonl` 与 `state.sqlite` 内一律使用可移植 `EntityRef`。

### 1.2 统一 `Thread` 执行串与异构模型分工

> **术语边界（`Thread`）**：全仓 `Thread` 统一指**一条持久化的 Agent 会话与执行轨迹**（`threads/<threadId>/turns.jsonl`，运行期控制块为 `AgentCell`），**绝非 OS 多线程（`worker_threads`）**。每条 `Thread` 创建时永久绑定 `provider + api + model`，严禁跨供应商混发原生历史。

系统仅设唯一执行实体 `Thread`，通过创建时的 `ThreadMountPolicy` 正交区分角色：

| 维度 | **Root Resident Thread（常驻主席位）** | **Isolated Subagent / System Thread（隔离子执行串）** |
| --- | --- | --- |
| **`parentThreadId`** | `null`（顶层常驻，按 `contextStartTurnId` 游标换帧） | 父 `threadId`（经 `subagent` 工具委派，或作为无父系统 `Dream` 执行串） |
| **个性化边界** | `mountPersonalMemory: true`（挂载 `memory/` 与 `BOARD.md` 读写） | 默认 `mountPersonalMemory: false`（`CapPersonalMemory` 物理缺席；`recall` 严格锁在 `allowedRefs ∪ rubricRefs ∪ runMintedRefs` 闭包内） |
| **单轮步预算** | 默认 `maxToolRounds = 6`（轻量统筹与自然对话） | 默认 `maxToolRounds = 24`（多跳查证、交叉核验，受并发信号量与每日预算护栏约束） |
| **模型复杂度分工** | 前沿强推理基模并列常驻（如 `gpt-6-astra`、`gemini-4-argon`、`gemini-4-carbon`） | **默认继承父席位同级强模型，支持显式指定跨供应商强模型**执行去身份洁净室盲审（父子仅传纯文本与 `EntityRef`）；机械枚举交由 Ring 1 PTC 脚本，批量单点初筛交由无状态单步 `llm_map`（如 `gemini-4-hydrogen`） |

---

## 2. 闭合事件与状态代数（`5 命令 × SubscriptionRef × 4 事件`）

**事件准入判准**：仅当另一异步执行单元或外部客户端视图必须据此改变控制流/投影时，才建模为事件；统计与审计一律走 `turns.jsonl` 或可观测性切面。系统**不设任何全局内存或 SQLite 事件队列表**。

### 2.1 状态、进度面与命令裁决（`@mas-chat/protocol` SSOT）

核心状态与信箱命令统一定义为 `Data.TaggedEnum` + `Effect.Schema`，并强制由 `Match.tagsExhaustive` 穷尽匹配（AST Gate 7）：

- **`CellState`（5 变体）**：`Idle { turnCount }` | `Queued { pendingCount }` | `Running { turnId, stepIndex, wchan, retired }` | `Suspended { turnId, pendingCallId, reason, deadlineAt? }` | `Archived { exitKind, diagnostic? }`。
- **OS 级正交进度面（根除假死盲区）**：
  - `wchan`（`WaitChannel` 当前物理等待点）：`ProviderTtft` | `ProviderStream(cursor)` | `ToolIo(toolName, count)` | `SandboxCpu(pid, utimeMs)` | `Gate(watchId)`；
  - `retired`（`RetiredWork` 单调实绩）：`{ completedSteps, uniqueDocsRead, artifactsWritten, stateCommits }`。
- **`ThreadCommand`（仅 5 变体，经 `POST /api/threads/:id/commands -> 202 Accepted` 入信箱）**：
  1. `Submit { commandId, prompt, source, refs?, busyPolicy, rollover?, autoHop? }`
  2. `Interrupt { commandId, mode: "coalesce" | "preempt_step" | "abort_turn", text?, actorId }`
  3. `ResolveCall { commandId, callId, output, source: "parent" | "user" | "watch" | "approval" | "timeout" }`
  4. `Rewind { commandId, toTurnId, resetContextStart? }` *(仅限人工调用：回拨 `headTurnId` 指针，原始 `turns.jsonl` 不删改)*
  5. `Archive { commandId, exitKind? }`

**原子裁决（零客户端 TOCTOU `409`）**：
- `Idle + Submit`：若 `rollover === true`（或命中静默过期 / `> 240k` 字符硬顶），先将 `contextStartTurnId` 前移并刷新 `frozenInstructions`，再进入 `Running`；
- `Running + Submit(coalesce_or_steer)`：`stepIndex === 0 && visibleChars === 0` 时自动走 Gear 1 合流，已出字则无损转为步边界 `<steer_update>`（若带 `rollover: true` 则排入本轮后新帧）；
- `Suspended(AskingParent | AskingUser) + Submit`：自动等价转换为对当前 `pendingCallId` 的 `ResolveCall` 原地续跑；
- `Running + Rewind`：先 `abort_turn` 收束当前在途轮，再原子回拨 `headTurnId`。

### 2.2 纯函数 `TurnChannel` 与统一冷挂起（`ToolOutcome.Deferred`）

- **Layer 2/3 零存储解耦与原生保真**：`@mas-chat/runtime-openai` 与 `@mas-chat/runtime-gemini` 不持有 `TurnRunStore`、不依赖 `@mas-chat/storage`，仅将官方 SDK 流映射为无损携带各家 `NativeItem[]`（OpenAI `encrypted_content`/`phase`、Gemini `ThoughtStep.signature`）与独立恢复游标的 `ProviderFrame` 流；`@mas-chat/backends` 仅为纯 `SessionBinding -> ProviderAdapter` 注册表。
- **Layer 0 `TurnChannel` 五里程碑落盘**：流式增量仅在内存归约（零逐帧 `fsync`），仅在 `beginTurn`、首获远端任务 ID、持久化 `tool.result` / 未决 `Deferred` 调用、`beginInteraction`、断流/中断共 5 个里程碑刷写 `inflight.json`，完结时向 `turns.jsonl` 追加单行 `turn.committed`（日志严格只含 `session.created` 与 `turn.committed` 两类记录）。
- **代数中断挂起与恢复**：工具返回 `ToolOutcome.Deferred({ reason, deadlineMs? })`（覆盖 `AskingParent`、`AskingUser`、`AwaitingThreads`、`AwaitingApproval`）时，`TurnChannel` 先将未决 `function_call(callId)` 刷入 `inflight.json`，再抛出 `YieldGateSignal` 由 `runScopedCellBurst` 逆序关闭运行 `Scope`（`0` RAM / `0` Socket），翻转为 `Suspended`；外部结果到达时统一投递 `ResolveCall` 回填 `function_result(callId)` 续跑。

### 2.3 对外唯一同步流（`WorkspaceEvent` —— 仅 4 变体）

`GET /api/events`（W3C SSE）是面向 `apps/web` 与 `apps/cli` 的唯一流出口，由内存 `PubSub` + `512` 条 `ReplayWindow`（绑定当次 `bootId` 单调 `seq`）驱动，零 SQLite 落盘：
1. `ThreadStateChanged`（带 `seq`，含 `wchan` 与 `retired`）
2. `TurnStreamDelta`（纯内存瞬态帧 `Reasoning | AssistantText | ToolActivity`，不占 `seq`）
3. `TurnCommitted`（带 `seq`）
4. `WorkspaceResourceChanged`（带 `seq`：`board | memory | prompts | outbox | approval`）

客户端首次加载拉取初始快照与 `(bootId, latestSeq)` 后订阅 `?afterSeq=latestSeq` 单源投影；若 `bootId` 变化或游标滑出窗口，重拉一次快照覆盖对齐。

---

## 3. Virtual Actor 调度、状态校准与可观测性

### 3.1 按需活化、水平触发汇合与自治熔断
- **零空闲驻留**：`FiberMap<ThreadId>` 仅在单轮执行期挂载线程局部内存 `Queue<ThreadCommand>`；收敛至 `Idle / Suspended / Archived` 即刻销毁 Fiber 与局部队列。
- **`SubscriptionRef<CellState>` 零轮询汇合**：父线程调用 `await_threads`（`All | Quorum | FirstSuspended`）冷挂起后，内核通过 `Stream` 组合监听目标子线程 `SubscriptionRef.changes`（跨重启边持久化于 `thread_watches`），达标瞬间自动封装 `≤ 2,400` 字符摘要投递 `ResolveCall` 唤醒父线程。
- **`autoHop < 3` 防自激**：非人工触发的后台唤醒携带递增 `autoHop`（人工输入归零）；达 `3` 次硬顶时仅更新状态而不自动拉起新轮。

### 3.2 `BOARD.md` 快慢解耦、`Inline & Spill` 与受管文件双通道
1. **单帧前缀冻结与尾部增量**：上下文帧首轮将 `prompts/personal-agent.md + MEMORY.md + BOARD.md` 锁入 `frozenInstructions` 逐字节冻结（保住 95% Token-0 前缀缓存）；帧内 `BOARD.md`（≤ 120 行 / ≤ 8 KB，保留 32 版快照执行 `##` 小节级确定性三路合并）变更时，步首以微秒级比对 `seenBoardRev < headRev` 追加 `<board_delta>` 至输入尾部；当前线程无在途后台 Subagent 时 `<live_state>` 保持 **0 字节零注入**。
2. **`Inline & Spill` 链式召回（`recall`）**：统一遵守 `DEFAULT_INLINE_CHAR_BUDGET = 2,400` 字符内联上限与 `offset` 游标续读；支持 `thread:`、`turn:`、`board#`、`archive:`、`mem:`、`doc:`、`artifact:` 及预留只读槽 `vault:`、`ext:`、`kg:`、`skill:`。
3. **受管写与外部改盘防抖**：因 AST Gate 9 禁止 `*Store` 携带 `onXxx` 回调，工具与 HTTP 路由写白板/记忆一律经 `DaemonKernel` 受管 `Effect` 方法（原子写盘 → 登记 `(mtimeMs, size)` 自写指纹 → 发 `WorkspaceResourceChanged`）；外部编辑器直改磁盘由 `fs.watch` + `Stream.debounce` 捕获（过滤自写回声，外部覆写 `BOARD.md` 自动记入 `friction_events`）。

### 3.3 正交可观测性 `Layer`、虚拟时钟与休眠自愈
- **封轮单事务派生**：`turns.jsonl` 追加成功后，由 `JournalCommitSink` 同事务更新 `usage_ledger`、`turns_fts` 与 `entity_edges`，配合 `Effect.withSpan` 与 `Metric.*` 采集遥测；`friction_events` 仅记录真实人类纠偏（`coalesce / preempt_step / rewind / board_user_override / disposition_rejected`）。
- **挂钟休眠安全**：全服务端重试、探活、WS 回收、锁续期与 Cron 统一走 `Effect` `Schedule` + `Clock`（AST Gate 8）；`daemon.lock` 坚持 `PID` 存活优先于 `mtime` 防休眠脑裂，`SleepWakeMonitor` 检测到唤醒跳变时先续租锁再触发在途后台流 `attach_or_cancel` 恢复。

---

## 4. 全双工 Runtime、四级工具门禁与 Slices 6–9 扩展契约

### 4.1 双原生流铁律与四档抢占（Gear 1–4）
- **OpenAI Responses**：强制 `store: false` + 确定性 `prompt_cache_key` + 无 `previous_response_id` 本地全量重放（优先 WS/SSE `background: true`，仅在全局策略允许且显式返回 HTTP 400 不支持 `background` 时降级前台）。
- **Gemini Interactions**：采用 `background: true` + `store: true` 且不传 `previous_interaction_id`，持久化任务 ID 与不透明字符串 `event_id` 游标后发布，取消必经服务端确认。
- **Gear 1–4 `Scope` 边界**：Gear 1 `coalesce`（首步 `0` 可见字撤回合并）、Gear 2 `steer`（`STEP_BOUNDARY` 注入 `<steer_update>` 并固化为 `SteerTurnPart`）、Gear 3 `preempt_step`（仅关当前 `stepScope` 合成残局输出，100% 保住前 $0 \dots k-1$ 步缓存）、Gear 4 `abort_turn`（服务端确认取消并封存 `cancelled`）。

### 4.2 单真源工具中台与四级可变性门禁（`Effect.Schema` SSOT）

`ToolHost` 由 `daemon-core` 按 `ThreadMountPolicy` 装配，从同一份 `Effect.Schema` 自动导出顶层 JSON Schema 与 `.d.ts`/`.pyi` SDK 类型桩：

| 可变性 (`mutability`) | 暴露面 (`exposure`) | 同批并发 | 进 PTC 脚本？ | 代表工具操作 |
| --- | --- | --- | --- | --- |
| **`read_only`** | `"both" \| "sdk_only" \| "top_level"` | 自动并发批次 | ✅ **允许** | `recall`、`read_web`、`baka_tsuki`、`memory_{index,read,search}`、`board_read`、`subagent(inspect)`、`vault_*`、`host_telemetry` |
| **`append_only`** | 仅 `"top_level"` | 单步串行 | ❌ **拦截** | `memory_note`（独占新建 `memory/inbox/*.md`） |
| **`state_mutating`** | 仅 `"top_level"` | 单步串行 / `Deferred` | ❌ **拦截** | `board_{patch,archive}`、`subagent(spawn\|send\|steer\|abort)`、`ask_parent`、`await_threads`、`workbench_exec` |
| **`approval_required`** | 强制仅 `"top_level"` | 返回 `Deferred(AwaitingApproval)` | ❌ **绝对禁止** | 受控宿主机固定 `argv` 动作与外部写操作 |

### 4.3 Slices 6–9 外环模块契约
1. **Ring 1 受控算力舱（Slice 6 `@mas-chat/sandbox-compute`）**：挂载于 `"sandbox_artifact"`，提供绑定 `Thread` 生命周期的 `<MAS_CHAT_DATA_DIR>/workspaces/<threadId>/`（支持 `reset`，产物导出至 `artifacts/<threadId>/`）：
   - 双原生执行器（`ComputeRunner` 窄接口）：Node.js 24 `node --permission --allow-fs-read/write=<workspace> --max-old-space-size=256`（三端一致禁网/禁子进程/禁插件）与净空环境的 `python3 -I -B` + PEP 578（macOS `sandbox-exec` 禁网 + `taskpolicy -b` 绑 E-cores；Linux `bwrap --unshare-net`；Windows Job Object `KILL_ON_JOB_CLOSE`）；
   - `PtcHostBridge` 五重护栏：只读 `executeSdkOperation` + 受配额无状态单步 `llm_map`、跨桥/抓取/超时/`stdout` 字节硬顶、6 类正交 `PtcRunFailure`（`parse_failure | thrown_exception | invalid_completion | output_overflow | budget_expiry | aborted`）、`subcall` 进度广播与重复调用熔断、`stepScope` 终结器秒杀进程树。认识论上专司结构测绘与定量对勘，严禁拿 `grep` 替代文学潜台词顺读。
2. **跨重启汇合、`Dream` 闭环与 `WakeClock`（Slice 7）**：冷启动扫描 `thread_watches` 重挂监听；`Dream` 作为标准系统 `Thread` 运行；`schedules` 基于 `Schedule.cron` 联动 `SleepWakeMonitor`（`catch_up_once | skip_if_stale | fire_immediately`）投递 `Submit` 或超时 `ResolveCall`。
3. **三级可治理 Action 与 OS 原生借力（Slice 8）**：
   - `outbox_items` 草稿箱承接可逆行动草案与 `preview / diff`；`approval_required` 工具落盘 `approval_tickets` 并经 Web/CLI/原生生物鉴权（macOS Touch ID / Windows Hello / Polkit）拍板后投递 `ResolveCall`；
   - `local_vault_ro`（`vault:`）封装跨平台只读原语（macOS `mdfind`/`textutil`/Vision OCR、Windows Search/OCR、Linux `plocate`/`rg`/`pdftotext` 及只读 `node:sqlite`）。
4. **可演化 `workflows/*.md` 与三级 Proactive Service（Slice 9）**：基于 `effect/HKT` Selective 双解释器实现发车前 `0-Token` 静态权限/预算上界预检 ⊕ 动态 `Thread` 编排（工作流修订走 `Action Outbox` Diff 提案）；外部传感器遵循「Tier 0 零 Token 水位比对 → Tier 1 后台静默草稿入 `Outbox` → Tier 2 免打扰/冷却窗/驳回率自适应收敛」三级降噪漏斗。

---

## 5. 换帧、回退、财务护栏与 Schema v5 目录拓扑

- **滚动换帧与分支回退**：常驻根 `Thread` 在静默过期（Idle > 2h 且白板/记忆已变）、正文硬顶（`> 240k` 字符）或显式 `Submit({ rollover: true })` 时前移 `contextStartTurnId` 并刷新 `frozenInstructions`（零旧帧摘要垫片，历史细节按需 `recall`）；走偏时仅限人工执行 `Rewind(toTurnId)` 回拨 `headTurnId`（保住分叉前前缀缓存并记入 `friction_events`）。
- **Subagent 三重护栏**：并发信号量 `MAS_CHAT_MAX_CONCURRENT_SUBAGENTS`（默认 `2`）、单轮上限 `24` 步结合 `retired` 进展熔断、以及基于 `usage_ledger` 的后台每日总花费上限（默认 `\$2.00`，超限仅暂停新派生子线程，不影响主对话）。
- **`.chat-runtime-v2`（Schema v5）物理布局**（由 `apps/daemon` 独占写租约，`0600` Bearer + 回环 `Host/Origin` 校验）：

```text
.chat-runtime-v2/
├── format.json                  # { "schemaVersion": 5 }（拒绝静默覆写非空未标记目录）
├── daemon.lock / daemon.json    # PID 活性单写者锁与 0600 鉴权端点元数据
├── state.sqlite                 # WAL 单写者内核库：threads, thread_watches, board_state, board_revisions,
│                                #   entity_edges, friction_events, turns_fts(_meta), usage_ledger
│                                #   [Slices 7–8 预留]: schedules, outbox_items, approval_tickets
├── web-documents/               # 不可变网页快照缓存 (SnapshotStore, doc:<id>)
├── artifacts/<thread-id>/       # 持久化结构化产物 (artifact:<thread>/<file>)
├── workspaces/<thread-id>/      # [Slice 6] 受控算力舱线程工作目录
├── workflows/*.md / vaults.json # [Slices 8–9] 受管常规例程与本地只读文献库白名单
├── board/                       # BOARD.md (<=120L / <=8KB) + archive/YYYY-MM.md
├── memory/                      # 纯 Markdown 四层记忆 (MEMORY.md / user.md / topics/ / inbox/)
└── threads/<thread-id>/         # turns.jsonl (session.created + turn.committed) + inflight.json
```

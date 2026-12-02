# Schema v5.0 垂直切片台账与跨切片端口活性矩阵

> **关联规范**：[capability-checklist.md](./capability-checklist.md)（全量 Agent 能力与防遗忘 Checkbox 北极星总表）、[daemon-architecture-design.md](./daemon-architecture-design.md)（总体架构与事件/安全契约）、[architecture-diagrams.md](./architecture-diagrams.md)（包分层 DAG 与状态时序图）、[agent-memory-design.md](./agent-memory-design.md)（四层记忆与 `BOARD.md`）、[context-folding-design.md](./context-folding-design.md)（`180k` 冷热折叠）、[technical-route.md](./technical-route.md)（ADR 台账）。  
> **切片封板纪律**：功能切片（Slices 5.8–9）及缺口修复封板须满足 `pnpm run typecheck`、`pnpm test`（含属性测试与 [architecture-dag.test.ts](../packages/protocol/src/architecture-dag.test.ts) AST Gates 1–13）及 `.agents/plugins/step-audit/` 双路 Gemini 4 Neon 盲审全绿，同步将 §2 对应预留端口翻转为 `🟢 Live`，并在 [capability-checklist.md](./capability-checklist.md) 中勾选已端到端贯通的条目。

---

## 1. 全局切片进度总览

| 切片 | 核心交付范围 | 当前状态 | 基线水位 |
| --- | --- | --- | --- |
| **Slices 1–5** | 双原生流式底座、8 态 `TurnStateMachine`（Gear 1–4）、四层扁平记忆与 `BOARD.md` 三路合并、`127.0.0.1` 单写者守护进程、薄 CLI 与三栏 Web 工作台 | 🟢 **已封板** | 单源 `WorkbenchStore` 投影 |
| **Slices 5.5–5.6** | `typescript@7.0.2` 原生并行编译链、双端热连接池（OpenAI WS / Gemini Keep-Alive）、`Effect.Schema` SSOT 与 Gate 6 反双栈棘轮 | 🟢 **已封板** | `50,463` prod LOC |
| **Slice 5.7** | **Schema v5 清洁架构重铸**：统一扁平 `Thread` 执行串、闭合事件代数（`5 命令 × SubscriptionRef × 4 事件`）、纯函数 `TurnChannel`、`Schedule/TestClock`、零回调可观测性 `Layer`、物理清除 22 个旧双物种/旁路模块与薄客户端 `storage` 依赖 | 🟢 **已封板** | `41,870` prod LOC（-17.0%），44 files / 280 tests（含 PBT & Gates 1–9 全绿） |
| **Slice 5.8** | **`Thread` 生命周期治理微切片组（[实施计划](./thread-lifecycle-remediation-plan.md)）**：`5.8.0` 13-Gate 死门禁与双路 Neon 盲审套件（🟢 已完成）→ `5.8.1` 存储私有化、外围 ocap Facets 与手动重命名（🟢 外围就绪）→ **`5.8.2`（`a/b`）`Thread` 整体耦合状态代数、单发 `Step` 异步回流与常驻 `AgentCell`** → `5.8.3` 受管 `AuxModelPool` 零阻塞自动命名 → `5.8.4` 声明式 `PromptRecipe` 上下文组装、授权持久化与自动换帧 | 🟡 **进行中（`5.8.0–5.8.1` 外围就绪，架构已锁死待启 `5.8.2a`）** | `#private` 存储 + 外围 ocap Facets + 烧除 92 项旧债基线 |
| **Slice 6** | `@mas-chat/sandbox-compute`（`Scope` 托管 `node --permission` + 系统隔离 Python + 只读 `PtcHostBridge` & 无状态单步 `llm_map` + `.d.ts`/`.pyi` SDK） | ⚪ **待启动** | 合龙 `sandbox_artifact`、`workspaces/` 与 `SandboxCpu` `wchan` |
| **Slice 7** | `thread_watches` 跨重启冷恢复、标准系统 `Thread` 形态 `Dream` 巩固闭环、休眠感知 `WakeClock`（`Schedule.cron` + `schedules`）与自治唤醒 | ⚪ **待启动** | 闭合跨重启条件唤醒、`Dream` 执行串与合盖错峰补跑 |
| **Slice 8** | 三级可治理 Action（`Action Outbox` 草稿箱 + 第四档 `approval_required` `ToolOutcome.Deferred` 审批单 + `local_vault_ro` 只读连接器） | ⚪ **待启动** | 合龙审批票据流与个人真实语境连接器 |
| **Slice 9** | 可演化 `workflows/*.md` 例程引擎（Selective 静态图预检 ⊕ 动态执行）与三级降噪 Proactive Service 闭环 | ⚪ **待启动** | 合龙 `TriggerSourceAdapter`、草稿预备与注意力自适应分流 |

---

## 2. 跨切片协议字段与端口活性矩阵（Field Liveness Matrix）

| 协议字段 / 端口槽位 | 定义位置 | 生产写入方（Producer） | 消费读取方（Consumer） | 当前状态 |
| --- | --- | --- | --- | --- |
| 4 态耦合 `TrajectoryState` (`CommittedBase × Draft`) / `ThreadCommand` (5) / `ToolOutcome` (2) / `WorkspaceEvent` (4) / `WaitChannel` | `protocol/src/` | `Data.TaggedEnum` + `Effect.Schema` | Layer 2–5 全栈直通（砍除顶层 `Queued`，AST Gates 7 & 9 守卫） | 🟡 **Slice 5.8.2 升级合龙** |
| 无状态单发 `Step` 算子（`ModelStep` + `ToolStep`） | `protocol/src/` | 薄 `ProviderFrame` 适配器 + 本地工具中台 | 常驻 `AgentCell` 纪元回流与无状态 5 里程碑 `inflight.json`（退役 `TurnChannel / Burst / Attempt / TurnStateMachine`） | 🟡 **Slice 5.8.2 升级合龙** |
| `Schedule` + `Clock` / `TestClock` | `protocol` / `storage` / `loopback` / `runtime-*` / `daemon-core` | `effect/Schedule` & `Clock` | 退避重试、探活、空闲回收、锁心跳、`fs.watch` 防抖与虚拟时钟单测 | 🟢 **Live（Slice 5.7，Gate 8 守卫）** |
| 常驻轻量 `AgentCell` + `SubscriptionRef<Thread>` + `thread_watches` | `daemon-core/src/` & `storage/src/` | 单线程串行门纯函数状态跃迁与 `Step` 纪元回流 | 0 空闲执行资源（无 Orleans 钝化戏剧）与 `WatchStep` 汇合唤醒 | 🟡 **Slice 5.8.2 升级合龙（跨重启冷恢复完备验证于 Slice 7）** |
| `@mas-chat/storage` 统一全状态快照提交 (`saveThreadSnapshot`) + `Tracer` + `Metric` | `storage/src/` & `daemon-core/src/` | `turns.jsonl`（自包含帧坐标）Write-Ahead 追加 + `AgentCell` 门内同步 SQLite 单事务 | 原子同步 `threads / thread_watches / usage_ledger(按 step_epoch 幂等) / turns_fts / entity_edges` 与崩溃前滚（退役 `JournalCommitSink` 与 `#lastSealed`） | 🟡 **Slice 5.8.2 升级合龙（Gate 9 & 10 守卫）** |
| `EntityRef`（`mem:` / `board#` / `archive:` / `thread:` / `turn:` / `doc:` / `artifact:`）与 `2_400` 内联预算 | `protocol/src/entities.ts` | `MemoryStore` / `BoardStore` / `AgentCell` / `web-tools` | `recall` 工具包、封轮引用边提取与 Web 抽屉 | 🟢 **Live（Slice 5.7）** |
| `ToolCapabilityScope`: `"sandbox_artifact"`、`PtcRunFailure`、`WaitChannel.SandboxCpu` & 无状态 `llm_map` | `protocol/src/{tool-host,agent-events}.ts` & `packages/sandbox-compute` | `@mas-chat/sandbox-compute`（Node Permission + 隔离 Python + `PtcHostBridge`） | Slice 6 近存计算、`workspaces/<id>/`、`artifacts/<id>/` 与真实 CPU 采样 | 🟡 **Reserved → Slice 6 合龙** |
| `thread_watches` 冷启动恢复、`Dream` 系统 `Thread` & `WakeClock` (`schedules`) | `storage` / `daemon-core` / `apps/*` | 启动扫描器、`Dream` 脱水简报器与 `Schedule.cron` 日程投影 | `ResolveCall` 恢复流、`POST /api/dream` 重接与合盖错峰补跑 | 🟡 **Reserved → Slice 7 合龙** |
| `Action Outbox` (`outbox_items`)、`SuspendReason.AwaitingApproval` (`approval_tickets`) & `local_vault_ro` (`vault:`) | `protocol` / `storage` / `daemon-core` / `apps/*` | 草稿预备器、`approval_required` 顶层拦截与本地只读连接器 | Web/CLI/Touch ID 带外拍板 -> `ResolveCall` 及个人文献秒查 | 🟡 **Reserved → Slice 8 合龙** |
| `workflows/*.md` Selective 双解释器 & `TriggerSourceAdapter` | `daemon-core` / `apps/*` | `StaticPlanAnalyzer` ⊕ `LiveKernelInterpreter` 与外部传感器 | 发车前 `0-Token` 权限/预算预检、工作流 Diff 提案与三级主动降噪漏斗 | 🟡 **Reserved → Slice 9 合龙** |

---

## 3. 待实施垂直切片与准出门禁（Slices 6 → 9）

### Slice 6 — `@mas-chat/sandbox-compute` Ring 1 近存受控算力舱与只读 `PtcHostBridge`
- [ ] 新建零厂商 SDK 依赖包 `packages/sandbox-compute`（Layer 1），挂载至 `ToolCapabilityScope = "sandbox_artifact"`，经 `Effect.acquireRelease`（绑定 `stepScope`）托管子进程并实时采样更新 `WaitChannel.SandboxCpu(pid, utimeMs)`。
- [ ] 落地双原生零外网执行器：Node.js 24 `node --permission` 跨三端权限沙盒 + 系统隔离 Python（`python3 -I -B` + PEP 578 + macOS `sandbox-exec` 禁网 & `taskpolicy -b` E-core 钳制 / Linux `bwrap --unshare-net` / Windows Job Object）。
- [ ] 落地宿主侧 `PtcHostBridge`：编译期 + 运行期双层强制仅暴露 `mutability === "read_only"` 操作、受总配额钳制的无状态单步语义算子 `llm_map`、确定性 `.d.ts`/`.pyi` SDK、6 类 `PtcRunFailure` 及 `workspaces/<threadId>/` → `artifacts/<threadId>/` 产物闭环。
- **准出门禁**：越界读写/联网拦截、非 `read_only` 编译期+运行期双拒绝、Gear 3/4 抢占秒杀进程树零僵尸残留单测全绿。

### Slice 7 — 跨重启因果监听冷恢复、系统 `Dream` 执行串闭环与休眠感知 `WakeClock`
- [ ] 打通 `state.sqlite` `thread_watches` 跨进程重启冷恢复、基于标准系统 `Thread` 的 `Dream` 记忆巩固闭环（重接守护进程/CLI/Web 触发入口，前置 `.dream/snapshots/` 失败回滚与隐式级联失效裁决），以及 `autoHop < 3` 端到端防自激验证。
- [ ] 落地基于 `Schedule.cron` 的 `schedules` 世界时间日程表（联动 `SleepWakeMonitor` 实施 `catch_up_once | skip_if_stale | fire_immediately` 错峰自愈，触发时投递标准 `Submit` 或超时 `ResolveCall`）。
- **准出门禁**：`All / Quorum / FirstSuspended` 跨重启零轮询唤醒 PBT、`Dream` 级联失效巩固单测、合盖错峰补跑 `TestClock` 单测与连续自治熔断单测全绿。

### Slice 8 — 三级可治理 Action 体系（`Action Outbox` + `ApprovalGate` + 首批个人只读连接器）
- [ ] 落地 `outbox_items`（免批可逆行动草稿箱与 `preview / diff`）与第四档 `mutability: "approval_required"`（顶层工具保持零预落库副作用返回纯意图 `ToolOutcome.Deferred(AwaitingApproval)`，在 `Thread` 提交进入 `Suspended` 时随 `saveThreadSnapshot` 同事务原子物化 `approval_tickets`、离开 `Suspended` 时同事务核销，经 Web/CLI/原生生物鉴权拍板后以固定无 Shell `argv` 执行并投递 `ResolveCall` 恢复原线程；驳回自动记入 `friction_events`）。
- [ ] 挂载 `local_vault_ro`（`vault:` Spotlight `mdfind` / `textutil` / Vision OCR / 只读 SQLite）等受权白名单（`vaults.json`）只读连接器。
- **准出门禁**：`approval_required` 物理禁入 PTC、挂起零驻留、批准幂等执行唤醒、敏感路径黑名单拦截与驳回摩擦记录闭环测试全绿。

### Slice 9 — 可演化 `workflows/` 例程引擎、Selective 双解释器与三级 Proactive Service 闭环
- [ ] 落地 `.chat-runtime-v2/workflows/*.md` 受管例程规范与基于 `effect/HKT` 的双解释器（发车前 `StaticPlanAnalyzer` `0-Token` 提取拓扑/权限/预算上界 ⊕ 运行期 `LiveKernelInterpreter` 编排标准 `Thread`），支持对话向 `Action Outbox` 提交工作流 Diff 提案。
- [ ] 落地 `TriggerSourceAdapter`（受权目录 `FSEvents`、网页 `ETag`、日程窗口）与三级主动降噪漏斗（`0-Token` 水位比对 → 后台静默草稿入 `Outbox` → 注意力治理分流与冷却/驳回率自适应收敛）。
- **准出门禁**：工作流静态越界拦截、对话生成工作流 Diff 草案与三级降噪主动漏斗集成测试全绿。

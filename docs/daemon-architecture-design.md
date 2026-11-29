# 本地桌面常驻多 Bot 智能体系统总体架构规范：同心三环、微秒级事件内核与操作系统原生借力

状态：Architecture Locked（Concentric Rings, SQLite Fast-Path & OS-Native Leverage Baseline；关于全栈 `effect@4` 替换重构、一等 `AgentCell` 与因果票据等 Schema v5.0 升级以 [personal-agent-v5-design.md](./personal-agent-v5-design.md) 为准）  
日期：2026-11-28（退役 v4.2 过渡期手搓原语与一次性二等 Worker 假设）

## 0. 架构文档导航地图（Active Baseline vs Historical Records）

本仓库文档体系围绕以下 **7 份现行有效基线规范（Active Baseline）** 组织（早期探索与阶段整固归档文档已在各自页首显式标注 `Historical / Archived / Superseded`）：

1. **[daemon-architecture-design.md](./daemon-architecture-design.md)（本文档）**：长期不变的系统物理边界——同心三环安全隔离、角色个性化/无偏二分、微秒级 SQLite 快慢平面、8 态全双工 Runtime、四级可变性工具门禁与桌面 OS 原生借力矩阵。
2. **[personal-agent-v5-design.md](./personal-agent-v5-design.md)（Post-Slice 5 / Schema v5.0 演进总纲）**：全栈官方 `effect@4` 替换式重构宪章（`Slice 5.6`）、TypeScript 7 原生编译链、统一五态 `AgentCell` 进程内核、零轮询代数 `ContinuationTicket`、双端协议级热长连接 + `gemini-4-hydrogen` 冷唤醒分层、`Action Outbox` / `ApprovalGate`、可演化 `workflows/` 与三级降噪 Proactive Service。
3. **[architecture-diagrams.md](./architecture-diagrams.md)**：高信噪比结构与并发时序全景图（由 `architecture-dag.test.ts` 在测试期自动锁死包分层 DAG 与反双栈 AST 棘轮）。
4. **[agent-memory-design.md](./agent-memory-design.md)** & **[agent-memory-reference.md](./agent-memory-reference.md)**：单层扁平四级个人记忆、`BOARD.md` 小节级三路合并、`Dream` 级联失效裁决及 2026 前沿记忆实证消融约束。
5. **[context-folding-design.md](./context-folding-design.md)**：`180k` 单调水位线跨轮轨迹折叠、保正文双引擎原生重放与 Token-0 前缀缓存保护规范。
6. **[implementation-plan.md](./implementation-plan.md)**：垂直切片交付台账、替换清退清单与跨切片协议字段活性矩阵（Field Liveness Matrix）。
7. **[technical-route.md](./technical-route.md)**：按时间倒序维护的架构决策记录（ADR）。

---

## 1. 系统定位、同心三环边界与主从本体正交二分

### 1.1 核心哲学：微内核自研 + 操作系统原生借力（OS-as-a-Service）+ 严禁裸 Shell 逃逸

本系统运行在个人桌面电脑（macOS、Linux 与 Windows 11 一等公民）之上，直接构建于官方 `openai`（Responses API）与 `@google/genai`（Interactions API）原生流式底座之上，**不引入第三方通用 Agent 框架，也不退化为自动扫描篡改代码仓库的 SWE Coding Agent**。

为避免单兵工程陷入「要么局限于纯封闭文本玩具，要么裸开宿主机 `bash` 自杀」的虚假二选一，全系统按风险与平台耦合度严格划分为 **同心三环（Three Concentric Rings）**：

```text
┌─────────────────────────────────────────────────────────────────────────────────┐
│ Ring 2 — 受控宿主机系统服务桥与带外审批环 (OS-as-a-Service & Approval Gate)     │
│  [Post-Slice 6 按需插件化扩展：从 Personal Agent 平滑演进至桌面 Super Agent]     │
│  • 守护底座借力：系统钥匙串读密钥 (Keychain/DPAPI/libsecret) | caffeinate 防休眠 │
│                  | launchd / systemd --user 崩溃自愈与按需端口唤醒               │
│  • 只读感知借力 (mutability="read_only", 支持并发批次与只读 PTC 脚本聚合)：      │
│      Spotlight/mdfind 毫秒级全文索引 | textutil & Vision 神经引擎本地脱壳/OCR   │
│      | Zotero/Books 本地应用只读 SQLite 直连 | 无 Shell 宿主机负载遥测探针       │
│  • 特权动作闸门 (mutability="approval_required", 仅限 top_level, 严禁进 PTC)：   │
│      固定 argv 无 Shell 意图 -> Daemon 挂起 ApprovalTicket -> Touch ID/Web 拍板 │
│  ┌───────────────────────────────────────────────────────────────────────────┐  │
│  │ Ring 1 — 近存受控算力舱 (Tier-2 Controlled Workbench — Slice 6)           │  │
│  │  • 跨三端零依赖底座：Node.js 24 原生 `node --permission` C++ 权限沙盒     │  │  │
│  │    (硬禁网络/子进程/原生插件，锁死 workspaces/<id>/ 读写与 V8 堆上限)     │  │  │
│  │  • 科学/文本底座：`python3 -I -B` + PEP 578 + macOS `sandbox-exec` 禁网   │  │  │
│  │    + `taskpolicy -b` 能效核后台钳制 (Linux `bwrap` / Windows Job Object) │  │  │
│  │  • 宿主侧 CQS `PtcHostBridge`：100% 仅暴露当前角色受权的 `read_only` 工具 │  │  │
│  │  • 可插拔升级缝：远期重型工程需求可无缝替换硬件级 MicroVM (`vsock`)       │  │  │
│  │  ┌─────────────────────────────────────────────────────────────────────┐  │  │
│  │  │ Ring 0 — 跨平台函数式认知与事件微内核 (effect@4 单一底座)           │  │  │
│  │  │  • 双原生流式引擎 (WS/H2 长连接) + 显式 8 态 TurnStateMachine       │  │  │
│  │  │  • 单写者 node:sqlite 微秒级内核总线 + Inline & Spill 引用图链式召回│  │  │
│  │  │  • 统一 AgentCell (常驻个性化 Bot vs 零画像 Scoped Worker) [5.6/7]  │  │  │
│  │  │  • Effect.Schema 单真源工具中台 (.pyi/.d.ts 桩编译) [Slice 5.6 合一]│  │  │
│  │  │  • 127.0.0.1 零信任守护进程 (`apps/daemon`) + 薄 CLI + 三栏 Web 台  │  │  │
│  │  └─────────────────────────────────────────────────────────────────────┘  │  │
│  └───────────────────────────────────────────────────────────────────────────┘  │
└─────────────────────────────────────────────────────────────────────────────────┘
  ❌ 永久红线（任何环均严禁突破）：
     1. 严禁向 LLM 暴露任意非结构化宿主机 Shell (`bash`/`zsh`/`pwsh`) 或自动扫改宿主机代码仓库；
     2. 严禁将用户操作系统密码、API 密钥或凭据明文写入提示词、`turns.jsonl` 或云端请求；
     3. 严禁注册 LLM 可调用的常驻 Bot 间点对点私聊工具（防 Framing Bias 与跨模顺从回音室）；
     4. 严禁在 `turns.jsonl` 或 `state.sqlite` 中落盘机器特定的宿主机绝对路径。
```

### 1.2 主从双层本体正交二分与非对称预算约束

为同时解决「人类会话微操带宽瓶颈（3～5 个活跃 Session 上限）」「跨帧/跨模型工作态失忆」「过度个性化税（Memory Tax）」以及单会话模型天然的「自己硬干不派单惰性（Delegation Reluctance，`superagent.md` §7.1）」，系统在本体与物理预算上严格正交切分为两层：

| 维度 | **Resident Bot（常驻主脑 / 多头交互路由层）** | **Background Worker（无个性化后台执行层）** |
| --- | --- | --- |
| **个性化边界** | **强 Personal 化**：挂载个人四层记忆（`MEMORY.md` / `user.md` / `topics/`）与全局工作白板（`BOARD.md`），承接长期认知品味与默契 | **零自我画像污染（`memoryScope: "none"`）+ 可选客观标尺投影（`rubricRefs`）**：不可见且不可写 `MEMORY.md`、`user.md` 与 `BOARD.md` 手写区（零迎合税）；允许 `JobBrief.rubricRefs` 显式挂载只读方法论标尺（如 `mem:topics/reading-craft.md`） |
| **任务规约与轮次硬预算** | **无任务 Spec + 轻量前台轮次上限（默认 `maxToolRounds = 6`）**：通用前沿强推理基模自由思辨、即时快查与全局统筹；物理限制前台重度循环，机制化推动多步重活下放给 Worker | **强任务 Spec + 重度执行预算（默认 `maxToolRounds = 24`）**：由自包含的客观 `JobBrief` 限定目标、能力域黑名单守卫、授权引用闭包（`refs ∪ rubricRefs ∪ runMintedRefs`）与 Token 预算，专注高吞吐深度执行 |
| **模型选型** | 强推理前沿模型并列常驻（如 `gpt-6-astra`、`gemini-4-argon`、`gemini-4-carbon`） | 按任务异构分层选配（高频初筛/分诊默认 `gemini-4-hydrogen`，深层核查采用 `carbon` / `astra`） |
| **进程底座与生命周期** | **永久常驻（Resident Bot Cell）**：对外呈现唯一连续对话流，水下按物理 `Epoch` 滚动换帧（含 `idle` 态因果唤醒防抖护栏） | **受限多轮一等单元（Scoped Worker Cell）**：在 `Slice 5.6` 中与主脑统一收敛至五态 `AgentCell`（**退役 v4.2 一次性 `turnCount = 1` 割裂包装**），支持多轮持久化轨迹、`[BLOCKED]` 零内存挂起冷恢复（`worker.resume`）、`tail_continue` 尾递归换帧及父信封严格扣减的有界预算（详见 [personal-agent-v5-design.md](./personal-agent-v5-design.md) §2） |
| **跨体协同边界** | **零私聊工具（无 `peer`）**：跨常驻 Bot 协同仅走人类可读的 `BOARD.md` 共享桌面，或由**人类在控制面显式发起中性无偏二审（`sayNeutralReview`）** | **同层 Worker 零点对点通信**：仅通过订阅同一作用域事件（§3.2）获知共享前提变更，并经 SQLite 纯因果汇合门（`all / quorum / race`）统一回流父节点或任务台 |

---

## 2. 微秒级 SQLite 内核 vs 秒级 LLM 外设：双平面状态校准与三路合并

### 2.1 时间尺度分离定律（Kernel-as-CPU）

在现代 NVMe 桌面上，进程内同步 `node:sqlite`（`WAL` + `synchronous = NORMAL`）与云端大模型 API 存在 **`10^5 ~ 10^6` 倍** 的物理延迟鸿沟（MacBook Air 实测：SQLite 单点读 `~1.9 µs`、CAS 写 `~10.7 µs`、含 WAL 刷盘信号闭环 `~2.0 ms`；而 LLM 单步响应为 `5,000 ~ 60,000 ms`）。

因此，**`StateStore`（`state.sqlite` + 进程内活跃运行表）充当微秒级高频 CPU/MMU，而各个大模型只是挂在内核总线上的慢速异步 DMA 外设**。凡能由确定性代码在微秒级完成的路由、状态追踪、合并、配额裁决与安全门禁，一律走内核 **Fast Path**，绝不阻塞在 LLM **Slow Path** 上。

### 2.2 四级认知栈与 `BOARD.md` 快慢读写解耦协议

```text
1. 情节原始真源（Episodic Trace）   ──▶ epochs/*/turns.jsonl, jobs/*/turns.jsonl, web-documents/, artifacts/（不可变真源）
2. 系统工作记忆（Working Memory）   ──▶ board/BOARD.md（自由认知白板）⊕ 内核实时 <live_state>（权威运行拓扑）
3. 边缘缓冲队列（Staging Buffer）   ──▶ memory/inbox/（实时原子便签）+ board/archive/（已下桌结案事项）
4. 长期认知记忆（Long-Term Memory） ──▶ memory/MEMORY.md（纯中性单层路由目录）+ user.md + topics/*.md（单行 summary + 自由正文，经手动 Dream 显式/隐式级联失效裁决巩固；严禁多级摘要金字塔与自动生成冗长 Skill）
```

内核对 `BOARD.md` 实施严格的 **快慢读写解耦**：
1. **零预设认知槽位 + 轻量认知溯源标记**：全局唯一 `<MAS_CHAT_DATA_DIR>/board/BOARD.md`（硬顶 **≤ 120 行且 ≤ 8 KB**，完结事项归入 `board/archive/YYYY-MM.md`）。约定 `[user]`、`[verified: <ref>]`、`[hypothesis: @astra]` / `[disputed: @astra vs @argon]` 三类内联溯源标记，保留异构模型间的健康认知张力。
2. **运行态 100% 内核微秒级直写**：活跃 Bot 相位、Worker 步进与在途任务在事件发生 `10 µs` 内落入 `state.sqlite`，由内核实时拼装只读 `<live_state>` 块，严禁手抄进 `BOARD.md`。
3. **零 RTT 水位线拉取读取（零破缓存）**：每个 `Epoch` 首轮启动时将当刻 `BOARD.md`（版本 $R_0$）与 `MEMORY.md` 锁入顶层 `instructions` 并**在单 Epoch 内逐字节冻结不变**（保住 95% 前缀缓存折扣）；后续轮首或步间边界（`STEP_BOUNDARY`）若检测到 `seenBoardRev < currentBoardRev`，内核以 `2 µs` 计算出 `<board_delta rev="R_seen->R_now">` 垫入当步输入尾部并推进水位线。
4. **小节级确定性三路自动合并（Section-Level 3-Way Merge）**：`board_revisions` 保留最近 32 版快照；当 `baseRev < headRev` 时按 Markdown `##` 小节执行亚毫秒级三路合并（不同小节或同小节纯追加自动无感合入，仅在同小节删除/改写既有行时返回结构化 `board_conflict`）。

---

## 3. 事件驱动内核总线：快慢路径、订阅直通与 `Inline & Spill` 链式召回

### 3.1 两级事件过滤与忙时积压批处理（`TriggerBatcher`）
所有驱动系统流转的信号——人类输入、Worker 交付物（`Deliverable`）、Worker 求援（`blocked`）、`BOARD.md` 修订与外部感知源（`sensor:*`）——统一持久化于 `state.sqlite` 的 `signals` 表：
- **Fast Path 准入去重**：微秒级滤除空变更与连续重复修订，按 `deliveryPolicy`（`"notify"` 立即唤醒 vs `"stage_silent"` 静默挂卡待 `promote`）分流；
- **忙时并行 Prefill 批处理**：目标常驻 Bot 正在执行时到达的非抢占型信号自动积压，在下一个 `STEP_BOUNDARY` 或新轮起点单事务原子排空为单个 `<trigger_batch>` 注入，将多次重型上下文重扫合并为单次 Prefill。

### 3.2 多对多作用域订阅与 Fast-Path 直通路由（`SubscriptionRouter`）
`state.sqlite` 维护 `subscriptions(subscriber_kind, subscriber_id, scope_key)`：
- 派发 `job_x` 时自动订阅 `job:<job_x>` 及 `JobBrief` 关联的 `board#<section-slug>` / `topic:<slug>`；
- 针对 `job_x` 的直接纠偏或所订阅白板小节的前提更新，由内核微秒级直通注入活跃 Worker 句柄（省去主脑中转的 30%+ 轮次与缓存税）；若超出 `JobBrief` 授权范围，Worker 以 `status: "blocked"` 结构化退回主脑统筹。

### 3.3 上下文窗口视作 L1 Cache：`Inline & Spill` 与全图链式召回（`recall`）
1. **全局强类型相对实体引用（`EntityRef` + `entity_edges` 图谱）**：
   - 已激活命名空间：`turn:<botId>/<turnId>`、`epoch:<epochId>`、`job:<jobId>`、`group:<groupId>`、`board#<slug>`、`archive:<YYYY-MM>#<slug>`、`mem:<path>`、`doc:<snapshotId>[#L1-L80]`、`artifact:<ownerId>/<filename>[#L1-L80]`；
   - Ring 2 预留命名空间：`vault:<mount>/<relpath>`（受权本地只读文献仓）、`ext:<provider>:<id>`（学术/外部只读连接器）、`kg:<entityId>`、`skill:<skillId>`。
2. **统一 `Inline & Spill` 契约**：跨组件注入与 `recall` 返回仅内联热摘要（`≤ 2,400` 字符）与一跳关联邻居 `relatedRefs`，超长正文留驻磁盘并附带精确 `offset` 续读游标。
3. **角色隔离与动态血缘闭包（Run-Minted Provenance）**：常驻 Bot 可全图跨帧召回；后台 Worker 的 `recall` 严格锁死在 **`JobBrief.refs ∪ JobBrief.rubricRefs ∪ runMintedRefs`**（当轮亲手抓取的 `doc:*` 与产出的 `artifact:*` 自动授权并登记 `cites` 边，预存私人 `mem:*` 100% 物理隔离）。

### 3.4 交互摩擦遥测（`friction_events`）与桌面休眠自愈巡检（`KernelWatchdog` + `SleepWakeMonitor`）
- **交互塑造记忆**：内核自动采集 `turn_coalesced`、`step_preempted`、`board_user_override`、`deliverable_disposition` 与 `recall_hit` 五类微秒级遥测，供手动 `DreamRunner` 执行显式/隐式级联失效裁决与低效记忆修剪。
- **零 Token 巡检与休眠唤醒闭环**：`KernelWatchdog` 负责冷启动与合盖唤醒后的远端后台任务 `attach_or_cancel` 自愈及连续重复工具调用（`identicalCallStreak >= 3`）熔断；`apps/daemon` 的 `SleepWakeMonitor` 监测挂钟跳跃，唤醒时先刷新 `daemon.lock` 心跳（`PID` 存活优先于挂钟 `mtime` 防双写脑裂），再自动续接在途后台流。

---

## 4. 全双工 Runtime、四级可变性工具中台与 Tier-2 受控算力舱

### 4.1 显式八态 `TurnStateMachine`、`TurnExecution` 与四档保前缀抢占（Gear 1–4）

双原生运行时（`@mas-chat/runtime-openai`、`@mas-chat/runtime-gemini`）共享 `@mas-chat/protocol` 纯函数八态有限状态机（`PREPARING` → `STEP_QUEUED_OR_THINKING` → `STEP_STREAMING_TEXT` / `EXECUTING_LOCAL_TOOLS` → `STEP_BOUNDARY` / `PREEMPTING_STEP` / `CANCELLING_TURN` → `TERMINAL`）与双层取消控制器（单步级 `stepController` vs 整轮级 `turnController`），暴露活体句柄 `TurnExecution`：

- **Gear 1（`coalesce` 未成文无感合流）**：仅在 `idx === 0 && visibleChars === 0` 窗口内撤回首步并合并输入重发，原子分配替换 `turnId`。
- **Gear 2（`steer` 步间顺滑注入）**：推入无锁队列，在 `STEP_BOUNDARY` 包裹 `<steer_update>` 追加至 `run.prefix` 尾部，95% 前缀缓存零损命中。
- **Gear 3（`preempt_step` 保前缀外科手术抢占）**：仅掐断正在走偏的第 $k$ 步 `stepController` 并闭合未完 `call_id`（保留已完成并行工具结果与 `ToolPreemptedError` 残局输出），**100% 保住前 $0 \dots k-1$ 步推理密文/签名与热缓存**直入第 $k+1$ 步。
- **Gear 4（`abort_turn` 硬急停封存）**：向服务端确认取消，干净封存 `status: "cancelled"` 与累计槽位账单；最外层单出口 `try / catch / finally` 强制收束全部未决 Promise Waiter。
- **冷折叠纠偏锚点保真**：轮内 `<steer_update>` 提取为一等公民 `SteerTurnPart`，退入 `180k` 冷区折叠时与 `user` 及 `final_answer` 一并原字保留。

### 4.2 单真源透明工具中台（`Effect.Schema` SSOT Tool Hub）与四级可变性安全门禁

工具层在 `@mas-chat/protocol` 与 `@mas-chat/backends` 中统一收敛为**单真源声明（Slice 5.6 起由手写 JSON Schema 字面量全面替换为 `Effect.Schema` SSOT）、双表面自动投影（顶层原生 JSON Schema ⊕ 确定性编译的 `.pyi` / `.d.ts` SDK 类型桩）**，并按可变性与副作用半径实施 **四级门禁分类（贯通 Ring 0 → Ring 2）**：

| 可变性等级 (`mutability`) | 允许暴露面 (`exposure`) | 同批并发策略 | 允许进入 PTC 脚本？ | 典型工具操作（含 Ring 0–2） |
| --- | --- | --- | --- | --- |
| **`read_only`** | `"both"` / `"sdk_only"` / `"top_level"` | 连续只读调用自动 `Promise.all` 并行 | ✅ **允许**（经 `executeSdkOperation`） | `recall`、`read_web`、`baka_tsuki_*`、`memory_{index,read,search}`、`board_read`、`worker_status`；及 Ring 2 `vault_*`（Spotlight/`textutil`）、`host_telemetry`（`vm_stat`/`sysctl`） |
| **`append_only`** | 仅 `"top_level"` | 严格单步串行 | ❌ **物理拦截** | `memory_note`（只追加 `memory/inbox/*.md`） |
| **`state_mutating`** | 仅 `"top_level"` | 严格单步串行 | ❌ **物理拦截** | `board_{patch,archive}`、`worker_{spawn,steer,cancel}`、Ring 1 `workbench_exec`（写工作台与 `artifacts/`） |
| **`approval_required`** *(Ring 2 预留)* | 强制仅 `"top_level"` | 挂起单步等待人类拍板 | ❌ **绝对禁止** | 宿主机受控变更动作（固定 `argv` 模板，如清理缓存、挂载外部库）与外部系统写操作 |

> **为什么这套四级门禁是通往 Super Agent 的安全基石？**  
> 例如用户发出复合指令*“看一下当前 MBA 负载，要不要清理缓存”*：前半句诊断走 `read_only` 的 `host_telemetry`，模型可在沙盒脚本内一次性拉取计算指标而不污染上下文；后半句若真需执行宿主机动作，因标为 `approval_required` 被物理挡在 PTC 循环之外，只能在顶层声明式发起，由 `apps/daemon` 拦截挂起为持久化 `ApprovalTicket` 并交由 Web 审批卡或系统级 Touch ID 带外确认执行。

### 4.3 Ring 1 近存受控算力舱（Tier-2 Controlled Workbench & Read-Only PTC，Slice 6）

`@mas-chat/sandbox-compute`（Layer 1，挂载于 `ToolCapabilityScope = "sandbox_artifact"`）提供绑定 `Epoch / Job` 生命周期的状态化工作台 `<MAS_CHAT_DATA_DIR>/workspaces/<epochId|jobId>/`（同任务内跨步保留中间文件，支持 `reset: true`，结案/换帧自动回收）：

1. **双原生隔离执行底座（零重型虚拟机安装依赖）**：
   - **跨三端一致底座（Node.js 24 Permission Sandbox）**：直接调用 Node.js 24 原生 C++ 权限模型子进程 `node --permission --allow-fs-read=<workspace> --allow-fs-write=<workspace> --max-old-space-size=256`（在运行时底层硬禁一切网络套接字、子进程派生、原生插件与越界路径读写，跨 macOS / Linux / Windows 行为一致），配合同步风格跨桥协议消除异步 `await` 漏写税；
   - **科学/文本 Python 底座**：以净空环境变量启动 `python3 -I -B` + PEP 578 `sys.addaudithook` 审计钩子，在 macOS 上外包系统内置 `/usr/bin/sandbox-exec`（硬禁 `network*` 与宿主机敏感目录）及 `/usr/sbin/taskpolicy -b`（钉死 Apple Silicon 能效核 E-cores，零前台卡顿发热），在 Linux 上叠加 `bwrap --unshare-net` 与进程组连坐清理，在 Windows 上绑定 Job Object（`KILL_ON_JOB_CLOSE`）。
   - **可插拔 `ComputeRunner` 远期升级缝**：执行器抽象为窄接口 `ComputeRunner`。未来若遇重型完整工程环境需求（需 `apt`/`pip` 编译二进制或跑无头渲染），可在不改动 `PtcHostBridge`、工具中台与 `.pyi` 类型桩一行代码的前提下，在 macOS 增挂基于 `Virtualization.framework`（Linux KVM / Windows WSL2）的 `MicroVmRunner`（经 `virtio-vsock` 复用同一只读宿主桥）。
2. **宿主侧 `PtcHostBridge` 五重护栏**：① 复用 `toolHost.executeSdkOperation` 强制 100% 只读门禁；② 独立跨桥调用次数、公网抓取次数、挂钟超时与 `stdout`/`stderr` 硬字节上限；③ DSH 式 6 类正交失败契约（`parse_failure | thrown_exception | invalid_completion | output_overflow | budget_expiry | aborted`）；④ 实时广播带 `parentCallId` 的 `local.tool.subcall` 事件并接入 `KernelWatchdog` 死循环熔断；⑤ 绑定 `stepController.signal` 毫秒级秒杀进程树并经 `ToolPreemptedError` 保残局输出，显式产物落入 `<MAS_CHAT_DATA_DIR>/artifacts/<owner>/<file>`。
3. **认识论防退化准则**：代码工作台专司结构测绘、溢出长文过滤、跨章穷举对勘与定量统计验算；涉及叙事潜台词与细腻语境理解时，严禁拿关键词 `grep` 替代连续行段顺读。

---

## 5. 桌面操作系统与运行时原生借力矩阵（OS-as-a-Service Leverage Matrix）

为最大化单兵工程杠杆率、保持全仓接近零第三方重型二进制依赖，Ring 1（Slice 6）与 Ring 2（Post-Slice 6 演进插件）统一遵循 **「优先调用宿主机经过十年验证的原生系统服务，以窄接口隔离跨平台差异」** 准则：

| 能力域 | 归属环与时机 | macOS 原生系统轮子（主力标杆） | Windows 11 对等原语 | Linux 对等原语 | 工程收益（省掉的重造轮子） |
| --- | --- | --- | --- | --- | --- |
| **1. 沙盒隔离与能效钳制** | **Ring 1**（Slice 6） | `node --permission`；`/usr/bin/sandbox-exec`（Seatbelt 禁网锁路径）+ `/usr/sbin/taskpolicy -b`（钉死 E-cores） | `node --permission` + Job Object (`KILL_ON_JOB_CLOSE`) + `EcoQoS` | `node --permission`；`bwrap --unshare-net` + Process Group / `systemd-run` | 免除 Docker/容器守护进程安装，后台满载运算零风扇噪音、零僵尸进程 |
| **2. 活跃长任务防休眠与合盖自愈** | **Ring 0/2**（Slice 4 已就绪唤醒，可增挂防闲置锁） | `/usr/bin/caffeinate -i -w <pid>`（仅防闲置断网，不挡合盖）⊕ `SleepWakeMonitor` | `SetThreadExecutionState` ⊕ `SleepWakeMonitor` | `systemd-inhibit --what=idle` ⊕ `SleepWakeMonitor` | 解决长耗时 Worker 中途因屏幕闲置断流，同时保留合盖休眠唤醒无缝 `attach` |
| **3. 硬件级秘钥保险箱** | **Ring 2**（可选配置增强） | `/usr/bin/security`（Login Keychain / Secure Enclave） | Windows `CredentialLocker` / DPAPI | `secret-tool`（libsecret / Keyring） | API Key 免明文落盘 `.env`，由系统级加密钥匙串统一托管 |
| **4. 带外生物/管理员审批闸门** | **Ring 2**（`approval_required` 动作通道） | `LocalAuthentication`（Touch ID 指纹确认）/ `osascript` `SecurityAgent` 系统鉴权窗 | Windows Hello / UAC 原生弹窗 | Polkit (`pkexec`) 系统鉴权窗 | 人类在 OS 安全桌面直接拍板，**Node 进程与云端 LLM 全程零接触密码** |
| **5. 本地知识仓检索与脱壳（`vault:`）** | **Ring 2**（`local_vault_ro` 工具包） | `/usr/bin/mdfind` & `mdls`（Spotlight 15ms 索引）、`textutil`（`.docx/.rtf/.html` 转纯文本）、Apple `Vision` 本地神经引擎 OCR、`node:sqlite` 只读直连 Zotero/Books | Windows Search Index + `Windows.Media.Ocr` + `node:sqlite` 只读连接 | `plocate` / `rg` + `pdftotext` + `node:sqlite` 只读连接 | 零爬虫、零本地向量库内存税、零脆弱富文本 npm 解析包即享 GB 级个人文献库秒查 |
| **6. 零轮询目录感知源（`sensor:*`）** | **Ring 2**（`TriggerSourceAdapter` 实例） | Node `fs.watch({ recursive: true })` 底层直连内核 `FSEvents` | Node `fs.watch` 直连 `ReadDirectoryChangesW` | `inotify` 递归监听 | 零定时扫盘开销，拖入文献或外部编辑器改文件毫秒级触发 `stage_silent` 预备 |
| **7. 只读宿主机健康遥测** | **Ring 2**（可选 `host_telemetry` 包） | 固定 `argv` `execFile` 调 `vm_stat`、`memory_pressure`、`sysctl`、`ps`、`df`（包于只读禁网 Seatbelt 内） | 固定命令采集性能计数器（`Get-Counter` / OS API） | 直接只读解析 `/proc/meminfo`、`/proc/loadavg`、`df` | 结构化 JSON 直通只读 PTC 脚本算指标，彻底无需开放危险的通用交互式 Shell |

**一切 Ring 1 / Ring 2 系统桥接器必须严守的四条刚性安全铁律**：
1. **零 Shell 字符串拼接**：调用任何系统工具一律使用 `execFile(binaryPath, fixedStringArgv, { shell: false, env: sanitizedEnv })`，从物理上根除命令注入（`; rm -rf` / `` `...` ``）。
2. **敏感宿主机路径硬黑名单**：凡涉及宿主机文件读取或 Seatbelt 规则生成，无条件硬编码拒绝 `~/.ssh`、`~/.aws`、`~/.gnupg`、`~/.kube`、系统钥匙串文件、浏览器 Profile/Cookie 目录及一切 `.env*` / `*.pem` / `*.key`。
3. **带外凭据零落盘**：密码与生物特征验证 100% 停留在操作系统原生安全代理进程内，守护进程仅接收布尔授权结果或子进程退出码。
4. **Ring 0 纯净可测性（DIP 端口注入）**：平台特定调用一律封装在适配器接口背后，确保核心内核与工具中台在任何 CI / 开发机上离线毫秒级跑通确定性单测。

---

## 6. 常驻 Bot 水下滚动帧、财务熔断与 Schema v4 物理拓扑

### 6.1 常驻 Bot 水下无感换帧（Rolling Epochs）
每个常驻 Bot 由有序物理帧序列 `bots/<bot-id>/epochs/<epoch-id>/turns.jsonl` 构成，单帧内复用 `180,000` 字符上下文折叠与槽位账本；在 **静默过期换帧（Idle > 2h 且白板/记忆已变）**、**纯正文硬顶换帧（> 240,000 字符）** 或 **用户显式换帧** 时，执行 `Pre-Rollover Handover 差量刷入 BOARD.md` → `组装新帧冻结 instructions` → `携带末尾轻量缓冲垫与上一帧 epoch: 引用` 无感切入 `epoch_{k+1}`。

### 6.2 Worker 三重运行与财务熔断护栏
1. **全局并发信号量**：`MAS_CHAT_MAX_CONCURRENT_WORKERS`（默认 `2`），超出自动排队；
2. **单任务轮数与未缓存 Token 硬顶**：默认 `24` 轮，触顶时基于已有证据优雅收束封存 `status: "incomplete"` 的 `Deliverable`；
3. **后台每日总花费熔断器**：统一由 `usage_ledger` 汇总当日全部后台消耗，触及 `MAS_CHAT_DAILY_WORKER_BUDGET_USD`（默认 `\$2.00`）时暂停新后台派发，前台对话不受影响。

### 6.3 `.chat-runtime-v2`（Schema v4）目录与零信任回环拓扑
全机由唯一常驻守护进程 `apps/daemon` 独占持有 `.chat-runtime-v2` 写租约（`daemon.lock` `PID` 活性校验防休眠脑裂 + `0600` `daemon.json` 256-bit Bearer Token + 回环 `Host` & `Origin` 双重校验拦截 DNS Rebinding）；`apps/web` 与无锁薄客户端 `apps/cli` 统一经 `127.0.0.1` HTTP 控制面 + 单连接多路复用 SSE（`Last-Event-ID` 无损续传）通信：

```text
.chat-runtime-v2/
├── format.json                        # { "schemaVersion": 4 } -> [Slice 7 显式迁移至 5]（绝不静默覆写旧版本）
├── daemon.lock / daemon.json          # 单实例 PID 活性租约锁与 0600 鉴权端点元数据
├── state.sqlite                       # 微秒级单写者 SQLite 内核 (WAL + synchronous=NORMAL + FTS5 trigram)：
│                                      #   v4 已落地: bots, epochs, jobs, board_state, board_revisions, signals,
│                                      #             subscriptions, entity_edges, friction_events, turns_fts, usage_ledger
│                                      #   v5 演进项: continuation_tickets, gate_dependencies, schedules,
│                                      #             outbox_items, approval_tickets [Slices 7–8]
├── web-documents/                     # 共享不可变网页与台本快照缓存 (SnapshotStore, doc:<id>)
├── artifacts/<owner-id>/              # 工作台持久化结构化产物出口 (artifact:<owner>/<file>)
├── workspaces/<cell-id>/              # [Slice 6] 绑定 Epoch/Job Cell 生命周期的受控算力舱工作目录
├── workflows/*.md                     # [Slice 9] 受管可演化常规例程 (Standing Routines)
├── vaults.json                        # [Slice 8] 用户显式授权挂载的本地只读文献库白名单 (vault:<mount>/...)
├── board/
│   ├── BOARD.md                       # 全局活跃工作白板（自由 Markdown，≤ 120 行 / ≤ 8 KB）
│   └── archive/                       # 已下桌结案归档（YYYY-MM.md，archive:<ym>#<slug>）
├── memory/                            # 个人四层扁平长期记忆沙箱（MEMORY.md / user.md / topics/ / inbox/ / .dream/）
├── bots/<bot-id>/epochs/<epoch-id>/   # 常驻 Bot 物理帧轨迹 (turns.jsonl + 里程碑 inflight.json)
└── jobs/<job-id>/                     # Worker 隔离运行目录 (turns.jsonl + deliverable.json)
```

---

## 7. 内核闭环进展（Slices 1–5.5 已封板）与替换重构及 v5.0 路线（Slices 5.6–9）

各切片详细验收台账、物理删除清单与协议字段活性矩阵统一由 [implementation-plan.md](./implementation-plan.md) 权威维护，Post-Slice 5 完整架构与替换重构宪章见 **[personal-agent-v5-design.md](./personal-agent-v5-design.md)**：

### 第一阶段：认知工作台底座与函数式传输筑基（Slices 1–5.5，已全部封板）
- ✅ **Slice 1–5（已完成）**：8 态 `TurnStateMachine`（Gear 1–4）、单层扁平四层记忆与 `BOARD.md` 三路合并、Schema v4 `state.sqlite` 与透明工具中台、`apps/daemon` 零信任守护进程 + 薄 `apps/cli`、以及 `apps/web` 三栏全双工桌面工作台（物理删除历史过渡包 `packages/application`）。
- ✅ **Slice 5.5（已完成）**：全仓升级 `typescript@7.0.2` 原生并行编译器（`1.03s` 检查）；验证 `effect@4.1.7` 微内核原语；落地 OpenAI `/v1/responses` 持久化双向 WebSocket 热池与 Gemini 受管 Keep-Alive 连接复用（移除 `Connection: "close"`，联动唤醒排空）。

### 第二阶段：全栈 `Effect 4` 清仓替换与 Schema v5.0 完整 Personal Agent（Slices 5.6–9）
- 🔜 **Slice 5.6（全栈 `Effect 4` 替换式清仓重构，零新业务特性，净删减 ≥ 2,000 行生产代码）**：按 Batch A（Layer 0–1 `Effect.Schema` SSOT + 删 `optics.ts`/`boundary.ts`/`tool-schema-gate.ts`/手写异常与裸 JSON Schema）→ Batch B（Layer 2–3 流与取消 `Scope` 化）→ Batch C（Layer 4–5 `PubSub` `ReplayWindow` + 删 `keyed-mutex.ts`/`sse-sink.ts` + `BotSupervisor` 与 `WorkerPool` 合流为单一 `AgentCell` + 开启第 6 道反双栈 AST 棘轮）彻底打扫历史包袱。
- 🔜 **Slice 6（Ring 1 近存受控算力舱 `@mas-chat/sandbox-compute`）**：以 `Effect` `Scope` 托管 `node --permission` + Python PEP 578 / Seatbelt / `taskpolicy -b`、只读 `PtcHostBridge` 与母语级 `.d.ts`/`.pyi` SDK，打通 `workspaces/` 与 `artifact:` 闭环。
- 🔜 **Slice 7（零轮询 `ContinuationTicket`、多轮冷恢复与 `WakeClock`，Schema v5）**：在统一 `AgentCell` 上接通 Worker 多轮续接、`SUSPENDED -> READY` 冷恢复、`worker.resume` 与 `tail_continue`；落地 `all / quorum / race / state_edge` 微秒级纯因果汇合门、主脑 `idle` 自治唤醒护栏及休眠感知 `schedules` 时钟投影。
- 🔜 **Slice 8（三级可治理 Action：`Action Outbox` + `ApprovalGate` + 首批个人连接器）**：落地草稿箱投机预备、第四档 `mutability: "approval_required"` 非阻塞票据流（Web/CLI/Touch ID 拍板）与 `local_vault_ro`（`vault:`）等个人语境只读连接器。
- 🔜 **Slice 9（可演化 `workflows/` 例程引擎与三级 Proactive Service 闭环）**：落地 `.chat-runtime-v2/workflows/*.md`（Selective 静态图预检 ⊕ 动态 `AgentCell` 执行）、三级主动降噪漏斗（0-Token 水位传感 → `hydrogen` 投机预备 → 注意力治理分流）及桌面保活/轻量跨端触达桥。

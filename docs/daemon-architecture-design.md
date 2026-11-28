# 常驻多 Bot、微秒级事件内核、显式转向状态机与全局工作记忆（`BOARD.md`）总体架构设计

状态：Architecture Locked（v4.1 Kernel & Runtime Finalized，作为五阶段重构实施的唯一基准规范）  
日期：2026-11-27  
配套规范：[agent-memory-design.md](./agent-memory-design.md)、[agent-memory-reference.md](./agent-memory-reference.md)、[context-folding-design.md](./context-folding-design.md)、[prompt-objective.md](./prompt-objective.md)、[technical-route.md](./technical-route.md)  
外部系统工程与实证参考：根目录 `superagent.md`（§2.1 批处理、§3.1–3.4 快慢路径 / 订阅直通 / `Inline & Spill` 链式召回 / 静默预备、§4.1 全双工循环、§7.1 委派惰性消融）及 [agent-memory-reference.md](./agent-memory-reference.md) §5（2026 年末前沿记忆与渐进式披露全文消融审计）

---

## 1. 系统定位、本体正交二分与非对称预算约束

本系统运行在个人桌面电脑（macOS 与 Windows 11 原生一等公民，不引入外部 IM 花活、不引入第三方 Agent 框架、严禁宿主机任意文件系统与 Shell 逃逸）之上，定位为 **本地优先的常驻多 Bot 个人智能体系统（Resident Personal Agent OS）**。

为同时解决「人类会话微操带宽瓶颈（3～5 个活跃 Session 上限）」「跨帧/跨模型工作态失忆」「过度个性化税（Memory Tax）」以及单会话模型天然的「自己硬干不派单惰性（Delegation Reluctance，`superagent.md` §7.1）」，系统在本体与物理预算上严格正交切分为两层：

| 维度 | **Resident Bot（常驻主脑 / 多头交互路由层）** | **Background Worker（无个性化后台执行层）** |
| --- | --- | --- |
| **个性化边界** | **强 Personal 化**：挂载个人四层记忆（`MEMORY.md` / `user.md` / `topics/`）与全局工作白板（`BOARD.md`），承接长期认知品味与默契 | **零自我画像污染（`memoryScope: "none"`）+ 可选客观标尺投影（`rubricRefs`）**：不可见且不可写 `MEMORY.md`、`user.md` 与 `BOARD.md` 手写区（零迎合税）；但允许 `JobBrief.rubricRefs` 显式挂载只读领域方法论标尺（如 `mem:topics/reading-craft.md`），防止退化为平庸综述 |
| **任务规约与轮次硬预算** | **无任务 Spec + 轻量前台轮次上限（默认 `maxToolRounds = 6`）**：通用前沿强推理基模自由思辨、1～2 步即时快查与全局统筹；物理限制单轮重度循环，从机制上推动超过数步的重活下放给 Worker | **强任务 Spec + 重度执行预算（默认 `maxToolRounds = 24`）**：由自包含的客观 `JobBrief` 限定目标、能力包白名单（`allowedCapabilities`）、授权引用闭包（`refs` + `rubricRefs`）与 Token 预算，专注高吞吐深度执行 |
| **模型选型** | 强推理前沿模型并列常驻（如 `gpt-6-astra`、`gemini-4-argon`、`gemini-4-carbon`） | 按任务异构选配（前沿强模或高性价比工作模型） |
| **生命周期** | **永久常驻（Continuous Spine）**：对外呈现唯一连续对话流，水下按物理 `Epoch` 滚动换帧 | **一次性隔离闭环（Disposable Run）**：在独立 `jobs/<job-id>/` 中运行，深度锁死为 `1`（禁止递归派子 Worker），封存 `Deliverable` 或以 `blocked` 早停求援 |
| **跨体通信禁令** | **严禁注册 LLM 可调用的跨常驻 Bot 私聊工具（无 `peer` 工具）**：杜绝前序模型带着防御性前提诱导提问（Framing Bias）与商业模型顺从附和造成的「跨模自嗨回音室」。跨常驻 Bot 协同仅走 `BOARD.md` 共享桌面或**人类在控制面显式点名的中性二审** | **同层 Worker 间零点对点通信**：仅通过订阅同一作用域事件（§3.2）获知环境变更，输出侧统一回流至归属常驻 Bot 或任务台 |

---

## 2. 微秒级 SQLite 内核 vs 秒级 LLM 外设：双平面状态校准与三路合并

### 2.1 时间尺度分离定律（Kernel-as-CPU）

在现代 NVMe 桌面上，进程内同步 `node:sqlite`（`WAL` + `synchronous = NORMAL`）与云端大模型 API 存在 **`10^5 ~ 10^6` 倍** 的物理延迟鸿沟（MBA 实测：SQLite 单点读 `~1.9 µs`、CAS 写 `~10.7 µs`、含 WAL 刷盘信号闭环 `~2.0 ms`；而 LLM 单步响应为 `5,000 ~ 60,000 ms`）。

因此，**`StateStore`（`state.sqlite` + 进程内活跃运行表）充当微秒级高频 CPU/MMU，而各个大模型只是挂在内核总线上的慢速异步 DMA 外设**。凡能由确定性代码在微秒级完成的路由、状态追踪、合并与配额裁决，一律走内核 **Fast Path**，绝不阻塞在 LLM **Slow Path** 上。

### 2.2 四级认知栈与 `BOARD.md` 读写解耦协议

```text
1. 情节原始真源（Episodic Trace）   ──▶ epochs/*/turns.jsonl, jobs/*/turns.jsonl, web-documents/（只追加不可变真源）
2. 系统工作记忆（Working Memory）   ──▶ board/BOARD.md（自由认知白板）⊕ 内核实时 <live_state>（权威运行拓扑）
3. 边缘缓冲队列（Staging Buffer）   ──▶ memory/inbox/（实时原子便签）+ board/archive/（已下桌结案事项）
4. 长期认知记忆（Long-Term Memory） ──▶ memory/MEMORY.md（纯中性单层路由目录）+ user.md + topics/*.md（带单行 summary 题要与自由认识论正文，经手动 Dream 显式/隐式级联失效裁决巩固；严禁多级摘要金字塔与自动生成冗长 Skill）
```

为彻底消除「LLM 耗时 30 秒读写 `BOARD.md` 引发的 CAS 冲突雪崩与状态传播滞后」，内核对 `BOARD.md` 实施严格的 **快慢读写解耦**：

1. **零预设认知槽位 + 轻量认知溯源标记（防同侪幻觉传染）**：
   - 全局唯一活跃白板 `<MAS_CHAT_DATA_DIR>/board/BOARD.md`（硬顶 **≤ 120 行且 ≤ 8 KB**，完结事项归入 `board/archive/YYYY-MM.md`）。不设死板 JSON 槽位，由强模型自由组织 Markdown。
   - 约定三类内联溯源标签以保留认知张力：`[user]`（用户明确拍板的真值与偏好，最高权重）、`[verified: <ref>]`（经原文或工具实证的结论，附带可链式召回的实体引用）、`[hypothesis: @astra]` / `[disputed: @astra vs @argon]`（单模型阶段性假说或待决分歧，提醒异构模型独立审视而非盲从）。
2. **运行态 100% 内核微秒级直写（严禁手抄进 `BOARD.md`）**：
   - 哪个常驻 Bot 正在思考、哪个 Worker 跑到第几步/刚读完哪篇文档、哪条任务刚交卷或卡住，在事件发生的 **`10 µs`** 内直接落入 `state.sqlite`，由内核在发请求前实时拼装只读 `<live_state>` 块，标记传播延迟为零。
3. **零 RTT 水位线拉取读取（消灭主动 `board.read` 轮次税 + 零破缓存）**：
   - 每个活跃 `Epoch` 首轮启动时将当刻 `BOARD.md`（版本 $R_0$）与 `MEMORY.md` 锁入顶层 `instructions`，**单 Epoch 生命周期内 `instructions` 逐字节冻结不变**（保住 95% 前缀缓存折扣）。
   - 内核为每个活跃运行维护整数水位线 `seenBoardRev`（初始 $R_0$）。**无需广播队列扇出**：无论某 Bot 休眠了 5 秒还是 2 小时，也无论它正处于新轮起点还是同轮工具步间边界（`STEP_BOUNDARY`），内核仅花 `2 µs` 检查 `seenBoardRev < currentBoardRev`；一旦落后，当场合并计算出单份 `<board_delta rev="R_seen->R_now">` 垫入当步输入尾部并推进水位线——**零额外工具轮次、零闲置队列堆积、零前缀缓存破坏**。
4. **小节级确定性三路自动合并（Section-Level 3-Way Merge，终结慢写 CAS 活锁）**：
   - `state.sqlite` 的 `board_revisions` 保留近期版本文本。当模型基于 30 秒前的 `baseRev` 提交 `board.patch`、而当前已是更高的 `headRev` 时，内核先在 **`< 0.1 ms`** 内按 Markdown `##` 小节与行锚点执行三路合并：
     - **正交小节/条目改动自动无感合入**并递增版本号，免除长达几十秒的 LLM 重读重试；
     - **仅当同一小节/同一锚点行发生真实语义覆写冲突**（如用户刚亲手推翻了模型正要落笔的同条判断）时，才返回结构化 `CONFLICT` 及最新冲突小节快照。
   - 更新时机保持低打扰：① 高显著性节点显式 `board.patch / archive`；② 水下换帧或切 Bot 前的 **Pre-Rollover Handover** 自动差量归并；③ Web 右栏用户直改保存。

---

## 3. 事件驱动内核总线：快慢路径、订阅直通与 `Inline & Spill` 链式召回

深度吸收 `superagent.md` §2.1 与 §3 的系统设计思想，将本地守护进程内部的数据流重构为 **高吞吐、低上下文税的事件驱动内核（Event-Driven Kernel Fabric）**：

### 3.1 两级事件过滤与积压批处理（Trigger Batching，`superagent.md` §2.1 & §3.1）

所有驱动系统状态流转的输入——人类新消息、前端转向指令、Worker 交付物（`Deliverable`）、Worker 卡点求援（`blocked`）、`BOARD.md` 关键变更——在内核中统一抽象为持久化的半结构化事件 **`Trigger`**（落盘于 `state.sqlite` 的 `signals` 表，崩溃重启不丢）：

1. **程序层 Fast Path 准入与去重**：内核在微秒级滤除空变更、合并连续重复修订（如用户连续保存三次 `BOARD.md` 只产生一次净水位差），并按 `deliveryPolicy`（`"notify"` 立即唤醒 vs `"stage_silent"` 静默挂卡待阅）决定是否触发模型调用。
2. **忙时自动积压批处理（Parallel-Prefill Batching）**：当目标常驻 Bot 或 Worker 正处于单步推理或工具执行中时，期间到达的多条非抢占型 `Trigger`（例如两个后台 Worker 先后交卷 + `BOARD.md` 升了两版 + 用户补了一句叮嘱）不会触发多次串行重跑，而是在下一个 `STEP_BOUNDARY` 或下一轮起点由内核在单次事务中原子排空、合并打包为一个 **`<trigger_batch>`** 一次性注入模型。利用大模型 Prefill 阶段的并行计算特性，将多次 100k 上下文重扫合并为单次 Prefill，大幅摊薄延迟与缓存读取账单。

### 3.2 多对多作用域订阅与 Fast-Path 直通路由（Subscription & Pass-Through，`superagent.md` §3.2）

为避免「已分派任务的后续每次微调或局部局势变更都要绕道常驻 Bot 主脑转发」（`superagent.md` §7.1 实测去直通会导致主路由决策数增加 30%、总读缓存 Token 暴涨 37%），`state.sqlite` 维护轻量多对多订阅表 **`subscriptions(subscriber_id, scope_key)`**：

- **自动建立订阅**：派发 Worker `job_x` 时，内核自动为其订阅自身控制通道 `job:<job_x>`，以及 `JobBrief` 显式关联的白板小节 `board#<section-slug>` 或任务主题键 `topic:<slug>`。
- **Fast Path 直通 Worker**：
  - 用户在任务台直接对 `job_x` 发出的 `steer / cancel`，或被订阅的 `board#<section-slug>` 发生高优前提修正时，**内核直接以 `10 µs` 将事件直通注入 `job_x`（以及所有共同订阅该小节的并发 Worker）的活跃运行句柄**，使相关 Worker 无需点对点通信即可获知共享前提变更，且全程不打断、不消耗常驻 Bot 的推理轮次。
  - **超界上交（Slow Path Fallback）**：若直通给 Worker 的新指令超出了原 `JobBrief` 的职责或授权 `refs` 边界，Worker 以 `status: "blocked"` 携带结构化原因退回内核，自动转交归属常驻 Bot 重新统筹分派。

### 3.3 把上下文窗口当 Cache 管理：`Inline & Spill` 与链式召回（Chain of Recall，`superagent.md` §3.3）

严禁向常驻 Bot 或 Worker 倾倒十万字历史会话或数万字完整报告，统一将有限上下文窗口视为宝贵的 **L1 Cache**，对全系统所有跨对象注入与工具返回一致执行 **`Inline & Spill` + 引用图链式召回**：

1. **全局强类型实体引用图（`entity_edges` 表）**：
   系统内一切核心对象（含当前已实现与预留扩展器官）均拥有规范相对短引用 ID（`EntityRef`，**严禁落盘机器绝对路径**以保障未来 MBA ↔ Windows PC 跨机可移植）：
   - 对话轮次：`turn:<botId>/<turnId>`（及所属 `epoch:<epochId>`）
   - 后台任务：`job:<jobId>`（支持可选批次号 `group:<groupId>` 用于双盲独立对撞核查）
   - 工作白板与归档：`board#<slug>`、`archive:<YYYY-MM>#<slug>`
   - 个人记忆与客观标尺：`mem:<path>`（如 `mem:topics/reading-craft.md`、`mem:inbox/20261127-01.md`）
   - 网页与文献快照：`doc:<snapshotId>`（支持 `#L<start>-L<end>` 行区间锚点）
   - **[预留扩展命名空间]**：
     - `vault:<mount>/<relpath>`：用户显式授权挂载的本地只读文献仓（PDF / Markdown / Zotero / CSV）；
     - `artifact:<jobOrTurnId>/<filename>`：沙箱结构化产物出口（`.md` / `.bib` / `.csv` / `.html`）；
     - `ext:<provider>:<id>`：外部学术与结构化只读连接器实体（如 `ext:arxiv:...`、`ext:s2:...`）；
     - `kg:<entityId>` / `skill:<skillId>`：远期时序 `State KG` 节点与程序化 `Skill Bank` 模板。
   内核在创建任务、写入白板或封存交付物时，自动将因果血缘（如 `job:j_7f2 --spawned_by--> turn:astra/t_19`、`job:j_7f2 --cites--> doc:3907`）写入 `state.sqlite` 的 `entity_edges` 引用图。
2. **统一 `Inline & Spill` 局部性注入准则**：
   - **Inline（内联热摘要 + 一跳邻居 ID）**：向会话注入 `<worker_deliverable>`、`<trigger_batch>` 或召回摘要时，仅内联对象唯一 `EntityRef`、核心结论摘要（如 `≤ 1,200` 字符）、紧邻局部上下文，以及 **一跳关联对象的 `EntityRef` 列表（`relatedRefs`）**，省去常见情况下的额外读取往返。
   - **Spill（溢出落盘 + 续读游标）**：凡超出内联预算的长篇报告正文、完整推理轨迹或大段文献，一律留在磁盘（`deliverable.json` / `turns.jsonl` / `web-documents/` / `artifacts/`），窗口内仅保留 `[... +N chars spilled -> recall("job:j_7f2", offset=...)]` 路标。
3. **统一链式召回工具 `recall`（取代狭义 `context_ref`）**：
   - 每次调用 `recall({ ref, offset?, limit? })` 读取任一溢出对象时，返回体同样遵循 `Inline & Spill` 并附带该节点在 `entity_edges` 中的下一跳 `relatedRefs`。
   - **权限双模隔离**：在常驻 Bot 上，`recall` 可沿引用图跨历史 Epoch、跨历史 Job、跨归档白板及已启用扩展源自由多跳展开；在后台 Worker 上，`recall` 由内核强制锁死在 **`JobBrief.refs ∪ JobBrief.rubricRefs` 显式授权闭包**之内，确保 `user.md` 与无关私人记忆绝对不泄露。

### 3.4 外部感官插件口、静默预备、交互摩擦遥测与零 Token 内核巡检

1. **只读外部感官适配器端口（`TriggerSourceAdapter`，为真 Proactive Work 预留）**：
   - `Trigger.source` 原生定义为 `"user" | "worker" | "board" | "system" | `sensor:${string}``。
   - `@mas-chat/daemon-core` 预留只读 `TriggerSourceAdapter` 注册接口（`poll/subscribe` → 确定性 Fast-Path 匹配 `subscriptions` → 产出候选 `Trigger`），后续接入本地文献监控目录、arXiv/RSS 源或只读日程/通知连接器时，无需改动事件内核一行代码即可驱动状态条件化的后台主动预研。
2. **静默预备（`deliveryPolicy: "stage_silent"`，`superagent.md` §3.4）与双盲批次组（`groupId`）**：
   - 支持在后台低打扰预先完成资料核查或草稿准备，仅高价值或用户点阅时合入主对话；
   - `jobs` 与中性送审请求原生携带可选 `groupId` 与 `visibility: "isolated"`，支持由内核/控制面将同一原始 `refs` 与中性问题同时并发派给异构模型（如 `astra` 与 `argon` 各自独立跑完封存后再做分歧对齐），在零顺从污染的前提下榨取多模认知张力。
3. **交互摩擦一等遥测（`friction_events` 表，闭环支撑「交互塑造记忆」）**：
   - 内核自第一天起以微秒级自动落盘四类高信噪比人类隐式纠偏信号：① **`step_preempted` / `turn_coalesced`**（记录打断时的精确相位、被截断的工具/推理焦点与用户的纠偏原文）；② **`board_user_override`**（用户亲手删改模型所写 `BOARD.md` 条目的精确 diff）；③ **`deliverable_disposition`**（后台交付物尤其是 `stage_silent` 被合入讨论、归档或忽略的真实采纳率）；④ **`recall_hit`**（哪些记忆/专题/标尺节点在完成轮中被实际调阅引用）。该表直接作为后续 `Dream` 巩固器雕刻个人记忆结构与淘汰低效死重记忆（Memory Tax）的核心监督信号。
4. **零 Token 确定性内核巡检器（`KernelWatchdog`，裁剪适配桌面端 `superagent.md` §6）**：
   - 不搞烧钱的后台定时 LLM 轮询；由守护进程内置零 Token 消耗的确定性控制回路负责：机器休眠唤醒后自动对活跃后台任务执行远端游标 `attach` 自愈、流超时与孤儿 `inflight.json` 对账，以及识别 Worker 连续重复相同工具参数死循环（`identicalCallStreak >= 3`）时自动注入纠偏或熔断止损。

---

## 4. 一等公民 Runtime 控制基础设施：显式八态 `TurnStateMachine` 与四档保前缀抢占

彻底废除 v3 时代「`RunBackend.start()` 只吐被动 `AsyncIterable` + 外部重读磁盘 `cancel(session)` 竞态抢锁」的旧接口，将 **全双工转向（`steer`）与多粒度中断（`interrupt`）** 下沉为 `@mas-chat/protocol`（Layer 0）与 `@mas-chat/runtime-openai` / `@mas-chat/runtime-gemini`（Layer 2）的一等公民基础设施。

### 4.1 `TurnExecution` 活体执行句柄与双层 `AbortController`

`backend.start()` 与 `backend.attach()` 统一返回进程内活体句柄 **`TurnExecution`**（静态 `cancelOrphaned(session)` 仅保留给进程崩溃重启后的冷恢复）：

```ts
export type InterruptRequest =
  | { kind: "coalesce"; mergedInput: NativeItem[] }     // Gear 1: 仅限 Phase 0 未成文时撤回并合并输入重开
  | { kind: "preempt_step"; steerItems: NativeItem[] }  // Gear 3: 外科手术掐断当前第 k 步，保住 0..k-1 前缀直入 k+1 步
  | { kind: "abort_turn"; reason?: string };            // Gear 4: 远端确认取消并干净封存 status="cancelled"

export interface TurnExecution {
  readonly turnId: string;
  readonly events: AsyncIterable<NormalizedEvent>;
  /** 0 µs 纯内存同步读取当前状态机精确相位、步序号与已产出字符数 */
  inspectState(): LiveTurnState;
  /** Gear 2: 非抢占式入队，在下一个 STEP_BOUNDARY 零破缓存顺滑垫入 run.prefix */
  steer(items: NativeItem[]): SteerReceipt;
  /** Gear 1 / 3 / 4: 直接驱动内部显式状态机的零竞态中断原语 */
  interrupt(request: InterruptRequest): Promise<InterruptOutcome>;
}
```

在双 `runtime-*` 内部，取消控制器严格物理拆分为两层：
- **`stepController: AbortController`**：作用域仅限**当前单个 Interaction $k$ 的流读取与当批本地工具调用**；
- **`turnController: AbortController`**：作用域覆盖**整轮生命周期**（仅在 Gear 4 硬急停或守护进程退出时触发）。

### 4.2 显式八态有限状态机（`TurnStateMachine`）与四档转向语义

单轮生命周期在 `@mas-chat/protocol` 中定义为纯函数、零 SDK 依赖、100% 确定性可测的 **8 状态有限状态机**：

```text
  [1. PREPARING]
        │
        ▼
  [2. STEP_QUEUED_OR_THINKING]  ◄── (k = 0 且 visibleChars = 0: 唯一合法接受 Gear 1 Coalesce 的窗口)
        │         ▲
        │         │ (发起第 k+1 步请求，换新 stepController)
        ├──(收到首个可见正文 delta)──▶ [3. STEP_STREAMING_TEXT]
        │                                       │
        ├──(模型请求本地工具调用)────────────────┼──▶ [4. EXECUTING_LOCAL_TOOLS]
        │                                       │             │
        │                                       │       (本批工具跑完)
        │                                       │             ▼
        │                                       │    [5. STEP_BOUNDARY] ──▶ 原子排空 Gear 2 Steer + <board_delta> + <trigger_batch>
        │                                       │             ▲
        ├──(收到 Gear 3 preempt_step)───────────┴─────────────┼──▶ [6. PREEMPTING_STEP]
        │                                                     │     • 掐断 stepController + 远端 cancel(responseId_k)
        │                                                     │     • 槽位账本如实记入 interactionUsages[k]
        │                                                     │     • 若在跑本地并行工具：保留已完结果，未完补齐 {code:"preempted"} 闭合 call_id
        │                                                     │     • 100% 保住 run.prefix (0..k-1 步签名与数万字快照缓存) ──▶ 转 [5. STEP_BOUNDARY]
        │
        └──(收到 Gear 1 Coalesce / Gear 4 Abort)──▶ [7. CANCELLING_TURN] ──▶ [8. TERMINAL]
```

**四档协同威力对比**：
- **Gear 1（`coalesce` 未成文无感合流）**：破解纯深推轮 Soft Steer 失灵痛点；若刚吐出首字进入 `STEP_STREAMING_TEXT`，状态机原子拒绝 `coalesce` 并按策略无缝降级为 `Gear 2` 或升级为 `Gear 3`，零吞字竞态。
- **Gear 2（`steer` 步间热缓存顺滑注入）**：对标升级版 `Enter` / `turn/steer`；在 `STEP_BOUNDARY` 将 `<steer_update>` 作为原生 `user` / `user_input` 追加进 `run.prefix` 末尾，前序推理密文/签名与 **95% 前缀缓存 100% 零损命中**。
- **Gear 3（`preempt_step` 保前缀外科手术抢占）**：对标超越版 `Ctrl+Enter` / `worker.steer("preempt")`；得益于我们坚持 **OpenAI `store: false` + Gemini 无 `previous_interaction_id` 本地重放**，`run.prefix` 中前 $0 \dots k-1$ 步天然是自洽闭合的签名积木——**只削掉正在走偏的第 $k$ 步刀尖，前序重资产成果与热缓存原封不动接着跑第 $k+1$ 步**。
- **Gear 4（`abort_turn` 硬急停与残局留存）**：服务端确认取消，干净封存 `status: "cancelled"` 与槽位账单，本地 `SnapshotStore` 已抓快照仍在，消息队列永不假死。
- **冷折叠因果链保真**：在 `anatomy.ts` 与 `folding.ts` 中将 `outputItems` 内嵌的轮内 `<steer_update>` 转向节点提升为一等公民 `SteerTurnPart`，当该轮退入 `180k` 冷区去壳折叠时，与初始 `user` 及终态 `final_answer` 一并完整保留，杜绝“中途改口被洗丢”的历史精神分裂。

### 4.3 对 LLM 透明的工具中台（`ToolPack` + `ToolOperationSpec` + 桩编译器 + `LocalToolHost`）

为彻底消除早期「动作多路复用工具一刀切串行、新增工具连改多个包、以及顶层 JSON Schema 与程序化 SDK 双轨失步」的摩擦，工具调用层在 `@mas-chat/protocol` 与 `@mas-chat/backends` 中统一收敛为**单真源、双表面投影的透明工具中台（LLM-Transparent Tool Hub）**：

```ts
export type ToolExposureMode = "top_level" | "sdk_only" | "both";

export interface ToolOperationSpec {
  readonly id: string;            // 全局唯一 snake_case SDK 函数名 (如 memory_read, board_read, recall)
  readonly toolName: string;      // 底层执行的 LocalToolDefinition.name
  readonly action?: string;       // 多动作工具在 args.action 上的判别值
  readonly capability: ToolCapabilityScope;
  readonly mutability: "read_only" | "append_only" | "state_mutating";
  readonly exposure?: ToolExposureMode; // read_only 默认 "both"；状态变更默认 "top_level"；低频专源可配 "sdk_only"
  readonly summary: string;
  readonly parameters: JsonObject;
  readonly returns: JsonObject;   // 输出结构 Schema，供 .pyi / .d.ts 桩编译器确定性生成强类型签名
}
```

1. **单真源注册、双表面投影与 Token-0 前缀减负**：
   - 每个 `ToolPack` 一次性声明顶层 `definitions` 与原子级 `operations: readonly ToolOperationSpec[]`（例如将 `memory` 拆解为只读 `memory_index` / `memory_read` / `memory_search` 与仅顶层暴露的 `memory_note`；将 `board` 拆解为只读 `board_read` 与仅顶层暴露的 `board_patch` / `board_archive`）；
   - `composeLocalToolHost` 同时维护顶层原生 JSON `definitions`（`exposure: "top_level" | "both"`）与只读 SDK `sdkOperations`（`mutability === "read_only"` 且 `exposure: "sdk_only" | "both"`），并内置零依赖纯函数桩编译器（`compilePythonToolStubs` → `.pyi` `TypedDict` + 关键字函数签名；`compileTypeScriptToolStubs` → `.d.ts` `ToolArgsMap` / `ToolOutputMap` / `declare namespace tools`，Token 体积较原始 JSON Schema 压缩约 `4x`）；低频垂直工具（如 `baka_tsuki` 在非阅读议题下）可通过 `exposureOverrides` 折叠为 `"sdk_only"`，不挤占常驻 Token-0 预算。
2. **动作级（Per-Action）只读并发加速与 CQS 程序化守卫**：
   - `executeSandboxedToolBatches` 先解析参数并通过 `toolHost.resolveCallMutability(name, args)` 精确判定当次调用的真实可变性——同一步内的 `memory(read)`、`memory(search)`、`board(read)`、`worker(status)`、`recall` 与 `read_web` 自动合批 `Promise.all` 并行执行，而 `memory(note)`、`board(patch)`、`worker(spawn)` 严格串行隔离；
   - `toolHost.executeSdkOperation(opId, sdkArgs, ...)` 在内核出口强制拦截一切非 `read_only` 操作（返回 `mutating_tool_forbidden_in_sdk`），从结构上保证 `PtcHostBridge` 100% 遵守 CQS。
3. **动态血缘铸造（Run-Minted `EntityRef` Provenance）与自描述折叠兜底**：
   - `@mas-chat/web-tools` 在文档摘要与检索命中中统一返回便携引用 `ref: "doc:<snapshotId>"`（隐藏内部裸字段），并通过 `context.mintAuthorizedRef` 将当轮新抓取的 `doc:*`（及后续工作台产出的 `artifact:*`）实时并入当前 Worker 运行期的授权闭包与 `state.sqlite` `cites` 图谱边，无缝打通「网页抓取 → `recall("doc:<id>#L...")` / 脚本流式切片」闭环而零泄露预存私人 `mem:*`；
   - `executeSandboxedToolBatches` 原生透传 `emitProgress`（实时广播带 `parentCallId` 的 `local.tool.subcall` / `local.tool.subresult` 流事件）与 `ToolPreemptedError.partialResult`（Gear 3 抢占时无损保留已捕获的 `captured_stdout` 与工作台文件列表）。

### 4.4 受控状态化工作台与只读受限程序化工具调用（Tier-2 Controlled Workbench & Read-Only PTC，Slice 6）

在「无状态一次性代码片段（Tier 1）」与「篡改宿主机仓库的 SWE Coding Agent（Tier 3，严禁）」之间，系统确立最契合通用 **Personal Agent** 的中间形态——**Tier 2：绑定 `Epoch / Job` 生命周期的受控状态化工作台（Stateful Controlled Workbench）+ 只读 PTC 桥**，挂载于 `ToolCapabilityScope = "sandbox_artifact"` 下的独立 Layer 1 包 **`@mas-chat/sandbox-compute`**：

```text
  LLM (Bot / Worker) ── 读取桩编译器生成的精简 .pyi / .d.ts SDK 签名 (<tool_hub_sdk>)
    │  提交工作台脚本 (workbench_exec: python3 | worker_js, 支持同 Job/Epoch 跨步复用文件与变量, 可 reset)
    ▼
  [@mas-chat/sandbox-compute : Controlled Workbench (<MAS_CHAT_DATA_DIR>/workspaces/<epochId|jobId>/)]
    │  • 0 宿主机环境变量 / 0 网络套接字 / 0 子进程逃逸 / 严禁 bash·pwsh·pip·npm
    │  • 同步风格 RPC 帧协议 (stdio JSON-RPC / SharedArrayBuffer + Atomics.wait)
    ▼
  [PtcHostBridge -> LocalToolHost.executeSdkOperation (Daemon Host Side)]
    ├─▶ 1. CQS 硬门禁：仅放行当前角色受权的 mutability === "read_only" 原子操作
    │      (recall / read_web / baka_tsuki_* / [仅 Bot] memory_index|read|search, board_read, worker_status)
    │      物理屏蔽一切变更动作 (board_patch / memory_note / worker_spawn)
    ├─▶ 2. 双层预算与 DSH 式 6 类正交失败分类 (PtcFailureKind)：
    │      parse_failure | thrown_exception | invalid_completion | output_overflow | budget_expiry | aborted
    ├─▶ 3. 权限闭包与动态血缘：复用 LocalToolHost 校验 refs ∪ rubricRefs ∪ runMintedRefs，
    │      当轮新抓 doc:<id> 与产出 artifact:<owner>/<file> 自动登记 cites 边并立即可供 recall
    ├─▶ 4. 实时白盒遥测与保残局抢占：逐次跨桥子调用广播 local.tool.subcall (parentCallId)，
    │      接入 KernelWatchdog 死循环熔断；Gear 3 抢占时抛出 ToolPreemptedError 保留已完成中间产物与 stdout
    └─▶ 5. 受管收口：持久化导出文件至 <MAS_CHAT_DATA_DIR>/artifacts/<owner>/<file>
           (支持 recall("artifact:<owner>/<file>#L1-L80"))，stdout 经 Inline & Spill 返回模型窗口
```

**五项刚性安全与认识论不变量**：
1. **斩断「Agent 致命三角（Lethal Trifecta）」外发通道**：因为系统可通过 `read_web` 摄取不可信外部网页内容，沙盒自身**绝对禁止任何直连网络与宿主机路径访问**——Python 3 执行器以 `python3 -I -B` 启动并注入 PEP 578 `sys.addaudithook` 解释器内核审计钩子，硬拦截一切 `socket.*`、`subprocess.*`、`os.system` 及 `<MAS_CHAT_DATA_DIR>/sandbox/<runId>/` 以外的文件打开（macOS 叠加 `sandbox-exec` 禁 `network*` 沙盒配置，Linux 叠加 `bwrap --unshare-net`）；同时内置基于 Node.js 24 `worker_threads` 隔离线程 + `Atomics.wait` 同步桥的纯内置执行器，确保 macOS / Linux / Windows 三平台零外部安装依赖均可一致运行。
2. **严格遵守 CQS（只读编排 vs 顶层状态提交分离）**：脚本在沙盒内只能做「只读拉取 + 内存过滤/关联/验算 + 产出局部 `artifact:`」，绝不允许在命令式循环内修改 `BOARD.md`、追加 `memory/inbox/` 或派发子 `Worker`；一切状态承诺必须回到模型顶层声明式调用显式作出。
3. **同步调用表面消除异步语法噪音**：沙盒内的 `tools.recall(...)` / `tools.baka_tsuki(...)` 统一封装为同步阻塞函数签名，根除大模型在列表推导或 `.map()` 中漏写 `await` 返回 `[object Promise]` 的低级重试损耗。
4. **双层配额防扇出失控**：外层 `maxToolRounds`（`6` / `24`）控制云端模型轮数，内层 `PtcHostBridge` 独立限制单次脚本跨桥调用总数、公网请求次数、CPU/挂钟超时（默认前台 `10s`、Worker `30s`）与内存缓冲上限；一旦触发 Gear 3 `preempt_step` 或 Gear 4 `abort_turn`，`stepController.signal` 立即终止子进程/工作线程并干净闭合当前工具步。
5. **认识论防退化（代码定位验算，顺读理解文本）**：PTC 专司跨章穷举定位、溢出长文档（Spill）本地扫描、字频/时间线/数学硬核验算与 `.csv`/`.md`/`.svg` 结构化产物生成；涉及文学潜台词、省略主语心理描写与语境张力时，严禁模型偷懒以关键词 `grep` 替代连续行段顺读（同步固化入 `memory/topics/reading-craft.md` 标尺）。

---

## 5. 常驻 Bot 水下滚动帧、后台护栏与 Storage v4 拓扑

### 5.1 常驻 Bot 水下无感换帧（Rolling Epochs）

每个常驻 Bot 由有序物理帧序列 `bots/<bot-id>/epochs/<epoch-id>/turns.jsonl` 构成，单帧内直接复用 `180,000` 字符上下文折叠、`turn.digest` 异步预热与槽位 `TokenUsage` 账本。仅在三类自然边界换入 `epoch_{k+1}`：
1. **静默过期换帧（Idle Rollover）**：距上一轮结束超过远端隐式缓存窗口（默认 `2` 小时）且期间 `BOARD.md` / `MEMORY.md` / `inbox/` 有更新或当前帧历史较重（此时云端缓存已自然过期，换帧刷新顶层 `instructions` 的额外损耗为 0）；
2. **纯正文硬顶换帧（Ceiling Rollover）**：去壳折叠后纯问答正文仍跨过 `240,000` 字符；
3. **工作台显式换帧**。

换帧标准流水线：`Pre-Rollover Handover 差量刷入 BOARD.md` → `组装新帧冻结 instructions（personal-agent.md + 最新 MEMORY.md + 最新 BOARD.md）` → `携带上一帧末尾 1~2 轮轻量问答缓冲垫 + 上一帧 epoch EntityRef（供 recall 随时回溯）` → `启动 epoch_{k+1}`。

### 5.2 Worker 三重运行与财务熔断护栏

1. **全局并发信号量**：`MAS_CHAT_MAX_CONCURRENT_WORKERS`（默认 `2`），超出自动在 `jobs` 表排队；
2. **单任务轮数与未缓存 Token 硬顶**：默认 `24` 轮 / 未缓存输入预算上限，触顶时注入收束提示令 Worker 基于已有证据封存 `status: "incomplete"` 的阶段性 `Deliverable`；
3. **后台每日总花费熔断器**：依托统一 `usage_ledger` 汇总当日全部后台 Worker + Handover 消耗，触及 `MAS_CHAT_DAILY_WORKER_BUDGET_USD`（默认 `\$2.00`）时暂停新后台任务派发并告警，前台常驻 Bot 对话不受影响。

### 5.3 `.chat-runtime-v2`（Schema v4）目录与 `state.sqlite` 核心表

全机由唯一常驻守护进程 `apps/daemon` 独占持有 `.chat-runtime-v2` 写租约；进程外客户端（`apps/web` 与无锁薄客户端 `apps/cli`）统一通过本地 `127.0.0.1:8787` Keep-Alive HTTP `POST` 控制接口 + **单连接多路复用 SSE（`GET /api/events?afterSeq=...`）** 交互（零第三方 WebSocket 库依赖）：

```text
.chat-runtime-v2/
├── format.json                        # { "schemaVersion": 4 }
├── daemon.lock / daemon.json          # 单实例写租约锁与监听端点元数据 (pid, port)
├── state.sqlite                       # 微秒级单写者 SQLite 内核 (WAL + synchronous=NORMAL + FTS5 trigram)：
│                                      #   bots, epochs, jobs, board_state, board_revisions, signals,
│                                      #   subscriptions, entity_edges, friction_events, turns_fts, usage_ledger
├── web-documents/                     # 共享不可变网页与台本快照缓存 (SnapshotStore, doc:<id>)
├── artifacts/<owner-id>/              # 沙箱与工作台结构化产物出口 (artifact:<owner>/<file>，recall 已原生支持)
├── workspaces/<epoch-or-job-id>/      # [Slice 6] 绑定 Epoch/Job 生命周期的受控工作台目录（结案/换帧自动清理）
├── vaults.json                        # [预留] 用户显式授权挂载的只读本地文献库白名单配置 (vault:<mount>/...)
├── board/
│   ├── BOARD.md                       # 全局活跃工作白板（自由 Markdown，≤ 120 行 / ≤ 8 KB）
│   └── archive/                       # 已下桌结案归档（YYYY-MM.md，archive:<ym>#<slug>）
├── memory/                            # 个人四层长期记忆沙箱（详见 agent-memory-design.md）
│   ├── MEMORY.md                      #   Layer 4: ≤ 200 行导航目录
│   ├── user.md                        #   Layer 3: 个人画像与协作偏好
│   ├── topics/                        #   Layer 3: 专题 Wiki（初始含迁入的 reading-craft.md）
│   ├── inbox/                         #   Layer 2: 实时对话只追加原子便签
│   └── .dream/                        #   手动 Dream 状态游标、前置快照 snapshots/ 与 ledger.jsonl
├── bots/<bot-id>/
│   ├── bot.json                       # 常驻 Bot 定义（主模型绑定、前台轮次上限、默认 Worker 模型）
│   └── epochs/<epoch-id>/             # 标准 RunJournal (turns.jsonl + 临时 inflight.json)
└── jobs/<job-id>/
    ├── job.json                       # JobBrief、归属 botId、授权 refs、订阅键与预算元数据
    ├── turns.jsonl                    # Worker 完整原生执行轨迹（附临时 inflight.json）
    └── deliverable.json               # 封存交付物（Inline 摘要 + Spill 全文 + 引用边 + TokenUsage）
```

### 5.4 Monorepo 严格有向无环包拓扑（Strict DAG）

```text
Layer 0 (纯契约、显式状态机与纯算法，零 I/O，零厂商 SDK):
  └── @mas-chat/protocol       # TurnStateMachine(8-state) / TurnExecution / LocalToolHost / EntityRef /
                               # Inline&Spill / TurnAnatomy(含 SteerTurnPart) / ContextFolding(180k) / TokenUsage

Layer 1 (独立基础设施包，零模型 SDK 依赖):
  ├── @mas-chat/config          # .env + Daemon/Worker 预算配置 + 双提示词热读 (personal-agent.md / worker-executor.md)
  ├── @mas-chat/web-tools       # read_web + baka_tsuki + 零常驻内存 SnapshotStore
  ├── @mas-chat/memory          # memory/ 四层沙箱 + board/BOARD.md 小节级三路合并引擎 & <board_delta> 生成器
  ├── @mas-chat/storage         # RunJournalStore + 微秒级 StateStore (state.sqlite 内核表) + v3->v4 无损迁移器
  └── @mas-chat/sandbox-compute # [Slice 6] 零外网近存计算小沙盒 (Python PEP 578 / Worker Thread) + 只读 PtcHostBridge

Layer 2 (原生模型流式引擎，互不依赖，各自封装官方 SDK + 双层 AbortController 驱动 TurnExecution):
  ├── @mas-chat/runtime-openai # Responses API (store:false, background, prompt_cache_key, Gear 1-4 实现)
  └── @mas-chat/runtime-gemini # Interactions API (store:true, background, 签名无损, Gear 1-4 实现)

Layer 3 (异构后端与按角色工具装配):
  └── @mas-chat/backends       # Bot 模式（web-tools + memory + board + worker + 全图 recall）
                               # Worker 模式（web-tools + 受限 refs 闭包 recall）

Layer 4 (常驻事件驱动内核，纯 TypeScript 可直接离线跑全套确定性集成单测):
  └── @mas-chat/daemon-core    # KernelBus + TriggerBatcher + SubscriptionRouter + BotSupervisor +
                               # WorkerPoolScheduler + HandoverReducer + KernelWatchdog + DreamRunner

Layer 5 (端应用入口):
  ├── apps/daemon              # 本地唯一常驻守护进程 (127.0.0.1 HTTP POST + 单路复用 SSE + 静态 Web 托管)
  ├── apps/web                 # 三栏桌面工作台（支持 Enter 步间 Steer / Ctrl+Enter 保前缀抢占 / Esc 急停 / 跨 Bot 中性送审）
  └── apps/cli                 # 零本地锁薄客户端（daemon / bot / say / steer / job / board / memory / dream / inspect）
```

---

## 6. 六阶段垂直切片实施路线图（Runtime Infra 先行 + 近存计算闭环）

每个切片均须独立通过 `pnpm build && pnpm typecheck && pnpm test` 验收（包依赖边界与状态时序图见 `docs/architecture-diagrams.md`，各切片实时进度、技术债门禁与字段活性矩阵见 `docs/implementation-plan.md`）：

1. **Slice 1 — Runtime Infra 换代（`TurnStateMachine`、`TurnExecution`、模块化 `ToolPack`/`LocalToolHost`、轮内 `SteerTurnPart` 折叠保真）与提示词正式迁移**
   - 在 `@mas-chat/protocol` 落地显式 8 状态 `TurnStateMachine`、`TurnExecution`、支持 `ToolCapabilityScope` 与 `mutability` 并行分级的模块化 `LocalToolHost`、全命名空间 `EntityRef`（含 `vault:` / `artifact:` / `ext:` / `kg:` / `skill:` 预留）、`Inline & Spill` 纯函数及带通用兜底的 `PROTOCOL_TOOL_SPECS`，并在 `anatomy.ts` / `folding.ts` 支持轮内 `<steer_update>` 节点冷折叠无损保留；
   - 重构 `@mas-chat/runtime-openai`、`@mas-chat/runtime-gemini` 与 `@mas-chat/backends`（支持按运行作用域注入 `LocalToolHost`、只读工具同批并行执行、拆分 `stepController` / `turnController`，实现 Gear 1～4：无感合流、步间顺滑注入、保前缀外科手术抢占与 `call_id` 闭合、硬急停封存），配齐双引擎合成流抢占单测；
   - 上线 `prompts/personal-agent.md` 与 `prompts/worker-executor.md`，准备种子专题 `reading-craft.md`（含 `kind: "rubric"` 标尺头），**正式删除 `prompts/literature-reader.md`**。
2. **Slice 2 — `@mas-chat/memory`（单层扁平四层记忆沙箱、中性路由守门、广度题要检索、客观标尺切片 + `BOARD.md` 小节级三路合并引擎）**
   - 实现 `memory/` 受管文件沙箱（严格单层披露：`MEMORY.md` 中性目录守门校验、`topics/*.md` 单行 `summary` + `kind: "topic" | "rubric"` 校验、拒绝多级中间摘要层）、前置快照备份、`memory-index.sqlite`（FTS5 `trigram`，`search` 单次宽进返回题要 + 一跳 `relatedRefs` 全景卡片防广度漏召回）与种子 `memory/topics/reading-craft.md` 初始化器；
   - 实现 `board/BOARD.md` 容量守门（≤ 120 行 / ≤ 8 KB）、Markdown 小节级确定性三路自动合并器、冲突快照提取、`board/archive/` 归档与 `<board_delta>` 生成器，及 `memory` / `board` `ToolPack`。
3. **Slice 3 — Storage v4 微秒级 SQLite 内核与 `@mas-chat/daemon-core` 事件驱动调度器**
   - 升级 `@mas-chat/storage` 至 Schema v4（`state.sqlite` 全套内核表：`bots`、`epochs`、`jobs`、`board_state`、`board_revisions`、`signals`、`subscriptions`、`entity_edges`、`friction_events`、`turns_fts`、`usage_ledger`），提供 `.chat-runtime-v2` v3 会话无损迁移器；
   - 创建 `@mas-chat/daemon-core`（取代旧 `packages/application`）：实现 `TriggerSourceAdapter` 扩展口、`TriggerBatcher`、`SubscriptionRouter`（Fast Path 直通 Worker）、`recall` 链式召回 `ToolPack`（兼容 `refs ∪ rubricRefs` 闭包守卫）、`BotSupervisor`、`WorkerPoolScheduler`（含 `worker.steer`、`groupId` 双盲隔离、`blocked` 早停与三重预算熔断）、交互摩擦自动埋点、`KernelWatchdog` 与消费摩擦信号并执行显式/隐式级联失效裁决的手动 `DreamRunner`。
4. **Slice 4 — `apps/daemon` 常驻守护进程与无锁薄客户端 `apps/cli`**
   - 落地 `127.0.0.1` 单实例守护进程（HTTP `POST` 控制面 + 单连接多路复用 SSE `Last-Event-ID` 流 + 休眠唤醒自愈）；重写 `apps/cli` 全套子命令与在线烟测脚本。
5. **Slice 5 — `apps/web` 三栏常驻多 Bot 与全双工任务桌面工作台**
   - 重建左栏常驻 Bot 席位与未读徽章、中栏跨 Epoch 连续流 + 内嵌 `Inline & Spill` 交付卡 + 全双工输入框（`Enter` 步间 Steer / `Ctrl+Enter` 保前缀抢占 / `Esc` 急停 / 一键交另一 Bot 独立审视）、右栏 `BOARD.md` 实时编辑器 + Worker 任务台（直投/偷看实时流/空中纠偏）+ Memory/Dream 面板 + 立体计费看板。
6. **Slice 6 — `@mas-chat/sandbox-compute` 近存计算小沙盒与只读受限 `Programmatic Tool Calling`**
   - 激活 `sandbox_artifact` 能力域与 `artifact:<owner>/<file>` 引用解析（接入 `recall` 与 `entity_edges`）；落地双底座隔离执行器（Python 3 `-I -B` + PEP 578 `sys.addaudithook` 禁网路径囚笼 / Node 24 `worker_threads` + `Atomics.wait` 跨平台零依赖同步沙盒）与宿主侧 `PtcHostBridge`（严格仅暴露 `read_only` 工具、双层调用/超时配额、Run-Minted `doc:*`/`artifact:*` 动态授权闭包、`KernelEventBus` 子进度事件与 `stepController` 毫秒级抢占联动），同步更新 `prompts/topics/reading-craft.md` 固化「代码穷举定位验算、注意力连续顺读语境」的认识论分工。

# 常驻多 Bot、无个性化后台 Worker 与全局工作记忆（`BOARD.md`）总体架构设计

状态：Architecture Locked（v4 终态架构定型，作为后续四阶段重构实施的唯一基准规范）  
日期：2026-11-26  
配套规范：[agent-memory-design.md](./agent-memory-design.md)、[context-folding-design.md](./context-folding-design.md)、[prompt-objective.md](./prompt-objective.md)、[technical-route.md](./technical-route.md)

---

## 1. 系统定位与核心本体二分法

本系统从早期的「散装单会话阅读聊天器」重构升级为运行在个人桌面电脑（macOS 与 Windows 11 原生一等公民，不引入外部 IM 花活、不引入第三方 Agent 框架、严禁宿主机任意文件系统与 Shell 逃逸）上的 **常驻多 Bot 个人智能体系统（Resident Personal Agent OS）**。

为同时解决「人类注意力带宽瓶颈（Session Micromanagement Fatigue）」「长程工作态跨帧/跨模型失忆」与「记忆税 / 过度个性化污染（Memory Tax & Over-Personalization）」，系统在本体论上将执行体严格正交切分为两类：

| 维度 | **Resident Bot（常驻主脑）** | **Background Worker（后台执行体）** |
| --- | --- | --- |
| **个性化边界** | **强 Personal 化**：挂载个人四层记忆（`MEMORY.md` / `user.md` / `topics/`）与全局工作白板（`BOARD.md`），承接长期认知默契 | **零 Personal 化（`memoryScope: "none"`）**：不可见且不可写个人记忆库与 `BOARD.md` 手写区，零主观迎合与过度个性化税 |
| **任务规约** | **无任务 Spec**：完全通用的前沿强推理基模自由对话、深层思辨与全局统筹 | **强任务 Spec**：由单次自包含的客观 `JobBrief` 严格限定目标、上下文指针（`refs`）、工具白名单与预算上限 |
| **模型选型** | 强推理前沿模型并列配置（如 `gpt-6-astra`、`gemini-4-argon`、`gemini-4-carbon`） | 按任务异构选配（如 `gemini-4-carbon`、`gpt-6-astra` 或后续本地高性价比端点） |
| **生命周期** | **永久常驻（Continuous Spine）**：对外呈现唯一连续对话流，水下按物理 `Epoch` 滚动换帧 | **一次性隔离闭环（Disposable Run）**：在独立 `jobs/<job-id>/` 中运行，深度锁死为 `1`（禁止递归派子 Worker），封存 `Deliverable` 即终止 |

---

## 2. 四级认知栈与系统级工作记忆皇冠：`board/BOARD.md`

### 2.1 完整四级认知层次

在「不可变原始轨迹」与「慢速长期记忆」之间，引入全系统共享的 **系统级工作记忆（System-Level Working Memory）**，消除水下换帧与跨常驻 Bot 切换时的工作态断片：

```text
1. 情节原始痕迹（Episodic Trace）   ──▶ epochs/*/turns.jsonl, jobs/*/turns.jsonl, web-documents/（只追加不可变真源）
2. 系统工作记忆（Working Memory）   ──▶ board/BOARD.md ⊕ 内核实时 <live_jobs>（此刻桌面上正在推进的全局局势）
3. 边缘缓冲队列（Staging Buffer）   ──▶ memory/inbox/（实时原子便签）+ board/archive/（已下桌结案事项）
4. 长期认知记忆（Long-Term Memory） ──▶ memory/MEMORY.md + user.md + topics/*.md（经手动 Dream 巩固的持久认知；远期扩展 State KG 与 Skill Bank）
```

### 2.2 `board/BOARD.md` 的极简物理设计（零预设认知槽位）

遵循 *The Bitter Lesson* 与 Anthropic *Steering Law*：**代码内核只强制执行强模型无法凭空变出的「系统物理定律」，而把「认知表征结构」100% 交还给前沿强模型的自由 Markdown**（绝不强加 `goal / settled / open` 等固定 JSON 表单槽位）。

1. **单一自由白板载体**：
   - 整个系统的活跃工作记忆就是唯一一份 UTF-8 纯文本文件 `<MAS_CHAT_DATA_DIR>/board/BOARD.md`（辅以结案归档目录 `board/archive/YYYY-MM.md`）。
   - 强模型可根据问题性质自由采用 `##` 小节、判断列表、架构草图或半填表格记录当前推进方向、已锁定前提/证伪死路（带 `[turn:...]` / `[job:...]` 溯源）与未决卡点。
   - **容量硬顶**：代码层强制校验 `BOARD.md` **≤ 120 行且 ≤ 8 KB**；写满前必须将已完结事项移入 `board/archive/` 下桌（下桌记录自动进入下次手动 `Dream` 的高信噪比原料池）。

2. **内核权威态与认知态严格物理分离（杜绝运行态幻觉）**：
   - 后台 Worker 的真实生命周期状态（排队中、运行到第几步、刚交付未读、超预算 `incomplete`、异常失败）**严禁由模型手抄进 `BOARD.md`**；
   - 由 Daemon 调度器直接从 `state.sqlite` 实时拼装只读 `<live_jobs>` 块伴随呈现，确保运行状态 100% 精确。

3. **CAS 乐观锁与三级低打扰更新机制（零每轮打卡税）**：
   - `state.sqlite` 维护全局单调递增的 `boardRevision` 与近期修订文本历史；一切写入（`board` 工具或 Web 手动保存）均携带 `expectedRevision` 执行原子 CAS 校验，冲突时基于最新文本重合并，杜绝多 Bot 并发覆盖。
   - 写入仅发生在三处低摩擦时机：
     1. **对话内高显著性节点显式打标**：仅在开新主线、敲定关键阶段结论或派发后台 Worker 时，常驻 Bot 调用轻量 `board` 工具（`action: "read" | "patch" | "archive"`）局部修订；日常闲聊与推演过程零打卡干扰；
     2. **水下换帧前的自动交接（Pre-Rollover Handover）**：当某常驻 Bot 的 `epoch_k` 即将切入 `epoch_{k+1}`（或用户切往另一常驻 Bot 且前一 Bot 积攒了未同步实质进展）时，Daemon 先用轻量归并器读取自上次同步以来的 `TurnAnatomy` 差量，将新增进展差量汇入 `BOARD.md`，从而将“上一阶段工作总结”直接转化为全局白板上的最新局势；
     3. **用户直控**：用户在 Web 工作台右侧白板面板可直接像改本地 Markdown 一样编辑保存 `BOARD.md`。

4. **跨常驻 Bot 零破缓存同步协议（`seenBoardRev` + `<board_delta>`）**：
   - 每个活跃 `Epoch` 在首轮启动时，将当刻的 `BOARD.md`（设版本为 $R_0$）与 `MEMORY.md` 一并锁入顶层 `instructions`，**在该 Epoch 整个生命周期内 `instructions` 逐字节冻结不变**，100% 保住 95% 前缀缓存折扣。
   - Daemon 为每个活跃 Epoch 记录 `seenBoardRev`（初始为 $R_0$）。当用户向某个仍处于热缓存期内的常驻 Bot 发送新消息，且当前全局 `boardRevision` $R_{\text{now}} > \text{seenBoardRev}$ 时：
     - **绝不篡改顶层 `instructions`**；
     - Daemon 用纯代码计算 $R_{\text{seen}} \to R_{\text{now}}$ 的统一文本 diff，生成一段极薄的 `<board_delta rev="R_seen->R_now">...</board_delta>`（连同最新的 `<live_jobs>` 变化）追加在当轮用户输入尾部，并将 `seenBoardRev` 推进至 $R_{\text{now}}$。
     - 效果：既有十几万热缓存 100% 命中，同时隔壁常驻 Bot 或后台 Worker 十秒前刚推进的局势瞬间同步到位。

---

## 3. 常驻 Bot：连续对话主轴与水下滚动帧（Rolling Epochs）

1. **逻辑单流，物理分帧**：
   - 对用户而言，每个常驻 Bot（如 `astra`、`argon`、`carbon`）是一条永不断线的连续对话流（同时保留从任意历史轮次拉出独立侧枝 `Thread` 探讨支线问题的能力）。
   - 在存储层，每个常驻 Bot 由有序的物理帧序列 `bots/<bot-id>/epochs/<epoch-id>/turns.jsonl` 构成。单个 Epoch 内部直接复用已验证的 Storage v3 引擎、`180,000` 字符单调上下文折叠（`foldedThroughTurnId`）、`turn.digest` 异步札记预热与槽位 `TokenUsage` 记账。

2. **水下无感换帧条件（Epoch Rollover Triggers）**：
   仅在以下自然边界将当前活跃帧封存并开启新帧 `epoch_{k+1}`：
   - **静默过期换帧（Idle Rollover）**：距该 Bot 上一轮结束已超过云端隐式缓存有效窗口（默认 `BOT_EPOCH_IDLE_MS = 7,200,000`，即 2 小时），且期间 `BOARD.md` / `MEMORY.md` / `inbox/` 发生了变更或当前帧已有重度历史（此时远端缓存本已自然失效，换帧刷新顶层快照的额外缓存损耗为 0）；
   - **硬顶换帧（Ceiling Rollover）**：即便经过 `180k` 工具去壳折叠，单帧累积的纯对话正文（`user` + `final_answer`）仍跨过物理上限（默认 `240,000` 字符）；
   - **显式换帧**：用户在工作台主动点击「开启新周期（同步最新顶层记忆）」。

3. **换帧交接流水线**：
   `执行 Pre-Rollover Handover 刷入 BOARD.md` → `组装新帧冻结 instructions（prompts/personal-agent.md + 最新 MEMORY.md 含未归并 inbox 标题头 + 最新 BOARD.md）` → `携带上一帧末尾 1~2 轮简短问答作为语境缓冲垫` → `启动 epoch_{k+1}`。

4. **人类连续输入防抖与未成文平滑重入（Mid-Thought Steer）**：
   - 若某常驻 Bot 当前轮尚处于 `queued` 或早期纯 `reasoning` 阶段（尚未向用户流式输出可见正式回答正文）且未产生外部副作用时，用户紧接着追发补充消息，Daemon 支持自动取消当前未成文请求（已产生的推理 Token 由槽位账本如实记入 `abandoned`）、将前后输入合并后平滑重开本轮，避免生硬报错阻塞思考节奏。

---

## 4. 无个性化后台 Worker 引擎与零破缓存成果回流

### 4.1 双入口派单与 Progressive Inlining（防上下文继承爆炸）

借鉴 DeepSeek Super-Agent 报告经验，派生 Worker 时**严禁拷贝常驻 Bot 的十万字聊天历史**，统一构造轻量自包含的 `JobBrief`：
- **入口一：对话内顺手派单（`worker` 本地工具）**
  - 常驻 Bot 暴露工具 `worker`（`action: "spawn" | "status" | "read" | "cancel"`）。
  - 调用 `spawn` 时传入客观 `title`、`instructions`（明确要查证的问题、判准与交付格式）、可选只读引用指针 `refs`（指定允许按需调阅的文献页名、快照或某几轮 `sessionId/turnId`）及可选预算档位，立即返回 `{ jobId, status: "queued" }`，主对话零等待继续。
- **入口二：工作台 / CLI 显式直投**
  - 用户在 Web 右栏任务台或 `pnpm cli job spawn` 直接提交任务说明，可选择绑定归属某个常驻 Bot（跑完向该 Bot 投递）或作为无归属独立调研任务运行。

### 4.2 Worker 沙箱契约与三重熔断护栏

- **纯净工具集**：加载专用冷峻执行提示词 `prompts/worker-executor.md`；仅挂载客观阅读与计算工具（`read_web`、`baka_tsuki`、托管搜索/`url_context`/`code_execution`，以及仅限读取 `JobBrief.refs` 授权目标的只读 `context_ref`）；**无 `memory`、无 `board` 写权限、无 `worker` 工具**。
- **三重运行与财务护栏**：
  1. **全局并发信号量**：`WorkerPoolScheduler` 控制单机同时活跃的 Worker 数量（默认 `MAS_CHAT_MAX_CONCURRENT_WORKERS=2`），超出自动排队；
  2. **单任务硬顶**：每个 Job 绑定最大工具轮数（默认 `24` 轮）与最大未缓存输入 Token 预算（如 `300,000` tokens）；触顶时注入收束提示令 Worker 基于已有证据输出阶段性 `Deliverable` 并标记为 `incomplete`，绝不死循环空转；
  3. **后台每日总花费熔断器**：依托统一 `TokenUsage` 账本统计当日全部 Worker + Handover 消耗，触及 `MAS_CHAT_DAILY_WORKER_BUDGET_USD`（如默认 `\$2.00`）时自动暂停新后台任务派发并提示用户，前台常驻 Bot 交互不受影响。

### 4.3 成果回流协议（Append-Only Tail Delivery）

Worker 结束时将结构化结论（`summary`、`reportMarkdown`、`citations`、`status`、`usage`）封存至 `jobs/<job-id>/deliverable.json` 并推入归属 Bot 的 `bot_outbox`：
- **绝不回改历史轮次**：此前常驻 Bot 发起 `worker.spawn` 的历史轮次保持原样不动，确保前缀缓存零失效；
- **空闲自动汇报 / 忙时挂卡**：
  - 若任务配置为 `notifyOnComplete: true`（对话内派生默认开启）且归属常驻 Bot 当前空闲，Daemon 自动在该 Bot 当前活跃 Epoch **末尾追加**一条 `<worker_deliverable job_id="...">...</worker_deliverable>` 输入事件唤醒常驻 Bot——前序全部历史吃满热缓存，常驻 Bot 结合个人记忆审视这份客观报告并主动向用户给出判断；
  - 若归属 Bot 当前正在对话中（或设为静默模式），则先在前端流与右栏亮起待阅交付卡，待用户一键点按「合入讨论」或随下一句提问尾部顺带注入。

---

## 5. Storage v4 磁盘布局、Monorepo 包拓扑与桌面工作台

### 5.1 `.chat-runtime-v2`（Schema v4）目录结构

全机仅由常驻守护进程 `apps/daemon` 独占持有数据目录写租约与 `state.sqlite` WAL 连接（睡眠唤醒后自动对活跃 Bot Epoch 与运行中 Worker Job 执行远端游标 `attach` 恢复）：

```text
.chat-runtime-v2/
├── format.json                        # { "schemaVersion": 4 }
├── daemon.lock / daemon.json          # 单实例写租约锁与本地监听端点元数据 (pid, port)
├── state.sqlite                       # node:sqlite (WAL + FTS5 trigram)：
│                                      #   bots, epochs, jobs, outbox, board_revisions, turns_fts, usage_ledger
├── web-documents/                     # 共享不可变网页与台本快照缓存 (SnapshotStore)
├── board/
│   ├── BOARD.md                       # 全局活跃工作白板（自由 Markdown，≤ 120 行 / ≤ 8 KB）
│   └── archive/                       # 已结案下桌的工作记录（YYYY-MM.md，供手动 Dream 吸收）
├── memory/                            # 个人四层长期记忆沙箱（详见 agent-memory-design.md）
│   ├── MEMORY.md                      #   Layer 4: ≤ 200 行全知导航目录
│   ├── user.md                        #   Layer 3: 个人画像与协作偏好
│   ├── topics/                        #   Layer 3: 专题 Wiki（初始含迁入的 reading-craft.md）
│   ├── inbox/                         #   Layer 2: 实时对话追加的原子便签
│   └── .dream/                        #   手动 Dream 状态游标、前置备份 snapshots/ 与 ledger.jsonl
├── bots/
│   └── <bot-id>/
│       ├── bot.json                   # 常驻 Bot 定义（名称、主模型绑定、默认 Worker 模型、工具策略）
│       └── epochs/
│           └── <epoch-id>/            # 标准 RunJournal (turns.jsonl + 临时 inflight.json)
└── jobs/
    └── <job-id>/
        ├── job.json                   # JobBrief、归属 botId、预算上限与运行状态元数据
        ├── turns.jsonl                # Worker 完整原生执行轨迹（附临时 inflight.json）
        └── deliverable.json           # 封存交付物与精确 TokenUsage 账单
```

*(迁移保障：升级时提供确定性本地迁移器，将现有 v3 `sessions/` 下的历史会话无损迁入对应模型的初始常驻 Bot 历史 Epoch 与 `turns_fts` 索引中，保留全部原生步骤、签名与已归一化账单。)*

### 5.2 Monorepo 有向无环包结构（Strict DAG）

废除旧单会话胶水包 `packages/application`，重整为 9 个核心包与 3 个应用入口：

```text
Layer 0 (纯契约与算法，零 I/O，零 SDK):
  └── @mas-chat/protocol       # Bot / Epoch / Job / Deliverable / Board / Memory / LocalToolHost /
                               # TurnAnatomy / ContextFolding(180k) / TokenUsage / Daemon HTTP+SSE DTOs

Layer 1 (独立基础设施包，零模型 SDK 依赖):
  ├── @mas-chat/config         # .env + Daemon/Worker 预算配置 + 双提示词热读 (personal-agent.md / worker-executor.md)
  ├── @mas-chat/web-tools      # read_web + baka_tsuki + 零常驻内存 SnapshotStore
  ├── @mas-chat/memory         # memory/ 与 board/ 受管文件沙箱、CAS 修订与 diff、memory/board 工具执行器、Dream 脱水打包
  └── @mas-chat/storage        # RunJournalStore (turns.jsonl + inflight.json) + StateStore (state.sqlite WAL & FTS5) + v3->v4 迁移器

Layer 2 (原生模型流式引擎，互不依赖，仅依赖各自官方 SDK + protocol + LocalToolHost):
  ├── @mas-chat/runtime-openai # Responses API (store:false, background, prompt_cache_key, 槽位记账)
  └── @mas-chat/runtime-gemini # Interactions API (store:true, background, 签名无损, 槽位记账)

Layer 3 (异构后端与工具装配):
  └── @mas-chat/backends       # 按 Bot 模式（web-tools + memory + board + worker）与 Worker 模式（web-tools + context_ref）装配后端

Layer 4 (常驻调度内核，纯 TypeScript 可直接离线跑全套集成单测):
  └── @mas-chat/daemon-core    # BotSupervisor + WorkerPoolScheduler + HandoverReducer + DreamRunner + DaemonEventHub

Layer 5 (端应用入口):
  ├── apps/daemon              # 本地唯一常驻守护进程 (127.0.0.1 HTTP + SSE 控制面 + 静态托管 Web 工作台)
  ├── apps/web                 # 三栏桌面工作台（左栏常驻 Bots · 中栏连续对话流与交付卡 · 右栏 BOARD.md / Worker 任务台 / Memory / 立体账单）
  └── apps/cli                 # 零本地锁薄客户端（自动连本地 daemon：daemon / bot / say / job / board / memory / dream / inspect）
```

---

## 6. 四阶段垂直切片实施路线图（Execution Slices）

为保证每一步均可独立编译、全量类型检查与单测回归，编码实施严格按以下四个垂直切片推进：

1. **Slice 1 — 协议契约、`LocalToolHost`、`@mas-chat/memory`（含 `BOARD.md`）与提示词正式迁移**
   - 在 `@mas-chat/protocol` 定义 v4 实体契约与 `LocalToolHost`，将双 `runtime-*` 从具体 `LocalWebTools` 解耦至 `LocalToolHost`，在 `PROTOCOL_TOOL_SPECS` 注册 `memory`、`board`、`worker`、`context_ref`；
   - 实现 `@mas-chat/memory`（`memory/` 四层沙箱 + `board/BOARD.md` CAS 修订、行数守门与统一 diff 生成）；
   - 上线 `prompts/personal-agent.md` 与 `prompts/worker-executor.md`，生成种子专题 `memory/topics/reading-craft.md`，**正式删除 `prompts/literature-reader.md`**。
2. **Slice 2 — Storage v4、v3 数据无损迁移与 `@mas-chat/daemon-core` 双车道内核**
   - 实现 `state.sqlite` 状态表与 v3→v4 迁移器；
   - 实现 `BotSupervisor`（Rolling Epoch、`<board_delta>` 零破缓存同步、Pre-Rollover Handover、Mid-Thought Steer、Deliverable 尾部唤醒）、`WorkerPoolScheduler`（双入口派单、Progressive Inlining、并发与三级预算熔断、睡眠恢复）与手动 `DreamRunner`。
3. **Slice 3 — `apps/daemon` 常驻守护进程与无锁薄客户端 `apps/cli`**
   - 落地 `127.0.0.1` HTTP + SSE 控制面、优雅启停与休眠自愈；重写 `apps/cli` 全部子命令对接 Daemon，跑通终端全链路集成测试与在线烟测。
4. **Slice 4 — `apps/web` 多 Bot 与异步任务桌面工作台**
   - 构建左栏常驻 Bot 席位切换、中栏跨 Epoch 无缝连续流与内嵌 Worker 交付卡、右栏实时 `BOARD.md` 编辑器 + 后台 Worker 任务台（直投/偷看实时流/取消）+ Memory/Dream 面板 + `Bot × Lane × Model` 立体计费看板。

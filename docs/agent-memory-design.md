# Personal Agent 四层记忆与提示词解绑设计文档

状态：Architecture Locked（已与统一 `Thread` 执行串模型［常驻根 `Thread` + 隔离 `Subagent`］、全局 `BOARD.md` 工作记忆及 2026 全文消融实证锚点对齐定型）  
日期：2026-11-27  
总体架构：[daemon-architecture-design.md](./daemon-architecture-design.md)  
前置参考：[agent-memory-reference.md](./agent-memory-reference.md)、[context-folding-design.md](./context-folding-design.md)、[agent-event-architecture.md](./agent-event-architecture.md)

---

## 1. 核心架构决策汇总（Locked Decisions）

围绕 `chatter` 从「单会话文学阅读器」正式向「基于原生推理流的非 Coding Personal Agent（最终形态为常驻 Bot）」演进，本设计锁定以下四项硬边界：

1. **实时写入严格只入 `inbox/`（Read-Rich, Append-Only Inbox）**
   - 对话过程中的 `memory` 工具以按需查阅（`index` / `read` / `search`）为主；写入动作仅开放向 `memory/inbox/` 追加原子便签（`note`），**严禁在实时对话热路径中直接修改或删除 `MEMORY.md`、`user.md` 或 `topics/*.md`**。
   - 目的：杜绝主模型在对话中分心做 Markdown 编辑簿记或滑向「工单结案腔（premature closure）」，把跨会话去重、冲突消解、错误推断修正与索引重排全部收归离线 `Dream` 阶段与用户手工编辑。

2. **离线巩固初期锁定手动触发（`MAS_CHAT_AUTO_DREAM=manual`）**
   - 初期不开启后台定时/计次自动运行，仅通过显式命令（如 CLI `dream` 或后续常驻管理入口）手动触发巩固，便于逐次审阅提炼成色、原词保真度与真实 Token 账单；配置层预留 `manual | auto | off` 枚举，待常驻宿主稳定后再按需启用双门限自动调度。

3. **提示词正式解绑迁移（删除原始 `prompts/literature-reader.md`）**
   - 实施阶段正式将默认系统提示词切换为通用的 `prompts/personal-agent.md`（不设 `SOUL.md` 人格面具，保持 `gpt-6-astra` 与 `gemini-4-argon/carbon` 原生推理声气与松弛续航底座），并**正式删除 `prompts/literature-reader.md`**（同步更新 `@mas-chat/config` 默认路径与单测）。
   - 原 `literature-reader.md` 中打磨成熟的「原文目录先行与顺读纪律、人物当时认知边界、排斥心理学术语/教材套话、去解释词平实白描标尺」不丢弃，完整提炼沉淀为种子专题页 `memory/topics/reading-craft.md`，并在初始 `MEMORY.md` 挂一行导航——聊日常、技术或哲学时零 Token 负担，聊小说与视觉小说台本时按需读入。

4. **与全局工作记忆（`board/BOARD.md`）、隔离 Subagent 执行串及客观标尺投影的职责边界**
   - **长期记忆 vs 系统工作记忆分离**：`memory/`（`MEMORY.md` / `user.md` / `topics/`）专门承载跨周月的持久认知、个人偏好与专题方法论；而「当前桌面上正在推进的在研局势与进度」交由单一无槽位自由白板 **`board/BOARD.md`（≤ 120 行，支持小节级三路自动合并）+ 内核按需 `<live_state>`** 承担（详见 [daemon-architecture-design.md](./daemon-architecture-design.md) 第 2 节）。完结下桌的 `board/archive/` 记录与内核落盘的人类纠偏摩擦（`friction_events`）自动作为下次手动 `Dream` 的高价值结构化输入。
   - **常驻根 `Thread` 共享 vs 隔离 Subagent 自我画像绝对隔离 + 客观标尺投影（`rubricRefs`）**：个人桌面常驻的多个通用强模型根执行串（如 `astra`、`argon`、`carbon`，注意 `Thread` 指独立 `threads/<id>/turns.jsonl` 会话执行串而非 OS 线程）默认共享同一个人 `memory/` 库（同时各自严格隔离单供应商原生 API 历史）；所有默认隔离的 **Subagent `Thread`（`mountPersonalMemory: false`，`CapPersonalMemory ∉ SubagentCapabilityEnv`，杜绝主观迎合税）严格无权访问 `MEMORY.md`、`user.md` 或任意 `memory.search`**，但支持在 `topics/*.md` 标注 `kind: "rubric"`（纯领域方法论与审稿/核查判准，不含个人画像），允许父执行串或例程模板通过 `subagent(spawn)` 的 `rubricRefs` 显式授权只读调阅指定标尺。

---

## 2. 受管记忆目录契约与认识论保真规范

### 2.1 沙箱目录布局（`<MAS_CHAT_DATA_DIR>/memory/`）

遵守无隐藏黑盒状态（No-Hidden-State）原则，长期记忆全部以用户可直接阅读、编辑或用 Git 审计的 UTF-8 Markdown 文件落盘，不引入外部向量数据库：

```text
.chat-runtime-v2/memory/
├── MEMORY.md                        # [Layer 4] 顶层全知导航索引（代码硬校验 ≤ 200 行且 ≤ 16 KB）
├── user.md                          # [Layer 3] 稳定的个人背景、知识结构、审美偏好与长期协作约定
├── topics/                          # [Layer 3] 结构化专题与项目 Wiki（支持 [[topics/xxx]] 交叉引用）
│   └── reading-craft.md             #   由原 literature-reader.md 提炼迁入的共读与写作标尺
├── inbox/                           # [Layer 2] 实时对话追加的待归并原子便签（YYYY-MM-DD-<slug>.md）
└── .dream/
    └── snapshots/<iso-timestamp>/   # 每次 Dream 写回前的纯文本完整备份（零 SQLite / 零独立锁 / 零额外账本）
```

**沙箱安全不变量**：
- 所有路径解析必须经 `path.resolve` 与 `fs.realpath` 校验其真实父目录位于 `<MAS_CHAT_DATA_DIR>/memory/` 内部（且禁止读写 `.dream/` 内部系统文件），拒绝一切 `..`、绝对路径、符号链接逃逸及非 `.md` 后缀文件；任何公网网页 Prompt Injection 均无法借此触碰宿主机文件系统。

### 2.2 四层职责与认识论保真要求

1. **Layer 1（不可变原始事实底座，已完备）**：
   - 即 `threads/<threadId>/turns.jsonl`、`state.sqlite`（`turns_fts`）与 `web-documents/`（`SnapshotStore`）。作为核对原话、纠正错误记忆与回溯原文行号的唯一权威真源。
2. **Layer 2（`inbox/*.md` 原子便签）**：
   - 采用轻量 YAML frontmatter 标注正交分类：
     ```markdown
     ---
     createdAt: "2026-11-26T22:30:00.000Z"
     category: "feedback" # user | feedback | project | reference
     sourceSessionId: "fab9e000-..."
     sourceTurnId: "d839ef45-..."
     ---
     讨论人物动机时不要使用「原生家庭」「回避型依恋」等心理学标签，直接从具体处境与言行后果切入。
     ```
3. **Layer 3（`user.md` 与 `topics/*.md` 衍生专题 Wiki，严格单层扁平披露 + 自由认识论正文）**：
   - **轻量路由头 + 拒绝僵化多槽位正文模具**：每个专题文件头部仅维护极薄 YAML frontmatter（`kind: "topic" | "rubric"`、单行题要 `summary` ≤ 120 字、`updatedAt`），为确定性检索与广度概览提供高信噪比锚点；正文**严禁强套僵化四元组/JSON 表单**（保护前沿强模型对复杂条件边界的自然表达力，见 [agent-memory-reference.md](./agent-memory-reference.md) §5.2），同时**严禁在 `MEMORY.md` 与 `topics/*.md` 之间再塞 `L1/L2` 多级递归摘要层**（遵守渐进式披露「严格一层」硬天花板，直接由 `topics/*.md` 经 `EntityRef` 跳回 Layer 1 原文）。
   - 正文严禁写成抹平细节的「剧情梗概」或「会议纪要摘要」，必须保留高分辨度的认识论结构：
     - **原词锚定**：用户提出的原创概念、类比框架与关键术语必须保留原词，禁止同义词近似改写；
     - **条件与反例**：记录确立的核心判断及其成立前提、已明确排斥的误读方向以及经交互验证的**主动克制边界**（哪些方向用户曾明确拒绝或删改）；
     - **当前有效态单一权威性**：同一专题页内已被推翻或因上游处境变化而级联失效的旧判断必须显式移除或移入历史演进尾注，**严禁将失效旧状态与新状态平铺并列**；
     - **可复核证据链**：指向具体文献坐标（如 `doc:3907#L722-L792`）或原始对话轮坐标（`turn:<threadId>/<turnId>`），明确区分「已核实原文事实」与「待验证推论」。
4. **Layer 4（`MEMORY.md` 顶层中性路由目录 —— 防跨模显著性劫持铁律）**：
   - 严格控制在 **≤ 200 行 / ≤ 16 KB**。
   - **纯路由路标、零具体偏好结论直写**：针对异构强模型的显著性不对称特性（GPT 系列易将常驻顶层 Prompt 中的具体事实强行硬套到无关中性话题，Gemini 系列易被原始敏感片段劫持注意力），`MEMORY.md` **严格只写「存在哪些专题页、分别覆盖什么议题范围与触发查阅条件」的中性导航索引，严禁在 `MEMORY.md` 内直接断言具体的个人喜好结论、敏感经历细节或文风模仿口癖**。无关日常/技术提问零污染，相关议题按需一键精读。

---

## 3. 常驻根 `Thread` 视角下的注入时机与前缀缓存协同

实测表明，在 Gemini 4（95% 隐式缓存折扣，\$0.10/M vs \$2.00/M）与 OpenAI Responses（`prompt_cache_key` 前缀缓存）上，**同一上下文帧（由 `contextStartTurnId` 界定）内顶层 `instructions` 的逐字节恒定性直接决定长上下文成本**。因此长期记忆与工作白板注入遵循 **「单帧内绝对冻结、换帧边界全量刷新、帧内跨执行串尾部补差量」** 原则：

1. **单上下文帧内逐字节锁定**：
   - 每个上下文帧在发出首轮请求时，将组装完成的顶层指令快照 `frozenInstructions`（`prompts/personal-agent.md` + 当刻 `MEMORY.md` 快照 + 最多 15 行未归并 `inbox/` 标题尾注 + 当刻 `board/BOARD.md` 快照）持久化锁定，**在该帧存续期间永不篡改顶层 `instructions`**，确保 Token 0 起的十几万热缓存零击穿（包括在单帧内发生 `180,000` 字符机械去壳折叠时，`instructions` 依然保持逐字节恒定）。
   - 当前帧存续期间新产生的 `inbox/` 便签或手动 `Dream` 更新，可通过 `memory` 工具实时按需读取；其他常驻根执行串对 `BOARD.md` 的更新则通过当轮输入尾部的 `<board_delta>` 增量同步（见 [daemon-architecture-design.md](./daemon-architecture-design.md) 第 2.2 节）。

2. **零损耗自然换帧刷新（Context Frame Rollover）**：
   当常驻根 `Thread` 触发 **静默过期换帧（Idle > 2h 且白板/记忆已变）**、**单帧正文硬顶换帧（> 240,000 字符）** 或 **用户显式换帧（`ThreadCommand.Submit({ rollover: true })`）** 时，内核将 `contextStartTurnId` 游标前移至新轮起点，直接重新加载最新磁盘版 `MEMORY.md`（附未归并 `inbox/` 摘要头）与最新 `BOARD.md` 刷新 `frozenInstructions`（零 `<prior_epoch_cushion>` 垫片，旧帧历史原话仍完整保存在同一 `turns.jsonl` 中供按需 `recall`），额外缓存损失为 **0**。

---

## 4. 模块边界、窄端口重构与 `memory` 工具规约

### 4.1 包职责与 `LocalToolHost` 解耦

- 新增独立包 **`packages/memory`（`@mas-chat/memory`）**：
  - 仅依赖 Node.js 标准库（`node:fs/promises`、`node:path`）与 `@mas-chat/protocol` 纯类型；**零 SQLite 派生库、零 `openai` / `@google/genai` SDK 依赖，零 CLI / Web 依赖**；采用基于 `(mtimeMs, size)` 指纹增量刷新的纯内存 Markdown 解析缓存。
- **按线程权限集装配的模块化 `ToolPack` 与 `LocalToolHost`**：
  - 将 `packages/runtime-openai` 与 `packages/runtime-gemini` 的工具调用统一收敛至 `@mas-chat/protocol` 按运行作用域注入的 `LocalToolHost`（携带 `ToolCapabilityScope` 与 `mutability` 元数据，详见 [daemon-architecture-design.md](./daemon-architecture-design.md) §4.2）；
  - 由 Layer 4 `@mas-chat/daemon-core` 按 `ThreadMountPolicy` 动态组合 `ToolPack`（常驻根线程挂载 `web-tools`、`memory`、`board`、`subagent`、全图 `recall`；隔离 Subagent 仅挂载客观执行工具与锁定在 `refs ∪ rubricRefs ∪ runMintedRefs` 闭包内的 `recall`；Layer 3 `@mas-chat/backends` 不持有业务 Store 或工具包）。
- **自描述元数据注入（IoC）**：
  - 各业务工具包通过 `ToolPack.specs` 自描述注入冷折叠存根规约（如 `packages/memory/src/memory-tool-specs.ts`；Layer 0 `packages/protocol/src/tool-specs.ts` 严格仅保留厂商托管工具规约与通用标准字段兜底，遵守 AST Gate 3 零业务工具名硬编码红线），并在 `apps/web/src/process-format.ts` 对齐展示格式，新增工具包零侵入底层运行时。

### 4.2 `memory` 工具契约（双后端对等暴露，专司个人四层记忆库）

*(注：跨历史线程轮次、子线程记录与归档白板的多跳按需调阅统一归口至内核 `recall` 工具，见总体架构 §3.3。)*

向挂载个人记忆的根线程暴露单一工具 `memory`，包含 4 个正交 `action`：

| `action` | 必填/可选参数 | 行为与返回契约 |
| --- | --- | --- |
| `"index"` | 无 | 返回 `MEMORY.md` 状态、`user.md`、`topics/*.md` 列表（含 `kind: "topic" \| "rubric"`、单行 `summary` 题要、小节标题提纲、行数、更新时间）以及 `inbox/` 待归并便签列表 |
| `"read"` | `path`（如 `"user.md"`、`"topics/reading-craft.md"`），可选 `start_line` / `end_line` | 精读指定记忆或客观标尺 Markdown 文件的指定行区间（零在线数据库副作用写入） |
| `"search"` | `queries`（1～8 个关键词），可选 `scope: "memory" \| "transcripts" \| "all"`（默认 `"all"`） | 同时基于 `(mtimeMs, size)` 内存解析缓存原生检索记忆库 Markdown（无缝覆盖 1–2 字中文词与长短语），并通过只读端口检索 `state.sqlite`（`turns_fts`）跨会话历史原话；**广度综合保护**：默认单次宽进返回 Top-12 命中项的 `[path/EntityRef + 单行 summary 题要 + 命中片段 + updatedAt + 一跳交叉引用 relatedRefs]` 全景卡片 |
| `"note"` | `category`（`"user" \| "feedback" \| "project" \| "reference"`）、`slug`、`content` | 校验长度上限（如 ≤ 2,000 字）后，以独占新建模式写入 `memory/inbox/YYYY-MM-DD-<slug>.md`；**不可覆盖既有 `topics/` 或 `MEMORY.md`** |

---

## 5. 手动 `Dream` 巩固流程（降维为系统 `Thread`，废除第三执行物种）

### 5.1 输入脱水与真实纠偏摩擦注入（零独立锁、零临时运行后门）

手动触发 `dream` 时，不再维护独立的 `DreamRunner` 微运行时、`dream.lock`、`state.json` 或 `ledger.jsonl`，而是由内核直接用纯函数组装自 `state.sqlite` 上次巩固水位以来的两路高信噪比增量简报，并派生一条标准**系统巩固 `Thread`**（挂载记忆整理写权限 + 标准 `recall`）在统一的 `AgentCell` 上执行：
1. **脱水对话与结案归档**：通过 `analyzeTurn` 提取新增轮次的 **用户原话 + 轮内转向指令（`SteerTurnPart`）+ 终态回答 + 机械工具路标**（按需经 `recall("turn:...")` / `recall("archive:...")` 精读），辅以 `inbox/*.md` 与新增 `board/archive/` 摘要；
2. **真实人类纠偏摩擦（`state.sqlite` `friction_events`）**：一并注入该周期内的人类干预信号（`coalesce`、`preempt_step`、`rewind`、外部或手工覆写 `BOARD.md`、驳回子线程/草稿/审批），驱动记忆结构随真实负反馈演化。

### 5.2 受控写回、快照回滚与统一记账

1. **Snapshot（前置纯文本快照）**：启动系统巩固 `Thread` 前，将当前 `MEMORY.md`、`user.md`、`topics/` 与 `inbox/` 完整备份至 `.dream/snapshots/<timestamp>/`；若该线程失败或被取消，自动一键还原快照。
2. **Audit, Adjudicate & Consolidate（审计纠偏、隐式级联失效裁决与编织）**：
   - 修正旧 `topics/*.md` 中被推翻的推断、合并重复条目、保留用户原创概念原词；
   - **隐式级联失效裁决（Cascading State Adjudication）**：当客观环境或架构前提变更时，主动更新或移除依赖旧前提的下游派生假设；
   - **交互克制边界沉淀（Post-Rejection Restraint）**：根据纠偏与回退记录提炼明确的不打扰/不硬套边界；锚定绝对日期（`YYYY-MM-DD`），移除已吸收的 `inbox/*.md` 便签。
3. **Neutral Index Gate & Unified Ledger（中性目录硬校验与统一账本）**：
   - 代码层硬校验 `MEMORY.md` ≤ 200 行 / ≤ 16 KB 纯中性路由目录及 `topics/*.md` frontmatter 合法性；
   - 完整巩固推理与工具调用原样保留在标准 `threads/<dreamThreadId>/turns.jsonl` 中，Token 消耗自动经 `JournalCommitSink` 记入统一 `usage_ledger`，巩固水位原子推进至 `state.sqlite`。

---

## 6. 提示词规格与演进约束

### 6.1 单一完整提示词规格（废除 `# Following` 拆分）

1. **`prompts/personal-agent.md`（常驻根线程单一 `developerPrompt`，取代已删除的 `prompts/literature-reader.md` 与 `# Following` 分节）**：
   - **交互姿态**：松弛、自然承接，不把开放式交流当待结案工单；短问短答，值得深挖的议题越过首个浅层结论顺着内在张力与隐含后果继续推进；省去「其实是」「恰恰说明」等解释词与套话；多轮推进时已确立前提直接承接不复述。
   - **工具、状态核验与记忆引导**：话题涉及既有讨论脉络、个人偏好或持续项目时，先通过 `memory` 查阅专题页或宽进检索历史原话；涉及一手材料时先核实原文再立论，跨源重活拆给隔离 `subagent`；当提问隐含的前提与最新白板/记忆事实明显过期冲突时，先平实点出状态变化再展开分析；仅在用户明确嘱咐或形成关键纠偏判断时记录 `memory.note`。
2. **初始化种子专题 `memory/topics/reading-craft.md`**：
   - 完整承接原 `literature-reader.md` 中的查证闭环、人物当时认知边界分析法、反心理学术语套话清单与平实白描标尺；并在接入近存计算（Slice 6）后明确「用脚本做跨章穷举定位与定量核验，用连续行段顺读理解潜台词，严禁拿关键词 `grep` 替代细读」的分工准则。

### 6.2 演进实施顺序

完整垂直切片演进路线（Slices 1 → 9）统一归口于总体架构文档 [daemon-architecture-design.md](./daemon-architecture-design.md) 第 7 节与 [implementation-plan.md](./implementation-plan.md)。
- 长期演进边界约束（基于 2026 全文实证锁定）：**严禁引入让模型靠启发式自打分自动批量生成冗长程序性 Skill 的机制**（实证在强模型上零净收益且污染上下文）；方法论沉淀坚持走人类可审阅的精炼客观标尺页（`topics/*.md` `kind: "rubric"`），未来若扩展 `State KG` 或 `Skill Bank`，仅限于经显式验证的确定性工作流模板与时序有效性断言索引。

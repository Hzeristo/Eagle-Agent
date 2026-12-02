# Personal Agent 四层记忆、`BOARD.md` 边界与 `Dream` 巩固规范

状态：Architecture Locked（Schema v5.0）  
关联文档：[daemon-architecture-design.md](./daemon-architecture-design.md)（总体架构与线程权限边界）、[context-folding-design.md](./context-folding-design.md)（`180k` 冷热折叠）  
立项实证参考（冷归档，常规编码无需读取）：[reference/agent-memory-reference.md](./reference/agent-memory-reference.md)

---

## 1. 四项核心边界

1. **实时热路径严格只追加 `inbox/`（Read-Rich, Append-Only Inbox）**  
   对话过程中的 `memory` 工具以查阅（`index` / `read` / `search`）为主，写入仅允许向 `memory/inbox/` 新建原子便签（`note`），**严禁在实时对话中覆写或删除 `MEMORY.md`、`user.md` 或 `topics/*.md`**。去重、冲突消解与索引重排全部收归离线 `Dream` 与人工编辑。
2. **长期记忆 vs 全局工作记忆（`board/BOARD.md`）解耦**  
   `memory/` 承载跨周月的持久认知、个人偏好与专题方法论；当前在研局势与多席位协同交由 `board/BOARD.md`（≤ 120 行 / ≤ 8 KB，`##` 小节级三路自动合并）承担，结案归档（`board/archive/`）与人类纠偏记录（`friction_events`）作为 `Dream` 输入。
3. **常驻根线程共享 vs 隔离 Subagent 画像隔离 + 客观标尺投影（`rubricRefs`）**  
   常驻根 `Thread`（`mountPersonalMemory: true`）默认共享 `memory/`；隔离 Subagent `Thread`（默认 `mountPersonalMemory: false`）**无权访问 `MEMORY.md`、`user.md` 或 `memory.search`**，仅可通过 `subagent(spawn)` 的 `rubricRefs` 显式授权只读调阅 `kind: "rubric"` 的客观方法论页（如 `topics/reading-craft.md`）。
4. **离线巩固默认手动触发（`MAS_CHAT_AUTO_DREAM=manual`）**  
   配置预留 `manual | auto | off`，初期由用户显式触发并审阅巩固成色与账单。

---

## 2. 受管记忆目录契约与认识论保真规范

### 2.1 沙箱目录布局（`<MAS_CHAT_DATA_DIR>/memory/`）

100% 纯 UTF-8 Markdown 落盘（零 SQLite / 零向量库二进制污染，由 `(mtimeMs, size)` 内存解析缓存加速）：

```text
.chat-runtime-v2/memory/
├── MEMORY.md                        # [Layer 4] 顶层中性导航索引（硬校验 ≤ 200 行且 ≤ 16 KB）
├── user.md                          # [Layer 3] 稳定的个人背景、审美偏好与长期协作约定
├── topics/                          # [Layer 3] 单层扁平专题与标尺页（支持 [[topics/xxx]] 交叉引用）
│   └── reading-craft.md             #   内置共读与文本细读标尺种子（kind: "rubric"）
├── inbox/                           # [Layer 2] 实时对话追加的原子便签（YYYY-MM-DD-<slug>.md）
└── .dream/
    └── snapshots/<iso-timestamp>/   # Dream 写回前的纯文本完整备份
```

**沙箱路径不变量**：所有路径须经 `path.resolve` + `fs.realpath` 校验位于 `<MAS_CHAT_DATA_DIR>/memory/` 内部单层结构（拦截 `..`、符号链接逃逸、嵌套子目录、`.dream/` 内部文件与非 `.md` 后缀）。

### 2.2 四层职责与写作红线

1. **Layer 1（不可变事实真源）**：`threads/<threadId>/turns.jsonl`、`state.sqlite`（`turns_fts`）与 `web-documents/`（`SnapshotStore`）。
2. **Layer 2（`inbox/*.md` 原子便签）**：轻量 YAML frontmatter（`createdAt`、`category: "user" | "feedback" | "project" | "reference"`、`sourceSessionId`、`sourceTurnId`）+ 简明判断或纠偏记录。
3. **Layer 3（`user.md` 与 `topics/*.md` 单层扁平专题页）**：
   - 头部仅维护 `kind: "topic" | "rubric"`、单行 `summary`（≤ 120 字）与 `updatedAt`；**严禁在 `MEMORY.md` 与 `topics/*.md` 之间增设多层递归摘要，严禁强套僵化 JSON/四元组表单**；
   - **认识论四要素**：① 保留用户原创概念原词（禁同义近似改写）；② 记录成立条件与明确排斥的误读反例/克制边界；③ **当前有效态单一权威性**（已被推翻或级联失效的旧状态必须移除或归入演进尾注，严禁新旧并列）；④ 指向可复核 `doc:` / `turn:` 引用坐标。
4. **Layer 4（`MEMORY.md` 纯中性一跳路由 —— 防跨模显著性劫持）**：
   - 硬校验 **≤ 200 行 / ≤ 16 KB**；
   - **严禁直接断言具体个人喜好结论、敏感细节或口癖**，仅写「有哪些专题页、覆盖范围与何时查阅」，防止异构模型在无关中性话题上硬套个人设定或被敏感片段劫持注意力。

---

## 3. 前缀缓存协同与 `memory` 工具契约

### 3.1 单帧冻结与换帧刷新
- **单上下文帧内逐字节锁定**：帧首轮将 `prompts/personal-agent.md + MEMORY.md + 最多 15 行未归并 inbox 标题 + BOARD.md` 锁入 `frozenInstructions`，帧存续期间（含触发 `180k` 冷折叠时）顶层 `instructions` 逐字节不变；帧内白板变更经输入尾部 `<board_delta>` 注入。
- **自然换帧刷新**：静默过期（Idle > 2h 且白板/记忆已变）、正文硬顶（`> 240k` 字符）或显式 `Submit({ rollover: true })` 时前移 `contextStartTurnId`，加载最新磁盘 `MEMORY.md` 与 `BOARD.md` 刷新 `frozenInstructions`（零旧帧摘要垫片，旧帧原话按需 `recall`）。

### 3.2 `@mas-chat/memory` 模块边界与工具动作
`@mas-chat/memory` 仅依赖 Node 标准库与 `@mas-chat/protocol`（零 SDK、零 SQLite、零构造期 `onXxx` 回调），向常驻根线程暴露 `memory` 工具（4 个 `action`）：

| `action` | 参数 | 行为契约 |
| --- | --- | --- |
| `"index"` | 无 | 返回 `MEMORY.md` 状态、`user.md`、`topics/*.md`（含 `kind`、单行 `summary`、小节标题、行数、`updatedAt`）及 `inbox/` 列表 |
| `"read"` | `path`，可选 `start_line` / `end_line` | 精读指定记忆或标尺 Markdown 行区间 |
| `"search"` | `queries`（1～8 词），可选 `scope: "memory" \| "transcripts" \| "all"` | 基于内存解析缓存检索 Markdown 并经只读端口联合检索 `turns_fts`，默认宽进返回 Top-12 全景卡片（含单行 `summary`、命中片段与一跳 `relatedRefs`） |
| `"note"` | `category`、`slug`、`content`（≤ 2,000 字） | 独占新建 `memory/inbox/YYYY-MM-DD-<slug>.md`（`append_only`） |

---

## 4. 系统 `Thread` 形态 `Dream` 巩固流程（Slice 7 闭环规范）

触发 `dream` 时不设独立执行物种或额外锁文件，由内核组装自上次巩固水位以来的两路增量简报，派生一条标准**系统巩固 `Thread`** 在 `AgentCell` 上执行：
1. **输入简报**：① 经 `analyzeTurn` 提取新增轮次的 **用户原话 + `SteerTurnPart` + 终态回答 + 机械工具路标**（按需 `recall` 精读）及 `inbox/*.md`、`board/archive/`；② `state.sqlite` 中未消费的人类纠偏 `friction_events`（`coalesce / preempt_step / rewind / board_user_override / disposition_rejected`）。
2. **前置快照与原子回滚**：启动前备份全量记忆文本至 `.dream/snapshots/<timestamp>/`；若巩固线程失败或取消，一键还原快照。
3. **级联失效裁决与门禁写回**：执行冲突消解、**隐式级联失效审计**（前提变更时同步清理受牵连的下游旧判断）、相对时间转绝对日期（`YYYY-MM-DD`）与克制边界沉淀，经 `DaemonKernel` 受管方法通过 `MEMORY.md` 中性门禁与 `topics/*.md` frontmatter 校验后写盘并清理已吸收便签，轨迹与消耗自动记入标准 `threads/` 与 `usage_ledger`。
4. **演进红线**：严禁引入启发式自打分自动批量生成程序性 Skill 的机制；方法论沉淀严格走人类可审阅的精炼 `kind: "rubric"` 专题页。

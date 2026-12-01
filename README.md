# From Personal Agent to Super Agent

这是一个面向本地桌面的实验性 Agent 系统项目，围绕非软件开发场景下的长文细读、多源资料核查、长期课题推演与日常事务跟进，探索如何从单轮被动问答演进到支持跨时间任务接续与持续演化（Self-Evolving / Lifelong Learning）的本地个人智能体架构。

项目直接基于 OpenAI **Responses API** 与 Google Gemini **Interactions API** 官方 SDK 构建，以 `effect`（`Effect 4`）作为服务端微内核标准库，不引入第三方通用 Agent 框架，也不开放自动扫描或修改本地代码仓库的宿主机裸 Shell。

---

## 动机

1. **本地状态与跨模型协作**  
   OpenAI Dots、Meta Muse、xAI Grok Bot、Claude Duet 等常驻个人助手在云端专属容器内提供了完整的后台任务与连接器体验，但对话、长期记忆和运行环境也随之绑定在单一厂商平台内，不同模型之间无法共用课题上下文（服务调整或停服时状态也难以延续，如早期的 New Computer Dot）。将原始日志、长期记忆、工作白板与网页快照以纯文本保存在本地后，不同厂商的模型可以读写同一份目录，需要时也能把一方的结论交给另一方独立复核。

2. **非代码场景的上下文与权限**  
   软件开发场景有本地源文件、编译器和测试充当客观基准，Coding Agent 用 `/compact` 有损摘要覆盖旧对话影响有限，也默认需要开放宿主机 `bash`。但在阅读、资料核查与概念推演中没有外部代码文件兜底，摘要覆盖容易丢掉原话里的限定条件、措辞细节与出处行号；同时，频繁抓取外部网页与文档时也不宜直接敞开本机交互式 Shell。

3. **跨时间任务接续**  
   仅靠人工发一句跑一轮，系统仍只是被动问答窗口。在不依赖云端托管全家桶、也不放开本机全局权限的前提下，要让本地系统跟进跨小时或跨天的事务，需要补齐基于未决工具调用的零内存冷挂起与恢复（`ToolOutcome.Deferred` / `ResolveCall` + `thread_watches` 跨重启汇合边）、受限计算沙盒、行动草稿箱（`Action Outbox`）与带外审批，把人工介入点集中到草稿审阅与关键确认上。

4. **持续演化与终身学习**  
   长期陪伴具体个人工作的 Agent，如果只靠向量库堆叠片段，或在运行中无约束地自动生成大量流程脚本，久而久之容易混入过期前提与冗余规则。不微调权重时的长期学习依赖两样材料：未经摘要压缩破坏的原始交互记录（含原生工具引用血缘 `entity_edges`），以及协作过程中的真实人类修正信号（`friction_events`：中途打断重写、回拨历史轮次 `rewind`、手动修改工作白板、驳回子任务或行动草稿）。本项目以此为基础，试验记忆修剪、过期结论级联清理、评判标尺沉淀与常用工作流的逐步收敛。

---

## 核心设计

### 原生协议与跨模型复核

常见多模型工具先用一层通用消息格式抹平接口差异，再通过全局 `SOUL.md` 设定固定人格，或让多个实例在群聊中直接互评。这会丢掉各家原生的推理状态结构，也容易掩盖基座模型原有的推理差异。

- **原生结构落盘与重放**：分别对接 OpenAI Responses 与 Gemini Interactions 官方 SDK，保存并重放加密推理内容（`encrypted_content`）、阶段标记（`commentary` / `final_answer`）与原生 `Step` 签名；提示词不设角色扮演设定，开放议题顺着逻辑链条自然展开，不提前收束为待办清单。
- **共享白板与异构洁净室复核**：不提供常驻主对话间点对点私聊工具。跨主对话状态同步通过人类可见、支持按 Markdown 小节三路合并的 `BOARD.md`（带 `[verified]` / `[hypothesis]` / `[disputed]` 标记）完成；跨模型独立盲审直接通过派生不挂载个人记忆、仅传入问题与一手证据引用（`doc:*` / `artifact:*`）的跨供应商异构 Subagent 执行串完成，拥有独立单供应商 `turns.jsonl`，不污染其他常驻席位的主对话历史。

### 上下文折叠与引用召回

为在保留历史原话的前提下控制长对话成本与窗口体积，系统将对话历史、顶层指令与外部长文本分开处理：

- **`180k` 单调机械冷折叠**：上下文达到 `180k` 字符阈值后，保留历史轮次的用户提问、轮中 `<steer_update>` 修正指令与最终回答原文，仅将旧轮次的中间推理和工具往返零模型开销地替换为确定性坐标存根（`<folded_tool_trace>`，零旁路摘要模型调用、零事后改写日志）；需要核对旧工具细节时直接按坐标 `recall` 本地快照与原始轮次。
- **前缀冻结与 `Inline & Spill`**：单个上下文帧（由 `contextStartTurnId` 界定）内顶层系统指令保持逐字节不变，以维持 95% 前缀缓存命中；白板变更与实时子任务运行态按需作为增量块（`<board_delta>`、`<live_state>`，无活跃后台子执行串时 0 字节零注入）追加在输入尾部。网页快照（`read_web` / `baka_tsuki`）、子执行串结论与沙盒产物默认内联不超过 `2,400` 字符摘要，其余内容通过 `EntityRef`（如 `doc:id#L10-L80`、`artifact:`、`thread:`）按需分段读取。

### 前后台隔离与统一 `Thread` 执行串挂起

> **术语说明**：本项目中的 `Thread` 指**一条 Agent 会话与执行串**（对应独立持久化的 `threads/<threadId>/turns.jsonl`），而非操作系统多线程；运行期仅在活跃轮次按需挂载单进程事件循环上的轻量 `Effect Fiber`，空闲与挂起期占 `0` 个 Fiber 与 `0` 个内存队列。

主对话连续执行大量工具步会迅速挤占窗口；而如果把用户画像与个人偏好一并传给子任务，子模型在检索核验时容易迎合既有倾向。

- **个人画像隔离与算力分层**：前台常驻根 `Thread`（默认单轮上限 6 步工具）挂载个人记忆与工作白板，负责讨论与统筹；通过 `subagent` 工具派生的隔离 Subagent `Thread`（默认单轮上限 24 步，默认继承父执行串同级强模型，亦支持指定异构强模型）默认不挂载 `MEMORY.md`、`user.md` 与普通专题记忆（`mountPersonalMemory: false`），仅按 `rubricRefs` 只读加载指定的方法论文档（如 `topics/reading-craft.md`）及运行期自产引用（`runMintedRefs`）。确定性枚举交由计算沙盒脚本处理，高并发浅层初筛通过沙盒脚本内的无状态单步 `llm_map`（如 `gemini-4-hydrogen`）完成。
- **代数挂起恢复与状态面**：常驻主对话与 Subagent 共用同一套 `AgentCell` 状态机与 5 类 `ThreadCommand` 命令契约（CQRS `202 Accepted`），不区分一次性后台任务与多轮会话，也不靠正则匹配输出文本判断阻塞。调用 `ask_parent`、`await_threads` 或敏感操作审批返回 `ToolOutcome.Deferred` 时，内核在 `inflight.json` 落盘未决工具调用 `callId` 后关闭当前 `Scope` 释放内存与网络连接；收到回复、目标子执行串状态流（`SubscriptionRef`：`All` / `Quorum` / `FirstSuspended`）满足条件或审批落定后，经 `ResolveCall` 将结果回填至对应 `callId` 原地续跑。运行期同时暴露等待通道（`wchan`）与单调有效步进计数（`retired`），支持人工将对话头指针回退至指定历史轮次（`rewind`）或通过 `Submit({ rollover: true })` 显式换帧。

### 记忆整理与流程演化

围绕可读文本文件与显式修改记录，系统将长期演化拆为三部分：

- **目录型 `MEMORY.md` 与便签追加**：顶层常驻加载的 `memory/MEMORY.md`（≤ 200 行 / ≤ 16 KB）只记录专题目录与查阅范围，不直接写入具体个人偏好结论，减少模型在无关问题上强行套用设定的情况；对话过程中仅向 `memory/inbox/` 追加短便签，不在回复路径中直接改写专题文件。`memory/` 保持 100% 纯 Markdown（基于 `(mtimeMs, size)` 内存解析缓存，零二级 SQLite 库）。
- **离线 `Dream` 整理**：离线整理将作为标准系统 `Thread` 运行，结合新增对话原文、引用边与内核记录的人类纠偏摩擦（`friction_events`：单步抢占重写、历史回拨 `rewind`、手动覆写 `BOARD.md`、驳回子任务或草稿），执行隐式级联失效裁决、清理过期派生结论，并将可复用的评判标准整理至 `topics/*.md`（`kind: "rubric"`）。
- **工作流修订与提醒收敛**：常规事务定义为 `.chat-runtime-v2/workflows/*.md`。用户在对话中调整做事方式时，模型可向草稿箱提交工作流 Diff 提案（加载前静态检查所需权限与预算上限），确认后生效；主动提醒的冷却窗口与推送门槛随历史采纳或忽略反馈调整。

### 沙盒、草稿箱与权限边界

- **本地计算沙盒与行动草稿箱**：外部信息源变化先做零 Token 水位比对，再在禁外网沙盒（Node.js 24 `node --permission` 与系统隔离 Python，仅通过只读桥调用宿主查询工具及受配额单步 `llm_map`）内完成计算整理，将可逆草案与 Diff 存入 `Action Outbox`。涉及外部副作用的 `approval_required` 操作禁止在沙盒脚本内调用，只能在顶层发起并挂起审批单，经 Web 或系统原生鉴权（如 macOS Touch ID）确认后以固定无 Shell 参数执行；本地检索与文本提取优先调用系统自带组件（如 Spotlight、Vision OCR）。
- **内核类型约束与模型接口分离**：服务端微内核基于 `Effect<A, E, R>` 将权限、时钟与可观测性编码为编译期环境与正交 `Layer`，由单一 `Effect.Schema` 派生参数校验、JSON Schema 与 `.d.ts` / `.pyi` 类型桩；面向模型暴露的接口保持为普通 TypeScript / Python 异步函数与简明 JSON 参数。

---

## 相关方案对比

以下将本项目的设计取舍与四类代表性方案对照：**闭源常驻 Personal Agent**（OpenAI Dots、Meta Muse、xAI Grok Bot、Claude Duet）、**闭源 Coding Agent**（Claude Code、Codex、Cursor），以及开源社区的 **OpenClaw**（基于 `pi-coding-agent` / `pi-ai`）与 **Hermes Agent**（Nous Research）：

| 维度 | 闭源常驻 Personal Agent（Dots / Muse / Grok Bot / Duet） | 闭源 Coding Agent（Claude Code / Codex / Cursor） | OpenClaw（开源 `pi-ai` + 多渠道网关） | Hermes Agent（开源自演进 Agent） | 本项目 |
| :--- | :--- | :--- | :--- | :--- | :--- |
| **状态位置与模型关系** | 状态与记忆托管在各家云端专属容器，绑定单一厂商模型；跨厂商无法共享同一工作面 | 状态依托本地代码仓，推理层绑定单一模型栈（或统一网关），无跨模型共享白板与盲审设计 | 本地运行，经 `pi-ai` 转换为通用消息格式并注入全局 `SOUL.md`，不保留加密推理与原生步签名 | 本地运行，以 `chat_completions` 形态转译接口，由 `.hermes/SOUL.md` 统一设定人格 | 纯文本日志、记忆与白板保存在本地；直连 OpenAI / Gemini 官方 SDK 保留原生推理结构与签名；不设 `SOUL.md`，经 `BOARD.md` 与异构洁净室 Subagent 协作 |
| **长上下文处理** | 依托超大窗口（如 Muse Spark 1M 混合注意力）或云端后台隐式裁剪，压缩边界不对外公开 | 有磁盘源文件与 `git diff` 兜底，普遍采用会话内有损 `/compact` 摘要覆盖旧轮次 | 沿用 `pi-coding-agent` 的会话内 `compact()` 摘要，在无代码兜底场景易丢失限定条件与原词 | 窗口超限时截断或压缩历史，早期细节与引文行号随之丢失 | 超过 `180k` 字符触发零模型开销单调机械冷折叠：保留用户提问、轮中 `<steer_update>` 与最终回答原文，仅折叠旧轮中间推理与工具输出；单帧固定顶层指令维持缓存命中 |
| **后台任务与前后台分工** | 云端 7×24 容器运行后台例程与角色分身（免本地运维），调度层闭源，不便直连本机未上云环境 | 具备成熟的轮中 `steer`、后台命令与 Subagent，子任务多为单次委派且默认共享项目配置 | 支持 `steer` / `followup` 队列与多 IM 转发，无上游 API 后台流游标续传与条件汇合门 | 支持 `/steer`、`/bg` 与 Cron，无上游流游标续传，子任务未隔离个人画像权限 | 支持 OpenAI `starting_after` / Gemini `event_id` 后台流游标续传与休眠重连；主对话与 Subagent 共用统一 `AgentCell`，Subagent 默认隔离个人记忆，基于 `ToolOutcome.Deferred` 与 `SubscriptionRef` 挂起和唤醒 |
| **长期记忆与演化机制** | 云端维护结构化或角色隔离记忆（如 Grok Bot 口头管理记忆与 `Teach-a-Task` 录屏转例程），不便直接文本审阅与回滚 | Claude Code 确立受限 `MEMORY.md` 索引与 `Auto Dream` 巩固模式，主要面向单模型代码仓约定 | 纯文本笔记与会话内有损压缩混用，未引入基于修改/驳回记录的失效清理与工作流更新 | 运行中筛选记忆并自动提取程序化 `skills/`，长期运行需额外防范技能条目膨胀与旧规则残留 | `MEMORY.md` 仅存中性目录索引；离线 `Dream` 结合对话原文与人类纠偏 `friction_events` 执行级联失效清理、维护 `rubric` 文档，并通过草稿箱审批更新 `workflows/*.md` |
| **执行环境与安全边界** | 云端容器 + 带外凭据隔离（如 Muse `Sentinel` / `authd`、Duet 与 Grok 敏感操作确认窗）+ 大量现成 SaaS 连接器 | 围绕开放本机 `bash` + 命令审批构建，适合代码仓库；直接用于外部网页阅读时本机暴露面较大 | 继承 `pi-coding-agent` 默认开放宿主机 `bash` 与文件读写，接入外部消息与网页时需自行收紧权限 | 围绕本地/远程终端 Shell 与浏览器自动化构建，处理不可信网页内容时暴露面较大 | 不开放宿主机裸 Shell；采用受管数据目录、禁外网 Node/Python 计算沙盒（只读宿主桥）、本地只读连接器、`Action Outbox` 草稿箱与系统级带外审批 |

---

## 架构与目录

系统由独占持有 `state.sqlite` 内核库的本地单写者守护进程（`apps/daemon`）与不直连 SQLite 的薄客户端（`apps/web`、`apps/cli`）组成，双端客户端仅经 `127.0.0.1` HTTP 控制面与唯一 `GET /api/events` SSE 通道同时连接同一守护进程工作（Slice 5.7 正将旧 Bot/Job 双轨端点收口为统一 `Thread` 契约，详规见 [implementation-plan.md](docs/implementation-plan.md)）：

```text
apps/
  daemon/              127.0.0.1 单写者守护进程（独占 state.sqlite 租约、CQRS 控制面、PubSub SSE、休眠唤醒恢复）
  web/                 同源回环网关与纯 TypeScript 三栏桌面工作台（不直连 SQLite，单源 WorkbenchStore 投影）
  cli/                 薄命令行客户端（不直连 SQLite，经 HTTP/SSE 调用守护进程）
packages/
  protocol/            Layer 0 纯协议核心（ADT 状态代数、TurnStateMachine & TurnChannel、Effect.Schema 契约、EntityRef、冷折叠与 SDK 桩编译器）
  config/              Layer 0 双供应商环境配置、守护进程护栏与提示词加载
  loopback/            Layer 1 127.0.0.1 零信任回环校验（Host / Origin / Bearer Token）、守护进程发现与背压流代理
  web-tools/           Layer 1 抗 SSRF 网页与 Baka-Tsuki 阅读器及本地快照仓（SnapshotStore）
  memory/              Layer 1 纯 Markdown 四层记忆沙箱（mtimeMs/size 内存缓存）与 BOARD.md 小节级三路合并
  storage/             Layer 1 单写者 state.sqlite 内核仓储（node:sqlite WAL + FTS5）、单轮单行 turns.jsonl 与里程碑 inflight.json
  runtime-openai/      Layer 2 官方 openai SDK 运行时（Responses store:false、WebSocket 热连接池、starting_after 恢复）
  runtime-gemini/      Layer 2 官方 @google/genai SDK 运行时（Interactions 后台流、Keep-Alive 复用、event_id 恢复）
  backends/            Layer 3 纯双供应商传输实例工厂注册表（SessionBinding -> ProviderAdapter）
  daemon-core/         Layer 4 统一 Thread 微内核（AgentCell、按需 FiberMap、SubscriptionRef 汇合、ThreadMountPolicy 工具中台、链式 recall 与可观测性 Layer）
prompts/
  personal-agent.md    常驻根执行串系统提示词
  subagent.md          隔离 Subagent 执行提示词（Slice 5.7 替代历史 worker-executor.md）
  topics/              内置方法论文档种子（如 reading-craft.md）
docs/                  总体架构、闭合事件契约、v5.0 演进、记忆设计、上下文折叠、全景图与决策记录（ADR）
```

**运行与构建细节**：
- 运行环境基于 **Node.js 24**、**TypeScript 7（`tsc`）** 与 **`effect`（`Effect 4`）**，支持 macOS、Linux 与 Windows；
- 命令裁决、水平触发状态汇合、`BOARD.md` 三路合并、折叠水位计算、参数校验与重复调用熔断均在守护进程内通过单写者 `state.sqlite`（`WAL`）与内存直接处理；
- 流式增量在内存中归约，仅在 5 个恢复里程碑写入 `inflight.json`，单轮结束后向 `turns.jsonl` 追加一行记录、同事务派生账单/全文索引/引用边并清理临时文件；
- 包分层依赖方向（`Layer 0 → Layer 5`）、厂商 SDK 隔离、薄客户端内核隔离与函数式反胶水约束由 [`packages/protocol/src/architecture-dag.test.ts`](packages/protocol/src/architecture-dag.test.ts) 在测试期通过 AST 扫描锁死。

---

## 快速开始

### 安装

要求 **Node.js >= 24** 与 **pnpm**（仓库锁定 `pnpm@10.32.1`）。

```sh
node --version
pnpm install --frozen-lockfile
```

### 配置

首次使用时从 `.env.example` 复制配置文件，按需填入 `OPENAI_API_KEY` 或 `GEMINI_API_KEY`（不设默认供应商，仅在使用对应模型时检查密钥，只配一家即可运行）：

macOS / Linux（Bash 或 zsh）：

```bash
if [ ! -e .env ]; then
  cp .env.example .env
fi
```

Windows（PowerShell 7）：

```powershell
if (-not (Test-Path .env)) {
  Copy-Item .env.example .env
}
```

最小 `.env` 示例（完整参数见 [`.env.example`](.env.example)）：

```dotenv
OPENAI_API_KEY=填写你的_OpenAI_密钥
OPENAI_MODEL=gpt-6-astra

GEMINI_API_KEY=填写你的_Gemini_密钥
GEMINI_MODEL=gemini-4-argon
```

### Web 控制台

```sh
pnpm web
# 默认监听 http://127.0.0.1:8787（自动发现或拉起后台单写者守护进程 127.0.0.1:4319）
```

### CLI

> 注：Slice 5.7 正将旧版 `bot / say / review / job` 子命令统一收口至 `thread` 命令族（含 CQRS 提交、轮中介入、跨供应商异构 Subagent 委派与人工 `rewind`）；可通过 `--help` 查看当前生效子命令。

```sh
pnpm run build
pnpm run cli --help

# 配置、守护进程状态、共享白板与记忆检索
pnpm run cli config
pnpm run cli daemon status
pnpm run cli board show
pnpm run cli memory search "记忆清理"
```

### 构建与测试

单测、集成测试与属性测试使用合成流数据、虚拟时钟与本地模拟服务，不读取 API Key，也不发起外网请求：

```sh
pnpm run typecheck
pnpm test
```

---

## 文档

- [系统总体架构规范](docs/daemon-architecture-design.md)
- [全 Agent 事件驱动架构规范](docs/agent-event-architecture.md)
- [Schema v5.0 演进规范](docs/personal-agent-v5-design.md)
- [架构边界与状态数据流图](docs/architecture-diagrams.md)
- [四层个人记忆与 `BOARD.md` 设计](docs/agent-memory-design.md) · [开源路线与记忆架构参考](docs/agent-memory-reference.md)
- [`180k` 跨轮上下文折叠设计](docs/context-folding-design.md)
- [实施计划与破坏性清理清单](docs/implementation-plan.md) · [技术路线决策记录（ADR）](docs/technical-route.md)

---

## Roadmap

- [x] OpenAI Responses 与 Gemini Interactions 原生流式运行时、后台游标续传与长连接池（WebSocket / Keep-Alive）
- [x] 8 状态单轮状态机、运行中途介入（Gear 1–4）与 `180k` 保留原话冷热折叠
- [x] 抗 SSRF 本地网页与 Baka-Tsuki 快照阅读器（`@mas-chat/web-tools`）及 `EntityRef` 引用记录
- [x] 纯文本四层个人记忆、`friction_events` 纠偏记录与 `BOARD.md` 小节级三路合并
- [x] `127.0.0.1` 单写者守护进程（`state.sqlite` WAL）、薄 CLI 与 TypeScript 三栏桌面控制台
- [x] TypeScript 7 原生并行编译链、`Effect.Schema` 单一真源契约与 AST 架构边界门禁（Gates 1–6）
- [ ] **Slice 5.7**：闭合事件代数（`5 命令 × SubscriptionRef × 4 事件`）、统一 `Thread` 执行串、纯函数 `TurnChannel`、`Schedule/TestClock`、零回调可观测性 `Layer`、AST Gates 7–9 与属性测试（PBT）
- [ ] **Slice 6**：`@mas-chat/sandbox-compute` 禁外网本地计算沙盒（Node.js Permission Model / 隔离 Python）、只读宿主 SDK 桥与无状态单步 `llm_map`
- [ ] **Slice 7**：`thread_watches` 跨重启汇合冷恢复、基于标准系统 `Thread` 的 `Dream` 记忆巩固闭环与休眠感知日程（`WakeClock`）
- [ ] **Slice 8**：行动草稿箱（`Action Outbox`）、第四档敏感操作带外审批（`ApprovalGate`）与本地只读资料库连接器（`vault:`）
- [ ] **Slice 9**：工作流引擎（`workflows/*.md` Selective 静态权限预算预检 ⊕ 动态执行）与三级降噪主动服务

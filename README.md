# From Personal Agent to Super Agent

这是一个面向本地桌面的个人智能体（Personal Super Agent）系统项目，围绕非软件开发场景下的长文细读、多源资料核查、长期课题推演与日常事务跟进，探索如何为自备 API Key（BYOK）的高阶个人用户构建兼顾本地数据主权、多模型原生推理保真、跨时间任务接续与持续在线演化的运行时架构。

项目直接基于 OpenAI **Responses API** 与 Google Gemini **Interactions API** 官方 SDK 构建，以 Node.js 24 原生同步 `node:sqlite`（`DatabaseSync` WAL）与 `effect`（`Effect 4`）构成单写者守护进程微内核（规划配合 Tauri v2 轻量原生桌面薄壳交付），不引入第三方通用 Agent 框架，也不向模型开放自动扫描或篡改本地代码仓库的宿主机裸 Shell。

---

## 动机

1. **本地状态主权与跨模型协作**  
   主流闭源常驻个人助手在云端专属容器内提供后台任务与连接器体验，但对话、长期记忆和运行环境随之绑定在单一厂商平台内，不同模型之间无法共用同一份课题上下文。将对话结算轨迹统一保存在本地 `state.sqlite`、并将长期记忆、工作白板与网页快照以纯文本/不可变快照保存在本地受管目录后，不同厂商的模型可以共享同一工作区，需要时也能把一方的结论交给异构模型在洁净室条件下独立复核。

2. **非代码场景的上下文保真与权限边界**  
   软件开发场景有本地源文件、编译器和测试充当客观基准，Coding Agent 用 `/compact` 有损摘要覆盖旧对话影响有限，也默认需要开放宿主机 `bash`。但在阅读、资料核查与概念推演中没有外部代码文件兜底，有损摘要极易抹掉原话里的限定条件、措辞分寸与出处行号；同时，高频抓取外部不可信网页与文档时绝不宜直接敞开本机交互式 Shell。

3. **快慢引擎分治与跨时间任务接续**  
   外部大模型流式推理或沙盒计算耗时处于 `1 ~ 60 s` 量级，而本机单写者同步 SQLite WAL 短事务处于 `10 ~ 50 µs` 量级（六个数量级时间尺度差）。依托这一物理基线，系统无需维护易失的内存业务影子缓存、高频 `inflight.json` 临时文件原子重命名或双写 `.jsonl` 轨迹文件；结合禁外网受控计算沙盒、`Step` 内有界意图审批（`Approval`）以及 `Bot` 级三级差量过滤跟进，即可在不依赖云端托管全家桶的前提下支撑跨时间连续运转。

4. **持续演化与人机交互对齐**  
   长期陪伴具体个人工作的 Agent，如果只靠向量库堆叠碎片，或在运行中无约束地自动生成大量流程脚本，久而久之容易混入过期前提与冗余规则。不微调基模权重时的长期演化依赖两样材料：未经有损压缩破坏的原生交互记录（含工具引用血缘 `entity_edges`），以及协作过程中的真实人类修正信号（`friction_events`：`Steer / Preempt` 轮中纠偏、`Edit / Retry` 历史分支重发、手动覆写工作白板、驳回敏感动作审批）。本项目以此为基础，构建记忆修剪、过期结论级联清理、评判标尺沉淀与受控 `skill / workflow` 收敛机制。

---

## 核心设计

### 领域层次与无头指针对话 DAG

系统自顶向下由**共享工作区**、**常驻 `Bot` 席位**与**底层唯一执行单元 `Thread`** 组成，并在单会话内严格正交切分 `Thread · Context · Turn · Attempt · Step` 五个核心概念（详见 [`docs/core-design.md`](docs/core-design.md)）：

- **常驻 `Bot` 与 `Thread` 解耦**：每个 `Bot` 代表工作区中的一个长期常驻席位（持久化角色定位、默认模型禀赋与协作约定），名下统辖多条根 `Thread`，自身不持有独立状态机或协程；每条 `Thread` 创建即永久锁定 `provider + api + model` 与静态权限上限。
- **无 `Branch` 实体、无服务端头指针的不可变 `Turn / Attempt` DAG**：`Thread` 不持有 `currentAttemptId` 或 `headTurnId`（单纯拨动服务端头指针的 `Rewind` 动作随之消解）。每次提交显式指定所接续的已完成 `parentAttemptId`：修改提问（`Edit`）生成同父新 sibling `Turn`，同问重跑（`Retry`）生成同 `Turn` 新 sibling `Attempt`；运行期 `Attempt` 协程即完即毁，终态留下不可变结算记录。
- **按需瞬时组装的 `Context`**：`Context` 仅是纯领域函数 `ContextRecipe` 消费祖先链、冻结帧头与外部受管资产生成的单次推理瞬时输入，不作为常驻内存或数据库同步维护的实体。

### 原生协议保真与跨模型洁净室复核

- **双端原生结构无损落库与重放**：分别直连 OpenAI Responses 与 Gemini Interactions 官方 SDK，在 `state.sqlite` 中原样保存并重放加密推理内容（`encrypted_content`）、阶段标记（`commentary` / `final_answer`）与原生 `ThoughtStep` 签名；远端会话游标仅作单连接瞬态恢复优化，不绑架本地分支裁剪与折叠。
- **共享白板与异构洁净室 `Subagent`**：常驻 `Bot` 之间不设私聊或上下级派活网；跨会话状态同步通过支持 Markdown 小节级三路合并的 `BOARD.md` 完成。重度查证与跨模型独立盲审通过派生默认不挂载个人偏好记忆（`mountPersonalMemory: false`）、严格受限于显式授权引用集合（`authorizedRefs` / `rubricRefs`）的隔离 `Subagent` `Thread` 完成。

### 上下文折叠与引用召回

- **`180k` 沿祖先链单调机械冷折叠**：沿当前分支的已完成 `Attempt` 祖先链累计中间脚手架达到 `180k` 明文字符阈值后，100% 保留历史用户提问、轮中 `<steer_update>` 与终态回答原文，仅将冷区（`foldedThroughAttemptId` 及更早节点）的中间推理与工具往返零模型开销地投影为确定性坐标存根（`<folded_tool_trace>`），按需通过 `recall` 调阅本地快照与原始记录。
- **单帧前缀冻结与 `Inline & Spill`**：同一上下文帧内顶层 `frozenInstructions` 逐字节锁定以维持高前缀缓存命中率，帧内白板变更经输入尾部 `<board_delta>` 追加，自然换帧时方才刷新帧头；网页快照（`read_web` / `baka_tsuki`）、子代理交付与沙盒产物统一限制内联长度并签发便携 `EntityRef`（`doc:`、`artifact:`、`thread:`）供链式分段读取。

### 快慢引擎协同、沙盒预演与安全门禁

- **单一 `state.sqlite` 在线事务真源 + 水平触发门铃**：一切控制动作（`Submit`、`Steer`、`Preempt`、`Abort`、`ResolveGate`）均在几十微秒、零 `await` 的同步 SQLite `BEGIN IMMEDIATE` 短事务内完成状态锚点 CAS 校验与落盘，随后敲响无状态内存门铃唤醒等待方；高频流式 token delta 100% 走内存 `PubSub` 旁路广播，零数据库写放大。
- **单驾驶者控制权与谱系信号箱**：根 `Thread` 由人类唯一驾驶，`Subagent` 由父 `Thread` 驾驶（物理剔除外部写与 `Approval` 权限）；脱钩子代理完结仅写入绑定 `originAttemptId` 的不可变信号表，不抢占父会话活跃槽位，按纯 DAG 祖先差集接纳；后台持续跟进与外部推送命中后在所属 `Bot` 名下新建独立未读汇报 `Thread`。
- **禁外网沙盒预演与 `Step` 内有界 `Approval`（零带外 `Outbox`）**：复杂载荷准备、批处理与结构化预演统一在禁外网本地沙盒（`workspaces/<threadId>/` + `artifacts/<threadId>/`）内完成，文件导出走桌面原生 `Save As` 对话框；所有外部写操作与混合“不可信外部输入 + 本地私密数据”后的出站请求，100% 在当前 `Attempt → Step` 内触发有界 TTL 的 `Approval` 审批卡或系统原生生物鉴权，超时未决自动喂入确定性超时结果收尾结轮，不存在脱离 `Step` 的带外工具执行器。

### 四层纯文本记忆与流程自进化

- **目录型 `MEMORY.md` 与认识论保真**：`memory/` 目录保持 100% 纯 UTF-8 Markdown（`MEMORY.md` 仅存中性一跳专题目录，防跨模显著性劫持；`user.md` 与 `topics/*.md` 记录原词、成立边界与可复核引用坐标）。*(注：实时对话热路径仅追加 `memory/inbox/` 便签交由离线 `Dream` 合并，还是允许强模型在主循环内通过带快照回滚的受管工具同步修订习惯/准则与单 `Bot` 专属文件，当前作为待拍板分叉记录于设计文档中。)*
- **离线 `Dream` 修剪与受控 `skill / workflow` 沉淀**：`Dream` 作为标准系统 `Thread` 运行，结合新增对话与 `friction_events` 执行隐式级联失效裁决与过期规则清理；新沉淀的沙盒 `skill` 必须先通过真实样例回归校验并以暂存态（`staged`）落盘，`workflow` 发车前执行零模型调用的静态权限与预算上限检查。

---

## 相关方案对比

*(开源与官方 Agent SDK 的一手源码法医解剖详见 [`docs/runtime-survey/README.md`](docs/runtime-survey/README.md)。)*

| 维度 | 闭源常驻 Personal Agent（Dots / Muse / Grok Bot / Duet） | 闭源 Coding Agent（Claude Code / Codex / Cursor） | OpenClaw（开源 `pi-ai` + 多渠道网关） | Hermes Agent（开源自演进 Agent） | 本项目 |
| :--- | :--- | :--- | :--- | :--- | :--- |
| **状态位置与模型关系** | 状态与记忆托管在各家云端专属容器，绑定单一厂商模型；跨厂商无法共享同一工作面 | 状态依托本地代码仓，推理层绑定单一模型栈，无跨模型共享白板与盲审设计 | 本地运行，经 `pi-ai` 压扁为三元通用消息并注入 `SOUL.md`，损毁加密推理与原生步签名 | 本地运行，以 `chat_completions` 形态转译接口，由 `.hermes/SOUL.md` 统一设定人格 | 单写者 `state.sqlite` + 纯文本记忆与白板保存在本地；直连 OpenAI / Gemini 官方 SDK 无损保留原生密文与签名；经 `BOARD.md` 与无画像洁净室 `Subagent` 跨模复核 |
| **会话模型与持久协调** | 云端黑盒状态管理，分支与回滚语义不透明 | `codex-rs` 具备双令牌抢占与 SQ/EQ Actor，但 `.jsonl` + 7 个 SQLite 异步池存在跨 `await` 双写裂缝 | 控制面悬于 743 个 `globalThis` 易失单例与伪关系型 `*_json` 大列，重启即丢在途队列与子任务 | 381 属性可变上帝对象 + 自残禁用 WAL 退回 `DELETE` 模式，多进程裸连争锁 | 无头指针不可变 `Turn / Attempt` 父指针 DAG；单写者同步 `DatabaseSync` WAL 微秒级原子跃迁 + 水平触发门铃，零内存业务影子缓存、零双写撕裂 |
| **长上下文处理** | 依托超大窗口或云端后台隐式裁剪，压缩边界不公开 | 有源文件与 `git diff` 兜底，普遍采用会话内有损 `/compact` 摘要覆盖旧轮次 | 沿用 `pi-coding-agent` 有损 `CompactionEntry` 覆写前缀，击穿缓存且产生代际传话失真 | 窗口超限时有损压缩历史，早期限定条件与引文行号随之丢失 | 超过 `180k` 字符沿 `Attempt` 祖先链触发零模型开销单调机械冷折叠：保留提问、`<steer_update>` 与终态回答原文，单帧冻结顶层指令保护前缀缓存 |
| **长期记忆与演化机制** | 云端维护结构化或角色隔离记忆，不便直接纯文本审阅与快照回滚 | 受限 `MEMORY.md` 索引与巩固模式，主要面向单模型代码仓工程约定 | 纯文本笔记与会话内有损压缩混用，缺乏基于纠偏记录的级联失效清理 | 运行中自动写 `SKILL.md`（默认无守卫），长期运行易发技能膨胀与注入驻留 | `MEMORY.md` 仅存中性路由目录；离线 `Dream` 结合原文与 `friction_events` 执行隐式级联失效清理；`skill` 须过沙盒回归校验并以 `staged` 显式启用 |
| **执行环境与安全边界** | 云端容器 + 带外凭据隔离 + SaaS 连接器 | 围绕开放本机 `bash` + 命令审批构建，直接用于不可信外部网页阅读时暴露面过大 | 默认开放宿主机 `bash` 直连 29+ 不可信 IM 渠道，靠万行正则黑名单补丁防逃逸 | 默认开放本地终端 Shell 与浏览器自动化，不可信输入暴露面大 | 永不开放宿主机裸 Shell；采用系统钥匙串、禁外网 Node/Python 沙盒（只读宿主桥 + 暂存预演）、原生 `Save As` 导出与 `Step` 内污点提权 `Approval` 门禁 |

---

## 仓库目录结构

> **演进提示**：当前 `apps/` 与 `packages/` 中的存量代码仍处于 Schema v5 基线（含过渡期 `turns.jsonl` / `inflight.json` 存储层），正按 `docs/core-design.md` 定稿后的新一轮微内核契约推进收敛。

```text
apps/
  daemon/              127.0.0.1 单写者守护进程（独占 state.sqlite 租约、控制面 API、PubSub SSE）
  web/                 同源回环网关与纯 TypeScript 桌面工作台（不直连 SQLite）
  cli/                 薄命令行客户端（不直连 SQLite，经 HTTP/SSE 调用守护进程）
packages/
  protocol/            Layer 0 纯协议核心（状态与动作契约、Effect.Schema、EntityRef、冷折叠投影）
  config/              Layer 0 双供应商环境配置、守护进程护栏与提示词加载
  loopback/            Layer 1 127.0.0.1 零信任回环校验（Host / Origin / Bearer Token）与守护进程发现
  web-tools/           Layer 1 抗 SSRF 网页与 Baka-Tsuki 阅读器及本地不可变快照仓（SnapshotStore）
  memory/              Layer 1 纯 Markdown 四层记忆沙箱（mtimeMs/size 缓存）与 BOARD.md 小节级三路合并
  storage/             Layer 1 单写者 state.sqlite 内核仓储（node:sqlite DatabaseSync WAL + FTS5）
  runtime-openai/      Layer 2 官方 openai SDK 运行时（Responses store:false、WebSocket 连接复用、游标续传）
  runtime-gemini/      Layer 2 官方 @google/genai SDK 运行时（Interactions 流、Keep-Alive 复用、event_id 续传）
  backends/            Layer 3 双供应商传输实例工厂注册表（SessionBinding -> ProviderAdapter）
  daemon-core/         Layer 4 统一 Thread 微内核（编译期能力环境、工具中台、链式 recall 与可观测性 Layer）
prompts/
  personal-agent.md    常驻根会话基础系统提示词
  subagent.md          隔离 Subagent 执行提示词
  topics/              内置客观方法论标尺种子（如 reading-craft.md）
docs/                  核心设计真源、产品边界、压测基线、行业运行时源码调查与参考归档
```

---

## 快速开始

### 安装

要求 **Node.js >= 24** 与 **pnpm**（仓库锁定 `pnpm@10.32.1`）。

```sh
node --version
pnpm install --frozen-lockfile
```

### 开发期环境变量配置

桌面正式形态将通过原生钥匙串管理凭据；当前本地开发调试可从 `.env.example` 复制 `.env`，按需填入 `OPENAI_API_KEY` 或 `GEMINI_API_KEY`（不设默认供应商，只配一家即可运行）：

macOS / Linux（`bash` 或 `zsh`）：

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

### Web 工作台与 CLI

```sh
# 启动 Web 工作台（默认监听 http://127.0.0.1:8787，自动发现或拉起 127.0.0.1:4319 单写者守护进程）
pnpm web

# 构建并调用薄 CLI
pnpm run build
pnpm run cli --help
pnpm run cli config
pnpm run cli daemon status
pnpm run cli board show
pnpm run cli memory search "记忆清理"
```

### 构建与校验

单测、集成测试与属性测试使用合成流数据、虚拟时钟与本地模拟服务，不读取 API Key，也不发起外网请求：

```sh
pnpm run typecheck
pnpm test
```

---

## 设计与调研文档索引

- **核心规范（Source of Truth）**
  - [产品边界与能力需求基线](docs/product-boundary.md)（含阶段能力划分与永久安全禁区）
  - [核心领域模型与执行语义设计](docs/core-design.md)（`Thread · Context · Turn · Attempt · Step` 精准边界与快慢引擎基线）
  - [四层个人记忆、`BOARD.md` 与 `Dream` 巩固规范](docs/agent-memory-design.md)
  - [`180k` 可逆上下文折叠与前缀缓存经济学规范](docs/context-folding-design.md)
- **实测基准与外部调研**
  - SQLite WAL 六个数量级时间尺度实测基线：[macOS APFS](docs/sqlite-timescale-benchmark-macos.md) · [Windows 11 NTFS](docs/sqlite-timescale-benchmark-windows.md)
  - [御三家 Agent SDK 与开源 Personal Agent 底层实现大调查](docs/runtime-survey/README.md)
  - 冷归档外部文献参考：[开源记忆路线与消融参考](docs/reference/agent-memory-reference.md) · [DeepSeek Harness Super-agent 架构参考](docs/reference/deepseek-superagent-reference.md)

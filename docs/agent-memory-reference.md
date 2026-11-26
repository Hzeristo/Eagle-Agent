# Personal Agent 路线审视与 Claude Code 记忆架构参考

状态：Reference（架构锚点文档，指导后续 Personal Agent 演进与 Memory 子系统设计）  
日期：2026-11-26  

---

## 1. 核心定位澄清：为什么我们不是传统 ReAct Agent

在推进阅读与长期记忆能力时，必须首先区分两种截然不同的 Agent 构造范式：

1. **外部循环驱动的传统 ReAct Agent（Task-Dispatch Loop）**
   - 把大模型视为无状态的「单步动作路由器」，由外部宿主循环按 `Thought → Action → Observation → Thought` 不断催促模型拆解工单、调用工具、更新状态并汇报结案。
   - **副作用**：天然将一切开放式输入映射为「待结案任务（ticket completion）」，极易诱发过早收束（premature closure，见 `docs/prompt-objective.md`）；一旦再把记忆读写塞进实时 ReAct 循环，模型在对话中会频繁分心去做检索、打补丁、写笔记等簿记动作，破坏深度长程思考的连续性。

2. **`chatter` 的目标形态：基于原生有状态推理流的非 Coding Personal Agent**
   - **主思考发生在模型原生推理链内部**：OpenAI Responses（`gpt-6-astra`，`reasoning.effort: "max"`，`reasoning.encrypted_content` + `commentary`/`final_answer` `phase`）与 Gemini Interactions（`gemini-4-argon`，带密码学签名的原生 `thought` 与工具 `Step`）本身具备跨数千至数万推理 token 的连续推演能力。许多高密度的文学、哲学或个人议题讨论整轮无需调用任何工具，模型就应当顺着对话张力自然深挖，而非退化为工具状态机。
   - **工具只是按需启用的「查证与感知器官」**：公网检索（`web_search`）、网页与文献快照精读（`read_web` / `baka_tsuki`）以及未来的按需记忆查阅端口，只在需要核实外部材料或调取历史细节时介入，绝不接管对话主导权。
   - **重度记忆整理解耦到实时回复路径之外**：借鉴睡眠巩固（Dreaming / Sleep-Time Compute）机制，在会话间隙异步审计日志、纠偏归并、维护索引，让实时对话保持纯粹的思考密度与基模本色。

---

## 2. 为什么不基于 Hermes Agent 或 OpenClaw 改造

**Hermes Agent**（Nous Research）与 **OpenClaw**（基于 Mario Zechner 的 `pi-ai` / `pi-agent-core` / `pi-coding-agent` 栈演进的全渠道个人网关）是当前开源社区最具代表性的两套正经 Personal Agent 架构。经源码结构与协议层对标，二者均存在与本仓库核心不变量直接冲突的底层假设，**不适合作为 fork 或二次改造底座**：

| 架构维度 | OpenClaw（`pi-ai` + Gateway 路线） | Hermes Agent（Nous Research 学习演进路线） | 与 `chatter` 的底层冲突 |
| :--- | :--- | :--- | :--- |
| **多模型消息协议层** | 依赖 `pi-ai` 跨厂商抽象层，将 OpenAI、Anthropic、Gemini、本地模型统一压平为一套内部通用消息与工具模型 | Python `AIAgent`（`conversation_loop.py` + `ProviderTransport`），以 SQLite / `chat_completions` 形态消息为中心跨协议转译 | **破坏原生无损重放**：最小公分母转换会剥离或降级 OpenAI `reasoning.encrypted_content`、`phase`、托管搜索源与 Gemini 原生 `Step` 密码学签名，直接击穿双后端原生重放根基 |
| **长上下文处理机制** | 依赖 `pi-coding-agent` 的 `session.compact()` 在会话内对旧轮次做有损摘要覆写（写入 `.jsonl` compaction 节点） | 会话截断/压缩 + 写入超限时在当轮触发同步记忆合并修剪 | **直接制造「近似版本」失真**：会话内有损 compaction 会把多条件精密判断、原创概念原词与精确行号锚点退化为模糊摘要；`chatter` 坚持会话内单路径 100% 原生重放 + 显式分支树（`retry`/`edit`/`fork`） |
| **长耗时后台流与取消** | 围绕常驻多渠道 Gateway 的前台流式转发设计 | 围绕同步/线程池工具循环与后台 cron 任务设计 | **缺失 WAL 游标级断线续接与权威取消**：均不具备「先落盘后发布」的 OpenAI `background: true` + `sequence_number`（`starting_after`）及 Gemini `store: true` + 不透明 `event_id` 游标续传与服务端确认取消状态机 |
| **执行环境与安全边界** | 底层继承 `pi-coding-agent`（`bash`/宿主机读写编辑，已在 `docs/open-source-audit.md` 明确排除）并暴露多 IM 渠道与社区技能生态 | 核心围绕终端执行后端（本地 Shell、Docker、SSH、Modal、Daytona）、浏览器自动化、子代理 RPC 与程序化 `skills/` 自生成构建（且主栈为 Python） | **宿主机攻击面过大**：`chatter` 直连公网不可信网页（`read_web` / `baka_tsuki`），严禁宿主机 Shell、仓库扫描与任意文件系统读写是防止网页 Prompt Injection 逃逸的结构性安全保证 |
| **人格与基模特质** | 全局注入 `SOUL.md` 统一覆写 Agent 人格与语气 | 全局注入 `.hermes/` 下的 `SOUL.md` 固化统一身份设定 | **压制异构基模本色**：统一角色模具会抹平 `gpt-6-astra`（长程慢推演、多层概念辨析）与 `gemini-4-argon`（广度联想、结构快切）各自的原生后训练特质 |

### 可跨体系吸收的设计思想（不引入代码依赖）

排除其运行时底座，不代表否定其在个人记忆组织上的工程经验。以下三点与下文 Anthropic 技术报告高度收敛，可在 `chatter` 的受管数据目录与窄端口内独立吸收：

1. **无隐藏黑盒状态（No-Hidden-State）**：长期记忆以纯文本 Markdown 文件落盘（辅以可随时从文本重建的轻量本地检索索引），用户可直接阅读、审计、手动编辑或回滚，不把核心事实锁死在不透明向量库里。
2. **`USER` 与领域记忆职责分离**：将相对稳定的个人画像/关切母题（`USER` 维度）与随共读/探索不断演进的专题判断和事实索引（`MEMORY` / 专题档案维度）分开维护。
3. **重度整理移出实时回复热路径**：不在用户等待回答的每一轮里做繁重的记忆重写，而是放到独立的后台巩固周期中完成。

---

## 3. Anthropic 技术报告锚点：《The Components of Agent Memory》与 Claude Code 记忆架构

### 3.1 文献来源与核心定义

- **核心文献**：Anthropic Engineering 技术报告 *"The components of agent memory"*（作者：Lance Martin，发布日期：**2026-11-06**），结合 Claude Code 已落地的 `CLAUDE.md` / Auto Memory（`MEMORY.md`）与 **Auto Dream** 后台巩固机制。
- **Agent Memory 的严格边界**：指 Agent 从跨会话交互与任务经验中获取、并以**可读上下文（readable context）**形态跨独立会话保留的知识。报告显式将以下三者**排除**在 Agent Memory 定义之外：
  1. 模型参数权重更新（训练/微调）；
  2. 单一会话内部的上下文学习（in-context learning）；
  3. **会话内上下文压缩（Compaction）**——即为了塞进窗口而把同一会话较早轮次压成摘要的行为，不等于长期记忆。
- **核心认识论判断——「记忆是对未来的押注（Memory as bets on the future）」**：
  - 写入一条记忆时，Agent 并不知道未来会话会问什么，本质上是在预测哪些信息对未来的自己有价值。
  - 因此，**记忆系统最难的工程问题不是「怎么存更多」，而是「怎么修剪与遗忘（pruning）」**。囤积未经整理的原始笔记会迅速导致信噪比崩塌（Memory Rot）。

### 3.2 四层记忆栈（The 4-Layer Memory Stack）

报告将长程 Agent 的记忆体系自底向上归纳为职责严密分离的四层架构：

```text
┌─────────────────────────────────────────────────────────────────────────┐
│ Layer 4: Injected Context（常驻注入索引层，如 MEMORY.md 前 200 行/25KB） │ ◄── 每次新会话自动加载（极薄路由目录）
├─────────────────────────────────────────────────────────────────────────┤
│ Layer 3: Derived Representations / Wikis（结构化衍生表征 / 交叉链接 Wiki）│ ◄── 按需读取/检索的领域与专题知识页
├─────────────────────────────────────────────────────────────────────────┤
│ Layer 2: Memory Notes（原子记忆笔记：user / feedback / project / ref）  │ ◄── 会话中或会话后沉淀的经验与判断条目
├─────────────────────────────────────────────────────────────────────────┤
│ Layer 1: Raw Transcripts（不可变原始会话日志：append-only JSONL）        │ ◄── 完整原始交互事实底座（可检索、可回溯纠错）
└─────────────────────────────────────────────────────────────────────────┘
```

1. **Layer 1 — Raw Transcripts（原始会话日志）**
   - 底层是未经删改的完整会话日志（在 Claude Code 中为 `~/.claude/projects/.../*.jsonl`）。它不直接塞入新会话上下文，但作为离线复盘、核对原话与修正错误记忆的唯一权威证据源。

2. **Layer 2 — Memory Notes（原子记忆笔记）**
   - Agent 在工作过程中记录的短篇幅观察、结论或纠偏。Claude Code 的 Auto Memory 将自主笔记收敛为四个正交类别：
     - **`user`**：用户的背景、审美/工作偏好、知识结构与沟通习惯；
     - **`feedback`**：用户给出的显式纠正、明确排斥的做法以及经确认有效的协作方式；
     - **`project`**：正在推进的非静态上下文（目标动机、阶段性结论、进行中的主线与悬案）；
     - **`reference`**：指向外部资料或原始材料具体位置的导航指针。

3. **Layer 3 — Derived Representations / Wikis（结构化衍生表征）**
   - 在零散笔记与原始记录之上提炼出的、带交叉链接（cross-links）与清晰分类目录的 Markdown 知识 Wiki。它把碎片化的单次会话观察重组成可检索、可顺藤摸瓜精读的领域地图。

4. **Layer 4 — Always-Loaded Injected Context（常驻注入顶层索引）**
   - 每次新会话启动时唯一自动加载进上下文的极小切片。
   - **Claude Code 的 `200 行 / 25 KB` 铁律**：系统仅自动注入 `MEMORY.md` 的**前 200 行或前 25 KB（先到者为准）**。
   - **为什么必须极薄**：顶层常驻区的任何一条错误事实、过期判断或过拟合规则，都会污染此后**每一个**新会话。因此 `MEMORY.md` 绝不能当正文仓库用，只能充当**渐进式披露（Progressive Disclosure）的全知目录索引（Omniscient Index）**——告诉模型有哪些专题文件、分别记了什么，模型在需要时再通过局部读取/搜索工具按需拉取（Just-in-Time Retrieval）。

### 3.3 离线巩固机制：「Dreaming / Auto Dream」（Sleep-Time Compute）

如果只靠实时会话顺手追加笔记，记忆库很快会出现三大腐败（Memory Rot）：① 重复与矛盾判断并存；② 相对时间表述（如「昨天」「上周二」）脱离原会话后彻底失真；③ 指向已失效状态或被推翻假设的死链越积越多。

Anthropic 借鉴生物大脑睡眠期间海马体向新皮层重放巩固记忆的机制（以及 UC Berkeley、Letta 关于 *sleep-time compute* 的研究），引入了离线后台维护周期 **Dreaming（Claude Code 中落地为 Auto Dream）**：

- **触发条件（Dual-Gate Trigger）**：在 Claude Code 中采用「时间 + 活动量」双门限触发（默认距上次巩固 **≥ 24 小时** 且累计新增 **≥ 5 个会话**，也支持手动触发），运行期间对项目业务资产严格只读，仅允许修改隔离的记忆目录。
- **Auto Dream 四阶段闭环**：
  1. **Orient（定向摸底）**：遍历记忆目录结构，读取当前 `MEMORY.md` 索引，摸清既有知识版图。
  2. **Gather Signal（定向采信）**：对近期新增的 JSONL 原始日志执行受控检索（重点抓取用户的显式纠正、被推翻的假设、确立的核心判断与反复浮现的线索），避免盲目通读全部历史长日志导致注意力稀释。
  3. **Consolidate（归并、纠错与结构化）**：
     - **审计纠错（Correcting memory）**：对照原始交互事实，修正旧笔记中的错误推断（而不只是做机械文本摘要）；
     - **消解冲突与去重**：合并同类笔记，剔除已被新结论取代的旧说法；
     - **时间锚定**：将「昨天」「刚才」等相对时间统一转换为绝对日期（`YYYY-MM-DD`）；
     - **更新衍生表征**：将跨会话沉淀的认知编织进带交叉链接的专题 Wiki 文件，并将高频核心脉络向上提拔（promote）至顶层索引。
  4. **Prune & Index（修剪与索引收敛）**：果断删除不再具有未来预测价值的冗余细节，重建 `MEMORY.md` 目录，确保其严格控制在 **200 行 / 25 KB** 上限之内。

### 3.4 报告披露的关键实证数据与工程定律

1. **跨会话记忆显著提升前沿模型表现（CL-Bench 1.0 数据库基准，按每题独立新会话评测平均 reward）**
   - 无论旧模型还是最新前沿模型，接入持久化记忆目录后均取得大幅提升：
     - Claude Opus 4.7：`0.383 → 0.700`
     - Claude Sonnet 5：`0.306 → 0.610`
     - Claude Opus 5：`0.564 → 0.828`
     - Claude Opus 5.5：`0.655 → 0.838`
     - Claude Sonnet 5.5：`0.644 → 0.833`

2. **信噪比决定生死，修剪胜过囤积（Pokémon Red 长程实验）**
   - **无节制囤积组**：在约 10,000 步内写出了 **225 个文件夹、413 个记忆文件**，结果被大量过期路径假设淹没，仅获得 **1 枚徽章**。
   - **精简组织 + Dreaming 纠偏组**：全程仅维护 **9 个高信噪比文件**；在 Dreaming 阶段回看日志时精准发现并修正了关于「月见山单向跳台」的错误地图假设，最终获得 **4 枚徽章**。

3. **结构化 Wiki + 检索显著优于纯检索（Stainless 约 350,000 文件语料跨文档问答）**
   - 「Claude 维护的结构化 Wiki + 检索」达到了 **61%** 的评分标准达成率，而「仅靠实时检索」仅为 **53%**；同时前者**每个问题平均节省约 20,000 tokens**。

4. **核心提示词引导定律（Steering Law）**
   - **“Tell the model what memory is for, not rigidly how to use it.”（告诉模型记忆的用途与目标，不要死板规定每一步怎么记。）**
   - 实验表明，前沿基模已经具备相当强的显著性判断能力（salience judgment）；人为强加「只准记录失败教训」等僵化规则反而导致整体得分下降。
   - **唯一必要的显式提醒**：部分模型（如实验中的 Sonnet 4.6 离群样本）会因为懒于主动打开记忆目录而漏用历史经验；在指令中简明提醒其「遇到相关议题先查阅记忆索引并核验假设」后，其基准表现近乎翻倍。

---

## 4. 对 `chatter` 后续架构演进的直接指导

将上述结论投射回 `chatter` 的现有底座，可以看到我们已有的基础设施与这套四层架构天然咬合，且完全不需要引入任何 coding-agent 权限：

1. **Layer 1 已经完备且比通用文本日志更精确**
   - `.chat-runtime-v2/sessions/<id>/events.jsonl` 已完整保存无损原生交互轨迹与 `turnId` 分支谱系；
   - `MAS_CHAT_DATA_DIR/web-documents/`（`SnapshotStore`）已保存不可变网页/台本快照、`document_id`、`sha256` 与精确行号。这使未来的记忆条目可以直接锚定到可复核的 `page#line` 与对话 `sessionId/turnId`。

2. **明确区分「会话内重放」与「跨会话记忆」，绝不做有损 Compaction**
   - 单一会话内部继续保持 100% 原生条目重放（绝不把旧轮次压成模糊摘要）；
   - 跨会话连续性完全交由受管记忆目录（`MAS_CHAT_DATA_DIR/memory/`）承担。

3. **记忆内容追求「认识论保真」而非「文学短评压缩」**
   - 在 Layer 2（Notes）与 Layer 3（专题 Wiki）中，显式保留：**确立的核心判断及其完整成立条件、用户提出的原创概念原词（严禁同义近似改写）、明确排斥的误读反例、以及已核实 `page#line` 与待验证推论的边界**。
   - 在 Layer 4（`MEMORY.md` 顶层常驻索引）中，严格遵守类 Claude Code 的极薄预算（如 ≤ 200 行），只放人物/母题/进行中议题的导航目录，不塞长篇分析，更不塞文风教条，从而保护 GPT 与 Gemini 各自的原生推理与表达风格。

4. **通过窄端口与独立 Dreaming 任务接入，保持核心解耦**
   - 读取侧：在受管 `memory/` 目录内提供脱离宿主机任意文件系统的窄端口（顶层索引轻量注入 + 专题 Wiki 按需读取/搜索），对 OpenAI 与 Gemini 双后端对等开放；
   - 写入与巩固侧：采用后台/显式触发的 **Dreaming** 流程，只读消费 `events.jsonl` 与 `SnapshotStore`，在实时对话热路径之外完成去重、时间归一化、错误假设修正、交叉链接维护与顶层索引修剪。

---

## 参考来源

1. Lance Martin, *"The components of agent memory"*, Anthropic Engineering, 2026-11-06.
2. Anthropic, *Claude Code Documentation — Memory (`CLAUDE.md`, Auto Memory `MEMORY.md` 200-line/25KB index, and Auto Dream consolidation)*.
3. Nous Research, *Hermes Agent Architecture (`AIAgent`, `ProviderTransport`, `.hermes/memories/`, and autonomous skill synthesis)*.
4. OpenClaw & Mario Zechner `pi-mono` (`pi-ai`, `pi-agent-core`, `pi-coding-agent` session compaction & Gateway memory loop).

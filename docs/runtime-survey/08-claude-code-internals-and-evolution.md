# 第八卷：Claude Code 本体（51.3 万行 TS 内核 + `v2.1.88 → v2.1.341` 253 版演进）深度解剖 —— 极致缓存工程与无 SQLite 泥球的共生体

> 所属专题：[御三家 SDK 与开源 Personal Agent 底层实现大调查](./README.md)  
> 审计方法与 Clean-Room 声明：本卷采用**三点纵向校准（Longitudinal Triangulation）**只读机制取证，所有外部样本均隔离在工作区外，不复制任何闭源长段源码或专有提示词原文，仅引用模块路径、行号区间、公开类型契约与抽象控制/数据流机制：
> 1. **起点内核源码基线（`2026-03-31`）**：`@anthropic-ai/claude-code@2.1.88` 还原 TypeScript 树（**1,884 个 `.ts/.tsx` 文件 / `513,216` LOC**）；
> 2. **中间 8.5 个月二进制逆向演进账本（`2026-04 → 2026-12`）**：`Piebald-AI/real-claude-code-changelog`（覆盖 `v2.1.111 → v2.1.341` 共 117 个版本的二进制级逆向真实变更集，含官方未披露暗改 `🔴`）与 `claude-agent-sdk-typescript/CHANGELOG.md`（与 `v2.1.88 → v2.1.341` 逐版 `1:1` 对齐）；
> 3. **2026-12 终态契约**：`@anthropic-ai/claude-agent-sdk@0.3.337`（`sdk.d.ts` `11,257` LOC / `sdk-tools.d.ts` `4,440` LOC）与 `Piebald-AI/claude-code-system-prompts`（`v2.1.337` 模块拓扑清单）。

---

## 0. 为什么要在第二卷之外单独补这一卷？

在[第二卷](./02-anthropic-and-google-sdks.md)中，我们解剖了开源包装层 `claude-agent-sdk-python/typescript`，指出它只是一个用 `stdin/stdout` NDJSON 管道拉起 `_bundled/claude` 黑盒二进制的套壳器。但真正的行业好奇心恰恰在那个黑盒内部：**作为 2025–2026 年商业化最成功、日消耗百亿级 Token 的旗舰终端 Agent，Claude Code 本体到底是怎么写的？**

通过 `2.1.88` 的 51.3 万行完整 TypeScript 代码树与直达 `2.1.341`（2026 年 12 月，自 `2.1.339` 起 Linux 二进制正式剥离内嵌 JS 转向纯 AOT 编译产物）的 253 版演进史对照，我们看到了一幅极具张力的真实图景：

1. **硬币正面（历经百亿 Token 毒打的实战真经）**：它在 **Anthropic KV Prefix Cache 保卫战**（动静哨兵硬切分、HTTP Beta Header 单向棘轮锁存、6 级冷热双模上下文压缩、压缩请求本身 Fork 复用主前缀缓存、`ToolSearch` 历史派生延迟挂载 Schema）与 **文件型记忆治理**（200 行/25KB 硬上限、封闭四分类本体论与负向禁存清单、主代理写后后台抽取自动退让、`autoDream` 三级门控整合）上做到了工业界顶尖水准。
2. **硬币反面（触目惊心的单机 CLI 历史泥球）**：它的核心循环只有不到 2% 的代码，却背负着 **零 SQLite 纯 `.jsonl` 存储**、**`QueryEngine` 与 `REPL.tsx` 双脑分裂**、**单文件 85+ 字段 / 209 个全局 getter-setter 的可变状态袋**、**177 个在会话中途后台热刷新的 GrowthBook 双词暗语开关（`tengu_*`）**，以及 **全并行 `PreToolUse` Hook 互相静默洗掉安全改写参数** 等严重结构缺陷——并因此在 `2.1.88 → 2.1.341` 的八个半月里付出了惨重的修补与回滚代价。

*(注：本卷聚焦其内核执行循环、存储、上下文工程、记忆与多智能体编排；关于其 `Auto Mode` 权限分类器、`sandbox-runtime@0.0.83` 三平台沙盒及 `Code Mode / REPL` 与 OpenAI `codex-rs` 的正面硬刚，见[第九卷](./09-auto-permissions-sandbox-and-code-mode-ptc.md)。)*

### 全局代码体量全景（`513,216` LOC 分布）

| 目录 / 顶层巨石模块 | 文件数 | LOC | 真实职责与架构味道 |
| :--- | ---: | ---: | :--- |
| `utils/` | 564 | `180,472` | **占全库 35.2% 的“万能倾倒场”**：`.jsonl` 会话存储、Hook 调度、Bash/PS 解析、权限引擎、Swarm 文件邮箱全堆在此 |
| `components/` + `screens/` + `ink/` | 488 | `107,365` | 自研/魔改 Ink 终端渲染引擎与 389 个 React TUI 组件，**反向侵入核心 `Tool.ts` 与 `AppState`** |
| `services/` | 130 | `53,680` | API 流式客户端、6 级 Compaction、MCP 客户端、流式工具执行器、后台记忆抽取、`autoDream`、GrowthBook |
| `tools/` | 184 | `50,828` | 40+ 内置工具实现（其中仅 `BashTool` + `PowerShellTool` + `AgentTool` 三项就占去 `28,152` LOC） |
| `commands/` + `hooks/` + `cli/` + `bridge/` | 343 | `70,598` | Slash 命令、React UI Hooks、无头 `-p`/SDK stdio 入口、远程 WebSocket CCR 桥接 |
| `tasks/` + `memdir/` + `bootstrap/` + `state/` + `context/` + `query/` + `coordinator/` | 41 | `12,185` | 晚近抽出的子系统目录（仅 `bootstrap/state.ts` 单文件全局状态袋即占 `1,758` LOC） |
| **Top-6 单体巨石文件** | 6 | `30,921` | `cli/print.ts` (`5,594`) · `utils/messages.ts` (`5,512`) · `utils/sessionStorage.ts` (`5,105`) · `utils/hooks.ts` (`5,022`) · `screens/REPL.tsx` (`5,005`) · `main.tsx` (`4,683`) |

---

## 1. 核心执行引擎、工具并发调度器、Hooks 与纯 `.jsonl` 灾难史

### 1.1 主循环真相：`QueryEngine` 与 `REPL.tsx` 的“双脑分裂” + 1,420 行 `while(true)` 生成器

外界分析常把 `QueryEngine.ts` 当作 Claude Code 的统一内核，但源码揭示了一个**尚未走完的半截架构迁移**：

1. **双脑分裂（Split-Brain Engine）**：
   - `QueryEngine`（`QueryEngine.ts:184-1177`，全文件 `1,295` LOC）是一个持有可变成员的有状态类，内部直接维护 `mutableMessages: Message[]`、`abortController`、`permissionDenials`、`totalUsage`、`readFileState`（LRU 文件已读状态缓存）与 `discoveredTools`（`QueryEngine.ts:185-209`）。
   - 然而 `QueryEngine.ts:176-179` 的注释坦白：**`QueryEngine` 仅服务于无头 `-p` / Agent SDK / `ask()` 路径**，而交互式主终端 `screens/REPL.tsx`（`5,005` LOC）**根本没有接入 `QueryEngine`**，仍在 React 组件闭包里维护另一套状态并直接裸调底层 `query()` 生成器！这直接解释了为何在后续版本演进中，无头 SDK 与交互式终端在中断、队列消费与后台任务收尾上屡屡出现行为不一致。
2. **`queryLoop()` 巨型可变状态循环（`query.ts:219-1729`）**：
   - 底层核心是一个长达 **1,420 行的 `async function* queryLoop` `while (true)` 死循环**（`query.ts:307-1728`），每步围绕一个 10 字段可变状态对象 `state: State`（`messages`、`toolUseContext`、`autoCompactTracking`、`maxOutputTokensRecoveryCount`、`hasAttemptedReactiveCompact`、`maxOutputTokensOverride`、`pendingToolUseSummary`、`stopHookActive`、`turnCount`、`transition`）整体重赋值旋转。
   - 循环靠 **7 种显式 `ContinueReason` 分支** 驱动原地重试或推进下一步：
     - `collapse_drain_retry`（`:1084`）与 `reactive_compact_retry`（`:1126`）：捕获 HTTP 413 `prompt_too_long` 后依次排空折叠摘要、执行事后急救压缩重发；
     - `max_output_tokens_escalate`（`:1218`）与 `max_output_tokens_recovery`（`:1244`）：输出触顶截断时先从默认 `8K` 抬升至 `ESCALATED_MAX_TOKENS = 64_000` 原地重跑，仍截断则最多 3 次注入恢复提示续写；
     - `stop_hook_blocking`（`:1303`）与 `token_budget_continuation`（`:1345`）：`Stop` Hook 拦截打回或未达 Token 预算时自动续跑；
     - `next_turn`（`:1726`）：本步产出 `toolResults` 或从全局命令队列摘到 mid-turn 输入时迈入下一步。

```mermaid
flowchart TD
  Start["进入 queryLoop(state)"] --> PreCompact["6 级前置上下文减压\n(ToolBudget -> Snip -> Microcompact -> Collapse -> AutoCompact)"]
  PreCompact --> StreamAPI["流式请求 Anthropic API\n(SSE content_block_stop 实时喂入 StreamingToolExecutor)"]
  StreamAPI -->|"HTTP 413 / 媒体超限"| Emergency["collapse_drain_retry -> reactive_compact_retry\n(若仍失败: 强制跳过 Stop Hooks 直接报错收尾)"]
  StreamAPI -->|"max_tokens 截断"| Escalate["8K -> 64K 原地提额重跑\n或最多 3 次注入续写提示"]
  StreamAPI -->|"正常收流"| DrainTools["等待在途工具批次收敛 & 按原始 tool_use 顺序折叠 contextModifier"]
  DrainTools --> CheckQueue{"存在 toolResults\n或全局 commandQueue 有抢占输入?"}
  CheckQueue -->|"是 (next_turn)"| Start
  CheckQueue -->|"否"| StopHooks["执行 Stop Hooks & 异步触发 extractMemories / autoDream"]
  StopHooks -->|"Stop Hook 返回 blocking"| Start
  StopHooks -->|"通过"| End["结轮退出生成器"]
```

### 1.2 双轨工具并发调度：读写锁分批 vs SSE 流式边下边跑

Claude Code 维护了两套工具调度器，通过门控 `config.gates.streamingToolExecution`（`query.ts:561-568`）切换：

1. **静态读写分片调度器（`services/tools/toolOrchestration.ts:1-188`）—— 与 `chatter` 现有 `partitionToolCallsByMutability` 高度同构**：
   - **Fail-Closed 默认值**：`TOOL_DEFAULTS`（`Tool.ts:757-765`）默认 `isConcurrencySafe: () => false`；若 `inputSchema.safeParse` 失败或抛异常（`toolOrchestration.ts:95-105`），一律降级为非并发安全。
   - **连续只读合并、写独占屏障**：相邻 `isConcurrencySafe === true` 的调用合并为并发批次（上限 `CLAUDE_CODE_MAX_TOOL_USE_CONCURRENCY || 10`）；任何写/副作用调用独占单元素串行批次。
   - **上下文变更延迟保序折叠（`:42-68`）**：并发工具不得直接竞态修改 `ToolUseContext`，而是返回 `contextModifier` 闭包，待整批收敛后**严格按原始 `tool_use` 顺序串行折叠**。
2. **SSE 流式抢跑执行器（`services/tools/StreamingToolExecutor.ts:1-530`）与激进演进隐患**：
   - 模型还在吐后续 `tool_use` JSON 时，前一个 `tool_use` 一收到 SSE `content_block_stop`（`query.ts:837-862`）就立刻按读写锁规则（`canExecuteTool`，`:129-135`）进场执行，结果按原始顺序缓冲吐出（`getCompletedResults`，`:412-440`）。
   - **非对称兄弟连坐（`:356-364`）**：仅当 `BashTool` 报错（`isBashError`）时才触发 `siblingAbortController.abort('sibling_error')` 杀死同批兄弟；并行 `Read`/`WebFetch` 失败互不连坐。
   - **过激抢跑反模式（`🔴 v2.1.327` `tengu_amber_kettle`）**：为追求极致体感速度，后期甚至在模型流式输出 `Bash` 参数期间、**用户尚未点击权限批准前就提前预热拉起 Shell 子进程（Shell Head-Start）**，不得不另开 `CLAUDE_CODE_DISABLE_SHELL_HEAD_START=1` 逃生阀——对安全敏感的桌面个人代理而言，这种“未审先 spawn”越过了最小权限红线。

### 1.3 Mid-Turn 抢占的演进翻车：从“杀在途工具”改成“自动后台化”引出孤儿进程

1. **进程级全局单例命令队列（`utils/messageQueueManager.ts:53, 151-155`）**：
   - 模块顶层直接裸露可变数组 `const commandQueue: QueuedCommand[] = []`，按 `{ now: 0, next: 1, later: 2 }` 排优先级，主会话与同进程子代理混用同一全局数组，仅靠 `agentId` 过滤。
2. **`v2.1.286 → v2.1.335` 抢占语义摇摆与孤儿进程事故**：
   - 在 `2.1.88` 中，用户发 `priority: 'now'` 消息触发 `abort('interrupt')`，按每个工具的 `interruptBehavior(): 'cancel' | 'block'`（`Tool.ts:416`）决定立即取消还是等跑完。
   - 到了 **`v2.1.286`–`v2.1.287`**（`SDK_CL:469, 479`），团队将人类 `now` 插话改为**自动将正在运行的 Shell、Subagent 和 MCP 调用剥离转入后台（Auto-Background）**继续跑（`WebFetch` 立即吐 `{ detachedToolCall: true }` 占位）。
   - **直接后果（`🔴 v2.1.333`，`REAL_CL:210`）**：被自动剥离到后台的 Shell 命令脱离了当前 Turn 的取消作用域；当用户按 `Esc` / Stop 终止回合时，**这些被后台化的 Shell 沦为无人看管的孤儿进程在宿主机后台继续狂跑**！紧接着 `v2.1.335` 又因外部集成对中途打断彻底失明，被迫补加第 35 种 Hook `Interrupt`。
   - **对照 `chatter` §2.1 决策**：直接印证了我们拒绝“中途抢占自动转后台”、坚持 **`L1 Preempt` 必须 `await StepScope` 物理清理屏障彻底杀净子进程树后才准迈入下一步**的正确性。

### 1.4 `PreToolUse` / `PostToolUse` Hooks：全并行扇出与静默洗白安全改写的致命竞态

`utils/hooks.ts`（单文件 `5,022` LOC）展示了一个典型的“异步并发失控”案例：

- **无管道全并行执行（`hooks.ts:2128-2143, 2744`）**：所有匹配当前工具的 Hooks 拿到的是**同一份初始未修改 JSON**，并由 `all(hookPromises)` 全并行启动。
- **墙钟慢者胜出（Last-Write-Wins，`services/tools/toolExecution.ts:831-838, 1494-1497`）**：在 `for await` 收集循环里，后跑完的 Hook 返回的 `updatedInput` 直接覆盖前一个 Hook 的 `updatedInput`。
- **`2.1.88` 源码实锤的“空返回洗白脱敏参数”Bug（`utils/hooks.ts:2741, 2820-2868`）**：
  `let permissionBehavior` 定义在 `for await` 循环外（做 `deny > ask > allow` 单调收敛），但 `updatedInput` 是单次循环局部变量！当 **Hook A 先完成**并返回 `{ permissionBehavior: 'allow', updatedInput: sanitizedArgs }`，随后 **Hook B 慢一步完成**且仅返回无意见的 `{}` 时，第 `2850` 行因外部 `permissionBehavior` 仍残留着 `'allow'` 而再次 yield 出 `{ permissionBehavior: 'allow', updatedInput: undefined }`——上游 `toolExecution.ts:831-834` 随即把 `hookPermissionResult` 整包覆盖，**将 Hook A 已经脱敏改写好的安全参数静默洗回 `undefined`（退回原始危险参数执行）**！（后续 `v2.1.300` 与 `v2.1.321` 仍在持续修补 `updatedInput` 绕过 Schema 校验及 `defer` 吞 `ask` 的并行竞态。）

### 1.5 持久化真相：全库**零 SQLite** + 纯 `.jsonl` 酿成的 11 连环生产事故

在 51.3 万行源码中搜索 `sqlite`，业务命中数为 **`0`**。所有会话轨迹、标题、标签、模式与文件编辑快照全部混排追加进 `~/.claude/projects/<sanitized-cwd>/<sessionId>.jsonl`（`utils/sessionStorage.ts`，单文件 **`5,105` LOC**），由此衍生出一连串反面奇观与纵向线上事故：

1. **靠 100ms 刷盘时间窗赌原地变异（`QueryEngine.ts:718-729`、`sessionStorage.ts:567-686`）**：流式层在 `AssistantMessage` yield 入队后**原地修改（in-place mutate）**其 `.message.usage` 与 `stop_reason`；源码注释竟明写依赖 `FLUSH_INTERVAL_MS = 100` 定时器还没触发 `jsonStringify` 的时间差把最终账单写进磁盘！结果 `v2.1.275` 就爆出刚拿到 `result` 立刻调 `getSessionMessages() / forkSession()` 时漏掉最后一条回复。
2. **用单亲标量 `parentUuid` 硬塞并行工具流，导致 Resume 丢分支、Token 暴涨 4 倍（`sessionStorage.ts:2069-2243`）**：单轮并发 N 个工具时，N 条流式消息与结果在 `.jsonl` 里分叉成多叶节点图，而 `buildConversationChain` 只从单一叶节点单线回溯，把兄弟并行工具结果全丢光！团队被迫糊上 `recoverOrphanedParallelToolResults` 读时缝补（注释记录真实线上漂移：**UI 显示 397K tokens，`--resume` 后暴涨至 1.65M tokens**），而子代理的同类并行丢结果 Bug 一直拖到 **`v2.1.333`** 才修完。
3. **无索引 64KB 头尾盲扫迫使每次压缩/退出重复刷写元数据（`sessionStorage.ts:693-839, 4739-4813`）**：没有 SQLite `threads` 表，`listSessions` 只能打开目录下所有 `.jsonl` 读头尾各 64KB 搜子串；一旦对话变长把 `custom-title` / `tag` 顶出尾部 64KB 窗口就原地失忆，只能靠 `reAppendSessionMetadata` 不断往文件末尾重写元数据。

| 版本里程碑 | 纯 `.jsonl` 无 SQLite 架构引发的真实故障（据 `REAL_CL` & `SDK_CL`） |
| :--- | :--- |
| **`v2.1.283–2.1.284`** | 无显式结构化分支表，靠文件尾部启发式猜主分支：`forkSession()` 把已被 Rewind 废弃的死分支重新复活 |
| **`v2.1.288 → 2.1.290 → 2.1.291`** | **无 MVCC 读写锁三连回滚惨案**：全文件重写删消息时，`2.1.288` 加互斥锁致 UI 卡死 5 秒；`2.1.290` 改乐观重试 3 次后误报“会话文件损坏”；**`2.1.291` 被迫把两版全部回滚** |
| **`v2.1.300` & `v2.1.311`** | 消息含 Unicode 行分隔符 `U+2028/U+2029` 在 Bun/Node 24 下把单行 JSONL 劈成两截，导入静默跳行丢历史 |
| **`v2.1.321`、`v2.1.326`、`v2.1.331`、`v2.1.333`** | 无游标全量 `readFile` 导致大会话 OOM Promise 永久悬空、`listSessions` 并发开文件撞 `EMFILE`、**`>2 GiB` `.jsonl` 撞 V8/Bun Buffer 上限永久挂死** |
| **`v2.1.323` & `v2.1.341`** | `compact_boundary` 把 `parentUuid` 置 `null` 截断链表，导致跨压缩点 `forkSession + resumeSessionAt` 彻底断裂（直到昨天 `2.1.341` 才修） |
| **`v2.1.337` & `v2.1.340`** | `forkSession` 粗暴深拷贝父 `.jsonl`，把父会话仍在跑的后台任务记录拷进子会话并向模型谎报“后台任务已停止” |

> **对 `chatter` 的印证**：这 11 场线上事故为 `chatter` **彻底废除在线 `turns.jsonl` 双写、以单写者同步 `state.sqlite` WAL 作为 `Turn / Attempt / Step` 唯一在线事务真源**提供了最硬核的工业界反证。

---

## 2. 上下文工程、Prefix Cache 保卫战、六级压缩与 `ToolSearch`

如果说 `.jsonl` 是 Claude Code 的历史负资产，那么它的 **Prefix Cache 防御与多级减压管线** 则是真金白银砸出来的教科书级工程。

### 2.1 `SYSTEM_PROMPT_DYNAMIC_BOUNDARY` 与单向棘轮锁存（Latch）

1. **动静物理一刀切（`constants/prompts.ts:114-115, 344-577`、`utils/api.ts:321-435`）**：
   - 系统提示词以哨兵 `'__SYSTEM_PROMPT_DYNAMIC_BOUNDARY__'` 硬切为前后两半：
     - **哨兵前（全局静态区）**：严禁出现任何运行时布尔分支！源码注释一针见血：静态区每塞入一个会话开关，就会产生 $2^N$ 个前缀哈希分叉，直接把跨会话/跨组织全局 KV Cache（`cacheScope: 'global'`）击碎；所有动态指引统一驱逐到哨兵后。
     - **哨兵后（会话锁定区）**：通过 `systemPromptSection(name, compute)` 计算后**在当前会话内永久锁存**（包括首轮 `gitStatus` 2,000 字快照，会话中途绝不刷新）；若某个 Section 确需每轮重算，必须调用显式贴着危险标签的 `DANGEROUS_uncachedSystemPromptSection(name, compute, _reason)`。
   - **跨午夜零点不改头（`context.ts:154-188`、`memdir/memdir.ts:331-334`）**：`CLAUDE.md` 与起始日期 `currentDate` 锚定在首条 User Message 头部；会话跨越午夜 0 点时**绝不回头改首条消息里的日期**，而是向当前轮尾部追加一条轻量 `date_change` 附件。
2. **请求头单向棘轮（Sticky-On Latch，`services/api/claude.ts:1405-1486`）与破缓存取证器（`promptCacheBreakDetection.ts`）**：
   - 任何模型请求级参数或 Beta Header 的增减都会瞬秒 `50K+` 已缓存前缀；因此 `fastModeHeaderLatched`、`afkModeHeaderLatched`、`cacheEditingHeaderLatched`、`thinkingClearLatched` 一律设计为**会话内只升不降的单向锁存器**。
   - 每次调用前对系统块、工具集与锁存头算指纹，一旦返回 `cache_read_input_tokens` 异常跳水立即自动归因上报。

### 2.2 六级上下文压缩瀑布流（`services/compact/*` `3,960` LOC）

在 `query.ts:365-543` 每步发请求前，上下文按以下 6 级由轻到重依次过滤：

1. **L1 入史前确定性落盘截断（`Tool.ts:457-466`、`query.ts:379-394`）**：超大工具返回在首次进历史前即写盘替换为摘要引用，并持久化 `content-replacement` 账本以保证恢复重放时字节 100% 一致。
2. **L2 History Snip（`query.ts:401-410`）**：按标记裁切早期历史片段并修正尾消息 token 估算差。
3. **L3 冷热双模 Microcompact（`microCompact.ts:305-530`）—— 极具启发性的缓存时间感知设计**：
   - **缓存尚热时**：绝不改动本地历史消息字节（改一个字节就炸整条前缀缓存），仅在支持服务端 `cache_edits` 时发 `tool_use_id` 引用通知服务端在 KV Cache 内挖除旧大输出；
   - **缓存已冷时（空闲时长 `gapMinutes >= gapThresholdMinutes`）**：既然云端 5min/1h KV Cache **已经自然过期**，破缓存边际代价为零，此时趁机一次性把本地除最近 `keepRecent` 条以外的 8 类大工具旧结果批量替换为 `'[Old tool result content cleared]'`！
4. **L4 Context Collapse（`marble-origami`，`autoCompact.ts:201-223`）**：达 90%/95% 水位时对子区间做细粒度折叠并压制全量重压缩。
5. **L5 Proactive Auto-Compact（`autoCompact.ts` + `compact.ts:1-1705`）**：
   - **天价死循环教训与 3 次硬熔断（`MAX_CONSECUTIVE_AUTOCOMPACT_FAILURES = 3`，`autoCompact.ts:67-70`）**：源码注释披露 `2026-03-10` 线上审计发现 **1,279 个超长会话在压缩请求本身撞上 413 后死循环重试 50～3,272 次，每天白烧 ~250,000 次 API 调用**！随后加上了 3 次硬熔断与 `truncateHeadForPTLRetry`（撞 413 时每次削掉头部最老 20% 轮次，最多 3 次）。
   - **压缩请求 Fork 复用主前缀缓存（`compact.ts:435-438`）**：剥离图片后以完全相同的 `CacheSafeParams` 作为主对话的 Fork 请求生成交接摘要（注释测算全网每天因此少烧 **380 亿 `cache_creation` tokens**）。
   - **1M 窗口主动回撤至 ~400K 甜点区（`v2.1.334`，`SDK_CL:72`）**：2026 年底正式将大多数 1M 上下文模型的默认自动压缩水位下调至 **~400K**（与 `chatter` [context-folding-design.md](../context-folding-design.md) 锁定 `180k` 水位而非撑爆物理极限的设计判断不谋而合）。
6. **L6 Post-413 急救压缩（`query.ts:1070-1183`）**：流式捕获 413 后做单次 `tryReactiveCompact`，若仍失败**强制跳过 `Stop` Hooks** 防止钩子继续塞消息酿成死循环。

### 2.3 `ToolSearchTool`：纯历史派生的延迟工具挂载（`tools/ToolSearchTool/*`、`utils/toolSearch.ts`）

面对 40+ 内置工具与动辄上百个 MCP 工具的 Schema 膨胀（首轮直接塞入将吃掉 `30K–80K` tokens 且 MCP 断连重连必炸缓存）：
- **首轮极简核心集**：首轮仅发送约 **9 个高频核心工具 Schema**，其余 25 个低频内置工具与全部 MCP 工具默认 `shouldDefer = true`。
- **无服务端可变状态的纯历史派生（`claude.ts:1154-1246`）**：模型调 `ToolSearch`（支持 `select:ToolA,ToolB` 或关键词加权检索，描述上限在 `v2.1.295` 从 2KB 扩至 **16KB**）后，工具结果在历史中留下一块 `{ type: 'tool_reference', tool_name }`；后续每步 `Context` 组装时只需纯函数扫描历史中的 `tool_reference`（及压缩点保存的 `preCompactDiscoveredTools`）即可确定已解锁工具集——**零额外数据库可变列，天然兼容分支回溯**！（同时 `v2.1.306` 修掉了一个惨痛 Bug：此前遇任意 HTTP 400 都误以为网关不支持延迟加载而把上百个 Schema 一次性全量内联重发，瞬间自爆成 413。）

---

## 3. 文件型记忆引擎（`src/memdir/` `1,736` LOC + 后台抽取 + `autoDream`）

对比我们在 [agent-memory-design.md](../agent-memory-design.md) 中正在收口的记忆架构，Claude Code 的 `src/memdir/`（8 个文件，`1,736` LOC）与 `extractMemories` / `autoDream` 提供了极佳的实战参照：

1. **硬边界防膨胀与防仓库劫持（`memdir/paths.ts`、`memdir.ts`、`teamMemPaths.ts`）**：
   - `MEMORY.md` 强制执行 **200 行 + 25KB 双重硬截断**（防单行 197KB JSON 绕过行数限制）；
   - **安全铁律（`paths.ts:179-186`）**：自定义记忆路径配置**严禁从工作区 `.claude/settings.json` 读取**，防止恶意项目将记忆目录指向 `~/.ssh` 借免审记忆写入植入公钥；同时 `teamMemPaths.ts:22-64` 专门拦截 **Unicode NFKC 全角点斜杠归一化穿越（`．．／` → `../`）** 与悬空符号链接。
2. **封闭四分类本体论与“禁存代码事实”负向清单（`memdir/memoryTypes.ts:14-19, 183-256`）**：
   - 严格限定 `user / feedback / project / reference` 四类，强制把相对时间转写为绝对日期；并明确规定**凡是能从当前工作区文件直接读到的结构事实严禁存入长期记忆**；宿主机在挂载超过 1 天的记忆时，由 `memoryAge.ts` 预计算注入 `"N days ago"` 新鲜度提醒（因模型心算 ISO 日期差极易出错）。
3. **回合初异步小模型预取最多 5 篇相关话题记忆（`memdir/findRelevantMemories.ts:1-141`）**：
   - 用户提问一进来，后台并行用轻量模型扫一遍最多 200 个记忆文件的 30 行 frontmatter 清单，按 JSON Schema 挑出至多 **5 篇**在下轮合流注入，且**主动剔除当前正在顺畅调用的工具说明，只挑踩坑警告（gotchas）**。
4. **主代理热写优先 + 后台抽取自动退让互斥（`services/extractMemories/extractMemories.ts:121-148, 348-427`）**：
   - 允许主代理在回合内直接热编辑记忆文件（`v2.1.113+` 配 8 秒 Keep/Undo UI 提示条防静默投毒）；
   - 回合结束时，若 `hasMemoryWritesSince` 检测到主代理本轮已写过记忆目录，后台抽取器**立即退让跳过**；否则才以复用 100% 主对话前缀缓存的受限 Fork 子代理（硬限 `maxTurns: 5`：第 1 步并行 `Read`，第 2 步并行 `Edit/Write`）补抽遗漏记忆。
5. **`autoDream` 睡眠整合与 `teamMemorySync` 的同步反面教材**：
   - `autoDream`（`services/autoDream/autoDream.ts:122-182`）用“距上次整合 $\ge 24$ 小时 **且** 累计 $\ge 5$ 个独立会话 + PID 文件锁（失败通过 `utimes` 回滚时间戳）”低频触发后台去重修剪；
   - 反观云端团队记忆同步 `teamMemorySync/index.ts:14-20, 637-671` 则是典型泥球：**盲目 Server-Wins 覆盖 + 删除操作完全不传墓碑（本地删完下次 Pull 原地复活）**，窘迫到在 `v2.1.337` 往系统提示词里塞 `<system-reminder>` 叮嘱模型“千万别告诉用户共享记忆已经删掉了”！

---

## 4. Subagent、`Fork` 缓存共享与后台汇报合并的连环踩坑

1. **`Fresh` 洁净子代理 vs `Fork` 缓存共享子代理双范式（`tools/AgentTool/runAgent.ts`、`forkSubagent.ts`）**：
   - **`Fresh` 隔离子代理**：全新空历史启动；只读探索类子代理默认剥离项目指令与环境状态（源码注释实测仅此一项全网每周省下 **`6–18 Gtok`** 输入），默认 `shouldAvoidPermissionPrompts: true` 遇弹窗需求自动拒绝。
   - **`Fork` 子代理（字节级白嫖父会话 KV Cache）**：复用父回合已渲染好的 `renderedSystemPrompt` 原始字节 + 相同 `tools` Schema + 为同批所有兄弟 `tool_use` 填入**完全一致的静态占位文本 `'Fork started — processing in background'`**，仅在末尾拼各自任务，使并发派生的 N 个子代理 100% 命中父会话长前缀缓存（运行时强制锁死嵌套深度为 `1` 防递归爆炸）。
2. **跨进程 Swarm 权限桥接的简陋真相（`hooks/useSwarmPermissionPoller.ts`、`utils/teammateMailbox.ts`）**：
   - 同进程 Teammate 靠模块级全局回调槽塞进主界面弹窗队列；跨窗格（`tmux`/`iTerm2`）独立进程 Worker 竟完全退化为**靠 `proper-lockfile` 抢目录锁读写 `~/.claude/teams/.../inboxes/<leader>.json`，主进程每 `500ms` 轮询一次磁盘 JSON 文件**！
3. **后台子代理异步交付的三次反复横跳（反向验证 `chatter` §2.2–§2.3 设计）**：
   - **`v2.1.274 → v2.1.300 → v2.1.321` 合并汇报翻车**：为省调用把多个后台通知塞进同一 Turn，结果 `2.1.300` 把同一子代理的最终结项报告和早期中间消息糊在一轮导致主模型漏读，紧急拆开后 `2.1.321` 又打补丁仅合并不同子代理的尾报告；
   - **`v2.1.284` `"Stream closed"` 生命周期竞态**：无结构化并发 `Scope`，主轮一完就关 `stdin`，几秒后后台子代理回来唤醒下一轮，触发的 Hook 和权限回调全线炸出 `"Stream closed"`；
   - **对照 `chatter` §2 决策**：`chatter` 通过 **单驾驶者铁律 + 子代理物理剔除 `Approval`（遇阻正常 `completed` 交回父会话）+ `thread_signals` 与 `Attempt.adoptedSignalIds` 纯 DAG 祖先差集 `PendingSignals(p)`**，从模型根基上免疫了跨进程轮询弹窗、分叉幽灵任务（`v2.1.340`）与后台抢槽竞态。

---

## 5. 51.3 万行泥球考古总结：`chatter` 该学什么、该躲什么？

量化扫描全库还暴露出四大典型巨型单机 CLI 技术债：
1. **`904` 个 `tengu_*` 标识符（含 `177` 个后台定时热刷新的双词暗语动态特性开关 + `90` 个编译期 `feature()` 宏）**：同一个会话跑着跑着开关变了，直接引发系统提示词字节漂移炸毁 KV Cache，逼得全库到处打单向锁存补丁自救；
2. **`bootstrap/state.ts` 顶着两行大写 `// DO NOT ADD MORE STATE HERE` 警告塞进 85+ 个全局可变字段与 `209` 个全局 getter/setter**（甚至 `coordinatorMode.ts` 直接原地篡改 `process.env`），导致单进程根本无法干净隔离多会话；
3. **TUI 视图状态深度污染核心引擎**：每个工具调用依赖的 `AppState` 里直接耦合着底部焦点、电子宠物 `companionPetAt` 抚摸时间戳与 JSX 渲染方法；
4. **`277` 处动态 `require(...)` 破环依赖 + `460` 处 `eslint-disable` + `129` 处 `as unknown as` 强转**。

### 收敛对照表：反哺 `chatter` `core-design.md` §§2–5 与 `agent-memory-design.md`

| 设计维度 | Claude Code 值得吸收的实战真金 | Claude Code 踩坑证明必须严防的泥球 | `chatter` 对应落点 |
| :--- | :--- | :--- | :--- |
| **在线状态与轨迹真源** | 超长工具输出入史前确定性落盘并记录替换元数据，确保重放/分叉字节一致 | 零 SQLite 纯 `.jsonl` 导致并行工具丢分支、>2 GiB 挂死、读写锁三连回滚、分叉拷走幽灵任务 | **`core-design.md` §1 & §5**：单一同步 `state.sqlite` WAL 为唯一在线真源 |
| **并发控制与子代理生命周期** | 只读并行、写独占串行 + 上下文变更按原始调用序确定性折叠；只读子代理剥离冗余指令省 Token | `now` 插话自动转后台酿成 `Esc` 孤儿进程；无结构化 `Scope` 致后台唤醒 `"Stream closed"`；子代理跨进程 `500ms` 轮询磁盘弹窗 | **`core-design.md` §2**：单驾驶者、`L1 Preempt` 等 `StepScope` 物理清理屏障、子代理零 `Approval` + `PendingSignals(p)` |
| **Prefix Cache 与 `ContextRecipe`** | 动静硬切分（静态区零布尔分支）、会话参数单向锁存、跨天尾部增量事件、**缓存冷热感知延迟清理**、`ToolSearch` 从历史 `tool_reference` 纯函数派生工具集 | 会话中途读取后台热刷新的可变配置；异步任务未收口时强行插入压缩切点 | **`core-design.md` §4** & `context-folding-design.md`（帧内配置彻底冻结、冷热分层折叠） |
| **文件型记忆治理** | `MEMORY.md` 行数+字节双硬限、宿主机预计算 `"N days ago"`、禁从工作区不可信配置读路径、防 NFKC 全角路径穿越、**主代理热写后后台整理自动退让** | 无墓碑盲目覆盖同步；复杂的双写暂存收件箱 | **`core-design.md` §3** & `agent-memory-design.md`（砍掉 `memory/inbox/`，保留受控热写 + 退让式低频整理） |

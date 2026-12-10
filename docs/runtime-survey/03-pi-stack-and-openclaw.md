# 第三卷：`pi-mono`（含新一代 `pi-durable`）与 `OpenClaw` 深度解剖 —— 从极简可变状态袋到 300 万行宇宙级网关泥球的演化全史

> 所属专题：[御三家 SDK 与开源 Personal Agent 底层实现大调查](./README.md)  
> 审计源码快照（2026-12）：
> - `badlogic/pi-mono`（现作用域已迁移为 `@earendil-works/pi-*`，`HEAD 7f3e4fa`）：全仓非测试 TS 代码 **1,355 文件 / 301,802 LOC**
>   - 经典三件套：`packages/ai` + `packages/agent` + `packages/coding-agent`（共 **113,499 LOC**）
>   - 2026 新一代实验栈：`packages/durable`（**36,565 LOC**）+ `packages/chord`（**87,061 LOC**）
> - `openclaw/openclaw`（`v2026.12.7` / `HEAD 6a3649ac`）：
>   - `src/` 全部 `.ts` 文件：**31,106 个文件 / 7,036,702 LOC（703.6 万行！）**
>   - `src/` 非测试生产 `.ts` 代码：**15,353 个文件 / 2,974,786 LOC（297.5 万行！）**

---

## 0. 这一脉络为什么是开源 Personal Agent 最重要的活教材？

在开源 TypeScript Agent 生态里，`pi-mono` 与脱胎于它的 `OpenClaw` 构成了一条完整的**架构演化因果链**：

1. **起点（`pi-ai` + `pi-agent-core` + `pi-coding-agent`）**：Mario Zechner 以极简主义起家，用不到几千行代码搭出了跨厂商扁平消息层、内存可变 `AgentState` 双重 `while` 循环与无 SQLite 的纯 `.jsonl` `SessionManager`。在单终端 Coding CLI 场景下它显得轻快直接，但埋下了**压扁原生协议、缺失 `Turn/Attempt` 边界、`leafId` 仅存内存、有损 LLM 摘要压缩**四颗定时炸弹。
2. **异化与爆炸（`OpenClaw`）**：当社区试图在一个缺乏事务内核与并发隔离的极简 Coding Agent 底座上，强行堆叠 **29+ 内置（50+ 扩展）IM 聊天渠道、常驻多智能体网关、定时任务、子智能体群（Swarm）与远程插件生态**时，原本的“极简底座”不仅没能收敛复杂度，反而发生了**内爆式分叉（Implosive Fork）**——`OpenClaw` 把整个 `pi` 栈吞入体内炸裂成上千个碎片文件，长成了一个拥有 **297.5 万行生产代码、~200 字段透传参数袋、743 个 `globalThis` 隐式全局可变单例、3,204 处裸 `catch {}`、20 个 `doctor-session-sqlite` 数据迁移抢救脚本与 365 个 `*.worker.ts` 线程文件**的宇宙级大泥球。
3. **上游自救（`@earendil-works/pi-durable`）**：极具戏剧性的是，到了 2026 年下半年，`pi-mono` 原作者团队自己也意识到了 `pi-agent-core` + `.jsonl` 的死限，另起炉灶开发实验性的 `@earendil-works/pi-durable`——转向了**先提交 SQLite 后发事件、无状态会话句柄、`pi.inbox` 持久化提交队列与父子 `Task` 所有权树**。但因为要同时迁就浏览器 IndexedDB 与远端 SQLite 而把存储接口设计成了**异步 `Promise`**，它又白白背上了近 3,000 行内存影子缓存与攒批预执行器的偶然复杂度税。

逐层拆穿这三代代码，能让我们一眼看透哪些减法是真架构克制、哪些“假极简”会在半年后爆成三百万行技术债。

---

## 1. 第一层：`pi-mono` 经典三件套的四大架构原罪

### 1.1 `pi-ai`：强行 `store: false` 与跨供应商三元扁平化造成的信息损毁

在 `packages/ai/src/types.ts:442-483, 617-648` 中，`pi-ai` 将天下所有大模型响应强行压扁为单一的 `AssistantMessage { content: (TextContent | ThinkingContent | ToolCall)[] }`，并在 OpenAI Responses（`api/openai-responses.ts:367`）与 Google Interactions（`api/google-interactions.ts:5-8, 229`）中一律硬编码 `store: false`。源码取证暴露出四大损毁与走私（Field Smuggling）：

1. **同一个 `TextContent.textSignature` 字符串字段被两家协议互相污染重载**：
   - `TextContent` 没有一等 `phase` 字段。OpenAI Responses 适配器（`api/openai-responses-shared.ts:57-61, 808-809`）只能把 `item.id` 和 `item.phase`（`commentary` vs `final_answer`）偷偷 `JSON.stringify` 塞进 `textSignature`（顺手还把 `refusal` 拒绝文本直接字符串拼接到普通 `text` 里！）：
     ```ts
     // packages/ai/src/api/openai-responses-shared.ts:57-61, 808-809
     function encodeTextSignatureV1(id: string, phase?: TextSignatureV1["phase"]): string {
     	const payload: TextSignatureV1 = { v: 1, id };
     	if (phase) payload.phase = phase;
     	return JSON.stringify(payload);
     }
     slot.block.text = item.content?.map((c) => (c.type === "output_text" ? c.text : c.refusal)).join("") || "";
     slot.block.textSignature = encodeTextSignatureV1(item.id, item.phase ?? undefined);
     ```
   - 而在 Gemini 适配器（`api/google-generative-ai.ts:172-175`）里，**同一个 `textSignature` 字段又被拿来塞 Google 的 base64 密码学签名 `thoughtSignature`**！
   - 上层运行时与 UI 看到的全是无差别的 `type: "text"`，无法原生分层展示中间播报与终态回答；且一旦在 `api/transform-messages.ts:122-146` 发生任何跨模型切换（哪怕只是 `gpt-5.4` 切 `gpt-5.4-mini`），`!isSameModel` 分支直接把 `textSignature` 剥离清空，`phase` 永久丢失。
2. **全部托管工具与搜索溯源引用（Hosted Search / Grounding Citations）被静默丢弃**：
   - OpenAI Responses `createSlot()`（`openai-responses-shared.ts:578-644`）遇到 `web_search_call`、`file_search_call`、`code_interpreter_call`、`mcp_call` 一律返回 `undefined` 丢弃；`output_text.annotations`（`url_citation`）不读取，重放时（`L390`）硬编码 `annotations: []`。
   - Gemini `google-generative-ai.ts:121-233` 完全无视 `candidate.groundingMetadata`；`google-interactions.ts:380` 更是直接写注释放弃：`// Server-side tool steps (code execution, URL context, search) are not sent and not shown yet.`
3. **畸形管道拼接 ID 与跨模型后门伪造签名**：
   - OpenAI 适配器把整個原始 `ResponseReasoningItem` JSON 字符串塞进 `ThinkingContent.thinkingSignature`（`L798`），并把 `call_id` 与 `fc_*` 拼成 `id: "${item.call_id}|${item.id}"`（`L604`，长达 450+ 字符，后续重放又得靠正则截断哈希回 64 字符内，`L228-251`）。
   - 当跨模型切入 Gemini Interactions 重放无签名历史工具调用时，`google-interactions.ts:246, 282-285` 被迫硬塞 Google 内部校验绕过后门哨兵：
     ```ts
     const SKIP_THOUGHT_SIGNATURE = "skip_thought_signature_validator";
     if (!signed) {
     	steps.push({ type: "thought", signature: SKIP_THOUGHT_SIGNATURE });
     	signed = true;
     }
     ```
   - 顺带还留着一处明显的前后矛盾死代码：`google-shared.ts:255` 先调 `transformMessages` 把跨模型的 `ThinkingContent` 全删光了（`transform-messages.ts:132`），下面 `google-shared.ts:313-319` 却又写了一段“如果跨模型就把 `block.thinking` 转成普通文本发出去”的永远不可达分支！

### 1.2 `pi-agent-core`：裸露可变 `MutableAgentState`、退化的 `steer()` 与缺失的 `Attempt`

打开 `packages/agent/src/agent.ts`（623 行）与 `agent-loop.ts`（952 行）：
1. **公有 Setter 裸露的可变状态袋**：
   `Agent` 直接把 `messages` 和 `tools` 暴露为可随时从外部整体覆写的公有 `set messages(next)` 属性（`agent.ts:102-111`）；流式接收期间，`streamAssistantResponse`（`agent-loop.ts:428, 444, 457`）直接原地覆写 `context.messages[context.messages.length - 1] = partialMessage`；`steeringQueue` 与 `followUpQueue` 只是纯内存数组。
2. **`steer()` 在并行工具时代连“跳过剩余工具”都做不到了，更无单步 `Preempt`**：
   - 早期 0.x 串行跑工具时，`steer()` 靠在每跑完一个工具后给剩余工具塞伪造报错 `"Skipped due to queued user message."` 凑合跳过；
   - 如今 `HEAD` 默认改为并行执行工具（`this.toolExecution = runtimeOptions.toolExecution ?? "parallel"`，`agent.ts:261`），作者干脆在 `types.ts:285-287` 认怂放弃了批次内打断：
     ```ts
     // Called after the current assistant turn finishes executing its tool calls...
     // Tool calls from the current assistant message are not skipped.
     ```
   - 唯一的中断手段 `agent.abort()`（`agent.ts:349-352`）直接一刀切杀死整个 `runLoop`，往所有在途工具塞 `"Operation aborted"` 并退出循环——**完全不具备“掐断当前慢步骤、保留本轮前序已就绪步骤并接着跑（`Preempt`）”的原语**。
3. **没有 `Turn` vs `Attempt` 分层，逼出上层 4,617 行 `agent-session.ts` 的墓碑与原地删键黑魔法**：
   在 `pi-agent-core` 里，`Turn` 指的只是单次模型调用 + 工具批次。一旦发生失败重试或溢出恢复，失败的 `AssistantMessage` 已经在 `message_end` 被推进 `agent.state.messages` 并写进了 `.jsonl`（`coding-agent/src/core/agent-session.ts:1256`）！上层 `AgentSession`（**4,617 行**）只能往 `.jsonl` 追加多条 `ContextEditEntry`（`type: "context_edit", replacement: null`）墓碑去遮蔽刚才写进去的脏消息（`_omitRecoveryAttempt`，`L1335-1363`），甚至在 `_replaceMessageInPlace`（`L1377-1391`）里对已驻留内存的消息对象做原地删键换壳手术：
   ```ts
   for (const key of Object.keys(targetRecord)) delete targetRecord[key];
   Object.assign(targetRecord, replacement);
   ```

### 1.3 `pi-coding-agent`：零 SQLite、重启即丢分支的内存 `leafId` 与代际失真的有损 `compact()`

`packages/coding-agent/src/core/session-manager.ts`（2,055 行）与 `compaction/compaction.ts`（1,106 行）**完全不用 SQLite**：
- **主线程同步阻塞写文件 + 无原子重命名的截断重写**：每条消息都在主线程同步调 `appendFileSync`（`L1216`）；而 `_rewriteFile()`（`L1144-1155`）直接 `openSync(this.sessionFile, "w")` 原地截断重写——写到一半断电或崩溃，整份会话历史当场报废；`listAll()` 列会话列表必须遍历打开磁盘上所有 `.jsonl` 逐行解析。
- **`leafId` 只存在内存里，进程一重启就发生“幽灵分支漂移”**：
  `branch(branchFromId)`（`L1618-1623`）和 `resetLeaf()`（`L1630-1632`）**只改内存私有变量 `this.leafId`，不落盘任何记录**！下次重启执行 `_buildIndex()`（`L1128-1132`）时，循环读到文件最后一行无脑执行 `this.leafId = entry.id`——用户在分支 A 切回历史节点准备思考、重启了一下客户端，指针就静默跳回文件物理末尾的旧分支 B 了！
- **有损 LLM 摘要压缩（`CompactionEntry`）的“传话筒失真”与 100% 缓存击穿**：
  `compact()` 把 `firstKeptEntryId` 之前的真实历史压成一段 LLM 生成的 Markdown 摘要替换进上下文头部（`session-manager.ts:476-514`）。不仅瞬间击穿 100% 前缀 Prompt Cache、切断跨步加密推理链（尤其在 `isSplitTurn: true` 单轮腰斩压缩时，`compaction.ts:982-1022`），而且第二次、第三次压缩时摘要模型**只能看到上一次的有损 `<previous-summary>`**，几轮迭代后精确引用坐标、边界条件与原词全部退化为模糊幻觉。

---

## 2. 第二层：上游 2026 自救实验 `@earendil-works/pi-durable` 的得与失

在 `pi-mono/packages/durable`（36,565 LOC）与 `packages/chord`（87,061 LOC）中，`pi` 团队自己推翻了 `pi-coding-agent` 的存储模型：
- **做对了的四件事**（与 `chatter` 高度收敛）：
  1. **先原子落库后对外可见**：引入 `conversation.commit((tx) => ...)`，用 `node:sqlite`（`openNodeSqliteStorage`）将 `entries`、`tasks`、`submissions`、`documents` 放进同一个原子提交里；
  2. **无状态句柄**：`Conversation` 句柄不再持有内存消息数组，纯靠 `id` 标识；
  3. **持久化收件箱与任务所有权树**：待处理输入落入 `pi.inbox` / `submissions` 表；模型生成（`pi.generation`）与工具调用（`pi.tool`）建模为带父子 `owner` 关系的持久化 `Task`，进程在模型请求中途死掉重启后会计为一次失败尝试并按上限恢复或终止；
  4. **流式旁路**：高频流式增量走 `pi.live` 内存观察者，不每帧刷爆主转录表。

- **但为什么它多付出了 ~3,000 行本可避免的“异步抽象税”？（对 `chatter` 最关键的镜鉴）**
  翻开 `packages/chord/src/sqlite/node.ts:33-118`、`packages/durable/src/storage/sqlite/commit.ts:1-160` 与 `packages/durable/src/session/cached-storage.ts:1-140`，真相水落石出：
  1. 为了让同一套 `Storage` 接口既能跑本地 Node SQLite，又能跑**浏览器 IndexedDB** 和**远端网络 SQLite（Cloudflare / Turso，注释明写：`Over a remote SQLite every statement is a round trip while the write lock is held`）**，它把原本仅需 `10 µs` 的同步 `DatabaseSync` 强行包进了返回 `Promise` 的异步队列 **`SerialOperationQueue`**（甚至允许异步闭包跨 `await` 霸占连接队列！）。
  2. 一旦本地同步 SQLite 被套上异步 `Promise` 枷锁，V8 单事件循环 tick 内的天然原子性瞬间丧失！为了弥补异步往返与 `await` 交错，团队被迫手搓了：
     - **`writer.ts`**：异步 Group-Commit 攒批写队列；
     - **`CommitState`（`commit.ts`，485 行）**：先把一批事务涉及的所有 ID、文档和版本号批量预读进内存 `Map`，在 JS 内存里模拟数据库约束推进后再批量落表；
     - **`CachedStorage`（`cached-storage.ts`，379 行）**：在 V8 堆里常驻维护 `#conversations`（4096 LRU）、`#liveTasks`、`#awaited` 引用计数表、`#waits`、`#tasks`（256 LRU）、`#submissions`（256 LRU），甚至为了防异步读在 `await` 途中被新提交穿插污染，还得专门维护 **`#reads = new Map<Id, { count, version }>()` 在途读代数校验器**！
  3. 同时，它的单条 `Conversation` 依然是纯线性日志——`packages/durable/src/session/forks.ts:28-99` 执行分叉时必须铸造一个新的 `childConversationId` 并分页扫描把父会话名下所有 `Document` 逐一拷贝一份，远不如单 `Thread` 内无 `Branch` 实体的 `Attempt` 不可变父指针 DAG 干净。

---

## 3. 第三层：`OpenClaw` —— 297.5 万行生产代码的泥球奇观与 Vibe-Coding 犯罪现场

当缺乏清晰领域边界的架构遭遇病毒式社区扩张与 AI 辅助高频堆功能，会发生什么？`openclaw/src/`（`v2026.12.7`）给出了震撼业界的实测答案：**单 `src/` 目录 31,106 个 `.ts` 文件、总计 703.6 万行代码（剔除测试后仍有 15,353 个生产文件、297.5 万行生产代码）**。

```mermaid
flowchart TD
  subgraph Channels["29 内置 + 50+ 扩展不可信 IM 渠道"]
    IM["WhatsApp / Telegram / Discord / WeChat / Slack / iMessage / ..."]
  end

  subgraph VolatileRAM["743 个 globalThis[Symbol.for('openclaw.*')] 易失全局可变单例"]
    CQ["command-queue.state.ts\n纯内存 Promise 车道链表 (崩溃 100% 蒸发)"]
    ER["ACTIVE_EMBEDDED_RUNS_BY_RUN_ID\n+ 内存 steeringQueue (崩溃 100% 蒸发)"]
    SubMem["Subagent 内存注册表\n4 套快照缓存 + 5 个二级内存索引\n(重启永不重建子执行!)"]
  end

  subgraph ImplodedPi["内爆分叉的 813 文件 Embedded Runner"]
    Params["RunEmbeddedAgentParams -> EmbeddedRunAttemptParams\n~200 个可选字段参数袋深层透传 6+ 层!"]
    Regex["21 条报错正则抠 Token + 493 行中英文限流正则\n+ NO_REPLY / HEARTBEAT_OK 字符串切正文"]
  end

  subgraph StorageMess["撕裂的存储与 365 个 Worker 线程风暴"]
    JSON["历史遗留 sessions.json / .jsonl / .lock 旁路文件锁"]
    SQLiteBlob["伪关系型 SQLite: *_json TEXT 整坨塞入\nsubagent_runs 无 status 列，靠 json_remove(24路径)"]
    Atomics["node:sqlite DatabaseSync 撞锁调 Atomics.wait 硬睡主线程\n-> 逼出 365 个 *.worker.ts + 20 个 doctor-session-sqlite 抢救脚本!"]
  end

  IM --> CQ --> ER --> Params --> Regex
  ER --> SubMem
  Params --> JSON
  Params --> SQLiteBlob --> Atomics
```

### 3.1 内爆式分叉与并发/崩溃控制面的彻底失守

1. **把 `pi` 栈吞进体内炸成近千个碎片文件**：
   OpenClaw 早期直接调 `@mariozechner/pi-coding-agent`；随着到处打补丁，干脆将其内部 fork 并炸裂开来——原 `pi-embedded-runner/` 裂变为 `src/agents/embedded-agent-runner/` 下的 **813 个 `.ts` 文件**；原单文件 `SessionManager` 炸成了 `src/agents/sessions/` 下 **80+ 个 `session-manager-*.ts` 文件**；`src/plugin-sdk/agent-core.ts:55-65` 里甚至留着调了就直抛 `PluginCapabilityRemovedError` 的僵尸 `compact()` 导出。
2. **控制面 100% 悬在易失 RAM 闭包上，守护进程重启即全面失忆**：
   - `src/process/command-queue.state.ts:23-25, 184-191` 将 `main`、`cron`、`subagent`、`session:<key>` 等所有调度车道全部存在 `globalThis[Symbol.for("openclaw.commandQueueState")]` 的内存链表里，链表节点直接存裸 JS 闭包 `task: () => Promise<unknown>`。
   - 一旦进程崩溃或更新重启：**所有排队命令 100% 蒸发**；`ACTIVE_EMBEDDED_RUNS_BY_RUN_ID` 与运行中途注入的 `steer` 消息 **100% 蒸发**；甚至连后台运行中的子智能体也直接断链弃疗——`src/agents/subagents/registry/subagent-registry-restore.ts:9` 顶部注释毫不掩饰地写着：
     ```ts
     /** Hydration preserves task history; a restarted process never reconstructs child execution. */
     ```

### 3.2 SQLite 使用审计：把 JSON 文件硬塞进 `TEXT` 列 + `Atomics.wait` 睡死主线程 + 365 个 Worker 爆炸

OpenClaw 虽然引入了内置 `node:sqlite` 的 `DatabaseSync`（配合 `sqlite-vec` 做记忆向量检索），但它在核心会话与任务状态上的用法堪称**反关系型灾难**：

1. **“搬家式伪关系型”——把旧 JSON 文件原封不动塞进 `*_json TEXT NOT NULL` 列**：
   为了逃离早期 `sessions.json`、`runs.json`、`jobs.json` 并发写坏文件的泥潭，OpenClaw 没有设计正交领域表，而是直接把整坨 JSON 塞进单列做整行 Read-Modify-Write：
   - `session_nodes`（`src/state/openclaw-agent-schema.sql:16-20`）：核心就是一列 `entry_json TEXT NOT NULL`；
   - `transcript_events`（`openclaw-agent-schema.sql:456-507`）：挂了一个 **18 行、每插入一行都要调 12 次 `json_valid` / `json_type` / `json_extract` 的沉重 `CHECK` 约束**；
   - **最离谱的 `subagent_runs` 表（`src/state/openclaw-state-schema.sql:1652-1661`）**：连 `status`、`started_at`、`ended_at`、`model` 列都没有，全塞在 `payload_json TEXT NOT NULL DEFAULT '{}'` 里！结果列表查询时为了不把几 MB 的 `resultText` 读进 V8 撑爆内存，`subagent-registry.store.sqlite.ts:107-250` 被迫在 SQL 里手写 `FROM json_each(payload_json)` 和 **`json_remove(payload_json, 24 个 JSON 路径)`** 做现场字符串剔骨手术，同时又在进程内存里养了 **4 套快照缓存 + 5 个二级内存索引**（`subagent-registry-state.ts:58-75`）！
2. **20 个 `doctor-session-sqlite*.ts` 组成的“数据迁移重症监护室”**：
   因为旧 `sessions.json`（早期甚至直接存宿主机绝对路径）、散落磁盘的未引用 `.jsonl`、插件延迟迁移存储（`DeferredPluginSessionImport`）、`openclaw-state.sqlite` 与每 Agent 独立的 `openclaw-agent.sqlite`（跨库无事务！）长期并存互搏，仓库里竟然专门长出了 `src/infra/state-migrations.doctor.ts`（**2,880 行**）和 `src/commands/doctor-session-sqlite.ts`（**1,379 行**，外加 **15 个 `doctor-session-sqlite-*.ts` 伴生抢救模块**）专门用来给用户修坏掉的会话状态库！
3. **`Atomics.wait` 主线程硬睡与 365 个 `*.worker.ts` 线程文件大爆炸**：
   在 `src/infra/sqlite-wal.ts:246-251` 中，遇到 `SQLITE_BUSY` 时代码竟然在当前线程直接调 `Atomics.wait(JOURNAL_MODE_RETRY_SLEEP, 0, 0, ...)` **同步阻塞硬睡**！加上在主线程对几十 MB 的 `*_json` 大列做同步读写和跨进程 `.lock` 文件 `lstatSync` 轮询，Node.js 主事件循环频繁冻结（连审计当天的最新 `HEAD` 提交 `#217485` 都在修 `keep the Sessions sidebar responsive during unrelated storage waits`！）。为了不卡死 UI 与网关，团队被迫把一个个存储操作拆成 `*.kernel.ts`（128 个）+ `*.worker.ts`（**365 个 Worker 文件**！），把单机守护进程异化成了跨数百个 Worker 搬运 JSON 文本的庞然怪物。

### 3.3 五大教科书级 Vibe-Coding 与结构性安全铁证

1. **~200 字段的超级参数袋深层透传（Option-Bag Sprawl）**：
   `RunEmbeddedAgentParams`（`src/agents/embedded-agent-runner/run/params.ts:45-262`）堆了 **140+ 个顶层字段**（混杂着 `hasRepliedRef?: { value: boolean }` 可变盒子、`@deprecated sessionFile`、`enforceFinalTag` 等）；传给下一层 `EmbeddedRunAttemptParams`（`run/types.ts:85-313`）又往上叠了 ~85 个字段（**合计近 200 个字段**），返回 `EmbeddedRunAttemptResult`（`L330-545`）再吐出 **~95 个散装布尔位与可选字段**！
2. **全仓 743 个 `globalThis[Symbol.for("openclaw.*")]` 隐式全局单例**：
   因模块循环依赖与打包分块导致单例分裂，全仓生产代码疯狂调用 `resolveGlobalSingleton(Symbol.for("openclaw...."))` 注册了 **743 个全局可变单例**，把队列、活跃运行表、SQLite 连接池、文件系统全部挂在 `globalThis` 上。
3. **全仓 3,204 处裸 `catch {}` 静默吞错（连安全策略模块都在吞！）**：
   例如 `src/agents/agent-tools.policy.ts:550-555` 加载渠道权限插件抛错时直接 `catch { plugin = null; }` 静默回退；`subagent-registry-restore.ts:50` 直接 `.catch(() => {})` 吞掉子智能体恢复异常。
4. **叹为观止的正则外科手术（匹配中文自然语言报错 & 魔术口令切正文）**：
   - `context-overflow-observation.ts:15-77` 用 **21 条正则表达式**从英文报错字符串里抠 Token 数字来算自动压缩预算；
   - `src/agents/failover/message-patterns.ts:114-115`（493 行）靠正则匹配英文 `"You've hit your limit · resets 5pm"` 和中文 **`"已达到每[日周月天]使用上限"`** 来决定是否切换备用账号！
   - `src/auto-reply/tokens.ts` 让大模型在正式回复里直接输出魔术字符串 `"NO_REPLY"` 或 `"HEARTBEAT_OK"`，再用正则 `rawText.replace(/[\r\n]\s*NO_REPLY\s*$/iu, "")` 从正文尾巴上硬切掉！
5. **把宿主机裸 Shell 与 29+ 不可信 IM 渠道关进同一间屋子，再写 1.4 万行黑名单补丁**：
   向直连公网群聊/私聊的 Agent 开放宿主机 Shell（`bash-tools.exec-host-gateway.ts` 1,243 行 + `src/infra/exec-*.ts` 12,730 行），然后试图靠静态切分 Shell 字符串、`safeBins` 白名单、甚至**调另一个 LLM 自动审批 Shell 命令（`defaultExecAutoReviewer`）**以及带 `skipAuth: true` 查远程 ClawHub 技能信誉来防注入逃逸——这是结构性的能力边界崩塌。

---

## 4. 对 `chatter` 架构设计的直接启示

1. **绝不重走“先用扁平 `.jsonl` + 内存 `Map` 凑合，日后再往 SQLite `TEXT` 列搬家”的老路**：OpenClaw 20 个 `doctor-session-sqlite` 抢救脚本和 365 个 Worker 线程证明，存储与领域原语的第一颗扣子扣错，后面就是百万行级的迁移火葬场。
2. **保持 `node:sqlite` `DatabaseSync` 事务接口 100% 同步（严禁像 `pi-durable` 那样为了虚幻的浏览器/远端兼容性套上异步 `Promise` 外壳，也严禁像 OpenClaw 那样在单列塞几 MB JSON 或调 `Atomics.wait`）**：只要严守“大载荷（网页快照、计算产物）走外部不可变引用存储，SQLite 只存结构化控制列与几十 KB 级结算元数据，且事务闭包内零 `await`”，单线程同步 WAL 事务永远保持在 `10~50 µs` 量级，既不卡事件循环，也零 Worker 线程开销、零内存影子缓存税。
3. **坚持无损冷折叠（[`../context-folding-design.md`](../context-folding-design.md)）而非 `pi-coding-agent` 式的有损 LLM `CompactionEntry` 覆写**：绝不用摘要替换历史前缀，保护前缀缓存与认识论原词保真。

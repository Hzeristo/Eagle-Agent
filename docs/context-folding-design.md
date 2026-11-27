# 可逆上下文折叠（Context Folding）与前缀缓存经济学设计

状态：Accepted（实现前终审锁定版）  
日期：2026-11-26  
关联文档：`docs/technical-route.md`、`docs/agent-memory-reference.md`、`docs/context-management-report.md`  

---

## 1. 设计目标与五条硬边界

本设计解决长程 Personal Agent 会话中工具原始返回、多跳探索过程与历史推理链持续累积导致的 **输入成本膨胀、KV Prefix Cache 击穿、以及长窗口注意力稀释（Context Anxiety）**，严格遵守以下五条不变量：

1. **`turns.jsonl` 真源与本地快照不可变**：已封存的 `turn.committed` 原生记录与 `SnapshotStore`（`web-documents/`）原样保存，绝不做原地覆写或破坏性 `session.compact()`。折叠纯粹是**出站请求组装层的确定性视图投影**。
2. **只折「中间探索轨迹」，绝不摘要「对话正文」**：历史轮次中的用户原话与模型终态回答（`final_answer` / 终态 `model_output`）100% 逐字保留。任何摘要模型均不得改写对话正文，从根源杜绝文风坍缩（Style Collapse）与多条件精密判断的语义漂移。
3. **只做轮间折叠（Cross-Turn Only），轮内严格只追加**：单轮工具循环（`interactionIndex = 0 .. k`）内部 100% append-only，仅在每轮新请求起点（`interactionIndex === 0`）评估水位线。
4. **前缀字节单调冻结（Prefix-Cache First）**：水位线只进不退；任何轮次一旦进入冷区，其折叠后的字节表示即永久锁定，后续异步任务或二次换挡均不得篡改已冻结冷轮的前缀字节。
5. **双后端原生协议合法且防音色污染**：冷轮清理必须同时满足 OpenAI Responses 与 Gemini Interactions 的协议校验（不留孤儿 `call_id`，不留缺 `thought_signature` 的裸 `function_call`），且折叠说明不得混入无相位标记的助手正文槽位污染后续生成文风。

---

## 2. 零折叠基线修复（消除隐式破缓存源）

在启用任何折叠之前，先消除当前请求组装中的两处隐式缓存击穿：

1. **顶层指令全轮次字节恒定化（消除 Turn 2 Token-0 突变）**
   - **现状问题**：`buildSessionInstructions(hasHistory)` 在第 1 轮仅发送 `# System`，第 2 轮起拼接 `# System + "\n\n" + # Following`。由于顶层指令位于前缀 Token 0，第 2 轮必然导致第 1 轮（含首轮拉取的数万 token 工具文本）KV 缓存 100% 失效重算。
   - **锁定规则**：只要用户未在磁盘上修改 `prompts/` 文件，从第 1 轮第 0 次请求起即发送恒定的完整顶层指令（当 `# Following` 非空时首轮起即合并，保持同一会话跨轮逐字节一致）。
2. **OpenAI 会话级 `prompt_cache_key` 路由绑定**
   - **锁定规则**：OpenAI 请求注入由 `sessionId` 派生的单向哈希键 `sha256("mas-chat-cache:" + sessionId).slice(0, 32)`，引导上游分布式推理节点将该会话的多轮追问与同轮续跑路由至同一热缓存副本。

---

## 3. 缓存盈亏算术、计量口径与单调水位线

### 3.1 盈亏平衡不等式

设缓存命中输入单价为原价的 $C$（OpenAI 约 $C = 0.1$，Gemini 隐式缓存约 $C \in [0.1, 0.25]$），未命中原价为 $1.0$。设热区保留长度为 $H$，热区前已退居背景的可压缩脚手架长度为 $B$，后续还将发起 $M$ 次模型请求（含同轮工具续跑）：

- **保持不折的累计前缀成本**：$C \cdot M \cdot (B + H)$
- **此刻触发折叠的累计成本**（当次重算新前缀 $H$，后续 $M-1$ 次命中新缓存）：$1.0 \cdot H + C \cdot (M - 1) \cdot H$
- **折叠省钱的充要条件**：
  $$(1 - C) H < C \cdot M \cdot B \quad \text{（当 } C = 0.1 \text{ 时即 } M \cdot B > 9 H \text{）}$$

推论：逐轮滑动窗口会导致每轮支付 $1.0 H$ 全价重算，账单反增数倍；唯有采用**单调分块换挡（Monotonic Epoch Folding）**，在冷区冗余累积到足够规模时一次性清场，才能在 2–3 次后续请求内迅速回本。

### 3.2 脚手架字符计量口径（剔除不透明密码学字段）

实测表明，Gemini 的 `ThoughtStep.signature` 与 OpenAI 的 `reasoning.encrypted_content` 为不透明 base64 密文块（纯聊天 0 工具单轮 `signature` 即可达 `47k–71k` base64 字符）。若直接对原生对象做 `JSON.stringify` 计数，会严重扭曲真实明文体量。

- **锁定计量规则**：
  - **`toolPayloadChars(turn)`**：仅统计该轮所有工具调用参数（`arguments` / `action`）与工具返回载荷（`function_call_output.output`、`FunctionResultStep.result` 及托管工具结果）的序列化明文字符数；
  - **`scaffoldingChars(turn)`**：`toolPayloadChars(turn)` + 可见思考摘要文本（`reasoning.summary[].text` / `thought.summary[].text`）+ 中间 `commentary` 消息文本字符数；**严格排除 `signature` 与 `encrypted_content` 字段**。

### 3.3 近期工作集保留（Working-Set Retention）与配置阈值

摒弃针对特定站点/文类的硬编码特判，采用完全工具无关的工作集定义：

- **外部唯一可配水位线**：
  - `.env` 配置项 `MAS_CHAT_FOLD_TRIGGER_CHARS=180000`（设为 `off` 可彻底关闭折叠做对照实验；实测中日文台本约 `1.4~1.9` 字符/token，默认 `180,000` 明文字符对应候选冷区约 `95k–125k` tokens，叠加热工作集后总输入稳定控制在 `140k–185k` tokens，避免越过 Gemini `200k` 输入单价翻倍悬崖）。
- **代码内部校准常量**（导出具名常量供单测注入验证，不暴露进 `.env`）：
  - `HOT_TURNS = 2`：无条件完整保留最近 2 个已完成轮次；
  - `HEAVY_WORKING_SET_CHARS = 20_000` + `MAX_ANCHOR_AGE_TURNS = 6`：在已完成路径上，若最近一次 `toolPayloadChars >= 20,000` 的「重型上下文锚点轮」距当前已完成末尾不超过 `6` 轮，则自该锚点轮起至末尾均纳入热工作集不予折叠（防止几千字符的顺手目录查询将 `40k` 字符的主干在读文本顶出缓存；同时超过 6 轮未更新重型材料后允许远古大轮自然退入冷区）；
  - `DIGEST_PREWARM_MIN_CHARS = 12_000` / `DIGEST_PREWARM_MIN_CALLS = 3`：触发轮末后台预热 Layer 2 轨迹札记的门槛。

### 3.4 单调水位线推进算法（`foldedThroughTurnId`）

仅在 `start()`（`interactionIndex === 0`）组装历史时对已完成祖先路径 `T_1 .. T_m` 执行：

1. 读取父轮 `configuration.foldedThroughTurnId` 作为上一水位线下标 $e_{\text{prev}} \in [0, m]$（`null` 对应 `0`）；
2. 计算热工作集起点下标 $h_{\text{start}} = \max\bigl(e_{\text{prev}} + 1,\; \min(m - \text{HOT\_TURNS} + 1,\; a_{\text{anchor}})\bigr)$，其中 $a_{\text{anchor}}$ 为距末尾 $\le 6$ 轮内的最新重型锚点轮下标（若无则为 $+\infty$）；
3. 累加候选冷区 $(e_{\text{prev}}, h_{\text{start}})$ 内各已完成轮的 `scaffoldingChars` 得 $B_{\text{chars}}$；
4. 若折叠未关闭且 $h_{\text{start}} - 1 > e_{\text{prev}}$ 且 $B_{\text{chars}} \ge \text{FOLD\_TRIGGER\_CHARS}$，推进水位线至 $e_{\text{next}} = h_{\text{start}} - 1$（对应 `T_{e_next}.turnId`）；否则保持 $e_{\text{next}} = e_{\text{prev}}$；
5. 将决定的 `foldedThroughTurnId` 写入本轮 `configuration` 快照（随 `inflight.json` 与 `turn.committed` 持久化），确保同轮最多 24 次工具续跑、断线 `attach`、以及后续 `retry` / `edit` / `fork` 100% 重建同一前缀。

```text
Epoch 0: [Static Instructions + Tools] + [Full(T1 .. T5)]
Epoch 1: [Static Instructions + Tools] + [Fold(T1 .. T4)] + [Full(T5 .. T6)]
Epoch 2: [Static Instructions + Tools] + [Fold(T1 .. T4)] + [Fold(T5 .. T9)] + [Full(T10 .. T11)]
                                         ╰──────┬──────╯
                                 与 Epoch 1 逐字节完全一致，永不二次破缓存
```

---

## 4. 保正文的双层轨迹折叠架构

### 4.1 Layer 1：确定性机械去壳（Mechanical Provenance Stub）

纯函数即时生成，零模型调用，处理轻量单步调用并充当全局兜底。精确保留三项路由信息：
1. **工具与动作**：`baka_tsuki (search | index | read)`、`read_web`、`web_search`、`code_interpreter`；
2. **精确坐标与状态**：顺序读取的页面/URL 与 `lines X–Y of N`；检索扫描数、关键词与命中页 `match_lines`；失败错误码；
3. **可逆重读路标**：指明完整快照仍在本地 `SnapshotStore` 缓存中，若后续追问需核对未摘引原句，可按原目标与行号零网络延迟重读。

### 4.2 Layer 2：轮末异步预热「差量事实札记」（Extractive Trajectory Digest）

解决多跳复杂寻路轮退入冷区后的“过程失忆”问题，同时严防小模型污染主模型的推理与文风：

1. **触发与执行时机（主链路零阻塞）**：
   - 在 `SessionService` 轮次 `completed` 释放运行锁后（与 `autoTitler` 并列的 fire-and-forget 旁路任务），若本轮 `toolPayloadChars >= 12,000` 或工具调用次数 `>= 3`，且对应后端配置了轻量旁路模型（直接复用 `GEMINI_TITLE_MODEL` / `OPENAI_TITLE_MODEL`，设为 `off` 则跳过），异步调用该轻量模型生成本轮 `digest`；
2. **严格的「档案管理员」提取约束（严禁价值判断与重复总结）**：
   - 向旁路模型提供本轮 `userText`、机械工具轨迹摘要、工具返回切片/中间可见思考，以及**本轮已成文的 `final_answer`**；
   - Prompt 硬性限定：**只做差量客观事实台账（`<= 600` 字符纯平实清单）**——记录查核过的具体出处坐标、已排除的无关篇章/未命中项、以及工具返回或思考中发现但**未写进 `final_answer` 的具体事实细节/原词注音/行号锚点**；严禁复述 `final_answer` 已有论点，严禁做任何文学赏析、心理归因或评价性发挥。
3. **持久化真源与不可变锁（`turn.digest` 记录）**：
   - 生成的札记以追加记录 `{ schemaVersion: 3, kind: "turn.digest", sessionId, turnId, at, digest }` 写入该会话 `turns.jsonl`（每重型轮至多 1 行 ~400 字节；不依赖 `index.sqlite` 保存唯一真源，删库重建或跨机迁移 `turns.jsonl` 均零丢失，且双运行时无需耦合 SQLite 查询）；
   - **防破缓存不可变锁**：`SessionStore.setTurnDigest` 在锁内检查该会话所有已封存及进行中轮次的 `configuration.foldedThroughTurnId`——若目标 `turnId` **已被任何既有轮次纳入冷区折叠过**（例如极端情况下后台预热慢于数轮后的换挡，换挡时已按 Layer 1 封存出站），则静默丢弃迟到的 `turn.digest`，确保任何已出站冷轮字节永不发生事后突变。

---

## 5. 双后端对称冷轮塌缩与防音色污染契约

冷轮 `T_k`（`k <= e_next` 且 `status === "completed"`）在两家后端均**彻底卸除中间推理块与全部工具调用/结果对**，但折叠说明的落点严格遵循各家原生角色/相位语义，防止模型模仿折叠标记：

### 5.1 OpenAI Responses（`packages/runtime-openai`）

OpenAI 原生区分 `commentary`（过程工作笔记）与 `final_answer`（正式回复）：
1. 原样保留 `T_k.inputItems`（用户消息）；
2. 移除 `T_k.outputItems` 中的全部 `reasoning`（含已因前文裁剪失效的 `encrypted_content`）、中间 `commentary`、托管工具项及 `function_call` / `function_call_output`；
3. **仅当 `T_k` 发生过任何本地或托管工具调用时**，插入 1 条 `EasyInputMessage`（若 0 工具调用则不插入任何占位消息）：
   ```json
   {
     "type": "message",
     "role": "assistant",
     "phase": "commentary",
     "content": "<folded_tool_trace>\nCalls: ...\nNotes: ...\n(Snapshots remain cached locally; call read_web/baka_tsuki again if exact unquoted lines are needed.)\n</folded_tool_trace>"
   }
   ```
4. 原样保留 `T_k.outputItems` 中所有 `phase === "final_answer"` 的原生 `message` 项（若历史记录无显式 `phase` 则保留最后一条 `message` 项，含原装 `id` 与 `annotations`）。

### 5.2 Gemini Interactions（`packages/runtime-gemini`）

Gemini 的 `ModelOutputStep` **没有 `phase` 字段**（全部视为模型正式回复文本），且 `FunctionCallStep` 强依赖前序 `ThoughtStep.signature`（单独删 `thought` 留 `function_call` 会触发 `400 missing thought_signature`）：
1. 移除 `T_k.outputItems` 中的全部 `ThoughtStep`、`FunctionCallStep`、`FunctionResultStep` 及托管工具 Step（整轮退化为无工具签名的普通历史对话轮）；
2. **绝不将 `<folded_tool_trace>` 塞入 `ModelOutputStep`**（否则经过数个冷轮后，Gemini 极易通过 in-context few-shot 在正式回答开头模仿输出 `<folded_tool_trace>` 污染文风）；
3. 若 `T_k` 发生过工具调用，在出站副本中将 `<folded_tool_trace>...</folded_tool_trace>` 作为独立文本块追加于 `T_k` 末条 `user_input.content` 尾部（标明系该轮已归档工具核查记录）；若 `T_k` 为 0 工具轮，则 `user_input` 原字不动；
4. 原样保留 `T_k.outputItems` 中的终态 `ModelOutputStep`（当多段工具交互产生过中间过渡 `model_output` 时，仅保留最后一次工具结果之后的终态 `model_output` Step，保持助手回答文本 100% 纯净原装）。

> **实测结论（2026-11-26）**：已通过官方 `generativelanguage.googleapis.com` 在线烟测（`GEMINI_LIVE_TEST=1 pnpm smoke:gemini --context-folding --disconnect-once`，主模型 `gemini-4-carbon/high` + 旁路 `gemini-4-hydrogen`）完成四轮端到端验证：第 1 轮本地 `baka_tsuki` 三步续跑并在断线后经 `inflight.json` 恢复，旁路生成自动标题与 458 字无损 `turn.digest`；第 4 轮在 `store: true` 无 `previous_interaction_id` 下重放「冷区剥离 `thought`/工具 + `<folded_tool_trace>` 附注 + 纯 `model_output`」与「热区带完整密码学签名 Step」的混合前缀一次通过，准确召回冷区归档子页面数（`199`）与热区口令，同时抓出并修复了旁路推理模型内部 `thought` token 共享 `max_output_tokens` 导致的句末截断（旁路 `digest` 放宽至 `4096` token 上限，正文仍由提示词与 `600` 字符清洗器收口）。

---

## 6. 验证清单

1. **首轮至多轮顶层指令字节恒等性**：未修改 Prompt 文件时，Turn 1 与 Turn 2+ 的 `instructions` / `system_instruction` 逐字节相等；OpenAI 请求携带确定性 `prompt_cache_key`。
2. **计量剔除密文签名 + 工作集锚点防误顶**：含 `50k` 字符 base64 `signature` 的纯聊天轮 `scaffoldingChars` 只计明文；`40k` 重型轮后接 3 轮纯聊天或 `5k` 轻量目录查询，重型轮仍受工作集保护不被折叠。
3. **单调二次换挡前缀逐字节不变性**：Epoch 1 推进至 Epoch 2 时，`Fold(T_1 .. T_{E_1})` 输出数组与 Epoch 1 完全 `deepEqual`；已进入冷区的轮次拒绝迟到的 `turn.digest` 写入。
4. **同轮多步工具续跑零中途折叠**：`interactionIndex = 0, 1, 2` 期间请求前缀严格只追加。
5. **双后端协议合法性、防音色污染与可逆重读**：验证 OpenAI 冷轮 `commentary` 与 Gemini 冷轮 `user_input` 附注结构（`model_output` 零污染）、`turns.jsonl` 持久化 `turn.digest` 跨重启/Fork 继承、以及 `MAS_CHAT_FOLD_TRIGGER_CHARS=off` 一键旁路。

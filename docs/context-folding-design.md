# 可逆上下文折叠（Context Folding）与前缀缓存经济学设计

状态：Accepted（实现前终审锁定版）  
日期：2026-11-26  
关联文档：[technical-route.md](./technical-route.md)、[agent-memory-reference.md](./agent-memory-reference.md)、[agent-event-architecture.md](./agent-event-architecture.md)  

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

1. **顶层指令单帧内逐字节恒定化（废除 `# Following` 拆分）**
   - **锁定规则**：物理废除早期 `# System` / `# Following`（`sessionFollowingInstruction`）双段拆分；每个线程从第 1 轮起直接冻结单一完整的顶层指令快照（`frozenInstructions`），确保同一上下文帧内跨轮次 Token-0 前缀逐字节一致。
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
  - `HEAVY_WORKING_SET_CHARS = 20_000` + `MAX_ANCHOR_AGE_TURNS = 6`：在已完成路径上，若最近一次 `toolPayloadChars >= 20,000` 的「重型上下文锚点轮」距当前已完成末尾不超过 `6` 轮，则自该锚点轮起至末尾均纳入热工作集不予折叠（防止几千字符的顺手目录查询将 `40k` 字符的主干在读文本顶出缓存；同时超过 6 轮未更新重型材料后允许远古大轮自然退入冷区）。

### 3.4 单调水位线推进算法（`foldedThroughTurnId`）

仅在 `start()`（`interactionIndex === 0`）组装历史时对已完成祖先路径 `T_1 .. T_m` 执行：

1. 读取父轮 `configuration.foldedThroughTurnId` 作为上一水位线下标 $e_{\text{prev}} \in [0, m]$（`null` 对应 `0`）；
2. 计算热工作集起点下标 $h_{\text{start}} = \max\bigl(e_{\text{prev}} + 1,\; \min(m - \text{HOT\_TURNS} + 1,\; a_{\text{anchor}})\bigr)$，其中 $a_{\text{anchor}}$ 为距末尾 $\le 6$ 轮内的最新重型锚点轮下标（若无则为 $+\infty$）；
3. 累加候选冷区 $(e_{\text{prev}}, h_{\text{start}})$ 内各已完成轮的 `scaffoldingChars` 得 $B_{\text{chars}}$；
4. 若折叠未关闭且 $h_{\text{start}} - 1 > e_{\text{prev}}$ 且 $B_{\text{chars}} \ge \text{FOLD\_TRIGGER\_CHARS}$，推进水位线至 $e_{\text{next}} = h_{\text{start}} - 1$（对应 `T_{e_next}.turnId`）；否则保持 $e_{\text{next}} = e_{\text{prev}}$；
5. 将决定的 `foldedThroughTurnId` 写入本轮 `configuration` 快照（随 `inflight.json` 与 `turn.committed` 持久化），确保同轮最多 24 次工具续跑、断线恢复、以及后续人工 `rewind` 指针回退或续聊 100% 重建同一前缀。

```text
Epoch 0: [Static Instructions + Tools] + [Full(T1 .. T5)]
Epoch 1: [Static Instructions + Tools] + [Fold(T1 .. T4)] + [Full(T5 .. T6)]
Epoch 2: [Static Instructions + Tools] + [Fold(T1 .. T4)] + [Fold(T5 .. T9)] + [Full(T10 .. T11)]
                                         ╰──────┬──────╯
                                 与 Epoch 1 逐字节完全一致，永不二次破缓存
```

---

## 4. 保正文的零旁路确定性轨迹折叠架构（退役 `turn.digest` 旁路 LLM）

### 4.1 确定性机械去壳与按需链式召回（Mechanical Provenance Stub + `recall`）

纯函数即时生成，**零旁路模型调用、零事后修改 `turns.jsonl`**（Slice 5.7 起正式物理删除双端 `title.ts`、`turn.digest`、`session.titled` 与 `titleModel`）：
1. **重度调查前置分流**：多跳跨源检索本身下沉至隔离 Subagent `Thread` 执行，主对话线程天然不再堆积冗长工具脚手架；
2. **精确坐标与状态路标**：通过 `ProtocolToolSpec` 纯函数生成紧凑调用存根（如页面/URL、`doc:<snapshotId>`、`artifact:<thread>/<file>`、行号区间与检索关键词）；
3. **可逆重读提示（`foldHint`）**：指明完整快照与原始轮次仍在本地 `SnapshotStore` 与 `turns.jsonl` 中，后续若需核对未摘引原句，直接按需调用 `recall("doc:...")` 或 `recall("turn:<threadId>/<turnId>")` 零网络延迟读取。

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
     "content": "<folded_tool_trace>\nCalls: ...\n(Snapshots & raw turns remain stored locally; call recall(\"doc:...\") or recall(\"turn:...\") if exact unquoted lines are needed.)\n</folded_tool_trace>"
   }
   ```
4. 原样保留 `T_k.outputItems` 中所有 `phase === "final_answer"` 的原生 `message` 项（若历史记录无显式 `phase` 则保留最后一条 `message` 项，含原装 `id` 与 `annotations`）。

### 5.2 Gemini Interactions（`packages/runtime-gemini`）

Gemini 的 `ModelOutputStep` **没有 `phase` 字段**（全部视为模型正式回复文本），且 `FunctionCallStep` 强依赖前序 `ThoughtStep.signature`（单独删 `thought` 留 `function_call` 会触发 `400 missing thought_signature`）：
1. 移除 `T_k.outputItems` 中的全部 `ThoughtStep`、`FunctionCallStep`、`FunctionResultStep` 及托管工具 Step（整轮退化为无工具签名的普通历史对话轮）；
2. **绝不将 `<folded_tool_trace>` 塞入 `ModelOutputStep`**（否则经过数个冷轮后，Gemini 极易通过 in-context few-shot 在正式回答开头模仿输出 `<folded_tool_trace>` 污染文风）；
3. 若 `T_k` 发生过工具调用，在出站副本中将 `<folded_tool_trace>...</folded_tool_trace>` 作为独立文本块追加于 `T_k` 末条 `user_input.content` 尾部（标明系该轮已归档工具核查记录）；若 `T_k` 为 0 工具轮，则 `user_input` 原字不动；
4. 原样保留 `T_k.outputItems` 中的终态 `ModelOutputStep`（当多段工具交互产生过中间过渡 `model_output` 时，仅保留最后一次工具结果之后的终态 `model_output` Step，保持助手回答文本 100% 纯净原装）。

> **实测结论（2026-11-26 归档验证）**：已在官方 `generativelanguage.googleapis.com` 完成四轮端到端验证：在 `store: true` 无 `previous_interaction_id` 下重放「冷区剥离 `thought`/工具 + `<folded_tool_trace>` 附注 + 纯 `model_output`」与「热区带完整密码学签名 Step」的混合前缀一次通过，准确保持 `model_output` 零污染与热区上下文连贯性。

---

## 6. 验证清单

1. **首轮至多轮顶层指令字节恒等性**：同一上下文帧内 Turn 1 与 Turn 2+ 的 `instructions` / `system_instruction` 逐字节相等；OpenAI 请求携带确定性 `prompt_cache_key`。
2. **计量剔除密文签名 + 工作集锚点防误顶**：含 `50k` 字符 base64 `signature` 的纯聊天轮 `scaffoldingChars` 只计明文；`40k` 重型轮后接 3 轮纯聊天或 `5k` 轻量目录查询，重型轮仍受工作集保护不被折叠。
3. **单调二次换挡前缀逐字节不变性与幂等律**：Epoch 1 推进至 Epoch 2 时，`Fold(T_1 .. T_{E_1})` 输出数组与 Epoch 1 完全 `deepEqual`，且二次折叠严格幂等。
4. **同轮多步工具续跑零中途折叠**：`interactionIndex = 0, 1, 2` 期间请求前缀严格只追加。
5. **双后端协议合法性、防音色污染与可逆重读**：验证 OpenAI 冷轮 `commentary` 与 Gemini 冷轮 `user_input` 附注结构（`model_output` 零污染）、`SteerTurnPart` 原文保留，以及 `MAS_CHAT_FOLD_TRIGGER_CHARS=off` 一键旁路。

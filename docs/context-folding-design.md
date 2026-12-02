# 可逆上下文折叠（Context Folding）与前缀缓存经济学规范

状态：Architecture Locked（Schema v5.0）  
关联文档：[daemon-architecture-design.md](./daemon-architecture-design.md)、[agent-memory-design.md](./agent-memory-design.md)、[technical-route.md](./technical-route.md)

---

## 1. 五条硬边界

1. **`turns.jsonl` 真源与快照不可变**：`turn.committed` 原生记录与 `SnapshotStore`（`web-documents/`）原样保存，不做有损 `compact()` 覆写；折叠纯属**出站请求组装层的确定性视图投影**。
2. **只折「中间探索脚手架」，100% 保留「对话正文与转向原话」**：历史轮次中的用户原话、轮内 `<steer_update>`（`SteerTurnPart`）与终态回答（`final_answer` / 终态 `model_output`）逐字保留，零旁路摘要 LLM 介入。
3. **只做轮间折叠（Cross-Turn Only）**：单轮工具循环（`interactionIndex = 0 .. k`）内严格只追加，仅在新轮起点（`interactionIndex === 0`）评估水位线。
4. **水位线单调冻结（Prefix-Cache First）**：`foldedThroughTurnId` 只进不退；一旦某轮进入冷区，其折叠字节永久锁定，顶层 `frozenInstructions` 亦保持逐字节恒定。
5. **双后端原生协议合法且防文风污染**：不留孤儿 `call_id` 或缺 `thought_signature` 的裸 `function_call`，且折叠路标绝不混入无相位标记的助手正式正文槽位。

---

## 2. 缓存盈亏算术、计量口径与单调水位线

### 2.1 盈亏平衡不等式

设缓存命中输入单价为原价的 $C$（OpenAI 约 $0.1$，Gemini 约 $[0.1, 0.25]$），热区保留长度为 $H$，候选冷区脚手架长度为 $B$，后续还将发起 $M$ 次模型请求：
- 不折叠累计前缀成本：$C \cdot M \cdot (B + H)$
- 此刻折叠累计成本（当次重算新前缀 $H$，后续 $M-1$ 次命中新缓存）：$1.0 \cdot H + C \cdot (M - 1) \cdot H$
- **折叠省钱充要条件**：
  $$(1 - C) H < C \cdot M \cdot B \quad \text{（当 } C = 0.1 \text{ 时即 } M \cdot B > 9 H \text{）}$$

逐轮滑动窗口会导致每轮支付 $1.0 H$ 全价重算；唯有在冷区冗余累积过阈值时**单调分块换挡**，才能在 2–3 次请求内回本。

### 2.2 脚手架计量口径（剔除密码学密文字段）

Gemini `ThoughtStep.signature` 与 OpenAI `reasoning.encrypted_content` 单轮可达数十 KB base64 密文，计量时严格排除：
- **`toolPayloadChars(turn)`**：该轮所有工具调用参数与工具返回载荷的序列化明文字符数；
- **`scaffoldingChars(turn)`**：`toolPayloadChars(turn)` + 可见思考摘要文本 + 中间 `commentary` 文本字符数（**不含 `signature` 与 `encrypted_content`**）。

### 2.3 工作集保留常量与水位推进算法（`foldedThroughTurnId`）

- **外部阈值**：`MAS_CHAT_FOLD_TRIGGER_CHARS=180000`（设为 `off` 关闭折叠；`180k` 明文字符叠加工作集稳定控制在 Gemini `200k` 阶梯涨价线以内）。
- **内部工作集保护常量**：
  - `HOT_TURNS = 2`：无条件完整保留最近 2 个已完成轮次；
  - `HEAVY_WORKING_SET_CHARS = 20_000` + `MAX_ANCHOR_AGE_TURNS = 6`：若距末尾 `<= 6` 轮内存在 `toolPayloadChars >= 20,000` 的重型锚点轮，自该锚点轮起至末尾均纳入热工作集不折叠。
- **推进步骤**（仅在 `interactionIndex === 0` 对已完成祖先路径 `T_1 .. T_m` 执行）：
  1. 读取父轮 `foldedThroughTurnId` 下标 $e_{\text{prev}} \in [0, m]$；
  2. 计算热区起点 $h_{\text{start}} = \max\bigl(e_{\text{prev}} + 1,\; \min(m - \text{HOT\_TURNS} + 1,\; a_{\text{anchor}})\bigr)$；
  3. 累加候选冷区 $(e_{\text{prev}}, h_{\text{start}})$ 的 `scaffoldingChars` 得 $B_{\text{chars}}$；
  4. 若未关闭折叠且 $h_{\text{start}} - 1 > e_{\text{prev}}$ 且 $B_{\text{chars}} \ge \text{FOLD\_TRIGGER\_CHARS}$，推进 $e_{\text{next}} = h_{\text{start}} - 1$，否则保持 $e_{\text{prev}}$；将 `foldedThroughTurnId` 持久化至本轮 `configuration` 快照。

---

## 3. 零旁路机械路标与双后端冷轮塌缩契约

冷轮 `T_k`（`k <= e_next` 且 `status === "completed"`）通过 `ProtocolToolSpec` 纯函数即时生成紧凑调用坐标存根（含 `doc:<id>`、`artifact:<thread>/<file>`、行区间与按需 `recall(...)` 重读提示），按后端原生语义放置：

### 3.1 OpenAI Responses（`@mas-chat/runtime-openai`）
1. 原样保留 `T_k.inputItems`（含 `SteerTurnPart`）；
2. 移除全部 `reasoning`（含 `encrypted_content`）、中间 `commentary`、托管工具项及 `function_call` / `function_call_output`；
3. **仅当 `T_k` 发生过工具调用时**，插入 1 条 `phase: "commentary"` 助手消息包裹 `<folded_tool_trace>...</folded_tool_trace>`（0 工具轮不插占位项）；
4. 原样保留所有 `phase === "final_answer"` 的原生 `message` 项（无显式 `phase` 的历史记录保留末条 `message`）。

### 3.2 Gemini Interactions（`@mas-chat/runtime-gemini`）
Gemini `ModelOutputStep` 无 `phase` 区分，且 `FunctionCallStep` 强绑定前序 `ThoughtStep.signature`：
1. 一并移除 `T_k.outputItems` 中的全部 `ThoughtStep`、`FunctionCallStep`、`FunctionResultStep` 与托管工具 Step；
2. **严禁将 `<folded_tool_trace>` 塞入 `ModelOutputStep`**（防 in-context 模仿污染正式回答文风）；若 `T_k` 发生过工具调用，将 `<folded_tool_trace>...</folded_tool_trace>` 追加于 `T_k` 末条 `user_input.content` 尾部；
3. 原样保留最后一次工具结果之后的终态 `ModelOutputStep` 正文。

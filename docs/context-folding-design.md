# 可逆上下文折叠（Context Folding）与前缀缓存经济学设计

状态：Accepted（实现前锁定规范）  
日期：2026-11-26  
关联文档：`docs/technical-route.md`、`docs/agent-memory-reference.md`  

---

## 1. 设计目标与核心不变量

本设计解决长程会话中工具原始返回（如整章台本、多页检索片段）与早期寻路推理链持续累积导致的 **输入成本膨胀、KV Prefix Cache 击穿与上下文焦虑（Context Anxiety）**，同时严格遵守以下四条底线：

1. **WAL 与快照绝对不可变**：`events.jsonl` 中的 `turn.input` / `turn.output` 原生记录与 `SnapshotStore`（`web-documents/`）原样保存，不做原地覆写或有损 `session.compact()`。Context Folding 纯粹是**出站请求组装层的确定性视图投影（View-Layer Projection）**。
2. **只折「过程脚手架」，不摘要「对话正文」**：历史轮次中的用户原话与模型终态回答（`final_answer` / 终态 `model_output`）100% 逐字保留，零 LLM 摘要调用，杜绝将多条件精密判断或原创概念压缩成「近似版本」。
3. **前缀字节单调稳定（Prefix-Cache First）**：任何折叠策略必须服从前缀缓存经济学，禁止每轮滑动窗口改写历史前部。
4. **双后端原生协议 100% 合法**：分别适配 OpenAI Responses（`store: false`, `reasoning.context: "all_turns"`）与 Gemini Interactions（`store: true`, 密码学 `signature` 链校验）的底层输入契约，绝不制造孤儿 `call_id`、失效密文或断链签名。

---

## 2. 前置缓存漏洞修复（零折叠前提下的必补基线）

在启用任何折叠之前，必须同步消除当前请求拼装中的两处隐式破缓存源：

1. **顶层系统指令首轮起恒定化（消除 Turn 2 Token-0 突变）**
   - **现状问题**：`buildSessionInstructions(hasHistory)` 在第 1 轮仅发送 `# System`，第 2 轮起拼接 `# System + "\n\n" + # Following`。由于 `instructions` / `system_instruction` 位于前缀最前端（Token 0），第 2 轮必然导致第 1 轮（含第 1 轮内多次工具拉取的数万 token 原文）KV 缓存 100% 失效重算。
   - **锁定规则**：只要用户未在磁盘上修改 `prompts/` 配置文件，同一会话从第 1 轮第 0 次请求起即发送**完全相同的顶层指令文本**（合并基础指令与多轮跟进原则，或仅保留单一静态顶层指令）。

2. **OpenAI 会话级 `prompt_cache_key` 绑定**
   - **锁定规则**：OpenAI 请求注入由 `sessionId` 派生的确定性单向哈希键（如 `sha256("mas-chat-cache:" + sessionId).slice(0, 32)`，不泄露原始内部路径信息），引导分布式推理路由将该会话的多轮追问与同轮工具续跑命中同一热缓存副本。

---

## 3. 缓存盈亏算术与「单调分块水位线（Monotonic Epoch Folding）」

### 3.1 盈亏平衡不等式

设缓存命中输入单价为原价的 $C$（OpenAI 约 $C = 0.1$，Gemini 4 隐式缓存约 $C \in [0.1, 0.25]$），未命中原价为 $1.0$。设热区保留长度为 $H$，热区前已退居背景的可压缩脚手架长度为 $B$，后续还将发起 $M$ 次模型请求（含工具续跑）：

- **保持不折的累计前缀成本**：$C \cdot M \cdot (B + H)$
- **此刻触发折叠的累计成本**（当次重算新前缀 $H$，后续 $M-1$ 次命中新缓存）：$1.0 \cdot H + C \cdot (M - 1) \cdot H$
- **折叠省钱的充要条件**：
  $$(1 - C) H < C \cdot M \cdot B \quad \text{（当 } C = 0.1 \text{ 时即 } M \cdot B > 9 H \text{）}$$

由此推导出三条刚性调度铁律：
1. **严禁逐轮滑窗折叠**：每轮移动窗口会导致每轮支付 $1.0 H$ 全价重算，账单反增数倍。
2. **严禁在单轮工具循环中途（`interactionIndex > 0`）触发折叠**：同一用户轮次内的最多 24 次工具续跑必须严格只做尾部追加（append-only），保证工具循环内 100% 命中前缀缓存。
3. **严禁因纯对话轮数增加而误折「桌面在读主文本」**：若第 1 轮拉取了一整章台本（如 `3907`），随后连续 10 轮均围绕该章做纯文本细读（无新重型篇章涌入），此时不应折叠第 1 轮——保留在 $0.1\times$ 缓存中连读 10 轮的总成本仅相当于 $1.0\times$ 读一次，一旦误折反而会迫使后续轮次反复重新调工具拉取分段（每次重付 $1.0\times$ 尾部原价 + 额外续跑往返）。

### 3.2 单调冻结前缀与持久水位线（`foldedThroughTurnId`）

将单轮折叠函数定义为仅依赖该轮自身记录的纯确定性映射 $\operatorname{Fold}(T_k)$：

```text
Epoch 0: [Sys + Tools] + [Full(T1 .. T5)]
Epoch 1: [Sys + Tools] + [Fold(T1 .. T4)] + [Full(T5 .. T6)]
Epoch 2: [Sys + Tools] + [Fold(T1 .. T4)] + [Fold(T5 .. T9)] + [Full(T10 .. T11)]
                         ╰──────┬──────╯
                 与 Epoch 1 逐字节完全一致，二次折叠亦不击穿前序已折叠前缀！
```

- **单调性**：水位线游标 `foldedThroughTurnId: string | null` 沿对话分支路径单调向前推进，绝不回退或改写此前已进入 `Fold(...)` 区间的轮次字节。
- **桌面在读保护 + 双阈值触发条件**（仅在新用户轮次 `interactionIndex === 0` 启动时评估）：
  1. 沿选定祖先路径 `T_1 .. T_{n-1}` 读取父轮记录在 `turn.input.configuration.foldedThroughTurnId` 上的上一水位线 $E_{\text{prev}}$；
  2. **热窗保护区（Hot Tail）**：至少保留最近 `HOT_TURNS = 2` 个已完成轮次，**且**若最近一次无 `queries` 单页顺序精读（桌面在读主篇章）发生在更早轮次、其后尚未被新的单页顺序精读篇章取代，则该主篇章所在轮次默认纳入保护区不予折叠（除非其后新增的非保护工具负载本身已越过硬上限）；
  3. **触发判定**：统计 `(E_prev, HotStart)` 候选冷区内的可压缩脚手架总字符数 $B_{\text{chars}}$；仅当 **$B_{\text{chars}} \ge \text{FOLD\_TRIGGER\_CHARS}$（默认 `320,000` 字符，在源头纯日文+纯文本行脱水后约合 `120k–150k` tokens，相当于已翻篇累积 20+ 章完整台本）** 时，一次性将水位线推进至 `HotStart - 1`；否则维持 $E_{\text{next}} = E_{\text{prev}}$ 不变（根据 $M \cdot B > 9 H$ 算术，在 400k–1M 大窗口与 1 折缓存单价下，过小的触发阈值会因重算热区而亏本，唯有冷区冗余跨越 100k+ tokens 量级且即将逼近上下文焦虑水位时，一次分块折叠才能在 2～3 次请求内迅速回本并显著改善注意力信噪比）；
  4. **持久化**：将选定的 `foldedThroughTurnId` 写入本轮 `turn.input.configuration`，确保进程重启 `attach`、同轮续跑、`retry`、`edit` 与 `fork` 分支均 100% 确定性重建同一前缀。

---

## 4. 双后端原生合法折叠结构

两家 API 对历史推理项与签名的校验语义截然不同，各后端在自身包内实现原生冷轮渲染器：

### 4.1 OpenAI Responses（`packages/runtime-openai`）

- **协议约束**：在 `store: false` 与 `reasoning.context: "all_turns"` 下，修改某轮任意早期项会导致服务端自动丢弃该轮的 `reasoning.encrypted_content`；同时任何孤立的 `function_call` 或孤立的 `function_call_output` 均会触发 `400` 校验失败。而 `EasyInputMessage`（`{ role: "assistant", phase: "commentary", content: string }`）无需服务端 `id` 即可合法作为历史上下文项。
- **冷轮 `T_k`（`k <= E`）原生折叠规则**：
  1. 原样保留 `T_k.input.items`（用户消息）；
  2. 移除 `T_k.output.items` 中的全部 `reasoning`（卸除已失效的庞大 base64 `encrypted_content`）、中间 `commentary`、托管工具调用项（`web_search_call` / `code_interpreter_call`）以及 `function_call` / `function_call_output` 对；
  3. 若 `T_k` 包含任何本地或托管工具轨迹，插入 1 条确定性生成的 `EasyInputMessage`：
     ```json
     {
       "role": "assistant",
       "phase": "commentary",
       "content": "[Folded tool trace: baka_tsuki read \"White Album 2/Script/2012\" lines 1–476; searched [\"3904_2\", \"3906_2\"] for [\"キス\"] → matched 3904_2 lines [88, 114]. Full snapshots remain cached locally; call baka_tsuki/read_web again if exact unquoted lines are needed.]"
     }
     ```
  4. 原样保留 `T_k.output.items` 中所有 `phase === "final_answer"`（若旧记录无显式 `phase` 则保留最后一条 `assistant` 输出消息）的原生 `ResponseOutputMessage`（含原装 `id`、`status: "completed"` 与 `annotations`）。

### 4.2 Gemini Interactions（`packages/runtime-gemini`）

- **协议约束**：Gemini 的 `ThoughtStep`、`FunctionCallStep` 及托管工具 Step 携带后端校验所需的密码学 `signature`；抽删这些 Step 会破坏签名链并引发 `400 INVALID_ARGUMENT`。但 `FunctionResultStep`（`{ type: "function_result", call_id, name, is_error?, result }`）由客户端本地生成，**不含服务端签名**，且占据了冷轮工具体积的 97% 以上。
- **冷轮 `T_k`（`k <= E`）原生折叠规则**：
  1. 原样保留 `T_k.input.items`（`user_input`）；
  2. 原样保留 `T_k.output.items` 中的所有 `ThoughtStep`、`FunctionCallStep`、托管工具 Step 与 `ModelOutputStep`（所有 `signature`、`id`、`call_id` 一字不动）；
  3. 仅对序列化长度超过 `MIN_RESULT_FOLD_CHARS`（默认 `1,200` 字符）的 `FunctionResultStep`，将其 `result` 确定性替换为轻量可逆存根对象：
     ```json
     {
       "ok": true,
       "folded": true,
       "summary": "Folded earlier tool output: baka_tsuki read \"White Album 2/Script/2012\" lines 1–476 of 476. Snapshot remains cached locally; call baka_tsuki action='read' again if exact unquoted lines are needed."
     }
     ```

---

## 5. 可逆存根（Reversible Provenance Stub）确定性格式

存根生成器放在共享纯函数层（不调用任何模型，给定相同 `call` + `result` 永远输出逐字节相同的字符串），精确保留三项路由坐标：

1. **工具与动作类型**：`baka_tsuki (search | index | read)`、`read_web`、`web_search`、`code_interpreter`；
2. **目标与行号/命中坐标**：
   - 顺序读取：页面/URL + 实际返回行号区间 `lines X–Y of N`；
   - 关键词检索：扫描目标数 + 关键词列表 + 各命中页面的精确 `match_lines` 列表；
   - 目录索引：页面名 + 返回章节数/子页数；
3. **可逆重读提示**：指明原始快照仍在本地磁盘缓存中，后续若需核对未摘引原句可直接按原页面与行号零延迟重读。

---

## 6. 验证清单

实现落地时必须由离线单测锁死以下五项行为：

1. **首轮至多轮顶层指令字节恒等性**：未修改 Prompt 文件时，Turn 1 与 Turn 2+ 的 `instructions` / `system_instruction` 完全一致，OpenAI 请求携带稳定 `prompt_cache_key`。
2. **未达水位线及桌面主篇章连读零误折**：单章拉取后连续多轮纯文本追问，`foldedThroughTurnId` 保持 `null`，历史 `input` 前缀逐字节严格追加。
3. **跨水位线单调二次折叠前缀不变性**：验证 Epoch 1 升级到 Epoch 2 时，`Fold(T_1 .. T_{E_1})` 区间生成的条目序列与 Epoch 1 逐字节 `deepEqual`。
4. **同轮多步工具续跑零中途折叠**：`interactionIndex = 0, 1, 2` 期间前缀严格递增，不发生中途坍缩。
5. **双后端协议合法性与可逆重读**：通过真实 `openai` SDK 与 `@google/genai` SDK 本地 HTTP 集成测试，验证冷轮折叠后模型仍能正常完成多轮对话，且可根据存根坐标 `0` 网络开销重读本地缓存快照。

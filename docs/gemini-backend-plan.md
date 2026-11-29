# Gemini Interactions 原生后端协议基线（归档精要）

状态：Implemented & Locked（2026-10-28 立项，2026-10-29 升级为 `background: true` + `store: true` 流式恢复，2026-11-28 Slice 5.5 升级为受管 Keep-Alive 连接复用；总体架构见 [daemon-architecture-design.md](./daemon-architecture-design.md) 与 [personal-agent-v5-design.md](./personal-agent-v5-design.md)）

## 1. 锁定的 `@google/genai` Interactions 协议契约

| 维度 | 锁定实现契约（`@mas-chat/runtime-gemini`） |
| --- | --- |
| **SDK 与端点** | 官方 `@google/genai`（`GoogleGenAI.interactions.create/get/cancel`，`v1beta`）；采用受管 Keep-Alive 长连接复用（已于 Slice 5.5 退役早期 `Connection: close` 逐请求断连写法，联动 `SleepWakeMonitor` `resetConnections()` 在唤醒时主动排空死连接），配合响应头超时与 `X-Server-Timeout: 1800` |
| **跨轮无状态重放** | 新轮次使用 `background: true`、`store: true`、`stream: true`，**严禁发送 `previous_interaction_id`**；`store: true` 仅用于当轮断线取回与服务端取消，跨轮上下文 100% 由本地 `turns.jsonl` 组装重放（兼容读取早期 `store: false` 记录） |
| **Step 归约与密码学签名** | `GeminiAssembler` 按 `step.start/delta/stop` 与 `interaction.completed` 归并完整原生 Step，**无损保留 `thought_signature` 及工具签名**（不向前端暴露）；冷区折叠时须将 `thought + function_call + function_result` 整串卸除，并将 `<folded_tool_trace>` 挂于 `user_input` 尾部以保持 `model_output` 纯净 |
| **多段本地工具续轮** | 单次用户轮可跨多个 Interaction（`requires_action` → 执行 `LocalToolHost` → 持久化 `tool.result` → `beginInteraction(idx + 1)`）；每段独立维护远端任务 ID 与不透明字符串游标 `event_id`，全轮保持单调递增本地 `eventIndex` |
| **断线恢复与取消** | 取得任务 ID 后断流通过同一任务 `get(stream: true, last_event_id)` 续读（缺游标时轮询快照，剥离回显输入前缀）；取消须经服务端 `cancel` 确认（若撞上远端 `requires_action` 非终态则强制本地 `stopTurn` 封存 `cancelled`） |
| **托管与本地工具并存** | 原生支持 `google_search`、`code_execution`、`url_context`，与受管 `LocalToolHost` 工具对等共存；单个工具 `is_error` 不自动令整轮失败 |

## 2. 官方参考依据

- [Gemini Interactions Overview](https://ai.google.dev/gemini-api/docs/interactions-overview)
- [Gemini Interactions Streaming](https://ai.google.dev/gemini-api/docs/streaming)
- [Gemini Thinking & Signatures](https://ai.google.dev/gemini-api/docs/thinking)

# 早期代码整洁度清理归档记录（2026-11-19）

状态：Completed & Archived（历史 Schema v2 阶段 4 批次清理记录；后续架构演进以 [daemon-architecture-design.md](./daemon-architecture-design.md) 与 [technical-route.md](./technical-route.md) 为准）

## 沉淀为长期基线的工程不变量

1. **单次入口校验与模块间闭包信任**：仅在外部不可信入口（环境/HTTP/CLI、上游流、磁盘日志首次加载）执行结构校验；内部类型化模块直接信任已校验值，严禁写后重读磁盘或跨层重复校验。
2. **协议层零厂商私有状态与微工具收口**：`@mas-chat/protocol` 不承载任一供应商私有归约投影，统一提供 `isJsonObject`、`toErrorRecord`（含深层 `cause` 遍历）、`buildSessionInstructions` 与确定性轮次路径解析。
3. **锁内原子条件收尾与单次扫描**：废除锁外 `loadMetadata` + 写盘的 TOCTOU 样板，统一走锁内原子条件收尾（`failTurnIfActive` / `stopTurn`）；双引擎流归约分离「入口校验」与「可信状态应用」。
4. **后续演进注记**：本文当时的 `OpenAIRunStore` / `GeminiRunStore` 已在 v4 合流为单一 `@mas-chat/protocol#TurnRunStore`（底层共享 `JournalTurnEngine`），历史过渡包 `packages/application` 已于 Slice 5 正式物理删除。

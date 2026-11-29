# Slice 4.5 构造性整固归档摘要（Fix-by-Construction Sealed Record）

状态：Completed & Sealed（2026-11-28 合入；**演进注记**：以下七大支柱确立的编译期与运行期安全不变量永久有效，但其中过渡期手搓原语 `boundary.ts`、`tool-schema-gate.ts`、`KeyedMutex`、`sse-sink.ts` 及拆分的 `BotSupervisor`/`WorkerPool` 主动泵已列入 **Slice 5.6 全栈 `effect@4` 替换清退计划**，详见 [personal-agent-v5-design.md](./personal-agent-v5-design.md) §1.6 与 [implementation-plan.md](./implementation-plan.md)）  
关联基线：[daemon-architecture-design.md](./daemon-architecture-design.md)、[personal-agent-v5-design.md](./personal-agent-v5-design.md)、[implementation-plan.md](./implementation-plan.md)

## 核心方法论与七大已固化支柱

摒弃调用点人工自律式的逐点 `if-else` 补丁，通过编译器类型不变量、单咽喉运行期原语、Ousterhout **Deep Modules** 内聚封装（不设机械文件行数熔断，严禁将 `#private` 状态拆成跨文件参数袋）与 CI 适应度棘轮，从构造上根除整类缺陷：

| 支柱 | 构造性原语与落点 | 根除的缺陷类别 |
| --- | --- | --- |
| **Pillar 1 · 自分类领域错误** | `protocol/src/domain-errors.ts`（`DomainErrorCategory` + `CodedDomainError` + `assertNever`）→ `daemon/src/http-utils.ts` 15 行穷尽映射 | 跨层 `instanceof` 耦合、漏映射跌落 `500`、`board_conflict` 状态码错位、空转死字段 |
| **Pillar 2 · 严闭边界与单真源闸门** | `exhaustiveTuple<U>()`、`protocol/src/boundary.ts`、`composeLocalToolHost` 入参/返回 Schema 双闸门、CLI 自封口 `runWithCliArgs` | 联合类型漏枚举（如 `"incomplete"`）、静默类型退化、顶层误调 `sdk_only`、CLI 未知 `--flag` 混入 Prompt |
| **Pillar 3 · `SAVEPOINT` + CAS + 两阶段提交** | `SqliteKernelDb.runInTransaction`（嵌套 `SAVEPOINT`）、`repos/*` 具名 `WHERE status IN (...)` CAS 转移、`Prepared*` 先验密钥校验、`BoardStore` 宽读严写 | 多表非原子脏写、终态被异常分支倒退覆写、缺 API Key 吞没待处理 `signals`、`BOARD.md` 超限自锁死 |
| **Pillar 4 · 键控互斥 + 主动泵 RAII + 休眠锁** | `KeyedMutex`、`BotSupervisor` 主动后台泵 `RunCell`、`WorkerPool` 零空窗活跃槽、`MemoryStore` 差集快照回滚、`storage/src/file-lock.ts`（`acquirePidSafeFileLock`） | 未消费惰性生成器导致永久 `bot_busy`、`inspectRun` 取消盲窗、Dream 回滚误删并发 `inbox/`、合盖休眠锁误拆 |
| **Pillar 5 · 里程碑惰性 `O(1)` 与指纹看门狗** | `GeminiAssembler` 里程碑惰性求值、`ToolHub` `(name, canonicalJson)` 幂等熔断 + `:sub:n` 序号、有界 `createBoundedSseSink`、必传 `limit` 查询、`Buffer` 字节尾切片 | Gemini 逐增量 `O(N²)` 克隆、OpenAI 多事件/翻页误杀 Worker、慢 SSE 撑爆内存、中文归档 UTF-16 错切 |
| **Pillar 6 · 首行单咽喉零信任门卫** | `daemon/src/server.ts` 首行 `enforceLoopbackZeroTrust`（净化 `Host`/`Origin` + 恒定时间 Bearer，含 `/api/ping` 鉴权与 `dataDirectory` 核验） | 探活端点未鉴权指纹暴露、`Host` 凭据夹带、Windows 后台拉起 `EPIPE` |
| **Pillar 7 · Layer 0 纯化与 CI 架构棘轮** | 业务 `ProtocolToolSpec` 归位各自 `ToolPack`、IPv6 NAT64/6to4/Teredo SSRF 与 `#anchor` 守门、`architecture-dag.test.ts` 三道静态/依赖棘轮 | Layer 0 业务名泄漏、`.test.ts` 混入 `dist/`、`devDependencies` 与静态导入跨层违规 |

# Slice 4.5 构造性整固与清债定案（Fused Fix-by-Construction Plan）

状态：Completed & Sealed（Batch A / B / C 全绿封板：40 test files / 354 tests 通过，遵循深模块内聚原则移除机械行数熔断，CI 三道架构棘轮已锁死）  
日期：2026-11-28  
输入基线：`HEAD = aa318f3` + v4.2 同心三环架构规范（[daemon-architecture-design.md](./daemon-architecture-design.md)）+ 双会话交叉会审共识

---

## 0. 核心工程哲学：Fix by Construction（构造即正确）+ 深模块内聚 + 明确减法（`M0`）

将 Pre-Slice 5 全仓审阅暴露的 ~34 项离散缺陷与多职责混杂大文件，彻底从“靠每个调用点人工自律打 `if-else` 补丁”升级为 **7 个编译器级不变量、单咽喉运行期原语与 CI 架构适应度棘轮（`Pillar 1`–`Pillar 7`）**，使非法状态在 TypeScript 编译期不可表达、在运行期原语中物理不可达、在 `pnpm test` 门禁前自动红灯。模块组织奉行 Ousterhout **Deep Modules（深模块）** 原则：按真正的领域正交边界解耦（如仓储、路由、命令、取消与工具执行器），**废除机械行数上限熔断**，绝不为了凑行数将单一类的 `#private` 状态外翻成跨文件参数袋。

**范围减法铁律（`M0`）**：
- 对将在 **Slice 5 整包物理删除** 的隔离过渡包 `packages/application` 与即将重写的旧版 v3 `apps/web`，仅移除 `packages/application/package.json` 残留的无用 `"openai"` 依赖以通过 SDK 隔离门禁，不浪费工时重构其内部逻辑。

---

## 1. 融合定案的七大构造性支柱（`Pillar 1`–`Pillar 7`）

### Pillar 1 · 自携带语义分类的领域错误协议（`CodedDomainError` + 编译期 `assertNever`）
- 在 `@mas-chat/protocol` 定义零依赖 `DomainErrorCategory`（`bad_request -> 400` | `unauthorized -> 401` | `forbidden -> 403` | `not_found -> 404` | `conflict -> 409` | `payload_too_large -> 413` | `unprocessable -> 422` | `rate_limited -> 429` | `upstream_failure -> 502`）、`CodedDomainError` 接口、`isCodedDomainError(err)` 与 `assertNever(x: never)`。
- Layer 0–4 全部自定义异常类（`EntityRefError`、`TurnHistoryError`、`ConfigError`、`InvalidSessionIdError`、必填 `SessionStateErrorCode` 的 `SessionStateError`、`JournalCorruptionError`、`MemorySandboxError`［`board_conflict -> conflict`］、`DaemonKernelError`［含 `unknown_epoch -> not_found`、`ref_not_authorized -> forbidden`］及双引擎前台不可恢复异常）均在自身构造函数内以 `default: assertNever(code)` 穷尽绑定 `domainCategory`。
- `apps/daemon` 的 `statusForDaemonError` 缩减为 15 行零跨层 `instanceof` 耦合的 `switch (err.domainCategory)` + `assertNever`（`POST /api/recall` 同步复用）。

### Pillar 2 · 编译期双向穷尽元组 + 单一严闭解码器 + ToolHub 单真源 Schema 闸门 + 自封口 CLI
1. **编译期双向完备元组 `exhaustiveTuple<U>()([...])`（`@mas-chat/protocol`）**：利用 `Exclude<U, T[number]> extends never` 在编译期强制证明数组字面量与联合类型双向相等，唯一导出 `WORKER_JOB_STATUSES`、`SIGNAL_STATUSES`、`DELIVERABLE_DISPOSITIONS`、`TOOL_CAPABILITY_SCOPES`、`KERNEL_EVENT_KINDS`。
2. **双层严闭输入校验（消除双真源漂移）**：
   - **HTTP 路由 / Store API / 跨字段互斥**：统一使用 `@mas-chat/protocol/src/boundary.ts` 的 `createBoundaryDecoders(onInvalid)`（`reqNonEmptyString`、`optString`、`optBoolean`、`optSafeInt`、`optEnum`、`optStringArray`、`exclusiveMode`、`parseStrictLineAnchor`），仅 `raw === undefined` 视作缺省，其余一切错型/`null`/`NaN`/越界立即抛错；修复 `resolveBindingInput` 在未传 `backend` 时保留 `model`；
   - **`ToolPack` 工具入参与返回契约（单真源自动执行）**：在 `composeLocalToolHost` 唯一咽喉直接解释 `ToolOperationSpec.parameters` 自动执行严格失败闭合入参校验（并硬拦顶层直调 `sdk_only` 工具、克隆私有可变 `allowedRefs`），在测试态自动用 `ToolOperationSpec.returns` 校验真实返回值（立即捕获并对齐 `baka_tsuki_search` 的 `page`/`title` 契约），避免工具 Schema 与手写解码器双轨失步。
3. **自封口 `runWithCliArgs(rawArgv, cli => ...)`（`apps/cli/src/args.ts`）**：隐藏裸 `string[]`，支持 `--flag=value`、`--` 终止符与重复单值拦截；终点方法 `cli.noPositionals()` / `cli.onePositional()` / `cli.twoPositionals()` / `cli.restPrompt()` 内部强制先断言未消费 `--*` 选项为空，物理杜绝任何子命令漏检未知 flag。

### Pillar 3 · `SAVEPOINT` 可重入事务 + 具名 CAS 状态转移仓储 + `Prepared*` 两阶段提交
1. **`SqliteKernelDb.runInTransaction` 原生嵌套 `SAVEPOINT`**：`depth === 0` 走 `BEGIN IMMEDIATE`，`depth > 0` 自动走 `SAVEPOINT sp_${depth}`；`migrateV3ToV4` 在临时迁移事务完整提交后最后一步原子写入 `format.json (v4)`。
2. **废除任意状态覆写，只留具名 CAS 转移原语**：物理移除通用 `updateJob` 的 `status` 覆写字段，改为内嵌 `WHERE status IN (...)` 且校验 `changes === 1` 的具名状态转移方法（`transitionJobQueuedToRunning`、`cancelActiveJob`、`settleRunningJob`、`recordTerminalJobDisposition`、`sealActiveEpoch`、带期望版本校验的 `writeBoardRevisionState`、绑定精确 `ConsumedFrictionBatch` 的 `markFrictionEventsConsumed`），使终态在存储层物理不可逆。
3. **品牌化 `Prepared*` 两阶段提交与宽读严写**：
   - `prepareBotTurn` 先完成纯校验与 **`resolveBackend(binding)` 密钥校验**，产出私有 `PreparedBotTurn` 后才允许 `commitBotTurnStart` 创建/切换 Epoch（先建 `turns.jsonl` 后更新活跃指针）并认领信号（若 `beginTurn` 落盘前失败则原样归还信号）；
   - `prepareJobDispatch` 先完成参数校验与 SQLite 查重，再创建目录写 `job.json`；
   - `BoardStore` 将 120 行 / 8 KB 容量守门严格置于写入侧候选文档，解除手工写超 120 行后无法读取/归档的自锁死。

### Pillar 4 · 单写者键控互斥门 + 主动后台泵 RAII 句柄 + 唯一休眠安全锁 `acquirePidSafeFileLock`
1. **彻底终结惰性 `async function*` `finally` 托管资源**：
   - `BotSupervisor` 以 `KeyedMutex<BotId>` 串行化同一 Bot 的 `ensureBot`（空闲态 `binding` 变更触发新帧）、`say`、`sayNeutralReview`、`rolloverEpoch` 与 `reattach`；拿到 `TurnExecution` 瞬间**同步启动内部后台泵 `#pumpBotExecution`**（外层唯一 `try/catch/finally` 推进流、按 `runToken: symbol` 清理活跃槽并兑现 `settled: Promise<void>`），外部调用方断连或完全不消费流均绝不卡死 `bot_busy`；
   - 修复 `TurnEventChannel.return()` 未启动即关闭时的 `#closed` 门闩、`GoogleInteractionsTransport.#stream` 提前 `return()` 急停、清退全仓裸 `as TerminalStatus` 强转，并在 `GeminiBackend` 取消撞上远端 `requires_action` / 非终态时强制执行 `stopTurn` 落盘封存 `"cancelled"`。
2. **零盲窗同步任务槽 + 全内核保序 `close()` + 差集快照回滚**：
   - `WorkerPoolScheduler` 在首个 `await` 前同步登记 `ActiveJobSlot { abortController, settled }`，闭合 `inspectRun` 取消盲窗；补齐启动 `reattachJob`、`resumeQueuedJobs` 与 `watchdog` 对残留 `inflight.json`（含 `activeTurnId == NULL`）及孤儿 `subscriptions` 的清扫；
   - `DaemonKernel.close()` 严格先中止并 `await Promise.allSettled` 等待 `botSupervisor`、`workerPool`、`dreamRunner` 与后台协程全部落定，最后关闭 `memoryStore` 与 `stateStore`；
   - `MemoryStore` 快照回滚采用差集感知策略，保留快照后并发新增的 `inbox/*.md` 笔记。
3. **下沉唯一 `@mas-chat/storage/src/file-lock.ts`（`acquirePidSafeFileLock`）**：集成 `0o600 wx`、`isProcessAlive(pid)` 合盖休眠保活、重验新活 PID 的原子 `rename` 死锁回收与 `ownerToken` 释放，统一驱动 `daemon.lock` 与 `dream.lock`。

### Pillar 5 · 里程碑惰性 `O(1)` 归约 + `ToolHub` 执行口标准指纹看门狗 + 有界 `SseSink` + 强制有界查询
1. **`GeminiAssembler` 里程碑惰性求值**：仅在 `flush === true` 或断流/终态里程碑物化 `output()` / `toCheckpoint()`，消除逐 token `O(N²)` 克隆；`toErrorRecord` 默认开启有界深层 `error.cause` 遍历（提取底层 `code`/`syscall`）。
2. **`ToolHub` 执行口标准调用指纹看门狗 + 配对 `:sub:n` 序号**：
   - 将死循环检测从厂商 SSE 事件流与 UI `ToolActivityDescriptor` 中彻底解耦，直接挂载于 `LocalToolHost` 执行入口对 `(toolName, canonicalJsonStringify(rawArgs))` 计次——单次调用天然计 1 次（Layer 4 零 OpenAI 专有事件字符串泄漏）、100% 覆盖 `offset`/`limit` 等一切现有及未来参数、并同时守护顶层调用与 Slice 6 PTC 子调用；
   - `composeLocalToolHost` 以 `Map<subCallId, number>` 分配稳定 `:sub:n` `itemId` 并在 `executeSdkOperation` 异常时补发 `status: "failed"` 子事件。
3. **统一有界 `createBoundedSseSink` + W3C `parseSseStream` + 环形事件总线**：
   - `apps/daemon` 所有 SSE 流统一走 `createBoundedSseSink`（`15s` `.unref()` 心跳、单次幂等清理、`res.writableLength > 1 MiB` 慢客户端主动断流防爆）；`KernelEventBus` 改用固定容量环形缓冲消除 `shift()` 搬移；`parseSseStream` 移除违反 W3C 的 EOF 半截帧强刷并设 `4 MiB` 单帧上限。
4. **强制有界查询签名 + `Buffer` 字节尾切片**：
   - `StateStore.listJobs({ limit, ... })` 在签名层强制必传有界 `limit`（另设显式 `listAllJobsForExport()`），新增 `findEpochIdForTurn` 索引直查加速 `recall("turn:...")`；`DreamRunner` 跳过未变封存帧并用 `readUtf8ByteTail`（`Buffer.subarray`）精准增量读取中文归档。

### Pillar 6 · 首行单咽喉回环零信任门卫（`enforceLoopbackZeroTrust`）与同源承载准备
- 在 `apps/daemon/src/server.ts` 请求处理**第一行**（含 `/api/ping` 在内的一切路由之前）调用 `enforceLoopbackZeroTrust(req, lease.token)`：严格净化校验回环 `Host` 与 `Origin`（拒绝凭据段与非法路径/协议）、执行恒定时间 Bearer 比对；`startDaemonServer` 入口强校验回环绑定地址；`probeDaemonPing` 同步携带 Bearer Token 并核验 `dataDirectory`；`startDetachedDaemon` 补齐 `windowsHide: true` 与安全 `stderr` 处理防 `EPIPE`。
- 为 Slice 5 铺平同源工作台承载通道（消除跨端口 CORS 预检并准备整包退役 `packages/application`）。

### Pillar 7 · Layer 0 业务零耦合归位 + 深模块内聚 + CI 可执行架构适应度棘轮
1. 将 6 个本地业务 `ProtocolToolSpec` 与网页折叠提示语迁回各自所属 `ToolPack`（`web-tools`、`memory`、`daemon-core`），全链路贯通 `toolHost.specs` → `folding.ts` / `anatomy.ts` / `inspect`；补全 `network.ts` IPv6 NAT64/6to4/Teredo 内网段拦截与 `entities.ts` `#anchor` 路径守门。
2. 升级 `architecture-dag.test.ts` 自动强锁 3 道真实架构门禁：① 全依赖字段（含 `devDependencies`）+ 非测试 `src/**/*.ts` 静态导入单向 DAG 与厂商 SDK 隔离；② 各包 `tsconfig.json` 强制排除 `src/**/*.test.ts`；③ `@mas-chat/protocol` 零具名业务工具硬编码（不设机械文件行数熔断，保持深模块 `#private` 封装完整）。

---

## 2. 保证每步 100% 编译与测试全绿的三批次原子排期

> **防断链原则**：任何收紧跨包函数签名（如 `listJobs({ limit })`、`SessionStateErrorCode`、`/api/ping` 鉴权头）的改动，必须在同一提交内同步更新上层调用点（或提供过渡重载并在 Batch C 移除），确保 **Batch A、Batch B、Batch C 每一笔提交均独立通过全仓 `pnpm build && pnpm typecheck && pnpm test`**。

1. **Batch A — 协议原语、ToolHub 单真源闸门、Layer 0 纯化与双原生引擎整固**
   - 范围：`@mas-chat/protocol`、`@mas-chat/config`、`@mas-chat/web-tools`、`@mas-chat/runtime-openai`、`@mas-chat/runtime-gemini`、`@mas-chat/backends`（及 `memory`/`daemon-core` 迁入各自 `ProtocolToolSpec`）。
   - 交付：落地 Pillar 1 基础协议、Pillar 2（`exhaustiveTuple` + `boundary.ts` + `ToolHub` 输入/返回双闸门 + 标准调用指纹 + `:sub:n`）、Pillar 4/5 双引擎部分（`turn-driver`、Gemini `requires_action` 取消封存、`O(1)` 惰性检查点、`cause` 链、`parseSseStream` W3C 修复）、IPv6 SSRF 与 `#anchor` 守门，并将上述包内全部超 500 行文件拆至 `<= 460` 行。
2. **Batch B — `SAVEPOINT` CAS 存储仓储、差集安全记忆与主动泵送 `daemon-core` 整固**
   - 范围：`@mas-chat/storage`、`@mas-chat/memory`、`@mas-chat/daemon-core`（同步对齐 `apps/daemon` / `apps/cli` 对收紧后 `StateStore` 签名的调用点）。
   - 交付：拆解 2,014 行 `state-store.ts` 为 8 个高内聚仓储模块，落地 `SAVEPOINT`、具名 CAS 状态转移、强制有界 `listJobs({ limit })`、`findEpochIdForTurn`、`acquirePidSafeFileLock`、原子 `migrateV3ToV4`；落地 `BoardStore` 宽读严写与 `MemoryStore` 差集快照回滚；落地 `BotSupervisor` / `WorkerPoolScheduler` / `DreamRunner` 的 `KeyedMutex` + 主动后台泵 + `Prepared*` 两阶段提交 + 零空窗取消 + `ToolHub` 指纹看门狗 + 字节尾切片，并将三包全部超 500 行文件拆至 `<= 460` 行。
3. **Batch C — 首行零信任守护网关、自封口 CLI 与 CI 500 行架构棘轮封板**
   - 范围：`apps/daemon`、`apps/cli`、`packages/application/package.json`、各包 `tsconfig.json`、`packages/protocol/src/architecture-dag.test.ts` 与文档矩阵同步。
   - 交付：落地首行 `enforceLoopbackZeroTrust`（含 `/api/ping` 探活鉴权对齐）、15 行穷尽 `statusForDaemonError`、有界 `createBoundedSseSink`、环形 `KernelEventBus`、自封口 `runWithCliArgs`，拆分 `daemon/src/routes.ts` 与 `cli/src/index.ts`；启用 `architecture-dag.test.ts` 四道硬棘轮（含 `MAX_PROD_FILE_LINES = 500`）并全绿封板 `Slice 4.5`。

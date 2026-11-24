# 代码整洁度统一清理计划与问题清单

状态：Completed（全量 4 批次已完成并通过验证）  
日期：2026-11-19

## 1. 目标与守卫边界

本轮清理围绕以下工程原则进行，消除演进过程中累积的契约渗漏、字段空转与“Codex 味道”防御性样板：

- **依赖倒置（DIP）**：高层模块与消费方拥有抽象接口，不再依赖具体存储实现或装配层。
- **接口隔离（ISP）**：按消费方真实需求定义最小窄端口，消除跨厂商肥接口。
- **关注点分离（SoC）**：拆解超大控制流与单文件巨石，消除重复状态机与隐藏写盘副作用。
- **单次校验边界**：严格保持 [AGENTS.md](../AGENTS.md) 与 [technical-route.md](technical-route.md) 锁定的三条数据链路「至多校验一次」不变量（环境配置、磁盘 journal、provider 流/取消响应），内部类型化模块彼此信任。
- **零字段空转**：移除无消费方的接口方法、多级改名搬运、双份默认值和死代码。

### 不可破坏的既有约束

- OpenAI Responses 强制 `store: false` + 完整本地 native history 重放 + background 优先 / 窄范围 foreground fallback。
- Gemini Interactions 使用 `background: true` + `store: true` + 无 `previous_interaction_id` + 完整签名与多段本地工具续轮。
- WAL 顺序：原始事件/游标/工具结果先 `fsync` 再向 UI 发布；完整 `turn.output` 先提交再发 terminal；本地 `eventIndex` 跨段单调递增。
- `runtime-openai` 与 `runtime-gemini` 互相隔离、不依赖 UI/CLI，共享层不引入任一供应商 SDK 类型。
- 每批修改完成后必须通过 `pnpm typecheck`、`pnpm build` 与 `pnpm test` 全量离线回归。

---

## 2. 已确认决策

| 决策项 | 结论 |
| --- | --- |
| 前端 `apps/web/public/app.js` | **纳入清理**：按职责拆分为 ES 模块（由现有 `esbuild` 打包），消除二次 citation 校验，将 3 个 `source.slice + vm` 测试改为正规模块导入，页面 DOM 与交互行为不变。 |
| 跨包接口与协议字段 | **允许清理**：本机无存量 session 历史包袱，精简零调用接口成员与空转字段（`RunBackend.project/provider`、`NormalizedEvent.outputIndex/provider`、`SessionView.lastSequenceNumber/responseId`、`ResponseEventRecord.unsequenced` 等）。 |
| 存储接口拆分（ISP / DIP） | **从 `@mas-chat/protocol` 移除 `RunStore`**：按消费方拆分为最小自有端口（见第 3 节）。 |
| 审阅中发现的行为级问题 | **顺带修正**：① 修复 Gemini `interactionIndex > 0` 丢失 `responseId` 时重启误标失败及 Web 无法停止；② 修正 `mas-chat config` 打印的过时 `locked` 字段。 |
| 历史残留文件 | **删除**：移除生产零引用的 `packages/runtime-openai/src/sse.ts`（含 `sse.test.ts`）以及 `apps/cli/src/prompts.ts` 中未用的 `WEB_RELAXED_V1/V2`；同步更新 [technical-route.md](technical-route.md)。 |

---

## 3. 专题结论：`RunStore` 能否彻底消失？

**结论：中心化的 `@mas-chat/protocol#RunStore` 可以且应当彻底消失；但不应把持久化状态机上移到 `application`。**

### 两种消解路径的权衡

1. **采用：反转端口归属，从 `protocol` 彻底删除 `RunStore` 与 `EventCheckpoint`（严格 DIP + ISP）**
   - 每个消费方在自己包内只声明自己调用的最小端口：
     - `packages/application` → `SessionRepository`：`createSession`、`createSessionFromHistory`、`inspectSession`、`listSessionSnapshots`、`archiveSession`、`failTurnIfActive`。
     - `packages/runtime-openai` → `OpenAIRunStore`：`beginTurn`、`recordEvent`（仅含 OpenAI `{ status, sequenceNumber? }`）、`recordTurnOutput`、`abortTurnIfActive`、`failTurnIfActive`（共 5 个方法，无需 `loadMetadata`）。
     - `packages/runtime-gemini` → `GeminiRunStore`：`beginTurn`、`beginInteraction`、`recordToolResult`、`recordEvent`（仅含 Gemini `{ status, interactionIndex, providerEventId?, diagnostic?, reducedItems?, rejected? }`）、`recordTurnOutput`、`stopTurn`、`failTurnIfActive`、`getMetadata`。
   - `packages/storage` 中的 `SessionStore` 借助 TypeScript 结构化类型与函数参数逆变，无需适配器即可同时满足上述三个窄端口；在 composition root（`apps/web/src/server.ts`、`apps/cli/src/index.ts`）注入。
   - `packages/backends` 的 `createBackendRegistry` 仅接收 `OpenAIRunStore & GeminiRunStore` 透传给对应工厂。
   - **收益**：`protocol` 回归纯数据契约；任一供应商新增或删改 WAL 原语不再污染 `protocol` 与另一家 runtime；各包单测 mock 显著缩小。

2. **不采用：让 runtime 完全不接触存储、把持久化全交给 `SessionService`**
   - OpenAI（`abortTurn` + foreground fallback）与 Gemini（`rejected` 事件、`tool.result`、`interaction.input`、`localStop`）的 WAL 生命周期截然不同，且必须在落盘后同步拿到 `lastEventIndex` 才能构造要发布的 `NormalizedEvent`。
   - 若改为由 runtime 产出“落盘指令流”交由 `SessionService` 执行，会把两家厂商专有的持久化细节全部倒灌进 `application`，违背供应商无关性，同时迫使异步流引入双向通信复杂度。

---

## 4. 问题清单

### A. 依赖倒置（DIP）与层级边界违背

- [x] **A1. `application` 依赖具体 `SessionStore`，且 `lease.ts` 重复执行 `ensureFormat()`**
  - 位置：`packages/application/src/session-service.ts`、`packages/application/src/lease.ts`、`packages/application/package.json`
  - 现状：`SessionService` 持有具体类 `SessionStore`；`acquireDataDirectoryLease` 临时构造 `new SessionStore(dataDirectory).ensureFormat()`，随后入口又构造正式 `SessionStore` 重跑 format 校验。
  - 目标：`SessionService` 仅依赖 `SessionRepository` 窄接口；`acquireDataDirectoryLease` 接收可选 `verifyFormat` 回调（由入口传入同一 `store.ensureFormat`），移除 `packages/application` 对 `@mas-chat/storage` 的生产依赖。

- [x] **A2. `@mas-chat/protocol` 被厂商私有状态与肥接口污染**
  - 位置：`packages/protocol/src/index.ts`
  - 现状：OpenAI 私有 reducer 状态（`ResponseProjection`、`AssistantMessageProjection`、`ReasoningProjection`、`ToolProjection`）、Gemini 专属常量 `DEFAULT_GEMINI_IDLE_TIMEOUT_MS`、供应商别名 `OpenAINativeItem`、肥接口 `RunStore` 与 `EventCheckpoint` 全部堆积在共享协议包。
  - 目标：
    - `ResponseProjection` 等迁回 `packages/runtime-openai`；
    - `DEFAULT_GEMINI_IDLE_TIMEOUT_MS` 归属 `packages/config`（或由 `config` 传入）；
    - 删除 `OpenAINativeItem`、`RunStore`、`EventCheckpoint`。

- [x] **A3. Provider 差异泄漏到 CLI 渲染器与 Web 视图层**
  - 位置：`apps/cli/src/render.ts#L23`、`apps/web/src/session-view.ts#L12`
  - 现状：CLI 渲染器硬编码判断 `event.provider === "gemini" && event.phase === "unknown"`；`session-view.ts` 直接导入装配层 `@mas-chat/backends#projectTurn`。
  - 目标：CLI 仅按 `event.phase === "commentary"` 分流进度到 `stderr`、其余正文输出到 `stdout`；`session-view.ts` 由调用方（`server.ts`）显式注入 `project` 函数，不再静态依赖 `@mas-chat/backends`。

- [x] **A4. HTTP 状态码映射依赖脆弱的错误文案正则**
  - 位置：`apps/web/src/http.ts#L127-L143`、`apps/web/src/server.ts`、`apps/web/src/session-view.ts`
  - 现状：`statusForError` 对 `error.message` 跑三段正则（例如任何消息偶含 `"backend"` 或 `"prompt"` 都会被误判成 400），忽略了现成的领域错误类。
  - 目标：在 `apps/web/src/http.ts` 定义清晰的 HTTP 输入/未找到错误类（如 `BadRequestError`、`NotFoundError`），`statusForError` 基于 `instanceof`（`ConfigError`、`InvalidSessionIdError`、`SessionRunOwnedError`、`SessionCommandConflictError`、`SessionStateError` 等）与 `ENOENT` 错误码精确映射。

- [x] **A5. 包依赖与导出声明漂移**
  - 位置：`packages/backends/package.json`、`packages/backends/tsconfig.json`、`apps/cli/package.json`、`apps/cli/src/index.ts#L71`
  - 现状：`backends` 生产依赖中多余保留 `@mas-chat/storage`（仅单测使用）；`apps/cli/package.json` 导出指向不存在的 `./dist/config.js`；`mas-chat config` 硬编码 `locked: { stream: true, store: false }` 与 Gemini `store: true` 矛盾。
  - 目标：将 `backends` 的 `@mas-chat/storage` 移至 `devDependencies` 并移除多余 TS reference；删掉 `apps/cli/package.json` 损坏的 `exports`；修正 `mas-chat config` 展示两家各自真实的不可变策略。

---

### B. 关注点分离（SoC）与重复状态机

- [x] **B1. `runtime-gemini` 巨型方法、破坏封装与三份重复归并**
  - 位置：`packages/runtime-gemini/src/backend.ts`、`packages/runtime-gemini/src/reducer.ts`、`packages/runtime-gemini/src/projection.ts`
  - 现状：
    - `GeminiBackend.#consume`（140 行）混合崩溃恢复、本地工具执行与限流、SSE 消费、断流轮询、退避重试和异常处理；
    - `GeminiAssembler.accept`（408 行）过长，且把大量可变状态暴露为 public 供 `backend.ts` 外部直接篡改；
    - `accept()`、`restore()`、`projection.ts#partialMessages()` 维护了三套各自独立的 `step.start/delta/stop/interaction.completed` 归并实现。
  - 目标：
    - 拆分 `#consume` 为职责单一的内部阶段方法（工具续轮执行、单次流/快照推进、异常收口）；
    - 收紧 `GeminiAssembler` 内部可变字段，通过语义方法变更状态（如 `markToolRoundLimit()`）；
    - 将 `reducer.ts` 拆成「入口协议校验」与「可信状态应用」两层，使 `accept`、`restore` 与 `projection.ts` 复用同一份受信任 step 归并逻辑而不重复校验。

- [x] **B2. `storage/src/journal.ts` 隐藏写盘副作用、8 组重复状态转移与双重读盘**
  - 位置：`packages/storage/src/journal.ts`、`packages/storage/src/parse-journal.ts`
  - 现状：
    - `loadMetadata()` 每次都读/比对/写盘 `metadata.json`，被各层错误恢复频繁当作内存状态查询使用；
    - `rebuildMetadata()` 与 8 个写入方法各自手写一遍 metadata 更新逻辑；
    - `locateSession()` 用 `readFile` 把整个 `events.jsonl` 读进内存后丢弃，`readSessionUnlocked()` 立刻再读第二遍；
    - `listSessionSnapshots()` 每次读列表都执行 `mkdir`；
    - `recordTurnOutput()` 存在 8 个位置参数，调用方传 `undefined` 占位 `now`；
    - `parseJournal()` 把 `turn.input` 校验割裂在 `if` 和 `switch` 两处。
  - 目标：
    - 抽出纯函数 `applyRecordToMetadata(metadata, record)`，供 `rebuildMetadata` 与所有写路径共用；
    - 分离纯读 `getMetadata()` 与显式修复 `repairMetadata()`（或仅在明确需要修复缓存时调用）；
    - `locateSession` 直接返回读到的文件内容，消除二次读盘；
    - `listSessionSnapshots` 对不存在的目录按 `ENOENT` 返回空列表，不在读路径 `mkdir`；
    - `recordTurnOutput` 改为具名对象参数；
    - 合并 `parseJournal` 中割裂的 `turn.input` 校验分支。

- [x] **B3. 跨供应商共享策略散落且产生真实行为漂移**
  - 位置：`packages/runtime-openai/src/request.ts#L50-L73`、`packages/runtime-gemini/src/request.ts#L37-L53`、`packages/application/src/session-service.ts#L113-L116`、`packages/application/src/session-service.ts#L382-L385`、`apps/web/src/session-view.ts#L204-L206`
  - 现状：
    - `developerPrompt + sessionFollowingInstruction` 首轮/续轮拼接在两家 `request.ts` 各写一遍；
    - “当前 active turn 属于远端可恢复、未知待本地停止、还是孤儿应标失败”的判定散落在 `SessionService` 两处和 `session-view.ts` 一处，且均漏判 Gemini `interactionIndex > 0` 无 `responseId` 的未知续轮状态（导致重启被 `reconcileInterruptedSessions` 误标 `failed`，Web UI 也隐藏停止按钮）。
  - 目标：
    - 抽取共享纯函数 `buildSessionInstructions(hasHistory, policy)`（位于 `@mas-chat/protocol`）；
    - 抽取单一领域判定函数（例如 `classifyActiveTurn(metadata, activeTurn)`，区分 `attachable` / `unknown_continuation` / `unrecoverable`），统一供 `SessionService.reconcileInterruptedSessions`、`#supersedeActiveTurn` 和 `apps/web/src/session-view.ts` 使用，修正 Gemini 未知续轮重启与停止行为并补回归测试。

- [x] **B4. `runtime-openai` 内部结构不对称**
  - 位置：`packages/runtime-openai/src/backend.ts`、`packages/runtime-openai/src/controller.ts`、`packages/runtime-openai/src/history.ts`
  - 现状：`OpenAIBackend` 是只转发给 `RunController` 的薄壳，投影函数混在 `backend.ts`；15 行 `history.ts` 仅做 re-export 与类型转换。
  - 目标：将 `projectOpenAITurn` 独立至 `packages/runtime-openai/src/projection.ts`（与 `runtime-gemini` 对称）；精简转发壳（直接让 `OpenAIBackend` 承载 controller 职责或去掉冗余包装层）与薄壳 `history.ts`。

- [x] **B5. Web 前端单文件巨石与列表接口全量投影**
  - 位置：`apps/web/public/app.js`、`apps/web/src/server.ts#L118-L147`、`apps/web/src/{backend-selection,citations,stream-lifecycle}.test.ts`
  - 现状：1,175 行 `app.js` 混杂编辑器、Markdown/KaTeX、SSE 所有权状态机、引用渲染与页面控制，迫使 3 个单测用 `source.slice(indexOf(...))` + `vm.runInNewContext` 硬切片测试；`GET /api/sessions` 为每条会话（含归档）构建完整 `createSessionView`。
  - 目标：
    - 拆分 `apps/web/public/` 为职责清晰的 ES 模块（如 `markdown.js`、`editor.js`、`citations.js`、`stream.js`、`app.js`），由 `bundle-client.mjs` 继续打包输出为单一 `dist/public/app.js`；
    - 3 个前端测试改用正规 ES 模块导入，彻底消灭源码字符串切片；
    - 为 `GET /api/sessions` 提取轻量摘要函数，不再全量构建 `SessionView`，去掉无 `await` 的 `async`。

---

### C. 字段空转、无意义搬运与死代码

- [x] **C1. 零调用的接口成员与事件/视图空转字段**
  - 位置：`packages/protocol/src/index.ts`、`apps/web/src/session-view.ts`、`apps/web/src/server.ts`
  - 清理项：
    - 移除 `RunBackend.provider` 与 `RunBackend.project()`；
    - 精简 `NormalizedEventBase`：移除消费端零读取的 `outputIndex`、`provider`，将 `sequenceNumber` 设为可选（仅 OpenAI 携带，Gemini 不再拿 `eventIndex` 伪造 `sequenceNumber`），统一以 `eventIndex` 表达持久化事件序；统一 `SessionService.#stopActiveTurn` 两个分支的序号语义；
    - 精简 `ResponseEventRecord`：`sequenceNumber?: number` 可选（无 provider 序号时省略），移除冗余的 `unsequenced?: boolean` 与 Gemini 写入的假 `sequenceNumber: 0`；
    - 精简 `SessionView`（移除前端未读的 `lastSequenceNumber`、`responseId`）与 `SessionListItem`（移除未读的 `lastSequenceNumber`）。

- [x] **C2. 配置字段多级改名搬运与双份默认值**
  - 位置：`packages/config/src/index.ts`、`packages/runtime-openai/src/{factory,request}.ts`、`packages/runtime-gemini/src/{factory,request,transport}.ts`
  - 现状：`OpenAIConfig`/`GeminiConfig` 已经是完整必填配置，却在两家 `factory.ts` 重新声明全可选类型、写 40+ 行 `...(x === undefined ? {} : { enableX: x })` 改名搬运，在 `request.ts` 又写第二套硬编码默认值；`GeminiConfig.apiVersion` 配置了却无人消费、`transport`/`request` 仍硬编码 `"v1beta"`；`runtime-gemini/src/factory.ts` 无条件包一层 4 方法代理 `transport`。
  - 目标：统一两家后端设置字段名（不再 `webSearch` → `enableWebSearch` 改名搬运），移除双份默认值空转；移除空转的 `GeminiConfig.apiVersion`（或按配置单点透传）；仅在传入 `onRequest` 时包裹观测 transport。

- [x] **C3. 明确无用的死代码与历史残留文件**
  - 删除 `packages/runtime-openai/src/sse.ts` 与 `packages/runtime-openai/src/sse.test.ts`；
  - 删除 `packages/runtime-openai/src/reducer.ts#L506-L515` 的 `statusFromResponseEvent`；
  - 删除 `packages/runtime-openai/src/request.ts#L42-L43` 的 `DEFAULT_SESSION_FOLLOWING_INSTRUCTION`；
  - 删除 `packages/runtime-openai/src/controller.ts#L385` 多余导出 `ResponseCreateParamsStreaming`；
  - 删除 `packages/runtime-openai/src/errors.ts#L38` 的别名再导出，统一 `TurnHistoryError` 的 `this.name = "TurnHistoryError"`（原为 `"ReplayHistoryError"`）；
  - 删除 `apps/cli/src/prompts.ts` 中未使用的 `WEB_RELAXED_V1`、`WEB_RELAXED_V2`；
  - 删除 `apps/web/public/app.js` 中未使用的 `formatSessionOption` 与 `elements.empty`。

---

### D. 冗余校验、重复扫描与防御性样板

- [x] **D1. 消除多重重复校验**
  - 前端 `app.js`（拆分后的 `citations.js` / 消息渲染）：信任后端已生成的 `SourceCitation[]` 与已去重事件，不再对 `message.citations` 和刚校验过的 `annotation` 二次/三次套壳调用 `citationFromAnnotation()`；移除浏览器端对已去重 reasoning 流的冗余 `sequenceNumber` 去重；
  - `packages/web-tools`：将 URL 协议与凭据校验收敛为单一入口（初始请求在 `parseCommand` 校验一次，仅在 HTTP 3xx 重定向得到新 `Location` 时再校验新 URL）；
  - `apps/web/src/server.ts`：让 `parseBackend(value: unknown)` 直接接收 `unknown`，去掉路由里前置的 `typeof backend !== "string"` 重复检查。

- [x] **D2. 消除 7 处锁外 TOCTOU `loadMetadata` + 判断 + 写盘样板**
  - 位置：`runtime-openai/src/controller.ts`（3 处）、`runtime-gemini/src/backend.ts`（2 处）、`application/src/session-service.ts`（2 处）
  - 目标：`SessionStore` 提供锁内原子方法 `failTurnIfActive` / `abortTurnIfActive`（与 `stopTurn` 风格一致），各调用方一步完成条件收尾，不再在锁外调用带磁盘 IO 副作用的 `loadMetadata`。

- [x] **D3. 消除同一 `records` 数组上的重复 `resolveTurns()` 与高次扫描**
  - 位置：`packages/protocol/src/turns.ts`、`apps/web/src/session-view.ts`、`packages/application/src/session-service.ts`、`packages/runtime-openai/src/controller.ts`、`packages/runtime-gemini/src/{backend,reducer,projection}.ts`、`packages/backends/src/index.ts`
  - 目标：
    - `turns.ts` 暴露接受已解析 `ResolvedTurn[]` 的路径/历史辅助函数，避免 `resolveTurns → buildTurnPath → buildNativeHistory` 连续扫 2–3 遍；
    - `session-view.ts` 预建索引一次计算 `latestDescendantHead`（从 O(T³) 降至 O(T)）；
    - `restoredRun` 与 `GeminiAssembler.restore` 合并为单次遍历恢复；
    - `projectTurn` 直接接收 `provider`（或直接读 `records[0]`）而非每次线性 `records.find`。

- [x] **D4. 统一基础微工具并清理无效局部防御**
  - 将全仓重复 10 份的 `isObject`/`objectValue`/`object` 与重复 5 份的 `safeError`/`errorRecord` 收敛至 `@mas-chat/protocol` 的薄共享辅助函数（`isJsonObject`、`toErrorRecord`）；
  - 清理无效防御：`runtime-openai/src/reducer.ts#L161` 死条件 `mcp_call`/`image_generation_call`、`runtime-gemini/src/reducer.ts#L391` 重复 `structuredClone`、`apps/web/src/session-view.ts#L173` 对必填字段 `assistant.phase` 判 `!== undefined`；
  - 配合 C2 消除 `factory.ts` 等处 40+ 行 `...(x === undefined ? {} : { x })` 可选搬运噪音。

---

## 5. 分批执行计划与验证门禁

每批均保持仓库可编译、全量离线测试全绿后再进入下一批。

### Batch 1 — 协议瘦身与存储内核重构（`protocol` / `config` / `storage`）
- 覆盖项：A2、B2、B3（共享纯函数）、C1（协议与 journal 记录字段）、C3（`TurnHistoryError` 命名）、D2（原子条件写接口）、D3（`turns.ts` 复用）、D4（`isJsonObject`、`toErrorRecord`）。
- 重点改动：
  - `@mas-chat/protocol` 删除 `RunStore`、`EventCheckpoint`、`OpenAINativeItem`、`ResponseProjection*`、`DEFAULT_GEMINI_IDLE_TIMEOUT_MS`、`RunBackend.provider/project`、`NormalizedEvent.outputIndex/provider`、`ResponseEventRecord.unsequenced`；新增 `buildSessionInstructions`、`classifyActiveTurn`、`isJsonObject`、`toErrorRecord` 与基于 `ResolvedTurn[]` 的复用路径函数。
  - `@mas-chat/config` 承接 `DEFAULT_GEMINI_IDLE_TIMEOUT_MS`、`parseBackend(value: unknown)`、移除空转 `apiVersion`。
  - `@mas-chat/storage` 抽出 `applyRecordToMetadata`、拆分 `getMetadata`/`repairMetadata`、新增 `failTurnIfActive`/`abortTurnIfActive`、`recordTurnOutput` 对象化、合并 `locateSession` 单次读盘、去掉 `listSessionSnapshots` 读路径 `mkdir`、理顺 `parseJournal`。
- 验收：`pnpm typecheck && pnpm build && pnpm test`（重点核对 `journal.test.ts` 单次校验计数与 `parseJournal` 边界用例）。

### Batch 2 — 依赖倒置与业务编排收口（`application` / `backends`）
- 覆盖项：A1、A5（`backends` 依赖）、B3（行为修复）、D2（`SessionService` 原子收尾）、D3（`forkTurn` / `projectTurn`）。
- 重点改动：
  - `packages/application` 定义自有 `SessionRepository` 端口，`lease.ts` 接收 `verifyFormat` 回调，移除 `@mas-chat/storage` 生产依赖；`reconcileInterruptedSessions` 与 `#supersedeActiveTurn` 改用共享 `classifyActiveTurn`（保留 Gemini 未知续轮），统一 `#stopActiveTurn` 事件序号语义。
  - `packages/backends` 接收 `OpenAIRunStore & GeminiRunStore`，移除 `@mas-chat/storage` 生产依赖，`projectTurn` 按 `provider` 直接分派。
- 验收：`pnpm typecheck && pnpm build && pnpm test`（新增 Gemini `interactionIndex > 0` 无 `responseId` 重启不被误标失败的回归测试）。

### Batch 3 — 双 Runtime 对称整洁与 `web-tools` 收口（`runtime-openai` / `runtime-gemini` / `web-tools`）
- 覆盖项：A2（私有类型回归）、B1、B4、C2、C3（删 `sse.ts`、`statusFromResponseEvent` 等）、D1（`web-tools` URL 单次校验）、D2、D3、D4。
- 重点改动：
  - `packages/runtime-openai`：自有 `OpenAIRunStore` 端口、私有 `ResponseProjection`、拆出 `projection.ts`、去掉转发空壳与薄 `history.ts`、删除 `sse.ts`/`sse.test.ts`/`statusFromResponseEvent`/死分支、对齐配置结构消除 20+ 行改名搬运。
  - `packages/runtime-gemini`：自有 `GeminiRunStore` 端口、拆分 `#consume`、封装 `GeminiAssembler` 并统一「入口校验 + 可信状态应用」消除三份归并重复、合并 `restoredRun` 单次扫描、按需包裹 `onRequest`、对齐配置结构消除改名搬运。
  - `packages/web-tools`：消除初始 URL 二次校验（仅重定向目标再检）。
- 验收：`pnpm typecheck && pnpm build && pnpm test`（保持 OpenAI / Gemini 单次校验回归与本地工具续轮全绿）。

### Batch 4 — 入口层、前端模块化与文档同步（`apps/web` / `apps/cli` / `docs`）
- 覆盖项：A3、A4、A5（CLI `exports` 与 `config` 输出）、B3（Web `session-view` 未知续轮停止能力）、B5、C1（`SessionView`/`SessionListItem` 瘦身）、C3（删 `WEB_RELAXED_V1/V2`、`formatSessionOption`、`elements.empty`）、D1（前端引用单次校验、`server.ts` 单次 `parseBackend`）、D3（列表轻量摘要、视图索引优化）。
- 重点改动：
  - `apps/web/src`：类型化 `statusForError`、依赖注入 `project`、`session-view` 支持未知续轮显示可停止状态、移除 `SessionView` 空转字段、列表接口轻量摘要投影。
  - `apps/web/public`：拆分为模块化 ES 文件，去掉重复 citation 校验与冗余 reasoning 去重；将 `backend-selection.test.ts`、`citations.test.ts`、`stream-lifecycle.test.ts` 改为正规 ES 模块导入。
  - `apps/cli`：清理损坏 `exports`、修正 `config` 命令 `locked` 展示、`render.ts` 去掉 `provider === "gemini"` 特判、清理未用 prompt 常量。
  - 文档同步：更新 [docs/technical-route.md](technical-route.md) 中因删掉 `sse.ts`、`RunStore` 接口拆分、协议字段精简而变更的边界说明，并将本文状态更新为 Completed。
- 验收：`pnpm typecheck && pnpm build && pnpm test`，确认所有 200+ 离线测试与 web 前端打包全部通过。

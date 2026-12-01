# 技术路线决策（ADR 台账）

状态：Accepted  
建立日期：2026-09-20  
最近更新：2026-11-30（锁定 Schema v5.0 / Slice 5.7 清洁架构宪章：统一 `Thread` 执行串、闭合事件代数、纯函数 `TurnChannel`、`Schedule/TestClock`、零回调可观测性 `Layer` 与 9 道 AST 门禁）

> **阅读指南**：现行总体架构、闭合事件契约、v5.0 演进规范、四层记忆、上下文折叠与切片活性矩阵分别由 [daemon-architecture-design.md](./daemon-architecture-design.md)、[agent-event-architecture.md](./agent-event-architecture.md)、[personal-agent-v5-design.md](./personal-agent-v5-design.md)、[agent-memory-design.md](./agent-memory-design.md)、[context-folding-design.md](./context-folding-design.md) 与 [implementation-plan.md](./implementation-plan.md) 权威维护。本文按自新向旧记录当前仍持续生效的核心架构决策。

---

### 1. 闭合全 Agent 事件架构、统一 `Thread` 执行串与 Slice 5.7 零迁就重构（2026-11-29 ~ 11-30）
- **单一 `Thread` 执行串实体与异构洁净室 Subagent（详见 [agent-event-architecture.md](./agent-event-architecture.md) & [implementation-plan.md](./implementation-plan.md) §3）**：全仓 `Thread` 统一指**持久化的 Agent 会话与执行串**（`threads/<threadId>/turns.jsonl`，非 OS 多线程），彻底废除独立的 `Worker/Job` 第二物种、`DreamRunner` 第三物种及 `bots/epochs/signals/subscriptions` 多表胶水。常驻根 `Thread`（默认 `maxToolRounds = 6`）挂载个人记忆与 `BOARD.md`；模型侧通过 `subagent`（配 `ask_parent`、`await_threads`）派生隔离 Subagent `Thread`（默认 `maxToolRounds = 24`、`mountPersonalMemory: false`，默认继承父执行串强模型并支持显式指定跨供应商异构强模型执行洁净室复核）；机械遍历交由 Slice 6 PTC 脚本，批量浅层过滤交由 PTC 内无状态单步 `llm_map`。
- **闭合事件代数（`5 命令 × SubscriptionRef × 4 事件`）与零空闲驻留 Virtual Actor**：不建任何全局事件队列或持久化信箱表。写操作收敛为 CQRS `POST /api/threads/:id/commands -> 202 Accepted`（5 变体 `ThreadCommand`：`Submit[含可选 rollover] | Interrupt | ResolveCall | Rewind | Archive`），仅在活跃期由 `FiberMap<ThreadId>` 挂载局部内存 `Queue<ThreadCommand>`（`Idle / Suspended` 期占 `0` Fiber 与 `0` Queue）；工具挂起收敛为 `ToolOutcome.Deferred` → Layer 0 `@mas-chat/protocol` `YieldGateSignal({ callId, reason }) + runScopedCellBurst` 释放 `Scope` 冷挂起 → `ResolveCall` 原地回填 `function_result(callId)`；跨执行串汇合直接组合目标 `SubscriptionRef<CellState>.changes`（`All | Quorum | FirstSuspended`）；对外流出口收敛为唯一纯内存 `PubSub` `GET /api/events` 上的 4 类 `WorkspaceEvent`。
- **全栈 ADT、纯函数 `TurnChannel`、`Schedule/TestClock`、零回调可观测性 `Layer` 与 9 道 AST 门禁**：核心状态转移强制使用 `Data.TaggedEnum + Match.tagsExhaustive`（**AST Gate 7**）；单轮流归约、只读并发批处理、`identicalCallStreak >= 3` 重复调用熔断、`<steer_update>` 排空与 `inflight.json` 里程碑收口至 Layer 0 `TurnChannel`（Layer 2 仅作无损保留原生结构的薄 `ProviderFrame` 适配器）；全仓重试、探活、空闲回收、锁心跳与日程切至 `Effect` `Schedule + Clock` 与 `TestClock`（**AST Gate 8**）；移除 `*Store` 全部 `onXxx` 回调与在线 `recall_hit` 写入，由持久化切面在封轮单事务内派生 `usage_ledger / turns_fts / entity_edges`，同时确保唯一内核库 `state.sqlite` 仅归服务端守护进程与内核独占、薄客户端 `apps/cli` 与 `apps/web` 完全卸除 `@mas-chat/storage` 依赖（**AST Gate 9**）。
- **零迁就施工铁律**：Slice 5.7 执行期间一次性物理删除 22 个旧源码/提示词/测试文件（`6,230` 行），显式允许边缘非核心功能暂时留白，绑定旧架构的存量测试直接物理删除或按新契约重写，严禁编写任何兼容垫片或双轨分支，保持仓内 `pnpm test` 与 AST Gates 1–9 100% 全绿。

### 2. 全栈 `effect@4` 单一标准库、原生并行 `tsc` 与双端协议级热长连接（2026-11-28 ~ 11-29）
- **TypeScript 7 与全栈官方 `effect@4` 微内核（详见 [personal-agent-v5-design.md](./personal-agent-v5-design.md) §1）**：全仓升级至 `typescript@7.0.2` 原生并行编译器（`~1.0s` 全量检查），`@mas-chat/protocol` 唯一外部运行时依赖锁定为零子依赖标准库 `"effect"`（`effect@4.1.7`），统一以 `Effect.Schema` 作为配置、HTTP/CLI 边界、日志与工具 JSON Schema / `.d.ts` / `.pyi` 桩代码的单一真源，开启 **AST Gate 6** 反双栈棘轮（服务端仅 `apps/daemon` 持有唯一 `ManagedRuntime`，严禁裸 `AbortController` 与内核层裸 `new Promise`）。
- **双端协议级热长连接池**：OpenAI `/v1/responses` 采用持久化双向 WebSocket 热租约池（`store: false`、`stream_id` 复用、断连回退本地 `turns.jsonl` 重放）；Gemini Interactions 采用受管 HTTP/2 Keep-Alive 连接复用池（联动 `SleepWakeMonitor` 合盖唤醒排空半开死连接）。

### 3. 同心三环安全边界、单写者零信任守护进程与单源三栏工作台（2026-11-27 ~ 11-28）
- **同心三环与四级可变性安全门禁（详见 [daemon-architecture-design.md](./daemon-architecture-design.md)）**：严格区分「永久禁止裸宿主机 Shell / 自动篡改代码仓库」与「受控借力操作系统原生服务」——**Ring 0** 为 `effect@4` 认知与事件微内核；**Ring 1**（Slice 6 `@mas-chat/sandbox-compute`）为绑定 `<MAS_CHAT_DATA_DIR>/workspaces/<threadId>/` 的 Node.js 24 `node --permission` 跨三端沙盒与隔离 Python（PEP 578 + macOS `sandbox-exec` 禁网 + `taskpolicy -b` 能效核钳制），配只暴露 `read_only` 操作的 `PtcHostBridge`；**Ring 2**（Slices 7–8）为无 Shell 固定 `argv` 原生只读连接器（`vault:` Spotlight / `textutil` / Vision OCR）与第四档 `approval_required` 带外 Touch ID / Web 审批闸门。
- **单写者守护进程与薄客户端隔离**：`apps/daemon` 独占持有 `.chat-runtime-v2` 与 `state.sqlite` 租约（`PID` 存活优先于挂钟 `mtime` 防休眠脑裂），首行通过 `@mas-chat/loopback` 强制校验回环 `Host`、`Origin` 与恒定时间 `0600` Bearer 鉴权；`apps/web` 与 `apps/cli` 作为纯 HTTP/SSE 薄客户端共存，服务端出口物理剥离推理密文/签名与原始代码载荷，前端由纯函数 `WorkbenchStore` 单源投影。

### 4. 单层扁平四级记忆、`BOARD.md` 小节三路合并与 `180k` 零旁路冷折叠（2026-11-25 ~ 11-27）
- **四级纯 Markdown 个人记忆与系统 `Dream`（详见 [agent-memory-design.md](./agent-memory-design.md) & [agent-memory-reference.md](./agent-memory-reference.md)）**：实时对话仅向 `memory/inbox/*.md` 追加原子便签；`MEMORY.md`（≤ 200 行 / ≤ 16 KB）严守零具体偏好断言的纯中性一跳路由防跨模显著性劫持；`topics/*.md` 必填单行 `summary` 并支持 `kind: "rubric"` 方法论标尺（如 `topics/reading-craft.md`）；离线 `Dream` 消费增量 `turns.jsonl` 与真实人类纠偏 `friction_events` 执行隐式级联失效裁决。
- **`BOARD.md` 快慢解耦与 `Inline & Spill` 链式召回**：`board/BOARD.md`（≤ 120 行 / ≤ 8 KB）按 `##` 小节执行亚毫秒级确定性三路合并；单上下文帧内顶层 `frozenInstructions` 逐字节冻结保 95% 前缀缓存，帧内白板变更经输入尾部 `<board_delta>` 增量注入；全仓跨组件注入与 `recall` 统一遵守 `DEFAULT_INLINE_CHAR_BUDGET = 2,400` 字符内联与游标续读。
- **一轮一行 `turns.jsonl` 与 `180k` 单调机械冷折叠（详见 [context-folding-design.md](./context-folding-design.md)）**：流式增量仅驻内存并在 5 个恢复里程碑刷写 `inflight.json`，终态向 `turns.jsonl` 追加单行记录（严格仅含 `session.created` 与 `turn.committed`）；跨过 `MAS_CHAT_FOLD_TRIGGER_CHARS=180000`（剔除签名/密文字节，保护最近 2 轮与 6 轮内重型锚点轮）时，100% 保留用户原话、轮内 `<steer_update>`（`SteerTurnPart`）与终态回答原文，零模型开销地将冷轮中间推理与工具往返折叠为机械坐标路标（OpenAI 置入 `phase: "commentary"`，Gemini 挂于 `user_input` 尾部防文风污染）。

### 5. 双官方原生流式底座与单次边界校验基石（2026-09-20 ~ 2026-11-23）
- **零框架直连双官方 SDK 与执行串强绑定**：并列加载 `OPENAI_*` 与 `GEMINI_*` 配置，无隐式默认后端，密钥仅在实际调用对应供应商时校验；每条 `Thread` 创建时永久绑定 `provider + api + model`，严禁跨供应商混发原生历史。
- **OpenAI Responses 与 Gemini Interactions 原生铁律**：OpenAI 强制 `store: false` + 会话级 `prompt_cache_key` + 无 `previous_response_id` 全量本地重放（保留 `encrypted_content` 与 `phase`，仅在显式配置允许且上游返回 HTTP 400 不支持 `background` 时降级前台）；Gemini 采用 `background: true` + `store: true` 流式执行且不传 `previous_interaction_id`（无损保留 `ThoughtStep.signature`，按任务 ID + 不透明字符串 `event_id` 恢复流并向服务端确认 `cancel`）。
- **单次入口校验与脱敏深层诊断**：外部不可信边界经 `Effect.Schema` 严格校验一次（拒绝静默类型退化），事件重放严格幂等；异常诊断向下遍历有界 `error.cause` 提取底层套接字/代理错误码与字段路径，严禁记录或回显任何 API Key、Cookie 与原始凭据载荷。

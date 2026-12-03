# 技术路线决策记录（ADR 台账）

状态：Accepted  
最近更新：2026-12-02（原位替换重构治理、纯结构化 AST Gates 1–8 收敛与 Slice 6 运行时微内核重编排）

> **说明**：现行完整架构以 [daemon-architecture-design.md](./daemon-architecture-design.md)、[architecture-diagrams.md](./architecture-diagrams.md)、[agent-memory-design.md](./agent-memory-design.md)、[context-folding-design.md](./context-folding-design.md) 与 [implementation-plan.md](./implementation-plan.md) 为准。本台账按时间倒序保留关键取舍及其动因，避免现行设计文档背负历史演进包袱。

---

### 1. 原位替换重构铁律、纯结构化 AST 门禁与 Slice 6 运行时微内核升格（Slices 5.8–6，2026-12-02）
- **摒弃水平双轨预切与名义化 AST 门禁**：跨层内核重构若采用「先横切 `protocol + storage` 造新模块并堆砌白盒测试、留 `daemon-core` 跑旧引擎」的双轨施工，必然导致新旧两套世界观并存或大面积返工；同时把具体业务函数名/类名/属性名/墓碑文件写进 AST 测试会使门禁退化为阻碍删改的 `assert function name`。全仓确立**强制原位替换（唯一在位）、功能/语义/结构/对象显式可删除权与旧测试先删重写**铁律；移除多子智能体逐步盲审插件，`architecture-dag.test.ts` 严格收敛为仅认包拓扑、编译标志与 JS/Node/Effect 语言级原语的 **Gates 1–8**。
- **Slice 5.8 封板外围 `ocap Facets`，内核微内核重铸独立升格为 `Slice 6`**：`@mas-chat/storage` 锁死由 `@mas-chat/daemon-core` 唯一持有（`#private`），对外配发窄能力句柄（`UserWorkbenchFacet`、`ParentSubagentFacet`、`OwnedChildFacet`）与 `UserThreadCommandSchema`；耦合 `Thread` 纯数据状态与 `TurnDraft`/`ToolCallBatch` 代数、真 4 通道 `Effect` 资源生命周期、统一快照落盘 `saveThreadSnapshot`、常驻 `AgentCell` 单调纪元回流、`AuxModelPool` 与 `PromptRecipe` 整体升格为 **`Slice 6`**（原 `Slices 6–9` 顺延为 `Slices 7–10`）。

### 2. 统一 `Thread` 执行串、闭合事件代数与零迁就清洁重铸（Slice 5.7，2026-11-30）
- **废除 `Bot / Worker / Dream` 多物种**：有了受控计算沙盒（PTC）与单步 `llm_map` 后，“让廉价小模型独立跑 24 步循环的 `Worker`”属于复杂度光谱上的伪生态位。全仓收敛为单一持久化执行串 `Thread`（`threads/<threadId>/turns.jsonl`，控制块 `AgentCell`），根执行串常驻挂载个人记忆，子执行串（`subagent` + `ask_parent` + `await_threads`）默认无个人记忆并支持跨供应商强模型洁净室盲审，`Dream` 降维为标准系统 `Thread`。
- **闭合三层事件代数与零全局队列**：物理删除 `bots/epochs/jobs/signals/subscriptions` 6 张旧表与第二套 `memory-index.sqlite`，不建持久化信箱或事件表。写入口收敛为 CQRS `5` 变体 `ThreadCommand`（`202 Accepted`），运行期由 `FiberMap<ThreadId>` 按需挂载局部内存队列（`Idle / Suspended` 占 `0` Fiber / `0` Queue）；工具等待收敛为 `ToolOutcome.Deferred -> YieldGateSignal -> Suspended -> ResolveCall`；跨线程汇合走水平触发 `SubscriptionRef<CellState>`；对外唯一 SSE 流收敛为内存 `PubSub` 上的 `4` 类 `WorkspaceEvent`。
- **纯函数流归约、虚拟时钟与零回调可观测性**：Layer 2/3 彻底剥离 `TurnRunStore` 与 `@mas-chat/storage` 依赖；服务端定时与重试全量切至 `Effect` `Schedule + Clock`（Gate 8）；状态裁决强制 `Match.tagsExhaustive`（Gate 7）；移除 `*Store` 全部 `onXxx` 构造回调，改为封轮单事务派生账单/全文索引/引用边，薄客户端 `cli/web` 100% 卸除 `storage` 依赖（Gates 1–2）。

### 3. 全栈 `effect@4` 单一标准库、TypeScript 7 与双端热长连接池（Slices 5.5–5.6，2026-11-29）
- **单一函数式底座与单真源 Schema**：全仓采用 `typescript@7.0.2` 原生并行编译器（`~1.0s` 检查），`@mas-chat/protocol` 唯一外部运行时依赖锁定为 `"effect"`，以 `Effect.Schema` 统一配置、HTTP/CLI、日志及工具 JSON Schema / `.d.ts` / `.pyi` 桩编译，上线 Gate 6 反双栈棘轮。
- **双端协议级热连接**：OpenAI `/v1/responses` 采用持久化双向 WebSocket 热租约池（`store: false`）；Gemini Interactions 采用受管 HTTP/2 Keep-Alive 连接复用池（联动休眠唤醒排空半开连接）。

### 4. 同心三环安全边界与单写者零信任守护进程（Slices 4–5，2026-11-28）
- **拒绝裸宿主机 Shell，受控借力原生 OS 原语**：永久禁止向 LLM 暴露通用交互式 Shell 或代码仓扫改权限；Ring 1（Slice 7）采用 `node --permission` 与隔离 Python + 只读 `PtcHostBridge`；Ring 2（Slices 8–9）采用固定无 Shell `argv` 只读连接器（`vault:`）与带外 Touch ID / Web 审批闸门（`approval_required`）。
- **单写者租约与薄客户端单源投影**：`apps/daemon` 独占持有 `.chat-runtime-v2` 与 `state.sqlite`（`PID` 活性优先于挂钟 `mtime` 防休眠脑裂），经 `@mas-chat/loopback` 实施 `Host + Origin + 0600 Bearer` 零信任校验；`apps/web` 基于初始快照 + 单一 SSE 流做纯函数 `WorkbenchStore` 投影。

### 5. 单层扁平四级记忆、`BOARD.md` 三路合并与 `180k` 零旁路冷折叠（Slices 2–3.5，2026-11-27）
- **单层扁平纯 Markdown 记忆（详见 [reference/agent-memory-reference.md](./reference/agent-memory-reference.md) 消融实证）**：实时热路径仅追加 `memory/inbox/*.md`；`MEMORY.md` 严守零具体偏好断言的纯中性路由防跨模显著性劫持；`topics/*.md` 保持单层扁平（禁多层递归摘要与僵化 JSON 模具），离线 `Dream` 结合 `friction_events` 执行隐式级联失效裁决。
- **`BOARD.md` 快慢解耦与 `180k` 保正文机械折叠**：单帧内冻结顶层 `frozenInstructions` 保 95% 前缀缓存，白板按 `##` 小节执行三路合并并以尾部 `<board_delta>` 同步；跨过 `180k` 明文脚手架水位时，零旁路模型开销地折叠冷轮中间推理与工具输出（OpenAI 置入 `commentary`，Gemini 挂于 `user_input` 尾部），100% 保留用户原话、`<steer_update>` 与终态回答。

### 6. 双官方原生流式底座与单次边界校验（Slice 1，2026-09-20 ~ 11-23）
- **零第三方框架直连双官方 SDK**：对等加载 `OPENAI_*` 与 `GEMINI_*`，按线程永久绑定供应商，完整保留 OpenAI `encrypted_content`/`phase` 与 Gemini `ThoughtStep.signature` 及独立后台恢复游标；外部不可信输入在边界经 `Effect.Schema` 严格校验一次（拒绝静默退化），诊断遍历 `error.cause` 且严格脱敏凭据。

# 技术路线决策记录（ADR 台账）

状态：Accepted  
最近更新：2026-12-02（Slice 5.8 `Thread` 耦合状态代数、单发 `Step` 回流与常驻 `AgentCell` 架构定型）

> **说明**：现行完整架构以 [daemon-architecture-design.md](./daemon-architecture-design.md)、[architecture-diagrams.md](./architecture-diagrams.md)、[agent-memory-design.md](./agent-memory-design.md)、[context-folding-design.md](./context-folding-design.md) 与 [implementation-plan.md](./implementation-plan.md) 为准。本台账按时间倒序保留关键取舍及其动因，避免现行设计文档背负历史演进包袱。

---

### 1. `Thread` 整体耦合状态代数、三域一致性、单调纪元 `Step` 回流与自包含副作用契约（Slice 5.8，2026-12-02）
- **外围对象能力门禁（ocap Facets）与 13-Gate 死门禁棘轮**：拒绝用 `actorRole / isAdmin` 标签在运行期做伪鉴权；`@mas-chat/storage` 锁死由 `@mas-chat/daemon-core` 唯一持有（`#private`），对外按入口配发窄能力句柄（`UserWorkbenchFacet`、`ParentSubagentFacet`、`OwnedChildFacet`）与剥离特权字段的 `UserThreadCommandSchema`。
- **正交拆分 `ThreadIdentity ⊕ authorizedRefs` 并嵌套锁死「历史位置 × 上下文帧 × 4 态轨迹」**：将终生只读的 `ThreadIdentity`（含静态能力开关与 `rubricRefs`）同单调持久增长的 `authorizedRefs` 拆离（根治 `Suspend -> Resume` 丢引用 `403` 缺陷，并在跃迁守卫中强制 `SuspendReason` 与 `ThreadIdentity` 对齐）；砍除冗余顶层 `Queued` 态，将已提交基座收口为 `CommittedBase = Genesis | Branched { headTurnId, turnCount, frame: SealedFrame | RolloverArmed }` 并由 `Idle | Running | Suspended | Archived` 包裹只读 `base`，唯有 `completed` 结轮才原子前滚 `base`，主干 `TurnCommittedRecord` 自包含帧坐标使 `Rewind` 精确可逆。
- **三类一致性切分、全生命周期单调纪元与自包含工具四铁律**：保持常驻轻量 `AgentCell`（不做 Orleans 闲置驱逐，`Idle / Suspended` 天然 `0` Fiber / `0` Socket）；`Thread` 内存态与本机持久事实（`turns.jsonl / inflight.json / state.sqlite saveThreadSnapshot`）在单线程门内直接同步串行落盘（零伪异步刷库协议、零全局 `#statePublishMutex`），仅网络/子进程资源走最终一致异步收敛；`stepEpoch / watchEpoch` 在 `AgentCell` 全生命周期严格单调递增绝不跨轮清零，远端 `cancelStep` 内聚于 `runModelStep` 中断终结器，`usage_ledger` 按 `(thread_id, turn_id, step_epoch)` 幂等防重计费；确立「`Deferred` 前零持久写（`thread_watches / approval_tickets` 随进入/离开 `Suspended` 同事务物化核销）、拔除 `mintAuthorizedRef` 旁路回调改纯值回流、父线程 `Archive` 级联收口、文件原子 `rename`」四条自包含边界，确保纪元失效丢弃返回值时不遗留悬空外部状态。

### 2. 统一 `Thread` 执行串、闭合事件代数与零迁就清洁重铸（Slice 5.7，2026-11-30）
- **废除 `Bot / Worker / Dream` 多物种**：有了受控计算沙盒（PTC）与单步 `llm_map` 后，“让廉价小模型独立跑 24 步循环的 `Worker`”属于复杂度光谱上的伪生态位。全仓收敛为单一持久化执行串 `Thread`（`threads/<threadId>/turns.jsonl`，控制块 `AgentCell`），根执行串常驻挂载个人记忆，子执行串（`subagent` + `ask_parent` + `await_threads`）默认无个人记忆并支持跨供应商强模型洁净室盲审，`Dream` 降维为标准系统 `Thread`。
- **闭合三层事件代数与零全局队列**：物理删除 `bots/epochs/jobs/signals/subscriptions` 6 张旧表与第二套 `memory-index.sqlite`，不建持久化信箱或事件表。写入口收敛为 CQRS `5` 变体 `ThreadCommand`（`202 Accepted`），运行期由 `FiberMap<ThreadId>` 按需挂载局部内存队列（`Idle / Suspended` 占 `0` Fiber / `0` Queue）；工具等待收敛为 `ToolOutcome.Deferred -> YieldGateSignal -> Suspended -> ResolveCall`；跨线程汇合走水平触发 `SubscriptionRef<CellState>`；对外唯一 SSE 流收敛为内存 `PubSub` 上的 `4` 类 `WorkspaceEvent`。
- **纯函数 `TurnChannel`、虚拟时钟与零回调可观测性**：Layer 2/3 彻底剥离 `TurnRunStore` 与 `@mas-chat/storage` 依赖，流归约与里程碑落盘收口至 Layer 0 `TurnChannel`；服务端定时与重试全量切至 `Effect` `Schedule + Clock`（Gate 8）；状态裁决强制 `Match.tagsExhaustive`（Gate 7）；移除 `*Store` 全部 `onXxx` 构造回调，改为封轮单事务派生账单/全文索引/引用边，薄客户端 `cli/web` 100% 卸除 `storage` 依赖（Gate 9）。

### 3. 全栈 `effect@4` 单一标准库、TypeScript 7 与双端热长连接池（Slices 5.5–5.6，2026-11-29）
- **单一函数式底座与单真源 Schema**：全仓采用 `typescript@7.0.2` 原生并行编译器（`~1.0s` 检查），`@mas-chat/protocol` 唯一外部运行时依赖锁定为 `"effect"`，以 `Effect.Schema` 统一配置、HTTP/CLI、日志及工具 JSON Schema / `.d.ts` / `.pyi` 桩编译，上线 Gate 6 反双栈棘轮。
- **双端协议级热连接**：OpenAI `/v1/responses` 采用持久化双向 WebSocket 热租约池（`store: false`）；Gemini Interactions 采用受管 HTTP/2 Keep-Alive 连接复用池（联动休眠唤醒排空半开连接）。

### 4. 同心三环安全边界与单写者零信任守护进程（Slices 4–5，2026-11-28）
- **拒绝裸宿主机 Shell，受控借力原生 OS 原语**：永久禁止向 LLM 暴露通用交互式 Shell 或代码仓扫改权限；Ring 1（Slice 6）采用 `node --permission` 与隔离 Python + 只读 `PtcHostBridge`；Ring 2（Slices 7–8）采用固定无 Shell `argv` 只读连接器（`vault:`）与带外 Touch ID / Web 审批闸门（`approval_required`）。
- **单写者租约与薄客户端单源投影**：`apps/daemon` 独占持有 `.chat-runtime-v2` 与 `state.sqlite`（`PID` 活性优先于挂钟 `mtime` 防休眠脑裂），经 `@mas-chat/loopback` 实施 `Host + Origin + 0600 Bearer` 零信任校验；`apps/web` 基于初始快照 + 单一 SSE 流做纯函数 `WorkbenchStore` 投影。

### 5. 单层扁平四级记忆、`BOARD.md` 三路合并与 `180k` 零旁路冷折叠（Slices 2–3.5，2026-11-27）
- **单层扁平纯 Markdown 记忆（详见 [reference/agent-memory-reference.md](./reference/agent-memory-reference.md) 消融实证）**：实时热路径仅追加 `memory/inbox/*.md`；`MEMORY.md` 严守零具体偏好断言的纯中性路由防跨模显著性劫持；`topics/*.md` 保持单层扁平（禁多层递归摘要与僵化 JSON 模具），离线 `Dream` 结合 `friction_events` 执行隐式级联失效裁决。
- **`BOARD.md` 快慢解耦与 `180k` 保正文机械折叠**：单帧内冻结顶层 `frozenInstructions` 保 95% 前缀缓存，白板按 `##` 小节执行三路合并并以尾部 `<board_delta>` 同步；跨过 `180k` 明文脚手架水位时，零旁路模型开销地折叠冷轮中间推理与工具输出（OpenAI 置入 `commentary`，Gemini 挂于 `user_input` 尾部），100% 保留用户原话、`<steer_update>` 与终态回答。

### 6. 双官方原生流式底座与单次边界校验（Slice 1，2026-09-20 ~ 11-23）
- **零第三方框架直连双官方 SDK**：对等加载 `OPENAI_*` 与 `GEMINI_*`，按线程永久绑定供应商，完整保留 OpenAI `encrypted_content`/`phase` 与 Gemini `ThoughtStep.signature` 及独立后台恢复游标；外部不可信输入在边界经 `Effect.Schema` 严格校验一次（拒绝静默退化），诊断遍历 `error.cause` 且严格脱敏凭据。

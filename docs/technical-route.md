# 技术路线决策（ADR 台账）

状态：Accepted  
建立日期：2026-09-20  
最近更新：2026-11-28（Slice 5.5 封板实测 `typescript@7.0.2` + 双端长连接；废止 Layer 0 半步隔离折中，锁定全栈 `effect@4` 六条替换式重构宪章 `Slice 5.6` 与 Schema v5.0 路线）

> **阅读指南**：现行总体架构、v5.0 演进规范、四层记忆、上下文折叠与切片活性矩阵分别由 [daemon-architecture-design.md](./daemon-architecture-design.md)、[personal-agent-v5-design.md](./personal-agent-v5-design.md)、[agent-memory-design.md](./agent-memory-design.md)、[context-folding-design.md](./context-folding-design.md) 与 [implementation-plan.md](./implementation-plan.md) 权威维护。本文按时间倒序记录改变系统锁定边界的关键架构决策。

---

### 2026-11-28：全栈 `effect@4` 替换式重构宪章（`Slice 5.6`）与 Post-Slice 5（Schema v5.0）演进边界定型
- **Slice 5.5 实证基准与废止「半步隔离缴税」（详见 [personal-agent-v5-design.md](./personal-agent-v5-design.md) §1）**：全仓升级至 `typescript@7.0.2`（Go 原生并行编译器 `tsc`），13 包全量类型检查耗时从 `7.39s` 骤降至 **`1.03s`**；双端热长连接（OpenAI `/v1/responses` 双向 WebSocket 池 + Gemini 受管 Keep-Alive 连接复用与唤醒排空）及 `effect@4.1.7` 内核原语已全绿封板（`44` 文件 / `347` 单测）。同时实证表明，若继续强迫 `@mas-chat/protocol` 维持零外部依赖，会导致协议与业务包反复手搓同步光学库（`optics.ts`）、边界解码器（`boundary.ts`）、JSON Schema 门禁（`tool-schema-gate.ts`）与双套主从执行循环（全仓膨胀至 `52,716` 行生产代码）。鉴于 `effect@4.1.7` 本身零外部子依赖且支持 `esbuild` 浏览器摇树打包，正式废止半步隔离折中，确立 **全栈官方 `effect@4` 单一标准库路线（OpenCode 路线）**——`@mas-chat/protocol` 唯一放行 `"effect"`，严守「零第三方通用 LLM Agent 框架、Layer 2 独占官方 `openai`/`@google/genai` SDK、对大模型 100% 暴露地道母语级 TS/Python 脚本与声明式编排（绝不逼 LLM 手写 `Effect`/`HKT`）」边界。
- **插入零新功能纯替换切片 `Slice 5.6` 与六条铁律（「打扫干净屋子再接客」，详见 [personal-agent-v5-design.md](./personal-agent-v5-design.md) §1.6 & [implementation-plan.md](./implementation-plan.md) §3）**：在进入 Slice 6–9 新特性前，按 Batch A（Layer 0–1：`Effect.Schema` + `JsonSchema` 唯一真源，`git rm` `optics.ts`/`boundary.ts`/`tool-schema-gate.ts`/手写异常类与裸 JSON Schema 字面量）→ Batch B（Layer 2–3：流与取消 `Scope` 化）→ Batch C（Layer 4–5：`PubSub` `ReplayWindow` + `PartitionedSemaphore` `git rm` `keyed-mutex.ts`/`sse-sink.ts`，`BotSupervisor` 与 `WorkerPoolScheduler` 合流为单一 `AgentCell`，`apps/daemon` 唯一持有 `ManagedRuntime`，开启第 6 道反双栈 AST 棘轮）完成彻底清仓，强制要求生产代码**净减少 ≥ 2,000 行**且零兼容包装层过夜。
- **一等 `AgentCell` 进程模型与零时间戳轮询 `ContinuationTicket`（详见 [personal-agent-v5-design.md](./personal-agent-v5-design.md) §2）**：彻底退役 v4.2 一次性二等 Worker 假设，主从统一收敛至五态 `AgentCell`（支持受限 Worker 多轮持久化轨迹、`[BLOCKED]` 零内存挂起、`worker.resume` 原地冷恢复与 `tail_continue` 尾递归换帧）；长等待期释放 `Fiber + Scope` 落盘 `continuation_tickets` / `gate_dependencies`，由 SQLite `SAVEPOINT` 状态变迁微秒级驱动 `all / quorum / race / state_edge` 纯因果唤醒（零轮询），补齐常驻 Bot `idle` 态自治接续三道防自激护栏；日志投影 `WakeClock` 仅承载超时兜底边与世界时间日程（联动 `SleepWakeMonitor` 错峰自愈）。
- **双端协议级热长连接、`gemini-4-hydrogen` 分层与可治理 Action / Workflow / Proactive 闭环（详见 [personal-agent-v5-design.md](./personal-agent-v5-design.md) §3–§5）**：热突发期走 OpenAI WS 池与 Gemini Keep-Alive 池，静默期零伪心跳依托 `gemini-4-hydrogen`（\$0.15/M 冷输入，\$0.015/M 缓存输入）承担高频分诊与并行初筛；分离免批 `Action Outbox` 草稿预备与第四档 `mutability: "approval_required"` 非阻塞票据闸门；平级新增 `.chat-runtime-v2/workflows/*.md`（Selective 静态图预检 ⊕ 动态执行）与三级主动降噪漏斗，按 `Slice 5.6 → 6 → 7 → 8 → 9` 依序封板。

### 2026-11-28：Slice 5 三栏全双工桌面工作台封板与 `packages/application` 退役
- **无锁同源零信任回环网关（`apps/web`）**：卸除本地存储锁与 `@mas-chat/backends` 依赖，通过单飞互斥复用或拉起唯一单写者 `apps/daemon`（与 `mas-chat` CLI 零锁共存）；首行强制校验回环 `Host`、`Origin`、`Sec-Fetch-Site` 及恒定时间 `X-Mas-Workbench-Token`（同源注入 `<meta>` + `HttpOnly; SameSite=Strict` Cookie）；对遗留 Schema v3 目录坚持显式一键事务升级。
- **服务端出口脱敏与单向纯状态投影**：`apps/daemon` 新增脱敏时间线与增强白板端点，服务端出口物理剥离推理签名、原始 `code_execution` 代码与巨型原始载荷；前端以纯函数 `WorkbenchStore`（单调 `Last-Event-ID` 幂等去重）驱动左栏常驻席位/信号晋升/换帧、中栏跨 Epoch 连续流与四档全双工输入台（Gear 1～4 + 跨席位无偏二审）、右栏四合一工作台（`BOARD.md` 三路合并、Worker 任务台、四层记忆与 `Dream`、三维分账与 `180k` 水位仪）。
- **清退过渡接缝 `B1`**：整包物理删除 `packages/application`（同步清退 `proper-lockfile`）与 `RunBackend.cancel` 历史别名。

### 2026-11-28：Slice 4.5 全仓构造性整固（Fix-by-Construction）与深模块内聚
- **7 大构造性原语收口（详见 [slice-4.5-arch-remediation-plan.md](./slice-4.5-arch-remediation-plan.md)）**：落地 `CodedDomainError` + `assertNever` 穷尽错误分类、`exhaustiveTuple` + `createBoundaryDecoders` + `ToolHub` 单真源 Schema 守门 + 自封口 `runWithCliArgs`、`SqliteKernelDb` 嵌套 `SAVEPOINT` 事务与具名 CAS 状态转移、`KeyedMutex` + 主动后台泵 `RunCell` + 差集快照回滚 + 休眠安全锁 `acquirePidSafeFileLock`、`GeminiAssembler` 里程碑惰性求值 + `ToolHub` 标准指纹死循环看门狗 + 有界 `createBoundedSseSink` + 强制有界 `listJobs({ limit })`，以及首行单咽喉 `enforceLoopbackZeroTrust`。
- **深模块内聚与 CI 架构棘轮**：按正交领域职责拆解仓储/路由/命令/流与取消模块，同时恪守 Ousterhout Deep Modules 原则（废除机械行数上限熔断，保持类 `#private` 状态内聚封装）；`architecture-dag.test.ts` 自动强锁全依赖字段（含 `devDependencies`）与生产源码静态导入单向 DAG、厂商 SDK 隔离及 Layer 0 零具名业务工具硬编码。

### 2026-11-27：同心三环架构（v4.2）、Slice 4 守护进程与透明工具中台定型
- **同心三环与四级可变性门禁（详见 [daemon-architecture-design.md](./daemon-architecture-design.md)）**：确立 **Ring 0**（跨平台零依赖认知与事件微内核，Slices 1–5）、**Ring 1**（Slice 6 `@mas-chat/sandbox-compute` 近存受控算力舱：可插拔 `ComputeRunner`，采用 Node.js 24 原生 `node --permission` 跨三端沙盒与 Python PEP 578 + macOS `sandbox-exec` + `taskpolicy -b` 能效核钳制，工作目录 `<MAS_CHAT_DATA_DIR>/workspaces/<epochId|jobId>/` 跨步复用，宿主 `PtcHostBridge` 严格只暴露 `read_only` 操作并导出 `artifact:`）与 **Ring 2**（Post-Slice 6 受控原生系统服务桥与 `approval_required` 带外 Touch ID / Web 审批环，严守 `execFile(..., { shell: false })` 与敏感路径黑名单）。
- **Slice 4 单写者守护进程与薄 CLI**：`apps/daemon` 独占持有 `.chat-runtime-v2`（Schema v4）租约（`PID` 存活优先于挂钟 `mtime` 防休眠脑裂），提供 `127.0.0.1` HTTP 控制面、W3C `Last-Event-ID` 单连接多路复用 SSE 与 `SleepWakeMonitor` 唤醒自愈；`apps/cli` 重写为零本地存储锁薄客户端。
- **单真源透明工具中台与动态血缘闭环**：`@mas-chat/protocol` 引入原子级 `ToolOperationSpec` 与零依赖 `.pyi` / `.d.ts` 桩编译器，支持动作级 `read_only` 自动 `Promise.all` 并行、`sdk_only` 按需折叠、6 类 `PtcFailureKind`、`ToolPreemptedError` 残局保真，以及 `doc:*` / `artifact:*` 运行期 `mintAuthorizedRef` 动态授权与 `cites` 图谱落边。

### 2026-11-26 ~ 11-27：v4/v4.1 常驻多 Bot 微内核、四层扁平记忆与 `BOARD.md` 三路合并
- **主从双层本体二分与无 `peer` 约束**：常驻个性化 Bot（前台默认 `maxToolRounds = 6`，水下滚动 `Epoch` 换帧，顶层 `instructions` 单帧逐字节冻结保 95% 前缀缓存）与零画像后台 Worker（`maxToolRounds = 24`，深度锁死为 `1`，物理剥离 `MEMORY.md`/`user.md`/`BOARD.md` 写权限，仅按 `JobBrief` 挂载 `refs ∪ rubricRefs ∪ runMintedRefs`）正交分离；严禁 LLM 可调用的 Bot 间私聊工具，跨席位审视仅经人类可读 `BOARD.md` 或显式中性二审（`sayNeutralReview`）。
- **微秒级 `state.sqlite` 总线、`BOARD.md` 三路合并与 `Inline & Spill` 召回**：运行拓扑由内核微秒级直写并以 `<live_state>` 注入；`BOARD.md`（≤ 120 行 / ≤ 8 KB）按 `##` 小节执行亚毫秒级确定性三路合并，帧内变更以输入尾部 `<board_delta>` 同步；全系统信号与 `recall` 统一遵循 `Inline & Spill`（≤ 2,400 字符内联 + 游标续读）与 M:N 作用域订阅 Fast Path 直通。
- **单层扁平四级记忆与手动 `Dream`（详见 [agent-memory-design.md](./agent-memory-design.md) & [agent-memory-reference.md](./agent-memory-reference.md)）**：锁定实时对话仅追加 `memory/inbox/*.md`、`MEMORY.md`（≤ 200 行）纯中性一跳路由、`memory.search` 全景卡片返回，以及消费 `friction_events` 执行隐式级联失效裁决的手动 `DreamRunner`；删除 `prompts/literature-reader.md`，切换为精简通用的 `prompts/personal-agent.md`、`prompts/worker-executor.md` 与种子标尺 `prompts/topics/reading-craft.md`。

### 2026-11-25 ~ 11-26：一轮一行 `turns.jsonl`、可逆上下文折叠、`TurnAnatomy` 与源头脱水
- **追加式 `turns.jsonl` + 里程碑 `inflight.json` + 零空闲堆驻留**：废除逐 SSE 事件刷盘的旧日志与 `metadata.json`，每轮仅在终态追加单行 `turn.committed`（含按 `interactionIndex` 槽位幂等汇总的跨后端统一 `TokenUsage`、原生密文/签名与请求配置），流式增量仅驻内存并在 5 个恢复里程碑刷写 `inflight.json`（封账即删）；双引擎共享 `@mas-chat/protocol` 单一持久化端口 `TurnRunStore`。
- **单调可逆上下文折叠（详见 [context-folding-design.md](./context-folding-design.md) & [context-management-report.md](./context-management-report.md)）**：跨轮评估 `MAS_CHAT_FOLD_TRIGGER_CHARS=180000`（剔除签名/密文字节，保护最近 2 轮与 6 轮内重型锚点轮），冷轮 100% 保留用户原话、轮内 `<steer_update>` 与终态正文，仅将中间推理与工具往返折叠为机械坐标路标 + 旁路客观差量札记 `turn.digest`（OpenAI 置入 `phase: "commentary"`，Gemini 挂于 `user_input` 尾部防文风污染；实测峰值输入压降 `-68%` 且次轮重锁 `92.9%` 缓存）。
- **三层解剖与 `@mas-chat/web-tools` 源头脱水**：建立 `turns.jsonl → TurnAnatomy (@mas-chat/protocol) → Web 展示投影` 单向边界；OpenAI 与 Gemini 对等接入 SSRF 校验的 `read_web` 与 `baka_tsuki`（写穿式零常驻内存 `SnapshotStore`），Baka-Tsuki 双语台本自动剥离英译列并采用紧凑行号纯文本返回（单章体积缩减 `71%`），解除本地 `max_output_tokens` 硬锁。

### 2026-09-20 ~ 2026-11-23：双原生流式底座与单次校验基石（长期有效底线）
- **零框架直连双官方 SDK 与会话强绑定**：并列加载 `OPENAI_*` 与 `GEMINI_*` 只读配置快照，无隐式默认后端，密钥仅在实际调用对应后端时校验；每个 Epoch / Run 创建时永久绑定 `provider + api + model`，严禁跨供应商隐式混发原生历史。
- **OpenAI Responses 铁律（`@mas-chat/runtime-openai`）**：强制 `store: false` + 会话级 `prompt_cache_key` + 无 `previous_response_id` 全量本地历史重放（完整保留 `reasoning.encrypted_content` 与 `commentary`/`final_answer` `phase`）；优先 `background: true` 流式执行与稀疏单调 `sequence_number`（`starting_after`）断线重连，仅在显式配置允许且上游返回 HTTP 400 不支持 `background` 时降级前台（前台运行绝不伪装支持重连或远端取消）。
- **Gemini Interactions 铁律（`@mas-chat/runtime-gemini`，详见 [gemini-backend-plan.md](./gemini-backend-plan.md)）**：采用 `background: true` + `store: true` 流式执行且不传 `previous_interaction_id`；保留全部原生签名，按任务 ID + 不透明字符串 `event_id` 恢复流，无任务 ID 的续轮建连瞬态网络/5xx 故障允许新鲜连接有界退避重试（失败即干净收敛为 `failed` 而非僵尸挂起）。
- **三条链路单次校验与深层脱敏诊断**：配置注入、日志入请求、上游流/取消入日志三条路径各自至多校验一次，事件重放严格幂等；异常诊断向下遍历有界 `error.cause` 提取底层套接字/代理错误码与字段违例路径，严禁记录或回显任何 API Key、Cookie 与原始凭据载荷。

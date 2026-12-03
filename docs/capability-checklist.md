# Agent 能力实现全景 Checklist（跨 Session 全量盘点 · 零遗忘实现台账）

> **定位与勾选准则**：本文件不是宏观愿景或路线图口号，而是汇集全仓历史演进与历次 Antigravity Session 讨论细节的**字面级能力实现清单（Literal Implementation Checklist）**。
> - **`- [x]`**：当前 `HEAD` 代码已在**内核 + 存储 + 协议 + CLI/Web 端 + 单测**端到端跑通。
> - **`- [ ] [重构退化]`**：早期版本（v3 阅读室或 Slice 4–5.6）曾实现或讨论定型，但在后续重写（尤其是 Slice 5 / Slice 5.7 Batch C「宁残缺勿胶水」瘦身）中被裁剪、断连或退化的具体实现项。
> - **`- [ ] [现网缺口]`**：底层原语/类型已写好一半，但上层控制流尚未接通或存在边界漏项。
> - **`- [ ] [待实现]`**：各 Session 中已明确敲定机制边界、尚未进入编码的具体能力实现项。
> - **关联规范**：[daemon-architecture-design.md](./daemon-architecture-design.md) · [agent-memory-design.md](./agent-memory-design.md) · [context-folding-design.md](./context-folding-design.md) · [implementation-plan.md](./implementation-plan.md) · [technical-route.md](./technical-route.md)。

---

## 1. 执行串（`Thread`）生命周期、命名、多模态与环境锚点

> 本节与 §5 跨线程权限边界已于 Slice 5.8 完成外围 `ocap Facets` 与手动重命名封板；内核状态代数、常驻 `AgentCell`、`AuxModelPool` 与 `PromptRecipe` 的原位替换方案见 [implementation-plan.md](./implementation-plan.md) **Slice 6**。

- [x] 创建永久绑定 `provider + api + model` 的常驻根执行串与隔离子执行串，统一落盘 `state.sqlite` `threads` 表与 `threads/<threadId>/turns.jsonl`。
- [x] 解锁 `OPENAI_MAX_OUTPUT_TOKENS` / `GEMINI_MAX_OUTPUT_TOKENS` 配置硬锁（支持单轮超长文本逐句转述与长篇跨源对勘）。
- [x] 显式换帧 `Submit({ rollover: true })`：前移 `contextStartTurnId` 并重新抓取最新磁盘 `MEMORY.md` + `BOARD.md` 刷新 `frozenInstructions`（零有损摘要垫片，旧帧原话按需 `recall`）。
- [ ] **[待实现 · Session 讨论遗漏]** **客观时空环境锚点（Situational Date/Timezone Envelope）**：目前组装请求时未注入当前本地日期、星期与时区，模型对「今天/上周/近期」处于时间失明状态；需在帧冻结头注入本地日期（帧内逐字节不变，零破前缀缓存）。
- [ ] **[重构退化 · Slice 5.8 已完成手动改名与 `title_source` 锁，待 Slice 6 合龙首轮自动命名]** **执行串标题生成与手动重命名**：`PATCH /api/threads/:id`、CLI `thread rename`、`WorkbenchApiClient.renameThread` 与 `AutoTitleSink`（`title_source` 防覆写）已于 Slice 5.8 贯通；待 Slice 6 收敛常驻 `AgentCell` 异步回流、接通 `AuxModelPool` 首轮零阻塞自动标题及 Web 侧栏内联改名。
- [ ] **[现网缺口]** **自动无感换帧双触发器**：`AgentCellEngine` 目前仅处理显式 `rollover === true`，尚未实现规范约定的 ① 常驻根执行串 `Idle > 2h` 且期间 `BOARD.md` 或 `memory/` 版本推进自动换帧；② 单帧累积明文字符超 `240k` 硬顶自动换帧。
- [x] **`GET /api/inspect/:threadId` 换帧与分支游标对齐**：`UserWorkbenchFacet.inspectThreadContext` 显式透传 `thread.contextStartTurnId` 与默认 `thread.headTurnId`，并修复显式换帧 `contextStartTurnId` 推进与跨帧 `Rewind` 游标复位。
- [ ] **[待实现 · Session 讨论遗漏]** **单轮触及输出上限（`status === "incomplete"` / `max_output_tokens`）时的无缝续写动作**。
- [ ] **[待实现 · Session 讨论遗漏]** **多模态图片与截图输入**：支持在 Web 输入框粘贴/拖拽及 CLI 传入本地图片（如游戏 CG、论文图表、桌面截图），经安全持久化引用映射为 OpenAI `input_image` 与 Gemini 原生 `image` 内容块（补齐共读分析 CG 构图视线与日常识图场景）。

---

## 2. 双厂商原生流式引擎、协议级长连接与断流/休眠自愈

- [x] **OpenAI Responses 原生无状态重放**：强制 `store: false` + 确定性 `prompt_cache_key` + 禁用 `previous_response_id`，完整保留 `reasoning.encrypted_content`、中间 `commentary` 与终态 `final_answer` `phase` 相位及托管工具项。
- [x] **OpenAI 双通道传输池**：前台突发走 `/v1/responses` 持久化双向 WebSocket 热租约池（`stream_id` 多路复用 + `Effect.sleep` 空闲回收）；后台长任务走脱离式 HTTP SSE（`sequence_number` 游标续传 + 服务端 `cancel`），仅在策略允许且显式返回 HTTP 400 不支持 `background` 时降级前台。
- [ ] **[待实现 · Session 讨论遗漏]** **OpenAI WebSocket 连接预热（Pre-warm）**：利用 `/v1/responses` WS 模式的 `generate: false` 在会话选中/输入阶段预热连接与工具指令前缀。
- [x] **Gemini Interactions 原生后台流**：采用 `background: true` + `store: true` 且禁用 `previous_interaction_id`，以受管 Undici HTTP/2 Keep-Alive 连接池替换早期 `Connection: close`（合盖唤醒自动排空死连接），完整保留 `ThoughtStep.signature`，发布前持久化任务 ID 与字符串 `event_id` 游标，取消必经服务端确认。
- [x] **首包前瞬态故障自动重试**：未获远端任务 ID 前的网络抖动/代理僵死/限流错误经受界 `Effect` `Schedule` 指数退避重试（`TestClock` 可测）。
- [x] **多层 `error.cause` 诊断与脱敏**：遍历完整异常因果链提取具体网络/字段错误码并严格脱敏 API Key / Bearer / Cookie（替代早期一刀切白名单吞错）。
- [x] **护盘里程碑式写入分级**：流式 token delta 100% 内存归约（零逐帧 `fsync` 写放大），单轮仅在 5 个恢复里程碑刷写 `inflight.json`，完结时单行追加 `turns.jsonl`（严格仅含 `session.created` 与 `turn.committed`）。
- [ ] **[重构退化 · Bug]** **守护进程重启与合盖唤醒时的远端在途流游标续接（`TurnChannelMode.Resume`）**：`TurnChannel` 与双端适配器已实现 `resumeStream`，但 `AgentCellEngine.reconcileOnStartup` 目前直接将无 `pendingDeferredCall` 的在途轮判为 `daemon_restarted` 失败（未执行远端 `attach_or_cancel`），且 `SleepWakeMonitor.onWakeDetected` 直接调用 `reconcileOnStartup` 存在误伤正在运行的活跃轮风险。

---

## 3. 全双工轮中操控、`180k` 冷热折叠与精确计费账本

- [x] **闭合 5 变体 CQRS 命令入口**：统一经 `POST /api/threads/:id/commands`（`202 Accepted`）投递 `Submit | Interrupt | ResolveCall | Rewind | Archive`，由 `decideCellCommand` 纯函数穷尽裁决，彻底消除客户端猜测状态导致的 `409` 竞态。
- [x] **Gear 1–4 相位感知介入**：
  - [x] Gear 1 `coalesce`：首步 `0` 可见字符时撤回当前请求并无损合并新输入；
  - [x] Gear 2 `steer`：在 `STEP_BOUNDARY` 注入 `<steer_update>` 并固化为不可折叠的 `SteerTurnPart`；
  - [x] Gear 3 `preempt_step`：仅关闭当前 `stepScope` 合成中断输出，100% 保住前 $0 \dots k-1$ 步前缀缓存；
  - [x] Gear 4 `abort_turn`：服务端确认取消并封存 `cancelled` 终态。
- [x] **人工分支回退切除错误惯性（`Rewind`）**：仅限人类移动 `headTurnId` 树指针（`turns.jsonl` 原文一行不删），一步切掉模型走歪的错误推演上下文、保住分叉前主干前缀缓存，并自动记入 `friction_events`。
- [x] **单帧顶层指令逐字节冻结**：彻底废除早期第 2 轮改写 Token-0 炸毁缓存的 `# Following` 拼接；帧内 `BOARD.md` 变化经尾部 `<board_delta>` 注入，当前线程无在途后台 Subagent 时 `<live_state>` 严格输出 `0` 字节。
- [x] **双向无碰撞 XML 信封转义（`turn-envelope.ts`）**：对用户输入中字面出现的 `<board_delta>` / `<live_state>` / `<steer_update>` 执行双射转义与还原，防止伪造内核控制块且不污染普通 Markdown `>` 引用。
- [x] **`180k` 单调可逆冷折叠与主篇章防颠簸保护**：
  - [x] 剔除 base64 `signature` 与 `encrypted_content` 密文计量 `scaffoldingChars`，仅在轮起点（`interactionIndex === 0`）单调推进 `foldedThroughTurnId`；
  - [x] 无条件保留最近 `HOT_TURNS = 2` 轮，且对 `6` 轮内 `toolPayloadChars >= 20,000` 的重工作集锚点（「桌面在读主篇章」）整段保留防折叠-重拉颠簸；
  - [x] 0-Token 机械生成带重读提示的 `<folded_tool_trace>`（OpenAI 置入 `phase: "commentary"`，Gemini 追加于 `user_input` 尾部严防模仿污染正式文风），100% 逐字保留用户原话、`<steer_update>` 与终态回答。
- [x] **跨厂商归一化精确计费账本**：按交互步累加单轮全量请求消耗（修复多步循环覆盖丢失前 $K-1$ 次账单与取消/失败轮抹零漏洞），对齐 OpenAI / Gemini 缓存命中与推理 Token 算术口径并单事务写入 `usage_ledger`。

---

## 4. 公网精读、Baka-Tsuki 专源与链式召回（`web-tools` & `recall`）

- [x] **采集与阅读透明合一（Write-Through 快照）**：`read_web`（通用语义 W3C HTML 行提取，零站点硬编码特判）与 `baka_tsuki`（MediaWiki `api.php` 专源：`search / index / read`）自动落盘不可变 `SnapshotStore`（零常驻内存 `Map`，签发短 `doc:<id>` 引用）。
- [x] **抗 SSRF 安全网络栈**：DNS 固定解析（`createPinnedLookup`）拦截私网、回环、链路本地 IP 及跨跳危险重定向。
- [x] **超文本链接保留与分页查阅**：正文内保留超链接语义，并支持独立分页读取页面提取出的 `links` 列表。
- [x] **行号单轨化、源头脱水与检索防饿死**：
  - [x] 废除早期 `line / row` 双轨偏移，实现 `1..line_count` 严格 `1:1` 单轨行号；
  - [x] Baka-Tsuki 台本源头脱水（剥离双语并排冗余与逐行 JSON 对象外壳税，保留薄信封 + 纯行号文本）；
  - [x] 两级匹配配额（单篇 `MAX_MATCHES_PER_DOC = 8`、全局 `MAX_TOTAL_MATCHES = 48`，防止单个高频词吃光配额饿死后文）与 `has_more` 动态续读路标提示。
- [x] **`Inline & Spill` 统一受权召回（`recall`）**：统一遵守 `DEFAULT_INLINE_CHAR_BUDGET = 2,400` 字符内联上限与 `offset / limit` 游标续读，覆盖 `thread:`、`turn:`、`doc:[#L..]`、`artifact:[#L..]`、`mem:[#L..]`、`board#<slug>`、`archive:<YYYY-MM>[#<slug>]`，受限子线程严格锁死在 `allowedRefs ∪ rubricRefs ∪ runMintedRefs` 闭包内。
- [x] **引用图谱自动建边与链式召回（Chain of Recall）**：封轮单事务提取引用写入 `entity_edges`；每次 `recall` 与 `memory.search` 均内联返回一跳关联节点 `related_refs`，支持顺藤摸瓜多跳按需展开上下文。
- [x] **反过早收束（Anti-Premature-Closure）与细读提示词校准**：精简 `prompts/personal-agent.md`、`prompts/subagent.md` 与种子标尺 `prompts/topics/reading-craft.md`（去生造术语、赋予开放议题「不强行封口权」、确立只读并行核实、一手行号坐标标注、区分事实与推论，以及「检索仅作定位，涉及人物潜台词与叙事脉络必顺序读完上下文」）。

---

## 5. 一等公民 Subagent 编排、零驻留挂起汇合与反偷懒护栏（Anti-Evangelium Failure Modes）

- [x] **主从同构一等 `AgentCell`**：废除 `Bot / Worker / Job` 双物种分裂；子线程拥有完整多轮 `turns.jsonl`、支持 `180k` 冷折叠与中途 `steer`，且 `Idle / Suspended / Archived` 态严格占 **`0` Fiber / `0` Queue**。
- [x] **同构分身与跨供应商去身份洁净室盲审（`subagent`）**：支持 `spawn | send | steer | abort | status`；默认继承父线程强模型且 `mountPersonalMemory: false`（物理隔离 `user.md` 防止顺着用户偏好找证据的确认偏误），支持显式指定异构 `provider / model` 独立审校（替代旧专用 `<neutral_review_packet>` 路由），支持显式挂载 `refs` 与客观方法论标尺 `rubric_refs`。
- [x] **代数中断式冷挂起与原地续跑（根除 `BLOCKED_MARKER_RE` 正则抠字符串）**：
  - [x] `ask_parent`：子线程遇歧义或越界时零惩罚挂起向父线程请示；根线程调用时直接向人类弹出待拍板卡片；
  - [x] `await_threads`：父线程按 **`all`**（全员完结）、**`quorum`**（达标即走）或 **`first_suspended`**（任一子线程提问即短路唤醒）监听 `SubscriptionRef<CellState>` 流（含 `timeout_ms` 超时兜底），达标微秒级打包 `≤ 2,400` 字符 `Inline & Spill` 摘要经 `ResolveCall` 回填 `function_result` 唤醒父线程。
- [x] **后台日预算硬顶与重复调用熔断**：当日后台 Subagent 累计花费触及 `MAS_CHAT_DAILY_SUBAGENT_BUDGET_USD`（默认 `\$2.00`）时仅暂停新派生子线程而不影响主对话；内置连续 3 次同参调用熔断（`identicalCallStreak >= 3`）与 `dispatchCommand` 侧 `autoHop < 3` 防自激拦截。
- [x] **OS 级正交进度面采集**：运行态实时维护物理等待通道 `wchan`（`ProviderTtft | ProviderStream | ToolIo | SandboxCpu | Gate`）与单调实绩计数 `retired`（`completedSteps, uniqueDocsRead, artifactsWritten, stateCommits`）。
- [ ] **[现网缺口]** **全双工脱钩后台 Subagent 异步完结/提问回推**：当父线程 `spawn` 子线程后不调 `await_threads` 阻塞（保持前台继续响应人类新指令）时，后台子线程完结（`Idle`）或挂起提问（`AskingParent`）尚未自动向父线程信箱投递带递增 `autoHop` 的唤醒消息（需配微批防抖合并窗与后台无事静默结轮能力）。
- [ ] **[现网缺口]** **Subagent 并发度信号量排队（替代瞬时抛错）**：`spawnSubagent` 当前在活跃子线程达 `MAS_CHAT_MAX_CONCURRENT_SUBAGENTS`（默认 `2`）时直接抛 `concurrency_limit_exceeded` 错误；需改为 `Effect.Semaphore` 排队调度，使单轮扇出派生 `3–24` 个子线程配合 `await_threads` 能自动分批跑完。
- [ ] **[待实现 · 反 Evangelium 假活与空转]** **基于 `wchan + retired` 的停滞判定（`stalled`）与零信息增益熔断**：当执行串连续多步未产生新读取文档、新产物或状态提交（如微调参数原地来回翻旧材料），或长时间无实质进展时，内核自动标记停滞并中断挂起，防止空烧 24 步额度。
- [ ] **[待实现 · 反 Evangelium 抽样冒充全量]** **必核引用读取覆盖率客观回执（Read-Coverage Witness）**：当父线程委派时传入必核 `refs` 清单，内核在子线程交卷摘要头部由纯代码附上实际读取覆盖核销比（如 `verified_reads: 2/6 refs`；零 Critic 模型、零八股填表 Schema，防止模型只看 6% 材料就宣称全量核查完毕）。
- [ ] **[待实现 · Slice 8]** **`thread_watches` 跨守护进程重启冷恢复完备验证**：补齐多模式汇合门与超时边在守护进程崩溃重启前后的端到端恢复及随机序列属性测试。

---

## 6. 四层纯文本记忆、`BOARD.md` 协同与纠偏驱动的终身学习（Memory, Board & Dream）

- [x] **100% 纯 Markdown 四层记忆沙箱（零向量库、零第二套 SQLite）**：
  - [x] `MEMORY.md`：硬校验 `≤ 200` 行 / `16 KB` 且**严禁写入具体个人偏好结论或口癖断言**（纯中性一跳路由目录，防跨模显著性劫持）；
  - [x] `user.md` & 单层扁平 `topics/*.md`：头部维护 `kind: "topic" | "rubric"` 与单行 `summary`（禁多层递归摘要与僵化四元组 JSON 模具；宽松读取器保证人类随手保存无扉页草稿不击穿检索）；
  - [x] `memory/inbox/*.md`：对话热路径严格只追加原子便签（`append_only`），禁止在线直接覆写或删除 `MEMORY.md / user.md / topics/*.md`。
- [x] **跨层全景联合检索（`memory.search`）**：依托 `(mtimeMs, size)` 内存解析缓存与只读端口一次合并检索 Markdown 记忆题要卡片与 SQLite FTS5 `turns_fts` 历史对话全文命中。
- [x] **全局共享工作白板（`board/BOARD.md`）小节级三路合并**：硬顶 `≤ 120` 行 / `8 KB`，`board_revisions` 保留最近 32 版快照执行 `##` 小节级确定性三路自动合并（含基线越界保护、同小节删前提防孤儿推论校验与中文标题锚点提取），支持完工小节归档至 `board/archive/YYYY-MM.md`。
- [x] **显式人类纠偏摩擦采集（`friction_events`）**：捕获 `coalesce`、`preempt_step`、`rewind`、人类或外部编辑器覆写白板（`board_user_override`）与驳回交付（`disposition_rejected`）。
- [x] **受管写入口与外部编辑器改盘同步**：内核写操作统一登记 `(mtimeMs, size)` 自写指纹防回声；外部保存 `board/` 或 `memory/` 经 `fs.watch` + `300ms` 防抖自动同步并广播 `WorkspaceResourceChanged`。
- [ ] **[现网缺口]** **`prompts/` 目录外部编辑事件广播**：`prompt-file.ts` 已支持免重启按需热读，但 `DaemonKernel` 的 `fs.watch` 尚未监听 `prompts/` 目录向前端发射 `WorkspaceResourceChanged({ resource: "prompts" })`。
- [ ] **[待实现 · Session 讨论遗漏]** **`BOARD.md` 轻量认识论溯源与未决分歧标记**：在系统提示词与白板工作流中落实 `[user]`、`[verified: <ref>]`、`[hypothesis: @model]`、`[disputed: @a vs @b]` 溯源约定，显式保留异构模型间的未决证据分歧而非用套话折中抹平。
- [ ] **[重构删除待重铸 · Slice 8]** **标准系统 `Thread` 形态 `Dream` 离线记忆巩固全链路**（原 642 行 `dream-runner.ts` 已在 Slice 5.7 拆除，当前 `POST /api/dream` 返回 `501`）：
  - [ ] 水位游标与脱水简报组装：按字节偏移增量收割 `board/archive/*.md`、提取上次巩固后新增轮次的「用户原话 + `<steer_update>` + 终态回答 + 机械工具桩」、汇总待归并 `inbox/*.md`、未消费 `friction_events` 以及从 `entity_edges` 聚合的模型真实记忆引用频次；
  - [ ] 前置完整备份与原子回滚：启动前快照备份至 `memory/.dream/snapshots/<iso-timestamp>/`，巩固失败或中止时一键无损还原；
  - [ ] 认识论巩固与**隐式级联失效裁决**：保留用户原创概念原词与成立/排斥边界，当前提变更或被人类纠偏时同步清理 `user.md` 与 `topics/*.md` 中受牵连的下游旧判断（严禁过期判断与现行判断并列），将相对时间转为绝对 `YYYY-MM-DD`，修剪长期零引用死重并删除已吸收的 `inbox/*.md`；
  - [ ] 重接守护进程 `POST /api/dream`、CLI `dream` 子命令、Web 触发与快照回滚入口，落实 `MAS_CHAT_AUTO_DREAM=manual|auto|off`（默认 `manual`；严禁自动批量生成程序性 `skills/` 脚本）。
- [ ] **[远期演进预留 · Session 讨论]** **分子级富节点 Markdown 偏序状态图**：区分对称联想边与 `SUPERSEDE` 因果/演化边，支持极大元有效态提取与上游前提推翻后的自动脏传播（Truth Maintenance）。

---

## 7. Ring 1 本地受控算力舱与母语级只读 PTC（Slice 7 `@mas-chat/sandbox-compute`）

- [x] **对 LLM 透明的单真源双表面工具中台**：从同一份 `Effect.Schema` 同时导出顶层声明式 JSON Schema 与 `.d.ts` / `.pyi` 强类型 SDK 桩（自动拆平多动作 `action` 参数、生成精确返回值字典签名），并打通运行期产物的 `runMintedRefs` 动态血缘授权与 `recall` `artifact:` 分支。
- [ ] **[待实现 · Slice 7]** **`packages/sandbox-compute` 与 `stepScope` 进程树托管**：抽象可插拔 `ComputeRunner` 端口（预留远期 `MicroVmRunner` / Rust 执行器接口），经 `Effect.acquireRelease` 绑定单步 `Scope`——触发 Gear 3 `preempt_step` 或 Gear 4 `abort_turn` 时毫秒级连坐清理整个子进程树零僵尸残留，并实时采样更新 `WaitChannel.SandboxCpu(pid, utimeMs)`。
- [ ] **[待实现 · Slice 7]** **Node.js 24 原生 C++ 权限沙盒底座**：`node --permission --allow-fs-read=<workspace> --allow-fs-write=<workspace> --max-old-space-size=256`，跨 macOS / Linux / Windows 三端一致禁外网、禁子进程、禁原生插件、净空 `env`。
- [ ] **[待实现 · Slice 7]** **跨平台系统隔离 Python 底座**：`python3 -I -B`（禁 `pip` 环境腐化）+ PEP 578 `sys.addaudithook` 拦截 `socket.*` / `subprocess.*` / 越界 `open`，macOS 叠加内置 `/usr/bin/sandbox-exec` 禁网锁路径与 `/usr/sbin/taskpolicy -b` 能效核（E-cores）后台钳制，Linux 叠加 `bwrap --unshare-net` 与进程组清理，Windows 绑定 Job Object `KILL_ON_JOB_CLOSE`。
- [ ] **[待实现 · Slice 7]** **任务级有状态工作台 `workspaces/<threadId>/` 与持久产物 `artifacts/<threadId>/`**：同执行串跨步保留中间脚本与清洗数据（支持显式 `reset` 净空），导出的表格/报告/对比结果落入 `artifacts/<threadId>/<file>` 并自动签发可召回 `artifact:` 引用。
- [ ] **[待实现 · Slice 7]** **宿主侧 CQS 只读桥 `PtcHostBridge` 与 6 类 `PtcRunFailure`**：编译期 `PtcReadOnlyCapabilityEnv` + 运行期双层锁死仅暴露受权 `mutability === "read_only"` 工具操作（物理阻断写白板、记便签、派子线程与特权动作）；内置单次脚本跨桥调用数、外网抓取数、挂钟超时与 `stdout/stderr` 字节硬顶，实时广播 `ToolActivity(phase: "subcall")` 进度，返回结构化 6 类失败归因（`parse_failure | thrown_exception | invalid_completion | output_overflow | budget_expiry | aborted`）。
- [ ] **[待实现 · Slice 7]** **无状态单步语义批处理算子 `llm_map`**：由确定性脚本负责 100% 枚举切分，受父级总配额与并发度钳制批量调用轻量模型（如 `gemini-4-hydrogen`）执行单步无工具语义初筛/抽取，解决“纯代码看不懂语义、独立小模型跑循环必偷懒漏项”的中间带问题。
- [ ] **[待实现 · Slice 7]** **「定量测绘归代码、潜台词顺读归模型」认识论提示词校准**：同步更新 `personal-agent.md`、`subagent.md` 与 `reading-craft.md`，防止模型偷懒拿 `grep` 关键词切片代替文学与复杂论证的完整上下文顺读。

---

## 8. Ring 2 原生系统借力、时间接续（Continuation）与三级行动治理（Slices 8–9）

- [ ] **[待实现 · Slice 8]** **休眠感知持久化世界时钟（`WakeClock` & `schedules` 表）**：支持一等公民延迟跟进单（Follow-up Timer，如“3 小时后/下周二会前复查”）与 `Schedule.cron` 周期日程，从 SQLite 确定性投影恢复，并与 `SleepWakeMonitor` 联动执行合盖休眠错峰自愈策略（`catch_up_once | skip_if_stale | fire_immediately`），到期投递标准 `Submit` 或挂起超时 `ResolveCall`。
- [ ] **[待实现 · Slice 9 · Session 高频遗忘项]** **常驻守护进程 OS 原生生命周期与凭据借力**：
  - [ ] **活跃轮防闲置休眠锁**：存在在途运行轮次时自动持有系统防闲置断网锁（macOS `/usr/bin/caffeinate -i -w <pid>` / Windows `SetThreadExecutionState` / Linux `systemd-inhibit`），全部线程归零空闲时立即释放；
  - [ ] **系统硬件级钥匙串秘钥读取**：支持从 OS 原生安全凭据库按需读取 API Key（macOS `/usr/bin/security` Keychain / Windows DPAPI / Linux `secret-tool`），告别明文 `.env` 落盘；
  - [ ] **用户级按需自启配置模板**：提供 macOS `launchd` plist、Linux `systemd --user` 与 Windows 计划任务模板及 CLI 安装辅助。
- [ ] **[待实现 · Slice 9 · Session 讨论场景]** **只读宿主机健康探针（`host_telemetry`）**：以无 Shell 固定 `argv`（如 macOS `vm_stat` / `sysctl` / 磁盘与负载快照 JSON 化）封装为 `mutability: "read_only"` 工具，可直接进入只读 PTC 做本机性能定量诊断。
- [ ] **[待实现 · Slice 9]** **本地知识仓只读连接器（`local_vault_ro` / `vault:`）**：基于 `vaults.json` 用户显式白名单与敏感路径硬黑名单（死拦 `~/.ssh`、`~/.aws`、`~/.gnupg`、钥匙串、浏览器 Profile、`.env*`、`*.pem`），借力原生只读服务实现毫秒级全文索引与富文档脱壳（macOS Spotlight `mdfind`/`mdls`、`textutil`、Apple `Vision` 本地神经引擎 OCR、Linux `plocate`/`rg`/`pdftotext`、Windows Search/OCR，以及 `node:sqlite` `READONLY` 直连 Zotero / Apple Books 等本地库），并预留个人日程/待办只读连接器扩展口。
- [ ] **[待实现 · Slice 9]** **行动草稿箱（`Action Outbox` / `outbox_items` 表）**：把“后台准备动作”与“执行外部副作用”物理拆开——支持静默写入带清晰 `preview / diff` 的回复草稿、整理补丁或工作流/配置修订草案，支持人类一键采纳执行、修改后执行或驳回（驳回自动写入 `friction_events(disposition_rejected)`）。
- [ ] **[待实现 · Slice 9 · Session 讨论场景]** **第四档带外特权审批闸门（`ApprovalGate` / `approval_tickets` 表）**：`mutability: "approval_required"` 物理禁入 PTC 脚本，仅限顶层调用；工具步内保持零预落库副作用仅返回纯意图 `ToolOutcome.Deferred(AwaitingApproval)`，随 `Thread` 进入/离开 `Suspended` 在 `saveThreadSnapshot` 单事务内原子物化与核销 `approval_tickets`，经 Web 审批卡、CLI 或系统级原生生物鉴权弹窗（macOS Touch ID / `SecurityAgent`、Windows Hello、Linux `pkexec`）一次性拍板具体意图票据（零密码入上下文、零裸 Shell），以 `execFile(bin, fixedArgv, { shell: false, env: sanitizedEnv })` 幂等执行后投递 `ResolveCall` 唤醒原线程续跑。

---

## 9. 可对话演化的工作流（`workflows/`）与三级降噪主动服务（Slice 10）

- [x] **Selective Applicative 工作流双解释器代数原语**：`effect-kernel.ts` 已落地 `analyzeSelectiveWorkflowStatic` 静态分析与 `executeSelectiveWorkflowEffect` 动态解释骨架。
- [ ] **[待实现 · Slice 10]** **`.chat-runtime-v2/workflows/<slug>.md` 解析与发车前 `0-Token` 静态预检**：YAML 头部声明触发器、权限集、`rubricRefs` 与预算上限；运行前由静态解释器 `0-Token` 提取完整依赖汇合图、最小权限闭包与最坏预算上界，越界直接静态拒止并提前标出途中是否含 `approval_required` 闸门。
- [ ] **[待实现 · Slice 10]** **动态例程执行与「对话即演化」Diff 闭环**：由运行时解释器编排标准 `Thread` 与只读 PTC 跑通例程；支持在日常对话跑顺后口头指令沉淀新例程，或在 `Dream` 阶段依据 `friction_events` 提议精简步骤，统一向 `Action Outbox` 提交 `workflows/<slug>.md` Diff 草案供人工审阅生效。
- [ ] **[待实现 · Slice 10]** **环境传感器 `TriggerSourceAdapter` 具体实现**：落地受权目录 `FSEvents` 差量、关注网页/连载更新源 `ETag / Last-Modified / Hash` 探针与持久日程信号源。
- [ ] **[待实现 · Slice 10]** **三级主动降噪与后台投机预备漏斗（Silence-by-Default）**：
  - [ ] **Tier 0（纯代码确定性 `0-Token` 快路径）**：水位线、Hash 与白名单去重过滤，无实质变化 `0` 模型调用；
  - [ ] **Tier 1（后台静默投机执行 Speculative Prep）**：候选变化先在后台静默抓取原件、核对冲突并将八成半成品备入 `Action Outbox`（无实质价值直接静默结轮丢弃，绝不在聊天流刷空洞提醒）；
  - [ ] **Tier 2（注意力预算分流与跨端轻量触达）**：按紧急度 × 免打扰时段 × 同话题冷却窗 × 历史驳回率自动收敛提醒阈值——低打扰事项归入桌面待审简报箱，高价值事项发系统原生通知（并预留极薄移动/IM 异步信道桥，严格按信道带宽塑形为百字内结论 + `[采纳 / 延后 / 驳回]` 快拍板入口）。

---

## 10. Web 三栏阅读室工作台与薄 CLI 交互实现细项（逐项对照 v3 + Slice 5 实装水位）

- [x] **零信任双薄端单流底座**：`apps/cli` 与 `apps/web` 100% 卸除 `@mas-chat/storage` 依赖，端口物理分离（Daemon `4319` / Web `8787`），经 `@mas-chat/loopback`（`Host + Origin + 0600 Bearer`）与单一 `GET /api/events` SSE（`bootId + 512 ReplayWindow` 游标对齐，滑出窗口自动重拉快照）同步单源 `WorkbenchStore`。
- [x] **CLI 全子命令覆盖与自封口参数解析**：支持 `daemon`、`thread`（创建/发送/流式跟随/`steer`/`preempt`/`abort`/`resolve`/`rollover`/`rewind`/`archive`）、`board`、`memory`、`recall`、`search`、`usage`、`events` 及未知 Flag 强拦截。
- [x] **Web 阅读室排印与基础工作台骨架**：自托管 `Libertinus` 西文 + 中日衬线/无衬线字体区分、三级同心圆角令牌、左栏父子 `Thread` 缩进、中栏 TipTap Markdown 编辑器（`Enter` 步间引导 / `Cmd|Ctrl+Enter` 保前缀抢占 / `Esc` 急停 / Gear 1 `coalesce` 武装开关 / `AskingUser` 挂起快捷选项答复卡）及点击 `EntityRef` 胶囊拉出 `Recall` 分页抽屉。
- [ ] **[重构退化 · Bug]** **日夜阅读室主题持久化键名错位修复**：`app.ts` 写入 `localStorage` 键名为 `"mas-chat-theme"`，而首屏防闪烁脚本 `theme-init.js` 读取键名为 `"mas-chat.theme"`，导致每次刷新页面丢失暖宣纸白天主题；且切换时漏更新 `<meta name="theme-color">` 与防渐变拖影过渡标记。
- [ ] **[重构退化 · 严重体验 Bug]** **恢复流式与状态更新时的稳态增量 DOM（不吞选区、不合拢手风琴、不丢输入框焦点）**：当前 `store.subscribe` 在收到每一帧 `TurnStreamDelta` token 时均无差别调用 `centerPane.render`（`messages.replaceChildren` 全量销毁重建所有历史轮与流式轮 DOM）及 `rightWorkbench.render`（`boardPane / memoryPane.replaceChildren` 全量重建右栏），导致流式生成期间无法鼠标划词复制、点开的思考链瞬间弹回折叠、页面滚动跳动、右栏编辑白板或输入搜索词时每吐一个字就失焦；须恢复增量节点复用、`hasActiveSelectionInside` 选区保护与 `requestAnimationFrame` 节流。
- [ ] **[重构退化]** **恢复智能贴底跟随与悬浮「↓ 回到最新」胶囊显隐**：`#scroll-bottom` 按钮目前仅绑了点击事件，漏绑 `messages` 容器 `scroll` 监听、`isNearBottom()` 阈值判断与新流式内容到达时的自动贴底/胶囊显隐切换。
- [ ] **[重构退化]** **恢复流式过程时间线的人味文案、双层思考展开与失败详情展开**：
  - [ ] 流式运行态复用单一 `ProcessTimeline` 实例就地演进（而非每帧新建），接入 `describeToolActivity` 显示有人味的工具状态文案（如「正在细读《Script/3907》 第 720–792 行…」替代裸露内部函数名 `baka_tsuki`）；
  - [ ] 历史态与流式态统一经 `splitReasoningHeadline` 切分思考标题，严格保持 **Gemini 二级可展开完整 CoT**（`expandable: true`）与 **OpenAI 单级加密摘要不可假展开**（`expandable: false`）；
  - [ ] 工具调用受阻或批量跳过空号时支持点击展开简洁错误原因摘要（图标 + 纯文字统一异常语法，禁丑陋伪 `> 引用框`）。
- [ ] **[重构退化]** **恢复 `commentary` 中间播报与 `final_answer` 终态回答分层渲染**：当前 `center-pane.ts` 将所有中间 `commentary` 文本与 `final_answer` 合并塞入同一个末尾气泡；应恢复 `commentary` 按时序穿插于过程流与终态正文之间的独立弱化样式。
- [ ] **[重构退化]** **重接云端联网引用来源胶囊栏（`citations.ts`）**：仓内 `apps/web/src/client/citations.ts` 仍在，但 `center-pane.ts` 漏挂 `turn.citations` 来源链接胶囊渲染。
- [ ] **[重构退化]** **恢复全站 SVG 悬停操作栏、代码块一键复制与单轮分支操作**：
  - [ ] 绑定 `markdown.ts` 已渲染的 `button[data-action="copy-code"]` 点击复制反馈（当前点击无响应），并补回用户气泡与助手回答底部的复制变形图标按钮（`copyWithFeedback` -> `"已复制"`）；
  - [ ] 恢复用户消息悬停 SVG 操作栏：内联 TipTap 重编辑重发（`edit`）、失败/中断轮一键重试（`retry`）、同父节点兄弟分支版本切换器（`1/N` 切换不丢弃旁支）以及从任意轮一键分叉新建独立执行串（`fork`）（当前仅剩单行纯文字「回溯至此轮」）。
- [ ] **[重构退化]** **恢复帧切换分割线（`第 N 帧 · 换帧原因 · 模型`）与用户气泡「附带白板差量同步」提示胶囊**。
- [ ] **[重构退化]** **补齐左栏会话管理与状态感知细节**：内联重命名输入框、防误触两步确认归档（`归档 -> 确认 / 取消`）、在途运行呼吸灯与 `wchan / retired` 实时微状态、后台完结未读徽章、新建执行串弹窗的具体模型下拉/自定义输入（支持选配 `astra / carbon / argon / hydrogen`），以及窄屏点击 `sidebarBackdrop` 遮罩收起侧栏。
- [ ] **[重构退化]** **补齐右栏 `BOARD.md` 面板缺失功能**：实时行数与 UTF-8 字节容量指示器（`X / 120 行 · Y / 8192 B`）、按 `##` 小节下拉选择一键归档下桌（对接已有 `POST /api/board/archive`），以及 `409` 并发冲突时的「载入最新 Head / 基于最新 rev 提交当前草稿 / 冲突小节对照」消解栏。
- [ ] **[重构退化]** **补齐右栏 Subagent 监控调度与一键异构盲审体验**：点选子执行串实时偷看工具与思考流、运行中途直接发 `Steer`（步间纠偏）/ `Preempt`（保前缀抢占）/ `Abort`，以及在顶栏或回答底部提供「一键派生跨供应商净室 Subagent 独立盲审」快捷弹窗。
- [ ] **[重构退化]** **补齐右栏 `Memory` 面板缺失功能**：展示 `inbox/*.md` 便签列表与快捷追加便签表单（对接已有 `POST /api/memory/note`）、受管记忆文件在线编辑保存与未保存脏标记（对接已有 `POST /api/memory/write`）、可点击打开文件或拉出 `Recall` 行段抽屉的结构化检索卡片（替换当前裸 `JSON.stringify`）、待消费 `friction_events` 计数与 `Dream` 触发/结果栏。
- [ ] **[重构退化]** **补齐右栏 `Billing & 水位` 面板缺失功能**：渲染后端 `getUsageSummary` 已返回的 `byThread` 分线程/分模型账单明细表（调用数、输入、缓存命中率、推理 Token、USD 花费与总计行），以及 `180k` 外发上下文水位进度条（`outbound / 180,000 字` 占比与逐轮 `cold / hot` 留存原因明细）。
- [ ] **[待实现 · Slices 8–10 UI]** **`Dream` 快照对比回滚视图、`Action Outbox` Diff 审阅抽屉、`ApprovalGate` 审批卡片与 `workflows/` 静态拓扑预览**。

---

## 11. 工程纯度、安全红线与结构化门禁（Safety, CQS & Structural AST Gates 1–8）

- [x] **四条永久安全红线**：零裸宿主机 Shell 与代码仓自动扫改；零明文凭据入模/入日志；零常驻根线程私聊 `peer` 工具；零持久化机器绝对路径。
- [x] **数据目录版本守门与休眠防脑裂单写者锁**：`format.json` `{ "schemaVersion": 5 }` 拒绝静默覆写非空未标记目录；`daemon.lock` 坚持 `PID` 存活优先于挂钟 `mtime`（防合盖休眠醒来误拆活跃锁双写脑裂）配原子 `rename` 回收陈旧死锁。
- [x] **全栈 `typescript@7` + `effect@4` + 严格 CQS 与边界单次解析**：外部输入在边界经 `Effect.Schema` 严格解析一次（Parse, Don't Coerce，拒绝静默降级）；存储与记忆纯读路径严格零 `mkdir`、零建库、零删改磁盘副作用；每流独立实例化有状态编解码器（`TextDecoder` 多字节流零串扰）。
- [x] **`architecture-dag.test.ts` 纯结构化 AST Gates 1–8 全绿（零业务命名耦合）**：自动锁死单向包分层 DAG、双官方 SDK 隔离、`@mas-chat/storage` 唯一宿主、窄跨包 barrel 导出、浏览器与纯协议层环境隔离、零模块级 `/g`/`/y` 正则单例、8 项严格编译标志、零服务端裸 `AbortController`/`Promise` 等待器与反双栈逃逸、`Match.tagsExhaustive` 穷尽匹配及 `Schedule + Clock` 虚拟时钟主权。
- [x] **核心纯代数 `effect/Arbitrary` 属性测试（PBT）**：覆盖 `(CellState, ThreadCommand)` 与 `TurnChannel` 随机序列状态/资源归零律、SSE 游标断点重放幂等律、`180k` 冷折叠保真幂等律、`BOARD.md` 小节级三路合并代数律。

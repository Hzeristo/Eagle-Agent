# 技术路线决策

状态：Accepted

日期：2026-09-20
最近更新：2026-11-28（完成 Slice 5 三栏全双工桌面工作台 `apps/web` 封板，物理删除 `packages/application` 与 `RunBackend.cancel`）

### 2026-11-28：Slice 5 三栏常驻多 Bot 全双工桌面工作台（`apps/web`）封板与 `packages/application` 正式退役

完成桌面端三栏个人智能体工作台切换，彻底收口 Ring 0（Slices 1–5）架构闭环：

- **无锁同源零信任回环网关（`apps/web/src/{server,http,daemon-bridge}.ts`）**：`apps/web` 卸除本地存储锁与 `@mas-chat/backends` 依赖，通过 `daemon.json` 与 `/api/ping` 自动复用或单飞拉起唯一单写者守护进程 `apps/daemon`（与 `mas-chat` CLI 100% 零锁共存）；首行强制校验回环 `Host`、`Origin`、`Sec-Fetch-Site` 及恒定时间 `X-Mas-Workbench-Token`（由同源 `GET /` 注入 `<meta name="mas-wb-token">` 并配 `HttpOnly; SameSite=Strict` 会话 Cookie），兼顾浏览器打开即用与跨站/DNS 重绑定零信任防御；对遗留 Schema v3 目录坚持零静默改写，提供显式一键事务升级入口。
- **服务端出口脱敏时间线与前端单源状态投影**：`apps/daemon` 补齐 `GET /api/bots/:botId/timeline`、`GET /api/jobs/:jobId?includeTurns=1` 与带 `<live_state>` 的 `GET /api/board`，在服务端物理剥离推理签名、原始 `code_execution` 源码/堆栈与巨型工具原始载荷；前端以纯函数 `WorkbenchStore`（单调 `Last-Event-ID` 幂等去重）与 `parseComposedUserEnvelope` 驱动左栏多模常驻席位/信号晋升/手动换帧、中栏跨 Epoch 连续流与四档全双工输入台（Gear 1～4 + 跨席位无偏二审）、右栏四合一工作台（`BOARD.md` 三路合并、Worker 任务台、四层记忆与手动 `Dream`、三维分角色账单与 `180k` 冷热水位仪）及侧滑 `EntityRef` 链式续读抽屉。
- **物理清退历史单会话过渡层**：整包物理删除 `packages/application`（同步移除 `proper-lockfile` 依赖）与 `RunBackend.cancel` 兼容方法。

### 2026-11-27：确立同心三环架构（Ring 0–2）、操作系统原生借力准则（OS-as-a-Service）与四级可变性门禁（v4.2）

针对桌面常驻智能体从 Personal Agent 向未来 Super Agent 演进过程中「纯封闭 JS 造轮子负担过重 vs 裸开宿主机 `bash` 安全崩盘」的结构性矛盾，重建总体架构规范（见 [daemon-architecture-design.md](./daemon-architecture-design.md) v4.2），明确区分**「禁止无约束裸 Shell 与自动篡改代码仓库」**和**「以强类型无拼接适配器借力宿主机原生系统服务」**：

- **同心三环（Three Concentric Rings）分层定界**：① **Ring 0（跨平台零依赖认知与事件微内核，Slices 1–5）**：双原生流式引擎、8 态 `TurnStateMachine`（Gear 1–4）、单写者 `node:sqlite` 微秒级总线、四层扁平记忆 + `Dream`、`BOARD.md` 三路合并、主从分权、透明工具中台及零信任守护进程，100% 构建于 Node.js 24 内置能力之上确保三端逐字节一致；② **Ring 1（近存受控算力舱，Slice 6 `@mas-chat/sandbox-compute`）**：将底层执行器抽象为可插拔 `ComputeRunner`，优先借力 **Node.js 24 原生 `node --permission` C++ 权限沙盒**（跨三端一致硬禁网络/子进程/原生插件并锁死工作目录与堆上限）及 **Python `-I -B` + PEP 578 + macOS `/usr/bin/sandbox-exec` + `/usr/sbin/taskpolicy -b` 能效核后台钳制**（Linux `bwrap` / Windows Job Objects），预留远期 `Virtualization.framework` / KVM `MicroVmRunner` 升级缝；③ **Ring 2（受控宿主机系统服务桥与带外审批环，Post-Slice 6 按需插件）**：覆盖系统钥匙串（Keychain/DPAPI/`secret-tool`）秘钥托管、`caffeinate -i` 活跃长任务防闲置断网、`launchd`/`systemd --user` 按需唤醒、借力 `mdfind`（Spotlight）+ `textutil` + Apple `Vision` OCR + 只读 SQLite 直连 Zotero 的 `vault:` 文献仓、内核 `FSEvents` 零轮询感知源，以及带外系统级鉴权审批闸门。
- **工具中台升级为四级可变性门禁（贯通 PTC 与带外审批）**：在既有 `read_only` / `append_only` / `state_mutating` 之上为 Ring 2 确立第四档 `approval_required`（强制 `exposure: "top_level"`，物理禁止进入 PTC 循环）。复合系统场景下，只读宿主机/文献探针（`read_only`）可在沙盒脚本内安全聚合计算而不污染上下文，高危或不可逆动作（`approval_required`）则在守护进程顶层拦截挂起为 `ApprovalTicket`，交由 Web 审批卡与操作系统原生安全代理（macOS Touch ID / `SecurityAgent`、Polkit、UAC）带外确认执行，确保密码与凭据永不接触 Node 进程或大模型上下文。
- **系统服务桥接四条刚性红线**：一切 OS 原语调用强制使用 `execFile(bin, fixedArgv, { shell: false })` 零字符串拼接、硬编码封禁 `~/.ssh`/`~/.aws`/钥匙串/浏览器目录等敏感路径、凭据零落盘、且通过 DIP 接口隔离确保 Ring 0 单测 100% 离线确定可跑。

### 2026-11-27：Slice 4 本地单写者守护进程（`apps/daemon`）与无锁薄客户端（`apps/cli`）封板

完成本地常驻进程外壳与命令行交互入口换代，打通从多进程 CLI 并发调用到单写者 `state.sqlite` 内核的全链路闭环：

- **`127.0.0.1` 单实例常驻守护进程（`@mas-chat/daemon`）**：强制绑定本地回环地址，启动阶段先经 `inspectDataDirectoryVersion` 阻断对历史 Schema v3 目录的静默覆写（引导显式执行 `mas-chat migrate`），再通过 `daemon.lock` 获取单实例排他租约并原子发布权限 `0600` 的 `daemon.json`（含随机 256-bit Bearer Token，请求侧采用 SHA-256 恒定时间比对并拦截非回环 `Origin` 头防浏览器跨站重绑定攻击）；内置零 Token `SleepWakeMonitor` 墙钟漂移巡检器，在系统合盖休眠唤醒后自动触发 `KernelWatchdog.reconcileOrphans("attach_or_cancel")` 续接远端在途后台任务；`POST /api/bots/:id/say` 在服务端独立持有流排空协程，确保客户端意外断线绝不截断或污染在途轮次。
- **单连接多路复用 SSE 与 `Last-Event-ID` 无损断点续传**：`GET /api/events` 对齐 W3C `Last-Event-ID` 请求头与 `?afterSeq=` 参数，结合 `KernelEventBus` 环形缓冲与连接内单调 `lastSentSeq` 去重守卫，确保断线重连零漏包、零重复投递。
- **彻底斩断本地存储锁依赖的薄客户端（`@mas-chat/cli`）**：移除 `@mas-chat/application` 与 `@mas-chat/backends` 依赖，改用原生 `node:http` 直连回环守护进程（天然免疫 `--use-env-proxy` 全局代理劫持与连接池残留挂起），完整覆盖 `daemon`、`bot`（含 `signals` / `promote`）、`say`（支持 `SIGINT` 转发 Gear 4 `abort_turn`）、`steer`（Gear 1～4）、`review`（跨模无偏二审）、`job`（含 `disposition` 摩擦打点）、`board`、`memory`、`dream`、`recall`、`inspect`、`search`、`events`、`migrate` 与 `config`，并将双端在线烟测脚本（`api-smoke` / `gemini-smoke`）同步切换至 v4 `DaemonKernel`。

### 2026-11-27：对 LLM 透明的工具中台（LLM-Transparent Tool Hub）、动态血缘闭环与 Tier-2 受控工作台对齐

在推进 Slice 4 之前，针对既有工具层对多动作工具一刀切标记可变性、`web-tools` 未向模型暴露便携 `doc:<id>` 引用、Worker 动态抓取快照无法闭环召回以及单次即焚脚本无法支撑个人智能体多步数据探索的四项结构性张力，完成底层协议与全量 `ToolPack` 升级：

- **单真源双表面工具中台（`ToolOperationSpec` + 确定性 `.pyi` / `.d.ts` 桩编译器）**：在 `@mas-chat/protocol` 引入原子级 `ToolOperationSpec`（涵盖输入 `parameters`、输出 `returns`、动作判别子 `action`、精确 `mutability` 与呈现模式 `exposure: "top_level" | "sdk_only" | "both"`）及零依赖桩编译器（`compilePythonToolStubs`、`compileTypeScriptToolStubs`、`renderCompactToolSdkBlock`）。`web-tools`、`memory`、`board`、`worker`、`recall` 五大工具包全部完成原子操作挂载：`resolveCallMutability(name, args)` 使 `memory(read)`、`memory(search)`、`board(read)`、`worker(status)` 自动进入 `Promise.all` 并行批次；`executeSdkOperation` 在内核出口硬性拦截一切非 `read_only` 操作（`mutating_tool_forbidden_in_sdk`）；`exposure: "sdk_only"` 允许将垂直领域工具从顶层 JSON Schema 折叠进精简类型桩以节省 Token-0 预算。
- **修复 `doc:<id>` 断链并打通 Run-Minted `EntityRef` 动态闭包与 `artifact:` 召回**：`summarizeDocument` 与检索结果补齐便携 `ref: "doc:<snapshotId>"`（仍隐藏内部裸 `document_id`），`createWebToolPack` 在抓取完成时自动调用 `context.mintAuthorizedRef("doc:...")`，由 `WorkerPoolScheduler` 实时写入本轮可变 `allowedRefs` 集合与 `state.sqlite` `job:<id> --cites--> doc:<id>` 边；`createRecallToolPack` 正式激活 `artifact:<owner>/<file>[#L1-L80]` 沙箱内读取分支，并将 `WorkerPoolScheduler` 的静态两项白名单升级为黑名单守卫（严禁 `personal_memory`、`working_board`、`worker_control`，向客观能力域天然敞开）。
- **从即焚片段升级为 Tier-2 受控状态化工作台（Stateful Controlled Workbench）与 6 类正交失败契约**：参考 Hermes 持久内核与 DSH 类型桩/失败分类范式，明确 Slice 6 工作台目录 `<MAS_CHAT_DATA_DIR>/workspaces/<epochId|jobId>/` 在同一 `Job` 或 `Epoch` 生命周期内跨步保留文件与可选解释器上下文（支持 `reset: true`，结案或换帧自动清理），而在宿主边界维持 100% CQS 只读桥接；协议层落地 `PtcFailureKind`（`parse_failure | thrown_exception | invalid_completion | output_overflow | budget_expiry | aborted`）、`ToolPreemptedError`（Gear 3 `preempt_step` 保残局输出）与带 `parentCallId` 的实时 `local.tool.subcall` 子进度事件（同步接入 `KernelWatchdog` 重复调用熔断）。`prompts/personal-agent.md` 与 `prompts/worker-executor.md` 同步拓宽为通用个人思考、核查与定量推演提示词。

### 2026-11-27：近存计算小沙盒与只读受限程序化工具调用（Near-Memory Sandbox & Read-Only PTC，Slice 6 立项定型）

在坚持「非软件工程编码代理（Not a Repo/SWE Coding Agent）」的核心产品边界下，明确区分**「篡改宿主机仓库与跑任意 Shell 的 SWE 代理」**与**「把受限单文件代码作为近存计算协处理器（Code-as-Compute & Compute-to-Data）」**，正式将已预留的 `ToolCapabilityScope = "sandbox_artifact"` 与 `artifact:<ownerId>/<filename>` 引用槽位定型为 **Slice 6（`@mas-chat/sandbox-compute`）**，完整架构规范见 [daemon-architecture-design.md](./daemon-architecture-design.md) §4.4：

- **从 Data-to-Compute 到 Compute-to-Data（补齐时间尺度分离与 `Inline & Spill` 终局拼图）**：传统声明式 JSON 工具调用将 `for` 循环翻页、正则筛查、集合求交与统计核验退回 `5~30s` 级的云端大模型逐轮往返，既浪费 `maxToolRounds` 又把数万字中间未命中文本塞入当轮热前缀（Hot-Turn Haystack Bloat）；同时云端原生 `code_interpreter` / `code_execution` 无法零 Token 访问本地 `<MAS_CHAT_DATA_DIR>/web-documents/` 快照。引入本地受限近存计算与程序化工具调用（PTC），让过滤、分页遍历、跨章对勘、定量验算与制表在本地进程以微秒至毫秒级跑完，仅将高纯度证据片段、行号坐标（`doc:<id>#L...`）与结构化产物引用（`artifact:<owner>/<file>`）送回模型上下文窗口。
- **CQS 在工具编排层的硬约束：PTC 桥严格只暴露 `mutability === "read_only"` 工具**：宿主侧 `PtcHostBridge` 复用既有 `LocalToolHost.execute(name, args, context, stepSignal)`，但**强制过滤仅向沙盒脚本暴露当前角色受权的 `read_only` 工具**（常驻 Bot：`recall`、`read_web`、`baka_tsuki` 及 `memory` 的只读 `index/read/search`；后台 Worker：`recall`、`read_web`、`baka_tsuki`），物理屏蔽一切 `state_mutating` 工具（`board.patch/archive`、`memory.note`、`worker.spawn/steer/cancel`）。状态变更动作必须回到顶层模型声明式工具层显式发起，从根源上杜绝脚本循环刷写白板或递归派单炸弹。
- **双重隔离囚笼斩断「Agent 致命三角（Lethal Trifecta）」**：鉴于系统通过 `read_web` 摄取不可信公网网页文本，沙盒执行器严守四道硬防线：① **沙盒自身 100% 禁网与禁宿主机路径**——单文件执行（严禁 `bash`/`zsh`/`pwsh` Shell 解析），Python 执行器采用 `python3 -I -B` + PEP 578 `sys.addaudithook` 内核审计钩子拦截一切 `socket.*`、`subprocess.*` 与沙盒目录外文件打开（macOS 叠加 `sandbox-exec` 禁 `network*` 规则、Linux 叠加 `bwrap --unshare-net`），并提供基于 Node.js 24 `worker_threads` + `SharedArrayBuffer`/`Atomics.wait` 同步帧协议的零外部依赖隔离执行器保障 macOS / Linux / Windows 三平台开箱即用；一切公网请求必须经宿主 SSRF 守卫的 `LocalToolHost` 代办；② **净空环境变量与零包管理状态债**——子进程 `env` 彻底剥离 `OPENAI_API_KEY`、`GEMINI_API_KEY`、`$HOME` 等宿主机凭据，严禁 `pip`/`npm` 安装依赖；③ **即用即焚工作目录与受管产物出口**——临时运行态锁死在 `<MAS_CHAT_DATA_DIR>/sandbox/<runId>/` 轮毕即焚，仅保留显式写出的结构化交付件至 `<MAS_CHAT_DATA_DIR>/artifacts/<ownerId>/<filename>`（自动登记 `entity_edges` 并支持 `recall` 按 `Inline & Spill` 续读）；④ **同步函数调用表面**——将跨进程/跨线程 IPC 封装为同步调用签名，彻底消除模型在异步脚本中漏写 `await` 产生 `[object Promise]` 的重试税。
- **双层配额闸门、Run-Minted 动态引用闭包与全透明遥测**：① 外层 `maxToolRounds`（Bot `6` / Worker `24`）约束云端推理轮数，内层 `PtcHostBridge` 独立强制单脚本跨桥调用上限 `maxBridgeCallsPerExec`（如前台 `12` 次 / Worker `64` 次）、外网抓取上限、单次挂钟硬超时与输出字节上限（超长 stdout 自动走 `Inline & Spill`），并与 `stepController.signal`（Gear 3 保前缀抢占 / Gear 4 硬急停）毫秒级联动秒杀；② **Run-Minted `EntityRef` 自动授权**——Worker 在同一次任务运行期内亲手通过 `read_web`/`baka_tsuki` 抓取的 `doc:<id>` 或沙盒产出的 `artifact:<jobId>/*` 自动动态并入该运行实例的 `allowedRefs` 集合，打通「抓取 → 脚本流式全文切片」闭环而绝不松动预存私人 `mem:*` 隔离；③ 每次跨桥子调用实时向 `KernelEventBus` 广播带 `parentCallId` 的工具进度事件，并同步计入 `recall_hit` 与 `KernelWatchdog` 重复调用熔断，保持 100% 白盒可观测。
- **认识论防退化护栏**：在架构与 `reading-craft.md` 方法论标尺中双重明确——PTC 专司结构测绘、穷举定位、跨章对勘、溢出长文过滤与定量统计验算，严禁在叙事潜台词与省略主语语境分析中偷懒拿关键词 `grep` 替代连续行段顺读。

### 2026-11-27：Slice 3 前全仓架构冗余清理与单一 `TurnRunStore` 端口合流

在启动 Slice 3（`@mas-chat/storage` Schema v4 + `@mas-chat/daemon-core`）前执行全仓精简审计，更新 2026-11-19 关于拆分 `OpenAIRunStore` / `GeminiRunStore` 的旧规，并清剿跨演进阶段沉淀的过渡兼容壳与重复骨架：

- **`OpenAIRunStore` 与 `GeminiRunStore` 正式合流为 `@mas-chat/protocol` 单一 `TurnRunStore`**：2026-11-19 拆分双端口时 OpenAI 尚无本地工具多轮续写，仅需 5 个方法；自 2026-11-25/26 双引擎对等支持多段本地工具续写、里程碑 `checkpointTurn`/`flushTurn` 与 `TurnExecution` 状态机后，两份 `store.ts` 的 10 个方法已 99% 重合（仅游标可选字段 `sequenceNumber?` vs `providerEventId?` 互补）。现统一收口至 `@mas-chat/protocol` 的 `TurnRunStore`（删除双引擎独立 `store.ts`），使 `SessionStore` 及后续 Slice 3 的 `BotSupervisor` / `WorkerPoolScheduler` 仅需实现单一持久化端口即可驱动双引擎。
- **抽离协议无关工具批次执行器与单引擎续步推进器**：在 `protocol/src/tool-host.ts` 抽离 `executeSandboxedToolBatches`，统一承载 `mutability` 读写分批、抢占/预算结构化闭合、轮次归属权校验与 `recordToolResult` 落盘，保留双引擎原生 `function_call_output` / `function_result` 编码在各自 Runtime 内；同时将双引擎内部在工具续轮、流中抢占、纯 Steer 续轮三处重复的续步状态推进各自收拢为单一 `advanceOpenAIInteraction` / `advanceGeminiInteraction`。
- **拔除历史快照工具僵尸分支与过渡兼容壳**：移除 `LegacyToolExecutorLike` / `normalizeLocalToolHost` / `createWebTools` 兼容包装器、`apps/web` 中早已随 Schema v3 退役的 `fetch_page` / `read_document` 渲染器及 WA2 `scriptchart` 页面硬编码特判、`documentIdCount` 僵尸字段，并将 `storage` 与 `memory` 重复的 SQLite FTS5/`LIKE` 转义、`isErrnoCode` 及双引擎 Sidecar 标题提示词拼装统一收口至 `@mas-chat/protocol`。

### 2026-11-27：v4.1 微秒级 SQLite 事件内核、显式八态 `TurnExecution` 转向基础设施与 `Inline & Spill` 链式召回（定型补强）

基于本地 `node:sqlite` WAL 微秒级读写实测（单点读 `~1.9 µs`、CAS 写 `~10.7 µs` vs 大模型单步 `5~60s`）及对 `superagent.md`（§2.1 批处理、§3 快慢路径/订阅直通/`Inline & Spill` 链式召回、§4.1 全双工循环、§7.1 委派惰性消融）的吸收，在正式编码前对 v4 内核与底层 Runtime 做五项结构性定型升级（完整规范见 [daemon-architecture-design.md](./daemon-architecture-design.md)）：

- **一等公民 `TurnExecution` 句柄与显式八态 `TurnStateMachine` 下沉至 Runtime 底座**：废除 v3 `RunBackend.start()` 仅暴露被动流与外部磁盘竞态 `cancel(session)` 的设计，在 `@mas-chat/protocol` 定义纯函数显式八态机（`PREPARING` → `STEP_QUEUED_OR_THINKING` → `STEP_STREAMING_TEXT` / `EXECUTING_LOCAL_TOOLS` → `STEP_BOUNDARY` / `PREEMPTING_STEP` / `CANCELLING_TURN` → `TERMINAL`），并在双 `runtime-*` 内部拆分 `stepController`（单步级）与 `turnController`（整轮级），原生支持四档全双工控制：**Gear 1 未成文无感合流（`coalesce`）**、**Gear 2 步间零破缓存顺滑注入（`steer`）**、**Gear 3 保前缀外科手术抢占（`preempt_step`：仅取消正在走偏的第 $k$ 步并闭合半途 `call_id`，100% 保留 `run.prefix` 前 $0..k-1$ 步推理签名/密文与数万字快照热缓存直入第 $k+1$ 步）** 与 **Gear 4 硬急停封存（`abort_turn`）**；`anatomy.ts` 与 `folding.ts` 同步将轮内 `<steer_update>` 提升为一等公民，冷折叠时完整保留中途改口因果链。
- **`BOARD.md` 快慢读写解耦与小节级确定性三路自动合并**：运行态拓扑（常驻 Bot 与 Worker 实时步进）100% 由内核微秒级直写并以只读 `<live_state>` 注入；读取端依托单 Epoch 冻结 `R_0` + 步间/轮首水位线拉取（`seenBoardRev < currentBoardRev` → `<board_delta>`）实现零 RTT 读取与零广播队列堆积；写入端在 `board.patch(baseRev)` 落后于 `headRev` 时先执行 `< 0.1 ms` 的 Markdown 小节级三路自动合并，正交改动直接合入，仅在同一小节发生真实语义覆写时返回 `CONFLICT`，消除慢速 LLM 并发写引发的 CAS 活锁；白板内容采用 `[user]` / `[verified: <ref>]` / `[hypothesis: @bot]` 轻量溯源标记。
- **严禁 LLM 可调用的跨常驻 Bot `peer` 工具 + 非对称工具轮次硬预算**：物理禁止常驻 Bot 私下互调，根除前序模型防御性框定（Framing Bias）与跨模顺从自嗨（跨 Bot 审视仅允许人类在控制面中性发起或经 `BOARD.md` 共享）；同时将常驻 Bot 前台单轮工具上限收紧为 `maxToolRounds = 6`、后台 Worker 设为 `maxToolRounds = 24`，从机制上克服单会话模型的委派惰性。
- **快慢路径路由、作用域订阅直通与积压批处理（`Trigger Batching`）**：`state.sqlite` 维护 `signals` 与多对多 `subscriptions(subscriber_id, scope_key)` 表；针对已派发 Worker 的后续纠偏（`worker.steer`）或所订阅白板小节的前提修正由内核微秒级 **Fast Path 直通**目标 Worker（超界时 Worker 以 `status: "blocked"` 早停退回主脑），免去常驻 Bot 中转的缓存税；忙时到达的多条事件在 `STEP_BOUNDARY` 或轮首原子合并为单次 `<trigger_batch>` 并行 Prefill。
- **上下文窗口视作 Cache：`Inline & Spill`、统一链式召回（`recall`）与可插拔 `ToolPack` 扩展架构**：`state.sqlite` 维护 `entity_edges` 引用图（覆盖 `turn:`、`job:`、`board#`、`archive:`、`mem:`、`doc:`，并预留相对寻址命名空间 `vault:`、`artifact:`、`ext:`、`kg:`、`skill:` 严禁落盘机器绝对路径），一切事件投递与召回均遵循「内联摘要与一跳邻居 ID + 溢出正文落盘续读」；重构出按运行作用域动态注入的模块化 `ToolPack` / `LocalToolHost`（带 `ToolCapabilityScope` 权限白名单、`mutability` 同批只读 `Promise.all` 并行执行与自描述通用存根兜底，后续接入本地只读文献库、学术 API 或产物沙箱无需改动双 `runtime-*` 与折叠器）；支持 `JobBrief.rubricRefs` 向零画像 Worker 安全投影客观方法论标尺，预留外部只读感官端口 `TriggerSourceAdapter`、`groupId` 双盲批次组及 `friction_events` 交互摩擦遥测表（闭环支撑交互塑造记忆）。实施路线图同步调整为 **Runtime Infra 先行的五阶段垂直切片**。
- **基于 2026 年末前沿记忆与渐进式披露全文消融审计的四项记忆防线（详见 [agent-memory-reference.md](./agent-memory-reference.md) §5 与 [agent-memory-design.md](./agent-memory-design.md)）**：① **锁定严格单层扁平披露**（`MEMORY.md` → 带单行 `summary` 题要的自由高分辨度 `topics/*.md` → `recall` 原始 `turns.jsonl`/`SnapshotStore`），明确禁止 `APDMem` 式多级中间摘要控制器、僵化四槽位模板以及模型自打分批量生成冗长程序性 Skill；② **`MEMORY.md` 纯中性路由目录铁律**（仅写议题范围与查阅路标，禁止在顶层常驻区直写具体偏好断言，同时规避 GPT 顶层过度硬套与 Gemini 原始敏感片段注意力劫持）；③ **`memory.search` 宽进题要 + 一跳 `relatedRefs` 全景返回**（对冲渐进式窄钻取在跨专题广度综合上的漏召回折损）；④ **`Dream` 隐式级联失效主动裁决与被拒克制边界沉淀**（消除「新证据已召回但旧派生状态未退役」的并列污染，并将 `friction_events` 中的打断/删改/拒绝固化为主动克制护栏）。

### 2026-11-26：v4 常驻多 Bot 个人智能体守护进程、无个性化 Worker 与 `BOARD.md` 工作记忆总体定型

完成从「单会话文学阅读聊天器」向「本地桌面常驻多 Bot 个人智能体系统（Resident Personal Agent OS）」的架构决策锁定（完整规范见 [daemon-architecture-design.md](./daemon-architecture-design.md) 与 [agent-memory-design.md](./agent-memory-design.md)）：

- **常驻 Bot 与后台 Worker 本体正交二分**：常驻 Bot 为强 Personal 化、无任务 Spec、绑定前沿强推理模型（如 `gpt-6-astra` / `gemini-4-argon` / `carbon`）并对外呈现连续单流（水下按物理 `Epoch` 滚动换帧）的主脑；后台 Worker 为零 Personal 化（不可见且不可写个人记忆库与 `BOARD.md` 手写区）、强任务 Spec（`JobBrief` + Progressive Inlining 局部引用指针）、一次性隔离运行并封存 `Deliverable` 回流至归属 Bot 收件箱/尾部的纯客观执行体（深度锁死为 1，支持对话内 `worker.spawn` 与工作台任务栏显式直投双入口，设并发上限、单任务轮数/Token 硬顶与每日后台总花费熔断器）。
- **零槽位全局工作白板 `board/BOARD.md`（系统级工作记忆）**：摒弃预设 JSON 表单槽位，以单一受管自由 Markdown 文件 `board/BOARD.md`（硬校验 ≤ 120 行 / ≤ 8 KB，完结事项归档至 `board/archive/` 供 `Dream` 吸收）承载桌面在研局势，辅以 Daemon 内核实时直供的 `<live_jobs>` 权威运行态；通过 CAS `boardRevision`、水下换帧前自动交接归并（Pre-Rollover Handover）以及热缓存期内跨 Bot 切换时的输入尾部 `<board_delta>` 差量注入，兼顾多 Bot 实时局势共享与单 Epoch 内顶层 `instructions` 逐字节恒定（保住 95% 前缀缓存）。
- **四层受管个人记忆、手动 `Dream` 与提示词正式解绑**：在 `<MAS_CHAT_DATA_DIR>/memory/` 落地 `MEMORY.md`（≤ 200 行索引）、`user.md`、`topics/*.md`、`inbox/*.md`（实时对话写入严格只入 `inbox/`），`MAS_CHAT_AUTO_DREAM` 初期锁定 `manual`（消费 `TurnAnatomy` 脱水信号、写前快照备份、独立记入 `.dream/ledger.jsonl`）；实施阶段以通用松弛型 `prompts/personal-agent.md` 与 `prompts/worker-executor.md` 替代并删除 `prompts/literature-reader.md`，将既有文学细读纪律与白描标尺迁入种子专题 `memory/topics/reading-craft.md` 按需加载；单机由唯一常驻进程 `apps/daemon` 持有 `.chat-runtime-v2`（Schema v4）租约，统一服务三栏桌面 Web 工作台与无锁薄客户端 `apps/cli`。

### 2026-11-26：严格三层切分（原生落盘 / 强类型 `TurnAnatomy` / 展示层文案剥离）、存储模块化与标准查询接口

消除早期将中文文学 UI 展示文案侵入底层 `@mas-chat/protocol` 与双运行时流式归约器造成的分层污染（及由此引发的全仓 4 套重复原生 JSON 解析），同时清偿 `packages/storage` 单体类与冗余 DTO 债务：

- **三层严格分离（Native Storage → Canonical `TurnAnatomy` → Web Presentation）**：
  1. **Layer 0（磁盘真源 `turns.jsonl`）**：保持 100% 原生异构 SDK 对象落盘，绝不做跨厂商有损压平。
  2. **Layer 1（`@mas-chat/protocol/src/anatomy.ts` 强类型领域解剖层）**：提供全仓唯一的原生条目解析器 `analyzeTurn(turn, provider)`（输出判别联合 `TurnPart = reasoning | commentary | tool_exchange | final_answer` 及精确明文/密文签名字符账本）与会话级 `inspectSessionContext`（输出冷热分区 `zone`、留存原因 `retentionReason`、水位线推进与出站净省字节）；实时流 `ToolNormalizedEvent` 改为携带白名单结构化遥测 `ToolActivityDescriptor`（零中文 UI 话术、零图标枚举、不泄露原始代码或数万字正文）；FTS 全文提取与 `folding.ts` 统一构建在 `analyzeTurn` 之上；移除 `runtime-openai/projection.ts`、`runtime-gemini/projection.ts` 与 `backends.projectTurn`。
  3. **Layer 2（`apps/web/src/process-format.ts` 人类阅读展示层）**：`ToolIconKind`、`TurnProcessStep`、`describeToolActivity`、`splitReasoningHeadline`、`projectTurnForWeb` 全部回迁至 `apps/web`，统一服务服务端历史视图（`session-view.ts`）与浏览器实时 SSE 流（`app.js` / `process.js`）。
- **`@mas-chat/storage` 单一职责拆解与单次启动对账**：将原 1,570 行 `journal.ts` 拆分为 `fs-atomic.ts`（原子写与目录格式锁）、`metadata.ts`（纯元数据归约与统一 `SessionIndexEntry`）、`index-db.ts`（参数化 SQLite 查询与 FTS5）、`session-store.ts`（薄协调器 + 单一 `#syncIndexEntry` 写同步出口 + `[Symbol.dispose]`），复用单一 `isValidRunConfig` 与 `normalizeSessionTitle` 校验；将原本每次刷会话列表/搜索都触发的全目录 `readdir + 2N stat` 收敛为实例生命周期首次加载（或显式 `rebuildIndex`）单次对账，运行期查询降为纯内存级 $O(1)$ SQLite 读取。
- **零 SQL 标准查询与免抢锁维护 CLI**：`SessionService` 暴露 `querySessions(filter)`、`searchTurns(query, filter)` 与 `inspectContext(sessionId, options)`；`mas-chat` CLI 新增只读命令 `sessions`、`search`、`inspect [--head] [--fold-trigger] [--json]`，依托 SQLite WAL 在 `pnpm web` 运行期间无需争抢排他写锁即可并发诊断会话上下文。

### 2026-11-26：可逆上下文折叠（Context Folding）、前缀缓存对齐与轮末异步事实札记

针对多轮工具重度核查导致的输入成本膨胀、KV Prefix Cache 击穿与长窗口注意力稀释，在不破坏 `turns.jsonl` 真源完整性与对话正文文风的前提下落地跨轮可逆上下文折叠（详见 `docs/context-folding-design.md`）：

- **零折叠基线缓存修复**：`buildSessionInstructions` 自首轮第 0 次请求起统一发送恒定的 `# System + # Following` 顶层指令，消除第 2 轮在 Token 0 处的全量缓存失效；OpenAI 请求绑定由 `sessionId` 单向哈希派生的 `prompt_cache_key`（跨轮与同轮工具续跑共享同一缓存路由键）。
- **单调 Epoch 水位线与工具无关工作集保护**：仅在新轮起点（`interactionIndex === 0`）评估候选冷区明文脚手架水位（`MAS_CHAT_FOLD_TRIGGER_CHARS=180000`，`off` 一键旁路；字符计量严格剔除 `signature` 与 `encrypted_content` base64 密文），同轮工具续跑 100% 只追加。热区无条件保留最近 `2` 个完成轮及 `6` 轮内最后一次 `toolPayloadChars >= 20,000` 的重型上下文锚点轮；决定的 `foldedThroughTurnId` 随 `configuration` 落盘，确保同轮续跑、断线 `attach` 与二次换挡对已冷轮保持逐字节一致。
- **保正文双层轨迹折叠与防音色污染适配**：冷轮 100% 原字保留用户提问与终态回答（`final_answer` / 终态 `model_output`），仅卸除中间推理与工具往返并替换为 Layer 1 确定性坐标路标（标注本地 `SnapshotStore` 可逆按行重读）+ Layer 2 轮末 fire-and-forget 预热的差量客观事实札记（复用 `*_TITLE_MODEL`，追加写入 `turns.jsonl` 的 `turn.digest` 记录，`SessionStore.setTurnDigest` 对已进入冷区水位线的轮次加不可变锁拒绝迟到写入，`forkTurn` 按路径自动继承）。OpenAI 将 `<folded_tool_trace>` 置入原生 `phase: "commentary"` 助手消息；Gemini 因 `ModelOutputStep` 无 `phase` 字段且 `FunctionCallStep` 强依赖前序 `thought_signature`，冷轮一并卸除 `thought + function_call + function_result`，将 `<folded_tool_trace>` 挂于该轮 `user_input` 尾部归档块，保持 `model_output` 纯净以杜绝 few-shot 标签模仿。

### 2026-11-26：存储 v3（`turns.jsonl` + 里程碑式 `inflight.json` + `index.sqlite` 派生索引）与空闲内存归零

彻底清除早期原型阶段模仿逐事件 event-sourcing 留下的磁盘写放大（每个流式 token delta 执行 `events.jsonl` 追加 `fsync` + `metadata.json` 临时文件重写 rename + 全量历史重复落盘）与进程常驻缓存膨胀问题，更新此前关于逐条原始 SSE 事件落盘及 `SessionStore.#sessions` / `SnapshotStore.#cache` 常驻内存的旧规：

- **一轮一行 `turns.jsonl` 唯一真源（`schemaVersion: 3`）**：废弃 `events.jsonl` 与每会话 `metadata.json`。每个会话目录下的 `turns.jsonl` 仅包含 `session.created`、低频 `session.titled` 以及每轮终态封存时追加一行的 `turn.committed`（完整保留原生 `inputItems`、`outputItems`、加密推理载荷、Gemini 签名、血缘 `lineage` 与请求快照），消除 `response.event` 流式碎片及多轮工具续写对前序完整历史的 $O(K)$ 重复拷贝。
- **读写分级与里程碑式 `inflight.json`**：流式生成期间的 token / 思考 / 参数 delta 仅更新进程内活动运行态，零磁盘 I/O；`inflight.json` 仅在恢复里程碑原子落盘（`beginTurn`、首次取得远端后台 `responseId`、持久化本地 `toolResults`、`beginInteraction` 续轮切换，以及客户端断连/异常退出时的 `flushTurn`），支撑跨进程重启后的 `attach` / `cancel` 与未完成输出展示；一旦 `turn.committed` `fsync` 落稳即刻删除 `inflight.json`（若崩溃发生在追加与删除之间，重开时以 `turns.jsonl` 已封存记录为准自动清理残留）。
- **零空闲 Session 与文档快照内存驻留**：移除 `SessionStore.#sessions` 全会话常驻 `Map` 与 `SnapshotStore.#cache` 文档常驻 `Map`；`SessionStore` 内存中仅保留当前正在流式执行的会话状态，轮次封存即释放，`web-documents/` 读取直接依托操作系统页缓存与 NVMe 高速顺序读。
- **可随时删库自愈重建的 `node:sqlite` 派生索引（`index.sqlite`）**：采用 Node.js 24+ 内置 `node:sqlite`（零原生 C++ 编译依赖，跨 macOS / Linux / Windows 一致），固定启用 `WAL` + `synchronous = NORMAL` + `busy_timeout = 5000`；维护 `sessions` 元数据表（使 `GET /api/sessions` 与启动恢复检查降为 $O(1)$ 单次查询、零空闲 `.jsonl` 解析）与 `turns_fts` 全文检索虚表（启用 FTS5 `trigram` 分词索引，`< 3` 字符短词自动回退 `LIKE` 子串匹配，兼顾中日英混排检索）；当 `index.sqlite` 缺失或与磁盘文件 `mtime`/`size` 失步时自动从 `turns.jsonl` 增量/全量重建。

### 2026-11-26：`@mas-chat/web-tools` 源头脱水（纯日文列提取 + 去逐行 JSON 外壳）、单轨行号统一与纯缓存 `SnapshotStore`

消除双语台本英译冗余、逐行 JSON 对象包装税、双轨行号摩擦及派生缓存中的多版本兼容包袱，保持外层薄控制信封与 `sha256` 溯源哈希完整：

- **双语台本纯日文列脱水与紧凑行文本 `content` 契约**：通过解析 Baka-Tsuki 台本表头 `colspan` 逻辑列识别 `JP`/`EN` 对照表，仅保留日文角色与日文原词列（单语轻小说如《冰菓》及通用网页不受影响）；正文读取与检索命中统一取消逐行 `{"line","text"}` 对象数组，在外层薄 JSON 控制信封内返回单块带行号纯文本 `content`（`"1: ...\n2: ..."`），单次读取预算上调至 `48,000` 字符，使全部 WA2 单章台本均可单次完整拉取而免于多轮分页续跑。
- **回归无版本纯缓存 `SnapshotStore`（移除 `version`、`raw_base64` 与历史迁移分支）**：将 `web-documents/` 严格定位于可再生公网派生缓存，移除 `version` 字段、占 95% 磁盘体积的 `raw_base64` 备份及全部 `v1..v4` 兼容升级代码；读取时凡结构不匹配或损坏文件一律静默视为 Cache Miss 重新抓取覆盖。
- **废除 `line / row` 双轨制，台本页行号与原作编号 `1..N` 严格合一**：剥除返回导航、译校署名头、`## Text` 及表头行，非空 `Translation Notes` 提取至 `document.notes`（`start_line === 1` 时随文档头返回），去除 `row`/`numbered_row_count`/`first_row`/`last_row` 字段。
- **修正 `has_more`、首屏大纲条件与区间参数对称性**：单页读取将 `has_more` 统一定义为 `last_returned_line < line_count`（修复指定 `end_line` 时的假阴性并改为整行边界分页），跨页检索在任一单篇触顶（`more_in_document`）或总配额触顶时均置 `has_more: true` 并附带 `continuation` 自然语言路标；`start_line === 1` 时无论是否指定 `end_line` 均附带非空 `headings`/`notes`；`start_line`/`end_line` 收敛为单目标专属参数，并从对模型暴露的 Schema 与返回体中移除 `start_character`、`document_id`、`revid` 内部噪音，改以自然语言讲清 `baka_tsuki` 与 `read_web` 的定位及检索—顺读配合方式。

### 2026-11-25：OpenAI Responses 对等接入本地阅读工具（`read_web` / `baka_tsuki`）与输出配额解锁

将 `@mas-chat/web-tools`（公网 SSRF 安全网页阅读 `read_web` 与 Baka-Tsuki MediaWiki 台本/轻小说阅读器 `baka_tsuki`）对等接入 `@mas-chat/runtime-openai`，与 Gemini 共享同一写穿式 `SnapshotStore`（`MAS_CHAT_DATA_DIR/web-documents`），同时解除配置层单次输出 token 硬锁：

- **OpenAI Responses 无状态多轮本地函数调用续写（`store: false`）**：`OPENAI_LOCAL_WEB_TOOLS` 默认开启（支持 `OPENAI_BAKA_TSUKI_TOOLS` 独立覆盖与 `OPENAI_MAX_TOOL_ROUNDS=24` 轮次预算）。本地阅读工具以原生 `FunctionTool`（`type: "function", strict: false`）注入请求；`reducer` 归约 `response.function_call_arguments.delta/done` 流式参数并在本地执行完成前保持过程项 `in_progress`。当 `response.completed` 携带 `function_call` 输出项时，不提前提交终态 `turn.output`，而是持久化 `reducedItems`、执行本地工具并写入 `tool.result`（原生 `{ type: "function_call_output", call_id, output }`），随后写入 `interaction.input`（重置 `lastSequenceNumber = -1` 作用域游标，保持单轮单调递增 `eventIndex`）并在无 `previous_response_id`、`store: false` 下重放完整本轮及历史原生项（含 `reasoning.encrypted_content` 与 `commentary` `phase`）；支持断点 `attach` 跨续轮恢复、本地工具执行间隙取消、续轮建连瞬态退避重试及前台降级模式继承。
- **解除 `max_output_tokens` 本地 `65536` 硬锁**：`OPENAI_MAX_OUTPUT_TOKENS` 与 `GEMINI_MAX_OUTPUT_TOKENS` 均改为可选配置，未设置时不向请求硬塞固定上限，直接交由上游模型原生输出上限处理；两家后端的本地工具轮次预算默认统一上调至 `24` 轮（`96` 次调用）。

### 2026-11-24：通用全流程阅读写作 Prompt（`2026-11-24.13`）与台本 DOM 提取校准

针对通用模型短程 agentic 后训练本能（搜两行碎片即早停、凭印象瞎猜篇名、不分来意硬套长评、堆砌笔记缺乏剪裁或以套话抒情替代白描）及单一句式过拟合风险，更新 2026-11-23 旧规，升级 `prompts/literature-reader.md` 并校准 `@mas-chat/web-tools`：

- **纯 Markdown（Jinja2 兼容）五步通用阅读与写作闭环及「核心判词标尺」校准**：保持仓库内可见、版本化、免重启热读与用户可编辑，构建覆盖多任务尺度与多文类的五步闭环——「听清来意定深浅 → 核实原文通读语境 → 贴着文类往深处想（叙事聚焦言行实际效果影响，以及人物/叙述者在当时处境与时间节点上的观察、理解、思想与动机边界）→ 立住判断取舍谋篇 → 平实白描落笔、声气贴合原作质地与收尾删减」；配真实 Baka-Tsuki《冰菓·手工巧克力事件》工具轨迹，并明确界定《冰菓》与《WHITE ALBUM 2》Coda `3907` 两段八十字短评在日常共读中作为「核心判词与文风密度标尺」（而非整轮回答的长度上限模板），同时为后续记忆维护侧沉淀高密度判词札记对齐同一目标形态。
- **`@mas-chat/web-tools` 台本提取去噪与共享 HTML 遍历**：新增 `packages/web-tools/src/html.ts` 统一 `general-source.ts` 与 `baka-tsuki-source.ts` 的 DOM 行提取——单元格内 `<br>` 转空格避免西文粘连与日文断句丢失、无 `<rp>` 的 `<ruby><rt>` 归一化为 `漢字(かな)`、剔除空表格列 ` | ` 噪音、排除含超链接导航格误判为台本行号，并在 Baka-Tsuki 子页面剥离嵌入的 `#Script_Chart` 导航表且移除重复内链合并，`reader.ts` 单次字符预算上调至 `32,000`。

### 2026-11-24：独立版本化 Prompt 文件免重启热读与 `.env` 剥离

将文学阅读器指令从环境变量（`MAS_CHAT_DEVELOPER_PROMPT` / `MAS_CHAT_SESSION_FOLLOWING_INSTRUCTION`）彻底迁出为仓库内可见、受版本控制、用户可直接编辑的 `prompts/literature-reader.md`（含 `version` 头、`# System` 与 `# Following` 分节），不做冗余的 Web 运行时富文本编辑表单：

- **边界单次校验与按需 `mtime` 热读**：`@mas-chat/config` 在启动时校验并缓存 `prompts/literature-reader.md`（不扫描 `process.cwd()` 任意工作目录）；`SessionService` 在每轮新对话（`continue` / `retry` / `edit` / `fork`）入口通过轻量 `statSync`（比对 `ino`/`mtimeMs`/`ctimeMs`/`size`）检查文件变更——未改动时零磁盘读直接复用内存缓存，编辑保存后下一轮自动生效而无需重启 `pnpm web`，若编辑器原子保存瞬间出现空文件则安全保留上一版有效缓存。`backends` 与两家原生 `runtime-*` 保持纯参数消费，不触碰文件系统。

### 2026-11-24：Web 居中阅读画布、消息内二层无边框过程流与异步会话标题

围绕文学细读体验对 Web 端与会话标题链路做两项正交升级，保持原生 SDK、无状态重放与单次边界校验不变：

- **消息内二层无边框阅读过程流与持久化投影对齐**：退役侧边栏底部的 `<details class="activity">` 调试盒，将推理与工具轨迹纳入每轮回答上方的消息流（`TurnTextProjection.processSteps`）。`protocol` 提供统一的文人化工具描述器（`describeToolCall`）与标题拆分器（`splitReasoningHeadline`）；实时流与历史 `events.jsonl` 投影均按 `callId` 将单次工具的发起、参数与结果就地归并为单条记录。前端运行中直接无边框展开，正文开始输出或本轮结束后自动收起为一行无边框小字摘要；点击第一层展开步骤标题列表，仅当 Gemini 原生 `thought` 含多段正文（`expandable: true`）时提供第二次点击展开完整思维链正文，OpenAI 加密推理摘要（`expandable: false`）保持单层不设空二级展开。
- **居中阅读画布与流式选区保护**：对话区与输入框共享居中阅读列，用户消息保持右侧胶囊气泡，Agent 过程流与批评正文去外框居中排版，搭配中日混排字体栈、`requestAnimationFrame` 流式节流与鼠标划词选区保护（选区未收起时暂缓替换气泡 DOM，避免流式输出打断复制）以及离开底部时的「回到最新」浮标与可折叠侧边栏。
- **基于 `session.titled` 日志记录的异步标题总结与手动重命名**：在 journal schema v2 新增会话级元数据记录 `session.titled`（`source: "auto" | "user"`），不绑定 `turnId`、不改变 `updatedAt` 排序、不进入 `resolveTurns` 或原生重放历史，并在 `forkTurn` 复制祖先历史时剥离父会话标题，使分支会话在首个新轮次完成后获得独立主题名。配置层对等提供 `GEMINI_TITLE_MODEL`（默认 `gemini-4-hydrogen`，前台 `store:false`、`thinking_level:"low"`、无工具）与可选 `OPENAI_TITLE_MODEL`；`SessionService` 在终态释放运行锁之后以 fire-and-forget 方式异步生成标题，锁内 `onlyIfNotUserTitled` 保证绝不覆盖 `POST /api/sessions/:id/title` 的用户手动重命名。

### 2026-11-23：安全与恢复规则治理、Gemini 新鲜连接与续轮重试

清理早期原型阶段留下的三项过度防御规则，并在不放松凭据脱敏与 coding-agent 禁令的前提下修复本地代理长连接空闲僵死问题：

- **废除 `unknown_continuation` 僵尸态，允许无状态续轮有限重试**：本节更新 2026-10-29 关于“续轮未收到任务 ID 严禁重建并挂起等待手动停止”的旧规。由于 Gemini 续轮不传 `previous_interaction_id`、输入完全由本地已落盘的 `prefix + tool.result` 幂等构造，当 `interactionIndex > 0` 的续轮 `create` 在取得 `responseId` 前遭遇网络断连、连接头超时或 5xx 时，允许在新鲜连接上退避重试最多 2 次；若重试仍失败（或进程重启发现无 `responseId` 的遗留续轮），直接收敛为 `failed` 并释放会话可继续/可重试状态，不再挂起阻塞用户操作。已取得 `responseId` 的后台任务仍维持原 `retrieve/resume` 恢复语义不变。
- **Gemini 传输层防陈旧代理隧道与建连头超时**：针对本地工具拉取多页耗时 >15 秒导致 `--use-env-proxy` 空闲 Keep-Alive 隧道在远端半关闭、且 `@google/genai` 默认 `headersTimeout: 0` 造成 `interactions.create` 卡满 300 秒代理超时的故障，`GoogleInteractionsTransport` 对每次 Interactions 请求发送 `Connection: close` 并通过自定义 Undici dispatcher 设置响应头超时（`Math.min(idleTimeoutMs, 60_000)`，`bodyTimeout: 0` 仍由逐事件 `idleTimeoutMs` 控制），确保每次续轮均走新鲜连接且死连接在 60 秒内快速失败并进入退避重试。
- **深层 `cause` 链网络码与结构化字段错误诊断**：`packages/runtime-gemini/src/errors.ts` 保持不回显任意上游错误正文与密钥的前提下，向下遍历多层 `error.cause` 提取底层套接字/Undici 错误码（如 `UND_ERR_SOCKET`、`UND_ERR_HEADERS_TIMEOUT`、`ECONNRESET`）、系统调用名（`connect`/`read`/`write` 等）及 `RequestTimeoutError`，并提取 Google RPC `BadRequest.fieldViolations[].field` 字段路径。
- **文学阅读工具升为一等默认配置**：严禁 shell、任意宿主机文件系统、仓库扫描与浏览器控制的边界保持不变，但受管 `SnapshotStore` 与公网 SSRF 校验下的本地阅读工具（`read_web` + `baka_tsuki`）对 Gemini 默认开启（`GEMINI_LOCAL_WEB_TOOLS` 默认 `true`，仍可显式设为 `false` 关闭）。

### 2026-11-23：透明快照双工具架构（`read_web` + `baka_tsuki`）、双层匹配配额与文学阅读器 Prompt

基于真实长轮次台本核查日志，将 `@mas-chat/web-tools` 收口为共享底层 Write-Through `SnapshotStore` 的**两个自然寻址工具**（`read_web` 与 `baka_tsuki`），消除 `fetch → 十六进制 ID → read_document` 的两步乒乓开销，并正式落地轻量级文学阅读器 Prompt：

- **读写合一的透明快照双工具**：
  - `read_web`（通用公开网页）：接收 1–16 个公网 HTTP(S) `urls`，纯 W3C HTML/文本提取（零 MediaWiki/台本表特判），底层自动复用或原子落盘本地不可变快照（保留 `document_id` 与 `sha256` 供后续 Agent Memory 溯源）；支持单页分段读取、`links`/`headings` 查看，以及多 URL 单步入库即检索（`queries`）。
  - `baka_tsuki`（`www.baka-tsuki.org` MediaWiki 专源）：提供 `search`（`srwhat=title` + `opensearch`，明确限定仅查作品/页面标题，消除搜正文台词的无效调用）、`index`（列章节大纲、正文内链与 `allpages` 子页面，无需中途调用 `google_search`）与 `read`（接收 1–24 个页面标题/URL，单步完成透明快照缓存、单篇区间精读或跨章多关键词检索，二次精读同章零网络请求）。
- **两级匹配上限与续轮预算收紧**：在 `reader.ts` 增加单篇上限 `MAX_MATCHES_PER_DOC = 8`（多篇检索时某章高频词打满后标记 `more_in_document: true` 并继续扫描后续篇章，防止前序章节饿死后文）与单次总上限 `MAX_TOTAL_MATCHES = 48`；`runtime-gemini` 单轮本地工具最大续轮数由 16 收紧为 `10`（调用数上限 `40`），保留触顶后的单次 `tool_budget_exceeded` 软着陆续轮。
- **无状态请求级文学阅读器 Prompt 与跟进指令修正**：鉴于 OpenAI `store:false` 与 Gemini 无 `previous_interaction_id` 的请求级 `instructions`/`system_instruction` 不会写入历史重放数组，`buildSessionInstructions` 改为**每轮保留 `developerPrompt`**，仅在存在历史（`hasHistory === true`）时追加 `sessionFollowingInstruction`（修正先前第 2 轮起丢失基础角色指令、且旧跟进词 `"carry forward its concepts"` 强行锁死首轮比喻框架的问题）。内置版本化文学阅读器 Prompt 明确三项准则：① 紧贴用户当轮焦点与情绪，不机械套用前文比喻；② 按叙事主线定界，核心证据充分即停止调用工具；③ 标明篇章与行号，放心摘引经工具核实的短句级关键台词（避免整页照搬）。

### 2026-11-19：产品转型为轻量级文学阅读器 Agent 与记忆演进边界

项目定位从纯薄聊天 runtime 转型为**轻量级文学阅读器 Agent**，仍保持原生 OpenAI Responses / Gemini Interactions 双后端底座，不转向 coding agent，也不引入重型第三方 agent 框架：

- **定位与 Prompt 边界**：允许面向 LLM 的精炼文学阅读器 prompt（数百字量级，保持版本化、可见、可由用户编辑）与面向文本研读的工具描述，聚焦长篇文本/台本/文献的锚定读取、跨章检索与细读讨论；依然禁止仓库扫描、shell、任意文件系统读写、补丁/测试执行、浏览器控制或大段不透明隐藏 harness。
- **Agent Memory 演进边界**：下一步将进入长程文学阅读的 Agent Memory 设计与实验。记忆层须以独立架构决策与窄端口接入（遵循 DIP/ISP），不侵入原生 SDK 传输与 WAL journal 事件落盘职责，也不与具体 UI 绑定。
- **Gemini SSE 错误码归一化**：`packages/runtime-gemini/src/errors.ts` 补齐 Interactions SSE 小写/别名错误码（如 `invalid_request` → `INVALID_ARGUMENT`、`internal_error` → `INTERNAL`、`too_many_requests` → `RESOURCE_EXHAUSTED` 等）及 SSE 包装 HTTP 错误体解析，仍严格遵守白名单提取规则、不透传上游任意错误文本。

### 2026-11-19：依赖倒置、接口隔离、协议瘦身与前端模块化清理

对全仓按依赖倒置（DIP）、接口隔离（ISP）与关注点分离（SoC）做统一清理，保持三条数据链路「至多校验一次」与 WAL 先落盘后发布边界不变：

- **移除共享肥接口 `RunStore` 与 `EventCheckpoint`**：`@mas-chat/protocol` 不再承载跨厂商写入端口、OpenAI 私有 `ResponseProjection`、Gemini 默认超时常量、`OpenAINativeItem` 别名，以及零调用的 `RunBackend.provider`/`project()`、`NormalizedEvent.provider`/`outputIndex`；`ResponseEventRecord.sequenceNumber` 改为可选，不再为无序号或 Gemini 事件写入假 `0` 与冗余 `unsequenced` 标记。各消费方在自身包内定义最小窄端口：`application` 拥有 `SessionRepository`、`runtime-openai` 拥有 `OpenAIRunStore`、`runtime-gemini` 拥有 `GeminiRunStore`，由 `SessionStore` 通过结构类型直接满足；`application` 与 `backends` 生产依赖不再直接依赖 `@mas-chat/storage`，`acquireDataDirectoryLease` 复用入口注入的 `store.ensureFormat()` 避免重复格式检查。
- **存储、运行时与共享策略收口**：`SessionStore` 抽出单一 `applyRecordToMetadata` 消除 8 组重复状态转移，拆分纯读 `getMetadata` 与显式 `repairMetadata`，新增锁内原子 `failTurnIfActive`/`abortTurnIfActive` 消除 7 处锁外 TOCTOU 读写，合并 `locateSession` 为单次读盘且读列表不再 `mkdir`，`recordTurnOutput` 改为具名对象参数。`protocol` 提供共享 `buildSessionInstructions`、`classifyActiveTurn` 与基于已解析 `ResolvedTurn[]` 的复用路径辅助函数；同步修正 Gemini `interactionIndex > 0` 丢失 `responseId` 的未知续轮在重启 `reconcileInterruptedSessions` 中被误标失败以及 Web 端无法显式停止的问题。
- **双 Runtime 对称整理与历史残留清理**：对齐两家配置字段名，消除 `factory.ts` 40+ 行改名搬运与双份默认值，移除空转的 `GeminiConfig.apiVersion` 与无条件 `onRequest` 代理；`runtime-openai` 合并转发壳为单一 `OpenAIBackend`、拆出 `projection.ts`、删除已无生产用途的独立 `sse.ts` 与死代码；`runtime-gemini` 拆分 `#consume`、封装 `GeminiAssembler` 状态并统一可信 step 归并逻辑；`web-tools` 消除初始 URL 二次校验；`apps/cli` 删除损坏的 `./config` 导出与未用 prompt 样本，修正 `mas-chat config` 的 `locked` 展示，CLI `render.ts` 仅按 `phase === "commentary"` 分流而不再判断 `provider`。
- **Web 后端与前端模块化**：`apps/web/src/http.ts` 改用类型化错误类映射状态码（替换消息正则），`session-view.ts` 显式注入投影函数、移除前端未读的 `lastSequenceNumber`/`responseId` 与 O(T³) 扫描，`GET /api/sessions` 改用轻量根 turn 摘要。`apps/web/public/app.js` 拆分为 `markdown.js`/`editor.js`/`citations.js`/`stream.js`/`app.js` 由 `esbuild` 统一打包，消除前端二次/三次 citation 校验并将 3 组 `source.slice + vm` 前端测试改为正规 ES 模块导入。
- **本地网页读取工具统一瘦身与预算收口**：将 `find_document` 合并进 `read_document`（本地函数工具收口为 `fetch_page` + `read_document`），并将 `packages/web-tools` 拆分为 `network.ts`/`extract.ts`/`snapshot-store.ts`/`commands.ts`/`reader.ts`/`index.ts`。完整文档元数据仅由 `fetch_page` 返回；`read_document` 统一接收必填 `document_ids`（单份传 1 元素数组、跨文档搜索最多 32 份），明确不返回任何文档元数据与冗余行标记，移除 120 行硬限制、按 24,000 字符预算分页，带 `context_lines` 的字面搜索自动合并重叠上下文窗口并省略零命中文档，磁盘快照保留原始字节但内存读缓存不常驻 `raw_base64`。`runtime-gemini` 触及 16 轮或 64 次调用预算时，先通过持久化 `tool_budget_exceeded` 错误结果给模型一次最终收口续轮以输出答案，仅在模型无视提示继续请求本地工具时才以 `local.tool_round_limit` 结束为 `incomplete`。

### 2026-10-29：显式本地网页读取与 Gemini 函数续轮

用户明确授权增加本地工具。新增独立 `@mas-chat/web-tools`，只实现公共 HTTP(S) GET、不可变网页快照、字面搜索和分段读取；通过 `GEMINI_LOCAL_WEB_TOOLS` 显式启用，默认关闭。供应商工厂持有工具实例，工具包不依赖 SDK、CLI、Web UI 或其他 provider 实现。Google 托管工具保持独立配置；不加入 agent 框架、通用 shell、任意文件读取或隐藏提示词。

抓取保存原始字节、来源 URL、最终 URL、时间、哈希及静态 DOM 文本。表格逐行保留原编号和单元格列，提取行号与源行号分别返回。`fetch_page` 只返回元数据和短预览；`find_document/read_document` 返回可核验位置和有限正文，长行通过字符游标接续。完整 HTTP 正文不等于动态网页已完成渲染；首版支持静态 HTML/文本。限制公共地址、重定向次数、正文体积和等待时间。快照位于数据目录，不进入 Git。

Gemini 原生 `function_call`、流式 `arguments_delta`、`function_result` 和 `requires_action` 纳入 reducer/controller。等待工具时应用状态保持 in_progress，原生 requires_action 原样记录。一次用户 turn 可以跨多个 Interaction；新增 journal v2 记录 `interaction.input/tool.result`，每段独立任务 ID/opaque cursor，本地 eventIndex 跨段单调递增。续轮输入及工具结果在请求前 fsync，完整本地 native history 重放，不发送 previous_interaction_id。新记录不迁移旧数据，旧 v2 日志继续读取；旧二进制不支持新记录类型。

已归并的调用参数和边界 steps 随事件保存为可信 reducedItems；重启从可信状态恢复，不重跑 accept。函数封装在 provider stream 入口校验，具体工具参数只在工具入口校验一次，内部模块信任类型化结果。已有工具结果按 turn/interaction/call ID 复用；抓取按调用 ID 固定路径原子保存快照，让结果落盘前后的重试也复用同一文档。锁内保留 turn/interaction 所有权检查。

工具续轮创建已记录意图但未收到任务 ID 时，保留未知结果，不自动重复 create。用户只能显式本地停止后再决定重试；这不证明远端取消。最多 16 次工具续轮。工具结果先落盘再发布，最终完整 native output 先提交再发 terminal。投影和 item IDs 支持多段，前端页面及交互代码不改。

错误诊断保留白名单 code 和阶段，区分 request、stream、task；远端已受理任务返回 UNAUTHENTICATED 时标注 credentialValidity=unknown，不断言 key 无效。终态快照 errors 派生安全的 error 事件，先提交失败终态再发布，既不泄露任意上游消息，也不因远端 failed 自动创建付费替代请求。

实际公共网页验证（无 Gemini API 调用）：本地抓取 Baka-Tsuki 3908/3907，识别主台本表分别为 797/792 行；查找并分段读取原行号 797/792 均完整返回。页尾另有数字导航表，元数据按表区分，不能用整页最后一个数字推断台本末行。证据位于临时目录 chatter-web-reader-live-M2hW98，不入 Git。这验证抓取与快照读取，不代表 Argon 的真实函数调用或语义分析已通过付费验收。

### 2026-10-29：Gemini URL Context 指定网址读取

增加 `GEMINI_URL_CONTEXT`（默认 false）和 Gemini 工厂的类型化 `urlContext` 设置。配置入口只解析一次，request 映射到官方 `tools:[{type:"url_context"}]`，可与 Google Search、Code Execution 同时启用。用户明确要求后在本地 `.env` 开启，不增加隐藏提示词、客户端 HTTP 抓取器或执行循环。

`url_context_call` 与 `url_context_result` 使用既有原生工具字段归并、事件落盘、终态快照和本地历史重放链路。完整保存 arguments.urls、id/call_id、每个网址的 success/error/paywall/unsafe 状态、is_error、签名及未知原生字段；工具失败与整轮失败保持独立。既有 CLI/Web 工具进度和正文引用直接复用，界面不改。历史展示及恢复不重新跑 provider 校验。

合成 URL Context fixture 覆盖付费墙后读取其他网址、重复事件、签名和扩展字段无损保存、终态缺 steps、终态仅有快照、进程重启接回及下一轮原生重放。官方 SDK 到本地端点的 CLI 集成测试同时启用三个工具，验证请求和跨进程重放；live smoke 新增 `--url-context`，必须显式 `GEMINI_LIVE_TEST=1`，在独立临时目录验证实际调用及第二轮事实复述。

2026-10-29 真实 Argon 验收：后台两轮均 completed，实际出现 1 个 URL Context call/result，目标官方页面返回 success，模型正确读取并在第二轮复述页面事实；共 4 个带签名 step，完整本地历史重放核对通过。临时证据目录 `chatter-gemini-live-u7tsrb` 不入 Git。类型检查、构建和 200 项离线测试通过。

另对用户关心的 Baka-Tsuki `White_Album_2/Script/3908` 做 Argon 真实试读：主 URL 返回 success，raw/fragment 变体返回 error；本轮 completed，但模型报告末行 363，与原页面 797 行不符。因此只能确认工具可用和主页面读取成功，不能宣称大表格全文读取或页尾识别已通过，也不能仅凭该样本将不完整结果归因于 Googlebot。临时证据 `chatter-url-baka-FIzfM4` 不入 Git。

### 2026-10-29：Gemini 后台任务与断流取回

本节替代先前 Gemini 仅前台、`store:false`、不恢复的决定。新 Gemini turn 使用 `background:true`、`store:true`、`stream:true`；OpenAI 的 `store:false` 规则不变。Google 保存后台 interaction，但每轮仍由本地 journal 完整构造 input，不设置 `previous_interaction_id`，当前不自动删除远端任务。

create 流返回的任务 ID、原始事件和不透明 `event_id` 在发布前落盘。断流后查询同一个任务：`get(include_input:false)` 取回本轮输出；任务仍运行时用 `get(stream:true,last_event_id,include_input:false)` 恢复读取。缺少事件游标时使用输出快照查询，避免无游标重播重复正文。读取错误最多连续退避重试三次；仍不能读取则保留 active turn 和 ID，交由现有 attach/cancel 处理，不重复 create。远端明确的 completed/failed/incomplete/cancelled 才提交相应终态。

进程重启后直接从可信 journal 重建 assembler，不重新调用流校验。被拒绝的原始事件用 `rejected:true` 保留，展示和恢复不消费；它们不推进已接受的 provider cursor。终态事件先落盘、输出提交前崩溃时，attach 直接补交本地输出。取消通过 Google cancel，再用 output-only get 获取真实终态；取消失败保留任务归属，重试/编辑不得绕过该远端任务另起生成。任务 ID 尚未取得时只能终止本地连接，不宣称服务器已取消。

journal 继续使用 v2，读取入口允许 Gemini 的后台 `store:true` 快照，同时接受既有前台 `store:false` 记录；OpenAI 仍拒绝 `store:true`。新日志不可由仍强制 `store:false` 的旧版本读取，回退代码前须考虑该格式语义差异。原有 session、分支、完整原生历史、单次校验和 UI 展示结构继续沿用。

官方 Argon 短时实测发现：后台读取有任务 ID，但事件仍可能没有 `event_id`；`get(include_input:false)` 仍返回完整输入前缀。终态在 Gemini 入口一次核对该前缀与本轮提交 input 完全一致后剥离，仅将新增原生输出提交为 `turn.output.items`；raw response 保留。重启恢复与展示信任已接受记录，不重复前缀或流校验。SDK 的 `sdkHttpResponse`、HTTP headers 和 computed output 属性不进入 journal，transport 通过 SDK 提供的原始 JSON body 读取原生字段。

2026-10-29 真实验证通过：Argon 后台两轮、一次代码 call/result、3 个带签名 step，主动关闭首条事件后的读取连接再 attach 同一任务，完整历史重放与 SHA-256 结果正确；另一次真实服务端取消返回 cancelled，输出已落盘且 active turn 清除。证据只在本地临时目录 `chatter-gemini-live-4E96Ub`、`chatter-background-cancel-hvmqud`，不入 Git。这是短时恢复/取消验证，尚未完成超过十分钟的长任务验收。

后台流的 provider error 也先查询该任务终态，不能仅凭流错误就把已失败的任务永久保留为进行中。真实样本返回 `failed`、`errors.code=UNAUTHENTICATED`，取回 steps 只含输入历史，省略先前已流出的输出；非 completed 终态允许保留本地已接受片段用于展示，然后提交真实终态并清除 active turn。completed 仍要求原生输出完整、一致。该失败任务已通过隔离 journal 副本验证收尾，原会话数据未改写。

### 2026-10-29：并列配置与封闭后端工厂

配置结构改为一个 `AppConfig`，一次读取 `.env` 与环境并加载 `providers.openai`、`providers.gemini`。`MAS_CHAT_BACKEND` 只有显式选择的含义，没有供应商缺省值；CLI、Web 和创建会话 API 均可明确选择。供应商参数分别采用 `OPENAI_*`、`GEMINI_*`，两家都做结构校验，密钥只在使用对应工厂时要求。删除单家配置 union、loader 的 backend/model 重载、运行时补加载与旧字段别名；旧字段不再解析，也不再保留运行时迁移检测。本地 `.env` 的字段更名一次完成，运行时无迁移或双读路径。

原 `runtime` 更名为 `runtime-openai`，与 `runtime-gemini` 对称。SDK client 及 transport/controller 的创建只发生在各自包内；公开工厂接收显式配置和 `RunStore` 依赖，直接返回实现 `RunBackend` 的后端对象。内部对象不作为实例属性暴露，模块根入口不导出它们的构造类。原生模型和参数由工厂绑定，公共逐次调用只含会话、提示词、分支与取消信号；删除 JSON parameters 通道和强制转换。注册器按 provider/API/model 缓存，调用不能覆盖实例模型或把原生历史送到另一家。

`backends` 不直接依赖供应商 SDK，不解析环境，只选择工厂并分派纯本地投影；application 不含供应商停止特判，恢复能力通过可选 attach 接口表达。application/storage 创建会话必须取得明确绑定，删除 OpenAI 默认绑定。CLI 与 Web 的配置输出同时展示两家的脱敏 profile；Web 的选择框只影响新会话，启动时没有选择便不自动创建会话。

验证增加两家在同一服务中的交替运行、独立凭据及原生历史、配置快照不回读、显式选择缺省错误，以及工厂构造与路由的行为回归。原 journal v2 与原生 replay 结构保持，之前的协议修复继续回归。OpenAI/Gemini live smoke 分别用 `OPENAI_LIVE_TEST=1`、`GEMINI_LIVE_TEST=1` opt-in，默认不调用真实端点。

### 2026-10-28：双后端与数据格式决策

采用 [Gemini 后端方案](gemini-backend-plan.md)：OpenAI Responses 与 Gemini Interactions 分别使用官方 SDK，原生请求、事件归并、签名及 replay 由各后端处理。`protocol` 定义最小 `RunBackend` 契约与分支路径；`application` 共用会话用例和所有权；`storage` 接收显式状态与游标，不解析 provider 事件；`backends` 只负责配置到具体后端的装配及本地投影分派。共享层不依赖任一家 SDK 类型。

新版使用 journal schema v2 和 `.chat-runtime-v2`。每个 session 绑定 provider/API/model，修改默认后端只影响新会话。旧日志原样保留，不提供兼容读取或迁移；若显式指向旧目录，拒绝写入并要求新目录。两家原生对象统一保存在 `turn.input/output.items` 外层字段，Gemini 的数组元素仍是完整原生 Step，不转换成 Responses item。

每个持久化事件同时记录应用状态和本地 `eventIndex`；OpenAI 数字 `sequence_number` 与 Gemini 字符串 `event_id` 分别保存，不能互相冒充。后端在 UI 事件发布前落盘，终态发布前提交完整原生输出；只有完成的 output 用于重放，用户输入仍可沿显式选定路径保留。

Gemini 首版仅启用 `store:false` 的前台流式文本、摘要和 Google Search，不使用 `previous_interaction_id`。按 `step.start/delta/stop` 构建完整 steps，保留 thought 和工具签名；终态缺 steps 时仍能从本地归并得到完整输出。用户停止通过 SDK signal 关闭连接并记录 local cancellation，不宣称服务端已取消或费用已停止。SDK 请求关闭自动重试；没有有效终态的断流、未知不可重建原生 delta 和 requires_action 均失败封存。

本节替代下文单厂商公共边界；下文 Responses 参数、background fallback、encrypted reasoning 和 attach 算法继续限定于 OpenAI 后端。Gemini 不增加后台断线恢复。离线验证包括合成流 fixture、原生历史重放，以及通过真实 SDK 连接本地模拟 HTTP 端点的 CLI/服务端集成测试；真实 Gemini API 兼容性仍需用户配置凭据并显式运行 live smoke。

2026-10-28 的官方 Gemini Argon 两轮 live smoke 已完成：AI Studio key、Google Search、引用、签名重放和落盘通过；该样本没有可见思考摘要，真实停止与超时仍只做了本地模拟验证。此次 `store:false` 流在创建事件中省略 status，且整条流及终态均省略 interaction ID。Gemini 允许 provider ID 缺省，创建状态缺省解释为 queued，展示 itemId 始终使用本地 turn ID；日志终态无需虚构 responseId，也不据此提供 attach。该差异由独立合成 fixture 和跨进程续轮测试覆盖。

Gemini 协议加固：首个 interaction ID 之前的旁路元数据可以原样落盘而不虚构 ID，也不推进 provider 游标。终态 steps 明确提供的字段覆盖流式归并值，省略的顶层原生字段保留已接收状态；不再比较整个对象的结构全等，但仍验证 step 身份及已显示文本的一致性。工具结构字段按原生字段更新，签名按不透明标量更新；存在片段/替换歧义的工具数组必须由终态快照消解，缺失快照时失败封存，避免把猜测结果用于续轮。

传输层对首次响应及逐次读取设置可配置的空闲超时（默认 30 分钟），通过 SDK signal 关闭连接，保持超时失败与用户取消的不同语义。错误只保留本地分类、阶段、HTTP 状态和白名单错误码；上游报错正文不进入 CLI/smoke，SSE error 事件脱敏后落盘。引用展示使用独立的 URL/标题投影，不暴露签名或工具结果；流式引用与历史读取共用该投影。

## 1. 产品目标

实现一个本地、API 驱动的 OpenAI 长任务聊天客户端。目标体验接近 ChatGPT Web：既能承载可持续数十分钟的任务，持续呈现推理摘要、托管工具进度和阶段性文本；也能在开放式闲聊和思想讨论中保持松弛、连续推进、密度扎实的长回答，而不是把每个 turn 都压缩成任务收束流程。

需要避免的不是 agent 行为，而是沉重 agent harness。核心运行时不应携带代码仓库治理、自动补丁、测试循环、权限编排、子代理或大段隐藏提示词。

### 1.1 Prompt 产品目标（已锁定）

Prompt 分为两层：base developer prompt 负责通用交互目标，只在 session 首轮发送一次；短的 session following instruction 负责延续当前会话已经形成的语气、概念和未完线索，每轮都作为请求级 `instructions` 发送。首轮 `instructions` 由两者组成，后续轮只有 following instruction，因此 base 不会被反复注入，following 也不会作为 native input item 在 replay history 中逐轮累积。每轮实际发送的 `instructions` 仍写入 journal configuration。

Base developer prompt 的目标是复刻网页端的回答轨迹，而不是建立一套必须逐条服从的行为规章：

- **松弛**：开放式交流不默认进入“接单、执行、汇报、收尾”的 agent 模式；除非用户明确要求，否则不主动制造进度报告、任务清单或结案句。
- **连续推进**：把用户的陈述、类比、判断和半成品想法当作正在展开的对话，沿其隐含问题继续推进，保留上下文中的概念和张力，不在第一个合理结论处提前关闭。
- **密度扎实**：当话题本身值得展开时，补充结构、推论、边界、反例、关联和更强的表述，让回答自然变长；长度由思想密度决定，不由固定字数或“尽快给最终答案”决定。
- **适配语境**：简单请求仍可简洁；复杂、开放、抽象或具有审美/理论张力的交流则允许多段连续论证，不被模板化的总结结构打断。

这不是“越长越好”，也不是要求暴露 chain-of-thought。prompt 应描述期望的交互结果，避免把每个局部行为都写成硬性命令。当前 `general-assistant-v1` 作为约束较密的实验样本保留用于回归，不代表最终 prompt。

## 2. 明确的非目标

第一阶段不实现：

- coding-agent 工作流；
- 本地 shell、文件系统、Git、浏览器或 computer-use 工具；
- 子代理和多代理编排；
- MCP 动态工具发现；
- ChatGPT Web 私有系统提示词、内部路由或产品级 Memory 的复刻；
- 运行中 steering。当前目标体验不依赖 mid-turn steering。

## 3. 决策摘要

| 领域 | 决策 |
| --- | --- |
| 语言 | TypeScript，Node.js 24 |
| 包管理 | pnpm workspace |
| 开发环境 | macOS/Linux 使用 Bash 或 zsh，Windows 使用 PowerShell 7；构建与启动脚本保持跨平台，不要求 macOS/Linux 安装 PowerShell |
| API 客户端 | OpenAI 使用官方 `openai`；Gemini 使用固定版本 `@google/genai@2.31.0` |
| API 地址 | `OPENAI_BASE_URL` 可配置；默认官方 `/v1`，替代端点必须兼容所需 Responses 生命周期接口 |
| 上层 agent 框架 | 不采用 Agents SDK、LangChain 或其他 agent runtime |
| 模型 | 无隐式默认后端；两家默认模型分别为 `gpt-6-astra` 和 `gemini-4-argon`，独立配置 |
| 推理 | `reasoning.effort: "max"`，`reasoning.summary: "auto"` |
| 长任务 | 优先 Responses `background: true` + `stream: true`；可全局启用窄范围 foreground fallback |
| 断线恢复 | 服务 owner 丢失时，Background 持久化 `response_id`、`sequence_number` 并以 `starting_after` 显式重新附着；当前流错误或无终态断流直接失败 |
| 会话延续 | 强制 `store: false`；本地保存并原样重放完整 native input/output item history |
| 工具 | 第一阶段仅启用 OpenAI hosted tools；默认允许 `web_search`，`code_interpreter` 显式开启 |
| 本地状态 | v2 append-only JSONL 事件日志 + 原子写入的会话元数据 JSON，独立新数据目录 |
| 首个客户端 | 简单 CLI；不先投入完整 TUI/Web UI |
| 测试 | Vitest；协议 reducer、重放、断线恢复为核心 |

## 4. 为什么选择 TypeScript 与官方 SDK

UI 最终可能是终端、Web 或桌面应用。TypeScript 可以在这些界面之间共享协议类型和 reducer，同时官方 JavaScript SDK直接暴露 Responses 流式事件。采用官方 SDK可以避免维护第三方适配层对新事件类型的滞后。

`simonw/llm` 已证明轻量 runtime 可以正确保留 reasoning、tool call 和多消息结构，但它当前缺少 OpenAI background stream 的恢复控制，而且核心为 Python。我们复用其事件抽象思想，不把它作为产品依赖。

## 5. 组件边界

```text
CLI / Web UI
      │ commands + subscriptions
      ▼
SessionService ───────► RunRegistry
      │                  process-local in-flight ownership
      ├──────────────► SessionStore
      │                 metadata.json + events.jsonl
      ▼
RunController
      │ create / attach / cancel / retrieve
      ▼
OpenAI Responses transport
      │ raw typed events
      ▼
Event reducer ───────► normalized UI events
```

### `protocol`

只定义 UI 无关的数据结构：

- `RunCommand`: start、attach、cancel；
- `RunState`: queued、in_progress、completed、failed、incomplete、cancelled；
- `NormalizedEvent`: lifecycle、reasoning、assistant_text、tool、annotation、usage、terminal、error；
- 每个事件带 `responseId`、`sequenceNumber`、稳定的 item/content 索引和原始事件类型。

### `runtime`

`RunController` 负责：

1. 创建 background streaming Response；若全局策略允许且端点以 400 明确拒绝 `background`，将该未创建的 turn 记为 abort，并用新 foreground turn 重试一次；
2. 在事件交付 UI 前落盘游标；
3. 当前流若收到上游 `type: "error"`、transport 抛出 streaming error，或在 terminal event 前结束，则记录 `failed` 并结束，不尝试重新附着；服务 owner 丢失后的显式恢复仍从最后确认的 `sequence_number` 开始；
4. 过滤重复事件；`sequence_number` 是非负、可比较的恢复游标，只要求向前推进，允许 provider 产生天然稀疏的序号，不要求必须等于前一个序号加一；
5. 区分正常完成、失败、不完整和取消；
6. 暴露取消与重新附着，而不执行产品级 agent 编排。

### `application`

`SessionService` 是唯一的 session 用例层，负责 continue、retry、edit、explicit fork、attach、cancel 和启动恢复的顺序编排。它不解析 HTTP、环境变量或配置枚举，也不重复 storage/runtime 已有的机械校验。`RunRegistry` 只表达当前 service 进程正在消费哪些 session；它不被当成跨进程存活探针。

每个 CLI 命令或 Web 服务实例必须先取得 data directory 的单写者租约。Web 只在取得租约后、开始监听前处理上一 owner 遗留的不可恢复 turn。读取和列出 session 使用纯 journal projection，不触发恢复、失败转换或 metadata 修复。

### `config`

环境和 `.env` 只在 composition root 一次解析为完整 `AppConfig`。两家 profile 进入各自工厂，API key 只用于内部 SDK 构造；原生模型与参数在后端实例中绑定，application 仅传公共会话上下文与提示词。实际 request snapshot 仍逐 turn 写入 journal，Web 不依赖 CLI 模块。

### `storage`

第一阶段采用文件存储，不立即引入数据库：

```text
.chat-runtime-v2/
  sessions/<session-id>/metadata.json
  sessions/<session-id>/events.jsonl
```

JSONL 是 append-only write-ahead journal，保留四类记录：新 turn 的原生 input items、Responses 原始流事件、terminal Response 的完整 output items，以及在创建远端 Response 前失败的本地 abort。它既支持协议升级、故障复现和 UI 重新投影，也能重建下一轮 API 输入。元数据使用临时文件加原子 rename 写入；journal 比 metadata 更新而 metadata 尚未更新时，以 journal 重建游标。需要全文搜索或大量会话后，再以 SQLite 建立可重建索引；SQLite 不成为初始正确性的依赖。

命令路径可以修复落后的 metadata cache；inspect/list 路径直接从 journal 派生快照且不写盘。orphan 判定不得隐藏在读取路径中。

每个新 `turn.input` 记录显式 lineage：`parentTurnId` 指向所选对话路径的上一轮，retry/edit 以 fork metadata 指向来源 turn。缺少 lineage 的旧 turn 按 journal 顺序连接到当时最近成功完成的 turn。retry/edit 可以让一个 session 形成 turn tree，但下一轮请求只重放从根到所选父节点的单一路径。显式 fork 不再写入原 session 的 turn tree：storage 复制截至所选 turn 的完整 journal 路径，创建唯一的新 session，并在 `session.created.fork` 中记录来源 session/turn。失败、截断、incomplete 和 cancelled turn 可保留并展示；继续输入时保留这些 turn 的 user input，但其 partial/terminal assistant output 绝不进入新请求的 replay history。

日志不追求人类可读 transcript。跨轮“完整”的标准是：按原顺序保留用户 input 与每个 `response.output` item，包括 encrypted reasoning、assistant `phase`、hosted-tool call、来源和 annotations，能够无损构造下一轮 Responses `input`。API key、Authorization header 和 SDK 请求头不得进入 journal。

显式 `parentTurnId: null` 表示根分支，首轮 retry/edit 必须保持为同一消息的 sibling；只有缺少整个 lineage 的旧日志才能推断线性父节点。该规则同时约束前端版本投影、再次重试和后续请求的 history，已有正确记录无需重写。

## 6. 初始请求策略

默认请求语义如下；model、reasoning effort/summary、text verbosity、两个 hosted-tool 开关和 background fallback 策略可由 `.env` 全局配置。`store:false` 与 `stream:true` 不可覆盖：

```ts
{
  model: "gpt-6-astra",
  background: true,
  stream: true,
  store: false,
  reasoning: {
    effort: "max",
    summary: "auto",
    context: "all_turns"
  },
  text: {
    verbosity: "medium"
  },
  tools: [
    { type: "web_search" }
  ],
  include: [
    "reasoning.encrypted_content",
    "web_search_call.action.sources"
  ]
}
```

`code_interpreter` 由用户显式开启，因为它具有单独的运行成本和容器生命周期。工具集、模型与 reasoning effort 都属于每次运行的可见配置，不由隐藏 prompt 偷偷决定。

CLI 从当前工作目录静态解析 `.env`，不依赖 `dotenv` 包。配置优先级固定为 `.env`、进程或系统环境变量、源码默认值。`OPENAI_BASE_URL` 显式传给官方 SDK；API key 只保留在进程内存中，不进入 request snapshot、JSONL 或日志。

`OPENAI_BACKGROUND_FALLBACK` 默认为 `on_unsupported`，也可设为 `never`。Fallback 只匹配 HTTP 400 且错误明确为不支持 `background`；foreground 请求完全省略该字段，而不是发送 `background:false`。两次尝试分别拥有独立 turn 记录，首次 background turn 以 abort 封存，下一轮历史只纳入成功完成的 foreground turn。

`store: false` 是不可降级的产品边界。每轮请求由本地已完成 turn 的 input/output items 加上本轮新 input 组成，不设置 `previous_response_id`，也不依赖 Conversations API。reasoning item 的 `encrypted_content` 必须随其它 output item 一起原样保存和重放；开发者提示词与请求配置按 turn 保存，但凭据不落盘。

OpenAI Background Mode 在 `store: false` 下仍会为异步执行和轮询临时保存 Response 数据，官方当前描述为约 10 分钟。这种临时服务端状态只用于进行中的 create/attach/cancel，不作为跨轮历史或长期恢复来源。

## 7. 中间状态呈现原则

运行时保留而不混淆以下通道：

1. reasoning summary：展示为可折叠的推理摘要，不声称是原始 chain-of-thought；
2. hosted tool lifecycle：结构化展示搜索、Code Interpreter 等状态；
3. assistant message：保留 `commentary` 与 `final_answer` phase（若模型返回）；
4. final answer：只有最终阶段进入最终答案区域；
5. usage 与错误：单独记录，不拼接进回答文本。

UI 可以改变外观，但不得丢弃这些语义边界。

## 8. 恢复算法

1. 只让 `response.*` 与 `error` 事件进入 Responses reducer；其余带类型的附加事件跳过，不推进游标或落盘，已观察到 `codex.rate_limits`、`codex.response.metadata` 和 `responsesapi.websocket_timing`。无序号 `error` 作为上游流错误结束 turn。Responses 事件验证 `response_id` 与非负、单调前进的 `sequence_number`；序号允许稀疏，不把 `received > last + 1` 单独视为协议错误。兼容缺少游标的生命周期事件和终态事件：原始事件落盘并标记 `unsequenced`，使用当前已确认游标作为本地记录序号（尚无已确认游标时使用非负的本地序号 `0`），只更新 response ID/status，不推进 provider 游标；缺少游标的正文事件仍失败，错误记录只保留事件类型和字段名，不写入原始内容或 headers；
2. 原始事件追加到 JSONL 并完成 flush；
3. 原子更新 `lastSequenceNumber`；
4. reducer 生成 UI 事件；
5. 服务 owner 丢失且 turn 仍可恢复时，通过官方 SDK `responses.retrieve(id, { stream: true, starting_after: N })` 显式重新附着；当前消费链路的流错误或无终态结束不走此路径；
6. 对 `sequence_number <= N` 的重复或回放事件执行幂等丢弃；对大于 `N` 的事件按 provider 给出的序号推进游标；
7. 收到 terminal event 后，在向 UI 交付终态前保存完整 `response.output`；取消 API 返回的最终 Response 以本地 terminal snapshot 落盘，不伪造 SSE sequence；
8. 下一轮从所有已封存 turn 重建 native item history；未完成或在远端创建前 abort 的 turn 不进入历史。

远端 Responses create/retrieve/stream/cancel 返回明确 HTTP 4xx/5xx、stream transport 抛出异常、收到上游 `type: "error"`，或 stream 在 terminal event 前结束时，当前 turn 都记录为 `failed` 并结束本次执行；不得把这类 provider error 留在 `queued/in_progress`，也不得把失败的 attach 重试解释成新的生成。只有服务 owner 丢失且尚未消费当前 background stream 时，带 response ID 的 background turn 才可由显式 attach 恢复。

Foreground fallback 仍按相同顺序落盘 SSE 和 terminal output；任何流错误或无终态结束都将 turn 标记为本地失败，不允许 attach；同步 Response 的取消语义是终止当前连接，因此另一个 CLI 进程不得调用 background cancel endpoint 并伪装成功。

Application service 维护进程内 run registry，用来区分“页面连接已断但服务仍在消费”与当前实例没有消费。跨进程排他性由 data-directory lease 保证，因此只有取得租约的新 owner 才能在启动阶段处理遗留状态：foreground turn 和没有 response ID 的 background turn记为 owner-lost failure；带 response ID 的 background turn保持 attachable。GET/list 不做 reconciliation。用户重试会在同一 session 中创建 sibling turn，复用原 user input 和原 turn 的父节点；若来源 background response 仍可恢复，则必须成功执行服务端 cancel 并持久化真实 terminal 状态后才能创建 sibling，不以吞掉 cancel 失败的旁路继续运行。已落盘的 partial assistant output 只用于展示。

停止生成沿同一条所有权链路传播：Web 先请求 application 的 cancel 用例；服务层在本地 turn 收敛为 `cancelled` 或 `failed` 后 abort 当前 run handle；controller 将 `AbortSignal` 传给 Responses transport，再由官方 SDK 中止 create/retrieve stream。这样远端 cancel 的真实 terminal 状态与本地消费者的结束保持一致，foreground 或远端 cancel 失败也不会留下继续 attach 的 active turn。

当前锁定的官方 `openai` JavaScript SDK 已直接暴露 streaming retrieve 与 `starting_after`。runtime 仍保留独立 SSE parser，用于协议测试和 SDK/REST 能力发生短期错位时的薄 fallback，不建立第二套 provider abstraction。

## 9. 开发阶段

### Phase 1：协议内核

状态：已实现并通过离线测试。

- workspace 与包骨架；
- normalized event 类型；
- SSE 解析和 reducer；
- JSONL journal 与游标元数据；
- 全套合成事件测试。

### Phase 2：真实长任务

状态：foreground fallback 的 live smoke 已通过；background attach/resume/cancel 仍等待支持该能力的端点验证。

- 创建 `background + stream` 任务；
- attach、resume、cancel；
- Astra `max + summary:auto`；
- hosted web search；
- 最小 CLI 展示。
- 非官方端点 foreground fallback 与实际模式 journal。

### Phase 3：可靠性验证

- 强制断开连接后恢复；
- 进程退出并重启后恢复；
- 重复事件、乱序防御、无 terminal event；
- 30 分钟真实任务验收与成本记录。

### Phase 4：产品 UI

状态：Web initial slice complete；后续以实际使用反馈驱动。

- 已增加一个只绑定本地地址的原生 Web 壳，作为 protocol consumer；
- UI 只能消费 protocol，不得重新实现 Responses 状态机；
- 已支持在 user message 下重试/重新生成或原位编辑后重试，并在同一 session 内切换 sibling turn 版本；
- 已支持从完成的历史 turn 显式 fork；每个 fork 具有独立 session ID，并记录 session 级来源；
- 视觉、Markdown、会话列表、设置编辑和多用户部署暂不预设，避免在真实交互反馈前过度设计。

## 10. 验收标准

第一版完成必须同时满足：

- Astra max 请求参数可从日志验证；
- reasoning summary 在生成时可见；
- hosted tool 状态与来源可见；
- commentary 与最终答案不会互相覆盖；
- 服务 owner 丢失且 background response 已持久化 `response_id` 时可显式从游标恢复；streaming error 或无终态断流后的 turn 必须保持 `failed`，不可再次 attach；
- 恢复后文本和工具事件无重复、无缺失；
- 可取消 queued 或 in-progress 任务；
- Web 与 CLI 都能显式停止当前生成；停止失败的远端 cancel 也会将本地 turn 收敛为 `failed`，并保留 cancel error；
- `store: false` 可从本地原生 item history 构造第二轮请求，且不包含 `previous_response_id`；
- 30 分钟任务完成后仍能恢复并读取最终结果；
- 默认运行不读取本地仓库、不执行本地命令、不创建子代理；
- developer prompt 可见且保持短小。

## 11. 主要风险

- API 事件类型会继续演进：保留原始 JSONL，未知事件不得导致运行失败；
- background stream 首 token 延迟高于同步流：UI 应显示 queued/in-progress，而不是假死；
- `store: false` background Response 仍有短时服务端暂存；约 10 分钟窗口与 30 分钟任务的实际恢复行为必须通过 live disconnect 测试确认，当前不得宣称已满足长期耐久性；
- 长任务成本高：运行前展示模型、effort、工具和成本风险，运行中记录 usage；
- SDK 与 REST 新能力可能不同步：transport 封装必须薄，避免依赖未公开内部实现。
- 非官方 `OPENAI_BASE_URL` 可能只兼容基础生成而不支持 background stream、`starting_after` 或 cancel；必须按能力逐项烟测，不能因一次普通请求成功就判定兼容。
- Foreground fallback 牺牲运行中断线恢复和跨进程取消，只用于扩大兼容性，不能用于宣称已经满足 30 分钟耐久性验收。
- 过密的行为约束可能把开放式交流重新解释成 agent 任务：`complete the task`、`answer directly`、`final answer` 等收束语义可能提高 premature closure 和“working as agent”轨迹的概率，削弱松弛的连续长回答。API 不暴露 logits，因此这目前是待验证的机制假设，不是已证实的因果结论。
- Prompt 实验不能只看输出字符数：需要同时记录 reasoning token、输出结构、论证推进、结论出现位置和盲评的语境适配度，避免把无效冗长误判为网页端风格。

### 2026-09-28：当前端点实测结论

范围仅限 `https://www.micuapi.ai/v1`，不作为官方模型能力排名。

- **Astra 续轮兼容性未通过**：本地完整 native history 重放已核对；请求 `max` 时，原第二轮及两次原样复跑均报告 `xhigh`，随后同一请求哈希在字段矩阵的创建事件又报告 `max`。尚未找到可靠触发条件；该矩阵没有保留终态正文，`max_output_tokens:1024` 的完整质量复跑在 `max` 创建后发生 `upstream_error`。未取得可复核的该续轮 `max` 正文，不能证明 effort 偏移或搜索正文缺失导致质量下降。
- **Sol 已有可用的研究续轮样本**：`c830ffa5-ad4b-4363-8123-544a2c22215d` 首轮为 `gpt-6-sol/max`；完整重放其 41 个历史 item、采用正常 continuation cue 的独立接续实验一次完成，创建与终态均为 `max/all_turns`，返回 22 段可见摘要、3,072 字符正文。文本审阅认为它能接续前文、纠正概括并讨论规则基线，但最小任务仍偏简单；这支持继续使用 Sol，不证明普遍胜过 Astra 或长期稳定性。
- **工作选择**：当前端点的研究讨论优先使用 `gpt-6-sol/max`，停止本轮 Astra 字段试探。代码默认模型和既有架构边界未在本轮更改。
- **通用限制**：实测请求 `background:true` 而响应报告 `background:false`；矩阵的 cancel 调用均返回 404。后台恢复、取消与 30 分钟耐久性仍未验证，不能因回答完成就宣称端点完整兼容。

本地证据（不入 Git）：[Astra 原样复跑](../outputs/second-turn-effort-probe-2026-09-28T05-54-01-397Z.json)、[字段矩阵](../outputs/second-turn-field-matrix-2026-09-28T06-12-19-092Z.json)、[质量复跑](../outputs/second-turn-max-quality-2026-09-28T06-33-08-336Z.json)、[Sol 调用记录](../outputs/sol-grounding-followup-2026-09-28T08-24-18-509Z.json)与[回答原文](../outputs/sol-grounding-followup-2026-09-28T08-24-18-509Z.md)。本轮临时 API 探针脚本已删除，报告与正式会话保留。

## 12. 官方依据

- Background mode: <https://developers.openai.com/api/docs/guides/background>
- Reasoning models and summaries: <https://developers.openai.com/api/docs/guides/reasoning>
- Conversation state: <https://developers.openai.com/api/docs/guides/conversation-state>
- Streaming Responses: <https://developers.openai.com/api/docs/guides/streaming-responses>
- Prompting: <https://developers.openai.com/api/docs/guides/prompting>
- Reasoning best practices: <https://developers.openai.com/api/docs/guides/reasoning-best-practices>
- GPT-6 Astra: <https://developers.openai.com/api/docs/models/gpt-6-astra>


### 2026-10-29：内部数据契约与测试清理

校验集中在环境配置、HTTP/CLI、provider stream 和持久化 journal 等外部入口。会话 provider/API/model 在读取 journal 时核对一次；注册器、工厂和 application 信任已解析的绑定，移除逐层复核、附加的元数据读取及只转发调用的 façade。工厂直接返回内部后端实现，SDK 依赖仍是私有字段；readonly 类型代替运行时逐层冻结和防御性复制。

原生推理参数由 config 校验一次，request/transport 只映射参数。OpenAI reducer 校验 provider 游标后直接把解释出的 checkpoint 交给 storage，不再经第二个解释器复核。响应身份、游标、重复事件及终态数据由各自 reducer 统一处理；storage 只保留锁内 active turn 归属和开始/归档的并发状态判断，不再重复校验这些 provider 结果。两家统一使用 protocol 的 `buildNativeHistory`，保留分支选择、未完成输出隔离和已提交输出要求。

移除旧字段检测、旧目录迁移用例、对象冻结/任意参数注入用例及重复的配置回读证明。保留用户可观察的配置选择与凭据隔离、原生协议/历史、断流、取消、引用、分支及持久化恢复测试。协议输入校验和磁盘损坏检测不作为“冗余内部校验”删除。

### 2026-10-29：三条数据链路至多校验一次

这是一项按实际执行次数验收的约束，不以“集中到一个函数但反复调用”代替。

| 数据链路 | 唯一校验入口 | 下游行为 |
| --- | --- | --- |
| 环境配置 → backend → SDK | `loadConfig` 统一解析配置并计算密钥可用状态 | 首次启用对应 provider 时消费已计算的状态，缺失错误此时才报告，不复核 key；注册器缓存已就绪配置，不同 model 共用；工厂、request 和 transport 只映射类型化字段 |
| session 文件 → client 请求 | `parseJournal` 在 `SessionStore` 首次加载该 session 时执行一次 | 同时校验 journal 封套、绑定与记录引用；后续使用可信快照，`RunBackend.start/attach/cancel` 接收 `RunSession`，不再自行读取文件 |
| client 事件/取消结果 → session 文件 | OpenAI reducer / `acceptCancellation`，Gemini assembler | 去重、身份和协议检查在此完成；storage 直接写入 raw event、checkpoint 和原生 output，不重新解析、过滤或校验结果 |

`SessionStore` 在独占数据目录租约期间持有已加载的 session。自行创建和追加的类型化记录不重新送入 parser；journal fsync 后更新内存快照，再写 metadata。历史快照通过追加新数组保持稳定，后续读取不重放整个文件。`metadata.json` 是可修复投影，不能覆盖 journal 的创建时间或绑定。进程重启或重新创建 store 是新的磁盘入口，需要重新校验一次；运行期间不支持其他进程或手工修改 journal 后自动热加载。

OpenAI 历史恢复使用不校验的事件投影；Gemini 的部分回答直接从已接收事件投影，不再调用 assembler。启动、分支选择、已提交输出隔离及锁内 turn 归属仍是业务/并发规则，不在后续层重复进行数据结构校验。无格式标记但已有 session 的目录直接拒绝，不再为探测版本提前遍历并解析所有 journal。

长期回归用例统计实际调用次数：配置校验/加载一次、每家密钥状态消费一次；重复读取及流式写入中 journal parser 一次；两家每个原始事件只进入一次 provider 校验，展示投影不会增加次数。

### 2026-10-29：Gemini 按需运行代码

`GEMINI_CODE_EXECUTION`（默认 false）在配置入口解析一次，通过 Gemini 工厂绑定到 `tools: [{type:"code_execution"}]`，可与 `google_search` 同时开启。模型决定是否需要运行脚本；执行环境和“运行结果反馈给模型”的循环由 Google 提供，应用不增加本地执行器、agent 或客户端工具回传循环。

原生 `code_execution_call` 保存 id、arguments.language/code 与签名，`code_execution_result` 保存 call_id、result、is_error 与签名。它们与搜索共用工具字段更新、终态快照覆盖和完整 native history 重放机制。签名不拼接；代码和结果不当作 assistant 正文发布。工具 `is_error` 只映射为该工具失败，允许模型随后修正脚本，整个 interaction 的终态保持独立。配置、session 和流结果沿用单次校验边界。

CLI/Web 直接展示现有工具进度。离线测试覆盖失败后修正、原生结果与签名持久化、重复事件、终态快照和下一进程请求；`GEMINI_LIVE_TEST=1 pnpm smoke:gemini --code-execution` 在临时目录验证真实代码调用、计算结果和第二轮完整历史重放，默认不调用 API。

本日官方 Argon 真实两轮验收通过：1 次代码 call/result，SHA-256 输出匹配，第二轮复述结果正确，3 个带签名 step 完整保留且原生历史重放核对通过。证据位于本地临时目录 `chatter-gemini-live-d7uDVx`，不入 Git；此次没有触发搜索。类型检查、全量构建和 154 项离线测试通过，包括经真实 SDK 到本地模拟端点的 CLI/Web 工具接线。

### 2026-10-29：延长 Gemini 静默等待

Argon 可能长时间不发送事件，Gemini 的默认空闲超时从 5 分钟改为 30 分钟（`GEMINI_IDLE_TIMEOUT_MS=1800000`）；配置入口、transport 与请求快照共用同一默认常量。每收到事件重新开始计时，不给持续输出的会话设置总时长上限。保留用户主动停止和自定义 1–3,600,000 毫秒范围。以虚拟时钟验证首次响应和相邻事件分别等待 6 分钟时仍成功，不将此测试称为真实长任务耐久性验证。

为排查持续输出但约 600 秒断流的情况，Gemini create 请求通过官方 SDK 的请求选项发送 `X-Server-Timeout: 1800`，向服务端请求 30 分钟等待窗口。该提示独立于本地空闲超时；Google 是否在 Interactions 上遵守它仍待实测。使用真实 SDK 到本地 HTTP 端点验证实际请求头，无新增错误识别或后台执行逻辑。

### 2026-11-26：Storage v3、可逆上下文折叠与三层解耦清理

- **Storage Schema v3 与零常驻内存**：数据目录采用真追加式 `turns.jsonl`（每轮封账仅落盘一条含完整原生步骤/密文签名的 `turn.committed`，附带旁路 `session.titled` 与 `turn.digest`，剔除原始 SSE 增量噪音）、里程碑刷盘并在封账后删除的临时 `inflight.json`，以及基于 `node:sqlite`（WAL + `busy_timeout = 5000` + FTS5 `trigram`）的可丢弃重建投影库 `index.sqlite`。`SessionStore` 与 `SnapshotStore` 在空闲期保持零 V8 堆常驻；存储层按职责拆分为 `fs-atomic.ts`、`metadata.ts`、`index-db.ts` 与 `session-store.ts`。
- **单调可逆的跨轮轨迹折叠（Context Folding）**：保持 Turn 1 与 Turn 2+ 的系统指令字节级恒定并绑定确定性会话 `prompt_cache_key`。当历史序列化体积触达 `MAS_CHAT_FOLD_TRIGGER_CHARS`（默认 `180000`）时，仅折叠冷区中间轨迹（加密推理签名、思考摘要与原始工具输出），原文无损保留每轮用户输入与最终回答，并在后台异步预热仅对将冷化重轮运行的事实索引摘要（`turn.digest`），通过 `SessionStore.setTurnDigest` 的冷水位线锁保证已入冷轮次前缀不可变。详见 [context-folding-design.md](./context-folding-design.md) 与 [context-management-report.md](./context-management-report.md)。
- **三层严格解耦与声明式工具规约**：移除 `runtime-*` 的展示投影层与 `@mas-chat/protocol` 中的硬编码文学阅读器兜底提示词（提示词唯一真源收敛至 `prompts/` 与 `@mas-chat/config`）。建立 `Native Storage (turns.jsonl) → Canonical TurnAnatomy (@mas-chat/protocol) → Presentation (apps/web)` 单向边界，并提供免 SQL 的结构化检索与上下文解剖接口（`mas-chat sessions / search / inspect`）。工具脱敏遥测、机械存根与前端展示统一收敛至声明式注册表 `PROTOCOL_TOOL_SPECS`（`packages/protocol/src/tool-specs.ts`）与 `WEB_TOOL_RENDERERS`（`apps/web/src/process-format.ts`）；`apps/cli` 清理历史实验脚本，所有在线烟测经 `@mas-chat/backends` 路由，彻底解除对 `@mas-chat/runtime-*` 的直接依赖。
- **2026-11-26 官方 Gemini 在线计费验收（`--context-folding --disconnect-once`）**：经官方 `generativelanguage.googleapis.com`（`gemini-4-carbon/high` + `gemini-4-hydrogen`）跑通 4 轮共 7 次 Interactions 请求与 7 个带签名 Step：验证了首轮本地 `baka_tsuki` 多步续跑、中途断线后从里程碑 `inflight.json` 接回任务、封账删除 `inflight.json`、`gemini-4-hydrogen` 自动标题（`session.titled`）与客观差量札记（`turn.digest`，458 字符）、第 4 轮冷热混合前缀重放（冷轮剥离 `thought`/工具并节省 14,238 字符，热轮保留 2 个带签名 Step）、已入冷轮次的 `setTurnDigest` 水位线不可变锁，以及 `index.sqlite` FTS5 `trigram` 检索与 `inspectContext` 账目核对。实测同时暴露并修复了推理型旁路模型内部 `thought` token 计入 `max_output_tokens` 导致的句末截断问题（`title`/`digest` 旁路上限分别上调至 `1024`/`4096`）。本地临时证据目录 `chatter-gemini-live-PNpWwo`（不入 Git）。
- **统一槽位计费账本与 `105k+` Tokens 长上下文 A/B 实测（`--long-context-billing`）**：在 `@mas-chat/protocol` 定义跨后端算术口径一致的 `TokenUsage`（消除 OpenAI `output_tokens` 内含 `reasoning_tokens` 与 Gemini `total_output_tokens` 不含 `total_thought_tokens` 的口径冲突）并删除无消费方的 `TerminalNormalizedEvent.usage`；由 `SessionStore` 在 `inflight.json` 按 `interactionIndex` 槽位幂等记录子请求账单，在唯一封账出口 `#sealTurn` 自动汇总为 `TurnCommittedRecord.usage`（涵盖正常完成、工具轮上限、本地停止与异常失败，同时剥离 `response` 中冗余的 `output`/`steps`），旁路账单原位记入 `session.titled` 与 `turn.digest`，并在 `inspectSessionContext` 汇总 `branch + abandoned + sidecars = sessionTotal`。经官方端点完成同题 5 轮 `105k+` tokens 对照实测（对照组 `chatter-gemini-live-kozteu` 未折叠峰值 `105,904` input tokens、跨轮隐式缓存命中率 **96.3%~97.8%**；实验组 `chatter-gemini-live-bgeuxA` 峰值 `103,813` input tokens，第 4 轮触发折叠换挡压降至 **`33,211` tokens（-68.0%）** 且热区工作集锚点与冷区归档行号 `1048` 均无损召回，第 5 轮即在新冷热前缀上重新锁住 **`31,162 / 33,561`（92.9%）** 隐式前缀缓存，3 次 `gemini-4-hydrogen` 旁路共耗 `13,688` tokens 仅占全会话 `2.8%`）。

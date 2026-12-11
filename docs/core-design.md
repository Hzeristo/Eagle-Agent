# 核心领域模型与执行语义设计

状态：演进设计稿（**§1 已拍板定稿**；§§2–5 待逐项敲定后落盘，未敲定前不得作为编码依据）  
上游需求基线：[product-boundary.md](./product-boundary.md) · 实测性能基线：[macOS APFS](./sqlite-timescale-benchmark-macos.md) / [Windows NTFS](./sqlite-timescale-benchmark-windows.md)

> **文档定位**：本文件不是宏观愿景宣言，也不承载抽象编码教条；仅记录经逐项推演拍板的**具体领域对象边界、指针关系、生命周期起止点与操作语义决策**，作为后续确定模块接口与数据结构的设计真源。

---

## 1. 五个核心概念的精准边界（`Thread` · `Context` · `Turn` · `Attempt` · `Step`）

### 1.1 `Thread`：持续委托与会话主体

`Thread` 是系统中的委托与会话归属主体（在用户视角下即一条独立的对话 Session；在多智能体委托下即一条独立的子委托会话或系统后台会话）。`Thread` 与 `Context` **不是 `1:1` 关系**。

- **创建即封死的不可变 Metadata**（创建后终生只读；若需改变模型或隔离上限，只能分叉新建 `Thread`）：
  - `threadId`：不透明 UUID；
  - `createdAt`：创建时间；
  - **归属与来源**：根会话所属的 `botId`；子委托会话的 `parentThreadId`、派生来源坐标与初始委托目标 `objective`；
  - **模型协议绑定（`binding: provider + api + model`）**：因双端原生加密推理块与步骤签名无法跨协议或跨模型混发，单条 `Thread` 的模型绑定终生不变（`Bot` 默认模型升级仅作用于新开 `Thread`）；
  - **静态能力上限（Static Capability Facet）**：该会话允许挂载的工具/记忆/子委托能力上限（如隔离子会话禁止挂载个人偏好记忆），运行期不可动态提权。
- **运行期可变属性**：
  - `title` 及标题元信息（未命名 / 自动生成 / 用户手改锁定）；
  - `lifecycle`（如活跃 `active` / 已归档 `archived` 等主体级生命周期状态）。
- **明确剥离的伪属性（核心减法）**：
  1. **`Thread` 绝不持有 `currentAttemptId` / `headTurnId` 等“当前进度或当前视图指针”**：提交新回合时由调用方显式指定所接续的历史父节点（形如 `submit(threadId, parentAttemptId | null, input)`）；前端 UI 自行维护用户当前浏览哪条历史路径与活跃计算，不与 `Thread` 服务端控制面耦合（单纯在服务端拨动头指针的 `Rewind` 状态变更动作随之消解）。
  2. **`Thread` 绝不持有活跃计算的局部运行进度**：诸如当前跑到第几步、正在等待哪个网络或工具通道、流式吐出了多少字符等局部信息，100% 归正在运行的那次计算自身所有，不提升为 `Thread` 的字段或持久化列。

---

### 1.2 `Context`：单次推理的受控可见信息全集（Recipe 的瞬时产物）

- **精准定义**：`Context` 是某一次模型推理在**字面意义上允许看到并实际输入的受控信息全集**。
- **与 `Thread` 解耦**：
  - 一条 `Thread` 在多轮推进、换帧、编辑分叉与重试过程中，会先后对应多份不同的 `Context`；
  - 无会话归属的单步推理（如后台自动起标题、沙盒内的无状态 `llm_map` 批处理）同样拥有各自的 `Context`，但完全没有 `Thread`。
- **生命周期定位**：
  - 在发起模型调用（或执行上下文检视）时，内存里可以构造专门的值对象来表达这份 `Context`，但它在生命周期上**只是 `ContextRecipe` 领域函数的按需瞬时产物（用完即弃），绝不是常驻内存或数据库持续同步维护的存活实体**。
  - 系统不为“完整的 Recipe”强行指定单一持久化所有者：`ContextRecipe` 是消费多源权威事实（历史链上的 `Attempt` 记录、系统与习惯提示词、共享 `MEMORY.md` / `BOARD.md` 等）的纯领域组装函数；每条 `Attempt` 结算记录仅按需保存少量用于稳定复现与维持前缀缓存的构建事实锚点（具体绑定规则见 §4）。
- **引用可见性的历史链隔离**：
  - 在单条受限 `Thread`（如隔离 Subagent）内部，动态授予或运行期新产出的可读引用集合（`authorizedRefs`）**严格挂在 `Attempt` 历史链条上**，不作为 `Thread` 全局可变大袋子——回退或切换到不包含某次授权的另一历史链时，该引用即不可见。
  - 跨多条 Session 的全局回顾检视属于上层 `Bot` 级工具职责，不突破单条受限 `Thread` 的历史链隔离。

---

### 1.3 `Turn` 与 `Attempt`：无 `Branch` 实体的不可变对话 DAG

所有 `Turn` 与 `Attempt` 均采用**不透明 UUID**（`turnId`、`attemptId`）标识身份，不使用顺序整数编号，也不使用内容寻址哈希。

```mermaid
flowchart TD
  A0["Attempt a_101 (status: completed)\n隶属 Turn t_01 (初始提问 Q1)"]

  subgraph SiblingTurns["在 a_101 之后继续提问，或对后继提问做 Edit (产生 Sibling Turn)"]
    T2["Turn t_02 (parentAttemptId = a_101, 提问 Q2)"]
    T2_EDIT["Turn t_03 [Edit 重改提问] (parentAttemptId = a_101, 提问 Q2')"]
  end

  subgraph SiblingAttempts["对 Turn t_02 执行 Retry (同提问重跑，产生 Sibling Attempt)"]
    A2_1["Attempt a_201 (status: completed, 回答 R2_v1)"]
    A2_2["Attempt a_202 [Retry] (status: completed, 回答 R2_v2)"]
  end

  T4["Turn t_04 (parentAttemptId = a_201, 顺着 R2_v1 追问 Q3)\n注意：即便用户在 UI 把 t_02 切去查看 a_202，t_04 依然严格指向 a_201"]

  A0 --> T2
  A0 --> T2_EDIT
  T2 --> A2_1
  T2 --> A2_2
  A2_1 --> T4
```

1. **`Turn`（完整逻辑回合）**：
   - 代表在某个确定的前序基线（`parentAttemptId: AttemptId | null`）之上，对一次输入刺激（用户提问、父任务指令或后台唤醒输入）求取业务结论的一个逻辑回合。
2. **`Attempt`（具体执行过程周期 —— 执行体销毁 vs 结算记录留痕）**：
   - `Attempt` 是为完成所属 `Turn` 而实际发起的一次执行周期：
     - **运行期执行体即完即毁**：协程、局部资源 `Scope`、流归约缓冲与在途控制句柄在 `Attempt` 抵达终态时立即销毁归零；
     - **静态结算记录永久不可变**：`Attempt` 结束后留下一条带唯一 `attemptId` 的不可变结算记录，挂在所属 `turnId` 名下。
   - **父指针精确绑定 `AttemptId`**：
     - 下游新 `Turn` 的父节点直接指向具体的 **`parentAttemptId`**（对应当时已接纳的 `Context` 终点），而非指向 `turnId`。
     - **准入约束**：唯有成功完结并被采纳（`completed`）的 `Attempt` 允许作为下游新 `Turn` 的 `parentAttemptId`；失败（`failed`）或中止（`cancelled`）的 `Attempt` 仅保留终态结算记录用于计费入账、错误诊断和触发 `Retry`，不能向下生长新 `Turn`。
3. **`Edit` 与 `Retry` 的正交语义（无需 `Branch` 实体，不回滚外部副作用）**：
   - **`Edit`（修改提问重发）**：在与原 `Turn` 相同的 `parentAttemptId` 下创建一条新的 **sibling `Turn`**（并启动其首个 `Attempt`）；
   - **`Retry`（原提问重跑）**：在**同一个 `Turn`** 下创建一条新的 **sibling `Attempt`**；
   - **历史绝对不可变**：无需引入任何 `Branch` 实体，用户在界面切换查看 `1/2 <-> 2/2` 回答绝不会改变既有下游 `Turn` 的 `parentAttemptId` 指向；同时，`Edit` 与 `Retry` 只开辟新的认知推演分支，**绝不自动撤销或抹除旧分支在现实世界中已经产生的外部副作用**（如已写出的白板变更、已记录的便签或已派出的外部动作）。
4. **轮中干预归属与 Gear 1 退役**：
   - **`Steer` 严格私有于单个 `Attempt`**：在某个 `Attempt` 运行中途插入的 `Steer` 引导语，仅记录在该 `Attempt` 自身的步进轨迹内，不篡改所属 `Turn` 的初始提问；对该 `Turn` 点 `Retry` 生成的新 sibling `Attempt` 不会继承前一次 `Attempt` 中途的 `Steer`。
   - **Gear 1（零字撤回合并输入 / `coalesce`）正式退役**：彻底移除首步零字竞态撤回与轮内偷换 ID 机制；对运行中 `Attempt` 的中途控制仅保留清晰的三种操作：**`Steer`（步间追加引导）**、**`Preempt`（掐断当前 `Step` 保前序成果继续）**、**`Abort`（终止当前 `Attempt`）**。

---

### 1.4 `Step`：`Attempt` 内部的动态异构原子计算单元

- **精准定义**：`Step` 是单个 `Attempt` 执行期间动态产生的**异构原子计算单元**。
- **边界唯一判准（由控制与结果接纳决定，与底层协议/传输解耦）**：
  一个计算片段是否构成独立的 `Step`，**仅取决于它是否构成一次独立的「执行控制边界（可被单独抢占/限时/回收资源）」与「结果接纳边界（作为一个整体向当前 `Attempt` 交付一份不可分割的阶段结果）」**，绝不由固定工作流模具或底层网络包结构机械决定：
  1. 单帧 SSE delta、内部流式 CoT 片段、乃至底层多次 HTTP 请求（例如单步内首包前退避重试、或流断网按游标自动重连的多次请求）都只是同一 `Step` 的内部实现细节，不拆成多个 `Step`；
  2. 一次长耗时计算（如 PTC 沙盒执行）也不必然固死为同一种同步阻塞形态，其步边界取决于具体的执行控制与结果接纳方式；
  3. **内部子调用彻底隐藏**：在某个工具或沙盒 `Step` 内部发起的自调用/子调用（例如 PTC 脚本在沙盒内调用的 20 次只读宿主查询与并发 `llm_map`），完全属于该 `Step` 私有的内部计算过程，**绝不提升为外层 `Attempt` 的 `Step`，其原始中间载荷也不进入外层 `Context`**。

---

## 物理速度基线：快慢引擎的六个数量级时间尺度差（SQLite WAL 实测约束）

在展开 §§2–5 的控制流、工具沙盒、上下文组装与持久化设计之前，必须先将系统建立在客观物理耗时尺度之上（完整双平台压测数据与复测脚本见 [sqlite-timescale-benchmark-macos.md](./sqlite-timescale-benchmark-macos.md) 与 [sqlite-timescale-benchmark-windows.md](./sqlite-timescale-benchmark-windows.md)）：

### A. 实测时间尺度对照（`~95 MiB` / 3,000 轮存量库，`node:sqlite` `DatabaseSync` WAL，macOS APFS & Windows 11 NTFS 双平台复核）

- **外部慢引擎（异步 I/O 域）**：单次大模型流式推理或沙盒计算耗时 **`1,000 ~ 60,000 ms`**；流式 token 到达间隔约 **`15 ~ 40 ms`**。
- **本地快引擎（同步 SQLite 事务域）**：
  - 点查 + 条件更新事务（`BEGIN IMMEDIATE` → `SELECT` → `UPDATE` → `COMMIT`）：**`p50 ≈ 0.010 ~ 0.014 ms`（`10 ~ 14 µs`）**，`p99 ≈ 0.022 ~ 0.033 ms`；
  - 单步 `24~32 KB` 状态快照写入（含连续写入自动穿越 WAL Checkpoint）：**`p50 ≈ 0.029 ~ 0.048 ms`（`29 ~ 48 µs`）**，`p95 ≈ 0.048 ~ 0.062 ms`，触碰 WAL Checkpoint 时的 `p99 ≈ 0.073 ~ 2.11 ms`；
  - 完整结轮多表事务（`32 KB` 记录 + `10 KB` 中英 `FTS5 trigram` 索引 + `10` 条引用边）：**`p50 ≈ 0.19 ~ 0.37 ms`**；
  - 递归 CTE 一次拉取 30 轮完整 DAG 祖先链并完成 `~720 KB` `JSON.parse`：**`p50 ≈ 1.38 ~ 2.65 ms`**；
  - 每秒数百次读写事务压力下，对 Node.js 事件循环 60Hz 定时器的附加抖动为 **`0 ms`**（Windows IOCP 回环流推送唤醒稳定在 **`p50 ≈ 0.021 ms`**）。
  - 对照项：基于临时文件 `write + fh.sync + rename` 的 `inflight.json` 原子写每次耗时 **`0.80 ~ 32.8 ms`**（且在 Windows NTFS 上即便换用顶级 PCIe 5.0 独立 NVMe 且不调 `fsync`，仅新建 `.tmp` + `rename` 目录项与过滤驱动开销仍达 **`0.61 ~ 0.83 ms`**），比 SQLite WAL 慢 **29～300 倍**。

### B. 由时间尺度差直接成立的四项结构减法

依托“单写者守护进程（单线程 JS 事件循环）+ 十微秒级无 `await` 同步 SQLite 事务（天然不可打断、不可交错重入、异常自动回滚）”这一组合：
1. **零内存业务状态影子缓存**：`SQLite` 在慢引擎面前本身就是微秒级内存；不在 V8 堆内常驻维护会话/轮次/挂起门/收件箱的镜像 `Map` 及配套双写同步逻辑。
2. **零本地状态异步互斥锁**：所有本地状态读取、前置条件校验与写入在同一个几十微秒的同步事务闭包内一步完成，物理消除检查与写入之间的异步交错窗口（TOCTOU），无需为状态表加 `Semaphore` 或文件引用计数锁。
3. **淘汰 `inflight.json` 高频小文件原子重命名**：`Attempt` 启动、拿到远端任务游标、`Step` 阶段推进、`Steer` 写入与挂起门落定直接通过同步短事务落表，无需维护“脏标记 + 里程碑刷盘临时文件”。
4. **待消费信号与 `Steer` 直接落表**：跨异步边界的 `Steer`、子会话回执与唤醒信号直接 `INSERT` 落表，消费方在 `Step` 边界同一同步事务内原子取走，既消灭易失内存队列又天然具备崩溃恢复能力。

### C. 时间尺度优势无法消除的四条真实异步边界（§§2–5 必须正视的真问题）

微秒级事务只能让**每个状态跃迁点**变成瞬时原子操作，但两次事务之间依然夹着耗时数十秒的外部慢计算，以下四类时序问题不会因数据库够快而自动消失：
1. **慢计算的过期结果写回（Stale Writeback）**：在途模型流或工具跑了 10 秒回来写库时，所属 `Attempt` 可能已被抢占推进到下一步或已被中止——写回事务首行必须按 `(attemptId, activeStepId, status)` 做乐观校验，失配即丢弃业务推进（仅按唯一键幂等补记已发生的账单消耗）。
2. **进程内免轮询唤醒与防漏唤醒（Level-Triggered Doorbell）**：
   - 高频流式 token delta 与瞬态等待指示仅走内存旁路广播，**绝不写入 SQLite**；
   - 业务状态与异步信号变更严守 **“先同步 `COMMIT` SQLite → 紧接着敲无状态内存门铃（Poke）”**；任何等待方严守 **“先订阅门铃 → 立即查一次 SQLite → 未满足再等门铃 → 门铃响后回查 SQLite”** 的水平触发协议，从根源上免疫通知乱序与漏唤醒（Lost Wakeup）。
3. **在途物理资源的即时掐断**：修改数据库状态不会自动终止正在消耗 CPU 的沙盒子进程或正在计费的云端流；内存中唯一必须维护的运行时表是不含任何业务数据的**纯物理中断句柄表**（`AttemptId -> 关闭对应 Scope 的中断函数`），遵循“先同步写库封口状态，再异步触发物理资源回收”。
4. **跨介质外部副作用的一致性**：云端 API 扣费请求、需保留为纯文本的受管 Markdown/产物文件以及外部宿主机动作无法随 SQLite `ROLLBACK` 回滚，必须由 §5 专门界定意图登记与幂等对账规则。

---

## 2. 会话控制面、委托生命周期与异步信号交付（阶段草稿已出，待与 §§3–5 统筹收编）

> 阶段推演草稿见 [`draft-core-design-section-2.md`](./draft-core-design-section-2.md)（待 §§3–5 敲定校验无冲突后正式收编定稿）。本节严格收敛于**纯控制流、并发槽位与跨会话委托/信号交付**，不越界规定具体工具清单或底层沙盒实现：
- [ ] **2.0 控制权总纲**：单驾驶者铁律（Root `Thread` 归人类、`Subagent` 归父 `Thread`、定时跟进与外部推送在 `Bot` 下新建独立未读汇报 `Thread`）与 `L0–L3` 四级森严中断/信号优先级。
- [ ] **2.1 控制寻址、单 `Thread` 并发边界与 `Scope` 析构屏障**：带状态锚点的 CAS 寻址（`attemptId` + `activeStepId / gateId`）；消灭长时冷挂起，单 `Thread` 同一时刻严格至多 `1` 个 `running` `Attempt`；双层物理中断句柄表（`AttemptScope` / `StepScope`）与异步资源清理屏障契约。
- [ ] **2.2 跨主体委托（`Subagent`）同构状态机与级联结案**：动作同构与编译期权限剔除；中途交卷与向父请示统一正常结轮（零特殊冷挂起态）；绑定 `(originThreadId, originAttemptId)` 的“严格省钱派”级联结案（含同会话上游切分支止损）与跨会话分家边界。
- [ ] **2.3 无服务端头指针下的异步结果交付**：不依赖前端浏览游标、不在服务端擅自抢槽开 `Turn`；基于 `thread_signals` 与 `Attempt.adoptedSignalIds` 的纯 DAG 祖先链差集 `PendingSignals(p)` 模型。
- [ ] **2.4 通用有界 `Gate` 状态机契约与旁路减法**：彻底废除内核带外 `Outbox` 执行器（100% 工具执行留在 `Attempt → Step` 内）；定死 `Step` 内短 TTL `Gate` 的挂起、唤醒、拒绝附言同轮重拟与超时合法收尾状态机（具体哪些工具动作与污点触发 `Gate` 归 §3）；唯一保留无 `Thread` 归属的条件更新旁路 `AutoTitle`。

---

## 3. 工具调用架构：受管工具表面、真 PTC 沙盒与 Auto 权限模型（待专项调研与讨论）

- [ ] **3.1 全量工具清单与能力切面**：Root `Thread` 与隔离 `Subagent` 各自挂载的完整顶层工具列表（同步收口长期记忆与话题文件读写面，彻底替代旧 `memory/inbox/` 与胶水 CRUD 工具表）。
- [ ] **3.2 Runtime 顶层受管工具 vs 真 PTC 原生脚本沙盒分界线**：废除 `.pyi / .d.ts` RPC 桩编译（`tool-stub-compiler.ts`），划清“必须由宿主强类型受管的跨会话/出网/提交原语”与“挂载真实受管目录视图的原生脚本 PTC（含沙盒内无状态并发 `llm_map`）”的精确边界。
- [ ] **3.3 2026 Auto 权限底座、原生沙盒边界与污点升级门禁**：如何依托三平台（macOS / Linux / Windows）原生沙盒与受管目录视图，在不暴露裸宿主 Shell 的红线下实现日常计算与受管读写的零弹窗免审丝滑体验；`untrusted_external` 动态污点与越界动作在何种精确条件下升级触发 §2.4 的 `Approval Gate`（含记忆/指令修改强制 Diff 审批），以及 `StepScope` 下的沙盒进程树强杀回收机制。

---

## 4. `Context` 谱系、前缀缓存稳定与外部事实接纳（待讨论）

- [ ] **4.1 `ContextRecipe` 输入源与 `Attempt` 最小构建锚点**：承接 §2 的待消费信号与 §3 的固定顶层工具集，`Attempt` 结算记录上需保存哪几个最小构建事实（冻结指令与固定工具 Schema 前缀锚点、换帧边界、冷折叠单调水位 `foldedThroughAttemptId`、动态污点位与引用授权链 `authorizedRefs`）？
- [ ] **4.2 外部资产变更的入帧仪式与缓存保护**：热写入后的 `MEMORY.md` / `topics/*.md`、`BOARD.md` 更新、新启用 `skill` 以及未采纳/废弃分支留下的外部痕迹，在什么时候、经由渐进式按需读取还是换帧入前缀被接纳进 `Context`，而不击穿当帧前缀缓存或污染推理前提？
- [ ] **4.3 跨模型分叉与洁净室盲审的脱壳投影**：跨 `Bot` / 跨模型新建 `Thread` 分叉或派发无画像洁净室 `Subagent` 时，`Context` 如何剥离厂商私有加密推理块与签名做纯语义脱壳投影？

---

## 5. 单一事务真源、外部副作用边界与崩溃对账（待讨论）

- [ ] **5.1 单一 `state.sqlite` 真源与跨介质落盘顺序**：承接 §§1–4 穷举的全部状态表与外部写口（云端模型计费请求与流、先写盘后引用的不可变大块 `web-documents/` 与 `artifacts/`、受管 Markdown 热写、沙盒 `workspaces/<threadId>/`、已派生子会话、外部连接器不可逆动作），规定同步 SQLite 事务与外部 I/O 的严格先后顺序与幂等键。
- [ ] **5.2 守护进程崩溃重启的确定性收尸对账**：零执行栈反序列化恢复前提下，守护进程重启时如何一次性扫描收敛所有未决 `running` `Attempt` / 过期 `Gate` / 孤儿沙盒目录与残留进程，并幂等补记已发生的账单消耗。

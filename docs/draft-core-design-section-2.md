# 临时设计草稿：`core-design.md` §2（会话控制面、委托生命周期与异步信号交付）

> **草稿状态声明**：本文件为阶段性推演共识的**临时工作草稿**，尚未正式合入 [`core-design.md`](./core-design.md)。按重排后的五节结构，本节收敛于**纯控制流、并发槽位与跨会话委托/信号交付**；待后续 [`core-design.md`](./core-design.md) **§3（工具调用架构：受管工具表面、真 PTC 沙盒与 Auto 权限模型）** 及 **§§4–5** 统筹敲定无冲突后，再正式收编定稿。

---

## 2.0 控制权总纲：单驾驶者铁律与四级中断优先级

### A. 单驾驶者铁律（Single-Driver Invariant）

为杜绝“子代理、后台定时器、草稿箱、前端浏览游标同时往同一会话塞动作”导致控制权失焦，每条 `Thread` 在整个生命周期内**有且仅有一个上游驾驶者（Driver）拥有控制动作权**（仅驾驶者可对其发起 `Submit / Steer / Preempt / Abort / ResolveGate`）；任何下游或旁路组件对其**仅有只读信号上报权，绝无越级控制权**：

1. **根会话（Root `Thread`）**：唯一驾驶者为 **人类用户**（服务端绝不因后台事件在根 `Thread` 上擅自抢槽自动开新 `Turn`）。
2. **隔离子会话（`Subagent` `Thread`）**：唯一驾驶者为 **派生它的父 `Thread`**（人类在 UI 上仅保留只读轨迹检视与紧急断电拉闸权 `Abort`，禁止向隔离子会话自由插话或 `Steer` 以免污染无画像洁净室前提）。
3. **后台巡检与外部推送**：由 **内核调度器** 在无 `Thread` 轻量过滤通过后，于负责该事项的 `Bot` 名下**新建独立未读汇报 `Thread`** 驱动首轮分析，与人类既有交互 `Thread` 零控制耦合。

### B. 四级森严中断/信号优先级（拒绝扁平 FIFO 混排队列）

针对同一条 `Thread` 的运行期干预与异步回执按操作系统中断等级严格分层：

| 等级 | 动作 / 信号类别 | 合法发起方 | 介入边界与硬语义 |
| :---: | :--- | :--- | :--- |
| **`L0` 硬断电** | `Abort` / 生命周期级联结案 | 当前驾驶者 / 父生命周期 | **即时抢占，不留活口**：同步 SQLite 事务封死 `cancelled`，立即销毁整棵 `AttemptScope`（杀在途模型流、杀沙盒进程树、级联终止名下在途 `Subagent`），作废当轮未决低级信号。 |
| **`L1` 步级软抢占** | `Preempt` | **仅当前驾驶者** | **即时关闭当前 `StepScope`，保前序成果**：当前为模型流则直接丢弃未落定半截流；当前为并行工具批次则如实保留已完结工具结果并为未完成工具补齐 `{ ok: false, preempted: true }` 配对输出；待当前 `StepScope` 物理清理屏障完成后，带入新指令立即进入下一步。 |
| **`L2` 步间同步合流** | `Steer` / 当前步显式 `wait` 的 `Approval` 或 `Subagent` 回执 | 当前驾驶者 / 被显式等待的目标 | **不杀当前步，在当前 `Step` 刚落定的微秒边界必定优先合流**：于启动下一步模型调用前在同一同步事务内原子消费并注入上下文。 |
| **`L3` 轮间被动信号** | **未被当前轮显式 `wait`** 的脱钩 `Subagent` 完结回执等 | 下游子代理 | **最低优先级，严禁侵入正在运行的 `Attempt`**：不打断主模型当前多步推理，亦不破坏当轮前缀连续性；仅追加写入持久化谱系信号表 `thread_signals`，留待后续新 `Turn` 按祖先链差集接纳。 |

---

## 2.1 控制寻址、单 `Thread` 并发边界与 `StepScope` 析构屏障

1. **带状态锚点的 CAS 控制寻址**：
   - 所有运行期干预动作直接寻址具体 `attemptId`（`Preempt` 附带或校验 `activeStepId`，`ResolveGate` 显式绑定 `(attemptId, gateId)`）；
   - 在单写者同步 SQLite `BEGIN IMMEDIATE` 事务首行校验 `(attemptId, status, activeStepId/gateId)` 乐观锚点，失配立即无副作用拒绝，物理杜绝轮次/步骤切换瞬间的跨轮误投递。
2. **消灭长时冷挂起，单 `Thread` 严格至多 `1` 个非终态 `Attempt`**：
   - 系统中不存在跨小时/跨重启挂着不死的冷 `Attempt`（详见 §2.2 与 §2.4）；每条 `Attempt` 仅处于有界活跃运行态（`running`）或永久不可变终态（`completed | failed | cancelled`）；
   - 因此，同一条 `Thread` 在任意时刻严格限制**至多 `1` 个 `running` `Attempt`**，天然保证会话专属沙盒目录 `workspaces/<threadId>/` 独占访问与前缀缓存线性推进，无需任何冷挂起豁免补丁。
3. **双层物理中断句柄表与 `StepScope` 异步析构屏障**：
   - 内存中唯一允许存在的运行时表为不含业务状态的双层物理中断句柄表：`AttemptId -> AttemptScope`（供 `L0 Abort` 整轮回收）与 `StepId -> StepScope`（供 `L1 Preempt` 单步掐断）；
   - **物理清理屏障契约**：当 `Preempt` 或 `Abort` 触发 `StepScope` 关闭时，内核状态机**必须 `await` 该 `Step` 注册的物理资源清理函数彻底退出**（确保沙盒子进程树已被强杀收尸并释放 `workspaces/<threadId>/` 文件锁、内部在途子请求已中断收口，清理本身设硬超时兜底如 `SIGTERM → SIGKILL`），随后才允许结算该步并迈入下一步（具体三平台 OS 进程组 / Windows Job Object 机制归入 `core-design.md` §3）。

---

## 2.2 跨主体委托（`Subagent`）的同构状态机与「严格省钱派」级联结案

1. **动作同构与编译期权限剔除**：
   - `Subagent` 与根 `Thread` 共用完全同一套 `Thread / Turn / Attempt / Step` 引擎：父 `Thread` 派生子代理即对子 `Thread` 调第 1 次 `Submit`，补充追问即调后续 `Submit`（或 `Steer`），终止即调 `Abort`；
   - `Subagent` 在能力环境上**物理剔除个人偏好记忆、外部不可逆写权限及 `CapApprovalGate`**（绝不允许后台子代理越过父会话直接向人类弹出审批卡）。
2. **中途进度与请示归并（零特殊冷挂起态）**：
   - **只读进度同步**：走纯内存 `PubSub` 瞬态广播供界面状态展示，不写 `thread_signals`，不打断父会话；
   - **做完交卷 vs 遇阻向父请示**：在状态机上完全同构——子代理遇到权限外诉求或关键歧义时，直接**正常 `completed` 结掉自己当前这一轮 `Attempt`**（在结构化交付物中区分 `done` 与 `needs_clarification`），写入父 `Thread` 的 `thread_signals` 把控制权交还父驾驶者；父会话若决定解答续跑，直接向该子 `Thread` 提交第 2 个 `Turn`。
3. **归属绑定与「严格省钱派」级联结案规则**：
   - 每个 `Subagent` 创建时永久绑定唯一出生坐标 `(originThreadId, originAttemptId)`，绝不跨 `Attempt` 过继；
   - 满足以下**任一条件**时，名下所有仍在运行中的 `Subagent` **立即级联终止结案**（防止死分支或废弃分支在后台静默烧钱）：
     1. `originAttemptId` 自身未能 `completed`（发生 `Abort`、`failed` 或守护进程重启中断）；
     2. 父 `Thread` 被归档（`archived`）；
     3. **同会话上游切分支止损**：即使 `originAttemptId` 已 `completed` 并留下脱钩后台 `Subagent` 继续运行，一旦驾驶者在同一父 `Thread` 内启动了新的 `Attempt`，且该新 `Attempt` 的祖先链**不包含** `originAttemptId`（即用户在 `originAttemptId` 本身或更早节点触发了 `Retry / Edit` 另开新支），立即将该在途脱钩 `Subagent` 结案终止，并向 `originAttemptId` 写入一条 `cancelled_by_branch_switch` 终态回执留痕。
   - **跨会话分家边界（New-Thread Fork vs In-Thread Branch）**：
     - 同模型、同权限下的 `Edit / Retry / 历史节点追问` 均属于**同一条 `Thread`** 内的 DAG 分支；
     - 因切换模型/权限或用户显式“另开新会话并行跑”而创建的**新 `Thread`**，仅静态继承分叉点 `Attempt` 当刻**已结算固化**的历史结论，原 `Thread` 中仍在运行的 `Subagent` 及其后续信号 100% 留在原 `Thread`，绝不跨 `Thread` 藕断丝连。

---

## 2.3 无服务端头指针下的异步结果交付（纯 DAG 祖先差集模型）

1. **服务端绝不依赖前端浏览游标，亦绝不擅自抢槽开 `Turn`**：
   - `Thread` 无 `currentAttemptId / headTurnId`，UUID 无时间序，且服务端绝不读取前端页面当前停留在哪个分支的 UI 游标；
   - 脱钩 `Subagent` 在父 `Attempt` 结轮后完结时，仅向 `state.sqlite` 追加写入一条不可变信号记录 `thread_signals(signalId, threadId, originAttemptId, payload)` 并推送 `WorkspaceEvent` 通知前端，**绝不在服务端自动猜测父节点发起新 `Turn`**（彻底避免抢占用户正在输入框打字时的唯一活跃槽位）。
2. **分支隔离的纯函数待消费信号判定**：
   - 每条新 `Attempt` 接纳了哪些信号，直接记录在该 `Attempt` 自身的不可变结算记录上（`adoptedSignalIds`），不在 `thread_signals` 上设全局可变的 `consumed` 布尔列；
   - 对于同一 `Thread` 内任意候选父节点 $p$，其待接纳的谱系信号集合由纯 DAG 祖先链集合差集唯一确定：
     $$\text{PendingSignals}(p) = \{ s \mid s.\text{originAttemptId} \in \text{Ancestors}(p) \} \setminus \bigcup_{a \in \text{Ancestors}(p)} a.\text{adoptedSignalIds}$$
   - **推论**：
     - 若前端当前查看的分支叶节点 $p$ 满足 $s \in \text{PendingSignals}(p)$，输入框上方展示非阻塞就绪提示（用户可点“立即汇总”由前端显式发 `submit(threadId, parentAttemptId = p, ...)`，或直接在输入下一条提问时由后端 `ContextRecipe(p)` 自动合流并记入新 `Attempt.adoptedSignalIds`）；
     - 若用户切回 `originAttemptId` 之前的无关分支，因 $s.\text{originAttemptId} \notin \text{Ancestors}(p)$，信号天然隐身不串味；
     - 若用户在 `originAttemptId` **下游**分叉出 $p_1, p_2$ 两条线，在 $p_1$ 分支消费信号不会夺走 $p_2$ 分支对该成果的可见性。
3. **非 `Subagent` 类的后台持续跟进与外部推送落点**：
   - 跨时间持续跟进（`Follow-up`）与外部推送（`Inbound`）指派给 `Bot` 而非既有聊天 `Thread`；通过前置过滤确需汇报时，一律在所属 `Bot` 名下**创建一条带 `unread` 状态的新汇报 `Thread`**（必要时携带对源 `Attempt` 的只读引用坐标）。

---

## 2.4 `Step` 内有界 `Gate` 状态机契约与 2.5 内核旁路减法

1. **彻底废除内核带外 `Outbox` 执行器**：
   - 内核不设 `Outbox` 草稿表，亦不设任何脱离 `Attempt → Step` 的带外工具执行器；**系统中 100% 的工具调用与外部副作用仅能发生在 `Attempt` 的 `Step` 内部**（具体复杂载荷准备、受管文件导出与记忆读写工具归入 `core-design.md` §3）。
2. **`Step` 内短 TTL 有界 `Gate` 门禁状态机契约**：
   - **执行归属**：当 §3 定义的权限与污点策略判定某次工具动作需人工确认时，在 `state.sqlite` 登记绑定硬期限（`expiresAt = now + TTL`，如数分钟级）的 `Gate` 记录；`ResolveGate` 仅同步落盘人类决策并敲响门铃，**具体动作仍由原 `Attempt` 的 `Step` 协程醒来在自身作用域内执行**；
   - **批准 / 拒绝附言 / 超时定死收尾（满足双端原生 `function_call` 配对约束）**：
     - **批准**：`Step` 执行动作并产出正常 `function_call_output` 继续工具循环；
     - **拒绝（支持附带一句话修改反馈）**：`Step` 不执行外部动作，直接将 `{ ok: false, status: "rejected", feedback }` 作为 `function_call_output` 返回给当前活跃模型，模型可在同一 `Attempt` 下一步直接按反馈重拟重提；
     - **超时未决（TTL 到期）**：`Gate` 原子转为 `expired`，向当前 `Step` 喂入确定性 `{ ok: false, status: "approval_timed_out" }`，由不挂载写工具的收尾模型步生成一句简短说明后整条 `Attempt` 合法落为 **`completed`**（确保 OpenAI Responses / Gemini Interactions 历史中工具调用配对完整且以 `assistant/model` 回合收尾，可供后续 `Turn` 正常接续）；
     - **守护进程崩溃/重启兜底**：等待审批期间若守护进程意外退出，重启对账直接将该未完结 `Attempt` 结算为 **`failed`（`interrupted_by_restart`）**，零解释器栈序列化恢复。
3. **唯一保留的轻量旁路动作 `AutoTitle`（§2.5）**：
   - 首轮完成后自动起标题运行在无 `Thread` 归属的独立瞬态 `Context` 上，完成后仅执行带条件更新 `UPDATE threads SET title = ?, title_source = 'auto' WHERE thread_id = ? AND title_source IS NULL`，绝不覆盖用户手改锁定的标题，亦不触碰 `Turn / Attempt` 状态机。

---

## 附：本草稿向 `core-design.md` §§3–5 移交的衔接接口

1. **移交 §3（工具调用架构：受管工具表面、真 PTC 沙盒与 Auto 权限模型）**：
   - 废除现存 `.pyi / .d.ts` 桩编译器（`tool-stub-compiler.ts` + `sdkOperations`）；敲定 Root `Thread` 与 `Subagent` 全量工具清单、Runtime 受管工具 vs 真 PTC 原生脚本沙盒分界线、三平台 Auto 权限底座与 `untrusted_external` 染毒触发 §2.4 `Gate`（含记忆/指令修改强制 Diff）的精确规则，并同步清理 `agent-memory-design.md` 中已砍掉的 `memory/inbox/`。
2. **移交 §4（`Context` 谱系、前缀缓存稳定与外部事实接纳）** 与 **§5（单一事务真源、外部副作用边界与崩溃对账）**：待 §3 工具与沙盒写口敲定后顺序合拢。

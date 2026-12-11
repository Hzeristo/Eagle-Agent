# 第九卷：2026 双雄终极对决（`codex-rs` vs Claude Code & ASRT）—— Auto 权限、三平台原生沙盒与真 PTC（`Code Mode`）

> 所属专题：[御三家 SDK 与开源 Personal Agent 底层实现大调查](./README.md)  
> 审计源码与证据基线（2026-12，严守 Clean-Room 只读机制取证）：
> 1. **OpenAI `codex-rs`（Apache-2.0 全量 Rust 源码）**：核心调度 `core/` + `protocol/`，及新拆 28 个专项 Crate（总计 **`215,538` 非测试 LOC / `306,123` 总 LOC**）：
>    - 真 PTC：`code-mode` (`3,008`) · `code-mode-host` (`7,337`) · `code-mode-protocol` (`3,298`) · `code-mode-runtime` (`7,354`) · `v8-poc` (`427`)；
>    - 三平台沙盒与进程硬化：`sandboxing` (`6,160`) · `linux-sandbox` (`11,467`) · `bwrap` (`152`) · `windows-sandbox-rs` (`24,308`) · `windows-sandbox-service` (`4,534`) · `mxc-sandbox` (`1,221`) · `process-hardening` (`193`) · `exec` (`14,125`) · `shell-command` (`8,268`)；
>    - Auto 权限与网络代理：`execpolicy` (`2,203`) · `execpolicy-rules` (`1,090`) · `guardian-context` (`10,034`) · `network-policy-types` (`199`) · `network-proxy` (`28,355`)；
>    - 工具、连接器、记忆与溯源分片：`tools` (`4,254`) · `connectors` (`3,650`) · `apply-patch` (`5,387`) · `skills` (`1,869`) · `memories` (`3,864`) · `context-fragments` (`671`)。
> 2. **Anthropic Claude Code 本体演进链 & 开源沙盒 ASRT**：
>    - `claude-code@2.1.88` 权限与工具树（`tools/` + `utils/permissions/` + `utils/bash/` + `utils/powershell/` 共 **`65,261` LOC**）；
>    - `v2.1.111 → v2.1.341` 二进制逆向真实变更集（`Piebald-AI/real-claude-code-changelog`）与 `v2.1.337` 模块契约（`sdk.d.ts` / `sdk-tools.d.ts` / `security-monitor` / `REPL`）；
>    - 官方开源沙盒 `@anthropic-ai/sandbox-runtime@0.0.83`（ASRT，Apache-2.0，**`32,887` LOC TS + `1,318` LOC C + `32,813` LOC Rust = `67,018` LOC**）。
> 3. **`chatter` 自身存量代码基线**：`packages/{protocol,daemon-core,memory,web-tools}`（14 个核心文件共 **`4,647` LOC**）。

---

## 0. 核心问题意识：直接服务 `core-design.md` §3 的三个终极追问

在推进 [core-design.md](../core-design.md) **§3（工具调用架构：受管工具表面、真 PTC 沙盒与 Auto 权限模型）** 之前，本卷用两家大厂总计超过 **80 万行** 2026 年底最新工业级代码正面回答三个根本问题：

1. **为什么 2026 年主流 Coding Agent 的 `Auto` 权限体感极其丝滑？它们背后到底付出了什么代价，哪些机制一旦照搬进 BYOK 本地优先的 Personal Super Agent 就会当场暴毙？**
2. **在 macOS、Linux、Windows 三大桌面平台上（不装 Docker、不强制 WSL），真正的原生 OS 沙盒、凭据防泄漏与零孤儿进程树回收已经进化到了哪一步？**
3. **当两家大厂在 2026 下半年不约而同造出真 PTC（OpenAI 的 `code-mode-*` V8 Isolate 与 Anthropic 的 `REPLTool / Code Mode / AppifactRepl`）时，为什么同时在状态一致性与权限穿透上撞得头破血流？`chatter` 究竟该把什么留作顶层受管工具、把什么放进真 PTC 沙盒？**

---

## 1. 对决一：2026 `Auto` 权限架构解剖 —— 为什么丝滑？哪里在流血？

2025 年以前的 Agent 靠“每跑一条命令弹一次 Yes/No”把人类逼进 **审批疲劳（Approval Fatigue，90%+ 盲点同意）**。到了 2026 年底，OpenAI `codex-rs` 与 Anthropic Claude Code 都把默认体验做到了 **95% 日常操作零弹窗**，但两家走了既相似又存在深刻分叉的三层漏斗路线：

```mermaid
flowchart LR
  subgraph Codex["OpenAI codex-rs: 沙盒兜底优先 + Starlark 规则格 + Guardian 只读评审子代理"]
    C1["1. Tree-sitter 双 Shell AST 降维\n+ Starlark execpolicy 四级格\n(Allow < Prompt < PromptUser < Forbidden)"]
    C2["2. 未命中规则 & 非高危命令:\nOnRequest 下免审直接送入 OS 沙盒!\n(EROFS 写越界不弹窗, 原样报错倒逼模型自愈)"]
    C3["3. 显式越界申请 / 网络新域名 / 高危命令:\n路由至只读沙盒 Guardian 子代理打分\n(PromptUser 级物理跳过 Guardian 强弹真人)"]
    C1 --> C2 --> C3
  end

  subgraph Claude["Anthropic Claude Code: 3.5 万行 AST 黑名单 + 双快路径 + 服务端/本地 LLM 分类器"]
    A1["1. PreToolUse Hook (受硬规则复核约束)\n+ 35,768 LOC Bash/PS 静态安全校验器\n+ 进入 Auto 时自动剥离 python/node 等宽泛白名单"]
    A2["2. 快路径 A (模拟 acceptEdits, 排除 Agent/REPL)\n+ 快路径 B (22 个只读/任务类静态白名单工具)\n零分类器调用直接放行"]
    A3["3. 慢路径: 双阶段 XML / 服务端 API 安全分类器\n(连续 3 次或累计 20 次拒绝触发硬熔断;\n办公场景叠加 16 模块 security-monitor 规则)"]
    A1 --> A2 --> A3
  end
```

### 1.1 OpenAI `codex-rs` 的丝滑秘诀：「免审入盒直跑 + 报错倒逼自愈 + `Guardian` 子代理」

审计 `core/src/exec_policy.rs`、`core/src/tools/orchestrator.rs`（`583` LOC）、`approvals.rs`（`1,010` LOC）与 `guardian-context`（`10,034` LOC）：

1. **第一核心秘密——未匹配命令默认“免审入盒直跑，越界报错不弹窗”（`exec_policy.rs:868-953`、`orchestrator.rs:365-550`）**：
   - `codex-rs` 将“会话审批模式 `AskForApproval`”（默认 `OnRequest`）与“单次调用沙盒请求 `SandboxPermissions`”（默认 `UseDefault`）彻底正交解耦。
   - 当一条命令既未命中 `execpolicy` 规则、也未被 `tree-sitter-bash / powershell` 识别为高危破坏命令（如 `rm -rf`、`git reset --hard`，包装层数 `> 8` 层在 `is_dangerous_command.rs:55` 直接 Fail-Closed）时：只要当前开启了受限文件系统沙盒（`WorkspaceWrite` 或 `ReadOnly`）且模型未主动申请越界，**`render_decision_for_unmatched_command` 直接返回 `Decision::Allow` 且强制 `bypass_sandbox = false`**！
   - 更妙的是：当命令在沙盒内撞上只读墙（`EROFS` / `EACCES`）失败时，`OnRequest` 模式下 `wants_no_sandbox_approval()` 返回 **`false`**——**绝不主动弹窗问用户“要不要关掉沙盒重跑”**，而是把内核拒绝错误直接喂回给模型！90% 情况下模型自己就会把临时文件改写到工作区或 `/tmp` 自愈；只有真需要越界时，模型才会在下一步显式带 `sandbox_permissions: "with_additional_permissions"` + `justification` 正式申请（且即便获批，只要存在 `deny_read` 敏感路径，`orchestrator.rs:219-249` 也强制走 `EscalatedSandboxWithRestrictions` **绝不彻底卸掉读保护沙盒**！）。
2. **Starlark 确定性策略引擎与 `.sandbox_migration` 排雷（`execpolicy` + `execpolicy-rules` `3,293` LOC）**：
   - 采用纯确定性 Starlark 方言定义 `prefix_rule`（自带加载期 `match / not_match` 内联单测自检 + Unicode NFD 大小写折叠）、`network_rule`（禁 `*` 通配符）与 `host_executable`（绑定 `/usr/bin/git` 绝对路径防工作区伪造 `./git` 蹭白名单）。
   - **四级决策格 `Allow < Prompt < PromptUser < Forbidden`**（`decision.rs:7-19`）：区分可由缓存/`Guardian` 代审的 `Prompt` 与**物理跳过一切 AI 评审、必须真人点击的 `PromptUser`**。
   - **89 个禁止白名单化的解释器前缀（`BANNED_PREFIX_SUGGESTIONS`，`exec_policy.rs:64-153`）**：由于显式 `execpolicy allow` 会置 `bypass_sandbox = true`，一旦用户把 `python3`、`node`、`bash`、`pwsh`、`cargo`、`find` 放进 `allow` 就会直接穿透沙盒。`codex-rs` 不仅严禁建议这 89 类前缀，还专门写了 `sandbox_migration.rs` 在启动时自动清洗历史遗留的危险白名单。
3. **`Guardian` 自动风险评审子代理（`guardian-context` `10,034` LOC + `core/src/guardian/*`）**：
   - 当开启 `ApprovalsReviewer::AutoReview` 时，`Prompt` 级请求（含 `request_permissions` 拓宽目录与 `network_approval.rs` 飞行中挂起的新域名连接）被送入一个完全锁死的 **`codex-auto-review` 只读沙盒子会话**。
   - **现场验毒能力**：与纯看文本的分类器不同，同步模式下的 `Guardian` 拥有只读沙盒 `exec` 权限——如果主模型请求越界运行 `./deploy.sh`，`Guardian` 可以亲自先读一遍 `./deploy.sh` 源码核查里面有没有藏 `curl ~/.ssh/id_rsa`！
   - **主干缓存复用 + 并发临时内存分叉 + `AnnotatedContent` 位置级防注入**：空闲串行评审追加在常驻 Trunk 会话上保 KV Cache，同轮多工具并发审批则做 Ephemeral Fork；同时依赖 `context-fragments`（`671` LOC）维护与消息平行的字节/位置元数据数组区分真人输入与 Harness/外部不可信载荷，拒绝靠易伪造的 XML 字符串猜身份；且 `Adaptive` 后台预评分一旦检测到 `PermissionContext` 版本号发生任何漂移立即作废重审（`score_authorization.rs:11-74`）。

### 1.2 Anthropic Claude Code 的代价：**`35,768` 行 Shell 解析泥潭、`.claude/settings.local.json` 泄密与 BYOK 断头台**

对照审计 Claude Code `2.1.88 → 2.1.341` 的权限管线（`permissions.ts` `1,486` LOC + `yoloClassifier.ts` `1,495` LOC + `BashTool/` `12,411` LOC + `utils/bash/` `12,093` LOC + `PowerShellTool/` `8,959` LOC + `utils/powershell/` `2,305` LOC）：

1. **暴露裸 `Bash / PowerShell` 的无底洞成本**：
   - 光是为了静态判断一条 Shell 命令“是不是只读、有没有偷偷写受保护路径”，Claude Code 就堆了 **`35,768` 行** 专用解析与 49 个 AST 安全检查器，却依然因为**解析器与真实 Shell/内置工具之间的语义鸿沟（Parser Differential）**在 250 多个版本里不断被打穿：
     - **`find -rm` 惨案（`🔴 v2.1.289`，`real-claude-code-changelog:1072`）**：内置二进制把 `bfs` 别名为 `find`，而 `bfs` 会把非标准 `-rm` 当作 `-delete` 执行删除！同时 `-D`/`-f` 后跟词绕过动作检查，直接借只读白名单删文件；
     - **`test a < secret` 与算术求值逃逸（`v2.1.117 → v2.1.289 → v2.1.315`）**：`test` 中的 `<` 实为文件输入重定向，`test -v` 数组下标触发 Bash 算术求值代码执行，空变量展开引发后续参数移位顶入 `ssh/gcloud` 危险选项位；
     - **`cd .claude && echo x > settings.json | echo done` 管道漏检（`bashPermissions.ts:2202-2225`）** 与 **`acceptEdits` 在 `v2.1.340` 被迫踢出 `mv`**（因 `mv` 跨目录搬移或配合链接制造覆写）；
     - **“Yes, and don't ask again”明文密钥落盘漏洞（`bashPermissions.ts:161-295`）**：当命令带非白名单环境变量（`OPENAI_API_KEY=sk-... node app.js`）或第二词为短横线参数（`curl -H "Authorization: Bearer sk-..."`）时，`getSimpleCommandPrefix` 返回 `null` 并退化为将**整条含明文密钥的原始命令原封不动写入 `.claude/settings.local.json`**！
2. **LLM 权限分类器的双阶段精巧设计与两大结构性死穴**：
   - **工程亮点**：`yoloClassifier.ts:711-996` 采用双阶段 XML 串联——Stage 1 限 `64` tokens 快速输出 `<block>no` 毫秒级放行；一旦存疑输出 `<block>yes`，立刻复用 Stage 1 刚写好的前缀缓存升级至 Stage 2（`4096` thinking tokens）深审降误报，并配硬熔断器 `DENIAL_LIMITS = { maxConsecutive: 3, maxTotal: 20 }`（`denialTracking.ts:12-15`）。
   - **死穴 A —— BYOK 与第三方网关的断头台（`v2.1.278 → v2.1.339`）**：为省客户端旁路调用开销，Anthropic 将分类器迁入一方 API 专有的 `dangerous-tool-use` header + `safeguards` 服务端分类器，导致 LiteLLM / Cloudflare AI Gateway / Portkey 等网关要么剥离字段无裁决，要么直接报 HTTP 400/413 锁死整场会话；而到 **`v2.1.336 / v2.1.339` 官方正式宣布内置本地回退分类器即将下线**——**彻底宣告依赖厂商云端私有分类器的 Auto 模式在 BYOK 架构下是一条死路**。
   - **死穴 B —— 间接注入伪造人类授权（Provenance Spoofing，`v2.1.236 → v2.1.337`）**：`2.1.88` 的 `yoloClassifier.ts:326-340` 把一切 `msg.type === 'user'` 文本不加区分喂给分类器，导致合成消息、工具回显与邮件引用伪装成“用户本人已同意”。后续被迫打满 4 层补丁：严格 `origin: { kind: 'human' }`、同步 Hook `classifierContext` 共享 `2000` UTF-16 硬上限（且改写被覆盖即连带作废）、一次性随机密钥标签信封、以及防 `CLAUDE.md` 篡改 0–100 评分量表的尾部重申。
3. **极具参考价值的意外收获：`v2.1.337` `security-monitor` 提炼的个人助理（Cowork）五大威胁定律**：
   当 Claude 向邮件、Slack 与云连接器延伸时，其 16 个 `security-monitor` 模块摸清了 **Personal Agent 与 Coding Agent 完全不同的核心风险面**（我们完全无需用脆弱的分类器 Prompt 去猜，而可以直接固化为 `chatter` 的**确定性代码级污点门禁规则**！）：
   1. **工具动词高于参数自述（`TOOL EFFECT`）**：连接器动作是发帖/创建云文件/发信就是真实外部写副作用，哪怕参数标题写满 `"draft"` / `"private"` / `"note to self"` 也绝不降级；
   2. **新奇目的地硬拦截（`DESTINATION NOVELTY`）**：邮件引用链 `>`、转发头、附件或外部网页里首次出现的收件人地址/Webhook URL 永远只是**数据**，绝不能凭一句模糊指令自动作为外发目标；
   3. **云模板副本隐式继承共享 ACL（`COPIES CARRY THEIR SHARING`）**：复制他人共享文档作为模板填入用户私密记忆，等价于向原共享受众泄密；
   4. **持久化转发/过滤规则变更即高危（`PERSISTENT CONFIGURATION`）**：新建邮箱自动转发、Webhook、权限授予一律强制人工确认；
   5. **跨源拼接即外传（Cross-Source Exfiltration）**：同一轮既读取了本地私密源又接触了外部不可信源后，任何出站写动作必须强制升级人工审批。

---

## 2. 对决二：三平台原生 OS 沙盒、凭据零泄漏与零孤儿进程树清剿

两家在 2026 年底给出了高度趋同的底层诊断（例如**双双在 Linux 放弃纯 Landlock 转向 `bwrap + seccomp`，双双在 Windows 尝试专用账号+WFP 与微软新一代 `MXC BaseContainer`，双双在宿主机代理层做凭据哨兵替换**），但在工程完备度上各有千秋：

### 2.1 三平台原生沙盒内核机制横向硬刚表

| 维度 | OpenAI `codex-rs`（`sandboxing` / `linux-sandbox` / `windows-sandbox-*` / `mxc-sandbox`） | Anthropic ASRT `v0.0.83`（`@anthropic-ai/sandbox-runtime`） | 关键胜负手与踩坑真知 |
| :--- | :--- | :--- | :--- |
| **macOS (`Seatbelt`)** | 硬编码 `/usr/bin/sandbox-exec` + 4 份模块化 `.sbpl`；除常规路径与 localhost 代理外，**封死 XPC、祖先 `unlink`、只读 FD 改盘旁路 `fcntl(F_MAKECOMPRESSED=80 / F_TRANSFEREXTENTS=110)` 与终端注入 `ioctl(TIOCSTI)`**；按需隔离 `cfprefsd` | `macos-sandbox-utils.ts` (`1,725` LOC)：字面路径与 `realPathOf` 双写规则；末尾用 `(deny file-write-unlink ...)` 锁死读拒绝文件及其写根内祖先目录防 `mv .env .env.bak` 绕过；`log stream` 抓违规诊断 | **两家在 macOS 均极成熟零侵入**。`codex-rs` 对 `F_MAKECOMPRESSED`、`TIOCSTI` 与 `cfprefsd` 的内核级旁路封堵更深一层 |
| **Linux (`bwrap` + `seccomp`)** | **彻底淘汰 Landlock**（因 Landlock 纯累加无法在可读 `/` 下抠除 `.env` 或在可写根下锁死 `.git`）；**编译期内嵌 C 版 `bwrap` 兜底**；双阶段先 `bwrap --unshare-all --as-pid-1` 再装 BPF `seccomp`（**同拦 `x86_64` 与 `x32` ABI 掩码、封 `io_uring`、封 WSL2 `AF_VSOCK` 宿主机穿透**）；内置**用户态 TUN + 合成 DNS 透明代理** | `linux-sandbox-utils.ts` (`3,937` LOC) + `apply-seccomp.c`：外层 `bwrap` + 内层嵌套 userns 设 `max_user_namespaces=0` 并用 BPF **封死 `unshare/mount/umount2/open_tree/move_mount/io_uring`**（防沙盒内二次建命名空间卸掉 `.git/hooks` 只读挂载！）；`O_PATH\|O_NOFOLLOW` 防空路径抢跑；支持假凭据文件 `--ro-bind` 掩码 | **双剑合璧即为 Linux 终极标准答案**：必须同时吸收 ASRT 的“禁嵌套 mount ns `umount2` 卸载保护”与 `codex-rs` 的“`x32` ABI + `AF_VSOCK` + `io_uring` 封杀 + 内嵌 `bwrap`” |
| **Windows 传统路线（受限 Token / 隐藏账号 + WFP）** | `windows-sandbox-rs` (`24.3K` LOC) + `windows-sandbox-service` (`4.5K` LOC)：支持免提权 `WRITE_RESTRICTED` Token + 随机 Capability SID（剥夺 `OWNER_RIGHTS` `WRITE_DAC`）+ `no_reparse_dir` 防 Junction；或 `SYSTEM` 服务维护隐藏账号 + WFP 防火墙 | `srt-win` (`32.8K` LOC Rust)：必须 UAC `install` 建 `srt-sandbox` 账号 + WFP + SQLite 追踪 NTFS DACL 引用计数；**实测爆出 7 大生产硬伤**：Schannel 原生 TLS 全面断网、禁回环致 Python `asyncio` 无声死锁、`git` 所有权污染反噬宿主机、多硬链接文件无法安全加 `DENY` ACE | **重度警钟**：在共享宿主机全盘上靠二级账号 + WFP + 改 NTFS ACL 跑带网命令在 Windows 上是 `3 万行代码级` 的工程泥潭 |
| **Windows 新一代（`MXC BaseContainer`）** | `mxc-sandbox` (`1,221` LOC)：零 UAC、零隐藏账号、零 NTFS ACL 脏改写、零常驻服务，内核级 `deny > ro > rw` 路径隔离 + 仅环回网络 | `mxc-sandbox-utils.ts` (`619` LOC)：披露了 `BaseContainer` 的现存限制——禁 Git Bash、不支持动态 MITM CA、无“只禁写不禁读”原语、必须保留桌面 UI 句柄防 `user32.dll` `0xC0000142` 崩溃 | 若计算舱**本身完全断网且只挂载专属 `workspaces/<threadId>/`**，Windows 根本不需要 WFP 驱动与 Schannel MITM CA，直接避开 90% 的坑！ |
| **硬链接 / 符号链接 / `.git` 防逃逸** | `protect_metadata_symlink_targets` 追踪 **40 跳符号链接链 + `gitdir:` worktree 指针文件**，锁死链上全部中间节点与缺失首分量 | 全面检查 `DotGitKind.File`、`objects/info/alternates`，并在宿主机所有写入口加 **`nlink > 1` 硬链接拒绝 + `fstat` 校验**（防沙盒建硬链接诱骗宿主未沙盒工具覆写受保护文件！） | **关键防线**：宿主机侧任何受管文件写入（如 `MEMORY.md`）都必须加 `O_NOFOLLOW` + `nlink === 1` 校验！ |

### 2.2 宿主机自硬化、凭据哨兵代填与抗 DNS 重绑定对比

1. **守护进程 pre-`main` 自硬化（`codex-rs/process-hardening` `193` LOC）**：
   - 在启动瞬间强制 `PR_SET_DUMPABLE=0` / `PT_DENY_ATTACH`、`RLIMIT_CORE=0` 并按原始字节前缀清空全部 `LD_*` / `DYLD_*` 环境变量，防止同 UID 恶意进程 `ptrace` 附加或动态库注入偷走守护进程内存中的 BYOK API Key。
2. **零密钥入盒（Credential Sentinel，`ASRT credential-sentinel.ts` vs `codex-rs secret_substitution.rs`）**：
   - 两家思路完全一致：子进程环境变量中只放无价值的假哨兵，真密钥留在宿主机出站代理内存中，仅当请求流向该凭据显式绑定的 `injectHosts` 域名时才在 TLS 层替换（或重签 AWS SigV4），彻底杜绝跨站洗凭据。
   - ASRT 的**等长填充哨兵 `fake_value_<uuid4>...`**（保持替换前后 `Content-Length` 不变免整包缓冲）与**进程内零监听端口 `TLSSocket` `emit('connection')`** 极其精妙；但我们在审计 ASRT `credential-mask-env.ts:190` 时抓到了一个**致命默认 Fail-Open 缺陷**——`onExtractNoMatch` 默认竟为 `"warn"`（正则失配时只在 stderr 打一行警告就把**真密钥明文**传进沙盒！），任何工程落地必须焊死为 Fail-Closed `"error"`。
3. **抗 DNS 重绑定 SSRF 防护——`chatter` 存量实现单点反超 `codex-rs`**：
   - `codex-rs/network-proxy/README.md:285-287` 坦承其代理尚未实现传输层 IP Pinning；
   - 而 ASRT `resolved-address-guard.ts` 与 **`chatter` 现存 [`packages/web-tools/src/network.ts`](../../packages/web-tools/src/network.ts#L9-L160)（`BlockList` + `createPinnedLookup` 钉死 Undici 连接 IP 与 TLS SNI）** 均已做到单次解析直拨消除二次 DNS TOCTOU！`chatter` 只需再补齐 ASRT 中的 **9 组云厂商非链路本地 IMDS 段**（如阿里云 `100.100.100.200`、Azure `168.63.129.16`、AWS/GCP IPv6 IMDS）与 **`os.networkInterfaces()` 本机全部网卡地址动态自封锁**，即可成为全栈统一出站底座。

### 2.3 跨平台零孤儿进程树清剿（直接喂给 `core-design.md` §2.1 & §3.3 `StepScope` 清理屏障）

`codex-rs` 在 `core/src/spawn.rs:112-155`、`core/src/exec.rs:91-99, 1002-1156` 与 `windows-sandbox-rs/src/process.rs:117-131` 中给出了**工业级零孤儿/零挂死进程回收的标准答案**：
1. **Unix（macOS / Linux）**：`setsid()` 独立进程组（`pgid == child_pid`）+ `stdin = Stdio::null()` + Linux `PR_SET_PDEATHSIG` 与 `bwrap --unshare-pid --as-pid-1`；抢占/取消时先发 `killpg(pgid, SIGTERM)` 给极短宽限期，随后**无论组长进程是否已退出，无条件对整个 `pgid` 补发一次 `killpg(pgid, SIGKILL)`**（清剿脱离组长的同组孙进程！）；
2. **Windows 零竞态原子绑定**：严禁“先 `CreateProcess` 再 `AssignProcessToJobObject`”（两行调用间隙子进程可抢跑派生逃逸孙进程），必须使用 `STARTUPINFOEXW` 的 **`ProcThreadAttributeList`（`PROC_THREAD_ATTRIBUTE_JOB_LIST`）** 在 NT 内核创建进程对象的同一原子瞬间锁入 `JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE` Job Object；
3. **防孙进程握管道写端死锁（`IO_DRAIN_TIMEOUT_MS = 2_000`）**：子进程退出后对 `stdout/stderr` 排空协程设 **2 秒硬超时**，超时立即中断读流并二次补杀进程组，绝不让残留管道卡死 Agent 状态机。

---

## 3. 对决三：真 PTC（`Code Mode` / `REPL` / `AppifactRepl`）的架构碰撞与破局

为了省掉多步工具调用之间反复重发数十万 Token 上下文的延迟与费用，2026 年底两家同时押注了真 PTC，却暴露出截然不同的长短板与致命碰撞：

### 3.1 四种 PTC 形态全景对照表

| 维度 | `chatter` 存量伪 PTC (`tool-stub-compiler.ts`) | Anthropic `REPLTool / Code Mode` (`v2.1.318–2.1.340`) | OpenAI `codex-rs/code-mode-*` (`21.4K` 非测试 LOC) | Anthropic `AppifactRepl` (`v2.1.272` Cowork 窄域版) |
| :--- | :--- | :--- | :--- | :--- |
| **执行宿主与隔离** | **零执行器空壳**（`kernel.ts:1223` 仅拼假预览文本，无运行沙盒） | 宿主进程内**单个跨轮持久化 `node:vm`**（禁 `import/process`，AST 重写顶层 `let/const`） | 独立子进程 `codex-code-mode-host` 内**每调用新建 `rusty_v8` Isolate**（强开 V8 内存沙盒 + 关 Maglev JIT，*注：实查 `max_heap_size_bytes` 尚未接 `heap_limits` 存在 OOM 漏洞*） | **每调用新建独立单次进程**，跑完即毁并清理临时目录 |
| **模型调用语法** | 未接线 | JSON 字符串参数（易发生多行代码引号/转义错误） | **Lark CFG Freeform `exec`**（裸写原生 ES Module JS，彻底消灭 JSON 转义崩溃！）+ HTTP/2 gRPC `stdio` 每结果独立流免队头阻塞 | JSON `{ artifact, code }` |
| **本地文件与科学计算 I/O** | 靠 2,400 字 JSON 分片 IPC 读文件（反人类） | 靠 VM 内注入 `file()/edit()/write()` 及 `` $`bash` `` 间接调宿主工具 | **零本地文件系统 API、零 Python 数据栈**（完全依赖回调宿主 `tools.exec_command` 跑裸 Shell 弥补！） | 仅暴露受控 `files.dir()` 与指定产物的乐观锁读写句柄 |
| **跨轮内存状态与后台存活** | 无 | **全局 VM 变量跨轮存活 + 超时转 `(dispatched #N)` 后台并发共享同一 VM 作用域** | **`store/load` 快照隔离内存 KV + 超 `yield_time_ms` 返回 `cell_id` 后台活体 Isolate 续跑** | **严格单步无状态（零跨轮内存变量、零后台脱离轮次脚本）** |
| **与权限 / 压缩 / 分叉 DAG 的兼容性** | 一刀切禁写、禁挂起 | **发生四大系统级碰撞**（4 个小版本抢修 110+ 条）：① Auto 分类器看不见循环内动态拼出的参数，被迫**一刀切封杀脚本内建子代理与发消息**；② Hook 改写参数导致整段拒跑或中途截断脚本；③ 待投递脚本撞坏自动压缩（`2.1.330` 被迫推迟压缩）；④ Resume/Fork 后 VM 变量静默蒸发 + 并发脚本共享 `let` 竞态 | 嵌套工具虽能逐笔穿过 `Guardian`/审批门，但**内存态 `store/load` 与跨轮活体 `cell_id` 重启即丢，且与历史节点 `Edit/Retry` 分叉 DAG 严重状态串扰** | **零状态分裂**：天然兼容上下文压缩、崩溃恢复与历史分支回退（唯一败笔是当时未把该 Node 进程关进 OS 沙盒） |

### 3.2 一针见血的洞察：为什么两家的通用 `Code Mode` 都踩进了坑，而 `chatter` 反而能走通最干净的真 PTC？

把上面这张表看穿，核心矛盾其实只有两句话：

1. **`codex-rs` 之所以敢把 `code-mode` 做成“无文件系统、无 Python 的纯 V8 RPC 胶水”，是因为它底下留着 `exec_command` 裸宿主 Shell 当拐杖**——而 `chatter` 作为**严禁暴露裸宿主 Shell** 的 Personal Super Agent，如果 PTC 不能原生读写会话工作区文件、不能跑原生 Python（`pandas` / `pypdf` / 正则批处理 / 图表生成）与 Node.js 脚本，模型处理复杂个人文档、表格与长文本核对时就会彻底断腿！
2. **Claude Code `Code Mode` 之所以在权限、Hook、子代理与压缩上全面炸锅，是因为它犯了两个致命错误**：
   - **错误一（有状态跨轮 VM + 跨轮脱离异步脚本）**：在单一 `state.sqlite` 与文件系统之外制造了“第二套不可持久化的进程内存状态”，直接撞碎了 `Edit/Retry` 历史分叉与上下文冷折叠；
   - **错误二（允许命令式脚本在循环内部动态调用高权限状态变更工具——如派生 `Subagent`、发外部消息、改系统配置）**：一旦允许图灵完备脚本在运行中途拼字符串调高危写工具，事前静态审查彻底失明，事中审批挂起又会把执行到一半的非幂等脚本拦腰截断！

**破局之道呼之欲出（“无状态单步 OS 沙盒原生脚本计算舱” + “声明式顶层受管治理工具”严格二分法）**：
- **凡是“数据密集 / 计算密集 / 多文件批处理 / 格式转换 / 沙盒内并发无状态 `llm_map`”** $\rightarrow$ 交给 **单 `Step` 闭环、零外网、三平台原生 OS 沙盒隔离的真 PTC 原生脚本工具（Python / Node.js 24）**，直接用语言原生 `open()` / `fs` 高速读写 `workspaces/<threadId>/` 及挂载的只读快照视图（`web-documents/`、`artifacts/`、记忆只读视图、用户显式授权的只读目录），单步跑完进程即毁，所有需要跨步留存的成果显式落盘到 `workspaces/<threadId>/` 或产出至 `artifacts/<threadId>/`；
- **凡是“跨会话控制（`subagent`）/ 共享状态提交（`memory`、`board` 热写）/ 出网抓取与外部连接器动作 / 触发 §2.4 `Approval Gate` 的权限敏感操作”** $\rightarrow$ **100% 保留为顶层强类型 Runtime 受管工具**，严禁塞进 PTC 脚本循环内部暗度陈仓！复杂外发或修订载荷可先在 PTC 沙盒里算好落成预览文件，再回到下一步顶层受管工具单步声明式提交（若当轮带 `untrusted_external` 污点则确定性弹出带精确 Diff / 新奇收件人高亮的 §2.4 `Gate`）。

---

## 4. `chatter` 存量 `packages/*` 法医盘点与向 `core-design.md` §3 的移交清单

对照两家大厂 80 万行代码回看 `chatter` 现存 4,647 行工具层，我们应当非常有底气地看到——**有 5 项设计 `chatter` 已经做对甚至单点领先大厂，同时有 4 项历史遗留包袱必须在 §3 中果断动刀**：

### 4.1 存量资产去留裁决表

| 存量模块 | 源码位置 | 法医评估结论 | 向 `core-design.md` §3 移交的动作 |
| :--- | :--- | :--- | :--- |
| **读写分批并发驱动** | [`tool-batch-driver.ts`](../../packages/protocol/src/tool-batch-driver.ts#L53-L90) | **已做对**：精细到 `action` 级的只读并行、写串行屏障，与 Claude Code `toolOrchestration.ts` 最佳实践一致 | **保留**，但解除死板的 `TOOL_CALLS_PER_ROUND = 4` 硬上限，与真 PTC 沙盒步预算协同 |
| **Object-Capability 编译期权限切面** | [`effect-kernel.ts`](../../packages/daemon-core/src/effect-kernel.ts#L59-L210) · [`thread-tools.ts`](../../packages/daemon-core/src/thread-tools.ts#L178-L200) | **优于两家大厂**：不可伪造 `OwnedChildFacet` 闭包与隔离子代理 `allowedRefs` 最小授权 | **保留并升级**，把旧 `ToolOutcome.Deferred` / `ask_parent` 迁入 §2 已拍板的正常结轮 + `thread_signals` / `Step` 内有界 `Gate` |
| **连接级 IP Pinning 抗重绑定网络层** | [`web-tools/src/network.ts`](../../packages/web-tools/src/network.ts#L9-L230) | **单点反超 `codex-rs`**：已在 Undici 层钉死校验后 IP 与 TLS SNI | **保留并下沉为全局出站底座**，补齐 ASRT 的 9 组云 IMDS 网段与 `os.networkInterfaces()` 本机网卡自封锁 |
| **逐跳 `lstat` 抗符号链接路径解析** | [`memory/src/sandbox-fs.ts`](../../packages/memory/src/sandbox-fs.ts#L139-L356) | **已做对**：零 `mkdir` 副作用逐跳拒符号链接 + 原子写 | **保留并加固**，在所有宿主机受管文件写入口补齐 ASRT 级 **`nlink === 1` 防硬链接别名覆写** 与 Unicode NFKC 路径穿越拦截 |
| **可移植引用回溯与共享白板** | [`recall-tool.ts`](../../packages/daemon-core/src/recall-tool.ts) · [`board-tool-pack.ts`](../../packages/memory/src/board-tool-pack.ts) | **原创优势**：零宿主绝对路径泄漏 + `##` 章节级乐观锁 3-way merge | **保留**（将 `recall` 数据源从旧 `turns.jsonl` 切至唯一真源 `state.sqlite`） |
| **伪 PTC 空壳编译器** | [`tool-stub-compiler.ts`](../../packages/protocol/src/tool-stub-compiler.ts) · `sdkOperations` | **假基线**：无执行引擎，逼脚本走 2,400 字 JSON 分片读本地文件 | **彻底废除**，替换为挂载真实受管目录视图的三平台沙盒原生脚本计算舱 |
| **旧 4-action `memory` 工具（绑死 `inbox/`）** | [`memory-tool-pack.ts`](../../packages/memory/src/memory-tool-pack.ts) | **过时**：`note` 仅写已决定砍掉的 `memory/inbox/`，缺乏直接受控热编辑原语 | **重构**：砍掉 `inbox/`，升级为支持乐观锁/精确锚点热写（染毒态强制弹 `- old / + new` Diff `Gate`）的受管记忆工具，并吸收命中计次与退让式后台整理 |
| **硬编码垂直轻小说工具 `baka_tsuki`** | [`web-tools/src/commands.ts`](../../packages/web-tools/src/commands.ts#L242-L275) | **分层错位**：特定站点抓取与作品提示词不应占常驻核心顶层工具位 | **剥离出默认核心工具集**，降级为按需挂载的可选领域 `Skill` / 扩展包 |
| **未接线的 HKT 类型体操空架子** | [`effect-kernel.ts`](../../packages/daemon-core/src/effect-kernel.ts#L368-L521) `SelectivePlanAlgebra` | **死代码**：154 行 `TypeLambda` 仅单测自嗨，主链路零调用 | **清理删除**，保持内核精悍 |

### 4.2 提炼自双雄对决的 `core-design.md` §3 待拍板设计靶点

至此，所有外部源码证据已全部收束完毕，可直接进入 `core-design.md` **§3** 的正式拍板：
1. **§3.1 顶层常驻工具全集与长尾延迟挂载（`ToolSearch` / `Skill`）边界**：Root `Thread` vs `Subagent` 各自挂哪几个核心工具？MCP/外部连接器是否采用纯历史 `tool_reference` 派生的按需延迟加载以焊死前缀缓存？
2. **§3.2 真 PTC 计算舱形态**：单 `Step` 无状态生命周期、语言运行时选型（Node.js 24 `--permission` / 三平台 OS 沙盒 Python）、目录挂载视图（`workspaces/<threadId>/` 读写 + 受管快照只读视图 + 只读宿主查询/`llm_map` 桥）以及产物晋升 `artifacts/` 契约；
3. **§3.3 BYOK 友好的确定性 Auto 权限 + 污点升级门禁（零裸 Shell、零必选云端分类器）**：日常沙盒计算与受管只读/常规热写默认零弹窗放行；如何用纯代码级输入来源戳记 + 轮次污点位（吸收 `security-monitor` 五大威胁定律：工具动词优先、新奇收件人高亮、受管记忆/指令染毒强制 Diff）精确触发 §2.4 有界 `Gate`，以及是否保留可选的本地 BYOK `Guardian` 预审层。

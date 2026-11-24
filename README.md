# MAS Chat

本仓库正在从本地原生聊天客户端转型为**轻量级文学阅读器 Agent**，底层继续直接接入 OpenAI 原生 Responses 与 Gemini 原生 Interactions：保留推理摘要、托管/本地阅读工具进度与完整原生历史重放，聚焦长篇文学/台本的文本锚定、检索与细读讨论，不引入仓库扫描、shell、任意文件系统、补丁/测试或重型第三方 agent harness。

当前状态：双后端接口、v2 stateless journal、独立事件 reducer、application service、本地静态网页快照阅读器 `@mas-chat/web-tools`、集中配置和 CLI/Web 服务端均已实现并通过实测。后续将在精炼的文学阅读器 prompt、工具描述基础上，逐步推进独立的 **Agent Memory** 模块。

## 已确定的方向

- 产品定位为轻量级文学阅读器 Agent：允许数百字量级、版本化、可见、可编辑的面向 LLM 文学阅读器 prompt 与聚焦文本阅读的工具描述；后续引入独立解耦的 Agent Memory 层，不转向 coding agent。
- TypeScript + Node.js 24，使用 pnpm workspace。
- 直接使用官方 `openai` JavaScript SDK 与 `@google/genai@2.31.0` Interactions API；不引入第三方 agent 框架。
- 核心是 UI 无关的 runtime，UI 通过事件订阅接入。
- 没有隐式默认后端。OpenAI profile 的默认模型为 `gpt-6-astra`、effort 为 `max`；Gemini profile 的默认模型为 `gemini-4-argon`、thinking level 为 `medium`。
- OpenAI 长任务优先使用 `background: true` 与 `stream: true`；端点明确拒绝 `background` 时可按全局策略重试一次 foreground。OpenAI background 通过 `starting_after` 恢复，Gemini 通过原生任务 ID 与事件游标恢复。
- OpenAI 强制 `store:false`，Gemini 后台任务使用 `store:true`；两家跨轮会话均由本地完整原生历史延续，不使用 `previous_response_id` 或 `previous_interaction_id`。
- 托管工具支持搜索、代码运行与 URL Context；Gemini 默认开启基于透明本地快照仓的通用网页阅读/多页检索（`read_web`）与 Baka-Tsuki MediaWiki 专源检索/精读（`baka_tsuki`）（可通过 `GEMINI_LOCAL_WEB_TOOLS=false` 或 `GEMINI_BAKA_TSUKI_TOOLS=false` 关闭）；不提供本地 shell、任意文件系统或仓库读取。
- 面向 LLM 的文学阅读器 prompt 保持精炼（数百字量级）、版本化、可见、可编辑：每轮作为请求级 `instructions`/`system_instruction` 发送而不混入重放历史，多轮对话追加轻量跟进提示，不强行锁定前文比喻框架。

正式决策见 [docs/technical-route.md](docs/technical-route.md)，开源项目审计见 [docs/open-source-audit.md](docs/open-source-audit.md)。

## 目录约定

实现采用以下边界：

```text
apps/
  cli/                 最小参考客户端，用于验证长任务体验
  web/                 本地 HTTP/SSE 适配层与浏览器 UI
packages/
  application/         session 命令、运行所有权与启动恢复
  config/              环境配置到显式运行策略的数据流
  runtime-openai/      OpenAIBackend、Responses transport、事件归一化与投影
  runtime-gemini/      Gemini Interactions、step 归并、工具续轮与原生历史重放
  web-tools/           独立的公网静态网页快照抓取与 read_document 检索引擎
  backends/            配置到后端的装配与本地投影分派
  protocol/            UI 无关的事件、turn 树与命令类型
  storage/             本地运行日志、会话元数据和恢复游标
docs/                  架构决策与研究记录
```

`work/` 保存本地调研镜像，不进入 Git；`outputs/` 保存临时生成物，不进入 Git。

## 运行环境

支持 macOS、Linux 和 Windows。macOS/Linux 使用 Bash 或 zsh 即可，不需要安装 PowerShell；Windows 使用 PowerShell 7。构建和启动脚本通过 Node.js 处理文件与路径，不依赖特定 shell。

使用 Node.js 24 和 `package.json` 指定的 pnpm 10.32.1。以下 `pnpm` 命令可在上述 shell 中直接执行；从仓库根目录运行，以便加载本地 `.env` 并使用同一份会话数据。

```sh
node --version
pnpm --version
```

## 本地验证

```sh
pnpm install --frozen-lockfile
pnpm run typecheck
pnpm test
```

测试不读取 `OPENAI_API_KEY`，也不会发起 API 请求。

## 最小 CLI

构建后可用以下命令；在配置 `OPENAI_API_KEY` 前不要执行需要 API 的命令：

```sh
pnpm run build
pnpm run cli --help
pnpm run cli new --backend openai "任务内容"
pnpm run cli continue SESSION_ID "后续问题"
pnpm run cli attach SESSION_ID
pnpm run cli cancel SESSION_ID
pnpm run cli retry SESSION_ID TURN_ID
pnpm run cli edit SESSION_ID TURN_ID "修改后的问题"
pnpm run cli fork SESSION_ID TURN_ID "新分支问题"
pnpm run cli config
```

将 `SESSION_ID` 和 `TURN_ID` 替换为实际 ID。脚本名后直接传入参数，不需要额外添加 `--`。Gemini 支持后台 attach 和服务端取消；独立 CLI 进程运行中按 Ctrl+C 会请求停止当前任务。

## 最小 Web 前端

初始 Web 壳保持故意简单：Node 内置 HTTP 服务提供本地 API，浏览器使用原生 HTML/CSS/JS 和 SSE 消费 `NormalizedEvent`。它不在浏览器暴露 API key，也不重新实现 Responses reducer；会话 ID 保存在浏览器 localStorage，同时可以从本地 session 列表选择既有会话，刷新或切换时通过本地 journal 投影并在必要时调用 `attach` 恢复。

```sh
pnpm web
# 默认监听 http://127.0.0.1:8787
# 可用 MAS_CHAT_WEB_HOST / MAS_CHAT_WEB_PORT 覆盖监听地址和端口
```

当前 Web API 覆盖建会话、列出及读取脱敏会话投影、会话重命名（`POST /api/sessions/:id/title`）、发送 turn、attach、cancel、retry、edit 和显式 fork。前端采用居中阅读画布（用户信息靠右气泡、Agent 输出无边框居中排版），将工具调用与推理轨迹作为二层无边框过程流直接纳入消息流（运行中展开文人化进度并按 `callId` 就地归并，回答生成后收起为单行摘要；Gemini 思维链支持二次点击展开完整正文，OpenAI 加密推理仅保留单层摘要）；首轮或分支首轮回答完成后会异步调用 `GEMINI_TITLE_MODEL`（默认 `gemini-4-hydrogen`）总结会话标题写入本地日志，且不会覆盖用户手动重命名。消息与输入预览支持 Markdown 和 inline LaTeX；重新生成与原位编辑在同一 session 内形成 sibling turn，显式 fork 则复制所选祖先路径并创建具有唯一 ID 的独立 session。失败或截断回答不会进入新分支的 replay history。远端错误按执行模式处理：Gemini 已有 ID 的后台任务在断流后尝试取回，读取失败时保留 attach/cancel，收到远端明确终态后结束任务；Web composer 提供停止生成入口。

CLI、Web 和测试入口对同一 data directory 使用进程级单写者租约。Web 在取得租约后、开始监听前统一处理上一实例遗留的不可恢复 turn；读取和列出 session 只从 journal 投影，不改变 journal 或 metadata。因而 Web 运行期间不能再用 CLI 写入同一 data directory。

## 配置

首次配置时复制示例文件，再填写 `.env` 中的本地值。已有 `.env` 时直接编辑即可；以下复制命令会跳过已有文件。

macOS/Linux（Bash 或 zsh）：

```bash
if [ ! -e .env ]; then
  cp .env.example .env
fi
```

Windows（PowerShell 7）：

```powershell
if (-not (Test-Path .env)) {
  Copy-Item .env.example .env
}
```

构建后查看脱敏配置：

```sh
pnpm run cli config
```

CLI 和 Web 会静态读取当前工作目录的 `.env`，无需 `source .env`、PowerShell 环境加载脚本或 `dotenv` 包。项目有意采用以下优先级：

```text
.env > 进程或系统环境变量 > 源码默认值
```

配置一次加载为 `providers.openai` 和 `providers.gemini`，两家字段分别使用 `OPENAI_*`、`GEMINI_*`；模型、搜索开关与推理参数分别校验。`MAS_CHAT_BACKEND` 只表达用户对新会话的明确选择，未设置时没有默认供应商。缺少另一家的密钥不会阻止已配置后端的使用。

| 应用配置 | 默认值 | 说明 |
| --- | --- | --- |
| `MAS_CHAT_BACKEND` | 未选择 | `openai/gemini`；也可用 CLI `new --backend`、Web 选择框或创建 session API 的 `backend` 字段显式指定 |
| `MAS_CHAT_DATA_DIR` | `.chat-runtime-v2` | v2 日志根目录，旧格式目录拒绝写入 |

面向模型的文学阅读器提示词（`# System` 与多轮跟进 `# Following`）独立存放在受版本控制的 `prompts/literature-reader.md` 中，不再通过 `.env` 配置；编辑保存该文件后，下一轮对话会自动按文件元数据热读生效，无需重启服务。

| OpenAI 配置 | Gemini 配置 | 含义 |
| --- | --- | --- |
| `OPENAI_API_KEY` | `GEMINI_API_KEY` | 只在使用对应后端时检查；不写入日志或配置输出 |
| `OPENAI_BASE_URL` | `GEMINI_BASE_URL` | 分别是 Responses API root 和 Interactions 服务根地址 |
| `OPENAI_MODEL` | `GEMINI_MODEL` | 默认分别为 `gpt-6-astra`、`gemini-4-argon` |
| `OPENAI_WEB_SEARCH` | `GEMINI_WEB_SEARCH` | 独立搜索开关，均默认为 true |
| `OPENAI_CODE_INTERPRETER` | `GEMINI_CODE_EXECUTION` | 各家的服务端代码运行工具，均默认为 false，显式开启后由模型按需使用 |
| — | `GEMINI_URL_CONTEXT` | 默认 false；显式开启 Google 的指定网址读取工具，可与搜索、代码运行同时使用 |
| — | `GEMINI_LOCAL_WEB_TOOLS` | 默认 true；启用基于透明本地快照的通用网页阅读器（`read_web`）与 Baka-Tsuki 专源阅读器（`baka_tsuki`），快照保存在数据目录的 `web-documents` |
| — | `GEMINI_BAKA_TSUKI_TOOLS` | 默认跟随 `GEMINI_LOCAL_WEB_TOOLS`；可单独开启或关闭 `baka_tsuki` MediaWiki 专源工具 |

OpenAI 原生参数使用 `OPENAI_REASONING_EFFORT`、`OPENAI_REASONING_SUMMARY`、`OPENAI_TEXT_VERBOSITY`、`OPENAI_CODE_INTERPRETER` 和 `OPENAI_BACKGROUND_FALLBACK`。Gemini 原生参数使用 `GEMINI_THINKING_LEVEL`、`GEMINI_THINKING_SUMMARIES`、`GEMINI_MAX_OUTPUT_TOKENS`、`GEMINI_CODE_EXECUTION`、`GEMINI_URL_CONTEXT` 和 `GEMINI_IDLE_TIMEOUT_MS`；不将两家的参数互相换算。

在 `.env` 中可以同时配置两家，完整字段和默认值见 `.env.example`：

```dotenv
MAS_CHAT_BACKEND=
OPENAI_API_KEY=填写本地OpenAI密钥
OPENAI_MODEL=gpt-6-astra
OPENAI_WEB_SEARCH=true
GEMINI_API_KEY=填写本地Gemini密钥
GEMINI_MODEL=gemini-4-argon
GEMINI_WEB_SEARCH=true
```

```sh
pnpm run cli new --backend openai "任务内容"
pnpm run cli new --backend gemini "任务内容"
pnpm run cli config
```

CLI `config` 和 Web health 返回两家的脱敏配置。Web 的“新会话后端”选择框只作用于新会话；已有会话继续按持久化的 provider/API/model 运行。配置在进程启动时读取一次，运行中不会重新读取另一家或跟随 `.env` 文件变化；修改后重启服务生效。

旧字段不再参与配置解析，也不保留别名读取、迁移检测或迁移分支；请以 `.env.example` 中的 `OPENAI_*`、`GEMINI_*` 字段为准。配置结果在内部按 readonly 类型使用，不做逐层冻结、复制或重复校验。

配置注入、session 读入请求、client 结果写入 journal 三条链路分别至多校验一次。数据目录由单进程独占，session 首次加载后使用可信内存快照；后端不重复读盘，storage 不重复校验 reducer 结果，历史展示也不重跑 provider 校验。运行期间手工修改 journal 不会热加载，重新启动后才重新读入校验。

`GEMINI_BASE_URL` 是不带 API 版本的服务根地址；SDK 添加 `/v1beta/interactions`。Gemini 原生接口与 OpenAI `/v1/responses` 不同，兼容网关须显式支持 Interactions。thinking level 可选 `low/medium/high`，摘要可选 `auto/none`；输出上限为 1–65,536 token。

Gemini 支持 Google Search，以及显式开启的 `GEMINI_CODE_EXECUTION=true`。开启代码运行后，模型可按需生成短脚本，由 Google 执行并把结果交回模型；同一请求可同时启用搜索。工具活动映射到现有 CLI/Web 进度，原生 `code_execution_call/result`、代码、输出、错误和签名完整保存并用于续轮。工具报错后模型仍可修正脚本继续回答。

`GEMINI_URL_CONTEXT=true` 开启 Google 的 URL Context 工具，让 Argon 按需读取你提供的公共网页地址，也可配合搜索取得更详细内容。原生 `url_context_call/result`、网址列表、每个网址的 `success/error/paywall/unsafe` 状态和签名完整落盘并重放；工具级 `is_error` 继续与整轮结果区分。正文引用复用现有来源展示。网站限制或工具读取失败应按返回状态判断，不能据此断言网页未被 Google 收录；开启工具也不保证所有网页全文均可取得。

`GEMINI_LOCAL_WEB_TOOLS=true` 开启共用透明本地快照仓（Write-Through `SnapshotStore`）的两个客户端阅读函数：`read_web` 面向任意公开静态 HTML/文本 URL（零站点特判），单页直接分段精读或查看 `links`/`headings`，传 `queries` 可一次跨 1–16 个 URL 入库并检索；`baka_tsuki` 对接 `www.baka-tsuki.org` 的 MediaWiki `api.php`，支持标题查询（`search`）、列章节与子页面目录（`index`），以及直接按标题读写/跨 1–24 篇检索章节与 VN 台本表（`read`，已缓存章节二次精读零网络请求，多篇检索设单篇 8 条与全局 48 条双层匹配上限防高频词截断）。每轮最多 10 次本地工具续轮并在触顶时提供一次软着陆收口。亦可用 `GEMINI_BAKA_TSUKI_TOOLS` 独立开关专源。

网页快照、原始字节、来源、时间和 SHA-256 保存在 `MAS_CHAT_DATA_DIR/web-documents`，进程重启后继续复用；支持公共 HTTP(S)、最多 5 次重定向、8 MiB 正文、30 秒等待，拒绝私有地址。当前不执行网页 JavaScript。工具错误作为原生 `function_result/is_error` 回传，由模型决定如何回答。

一次用户问答可以包含多个 Gemini Interaction：等待工具结果时保持问答进行中，工具结果先落盘，再完整重放本地原生 steps 继续生成；不发送 `previous_interaction_id`。每段独立保存任务 ID 与事件游标，恢复不重新执行已落盘工具结果。若续轮 `create` 在取得任务 ID 前遭遇瞬态网络断连、响应头超时或 5xx，会自动使用新鲜连接退避重试最多 2 次；仍失败则干净收敛为 `failed`，不再留下阻塞会话的未知状态。每轮最多 10 次工具续轮并在触顶时提供一次软着陆收口。

Gemini 错误诊断区分请求入口、读取已有任务、已受理任务失败三个阶段。任务执行中的 `UNAUTHENTICATED` 不直接解释为 API key 无效；已确认远端 failed 的任务不会自动创建替代请求。

`GEMINI_IDLE_TIMEOUT_MS` 默认为 1,800,000 毫秒（30 分钟），可设为 1–3,600,000 毫秒。它限制等待首次响应或下一条流事件的时间，不限制持续有事件的总运行时长。超时中止当前读取连接；已有后台任务 ID 时尝试取回，未确认远端终态前保留任务。用户停止请求服务端取消，并保存实际返回的终态。CLI 和 smoke 的错误包含脱敏后的失败阶段、分类及可用的 HTTP 状态码/Google 错误码；不输出上游原始报错正文、凭据或请求 payload。

Google Search 引用会在回答下方显示为来源链接，刷新历史后保留；展示仅使用 http/https URL 和文字标题，不把工具原始结果、HTML 或签名交给前端。

新版不读取或迁移旧 `.chat-runtime` 会话；已有日志保留。如果你的 `.env` 仍明确设置 `MAS_CHAT_DATA_DIR=.chat-runtime`，请改为新的空目录。新格式 session 固定 provider/API/model，更改这些默认配置会应用于之后创建的会话。

替代 `OPENAI_BASE_URL` 至少必须支持 streaming Responses。事件的 `sequence_number` 作为恢复游标使用，只要求非负且向前推进，允许 provider 使用稀疏序号；若还支持 background streaming create、带 `starting_after` 的 streaming retrieve 和 cancel，客户端可提供完整长任务恢复；否则在全局 fallback 为 `on_unsupported` 时降级为不可恢复、不可通过服务端 API 取消的 foreground stream。仅兼容 Chat Completions 的代理仍不能运行本客户端。

标准 `pnpm cli` 与 `pnpm smoke:openai` 入口使用 Node 24 的 `--use-env-proxy`，因此会在系统设置 `HTTP_PROXY`、`HTTPS_PROXY` 或 `NO_PROXY` 时自动遵循这些代理变量；未设置代理时仍直接连接。

OpenAI 固定 `store:false`、`stream:true`，Background 是首选模式；foreground fallback 只在服务端以 400 明确报告 `Unsupported parameter: background` 时触发，不用于掩盖鉴权、限流、模型或网络错误。

Gemini 新 turn 固定 `background:true`、`store:true`、`stream:true`。Google 保存后台任务供取回，本地 journal 仍是跨轮历史的来源，每轮完整重放原生 steps，不使用 `previous_interaction_id`。任务 ID 和事件游标先落盘；读取断流后自动查询同一个任务，使用游标恢复流，缺少游标时查询完整输出。连续读取失败后保留任务，可用现有 attach/cancel 操作处理；恢复不会再次创建生成请求。停止调用服务端取消并取回真实终态；如果完成先于取消，保存完成结果。已有前台记录仍可阅读和续聊；没有远端任务 ID 的旧失败 turn 无法恢复。当前不自动删除远端 interaction。

## API 烟测

```bash
OPENAI_LIVE_TEST=1 pnpm smoke:openai
```

两家的真实烟测都必须显式 opt-in 且存在对应密钥；默认跳过。OpenAI 脚本依次验证脱敏配置、`/models`、Responses stream、托管工具事件、terminal output 和本地 journal。当前真实烟测记录到 background 被兼容端点拒绝后成功降级为 foreground，Web Search、引用、SSE 序列与 terminal 落盘均正常。该次响应未返回 reasoning output item，因此此端点的 reasoning summary 与 encrypted reasoning 兼容性仍未得到验证。

Gemini 提供独立的两轮 smoke。默认跳过；必须显式 opt-in 且配置 `GEMINI_API_KEY`，才会调用真实端点并产生 API 用量。

```bash
GEMINI_LIVE_TEST=1 pnpm smoke:gemini
# 两轮代码运行验收：执行 SHA-256 计算，然后从本地重放历史回忆结果。
GEMINI_LIVE_TEST=1 pnpm smoke:gemini --code-execution
# 主动关闭首条事件后的读取连接，再通过持久化任务 ID 接回。
GEMINI_LIVE_TEST=1 pnpm smoke:gemini --code-execution --disconnect-once
# 实际调用 URL Context 读取官方页面，再从本地历史复述页面事实。
GEMINI_LIVE_TEST=1 pnpm smoke:gemini --url-context
```

Windows PowerShell：

```powershell
$env:GEMINI_LIVE_TEST = "1"
pnpm smoke:gemini
```

该脚本使用独立系统临时数据目录，核对完整原生历史重放和签名，报告只包含统计与 journal 位置，不输出凭据、签名或原生 payload。`pnpm test` 使用合成 fixture 与本地模拟 HTTP 服务，既不读取本地 `.env` 的密钥，也不访问外部模型端点。

2026-10-28 官方端点烟测：`gemini-4-argon` 的两轮均 completed，第一轮 1 个 Google Search call、4 条来源引用，两轮共 4 个带签名的原生 step；第二轮输入已核对为完整本地历史原样重放。该次 `store:false` 流的创建事件缺少初始 status，所有事件及终态均未提供 interaction ID；客户端保留 ID 缺省状态，用本地 turn ID 标识展示节点，不影响前台生成与续轮。真实端点上的停止、空闲超时和可见思考摘要尚未在本次烟测中验证。

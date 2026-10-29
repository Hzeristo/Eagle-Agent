# MAS Chat

本仓库实现本地聊天客户端，分别接入 OpenAI 原生 Responses 与 Gemini 原生 Interactions：保留推理摘要、托管工具进度和最终答案体验，不引入仓库扫描、补丁、测试、子代理与权限编排 harness。

当前状态：双后端接口、v2 stateless journal、独立事件 reducer、application service、集中配置和 CLI/Web 服务端已实现。OpenAI 已有真实 API 烟测记录；Gemini 已通过 AI Studio key 连接官方端点的 Argon 两轮烟测，验证了 Google Search、引用、签名重放和落盘。此样本未返回可见思考摘要，摘要的真实端点兼容性仍待验证。

## 已确定的方向

- TypeScript + Node.js 24，使用 pnpm workspace。
- 直接使用官方 `openai` JavaScript SDK；不使用 Agents SDK。
- Gemini 使用官方 `@google/genai@2.31.0` 与 Interactions API，默认模型 `gemini-4-argon`，前台流式生成并本地重放完整 steps 和签名。
- 核心是 UI 无关的 Responses runtime，UI 通过事件订阅接入。
- 没有隐式默认后端。OpenAI profile 的默认模型为 `gpt-6-astra`、effort 为 `max`；Gemini profile 的默认模型为 `gemini-4-argon`、thinking level 为 `medium`。
- 长任务优先使用 `background: true` 与 `stream: true`；端点明确拒绝 `background` 时可按全局策略重试一次 foreground。只有 background 模式支持断线后 `starting_after` 恢复。
- 所有请求强制 `store: false`；跨轮会话通过本地保存并原样重放全部 Responses input/output items 延续，不使用 `previous_response_id`。
- 第一阶段只允许 OpenAI 托管工具，如 `web_search` 和 `code_interpreter`；不提供本地 shell、文件系统、仓库读取、MCP 或子代理。
- 开发者提示词保持短小、可见、可编辑：首轮 `instructions` 为 base prompt 加 following cue，后续每轮只发送 following cue。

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
  runtime-openai/      RunController、Responses transport、事件归一化
  runtime-gemini/      Gemini Interactions、step 归并与原生历史重放
  backends/            配置到后端的装配与本地投影分派
  protocol/            UI 无关的事件和命令类型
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

将 `SESSION_ID` 和 `TURN_ID` 替换为实际 ID。脚本名后直接传入参数，不需要额外添加 `--`。Gemini 支持本地停止，不提供 attach 或后台恢复；CLI 的 `cancel` 用于同一服务进程可控制的运行，独立 CLI 进程运行中可按 Ctrl+C 中止。

## 最小 Web 前端

初始 Web 壳保持故意简单：Node 内置 HTTP 服务提供本地 API，浏览器使用原生 HTML/CSS/JS 和 SSE 消费 `NormalizedEvent`。它不在浏览器暴露 API key，也不重新实现 Responses reducer；会话 ID 保存在浏览器 localStorage，同时可以从本地 session 列表选择既有会话，刷新或切换时通过本地 journal 投影并在必要时调用 `attach` 恢复。

```sh
pnpm web
# 默认监听 http://127.0.0.1:8787
# 可用 MAS_CHAT_WEB_HOST / MAS_CHAT_WEB_PORT 覆盖监听地址和端口
```

当前 Web API 覆盖建会话、列出及读取脱敏会话投影、发送 turn、attach、cancel、retry、edit 和显式 fork。消息与输入预览支持 Markdown 和 inline LaTeX；重新生成与原位编辑在同一 session 内形成 sibling turn，显式 fork 则复制所选祖先路径并创建具有唯一 ID 的独立 session。失败或截断回答不会进入新分支的 replay history。远端 API 的 4xx/5xx、streaming error、`type: "error"` 事件以及没有 terminal event 就结束的流都会将当前 turn 终结为 failed，不会继续伪装成可 attach 的进行中响应；Web composer 提供停止生成入口。设置页、主题系统与更复杂的视觉设计仍等实际使用反馈后再决定。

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
| `MAS_CHAT_DEVELOPER_PROMPT` | 内置短 prompt | 会话首轮的公共提示词 |
| `MAS_CHAT_SESSION_FOLLOWING_INSTRUCTION` | 内置 continuation cue | 每轮发送的接续提示词 |

| OpenAI 配置 | Gemini 配置 | 含义 |
| --- | --- | --- |
| `OPENAI_API_KEY` | `GEMINI_API_KEY` | 只在使用对应后端时检查；不写入日志或配置输出 |
| `OPENAI_BASE_URL` | `GEMINI_BASE_URL` | 分别是 Responses API root 和 Interactions 服务根地址 |
| `OPENAI_MODEL` | `GEMINI_MODEL` | 默认分别为 `gpt-6-astra`、`gemini-4-argon` |
| `OPENAI_WEB_SEARCH` | `GEMINI_WEB_SEARCH` | 独立搜索开关，均默认为 true |

OpenAI 原生参数使用 `OPENAI_REASONING_EFFORT`、`OPENAI_REASONING_SUMMARY`、`OPENAI_TEXT_VERBOSITY`、`OPENAI_CODE_INTERPRETER` 和 `OPENAI_BACKGROUND_FALLBACK`。Gemini 原生参数使用 `GEMINI_THINKING_LEVEL`、`GEMINI_THINKING_SUMMARIES`、`GEMINI_MAX_OUTPUT_TOKENS` 和 `GEMINI_IDLE_TIMEOUT_MS`；不将两家的参数互相换算。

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

`GEMINI_BASE_URL` 是不带 API 版本的服务根地址；SDK 添加 `/v1beta/interactions`。Gemini 原生接口与 OpenAI `/v1/responses` 不同，兼容网关须显式支持 Interactions。thinking level 可选 `low/medium/high`，摘要可选 `auto/none`；输出上限为 1–65,536 token。首版仅开放 Google Search，code execution 和客户端工具均未启用。

`GEMINI_IDLE_TIMEOUT_MS` 默认为 300,000 毫秒，可设为 1–3,600,000 毫秒。它限制等待首次响应或下一条流事件的时间，不限制持续有事件的总运行时长。超时将中止当前连接并把本地 turn 标记为 failed，用户主动停止记录为 cancelled。CLI 和 smoke 的错误包含脱敏后的失败阶段、分类及可用的 HTTP 状态码/Google 错误码；不输出上游原始报错正文、凭据或请求 payload。

Google Search 引用会在回答下方显示为来源链接，刷新历史后保留；展示仅使用 http/https URL 和文字标题，不把工具原始结果、HTML 或签名交给前端。

新版不读取或迁移旧 `.chat-runtime` 会话；已有日志保留。如果你的 `.env` 仍明确设置 `MAS_CHAT_DATA_DIR=.chat-runtime`，请改为新的空目录。新格式 session 固定 provider/API/model，更改这些默认配置会应用于之后创建的会话。

替代 `OPENAI_BASE_URL` 至少必须支持 streaming Responses。事件的 `sequence_number` 作为恢复游标使用，只要求非负且向前推进，允许 provider 使用稀疏序号；若还支持 background streaming create、带 `starting_after` 的 streaming retrieve 和 cancel，客户端可提供完整长任务恢复；否则在全局 fallback 为 `on_unsupported` 时降级为不可恢复、不可通过服务端 API 取消的 foreground stream。仅兼容 Chat Completions 的代理仍不能运行本客户端。

标准 `pnpm cli` 与 `pnpm smoke:openai` 入口使用 Node 24 的 `--use-env-proxy`，因此会在系统设置 `HTTP_PROXY`、`HTTPS_PROXY` 或 `NO_PROXY` 时自动遵循这些代理变量；未设置代理时仍直接连接。

`store:false` 与 `stream:true` 是不可覆盖的边界。OpenAI 的 Background 是首选模式；foreground fallback 只在服务端以 400 明确报告 `Unsupported parameter: background` 时触发，不用于掩盖鉴权、限流、模型或网络错误。

## API 烟测

```bash
OPENAI_LIVE_TEST=1 pnpm smoke:openai
```

两家的真实烟测都必须显式 opt-in 且存在对应密钥；默认跳过。OpenAI 脚本依次验证脱敏配置、`/models`、Responses stream、托管工具事件、terminal output 和本地 journal。当前真实烟测记录到 background 被兼容端点拒绝后成功降级为 foreground，Web Search、引用、SSE 序列与 terminal 落盘均正常。该次响应未返回 reasoning output item，因此此端点的 reasoning summary 与 encrypted reasoning 兼容性仍未得到验证。

Gemini 提供独立的两轮 smoke。默认跳过；必须显式 opt-in 且配置 `GEMINI_API_KEY`，才会调用真实端点并产生 API 用量。

```bash
GEMINI_LIVE_TEST=1 pnpm smoke:gemini
```

Windows PowerShell：

```powershell
$env:GEMINI_LIVE_TEST = "1"
pnpm smoke:gemini
```

该脚本使用独立系统临时数据目录，核对完整原生历史重放和签名，报告只包含统计与 journal 位置，不输出凭据、签名或原生 payload。`pnpm test` 使用合成 fixture 与本地模拟 HTTP 服务，既不读取本地 `.env` 的密钥，也不访问外部模型端点。

2026-10-28 官方端点烟测：`gemini-4-argon` 的两轮均 completed，第一轮 1 个 Google Search call、4 条来源引用，两轮共 4 个带签名的原生 step；第二轮输入已核对为完整本地历史原样重放。该次 `store:false` 流的创建事件缺少初始 status，所有事件及终态均未提供 interaction ID；客户端保留 ID 缺省状态，用本地 turn ID 标识展示节点，不影响前台生成与续轮。真实端点上的停止、空闲超时和可见思考摘要尚未在本次烟测中验证。

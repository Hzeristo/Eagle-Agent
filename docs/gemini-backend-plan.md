# Gemini 后端增量方案

状态：已实现四批及后台恢复代码；2026-10-28 通过 Argon 搜索两轮烟测；2026-10-29 通过代码运行、主动断流后取回、续轮重放及真实服务端取消验证。超过十分钟的后台任务与可见思考摘要仍待单独验收。

调研日期：2026-10-28。依据 Google 官方文档及 `@google/genai@2.31.0` 发布包的 TypeScript 声明，未调用 Gemini API。

## 1. 建议与范围

新增 Gemini 原生 Interactions 后端，首个模型为 `gemini-4-argon`。保留当前 OpenAI Responses 后端；共用 session 用例、journal 外层与界面事件，两个后端分别负责自己的请求、事件归并、原生历史和投影。

当前提供文本聊天、可见思考摘要、Google Search、显式开启的 Code Execution 和 URL Context、引用、本地历史续轮、retry/edit/fork，以及后台任务取回和服务端取消。2026-10-29 将新请求改为 `store:true`、`background:true`，完整本地历史仍不通过 `previous_interaction_id` 串联。同日按用户授权新增 opt-in 本地公共网页读取函数；不增加多模态输入、托管 agent、MCP 或通用 shell/文件工具。

本地工具由独立 `@mas-chat/web-tools` 提供 `fetch_page/find_document/read_document`，`GEMINI_LOCAL_WEB_TOOLS=true` 后由工厂注入。requires_action 为问答中间状态，函数结果落盘后以完整原生 steps 创建下一段 Interaction。journal v2 的 interaction.input/tool.result 表示段边界与可信结果；每段分别恢复任务和游标，未知创建结果不自动重发。完整设计与边界见 technical-route.md 的 2026-10-29 决策。

本次直接采用新的 journal 格式和数据目录，不实现旧 session 的兼容读取、续写或迁移。已有日志原样保留；OpenAI 功能继续做回归验证，新版本创建的 OpenAI 与 Gemini 会话使用同一套公共基础设施。

## 2. 已核实的 SDK 与协议

| 项目 | 结论 |
| --- | --- |
| JavaScript SDK | 官方 `@google/genai`；此次核对的版本为 `2.31.0`，实现时固定版本并写入 pnpm lockfile |
| SDK 方法 | `GoogleGenAI.interactions.create(request, options)`；`stream:true` 返回异步可迭代事件流 |
| 原生 HTTP | `POST /v1beta/interactions`，API key 通过 `x-goog-api-key` 发送 |
| Argon 模型 | `gemini-4-argon`；thinking level 为 `low/medium/high`，官方默认是 `medium` |
| 请求格式 | `input`、`system_instruction`、`generation_config`、`tools`，Interactions 字段使用 snake_case |
| 本地历史 | 后台任务 `store:true`，每次仍发送完整本地原生 steps；不发送 `previous_interaction_id` |
| 流协议 | `interaction.created/status_update/completed` 和 `step.start/delta/stop`，另有 error |
| 思考状态 | `thought.summary` 和 `thought.signature`；内置工具的 call/result 也可能带 signature，必须完整重放 |
| 托管搜索 | `tools: [{ type: "google_search" }]`；保留 call、result、签名与正文引用 |
| 代码运行 | `tools: [{ type: "code_execution" }]`；保存 `code_execution_call.arguments` 和 `code_execution_result.result/is_error` 及签名，由 Google 完成运行和结果反馈 |
| 指定网址读取 | `tools: [{ type: "url_context" }]`；保存 `url_context_call.arguments.urls`、result 网址/读取状态、`is_error` 及签名，可与搜索、代码运行同时启用 |
| 前台限制 | `store:false` 不能配合 background；Argon 前台 `max_output_tokens` 至多 65,536，包含思考和可见输出 |

示意请求如下。`history`、`instructions` 和事件持久化由后端负责，示例不是一个已经实现的 CLI：

```ts
import { GoogleGenAI, type Interactions } from "@google/genai";

const client = new GoogleGenAI({
  apiKey: config.apiKey,
  httpOptions: { apiVersion: "v1beta" },
});

const userStep: Interactions.UserInputStep = {
  type: "user_input",
  content: [{ type: "text", text: prompt }],
};

const request = {
  model: config.model,
  input: [...history, userStep],
  system_instruction: instructions,
    store: true,
    background: true,
  stream: true,
  generation_config: {
    thinking_level: "medium",
    thinking_summaries: "auto",
    max_output_tokens: 65_536,
  },
  tools: [
    ...(config.webSearch ? [{ type: "google_search" as const }] : []),
    ...(config.codeExecution ? [{ type: "code_execution" as const }] : []),
    ...(config.urlContext ? [{ type: "url_context" as const }] : []),
  ],
} satisfies Interactions.InteractionCreateParams.CreateModelInteractionParamsStreaming;

const events = await client.interactions.create(request, {
  signal,
  retries: { strategy: "none" },
});

for await (const event of events) {
  await persistAndReduce(event);
}
```

`persistAndReduce` 表示先将 SDK 原生事件持久化，再投影和发布 UI 事件。不要持久化 SDK 的 HTTP response/headers 包装对象。API key 与签名都不能输出到烟测报告；签名作为必要的原生历史只存放在本地、已忽略的 journal 中。

## 3. 与现有代码的连接点

改造前的 `ResponsesTransport.create` 参数是 OpenAI SDK 类型；`RunController`、history 和 reducer 也理解 Responses 专有结构。因此增加 Gemini 不能只替换一个 transport。

改造前的 `SessionService.promptInput` 直接构造 OpenAI input item，storage 从 `response.*` 事件推断状态，Web 的 `session-view` 只解析 `message` items。当前已分别通过后端输入构造、显式状态外层和后端投影解除这些位置对 OpenAI 格式的假设。

建议的目录增量：

```text
packages/
  protocol/             后端标识、最小 RunBackend 契约、新 journal 外层与展示事件
  runtime-openai/              现有 OpenAI 实现及 RunBackend 适配
  runtime-gemini/       新增：SDK transport、request、reducer、history、projection
  storage/              新格式文件日志、flush 与原子写入
  application/          会话、进程租约、运行所有权及 continue/retry/edit/fork
  backends/             具体后端工厂、配置分派与纯本地投影分派
  config/               OpenAI/Gemini 分别校验的配置联合类型
apps/
  cli/                  后端工厂、配置输出和 Gemini smoke 入口
  web/                  后端工厂和 session 投影接线
```

第一批需要同时整理公共层和 OpenAI 的装配入口，并非新增一个 Gemini transport 即可完成。公共边界稳定后，Gemini 的请求、事件归并和原生重放可在独立模块内实现，OpenAI 的对应实现独立维护。

| 基础设施 | 复用边界 |
| --- | --- |
| 文件日志、flush、原子写入、进程租约 | 复用现有机械实现，数据结构切换到新 journal 外层 |
| 会话管理、运行注册表、所有权 | 由 application 共用，通过后端接口运行和停止 |
| 分支关系与 turn 路径选择 | 提取到 protocol 的纯函数，application 与两家 runtime 共用 |
| 原生历史构造 | 各后端将选定路径组装为自己的 API 输入，保留全部原生结构 |
| CLI、HTTP/SSE 与展示事件 | 共用入口和事件协议，历史内容通过后端投影 |
| 请求参数、SDK 类型、流归并、工具及终态解释 | 各后端分别实现，公共层不解释原始 provider 事件 |

`RunBackend` 的最小职责为：接收用户输入与所选 turn 路径、运行并产生 `NormalizedEvent`、停止当前运行、投影历史。契约定义在不依赖 SDK 的 protocol 中；application、config 和 storage 通过该契约与公共类型接线，不依赖 OpenAI 或 Gemini SDK 类型。Gemini 模块无需导入 OpenAI runtime。

后台 attach 是可选能力，Gemini 首版不提供。OpenAI 现有 `RunController` 包一层实现该契约，保留现有生成行为。只提取已经明确共用的功能，不建立第三方统一模型框架或预设大量未来后端能力。

## 4. 必须在第一轮设计中明确的规则

### 新 journal 与旧数据隔离

增加 v2 journal 外层，以 `provider`、`api` 为判别字段，承载各家的原生 payload：

```ts
type SessionBinding =
  | { provider: "openai"; api: "responses"; model: string }
  | { provider: "gemini"; api: "interactions"; model: string };

// binding 持久化在 session.created；turn.input/output.items 保存该协议的原生对象。
// Gemini 数组元素就是原生 Step；外层统一字段名不会改变原生结构。
```

外层保存 turn lineage、实际模式、应用状态与本地事件序号；内层保留原生内容。storage 接收后端解释出的应用状态，不再解析 `response.*` 或 Gemini 原始事件以推导公共状态。

新格式标记为 v2，新版默认数据目录为 `.chat-runtime-v2`。旧 `.chat-runtime` 与用户配置的其它历史目录原样保留，不自动重写、迁移、列出或接续其中的旧 session；v2 版本号不代表要提供 v1 兼容层。

若 `MAS_CHAT_DATA_DIR` 显式指向旧格式目录，应在写入会话记录前检查版本，并提示改用新目录，拒绝把 v2 记录追加到旧 journal。只覆盖新格式的 metadata 重建、续轮与分支行为，以及旧格式目录被拒绝且未被修改的测试；不增加混合版本读取或迁移测试。合成 fixture 可更新到新格式，不把用户真实日志放进 Git。

### 会话绑定与配置

新版 session 保存 provider/API/model 绑定。全局后端开关只决定新会话默认值；同一新格式下已创建的会话继续路由到原后端，不能因为切换 `.env` 就把 OpenAI items 发给 Gemini。首版跨 provider 或模型切换通过新建 session 完成；日后如支持原生兼容的模型切换，必须显式执行并记录。

配置建议：

```dotenv
MAS_CHAT_BACKEND=gemini
MAS_CHAT_DATA_DIR=.chat-runtime-v2
GEMINI_API_KEY=your-local-key
GEMINI_MODEL=gemini-4-argon
GEMINI_THINKING_LEVEL=medium
GEMINI_THINKING_SUMMARIES=auto
GEMINI_MAX_OUTPUT_TOKENS=65536
GEMINI_IDLE_TIMEOUT_MS=1800000
GEMINI_WEB_SEARCH=true
GEMINI_CODE_EXECUTION=false
```

两家配置并列加载，没有隐式默认 backend。新会话通过显式选择确定后端；已有会话保持绑定。`OPENAI_*` 和 `GEMINI_*` 分别校验，不映射推理档位；旧的通用字段及前缀别名已移除。

保留 `.env > process environment > defaults` 的优先级。API key 按所选 session 后端按需读取，只进入对应 SDK。可提供独立 `GEMINI_BASE_URL` 和 API version 配置，但需校验原生路径及代理行为，不能复用现有 `OPENAI_BASE_URL` 推断 Gemini 接口可用性。

首版沿用现有两层 prompt 的产品语义，分别构建 Gemini 每次请求的 `system_instruction` 并保存实际快照；不把它伪装成 OpenAI developer message，也不额外增加隐藏 prompt。其续轮效果需要真实两轮测试。

### 事件归并、签名和终态

Gemini 需要专门的 step assembler：按 index 保存 `step.start` 的初始内容，再合并 delta，最后在 `step.stop` 封存。不能只拼正文或只保存摘要，也不能假设 `interaction.completed` 自带完整 steps；官方流示例的终态仅包含 interaction 元数据和 usage。

加固后的归并规则：终态提供原生 steps 时，以终态显式字段覆盖流式状态，并保留省略的顶层原生字段（尤其签名），允许摘要/正文分段改变；仍拒绝 step 身份冲突和与已显示文本冲突的终态。原生工具字段不再通用拼接字符串；多次工具数组更新存在语义歧义时，须由终态快照消解，否则失败封存。旁路元数据允许先于 interaction ID 到达，原样落盘但不向 UI 发布。

保留全部完整 steps，包括空摘要的 thought、签名、工具 call/result、annotations。下一轮按顺序构造“旧 user_input + 完整模型 steps + 新 user_input”。失败、截断和取消的 partial output 用于展示，不当作成功历史重放。

| Gemini 数据 | 应用处理 |
| --- | --- |
| `thought_summary` | 映射为 reasoning 展示增量；不把签名发送到 UI |
| `thought_signature` / 工具签名 | 归并到原生 step 并落盘，不渲染、不解密 |
| `model_output` 的 text | 映射为 assistant_text；native 无 phase 时保留 unknown，CLI 仍将普通回答输出到 stdout |
| Google Search call/result | 映射为工具活动，同时保留查询、结果、call ID、错误和签名 |
| Code Execution call/result | 映射为工具活动；保存脚本 language/code、结果、call ID 和签名，`is_error` 单独映射工具失败，不使整个回答自动失败 |
| URL Context call/result | 映射为工具活动；保存 urls、每个网址的读取状态、call ID、原生扩展字段及签名，引用沿用 model output annotations |
| 文本 annotations | 映射为引用展示，保留原生定位与来源 |
| usage | 单独保留 Google 原始统计，不套用 OpenAI token 字段含义 |

`interaction.completed` 表示流完成，不等于 `status:"completed"`。必须读取实际 status：completed/failed/incomplete/cancelled 分别处理；budget_exceeded 映射 incomplete 并保留原始原因；requires_action 在首版报“未支持的客户端工具”，不能执行本地工具或把它记为成功。

未知可选元数据保留原始事件并跳过 UI 投影；如果未知内容 delta 导致无法完整重建原生 step，必须标记为不可安全重放，不能悄悄丢弃后开启下一轮。

### 本地事件序号、停止和中断

Google `event_id` 是字符串游标，不能转换成 OpenAI 的非负数字 `sequence_number`。v2 外层用本地 `eventIndex` 保证落盘及 UI 投影幂等，原生 cursor 另存；展示层区分本地序号和 provider 恢复游标。

Gemini 新 turn 使用 background streaming，支持 attach 与服务端取消。流连接丢失时查询同一个任务，有游标则恢复流，缺少游标则查询输出快照；读取错误不自动创建第二次生成，也不把未知远端结果写成失败。没有 ID 的旧前台 turn 仍不支持恢复。用户重试复用同一分支机制，并先取消仍在远端运行的任务。

## 5. 建议开发批次与验收

| 批次 | 修改范围 | 可独立验收的结果 |
| --- | --- | --- |
| 1：公共边界整理 | 更新 AGENTS/technical-route 的单厂商边界；增加 provider/session 绑定、新 journal 与数据目录、最小 RunBackend 接口；提取公共分支路径逻辑并接好 OpenAI | 保留现有 OpenAI 功能基线，相关合成 fixture 更新为新格式；验证新格式续轮与分支，以及旧目录拒绝写入；此批同时涉及公共层和 OpenAI 接线 |
| 2：Gemini 原生内核 | 新建 runtime-gemini，固定 SDK；request/transport、step assembler/reducer、native replay、状态映射和本地停止 | 用合成 SSE fixture 验证摘要、签名、工具签名、正文、引用、usage、空摘要、终态缺 steps、异常 EOF、停止与完成竞争；重放不丢字段、不重复文本 |
| 3：CLI 验收 | config 判别联合、后端工厂、CLI new/continue 及共享 retry/edit/fork 用例与显式 Gemini smoke 开关 | 在独立临时数据目录完成无前端两轮测试；确认第二轮请求原样含第一轮签名；搜索引用、停止、异常与本地落盘通过；无 Gemini key 时完全跳过 live 测试 |
| 4：Web 服务接线 | 通过同一后端工厂处理会话；session-view 按后端投影；展示事件增加 provider/本地 eventIndex | 使用服务端 HTTP/SSE 集成测试验证 Gemini 创建、续轮、停止与历史读取；验证新格式 OpenAI 会话仍走原后端；界面只接收脱敏投影 |

首个交付里程碑为批次 1—3：可通过 CLI 选择 Gemini，完成 Argon 两轮原生历史对话。第一批完成后，两家后端共用基础设施，第二批的 Gemini 协议实现可独立推进，第三、四批主要处理公共入口的接线和验收。

当前实现已通过原生 SDK 连接本地模拟端点的 CLI new/continue/retry/edit/fork、进程重启后签名重放，以及 HTTP/SSE 历史投影和本地停止验证。`pnpm smoke:gemini` 默认跳过，仅在 `GEMINI_LIVE_TEST=1` 且 key 已配置时运行，使用独立临时目录保留证据。

2026-10-28 真实验收：AI Studio key 连接 `generativelanguage.googleapis.com`，`gemini-4-argon/medium` 两轮均 completed；第一轮 1 个 Google Search call、4 条来源引用，两轮共 4 个带签名的原生 step，第二轮请求已核对为完整本地历史重放。样本没有可见 thought summary，未实测真实端点上的停止或空闲超时，因此不扩大这些能力的实测结论。

2026-10-29 代码运行真实验收：Argon 两轮 completed，第一轮实际触发 1 个 `code_execution_call` 和 1 个 `code_execution_result`，SHA-256 输出与本地标准库计算一致；第二轮正确复述结果，完整原生历史重放已核对。共 3 个带签名 step，代码及输出仅保留在临时 journal；该测试未触发搜索，不据此声称已实测同轮交替调用搜索与代码。

真实流与 SDK 声明存在一个差异：此次 `store:false` 的创建事件没有 status，整条流及终态均没有 interaction ID。客户端以 queued 作为缺少初始 status 时的应用状态，不虚构 provider ID；step 展示身份始终使用本地 turn ID，日志 output 允许没有 responseId。新增 `stateless-no-id.jsonl` 合成 fixture 保留该事件形态，使用合成签名与 token 统计，覆盖原生 SDK 接线及跨进程两轮重放。

Web 接线已完成。2026-10-29 增加 `GEMINI_CODE_EXECUTION` 显式开关（默认 false），request 同时支持 search/code。工具原生 step 通过现有 reducer/落盘/历史重放通路处理；CLI/Web 复用工具进度，不增加执行器。合成 fixture 覆盖脚本出错后修正、终态省略 steps、终态仅有快照、重复事件、签名重放及跨进程续轮。function/MCP/agent 接口仍不自动启用。

所有构建和验证命令沿用 Node.js 24、pnpm、跨平台脚本。Gemini SDK 继承代理、超时、中止和禁止自动重试的行为要单独验证，不能仅凭现有 OpenAI 烟测推断。live 测试必须同时满足显式 opt-in 与 Gemini key 存在；不打印 key、headers、签名或完整 native payload。

当前加固增加首个响应/相邻事件的空闲超时（默认 30 分钟、可配置），并验证连接打开但没有事件时会失败收敛。CLI 和 smoke 保留脱敏后的分类、阶段与可用的 HTTP/Google 错误码，禁止打印上游原始错误正文；错误事件本身也脱敏落盘。来源链接在流式和历史投影中保留，只向浏览器提供安全 URL 与文字标题。

## 6. 官方依据

- [Argon 与当前推荐接口](https://ai.google.dev/gemini-api/docs/latest-model)
- [Interactions：steps、stateless 与 store/background 限制](https://ai.google.dev/gemini-api/docs/interactions-overview)
- [Streaming：事件、step 归并与终态格式](https://ai.google.dev/gemini-api/docs/streaming)
- [Thinking：档位、摘要、签名重放与前台 token 上限](https://ai.google.dev/gemini-api/docs/thinking)
- [官方 JavaScript SDK v2.31.0 发布记录](https://github.com/googleapis/js-genai/releases/tag/v2.31.0)


## 7. 2026-10-29：配置与 SDK 装配规范化

配置统一为 `AppConfig.providers.openai/gemini`，一次读取两家 readonly profile；`selectedBackend` 只保留用户的明确选择，缺省时不选择供应商。删除单家配置 union、按 backend/model 重载的 loader、运行时补加载回调、供应商参数转换 policy，以及旧字段别名和迁移检测。密钥仅在构造所选后端时检查。

原 `runtime` 更名为 `runtime-openai`。两家分别提供 `createOpenAIBackend`、`createGeminiBackend`，只接收显式配置和持久化依赖；内部拥有 SDK、transport、controller 与原生参数，对外直接返回 `RunBackend` 实现。模块根入口不导出 client/transport/controller 构造类。公共 `BackendStartOptions` 不再携带 model 或任意 JSON parameters，原生设置由绑定 provider/API/model 的工厂闭包持有，不能从逐次调用中覆盖。

配置注入、session 读取进入 client、client 结果落盘三条链路分别至多校验一次。后端接收已加载的 `RunSession`；storage 在数据目录独占期间复用可信快照，写入不重新解析 journal。Gemini 的历史展示直接投影已接收事件，不再重跑 assembler；事件去重和协议校验只在流入口执行。实际调用次数纳入长期回归测试。

`backends` 只按完整绑定创建和缓存实例，不导入 SDK、不解析环境、不返回供应商参数 policy。application/storage 的 OpenAI 默认绑定与停止的 Gemini 特判已删除；createSession 必须取得显式绑定。CLI、Web 和诊断均使用正式工厂；独立诊断仅在 runtime 内接触 SDK。Web 后端选择只创建新会话，不转换既有原生历史。


2026-10-29 清理补充：内部模块信任配置、journal 与 reducer 的已解析结果；绑定和推理参数不再逐层复核，工厂移除防御性冻结和转发包装。历史重放共用 `buildNativeHistory`，保留外部 API 事件验证和并发状态判断。迁移/冻结/参数注入等过程性测试已移除，用户行为和真实协议差异的回归继续保留。

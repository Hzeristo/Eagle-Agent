import {
  analyzeTurn,
  resolveCanonicalToolName,
  type AssistantMessagePhase,
  type BackendProvider,
  type ResolvedTurn,
  type SourceCitation,
  type ToolActivityDescriptor,
  type ToolStatus,
} from "@mas-chat/protocol";

export type ToolIconKind =
  | "search"
  | "index"
  | "book"
  | "globe"
  | "code"
  | "tool";

export type ToolDisplayPhase = "active" | "done" | "failed";

export interface SplitReasoningResult {
  expandable: boolean;
  text: string;
  title: string;
}

export interface ToolDisplayDescription {
  detail?: string;
  errorText?: string;
  icon: ToolIconKind;
  title: string;
}

export interface DescribeToolActivityOptions {
  descriptor?: ToolActivityDescriptor;
  name?: string;
  phase: ToolDisplayPhase;
  toolType: string;
}

export type TurnProcessStep =
  | {
      expandable: boolean;
      id: string;
      kind: "reasoning";
      text: string;
      title: string;
    }
  | {
      detail?: string;
      errorText?: string;
      icon?: ToolIconKind;
      id: string;
      kind: "tool";
      status: ToolStatus;
      title: string;
      toolType: string;
    };

export interface WebTurnProjection {
  assistantMessages: Array<{
    citations?: SourceCitation[];
    id: string;
    phase: AssistantMessagePhase;
    text: string;
  }>;
  processSteps?: TurnProcessStep[];
  userText: string;
}

function clampText(text: string, maxChars: number): string {
  const normalized = text.replace(/\s+/g, " ").trim();
  if (normalized.length <= maxChars) return normalized;
  return `${normalized.slice(0, Math.max(1, maxChars - 1)).trimEnd()}…`;
}

function stripInlineMarkdown(text: string): string {
  return text
    .replace(/^#{1,6}\s+/, "")
    .replace(/^[-*+]\s+/, "")
    .replace(/\*\*([^*]+)\*\*/g, "$1")
    .replace(/__([^_]+)__/g, "$1")
    .replace(/`([^`]+)`/g, "$1")
    .trim();
}

function extractFirstClause(text: string, maxChars: number): string {
  const clean = stripInlineMarkdown(text);
  if (clean.length <= maxChars) return clean;
  const punctuation = /[。！？!?；;]|(?:\.\s)/g;
  for (const match of clean.matchAll(punctuation)) {
    const end = (match.index ?? 0) + match[0].trimEnd().length;
    if (end >= 8 && end <= maxChars) {
      return clean.slice(0, end).trim();
    }
  }
  return clampText(clean, maxChars);
}

export function visualToolPhase(
  toolType: string,
  status: string,
): ToolDisplayPhase {
  if (status === "failed") return "failed";
  if (toolType === "function_call") return "active";
  if (status === "completed") return "done";
  return "active";
}

export function splitReasoningHeadline(
  raw: string,
  allowBodyExpand: boolean,
): SplitReasoningResult {
  const trimmed = raw.trim();
  if (!trimmed) {
    return {
      title: "正在梳理思路…",
      text: "",
      expandable: false,
    };
  }

  const boldHeadingMatch =
    /^\*\*([^*\n]{1,96})\*\*[ \t:：—-]*(?:\r?\n+)?([\s\S]*)$/.exec(trimmed);
  if (boldHeadingMatch) {
    const rawHeadline = stripInlineMarkdown(boldHeadingMatch[1] ?? "");
    const remainder = (boldHeadingMatch[2] ?? "").trim();
    const title = clampText(rawHeadline || "思考脉络", 72);
    if (!allowBodyExpand || !remainder) {
      return { title, text: "", expandable: false };
    }
    return { title, text: remainder, expandable: true };
  }

  const lines = trimmed
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line.length > 0);
  const firstLine = lines[0] ?? trimmed;
  const restLines = lines.slice(1).join("\n").trim();

  if (!allowBodyExpand) {
    return {
      title: extractFirstClause(firstLine, 80),
      text: "",
      expandable: false,
    };
  }

  if (restLines.length > 0) {
    const cleanFirst = stripInlineMarkdown(firstLine);
    const clamped = cleanFirst.length > 72;
    return {
      title: clampText(cleanFirst, 72),
      text: clamped ? trimmed : restLines,
      expandable: true,
    };
  }

  const cleanSingle = stripInlineMarkdown(firstLine);
  if (cleanSingle.length > 72) {
    return {
      title: extractFirstClause(cleanSingle, 68),
      text: trimmed,
      expandable: true,
    };
  }

  return {
    title: cleanSingle,
    text: "",
    expandable: false,
  };
}

function formatWorkPageTitle(raw: string): string {
  let candidate = raw.trim();
  if (/^https?:\/\//i.test(candidate)) {
    try {
      const parsed = new URL(candidate);
      const titleParam = parsed.searchParams.get("title");
      if (titleParam) {
        candidate = titleParam;
      } else {
        const prefix = "/project/index.php/";
        if (parsed.pathname.startsWith(prefix)) {
          candidate = decodeURIComponent(parsed.pathname.slice(prefix.length));
        }
      }
    } catch {
      // Keep original string if malformed URL.
    }
  }
  candidate = candidate.replaceAll("_", " ").trim();
  const segments = candidate
    .split(":")
    .map((part) => part.trim())
    .filter((part) => part.length > 0);
  if (segments.length <= 1) {
    return clampText(candidate || "未命名篇章", 36);
  }
  if (segments.length === 2) {
    const joined = `${segments[0]} · ${segments[1]}`;
    return joined.length <= 36
      ? joined
      : clampText(segments[1] ?? joined, 36);
  }
  return clampText(segments.slice(1).join(" · "), 38);
}

function formatUrlLabel(raw: string): string {
  try {
    const parsed = new URL(raw.trim());
    const host = parsed.hostname.replace(/^www\./i, "");
    const cleanPath = decodeURIComponent(parsed.pathname).replace(/\/+$/, "");
    if (!cleanPath || cleanPath === "/") return host;
    const tail = cleanPath.split("/").filter(Boolean).at(-1) ?? "";
    return tail ? clampText(`${host}/${tail}`, 36) : host;
  } catch {
    return clampText(raw, 32);
  }
}

function formatQueriesPreview(queries: readonly string[]): string {
  const preview = queries
    .slice(0, 2)
    .map((q) => clampText(q, 18))
    .join(" / ");
  return queries.length > 2 ? `${preview} 等 ${queries.length} 词` : preview;
}

function formatLineSpan(d: ToolActivityDescriptor | undefined): string {
  if (!d) return "";
  if (d.startLine !== undefined && d.endLine !== undefined) {
    return d.startLine === d.endLine
      ? `第 ${d.startLine} 行`
      : `第 ${d.startLine}–${d.endLine} 行`;
  }
  if (d.startLine !== undefined && d.startLine > 1) {
    return `自第 ${d.startLine} 行起`;
  }
  return "";
}

function summarizeFailure(d: ToolActivityDescriptor | undefined): {
  detail: string;
  errorText: string;
} {
  const code = d?.errorCode;
  const rawMsg = d?.errorMessage;

  if (code === "preempted") {
    return {
      detail: "已转向新指令",
      errorText: "该次未完成的工具调用已被轮内转向指令截断闭合，前序已核实上下文完整保留。",
    };
  }
  if (code === "tool_budget_exceeded") {
    return {
      detail: "已达单轮翻阅上限",
      errorText:
        "已触及单轮本地工具翻阅预算上限（避免无休止遍历无关支线），系统已提示模型基于当前收集到的原文证据直接收束作答。",
    };
  }
  if (
    code === "fetch_failed" ||
    code === "not_found" ||
    code === "http_status"
  ) {
    return {
      detail: "页面不存在或不可达",
      errorText: `未能读取目标页面（可能该编号篇章不存在、链接失效或源站响应超时）：${rawMsg ?? "请求未成功"}`,
    };
  }
  if (code === "arguments" || code === "range") {
    return {
      detail: "参数或行号越界",
      errorText: `工具调用参数或行号范围超出文档边界：${rawMsg ?? "参数无效"}`,
    };
  }
  if (
    code === "blocked_url" ||
    code === "unsupported_content_type" ||
    code === "too_large"
  ) {
    return {
      detail: "地址或格式受限",
      errorText: `目标页面受公网安全边界、正文体积或内容类型限制：${rawMsg ?? "禁止读取"}`,
    };
  }

  if (d?.failedCount !== undefined && d.failedCount > 0) {
    const failedTargets = (d.failedTargets ?? []).map(formatWorkPageTitle);
    const targetPreview =
      failedTargets.length > 0
        ? `${failedTargets.slice(0, 5).join("、")}${failedTargets.length > 5 ? ` 等 ${failedTargets.length} 篇` : ""}`
        : `${d.failedCount} 处目标`;
    return {
      detail: `${d.failedCount} 篇未能读取`,
      errorText: `未能读取以下请求条目（通常为空号章节或源站不可达）：${targetPreview}。`,
    };
  }

  if (rawMsg) {
    return {
      detail: clampText(rawMsg, 26),
      errorText: code ? `[${code}] ${rawMsg}` : rawMsg,
    };
  }
  return {
    detail: "读取未完成",
    errorText: "该次工具调用未能返回有效结果，模型已收到状态反馈。",
  };
}

function summarizeSearchMatches(d: ToolActivityDescriptor | undefined): {
  detail?: string;
  errorText?: string;
} {
  if (!d || d.matchCount === undefined) return {};
  const hitDocs = d.hitDocCount ?? 0;
  const baseDetail =
    d.matchCount === 0
      ? "未见直接命中"
      : hitDocs > 1
        ? `在 ${hitDocs} 篇中命中 ${d.matchCount} 处`
        : `命中 ${d.matchCount} 处`;

  const skippedCount = d.failedCount ?? 0;
  if (skippedCount === 0) {
    return { detail: baseDetail };
  }

  const skippedTargets = (d.failedTargets ?? []).map(formatWorkPageTitle);
  const preview =
    skippedTargets.length > 0
      ? `${skippedTargets.slice(0, 6).join("、")}${skippedTargets.length > 6 ? ` 等 ${skippedTargets.length} 篇` : ""}`
      : `${skippedCount} 项`;
  return {
    detail: `${baseDetail}（跳过 ${skippedCount} 篇空号）`,
    errorText: `批量寻检中有 ${skippedCount} 个请求页面不存在或无法读取，已自动跳过：${preview}。`,
  };
}

function describeBakaTsuki(
  d: ToolActivityDescriptor | undefined,
  phase: ToolDisplayPhase,
): ToolDisplayDescription {
  const action = d?.action;
  if (!action) {
    const failure = phase === "failed" ? summarizeFailure(d) : undefined;
    return {
      icon: "book",
      title:
        phase === "active"
          ? "正在翻阅 Baka-Tsuki 文库…"
          : phase === "failed"
            ? "翻阅 Baka-Tsuki 文库受阻"
            : "翻阅了 Baka-Tsuki 文库",
      ...(failure ? failure : {}),
    };
  }

  if (action === "search") {
    const query = d?.query ? clampText(d.query, 28) : "相关书目";
    if (phase === "failed") {
      return {
        icon: "search",
        title: `查找书目《${query}》未果`,
        ...summarizeFailure(d),
      };
    }
    const detail =
      phase === "done" && d?.resultCount !== undefined
        ? d.resultCount > 0
          ? `找到 ${d.resultCount} 条书目`
          : "未见匹配书目"
        : undefined;
    return {
      icon: "search",
      title:
        phase === "active"
          ? `正在书架中查找《${query}》…`
          : `在书架中查找《${query}》`,
      ...(detail ? { detail } : {}),
    };
  }

  if (action === "index") {
    const page = d?.page ? formatWorkPageTitle(d.page) : "作品主页";
    if (phase === "failed") {
      return {
        icon: "index",
        title: `翻看《${page}》目录受阻`,
        ...summarizeFailure(d),
      };
    }
    let detail: string | undefined;
    if (phase === "done" && d) {
      if (d.subpageCount && d.subpageCount > 0) {
        detail = `收录 ${d.subpageCount} 篇子页`;
      } else if (d.sectionCount && d.sectionCount > 0) {
        detail = `共 ${d.sectionCount} 节目录`;
      }
    }
    return {
      icon: "index",
      title:
        phase === "active"
          ? `正在翻看《${page}》的目录与篇章结构…`
          : `翻看《${page}》的目录与篇章结构`,
      ...(detail ? { detail } : {}),
    };
  }

  const pages = d?.pages ?? [];
  const queries = d?.queries ?? [];
  const view = d?.view ?? "content";

  if (queries.length > 0) {
    const qPreview = formatQueriesPreview(queries);
    const scope =
      pages.length > 1
        ? `${pages.length} 节文本`
        : pages[0]
          ? `《${formatWorkPageTitle(pages[0])}》`
          : "篇章文本";
    if (phase === "failed") {
      return {
        icon: "search",
        title: `在${scope.startsWith("《") ? scope : ` ${scope}`}中寻检「${qPreview}」受阻`,
        ...summarizeFailure(d),
      };
    }
    const outcome = phase === "done" ? summarizeSearchMatches(d) : {};
    const spacePrefix = scope.startsWith("《") ? scope : ` ${scope}`;
    return {
      icon: "search",
      title:
        phase === "active"
          ? `正在${spacePrefix}中寻检「${qPreview}」…`
          : `在${spacePrefix}中寻检「${qPreview}」`,
      ...(outcome.detail ? { detail: outcome.detail } : {}),
      ...(outcome.errorText ? { errorText: outcome.errorText } : {}),
    };
  }

  const rawPage = pages[0] ?? "";
  const pageLabel = rawPage ? formatWorkPageTitle(rawPage) : "章节原文";
  if (phase === "failed") {
    return {
      icon: /scriptchart/i.test(rawPage) || view !== "content" ? "index" : "book",
      title: `细读《${pageLabel}》受阻`,
      ...summarizeFailure(d),
    };
  }

  if (view === "links") {
    return {
      icon: "index",
      title:
        phase === "active"
          ? `正在整理《${pageLabel}》的章节链接…`
          : `整理《${pageLabel}》的章节链接`,
    };
  }
  if (view === "headings") {
    return {
      icon: "index",
      title:
        phase === "active"
          ? `正在浏览《${pageLabel}》的章节大纲…`
          : `浏览《${pageLabel}》的章节大纲`,
    };
  }

  const span = formatLineSpan(d);
  if (/scriptchart/i.test(rawPage)) {
    return {
      icon: "index",
      title:
        phase === "active"
          ? `正在对照《${pageLabel}》确认篇章路线…`
          : `对照《${pageLabel}》确认篇章路线`,
      ...(span ? { detail: span } : {}),
    };
  }

  return {
    icon: "book",
    title:
      phase === "active"
        ? `正在细读《${pageLabel}》${span ? ` ${span}` : ""}…`
        : `细读《${pageLabel}》${span ? ` ${span}` : ""}`,
  };
}

function describeReadWeb(
  d: ToolActivityDescriptor | undefined,
  phase: ToolDisplayPhase,
): ToolDisplayDescription {
  const urls = d?.urls ?? [];
  const queries = d?.queries ?? [];
  const view = d?.view ?? "content";

  if (queries.length > 0) {
    const qPreview = formatQueriesPreview(queries);
    const scope =
      urls.length > 1
        ? ` ${urls.length} 处网页`
        : urls[0]
          ? `网页〈${formatUrlLabel(urls[0])}〉`
          : "网页";
    if (phase === "failed") {
      return {
        icon: "search",
        title: `在${scope}中寻检「${qPreview}」受阻`,
        ...summarizeFailure(d),
      };
    }
    const outcome = phase === "done" ? summarizeSearchMatches(d) : {};
    return {
      icon: "search",
      title:
        phase === "active"
          ? `正在${scope}中寻检「${qPreview}」…`
          : `在${scope}中寻检「${qPreview}」`,
      ...(outcome.detail ? { detail: outcome.detail } : {}),
      ...(outcome.errorText ? { errorText: outcome.errorText } : {}),
    };
  }

  const docTitle = d?.documentTitle ? clampText(d.documentTitle, 36) : undefined;
  const label = docTitle ?? (urls[0] ? formatUrlLabel(urls[0]) : "参考网页");

  if (phase === "failed") {
    return {
      icon: view !== "content" ? "index" : "book",
      title: `阅读网页〈${label}〉受阻`,
      ...summarizeFailure(d),
    };
  }
  if (view === "links") {
    return {
      icon: "index",
      title:
        phase === "active"
          ? `正在整理网页〈${label}〉的延伸链接…`
          : `整理网页〈${label}〉的延伸链接`,
    };
  }
  if (view === "headings") {
    return {
      icon: "index",
      title:
        phase === "active"
          ? `正在浏览网页〈${label}〉的章节大纲…`
          : `浏览网页〈${label}〉的章节大纲`,
    };
  }
  const span = formatLineSpan(d);
  return {
    icon: "book",
    title:
      phase === "active"
        ? `正在阅读网页〈${label}〉…`
        : `阅读网页〈${label}〉`,
    ...(span ? { detail: span } : {}),
  };
}

function describeLegacySnapshotTools(
  name: string,
  d: ToolActivityDescriptor | undefined,
  phase: ToolDisplayPhase,
): ToolDisplayDescription {
  if (name === "fetch_page") {
    const label = d?.url ? formatWorkPageTitle(d.url) : "参考页面";
    if (phase === "failed") {
      return {
        icon: "book",
        title: `获取《${label}》快照受阻`,
        ...summarizeFailure(d),
      };
    }
    return {
      icon: "book",
      title:
        phase === "active"
          ? `正在获取《${label}》页面快照…`
          : `获取《${label}》页面快照`,
    };
  }

  const queries = d?.queries ?? [];
  const docCount = d?.documentIdCount ?? 0;
  if (queries.length > 0) {
    const qPreview = formatQueriesPreview(queries);
    const scope = docCount > 1 ? ` ${docCount} 份快照` : "已缓存篇章";
    if (phase === "failed") {
      return {
        icon: "search",
        title: `在${scope}中寻检「${qPreview}」受阻`,
        ...summarizeFailure(d),
      };
    }
    const outcome = phase === "done" ? summarizeSearchMatches(d) : {};
    return {
      icon: "search",
      title:
        phase === "active"
          ? `正在${scope}中寻检「${qPreview}」…`
          : `在${scope}中寻检「${qPreview}」`,
      ...(outcome.detail ? { detail: outcome.detail } : {}),
      ...(outcome.errorText ? { errorText: outcome.errorText } : {}),
    };
  }

  const span = formatLineSpan(d);
  if (phase === "failed") {
    return {
      icon: "book",
      title: "细读已缓存篇章受阻",
      ...summarizeFailure(d),
    };
  }
  return {
    icon: "book",
    title:
      phase === "active"
        ? `正在细读已缓存篇章${span ? ` ${span}` : ""}…`
        : `细读已缓存篇章${span ? ` ${span}` : ""}`,
  };
}

type ToolActivityRenderer = (
  descriptor: ToolActivityDescriptor | undefined,
  phase: ToolDisplayPhase,
) => ToolDisplayDescription;

function renderExternalSearch(
  descriptor: ToolActivityDescriptor | undefined,
  phase: ToolDisplayPhase,
): ToolDisplayDescription {
  const queries = [
    ...(descriptor?.queries ?? []),
    ...(descriptor?.query ? [descriptor.query] : []),
  ];
  const hint = queries.length > 0 ? `「${formatQueriesPreview(queries)}」` : "";
  if (phase === "failed") {
    return {
      icon: "globe",
      title: `检索外部参考线索${hint}未果`,
      detail: "外部检索受阻",
      errorText: "外部搜索服务暂未返回有效结果，模型将继续依据已有上下文判断。",
    };
  }
  const sourcesCount =
    phase === "done" && descriptor?.sourceCount ? descriptor.sourceCount : 0;
  return {
    icon: "globe",
    title:
      phase === "active"
        ? `正在检索外部参考线索${hint}…`
        : `检索外部参考线索${hint}`,
    ...(sourcesCount > 0 ? { detail: `参考 ${sourcesCount} 处来源` } : {}),
  };
}

function renderUrlContext(
  descriptor: ToolActivityDescriptor | undefined,
  phase: ToolDisplayPhase,
): ToolDisplayDescription {
  const firstUrl = descriptor?.urls?.[0];
  const hint = firstUrl ? `〈${formatUrlLabel(firstUrl)}〉` : "";
  if (phase === "failed") {
    return {
      icon: "globe",
      title: `延伸阅读外部页面${hint}未果`,
      detail: "页面访问受限",
      errorText:
        "目标外部链接未能读取（可能受站点防抓取策略、付费墙或连接超时影响）。",
    };
  }
  return {
    icon: "globe",
    title:
      phase === "active"
        ? `正在延伸阅读外部页面${hint}…`
        : `延伸阅读外部页面${hint}`,
  };
}

function renderCodeSandbox(
  _descriptor: ToolActivityDescriptor | undefined,
  phase: ToolDisplayPhase,
): ToolDisplayDescription {
  if (phase === "failed") {
    return {
      icon: "code",
      title: "运行辅助演算脚本未果",
      detail: "脚本运行异常",
      errorText:
        "沙箱辅助演算脚本返回了运行时异常状态，执行反馈已回传模型做自动修正。",
    };
  }
  return {
    icon: "code",
    title: phase === "active" ? "正在运行辅助演算脚本…" : "运行辅助演算脚本",
  };
}

function describeMemoryTool(
  d: ToolActivityDescriptor | undefined,
  phase: ToolDisplayPhase,
): ToolDisplayDescription {
  const action = d?.action ?? "read";
  if (action === "search") {
    const q = d?.queries ? formatQueriesPreview(d.queries) : "相关线索";
    return {
      icon: "search",
      title:
        phase === "active"
          ? `正在检索记忆与历史脉络「${q}」…`
          : phase === "failed"
            ? `检索记忆「${q}」受阻`
            : `检索了记忆与历史脉络「${q}」`,
      ...(phase === "failed" ? summarizeFailure(d) : {}),
    };
  }
  if (action === "note") {
    return {
      icon: "book",
      title:
        phase === "active"
          ? "正在记录收件箱便签…"
          : phase === "failed"
            ? "记录收件箱便签受阻"
            : "已记录收件箱便签",
      ...(phase === "failed" ? summarizeFailure(d) : {}),
    };
  }
  const target = d?.path ? clampText(d.path, 32) : "记忆目录";
  return {
    icon: action === "index" ? "index" : "book",
    title:
      phase === "active"
        ? `正在查阅记忆〈${target}〉…`
        : phase === "failed"
          ? `查阅记忆〈${target}〉受阻`
          : `查阅了记忆〈${target}〉`,
    ...(phase === "failed" ? summarizeFailure(d) : {}),
  };
}

function describeRecallTool(
  d: ToolActivityDescriptor | undefined,
  phase: ToolDisplayPhase,
): ToolDisplayDescription {
  const ref = d?.ref ? clampText(d.ref, 36) : "上下文引用";
  return {
    icon: "book",
    title:
      phase === "active"
        ? `正在链式召回〈${ref}〉…`
        : phase === "failed"
          ? `召回〈${ref}〉受阻`
          : `召回了〈${ref}〉`,
    ...(phase === "failed" ? summarizeFailure(d) : {}),
  };
}

function describeBoardOrWorkerTool(
  label: string,
  d: ToolActivityDescriptor | undefined,
  phase: ToolDisplayPhase,
): ToolDisplayDescription {
  const action = d?.action ? ` (${d.action})` : "";
  return {
    icon: "tool",
    title:
      phase === "active"
        ? `正在更新${label}${action}…`
        : phase === "failed"
          ? `更新${label}${action}受阻`
          : `已同步${label}${action}`,
    ...(phase === "failed" ? summarizeFailure(d) : {}),
  };
}

/**
 * Declarative presentation registry keyed by canonical tool name (mirrors `PROTOCOL_TOOL_SPECS`).
 */
const WEB_TOOL_RENDERERS: Readonly<Record<string, ToolActivityRenderer>> = {
  baka_tsuki: describeBakaTsuki,
  read_web: describeReadWeb,
  memory: describeMemoryTool,
  recall: describeRecallTool,
  board: (d, phase) => describeBoardOrWorkerTool("工作白板", d, phase),
  worker: (d, phase) => describeBoardOrWorkerTool("后台任务", d, phase),
  fetch_page: (d, phase) => describeLegacySnapshotTools("fetch_page", d, phase),
  read_document: (d, phase) =>
    describeLegacySnapshotTools("read_document", d, phase),
  web_search: renderExternalSearch,
  google_search: renderExternalSearch,
  url_context: renderUrlContext,
  code_execution: renderCodeSandbox,
  code_interpreter: renderCodeSandbox,
};

/**
 * Presentation-layer literary Chinese formatter consuming structured `ToolActivityDescriptor`.
 */
export function describeToolActivity(
  options: DescribeToolActivityOptions,
): ToolDisplayDescription {
  const { toolType, name, phase, descriptor } = options;
  const canonicalName = resolveCanonicalToolName(toolType, name);
  const renderer = WEB_TOOL_RENDERERS[canonicalName];
  if (renderer) {
    return renderer(descriptor, phase);
  }

  if (toolType === "function_call" || toolType === "function_result") {
    const label = name ? ` ${name}` : "";
    if (!name) {
      return {
        icon: "book",
        title: phase === "active" ? "正在翻阅参考资料…" : "翻阅参考资料",
      };
    }
    return {
      icon: "tool",
      title:
        phase === "active"
          ? `正在调用阅读工具${label}…`
          : phase === "failed"
            ? `调用阅读工具${label}受阻`
            : `调用阅读工具${label}`,
      ...(phase === "failed" ? summarizeFailure(descriptor) : {}),
    };
  }

  return {
    icon: "tool",
    title:
      phase === "active"
        ? `正在执行 ${name ?? toolType}…`
        : `执行 ${name ?? toolType}`,
    ...(phase === "failed" ? summarizeFailure(descriptor) : {}),
  };
}

export function summarizeProcessSteps(
  steps: ReadonlyArray<{ kind: "reasoning" | "tool"; status?: string }>,
): string {
  let toolCount = 0;
  let thoughtCount = 0;
  let failedCount = 0;
  for (const step of steps) {
    if (step.kind === "tool") {
      toolCount += 1;
      if (step.status === "failed") failedCount += 1;
    } else if (step.kind === "reasoning") {
      thoughtCount += 1;
    }
  }
  const suffix = failedCount > 0 ? ` · ${failedCount} 处受阻` : "";
  if (toolCount > 0 && thoughtCount > 0) {
    return `翻阅了 ${toolCount} 处文本 · 经过 ${thoughtCount} 步思考${suffix}`;
  }
  if (toolCount > 0) {
    return `翻阅了 ${toolCount} 处文本${suffix}`;
  }
  if (thoughtCount > 0) {
    return `经过 ${thoughtCount} 步思考`;
  }
  return "阅读过程";
}

/**
 * Pure Layer-2 presentation mapping from canonical `TurnAnatomy` into Web UI view-model.
 */
export function projectTurnForWeb(
  turn: ResolvedTurn,
  provider: BackendProvider,
): WebTurnProjection {
  const anatomy = analyzeTurn(turn, provider);
  const processSteps: TurnProcessStep[] = [];
  const assistantMessages: WebTurnProjection["assistantMessages"] = [];

  for (const part of anatomy.parts) {
    if (part.kind === "reasoning") {
      if (!part.summaryText) continue;
      const split = splitReasoningHeadline(part.summaryText, part.expandable);
      processSteps.push({
        kind: "reasoning",
        id: part.id,
        title: split.title,
        text: split.text,
        expandable: split.expandable,
      });
    } else if (part.kind === "tool_exchange") {
      const phase: ToolDisplayPhase =
        part.status === "failed"
          ? "failed"
          : part.status === "completed"
            ? "done"
            : "active";
      const explicitName =
        part.origin === "local" ? part.toolName : undefined;
      const desc = describeToolActivity({
        toolType: part.toolType,
        ...(explicitName ? { name: explicitName } : {}),
        phase,
        descriptor: part.descriptor,
      });
      processSteps.push({
        kind: "tool",
        id: part.id,
        toolType: part.toolType,
        status: part.status,
        icon: desc.icon,
        title: desc.title,
        ...(desc.detail ? { detail: desc.detail } : {}),
        ...(desc.errorText ? { errorText: desc.errorText } : {}),
      });
    } else if (part.kind === "steer") {
      processSteps.push({
        kind: "reasoning",
        id: part.id,
        title: `转向指令：${clampText(part.text, 64)}`,
        text: part.text.length > 64 ? part.text : "",
        expandable: part.text.length > 64,
      });
    } else if (part.kind === "commentary") {
      assistantMessages.push({
        id: part.id,
        phase: provider === "openai" ? "commentary" : "unknown",
        text: part.text,
      });
    } else if (part.kind === "final_answer") {
      assistantMessages.push({
        id: part.id,
        phase: part.phase,
        text: part.text,
        citations: part.citations,
      });
    }
  }

  return {
    userText: anatomy.userInput.text,
    assistantMessages,
    ...(processSteps.length > 0 ? { processSteps } : {}),
  };
}

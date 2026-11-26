import {
  isJsonObject,
  type JsonObject,
  type JsonValue,
  type ToolIconKind,
} from "./index.js";

export interface SplitReasoningResult {
  expandable: boolean;
  text: string;
  title: string;
}

export type ToolDisplayPhase = "active" | "done" | "failed";

export interface DescribeToolOptions {
  arguments?: JsonObject;
  name?: string;
  phase: ToolDisplayPhase;
  result?: JsonObject;
  toolType: string;
}

export interface ToolDisplayDescription {
  detail?: string;
  errorText?: string;
  icon: ToolIconKind;
  title: string;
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

/**
 * Splits a reasoning/thought block into a compact 1-line headline and optional body.
 * Only Gemini native `thought` blocks set `allowBodyExpand = true` for level-2 CoT expansion;
 * OpenAI encrypted reasoning summaries stay single-level (`expandable: false`).
 */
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

  const boldHeadingMatch = /^\*\*([^*\n]{1,96})\*\*[ \t:：—-]*(?:\r?\n+)?([\s\S]*)$/.exec(
    trimmed,
  );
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

function stringArray(value: JsonValue | undefined): string[] {
  if (!Array.isArray(value)) return [];
  return value
    .filter((item): item is string => typeof item === "string")
    .map((item) => item.trim())
    .filter((item) => item.length > 0);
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

function formatLineSpan(
  args: JsonObject | undefined,
  result: JsonObject | undefined,
): string {
  if (
    result &&
    typeof result.start_line === "number" &&
    typeof result.end_line === "number"
  ) {
    return result.start_line === result.end_line
      ? `第 ${result.start_line} 行`
      : `第 ${result.start_line}–${result.end_line} 行`;
  }
  if (result && Array.isArray(result.lines) && result.lines.length > 0) {
    const first = result.lines[0];
    const last = result.lines.at(-1);
    const startLine =
      isJsonObject(first) && typeof first.line === "number"
        ? first.line
        : undefined;
    const endLine =
      isJsonObject(last) && typeof last.line === "number"
        ? last.line
        : undefined;
    if (startLine !== undefined && endLine !== undefined) {
      return startLine === endLine
        ? `第 ${startLine} 行`
        : `第 ${startLine}–${endLine} 行`;
    }
  }
  const start =
    typeof args?.start_line === "number" ? args.start_line : undefined;
  const end = typeof args?.end_line === "number" ? args.end_line : undefined;
  if (start !== undefined && end !== undefined) {
    return start === end ? `第 ${start} 行` : `第 ${start}–${end} 行`;
  }
  if (start !== undefined && start > 1) {
    return `自第 ${start} 行起`;
  }
  return "";
}

function summarizeFailure(result: JsonObject | undefined): {
  detail: string;
  errorText: string;
} {
  const errObj = result && isJsonObject(result.error) ? result.error : undefined;
  const code = typeof errObj?.code === "string" ? errObj.code : undefined;
  const rawMsg =
    typeof errObj?.message === "string" && errObj.message.trim()
      ? errObj.message.trim()
      : undefined;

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

  if (result && Array.isArray(result.errors) && result.errors.length > 0) {
    const failedTargets = result.errors
      .map((entry) =>
        isJsonObject(entry) && typeof entry.target === "string"
          ? formatWorkPageTitle(entry.target)
          : undefined,
      )
      .filter((t): t is string => Boolean(t));
    const targetPreview =
      failedTargets.length > 0
        ? `${failedTargets.slice(0, 5).join("、")}${failedTargets.length > 5 ? ` 等 ${failedTargets.length} 篇` : ""}`
        : `${result.errors.length} 处目标`;
    return {
      detail: `${result.errors.length} 篇未能读取`,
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

function summarizeSearchMatches(result: JsonObject | undefined): {
  detail?: string;
  errorText?: string;
} {
  if (!result || !Array.isArray(result.results)) return {};
  let matchCount = 0;
  for (const docResult of result.results) {
    if (!isJsonObject(docResult)) continue;
    if (Array.isArray(docResult.matches)) {
      for (const block of docResult.matches) {
        if (isJsonObject(block) && Array.isArray(block.match_lines)) {
          matchCount += block.match_lines.length;
        } else {
          matchCount += 1;
        }
      }
    } else if (Array.isArray(docResult.links)) {
      matchCount += docResult.links.length;
    }
  }
  const hitDocs = result.results.length;
  const baseDetail =
    matchCount === 0
      ? "未见直接命中"
      : hitDocs > 1
        ? `在 ${hitDocs} 篇中命中 ${matchCount} 处`
        : `命中 ${matchCount} 处`;

  const batchErrors = Array.isArray(result.errors) ? result.errors : [];
  if (batchErrors.length === 0) {
    return { detail: baseDetail };
  }

  const skippedTargets = batchErrors
    .map((entry) =>
      isJsonObject(entry) && typeof entry.target === "string"
        ? formatWorkPageTitle(entry.target)
        : undefined,
    )
    .filter((t): t is string => Boolean(t));
  const preview =
    skippedTargets.length > 0
      ? `${skippedTargets.slice(0, 6).join("、")}${skippedTargets.length > 6 ? ` 等 ${skippedTargets.length} 篇` : ""}`
      : `${batchErrors.length} 项`;
  return {
    detail: `${baseDetail}（跳过 ${batchErrors.length} 篇空号）`,
    errorText: `批量寻检中有 ${batchErrors.length} 个请求页面不存在或无法读取，已自动跳过：${preview}。`,
  };
}

function describeBakaTsuki(
  args: JsonObject | undefined,
  phase: ToolDisplayPhase,
  result: JsonObject | undefined,
): ToolDisplayDescription {
  const action = typeof args?.action === "string" ? args.action : undefined;
  if (!action) {
    const failure = phase === "failed" ? summarizeFailure(result) : undefined;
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
    const query =
      typeof args?.query === "string" && args.query.trim()
        ? clampText(args.query, 28)
        : "相关书目";
    if (phase === "failed") {
      return {
        icon: "search",
        title: `查找书目《${query}》未果`,
        ...summarizeFailure(result),
      };
    }
    const detail =
      phase === "done" && Array.isArray(result?.results)
        ? result.results.length > 0
          ? `找到 ${result.results.length} 条书目`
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
    const page =
      typeof args?.page === "string" && args.page.trim()
        ? formatWorkPageTitle(args.page)
        : "作品主页";
    if (phase === "failed") {
      return {
        icon: "index",
        title: `翻看《${page}》目录受阻`,
        ...summarizeFailure(result),
      };
    }
    let detail: string | undefined;
    if (phase === "done" && result) {
      if (Array.isArray(result.subpages) && result.subpages.length > 0) {
        detail = `收录 ${result.subpages.length} 篇子页`;
      } else if (Array.isArray(result.sections) && result.sections.length > 0) {
        detail = `共 ${result.sections.length} 节目录`;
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

  const pages = stringArray(args?.pages);
  const queries = stringArray(args?.queries);
  const view = typeof args?.view === "string" ? args.view : "content";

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
        ...summarizeFailure(result),
      };
    }
    const outcome = phase === "done" ? summarizeSearchMatches(result) : {};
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
      ...summarizeFailure(result),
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

  const span = formatLineSpan(args, result);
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
  args: JsonObject | undefined,
  phase: ToolDisplayPhase,
  result: JsonObject | undefined,
): ToolDisplayDescription {
  const urls = stringArray(args?.urls);
  const queries = stringArray(args?.queries);
  const view = typeof args?.view === "string" ? args.view : "content";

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
        ...summarizeFailure(result),
      };
    }
    const outcome = phase === "done" ? summarizeSearchMatches(result) : {};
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

  const docTitle =
    result &&
    isJsonObject(result.document) &&
    typeof result.document.title === "string" &&
    result.document.title.trim()
      ? clampText(result.document.title, 36)
      : undefined;
  const label = docTitle ?? (urls[0] ? formatUrlLabel(urls[0]) : "参考网页");

  if (phase === "failed") {
    return {
      icon: view !== "content" ? "index" : "book",
      title: `阅读网页〈${label}〉受阻`,
      ...summarizeFailure(result),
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
  const span = formatLineSpan(args, result);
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
  args: JsonObject | undefined,
  phase: ToolDisplayPhase,
  result: JsonObject | undefined,
): ToolDisplayDescription {
  if (name === "fetch_page") {
    const rawUrl = typeof args?.url === "string" ? args.url : "";
    const label = rawUrl ? formatWorkPageTitle(rawUrl) : "参考页面";
    if (phase === "failed") {
      return {
        icon: "book",
        title: `获取《${label}》快照受阻`,
        ...summarizeFailure(result),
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

  const queries = stringArray(args?.queries);
  const docIds = stringArray(args?.document_ids);
  if (queries.length > 0) {
    const qPreview = formatQueriesPreview(queries);
    const scope = docIds.length > 1 ? ` ${docIds.length} 份快照` : "已缓存篇章";
    if (phase === "failed") {
      return {
        icon: "search",
        title: `在${scope}中寻检「${qPreview}」受阻`,
        ...summarizeFailure(result),
      };
    }
    const outcome = phase === "done" ? summarizeSearchMatches(result) : {};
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

  const span = formatLineSpan(args, result);
  if (phase === "failed") {
    return {
      icon: "book",
      title: "细读已缓存篇章受阻",
      ...summarizeFailure(result),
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

/**
 * Formats provider-hosted and local reading tools into natural, literary Chinese labels.
 */
export function describeToolCall(
  options: DescribeToolOptions,
): ToolDisplayDescription {
  const { toolType, name, arguments: args, phase, result } = options;

  if (
    name === "baka_tsuki" ||
    (toolType === "function_call" && name === "baka_tsuki") ||
    (toolType === "function_result" && name === "baka_tsuki")
  ) {
    return describeBakaTsuki(args, phase, result);
  }

  if (
    name === "read_web" ||
    (toolType === "function_call" && name === "read_web") ||
    (toolType === "function_result" && name === "read_web")
  ) {
    return describeReadWeb(args, phase, result);
  }

  if (name === "fetch_page" || name === "read_document") {
    return describeLegacySnapshotTools(name, args, phase, result);
  }

  if (
    toolType === "google_search_call" ||
    toolType === "google_search_result" ||
    toolType === "web_search_call"
  ) {
    const queries = [
      ...stringArray(args?.queries),
      ...(typeof args?.query === "string" && args.query.trim()
        ? [args.query.trim()]
        : []),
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
      phase === "done" && Array.isArray(args?.sources)
        ? args.sources.length
        : 0;
    return {
      icon: "globe",
      title:
        phase === "active"
          ? `正在检索外部参考线索${hint}…`
          : `检索外部参考线索${hint}`,
      ...(sourcesCount > 0 ? { detail: `参考 ${sourcesCount} 处来源` } : {}),
    };
  }

  if (toolType === "url_context_call" || toolType === "url_context_result") {
    const urls = stringArray(args?.urls);
    const hint = urls[0] ? `〈${formatUrlLabel(urls[0])}〉` : "";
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

  if (
    toolType === "code_execution_call" ||
    toolType === "code_execution_result" ||
    toolType === "code_interpreter_call"
  ) {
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
      title:
        phase === "active" ? "正在运行辅助演算脚本…" : "运行辅助演算脚本",
    };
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
      ...(phase === "failed" ? summarizeFailure(result) : {}),
    };
  }

  return {
    icon: "tool",
    title:
      phase === "active"
        ? `正在执行 ${name ?? toolType}…`
        : `执行 ${name ?? toolType}`,
    ...(phase === "failed" ? summarizeFailure(result) : {}),
  };
}

export const SESSION_TITLE_INSTRUCTIONS = [
  "请根据用户的提问与助手的回答，为这段对话拟定一个简练、贴切的会话标题。",
  "要求：",
  "- 使用与用户提问相同的语言（中文控制在 6～18 个字以内；英文控制在 3～7 个词）。",
  "- 聚焦具体作品、人物或核心议题，避免“关于……的讨论”等空泛套话。",
  "- 只输出标题本身，不要加引号、“标题：”前缀、换行或句末句号。",
].join("\n");

export function sanitizeGeneratedTitle(raw: string): string | undefined {
  const firstLine = raw
    .split(/\r?\n/)
    .map((line) => line.trim())
    .find((line) => line.length > 0);
  if (!firstLine) return undefined;

  let cleaned = stripInlineMarkdown(firstLine)
    .replace(/^(?:标题|Title|主题)\s*[:：]\s*/i, "")
    .trim();

  const wrapperPairs: ReadonlyArray<readonly [string, string]> = [
    ['"', '"'],
    ["'", "'"],
    ["“", "”"],
    ["‘", "’"],
    ["「", "」"],
    ["『", "』"],
  ];
  for (const [open, close] of wrapperPairs) {
    if (
      cleaned.startsWith(open) &&
      cleaned.endsWith(close) &&
      cleaned.length > open.length + close.length
    ) {
      cleaned = cleaned.slice(open.length, -close.length).trim();
    }
  }

  cleaned = cleaned.replace(/[。！？.!?；;，,]+$/u, "").replace(/\s+/g, " ").trim();
  if (!cleaned) return undefined;
  return clampText(cleaned, 40);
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

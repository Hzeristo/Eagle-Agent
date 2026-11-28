import type {
  AssistantMessagePhase,
  SourceCitation,
  ToolActivityDescriptor,
  ToolStatus,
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

export type ToolActivityRenderer = (
  descriptor: ToolActivityDescriptor | undefined,
  phase: ToolDisplayPhase,
) => ToolDisplayDescription;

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

export function clampText(text: string, maxChars: number): string {
  const normalized = text.replace(/\s+/g, " ").trim();
  if (normalized.length <= maxChars) return normalized;
  return `${normalized.slice(0, Math.max(1, maxChars - 1)).trimEnd()}…`;
}

export function stripInlineMarkdown(text: string): string {
  return text
    .replace(/^#{1,6}\s+/, "")
    .replace(/^[-*+]\s+/, "")
    .replace(/\*\*([^*]+)\*\*/g, "$1")
    .replace(/__([^_]+)__/g, "$1")
    .replace(/`([^`]+)`/g, "$1")
    .trim();
}

export function extractFirstClause(text: string, maxChars: number): string {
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

export function formatWorkPageTitle(raw: string): string {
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

export function formatUrlLabel(raw: string): string {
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

export function formatQueriesPreview(queries: readonly string[]): string {
  const preview = queries
    .slice(0, 2)
    .map((q) => clampText(q, 18))
    .join(" / ");
  return queries.length > 2 ? `${preview} 等 ${queries.length} 词` : preview;
}

export function formatLineSpan(d: ToolActivityDescriptor | undefined): string {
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

export function summarizeFailure(d: ToolActivityDescriptor | undefined): {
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

export function summarizeSearchMatches(d: ToolActivityDescriptor | undefined): {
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

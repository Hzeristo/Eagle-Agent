import {
  resolveCanonicalToolName,
  type ToolActivityDescriptor,
} from "@mas-chat/protocol";
import { describeBakaTsuki, describeReadWeb } from "./process-reading-renderers.js";
import {
  clampText,
  formatQueriesPreview,
  formatUrlLabel,
  summarizeFailure,
  type DescribeToolActivityOptions,
  type ToolActivityRenderer,
  type ToolDisplayDescription,
  type ToolDisplayPhase,
} from "./process-types-and-clamp.js";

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
  const refLabel = d?.ref
    ? clampText(d.ref, 36)
    : d?.refs && d.refs.length > 0
      ? `${clampText(d.refs[0]!, 28)}${d.refs.length > 1 ? ` 等 ${d.refs.length} 项` : ""}`
      : "上下文引用";
  const spillDetail =
    phase === "done" && d?.spilledChars && d.spilledChars > 0
      ? `尚余 ${d.spilledChars} 字可续读`
      : undefined;
  return {
    icon: "book",
    title:
      phase === "active"
        ? `正在链式召回〈${refLabel}〉…`
        : phase === "failed"
          ? `召回〈${refLabel}〉受阻`
          : `召回了〈${refLabel}〉`,
    ...(spillDetail ? { detail: spillDetail } : {}),
    ...(phase === "failed" ? summarizeFailure(d) : {}),
  };
}

function describeBoardTool(
  d: ToolActivityDescriptor | undefined,
  phase: ToolDisplayPhase,
): ToolDisplayDescription {
  const action = d?.action ? ` (${d.action})` : "";
  return {
    icon: "tool",
    title:
      phase === "active"
        ? `正在更新工作白板${action}…`
        : phase === "failed"
          ? `更新工作白板${action}受阻`
          : `已同步工作白板${action}`,
    ...(phase === "failed" ? summarizeFailure(d) : {}),
  };
}

function describeWorkerTool(
  d: ToolActivityDescriptor | undefined,
  phase: ToolDisplayPhase,
): ToolDisplayDescription {
  const action = d?.action ? ` (${d.action})` : "";
  const jobSuffix = d?.jobId ? ` · ${clampText(d.jobId, 24)}` : "";
  return {
    icon: "tool",
    title:
      phase === "active"
        ? `正在调度后台任务${action}${jobSuffix}…`
        : phase === "failed"
          ? `调度后台任务${action}${jobSuffix}受阻`
          : `已调度后台任务${action}${jobSuffix}`,
    ...(phase === "failed" ? summarizeFailure(d) : {}),
  };
}

/**
 * Declarative presentation registry keyed by canonical tool name (mirrors `ToolPack.specs`).
 */
const WEB_TOOL_RENDERERS: Readonly<Record<string, ToolActivityRenderer>> = {
  baka_tsuki: describeBakaTsuki,
  read_web: describeReadWeb,
  memory: describeMemoryTool,
  recall: describeRecallTool,
  board: describeBoardTool,
  worker: describeWorkerTool,
  web_search: renderExternalSearch,
  google_search: renderExternalSearch,
  url_context: renderUrlContext,
  code_execution: renderCodeSandbox,
  code_interpreter: renderCodeSandbox,
};

/**
 * Presentation-layer Chinese formatter consuming structured `ToolActivityDescriptor`.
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
        icon: "tool",
        title: phase === "active" ? "正在调用本地工具…" : "调用本地工具",
      };
    }
    return {
      icon: "tool",
      title:
        phase === "active"
          ? `正在调用工具${label}…`
          : phase === "failed"
            ? `调用工具${label}受阻`
            : `调用工具${label}`,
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

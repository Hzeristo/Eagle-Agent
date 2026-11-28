import type { ToolActivityDescriptor } from "@mas-chat/protocol";
import {
  clampText,
  formatLineSpan,
  formatQueriesPreview,
  formatUrlLabel,
  formatWorkPageTitle,
  summarizeFailure,
  summarizeSearchMatches,
  type ToolDisplayDescription,
  type ToolDisplayPhase,
} from "./process-types-and-clamp.js";

export function describeBakaTsuki(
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
      icon: view !== "content" ? "index" : "book",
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
  return {
    icon: "book",
    title:
      phase === "active"
        ? `正在细读《${pageLabel}》${span ? ` ${span}` : ""}…`
        : `细读《${pageLabel}》${span ? ` ${span}` : ""}`,
  };
}

export function describeReadWeb(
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

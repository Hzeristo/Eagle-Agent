import { isJsonObject } from "./utils.js";

export interface SourceCitation {
  url: string;
  title: string;
}

/** Display projection only; original annotations remain untouched in native history. */
export function citationFromAnnotation(
  value: unknown,
): SourceCitation | undefined {
  if (!isJsonObject(value)) return;
  if (value.type !== "url_citation" || typeof value.url !== "string") return;
  let url: URL;
  try {
    url = new URL(value.url);
  } catch {
    return;
  }
  if (
    (url.protocol !== "http:" && url.protocol !== "https:") ||
    url.username ||
    url.password
  ) {
    return;
  }
  return {
    url: url.href,
    title:
      typeof value.title === "string" && value.title.trim()
        ? value.title.slice(0, 1000)
        : url.hostname,
  };
}

export function collectCitations(parts: unknown): SourceCitation[] {
  if (!Array.isArray(parts)) return [];
  const sources = new Map<string, SourceCitation>();
  for (const value of parts) {
    if (!isJsonObject(value) || !Array.isArray(value.annotations)) continue;
    for (const annotation of value.annotations) {
      const citation = citationFromAnnotation(annotation);
      if (citation) sources.set(citation.url, citation);
    }
  }
  return [...sources.values()];
}

import type { JsonObject } from "./index.js";

export interface SourceCitation {
  url: string;
  title: string;
}

/** Display projection only; original annotations remain untouched in native history. */
export function citationFromAnnotation(
  value: unknown,
): SourceCitation | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value)) return;
  const annotation = value as JsonObject;
  if (annotation.type !== "url_citation" || typeof annotation.url !== "string")
    return;
  let url: URL;
  try {
    url = new URL(annotation.url);
  } catch {
    return;
  }
  if (
    !["http:", "https:"].includes(url.protocol) ||
    url.username ||
    url.password
  )
    return;
  return {
    url: url.href,
    title:
      typeof annotation.title === "string" && annotation.title.trim()
        ? annotation.title.slice(0, 1000)
        : url.hostname,
  };
}

export function collectCitations(parts: unknown): SourceCitation[] {
  const sources = new Map<string, SourceCitation>();
  if (!Array.isArray(parts)) return [];
  for (const value of parts) {
    if (!value || typeof value !== "object" || Array.isArray(value)) continue;
    const annotations = (value as JsonObject).annotations;
    if (!Array.isArray(annotations)) continue;
    for (const annotation of annotations) {
      const citation = citationFromAnnotation(annotation);
      if (citation) sources.set(citation.url, citation);
    }
  }
  return [...sources.values()];
}

import { citationFromAnnotation } from "@mas-chat/protocol";

export function renderSources(node, doc = document) {
  node.sources.replaceChildren();
  node.sources.hidden = node.citations.size === 0;
  for (const citation of node.citations.values()) {
    const link = doc.createElement("a");
    link.href = citation.url;
    link.textContent = citation.title;
    link.target = "_blank";
    link.rel = "noopener noreferrer";
    node.sources.append(link);
  }
}

/**
 * `citations` events carry already-validated SourceCitation[] snapshots from the backend.
 * `annotation` events carry raw provider annotations validated once here.
 */
export function updateCitations(
  event,
  { getAssistantNode, ensureAssistantNode, doc = document },
) {
  const safe =
    event.kind === "citations"
      ? event.citations ?? []
      : [citationFromAnnotation(event.annotation)].filter(Boolean);
  if (event.kind !== "citations" && safe.length === 0) return;

  let node = getAssistantNode(event.itemId);
  if (!node && safe.length === 0) return;
  if (!node) {
    node = ensureAssistantNode(event.itemId);
  }
  if (event.kind === "citations") node.citations.clear();
  for (const citation of safe) {
    node.citations.set(citation.url, citation);
  }
  renderSources(node, doc);
}

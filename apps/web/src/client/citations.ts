import {
  citationFromAnnotation,
  type JsonValue,
  type SourceCitation,
} from "@mas-chat/protocol";

export interface CitationAnchorLike {
  href?: string;
  rel?: string;
  target?: string;
  textContent?: string | null;
}

export interface CitationSourcesContainerLike<
  TLink extends CitationAnchorLike = HTMLAnchorElement,
> {
  append(link: TLink): void;
  hidden: boolean | string;
  replaceChildren(): void;
}

export interface CitationNodeLike<
  TLink extends CitationAnchorLike = HTMLAnchorElement,
> {
  citations: Map<string, SourceCitation>;
  sources: CitationSourcesContainerLike<TLink>;
}

export interface CitationDocLike<
  TLink extends CitationAnchorLike = HTMLAnchorElement,
> {
  createElement(tag: "a"): TLink;
}

export type CitationStreamEvent =
  | {
      readonly annotation: JsonValue;
      readonly itemId: string;
      readonly kind: "annotation";
    }
  | {
      readonly citations?: readonly SourceCitation[];
      readonly itemId: string;
      readonly kind: "citations";
    };

export function renderSources(node: CitationNodeLike<HTMLAnchorElement>): void;
export function renderSources<TLink extends CitationAnchorLike>(
  node: CitationNodeLike<TLink>,
  doc: CitationDocLike<TLink>,
): void;
export function renderSources<
  TLink extends CitationAnchorLike = HTMLAnchorElement,
>(
  node: CitationNodeLike<TLink>,
  doc: CitationDocLike<TLink> = document as unknown as CitationDocLike<TLink>,
): void {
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

export function updateCitations<
  TLink extends CitationAnchorLike = HTMLAnchorElement,
  TNode extends CitationNodeLike<TLink> = CitationNodeLike<TLink>,
>(
  event: CitationStreamEvent,
  options: {
    readonly doc?: CitationDocLike<TLink>;
    readonly ensureAssistantNode: (itemId: string) => TNode;
    readonly getAssistantNode: (itemId: string) => TNode | undefined;
  },
): void {
  const {
    getAssistantNode,
    ensureAssistantNode,
    doc = document as unknown as CitationDocLike<TLink>,
  } = options;
  const safe: readonly SourceCitation[] =
    event.kind === "citations"
      ? (event.citations ?? [])
      : [citationFromAnnotation(event.annotation)].filter(
          (c): c is SourceCitation => Boolean(c),
        );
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

import { describe, expect, it } from "vitest";

const { updateCitations } = (await import(
  new URL("../public/citations.js", import.meta.url).href
)) as {
  updateCitations(
    event: object,
    deps: {
      getAssistantNode(itemId: string): unknown;
      ensureAssistantNode(itemId: string): unknown;
      doc: { createElement(tag: string): Link };
    },
  ): void;
};

type Link = {
  href?: string;
  textContent?: string;
  target?: string;
  rel?: string;
  innerHTML?: string;
};

function harness() {
  const links: Link[] = [];
  const node = {
    sources: {
      hidden: true,
      replaceChildren: () => {
        links.length = 0;
      },
      append: (link: Link) => {
        links.push(link);
      },
    },
    citations: new Map<string, { url: string; title: string }>(),
  };
  const nodes = new Map([["message", node]]);
  const update = (event: object) =>
    updateCitations(event, {
      getAssistantNode: (itemId) => nodes.get(itemId),
      ensureAssistantNode: (itemId) => {
        nodes.set(itemId, node);
        return node;
      },
      doc: { createElement: () => ({}) },
    });
  return { update, links, node };
}

describe("browser source links", () => {
  it("renders titles as text, rejects unsafe schemes, and deduplicates repeated annotations", () => {
    const { update, links } = harness();
    const event = {
      kind: "annotation",
      itemId: "message",
      annotation: {
        type: "url_citation",
        url: "https://example.com/source",
        title: "<img src=x onerror=alert(1)>",
      },
    };
    update(event);
    update(event);
    update({
      ...event,
      annotation: {
        type: "url_citation",
        url: "javascript:alert(1)",
        title: "bad",
      },
    });
    expect(links).toHaveLength(1);
    expect(links[0]).toEqual({
      href: "https://example.com/source",
      textContent: "<img src=x onerror=alert(1)>",
      target: "_blank",
      rel: "noopener noreferrer",
    });
    expect(links[0]?.innerHTML).toBeUndefined();
  });

  it("replaces streamed sources with the authoritative terminal list and clears removed sources", () => {
    const { update, links, node } = harness();
    update({
      kind: "annotation",
      itemId: "message",
      annotation: {
        type: "url_citation",
        url: "https://example.com/old",
        title: "Old",
      },
    });
    update({
      kind: "citations",
      itemId: "message",
      citations: [{ url: "https://example.com/final", title: "Final" }],
    });
    expect(links.map((link) => link.href)).toEqual([
      "https://example.com/final",
    ]);
    expect(node.sources.hidden).toBe(false);
    update({ kind: "citations", itemId: "message", citations: [] });
    expect(links).toHaveLength(0);
    expect(node.sources.hidden).toBe(true);
  });
});

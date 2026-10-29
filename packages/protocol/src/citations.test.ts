import { describe, expect, it } from "vitest";
import { citationFromAnnotation, collectCitations } from "./citations.js";

describe("citation display projection", () => {
  it("deduplicates public sources and removes fields outside the display contract", () => {
    const source = {
      type: "url_citation",
      url: "https://example.com/source",
      title: "Source",
      start_index: 3,
      signature: "private-signature",
    };
    expect(collectCitations([{ annotations: [source, source] }])).toEqual([
      { url: source.url, title: "Source" },
    ]);
    expect(source.signature).toBe("private-signature");
  });
  it.each([
    "javascript:alert(1)",
    "data:text/html,hello",
    "file:///private/path",
    "https://user:pass@example.com",
    "/relative",
  ])("rejects an unsafe source URL: %s", (url) => {
    expect(
      citationFromAnnotation({ type: "url_citation", url }),
    ).toBeUndefined();
  });
  it("keeps citation titles as literal text and supplies a hostname when absent", () => {
    expect(
      citationFromAnnotation({
        type: "url_citation",
        url: "https://example.com",
        title: "<img src=x onerror=alert(1)>",
      })?.title,
    ).toBe("<img src=x onerror=alert(1)>");
    expect(
      citationFromAnnotation({
        type: "url_citation",
        url: "https://example.com",
      })?.title,
    ).toBe("example.com");
  });
});

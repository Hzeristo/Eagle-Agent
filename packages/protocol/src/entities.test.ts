import { describe, expect, it } from "vitest";
import {
  assertEntityRef,
  DEFAULT_INLINE_CHAR_BUDGET,
  EntityRefError,
  extractInlineEntityRefs,
  formatInlineAndSpill,
  isValidEntityRef,
  parseEntityRef,
} from "./entities.js";

describe("Portable Schema v5 EntityRef & 2,400-char Inline-and-Spill", () => {
  it("parses Schema v5 EntityRef namespaces (`thread:`, `turn:`, `doc:`, `artifact:`), rejects retired `job:`/`epoch:`/`group:` and host paths", () => {
    expect(DEFAULT_INLINE_CHAR_BUDGET).toBe(2_400);
    expect(parseEntityRef("turn:astra/t_42")).toEqual({
      raw: "turn:astra/t_42",
      namespace: "turn",
      target: "astra/t_42",
    });
    expect(parseEntityRef("thread:sub_7f2")).toEqual({
      raw: "thread:sub_7f2",
      namespace: "thread",
      target: "sub_7f2",
    });
    expect(parseEntityRef("board#active-hypotheses")).toEqual({
      raw: "board#active-hypotheses",
      namespace: "board",
      target: "BOARD.md",
      anchor: "active-hypotheses",
    });
    expect(parseEntityRef("doc:3907#L722-L792")).toEqual({
      raw: "doc:3907#L722-L792",
      namespace: "doc",
      target: "3907",
      anchor: "L722-L792",
    });
    expect(assertEntityRef("mem:topics/reading-craft.md")).toBe(
      "mem:topics/reading-craft.md",
    );
    expect(assertEntityRef("vault:papers/2026/stale.pdf")).toBe(
      "vault:papers/2026/stale.pdf",
    );
    expect(assertEntityRef("artifact:sub_9/biblio.bib")).toBe(
      "artifact:sub_9/biblio.bib",
    );
    expect(assertEntityRef("ext:arxiv:2607.04576")).toBe(
      "ext:arxiv:2607.04576",
    );
    expect(assertEntityRef("kg:state_node_1")).toBe("kg:state_node_1");
    expect(assertEntityRef("skill:close-read-v1")).toBe("skill:close-read-v1");

    expect(
      extractInlineEntityRefs(
        "See thread:sub_1, doc:3907#L1-L10, and legacy job:old_1 or epoch:e_1.",
      ),
    ).toEqual(["thread:sub_1", "doc:3907#L1-L10"]);

    for (const bad of [
      "",
      "job:j_7f2",
      "epoch:ep_1",
      "group:grp_1",
      "thread:nested/path",
      "/Users/hzer/secret.md",
      "mem:/Users/hzer/memory/user.md",
      "vault:C:\\Users\\hzer\\doc.pdf",
      "mem:topics/../../etc/passwd",
      "mem:file:///etc/hosts",
      "doc:3907#../secret",
      "doc:3907#/Users/hzer/key",
      "doc:3907#/home/user/key",
      "doc:3907#C:\\Windows\\win.ini",
      "doc:3907#foo\\bar",
      "doc:3907#foo\0bar",
      "turn:missing_slash",
      "ext:missing_second_colon",
      "unknown:123",
    ]) {
      expect(isValidEntityRef(bad)).toBe(false);
      expect(() => parseEntityRef(bad)).toThrow(EntityRefError);
    }
  });

  it("formats Inline & Spill envelopes with 2,400 default budget, 1-hop relatedRefs, and deterministic recall cursors", () => {
    const body = Array.from(
      { length: 40 },
      (_, i) => `Line ${i + 1}: Verified evidence block from script.`,
    ).join("\n");

    const fitsDefault = formatInlineAndSpill({
      ref: "thread:sub_7f2",
      content: body,
    });
    expect(fitsDefault.hasMore).toBe(false);

    const spilled = formatInlineAndSpill({
      ref: "thread:sub_7f2",
      summary: "Completed verification across 3 chapters.",
      relatedRefs: ["doc:3907#L722-L792", "mem:topics/reading-craft.md"],
      content: body,
      inlineBudgetChars: 240,
    });

    expect(spilled.hasMore).toBe(true);
    expect(spilled.spilledChars).toBeGreaterThan(0);
    expect(spilled.nextOffset).toBe(spilled.inlineText.length);
    expect(spilled.formattedBlock).toContain("[ref: thread:sub_7f2]");
    expect(spilled.formattedBlock).toContain(
      "Related: doc:3907#L722-L792, mem:topics/reading-craft.md",
    );
    expect(spilled.formattedBlock).toContain(
      `recall("thread:sub_7f2", offset=${spilled.nextOffset})`,
    );

    const tail = formatInlineAndSpill({
      ref: "thread:sub_7f2",
      content: body,
      offset: spilled.nextOffset!,
      inlineBudgetChars: 10_000,
    });
    expect(tail.hasMore).toBe(false);
    expect(tail.spilledChars).toBe(0);
    expect(spilled.inlineText + tail.inlineText).toBe(body);
  });
});

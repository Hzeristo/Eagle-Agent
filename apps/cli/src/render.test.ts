import { describe, expect, it } from "vitest";

import type { NormalizedEvent } from "@mas-chat/protocol";

import { renderEvent, type OutputWriter } from "./render.js";

describe("CLI event renderer", () => {
  it("keeps commentary and answer channels separate without inspecting provider", () => {
    let output = "";
    let progress = "";
    const writer: OutputWriter = {
      write: (text) => {
        output += text;
      },
      error: (text) => {
        progress += text;
      },
    };
    const events: NormalizedEvent[] = [
      {
        kind: "assistant_text",
        sourceType: "response.output_text.delta",
        eventIndex: 0,
        itemId: "commentary",
        phase: "commentary",
        delta: "Checking...",
      },
      {
        kind: "assistant_text",
        sourceType: "response.output_text.delta",
        eventIndex: 1,
        itemId: "final",
        phase: "final_answer",
        delta: "Done.",
      },
      {
        kind: "assistant_text",
        sourceType: "step.delta",
        eventIndex: 2,
        itemId: "step",
        phase: "unknown",
        delta: " Also done.",
      },
    ];

    for (const event of events) {
      renderEvent(event, writer);
    }

    expect(progress).toBe("Checking...");
    expect(output).toBe("Done. Also done.");
  });
});

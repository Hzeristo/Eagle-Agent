import { describe, expect, it } from "vitest";
import { parseSseStream, type ParsedSseFrame } from "./sse.js";

describe("parseSseStream (`@mas-chat/protocol`)", () => {
  it("isolates per-stream UTF-8 decoders when concurrent streams split multi-byte characters across chunks", async () => {
    const encoder = new TextEncoder();
    const rawA = encoder.encode("id: 1\nevent: turn_event\ndata: 并发流甲：严密校核🚀\n\n");
    const rawB = encoder.encode("id: 2\nevent: turn_event\ndata: 并发流乙：零状态泄漏✨\n\n");

    let releaseNextStep!: () => void;
    let stepGate = new Promise<void>((resolve) => {
      releaseNextStep = resolve;
    });

    async function* interleavedByteChunks(bytes: Uint8Array): AsyncGenerator<Uint8Array> {
      // Split every 2 bytes so 3-byte CJK and 4-byte emoji code points tear mid-sequence
      for (let offset = 0; offset < bytes.length; offset += 2) {
        yield bytes.subarray(offset, Math.min(offset + 2, bytes.length));
        await stepGate;
      }
    }

    const collect = async (stream: AsyncIterable<Uint8Array>): Promise<ParsedSseFrame[]> => {
      const out: ParsedSseFrame[] = [];
      for await (const frame of parseSseStream(stream)) {
        out.push(frame);
      }
      return out;
    };

    const taskA = collect(interleavedByteChunks(rawA));
    const taskB = collect(interleavedByteChunks(rawB));

    for (let i = 0; i < Math.max(rawA.length, rawB.length); i++) {
      const prevRelease = releaseNextStep;
      stepGate = new Promise<void>((resolve) => {
        releaseNextStep = resolve;
      });
      prevRelease();
      await Promise.resolve();
    }
    releaseNextStep();

    const [framesA, framesB] = await Promise.all([taskA, taskB]);
    expect(framesA).toEqual([
      { id: "1", event: "turn_event", data: "并发流甲：严密校核🚀" },
    ]);
    expect(framesB).toEqual([
      { id: "2", event: "turn_event", data: "并发流乙：零状态泄漏✨" },
    ]);
  });

  it("handles UTF-8 BOM, CRLF line endings, keepalive comments, multi-line data, and sticky id", async () => {
    async function* source() {
      yield "\uFEFF: keepalive\r\nid: 42\r\nevent: custom\r\ndata: line-1\r\ndata: line-2\r\n\r\n";
      yield "data: second-frame-inherits-id\n\n";
    }

    const frames: ParsedSseFrame[] = [];
    for await (const frame of parseSseStream(source())) {
      frames.push(frame);
    }

    expect(frames).toEqual([
      { id: "42", event: "custom", data: "line-1\nline-2" },
      { id: "42", event: "message", data: "second-frame-inherits-id" },
    ]);
  });
});

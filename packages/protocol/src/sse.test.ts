import { describe, expect, it } from "vitest";
import { isCodedDomainError } from "./domain-errors.js";
import {
  MAX_SSE_FRAME_BYTES,
  parseSseStream,
  SseStreamError,
  type ParsedSseFrame,
} from "./sse.js";

describe("parseSseStream (`@mas-chat/protocol`)", () => {
  it("isolates per-stream UTF-8 decoders when concurrent streams split multi-byte characters across chunks", async () => {
    const encoder = new TextEncoder();
    const rawA = encoder.encode(
      "id: 1\nevent: turn_event\ndata: 并发流甲：严密校核🚀\n\n",
    );
    const rawB = encoder.encode(
      "id: 2\nevent: turn_event\ndata: 并发流乙：零状态泄漏✨\n\n",
    );

    let releaseNextStep!: () => void;
    let stepGate = new Promise<void>((resolve) => {
      releaseNextStep = resolve;
    });

    async function* interleavedByteChunks(
      bytes: Uint8Array,
    ): AsyncGenerator<Uint8Array> {
      for (let offset = 0; offset < bytes.length; offset += 2) {
        yield bytes.subarray(offset, Math.min(offset + 2, bytes.length));
        await stepGate;
      }
    }

    const collect = async (
      stream: AsyncIterable<Uint8Array>,
    ): Promise<ParsedSseFrame[]> => {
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

  it("discards incomplete trailing frames at EOF lacking a terminating blank line (W3C SSE §9.2.6)", async () => {
    async function* truncatedStream() {
      yield "id: 1\ndata: complete-frame\n\n";
      yield 'id: 2\nevent: turn_event\ndata: {"truncated":true';
    }

    const frames: ParsedSseFrame[] = [];
    for await (const frame of parseSseStream(truncatedStream())) {
      frames.push(frame);
    }

    expect(frames).toEqual([
      { id: "1", event: "message", data: "complete-frame" },
    ]);
  });

  it("enforces max buffered single-frame byte budget (4 MiB default) and throws CodedDomainError on overflow", async () => {
    expect(MAX_SSE_FRAME_BYTES).toBe(4 * 1024 * 1024);

    // Multiple small frames exceeding maxFrameBytes in cumulative stream volume succeed cleanly:
    async function* manySmallFrames() {
      for (let i = 0; i < 10; i++) {
        yield `data: ${"x".repeat(40)}\n\n`;
      }
    }
    const okFrames: ParsedSseFrame[] = [];
    for await (const frame of parseSseStream(manySmallFrames(), {
      maxFrameBytes: 128,
    })) {
      okFrames.push(frame);
    }
    expect(okFrames).toHaveLength(10);

    // Single unterminated or multi-line frame exceeding maxFrameBytes throws SseStreamError:
    async function* oversizedSingleLine() {
      yield `data: ${"a".repeat(200)}`;
    }
    let caught: unknown;
    try {
      for await (const _frame of parseSseStream(oversizedSingleLine(), {
        maxFrameBytes: 128,
      })) {
        // unreachable
      }
    } catch (error) {
      caught = error;
    }
    expect(caught).toBeInstanceOf(SseStreamError);
    expect(isCodedDomainError(caught)).toBe(true);
    if (isCodedDomainError(caught)) {
      expect(caught.code).toBe("sse_frame_too_large");
      expect(caught.domainCategory).toBe("payload_too_large");
    }
  });

  it("parses SSE frames in pure Web/Browser runtimes where Node global Buffer is undefined", async () => {
    const originalBuffer = globalThis.Buffer;
    Object.defineProperty(globalThis, "Buffer", {
      value: undefined,
      configurable: true,
      writable: true,
    });
    try {
      const encoder = new TextEncoder();
      async function* browserChunks() {
        yield encoder.encode('event: stream_handshake\ndata: {"bootId":"b1"}');
        yield encoder.encode("\n\nid: 5\ndata: 浏览器纯标准流\n\n");
      }
      const frames: ParsedSseFrame[] = [];
      for await (const frame of parseSseStream(browserChunks())) {
        frames.push(frame);
      }
      expect(frames).toEqual([
        { event: "stream_handshake", data: '{"bootId":"b1"}' },
        { id: "5", event: "message", data: "浏览器纯标准流" },
      ]);
    } finally {
      Object.defineProperty(globalThis, "Buffer", {
        value: originalBuffer,
        configurable: true,
        writable: true,
      });
    }
  });
});

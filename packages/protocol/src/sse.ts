import * as Data from "effect/Data";
import type { CodedDomainError, DomainErrorCategory } from "./domain-errors.js";

export interface ParsedSseFrame {
  readonly data: string;
  readonly event: string;
  readonly id?: string;
}

export const MAX_SSE_FRAME_BYTES = 4 * 1024 * 1024;

export interface ParseSseStreamOptions {
  readonly maxFrameBytes?: number;
}

export class SseStreamError
  extends Data.TaggedError("SseStreamError")<{
    readonly code: "sse_frame_too_large";
    readonly domainCategory: DomainErrorCategory;
    readonly message: string;
  }>
  implements CodedDomainError
{
  constructor(message: string) {
    super({
      code: "sse_frame_too_large",
      domainCategory: "payload_too_large",
      message,
    });
  }
}

/**
 * Pure, stateless, runtime-agnostic W3C Server-Sent Events parser:
 * - Isolates per-stream `TextDecoder` state across arbitrary multi-byte UTF-8 chunk boundaries;
 * - Enforces a hard `4 MiB` (`maxFrameBytes`) ceiling on buffered single-frame bytes;
 * - Discards unterminated trailing data at EOF lacking `\n\n` per W3C SSE §9.2.6 (`P1-3`).
 */
export async function* parseSseStream(
  chunks: AsyncIterable<Uint8Array | string>,
  options?: ParseSseStreamOptions,
): AsyncGenerator<ParsedSseFrame, void, undefined> {
  const maxFrameBytes = options?.maxFrameBytes ?? MAX_SSE_FRAME_BYTES;
  const utf8Decoder = new TextDecoder();
  const utf8Encoder = new TextEncoder();
  const utf8ByteLength = (text: string): number =>
    utf8Encoder.encode(text).byteLength;
  let sawFirstChunk = false;
  let buffer = "";
  let currentId: string | undefined;
  let currentEvent = "message";
  let dataLines: string[] = [];
  let accumulatedFrameBytes = 0;

  const assertWithinFrameBudget = (extraBytes: number): void => {
    if (accumulatedFrameBytes + extraBytes > maxFrameBytes) {
      throw new SseStreamError(
        `SSE buffered frame exceeded maximum size of ${maxFrameBytes} bytes`,
      );
    }
  };

  const flushFrame = (): ParsedSseFrame | undefined => {
    accumulatedFrameBytes = 0;
    if (dataLines.length === 0) {
      currentEvent = "message";
      return undefined;
    }
    const frame: ParsedSseFrame = {
      event: currentEvent,
      data: dataLines.join("\n"),
      ...(currentId === undefined ? {} : { id: currentId }),
    };
    currentEvent = "message";
    dataLines = [];
    return frame;
  };

  const processAvailableLines = function* (): Generator<
    ParsedSseFrame,
    void,
    undefined
  > {
    let newlineIdx = buffer.indexOf("\n");
    if (newlineIdx === -1) {
      assertWithinFrameBudget(utf8ByteLength(buffer));
      return;
    }

    while (newlineIdx !== -1) {
      let line = buffer.slice(0, newlineIdx);
      buffer = buffer.slice(newlineIdx + 1);
      if (line.endsWith("\r")) {
        line = line.slice(0, -1);
      }

      if (line === "") {
        const frame = flushFrame();
        if (frame) yield frame;
      } else if (!line.startsWith(":")) {
        const lineBytes = utf8ByteLength(line) + 1;
        assertWithinFrameBudget(lineBytes);
        accumulatedFrameBytes += lineBytes;

        const colonIdx = line.indexOf(":");
        const field = colonIdx === -1 ? line : line.slice(0, colonIdx);
        let value = colonIdx === -1 ? "" : line.slice(colonIdx + 1);
        if (value.startsWith(" ")) {
          value = value.slice(1);
        }
        if (field === "id" && !value.includes("\0")) {
          currentId = value;
        } else if (field === "event") {
          currentEvent = value || "message";
        } else if (field === "data") {
          dataLines.push(value);
        }
      }

      newlineIdx = buffer.indexOf("\n");
    }

    if (buffer.length > 0) {
      assertWithinFrameBudget(utf8ByteLength(buffer));
    }
  };

  for await (const rawChunk of chunks) {
    let text =
      typeof rawChunk === "string"
        ? rawChunk
        : utf8Decoder.decode(rawChunk, { stream: true });
    if (!sawFirstChunk && text.length > 0) {
      sawFirstChunk = true;
      if (text.startsWith("\uFEFF")) {
        text = text.slice(1);
      }
    }
    if (text.length === 0) continue;
    if (!text.includes("\n")) {
      assertWithinFrameBudget(utf8ByteLength(buffer) + utf8ByteLength(text));
    }
    buffer += text;
    yield* processAvailableLines();
  }

  const tail = utf8Decoder.decode();
  if (tail.length > 0) {
    buffer += tail;
    yield* processAvailableLines();
  }
  // W3C SSE §9.2.6: any incomplete frame at EOF without a terminating blank line (`\n\n`) is discarded.
}

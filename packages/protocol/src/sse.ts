export interface ParsedSseFrame {
  readonly data: string;
  readonly event: string;
  readonly id?: string;
}

/**
 * Pure, stateless, runtime-agnostic W3C Server-Sent Events parser handling arbitrary chunk
 * boundaries (including multi-byte UTF-8 sequences split across chunks), `\r\n` / `\n` line
 * endings, leading UTF-8 BOM stripping, multi-line `data:` blocks, and `:` keepalive comments.
 */
export async function* parseSseStream(
  chunks: AsyncIterable<Uint8Array | string>,
): AsyncGenerator<ParsedSseFrame, void, undefined> {
  const utf8Decoder = new TextDecoder();
  let sawFirstChunk = false;
  let buffer = "";
  let currentId: string | undefined;
  let currentEvent = "message";
  let dataLines: string[] = [];

  const flushFrame = (): ParsedSseFrame | undefined => {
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
    buffer += text;

    let newlineIdx = buffer.indexOf("\n");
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
  }

  buffer += utf8Decoder.decode();
  if (buffer.length > 0) {
    const trailing = buffer.endsWith("\r") ? buffer.slice(0, -1) : buffer;
    if (trailing.startsWith("data:")) {
      const val = trailing.slice(5);
      dataLines.push(val.startsWith(" ") ? val.slice(1) : val);
    }
  }
  const tailFrame = flushFrame();
  if (tailFrame) yield tailFrame;
}

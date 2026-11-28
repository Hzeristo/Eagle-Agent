import type http from "node:http";

export const DEFAULT_SSE_KEEPALIVE_MS = 15_000;
export const DEFAULT_SSE_MAX_BUFFERED_BYTES = 1_048_576;

export type SseCloseReason = "closed" | "evicted" | "disconnected";

export interface SseFrameInput {
  readonly data: unknown;
  readonly event?: string;
  readonly id?: number | string;
}

export interface CreateBoundedSseSinkOptions {
  readonly extraHeaders?: Readonly<Record<string, string>>;
  readonly keepaliveMs?: number;
  readonly maxBufferedBytes?: number;
  readonly onClose?: (reason: SseCloseReason) => void;
  readonly req?: http.IncomingMessage;
  readonly res: http.ServerResponse;
  readonly sseCleanups?: Set<() => void>;
}

export interface BoundedSseSink {
  close(): void;
  readonly isClosed: boolean;
  writeFrame(frame: SseFrameInput): boolean;
}

/**
 * Bounded SSE sink (`Pillar 5.2`):
 * - Emits standard SSE headers + `15_000ms` `.unref()` keepalive comments;
 * - Guarantees idempotent single-run listener & timer cleanup;
 * - Evicts slow consumers whose socket write buffer exceeds `1 MiB` (`res.writableLength > 1_048_576`)
 *   so daemon heap residency stays `O(1)`.
 */
export function createBoundedSseSink(
  options: CreateBoundedSseSinkOptions,
): BoundedSseSink {
  const { req, res, sseCleanups } = options;
  const keepaliveMs = options.keepaliveMs ?? DEFAULT_SSE_KEEPALIVE_MS;
  const maxBufferedBytes =
    options.maxBufferedBytes ?? DEFAULT_SSE_MAX_BUFFERED_BYTES;

  if (!res.headersSent && !res.destroyed) {
    res.writeHead(200, {
      "Content-Type": "text/event-stream; charset=utf-8",
      "Cache-Control": "no-cache, no-store",
      Connection: "keep-alive",
      "X-Accel-Buffering": "no",
      ...options.extraHeaders,
    });
    res.flushHeaders();
  }

  let closed = false;
  let keepalive: ReturnType<typeof setInterval> | undefined;

  const onSocketGone = () => {
    finalize("disconnected");
  };

  const closePublic = () => {
    finalize("closed");
  };

  function finalize(reason: SseCloseReason): void {
    if (closed) return;
    closed = true;
    if (keepalive !== undefined) {
      clearInterval(keepalive);
      keepalive = undefined;
    }
    req?.off("close", onSocketGone);
    res.off("close", onSocketGone);
    res.off("error", onSocketGone);
    sseCleanups?.delete(closePublic);

    if (reason === "evicted") {
      if (!res.destroyed) {
        res.destroy();
      }
    } else if (reason === "closed") {
      if (!res.destroyed && !res.writableEnded) {
        res.end();
      }
    }
    options.onClose?.(reason);
  }

  req?.once("close", onSocketGone);
  res.once("close", onSocketGone);
  res.once("error", onSocketGone);
  sseCleanups?.add(closePublic);

  if (keepaliveMs > 0) {
    keepalive = setInterval(() => {
      if (closed || res.destroyed || res.writableEnded) {
        finalize("disconnected");
        return;
      }
      if (res.writableLength > maxBufferedBytes) {
        finalize("evicted");
        return;
      }
      res.write(": keepalive\n\n");
      if (res.writableLength > maxBufferedBytes) {
        finalize("evicted");
      }
    }, keepaliveMs);
    keepalive.unref();
  }

  return {
    get isClosed(): boolean {
      return closed;
    },
    writeFrame(frame: SseFrameInput): boolean {
      if (closed || res.destroyed || res.writableEnded) {
        finalize("disconnected");
        return false;
      }
      if (res.writableLength > maxBufferedBytes) {
        finalize("evicted");
        return false;
      }
      const lines: string[] = [];
      if (frame.id !== undefined) {
        lines.push(`id: ${String(frame.id).replace(/[\r\n]/g, "")}`);
      }
      if (frame.event) {
        lines.push(`event: ${frame.event.replace(/[\r\n]/g, "")}`);
      }
      lines.push(`data: ${JSON.stringify(frame.data)}`);
      res.write(`${lines.join("\n")}\n\n`);
      if (res.writableLength > maxBufferedBytes) {
        finalize("evicted");
        return false;
      }
      return true;
    },
    close: closePublic,
  };
}

import type http from "node:http";
import { Deferred, Effect, type Scope } from "effect";

export const DEFAULT_SSE_KEEPALIVE_MS = 15_000;
export const DEFAULT_SSE_MAX_BUFFERED_BYTES = 1_048_576;

export type SseCloseReason = "closed" | "evicted" | "disconnected";

export interface SseFrameInput {
  readonly data: unknown;
  readonly event?: string;
  readonly id?: number | string;
}

export interface ScopedSseOptions {
  readonly extraHeaders?: Readonly<Record<string, string>>;
  readonly keepaliveMs?: number;
  readonly maxBufferedBytes?: number;
  readonly onClose?: (reason: SseCloseReason) => void;
  readonly req?: http.IncomingMessage;
  readonly res: http.ServerResponse;
  readonly sseCleanups?: Set<() => void>;
}

export interface ScopedSseWriter {
  close(): void;
  readonly isClosed: boolean;
  writeFrame(frame: SseFrameInput): boolean;
}

/**
 * `Effect.Scope`-governed bounded SSE stream runner:
 * - Emits standard SSE headers + `Effect.sleep` keepalive comments without `setInterval`;
 * - Evicts slow consumers exceeding `1 MiB` (`res.writableLength > maxBufferedBytes`) so daemon heap stays `O(1)`;
 * - Deterministically closes its `Scope` (unsubscribing `PubSub` / interrupting fibers) on socket close or eviction.
 */
export function runScopedSseEffect(
  options: ScopedSseOptions,
  body: (writer: ScopedSseWriter) => Effect.Effect<void, unknown, Scope.Scope>,
): Effect.Effect<SseCloseReason, unknown> {
  return Effect.scoped(
    Effect.gen(function* () {
      const { req, res, sseCleanups } = options;
      const keepaliveMs = options.keepaliveMs ?? DEFAULT_SSE_KEEPALIVE_MS;
      const maxBufferedBytes =
        options.maxBufferedBytes ?? DEFAULT_SSE_MAX_BUFFERED_BYTES;
      const closedDeferred = yield* Deferred.make<SseCloseReason>();
      let closed = false;
      let closeReason: SseCloseReason = "closed";

      const onSocketGone = (): void => {
        finalize("disconnected");
      };
      const closePublic = (): void => {
        finalize("closed");
      };

      const finalize = (reason: SseCloseReason): void => {
        if (closed) return;
        closed = true;
        closeReason = reason;
        req?.off("close", onSocketGone);
        res.off("close", onSocketGone);
        res.off("error", onSocketGone);
        sseCleanups?.delete(closePublic);

        if (reason === "evicted") {
          if (!res.destroyed) res.destroy();
        } else if (
          reason === "closed" &&
          !res.destroyed &&
          !res.writableEnded
        ) {
          res.end();
        }
        options.onClose?.(reason);
        Deferred.doneUnsafe(closedDeferred, Effect.succeed(reason));
      };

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

      req?.once("close", onSocketGone);
      res.once("close", onSocketGone);
      res.once("error", onSocketGone);
      sseCleanups?.add(closePublic);
      yield* Effect.addFinalizer(() =>
        Effect.sync(() => {
          finalize("closed");
        }),
      );

      if (keepaliveMs > 0) {
        yield* Effect.forkScoped(
          Effect.forever(
            Effect.sleep(keepaliveMs).pipe(
              Effect.andThen(
                Effect.sync(() => {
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
                }),
              ),
            ),
          ),
        );
      }

      const writer: ScopedSseWriter = {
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

      yield* Effect.raceFirst(
        body(writer).pipe(
          Effect.ensuring(
            Effect.sync(() => {
              finalize("closed");
            }),
          ),
        ),
        Deferred.await(closedDeferred),
      );
      return closeReason;
    }),
  );
}

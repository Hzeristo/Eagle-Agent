import { describe, expect, it } from "vitest";
import { ConfigError } from "@mas-chat/config";
import { InvalidSessionIdError } from "@mas-chat/storage";
import { DaemonGatewayError } from "./daemon-bridge.js";
import {
  BadRequestError,
  ForbiddenOriginError,
  NotFoundError,
  PayloadTooLargeError,
  statusForError,
  UnauthorizedError,
} from "./http.js";
import {
  createInitialWorkbenchState,
  createWorkbenchStore,
  resolveComposerSubmitGear,
} from "./workbench-store.js";

describe("WorkbenchStore single-store projection & 4-Gear Composer invariants", () => {
  it.each([null, "openai", "gemini"] as const)(
    "boots with explicit selectedBackend=%s without implicitly inferring a provider",
    (selectedBackend) => {
      const store = createWorkbenchStore(createInitialWorkbenchState());
      store.dispatch({
        type: "BOOTSTRAP_LOADED",
        payload: {
          migrationRequired: false,
          selectedBackend,
          providers: {
            openai: {
              provider: "openai",
              model: "gpt-6-astra",
              apiKeyConfigured: true,
            },
            gemini: {
              provider: "gemini",
              model: "gemini-4-argon",
              apiKeyConfigured: true,
            },
          },
          daemon: {
            bots: [],
            jobs: [],
            usageByRole: [],
            latestEventSeq: 3,
          },
        },
      });

      const state = store.getState();
      expect(state.connection).toBe("live");
      expect(state.preferredBackend).toBe(selectedBackend);
      expect(state.selectedBotId).toBeNull();
      expect(state.lastEventSeq).toBe(3);
    },
  );

  it("switches into migration_required mode without auto-creating bots when legacy v3 is detected", () => {
    const store = createWorkbenchStore(createInitialWorkbenchState());
    store.dispatch({
      type: "BOOTSTRAP_LOADED",
      payload: {
        migrationRequired: true,
        selectedBackend: "gemini",
        dataDirectory: "/tmp/legacy-v3",
      },
    });
    expect(store.getState().connection).toBe("migration_required");
    expect(store.getState().bots).toEqual([]);
  });

  it("enforces monotonic Last-Event-ID cursor idempotency and ignores duplicate SSE sequence numbers", () => {
    const store = createWorkbenchStore(createInitialWorkbenchState());
    store.dispatch({
      type: "BOOTSTRAP_LOADED",
      payload: {
        migrationRequired: false,
        daemon: {
          bots: [
            {
              botId: "astra",
              binding: {
                provider: "openai",
                api: "responses",
                model: "gpt-6-astra",
              },
              status: "idle",
              maxToolRounds: 6,
              createdAt: "2026-11-28T00:00:00.000Z",
              updatedAt: "2026-11-28T00:00:00.000Z",
            },
          ],
          botSignalCounts: { astra: { pending: 0, staged: 0 } },
          jobs: [],
          usageByRole: [],
          latestEventSeq: 10,
        },
      },
    });

    const signalEvent = {
      seq: 11,
      at: "2026-11-28T00:01:00.000Z",
      kind: "signal_enqueued",
      botId: "astra",
      payload: { signalId: 1, status: "staged" },
    };

    store.dispatch({ type: "KERNEL_EVENT_RECEIVED", event: signalEvent });
    expect(store.getState().botSignalCounts.astra).toEqual({
      pending: 0,
      staged: 1,
    });

    // Duplicate replay of seq 11 or older seq 9 must be a strict no-op!
    store.dispatch({ type: "KERNEL_EVENT_RECEIVED", event: signalEvent });
    store.dispatch({
      type: "KERNEL_EVENT_RECEIVED",
      event: { ...signalEvent, seq: 9 },
    });
    expect(store.getState().botSignalCounts.astra).toEqual({
      pending: 0,
      staged: 1,
    });
    expect(store.getState().lastEventSeq).toBe(11);
  });

  it("resolves 4-Gear Full-Duplex Composer actions accurately across idle, pre-first-token, and streaming phases", () => {
    // Idle -> normal Say
    expect(
      resolveComposerSubmitGear({
        isBotRunning: false,
        modKey: false,
        coalesceArmed: true,
      }),
    ).toBe("say");

    // Running + plain Enter -> Gear 2 Soft Steer
    expect(
      resolveComposerSubmitGear({
        isBotRunning: true,
        modKey: false,
        coalesceArmed: false,
        liveState: {
          phase: "EXECUTING_LOCAL_TOOLS",
          interactionIndex: 1,
          visibleChars: 0,
          pendingSteerCount: 0,
          canCoalesce: false,
        },
      }),
    ).toBe("steer");

    // Running + Ctrl/Cmd+Enter -> Gear 3 Surgical Step Preempt
    expect(
      resolveComposerSubmitGear({
        isBotRunning: true,
        modKey: true,
        coalesceArmed: false,
      }),
    ).toBe("preempt_step");

    // Running + Coalesce armed before first visible char on interaction 0 -> Gear 1 Coalesce
    expect(
      resolveComposerSubmitGear({
        isBotRunning: true,
        modKey: false,
        coalesceArmed: true,
        liveState: {
          phase: "STEP_QUEUED_OR_THINKING",
          interactionIndex: 0,
          visibleChars: 0,
          pendingSteerCount: 0,
          canCoalesce: true,
        },
      }),
    ).toBe("coalesce");

    // Once visibleChars > 0 (canCoalesce === false), armed Coalesce safely downgrades to Gear 2 Steer
    expect(
      resolveComposerSubmitGear({
        isBotRunning: true,
        modKey: false,
        coalesceArmed: true,
        liveState: {
          phase: "STEP_STREAMING_TEXT",
          interactionIndex: 0,
          visibleChars: 42,
          pendingSteerCount: 0,
          canCoalesce: false,
        },
      }),
    ).toBe("steer");
  });

  it("maps CodedDomainError categories exhaustively to deterministic HTTP status codes", () => {
    expect(statusForError(new BadRequestError("bad"))).toBe(400);
    expect(statusForError(new ConfigError("bad env"))).toBe(400);
    expect(statusForError(new InvalidSessionIdError("../bad"))).toBe(400);
    expect(statusForError(new UnauthorizedError())).toBe(401);
    expect(statusForError(new ForbiddenOriginError())).toBe(403);
    expect(statusForError(new NotFoundError("missing"))).toBe(404);
    expect(
      statusForError(Object.assign(new Error("missing"), { code: "ENOENT" })),
    ).toBe(404);
    expect(
      statusForError(
        new DaemonGatewayError(
          "legacy_v3_migration_required",
          "conflict",
          "migrate first",
        ),
      ),
    ).toBe(409);
    expect(statusForError(new PayloadTooLargeError())).toBe(413);
    expect(
      statusForError(
        new DaemonGatewayError("daemon_down", "upstream_failure", "down"),
      ),
    ).toBe(502);
    expect(statusForError(new Error("unexpected internal bug"))).toBe(500);
  });
});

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

  it("freezes BoardWorkbenchView.draftBaseRevision across concurrent board updates until dirtyDraft clears", () => {
    const store = createWorkbenchStore(createInitialWorkbenchState());
    store.dispatch({
      type: "BOARD_LOADED",
      board: {
        revision: 0,
        content: "## Active Focus\nInitial\n",
        sections: [],
        liveStateXml: "<live_state />",
        updatedAt: "2026-11-28T00:00:00.000Z",
      },
    });
    expect(store.getState().board?.draftBaseRevision).toBeUndefined();

    // User starts editing at revision 0 -> draftBaseRevision freezes at 0
    store.dispatch({
      type: "BOARD_DRAFT_CHANGED",
      draft: "## Active Focus\nUser local edit\n",
    });
    expect(store.getState().board?.revision).toBe(0);
    expect(store.getState().board?.draftBaseRevision).toBe(0);

    // Concurrent bot commits revision 1 + background BOARD_LOADED refreshes head
    store.dispatch({
      type: "KERNEL_EVENT_RECEIVED",
      event: {
        seq: 1,
        at: "2026-11-28T00:02:00.000Z",
        kind: "board_updated",
        payload: { toRevision: 1 },
      },
    });
    store.dispatch({
      type: "BOARD_LOADED",
      board: {
        revision: 1,
        content: "## Active Focus\nInitial\n\n## Bot Section\nAdded\n",
        sections: [],
        liveStateXml: "<live_state />",
        updatedAt: "2026-11-28T00:02:00.000Z",
      },
    });
    expect(store.getState().board?.revision).toBe(1);
    expect(store.getState().board?.draftBaseRevision).toBe(0);
    expect(store.getState().board?.dirtyDraft).toBe(
      "## Active Focus\nUser local edit\n",
    );

    // Further typing while dirty keeps draftBaseRevision anchored at 0
    store.dispatch({
      type: "BOARD_DRAFT_CHANGED",
      draft: "## Active Focus\nUser local edit v2\n",
    });
    expect(store.getState().board?.draftBaseRevision).toBe(0);

    // Clearing draft resets draftBaseRevision to undefined
    store.dispatch({ type: "BOARD_DRAFT_CHANGED", draft: undefined });
    expect(store.getState().board?.draftBaseRevision).toBeUndefined();

    // Race check: board_updated(toRevision: 2) arrives BEFORE BOARD_LOADED(rev 2) resolves,
    // and user begins typing against the still-displayed rev 1 content -> draftBaseRevision MUST anchor at 1!
    store.dispatch({
      type: "KERNEL_EVENT_RECEIVED",
      event: {
        seq: 2,
        at: "2026-11-28T00:03:00.000Z",
        kind: "board_updated",
        payload: { toRevision: 2 },
      },
    });
    expect(store.getState().board?.revision).toBe(1);
    expect(store.getState().board?.remoteRevision).toBe(2);
    store.dispatch({
      type: "BOARD_DRAFT_CHANGED",
      draft: "## Active Focus\nEdited from rev 1 text\n",
    });
    expect(store.getState().board?.draftBaseRevision).toBe(1);
  });

  it("steps liveState purely inside reduceKernelEvent and preserves null/0 dailyWorkerBudgetUsd", () => {
    const store = createWorkbenchStore(createInitialWorkbenchState());
    const bot = {
      botId: "astra",
      displayName: "Astra",
      binding: {
        provider: "openai" as const,
        api: "responses" as const,
        model: "gpt-6-astra",
      },
      status: "running" as const,
      maxToolRounds: 6,
      createdAt: "2026-11-28T00:00:00.000Z",
      updatedAt: "2026-11-28T00:00:00.000Z",
    };
    store.dispatch({
      type: "BOOTSTRAP_LOADED",
      payload: {
        migrationRequired: false,
        dailyWorkerBudgetUsd: null,
        daemon: {
          bootId: "boot-1",
          bots: [bot],
          jobs: [],
          usageByRole: [],
          latestEventSeq: 0,
        },
      },
    });
    store.dispatch({
      type: "BOT_TIMELINE_LOADED",
      timeline: {
        bot,
        epochs: [],
        isRunning: true,
        loadedAt: 1,
        signals: [],
        totalEpochCount: 1,
      },
    });
    expect(store.getState().bootId).toBe("boot-1");
    expect(store.getState().dailyWorkerBudgetUsd).toBeNull();

    // First thinking delta before visible text -> canCoalesce stays true
    store.dispatch({
      type: "KERNEL_EVENT_RECEIVED",
      event: {
        seq: 1,
        at: "2026-11-28T00:01:00.000Z",
        kind: "bot_turn_event",
        botId: "astra",
        payload: {
          kind: "reasoning",
          delta: "Thinking...",
          eventIndex: 0,
          itemId: "r1",
          sourceType: "response.reasoning_summary_text.delta",
        },
      },
    });
    expect(store.getState().timelinesByBot.astra?.liveState).toMatchObject({
      phase: "STEP_QUEUED_OR_THINKING",
      interactionIndex: 0,
      visibleChars: 0,
      canCoalesce: true,
    });

    // Assistant visible text arrives -> pure reducer flips phase & canCoalesce = false
    store.dispatch({
      type: "KERNEL_EVENT_RECEIVED",
      event: {
        seq: 2,
        at: "2026-11-28T00:01:01.000Z",
        kind: "bot_turn_event",
        botId: "astra",
        payload: {
          kind: "assistant_text",
          delta: "Hello world",
          phase: "final_answer",
          eventIndex: 1,
          itemId: "m1",
          sourceType: "response.output_text.delta",
        },
      },
    });
    expect(store.getState().timelinesByBot.astra?.liveState).toMatchObject({
      phase: "STEP_STREAMING_TEXT",
      visibleChars: 11,
      canCoalesce: false,
    });

    // Authoritative signal_enqueued counts replace optimistic counter drift
    store.dispatch({
      type: "KERNEL_EVENT_RECEIVED",
      event: {
        seq: 3,
        at: "2026-11-28T00:01:02.000Z",
        kind: "signal_enqueued",
        botId: "astra",
        payload: {
          signalId: 42,
          status: "pending",
          counts: { pending: 2, staged: 0 },
        },
      },
    });
    expect(store.getState().botSignalCounts.astra).toEqual({
      pending: 2,
      staged: 0,
    });
  });
});

import { describe, expect, it } from "vitest";
import {
  CellState,
  SuspendReason,
  TurnStreamDeltaPayload,
  WorkspaceEvent,
  type BoardSnapshotDto,
  type ProjectedTurn,
  type ThreadSummarySnapshot,
} from "@mas-chat/protocol";
import {
  createInitialWorkbenchState,
  createWorkbenchStore,
} from "./workbench-store.js";

function makeThread(
  threadId: string,
  state: CellState = CellState.Idle({ turnCount: 0 }),
  parentThreadId: string | null = null,
): ThreadSummarySnapshot {
  return {
    threadId,
    parentThreadId,
    title: `Thread ${threadId}`,
    binding: { provider: "openai", api: "responses", model: "gpt-5.4" },
    state,
    headTurnId: null,
    contextStartTurnId: null,
    seenBoardRev: 0,
    mountPolicy: {
      mountPersonalMemory: parentThreadId === null,
      mountWorkingBoardWrite: parentThreadId === null,
      mountSubagentControl: parentThreadId === null,
    },
    createdAt: "2026-12-01T00:00:00.000Z",
    updatedAt: "2026-12-01T00:00:00.000Z",
  };
}

function makeBoard(revision: number, content: string): BoardSnapshotDto {
  return {
    revision,
    updatedAt: "2026-12-01T00:00:00.000Z",
    lineCount: content.split("\n").length,
    byteLength: content.length,
    content,
    sections: [],
  };
}

describe("WorkbenchStore (Schema v5 Single-Store WorkspaceEvent Projection)", () => {
  it("hydrates from bootstrap snapshot and projects all 4 WorkspaceEvent variants idempotently", () => {
    const store = createWorkbenchStore(createInitialWorkbenchState());
    const root = makeThread("thr_root_1");

    store.dispatch({
      type: "BOOTSTRAP_LOADED",
      payload: {
        selectedBackend: "openai",
        providers: {
          openai: { model: "gpt-5.4", apiKeyConfigured: true },
          gemini: { model: "gemini-3.1-pro-preview", apiKeyConfigured: true },
        },
        daemon: {
          dataDirectory: "/tmp/v5",
          threads: [root as unknown as Record<string, never>],
          cursor: { bootId: "boot_1", latestSeq: 5, oldestReplaySeq: 1 },
          dailySubagentBudgetUsd: 2,
          foldTriggerChars: 180_000,
          frameCeilingChars: 240_000,
          unconsumedFrictionCount: 0,
        },
      },
    });

    expect(store.getState().selectedThreadId).toBe("thr_root_1");
    expect(store.getState().lastEventSeq).toBe(5);
    expect(store.getState().bootId).toBe("boot_1");

    // 1. ThreadStateChanged advances seq and updates thread state
    const runningThread = makeThread(
      "thr_root_1",
      CellState.Running({
        turnId: "t_1",
        stepIndex: 0,
        wchan: { _tag: "ProviderTtft" },
        retired: {
          completedSteps: 0,
          uniqueDocsRead: 0,
          artifactsWritten: 0,
          stateCommits: 0,
        },
      }),
    );
    store.dispatch({
      type: "WORKSPACE_EVENT_RECEIVED",
      event: WorkspaceEvent.ThreadStateChanged({
        seq: 6,
        at: "2026-12-01T00:00:01.000Z",
        thread: runningThread,
      }),
    });
    expect(store.getState().lastEventSeq).toBe(6);
    expect(CellState.$is("Running")(store.getState().threads[0]!.state)).toBe(true);

    // 2. Unsequenced TurnStreamDelta accumulates live streaming text & tool steps
    store.dispatch({
      type: "WORKSPACE_EVENT_RECEIVED",
      event: WorkspaceEvent.TurnStreamDelta({
        at: "2026-12-01T00:00:02.000Z",
        threadId: "thr_root_1",
        turnId: "t_1",
        delta: TurnStreamDeltaPayload.Reasoning({
          stepIndex: 0,
          itemId: "r1",
          text: "Thinking...",
        }),
      }),
    });
    store.dispatch({
      type: "WORKSPACE_EVENT_RECEIVED",
      event: WorkspaceEvent.TurnStreamDelta({
        at: "2026-12-01T00:00:03.000Z",
        threadId: "thr_root_1",
        turnId: "t_1",
        delta: TurnStreamDeltaPayload.AssistantText({
          stepIndex: 0,
          itemId: "m1",
          phase: "final_answer",
          text: "Hello ",
        }),
      }),
    });
    store.dispatch({
      type: "WORKSPACE_EVENT_RECEIVED",
      event: WorkspaceEvent.TurnStreamDelta({
        at: "2026-12-01T00:00:04.000Z",
        threadId: "thr_root_1",
        turnId: "t_1",
        delta: TurnStreamDeltaPayload.AssistantText({
          stepIndex: 0,
          itemId: "m1",
          phase: "final_answer",
          text: "world!",
        }),
      }),
    });
    const live = store.getState().detailsByThread["thr_root_1"]?.liveTurn;
    expect(live?.reasoningText).toBe("Thinking...");
    expect(live?.finalText).toBe("Hello world!");

    // 3. TurnCommitted seals turn & clears live streaming turn
    const turn: ProjectedTurn = {
      turnId: "t_1",
      threadId: "thr_root_1",
      provider: "openai",
      startedAt: "2026-12-01T00:00:01.000Z",
      at: "2026-12-01T00:00:05.000Z",
      status: "completed",
      userText: "Hi",
      parts: [
        {
          kind: "final_answer",
          id: "m1",
          phase: "final_answer",
          text: "Hello world!",
          citations: [],
        },
      ],
    };
    store.dispatch({
      type: "WORKSPACE_EVENT_RECEIVED",
      event: WorkspaceEvent.TurnCommitted({
        seq: 7,
        at: "2026-12-01T00:00:05.000Z",
        threadId: "thr_root_1",
        turn,
      }),
    });
    expect(store.getState().lastEventSeq).toBe(7);
    expect(store.getState().detailsByThread["thr_root_1"]?.turns.length).toBe(1);
    expect(store.getState().detailsByThread["thr_root_1"]?.liveTurn).toBeUndefined();

    // Duplicate seq <= 7 is ignored idempotently
    store.dispatch({
      type: "WORKSPACE_EVENT_RECEIVED",
      event: WorkspaceEvent.ThreadStateChanged({
        seq: 6,
        at: "2026-12-01T00:00:01.000Z",
        thread: makeThread(
          "thr_root_1",
          CellState.Suspended({
            turnId: "t_1",
            pendingCallId: "c1",
            reason: SuspendReason.AskingUser({ question: "stale?" }),
          }),
        ),
      }),
    });
    expect(CellState.$is("Running")(store.getState().threads[0]!.state)).toBe(true);
  });

  it("preserves frozen CAS draftBaseRevision on BOARD.md across remote WorkspaceResourceChanged & BOARD_LOADED refreshes", () => {
    const store = createWorkbenchStore(createInitialWorkbenchState());
    store.dispatch({ type: "BOARD_LOADED", board: makeBoard(3, "# Board\nrev 3") });
    store.dispatch({ type: "BOARD_DRAFT_CHANGED", draft: "# Board\nuser edit" });

    expect(store.getState().board?.draftBaseRevision).toBe(3);

    store.dispatch({
      type: "WORKSPACE_EVENT_RECEIVED",
      event: WorkspaceEvent.WorkspaceResourceChanged({
        seq: 10,
        at: "2026-12-01T00:00:10.000Z",
        resource: "board",
        revisionOrId: 4,
      }),
    });
    expect(store.getState().board?.remoteRevision).toBe(4);
    expect(store.getState().board?.draftBaseRevision).toBe(3);

    store.dispatch({ type: "BOARD_LOADED", board: makeBoard(4, "# Board\nremote rev 4") });
    expect(store.getState().board?.revision).toBe(4);
    expect(store.getState().board?.dirtyDraft).toBe("# Board\nuser edit");
    expect(store.getState().board?.draftBaseRevision).toBe(3);
  });
});

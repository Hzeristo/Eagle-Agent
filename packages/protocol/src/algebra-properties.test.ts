import * as Arbitrary from "effect/Arbitrary";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import { describe, expect, it } from "vitest";
import {
  BUSY_SUBMIT_POLICIES,
  CellState,
  decideCellCommand,
  emptyRetiredWork,
  evaluateThreadGate,
  isCellStateSettled,
  isSuspendReasonInteractiveQuestion,
  RESOLVE_CALL_SOURCES,
  SuspendReason,
  THREAD_COMMAND_SOURCES,
  THREAD_EXIT_KINDS,
  THREAD_INTERRUPT_MODES,
  ThreadCommand,
  ThreadGateSpec,
  WaitChannel,
  type ThreadExitKind,
} from "./agent-events.js";
import { buildFoldedHistoryFromTurns, foldColdTurn } from "./folding.js";
import { parseSseStream } from "./sse.js";
import type { BackendProvider, ResolvedTurn } from "./types.js";

async function assertProperty<A>(
  arb: Arbitrary.Arbitrary<A>,
  predicate: (value: A) => boolean | Effect.Effect<boolean>,
  runs = 80,
): Promise<void> {
  const result = await Effect.runPromise(
    Arbitrary.checkEffect(arb, predicate, { runs, seed: 20260507 }),
  );
  const failure = Arbitrary.formatCheckFailure(result);
  expect(failure, failure).toBeUndefined();
}

const safeIdArb = Arbitrary.schema(Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 99 }))).pipe(
  Arbitrary.map((n) => `id_${n}`),
);

const suspendReasonArb: Arbitrary.Arbitrary<SuspendReason> = Arbitrary.all({
  tag: Arbitrary.schema(Schema.Literals(["AskingParent", "AskingUser", "AwaitingThreads", "AwaitingApproval"])),
  q: Arbitrary.schema(Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 50 }))),
}).pipe(
  Arbitrary.map(({ q, tag }) => {
    switch (tag) {
      case "AskingParent":
        return SuspendReason.AskingParent({ question: `Question ${q}?` });
      case "AskingUser":
        return SuspendReason.AskingUser({ question: `User question ${q}?` });
      case "AwaitingThreads":
        return SuspendReason.AwaitingThreads({
          gate: ThreadGateSpec.All({ threadIds: ["sub_1", "sub_2"] }),
        });
      case "AwaitingApproval":
        return SuspendReason.AwaitingApproval({
          ticketId: `tkt_${q}`,
          actionSummary: `Approve ${q}`,
        });
    }
  }),
);

const cellStateArb: Arbitrary.Arbitrary<CellState> = Arbitrary.all({
  tag: Arbitrary.schema(Schema.Literals(["Idle", "Queued", "Running", "Suspended", "Archived"])),
  n: Arbitrary.schema(Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: 20 }))),
  callId: safeIdArb,
  reason: suspendReasonArb,
  exitKind: Arbitrary.schema(Schema.Literals(THREAD_EXIT_KINDS)),
}).pipe(
  Arbitrary.map(({ callId, exitKind, n, reason, tag }) => {
    switch (tag) {
      case "Idle":
        return CellState.Idle({ turnCount: n });
      case "Queued":
        return CellState.Queued({ pendingCount: Math.max(1, n) });
      case "Running":
        return CellState.Running({
          turnId: `t_${n}`,
          stepIndex: n,
          wchan: WaitChannel.ProviderTtft(),
          retired: emptyRetiredWork(),
        });
      case "Suspended":
        return CellState.Suspended({
          turnId: `t_${n}`,
          pendingCallId: callId,
          reason,
        });
      case "Archived":
        return CellState.Archived({ exitKind: exitKind as ThreadExitKind });
    }
  }),
);

const threadCommandArb: Arbitrary.Arbitrary<ThreadCommand> = Arbitrary.all({
  tag: Arbitrary.schema(Schema.Literals(["Submit", "Interrupt", "ResolveCall", "Rewind", "Archive"])),
  cmdId: safeIdArb,
  callId: safeIdArb,
  busyPolicy: Arbitrary.schema(Schema.Literals(BUSY_SUBMIT_POLICIES)),
  source: Arbitrary.schema(Schema.Literals(THREAD_COMMAND_SOURCES)),
  mode: Arbitrary.schema(Schema.Literals(THREAD_INTERRUPT_MODES)),
  resolveSource: Arbitrary.schema(Schema.Literals(RESOLVE_CALL_SOURCES)),
  rollover: Arbitrary.schema(Schema.Boolean),
  exitKind: Arbitrary.schema(Schema.Literals(THREAD_EXIT_KINDS)),
}).pipe(
  Arbitrary.map(
    ({ busyPolicy, callId, cmdId, exitKind, mode, resolveSource, rollover, source, tag }) => {
      switch (tag) {
        case "Submit":
          return ThreadCommand.Submit({
            commandId: cmdId,
            prompt: `Prompt ${cmdId}`,
            source,
            busyPolicy,
            ...(rollover ? { rollover: true } : {}),
          });
        case "Interrupt":
          return ThreadCommand.Interrupt({
            commandId: cmdId,
            mode,
            actorId: "user",
          });
        case "ResolveCall":
          return ThreadCommand.ResolveCall({
            commandId: cmdId,
            callId,
            output: { ok: true },
            source: resolveSource,
          });
        case "Rewind":
          return ThreadCommand.Rewind({
            commandId: cmdId,
            toTurnId: "t_1",
          });
        case "Archive":
          return ThreadCommand.Archive({
            commandId: cmdId,
            exitKind,
          });
      }
    },
  ),
);

function makeSyntheticTurn(
  provider: BackendProvider,
  index: number,
  userText: string,
  answerText: string,
  toolPayloadChars: number,
  steerText?: string,
): ResolvedTurn {
  const turnId = `t_${index}`;
  const parentTurnId = index > 0 ? `t_${index - 1}` : null;
  const padding = "x".repeat(toolPayloadChars);
  if (provider === "openai") {
    return {
      turnId,
      parentTurnId,
      lineage: { parentTurnId },
      startedAt: "2026-12-01T00:00:00.000Z",
      at: "2026-12-01T00:00:01.000Z",
      status: "completed",
      configuration: {
        model: "gpt-5.4",
        background: true,
        store: false,
        stream: true,
        tools: [],
      },
      inputItems: [{ type: "message", role: "user", content: userText }],
      outputItems: [
        {
          id: `fc_${index}`,
          type: "function_call",
          call_id: `call_${index}`,
          name: "read_web",
          arguments: JSON.stringify({ url: `https://example.com/${index}` }),
        },
        {
          type: "function_call_output",
          call_id: `call_${index}`,
          output: JSON.stringify({ ok: true, content: padding }),
        },
        ...(steerText
          ? [
              {
                type: "message",
                role: "user",
                content: `<steer_update>${steerText}</steer_update>`,
              },
            ]
          : []),
        {
          id: `msg_${index}`,
          type: "message",
          role: "assistant",
          phase: "final_answer",
          content: [{ type: "output_text", text: answerText }],
        },
      ],
    };
  }
  return {
    turnId,
    parentTurnId,
    lineage: { parentTurnId },
    startedAt: "2026-12-01T00:00:00.000Z",
    at: "2026-12-01T00:00:01.000Z",
    status: "completed",
    configuration: {
      model: "gemini-3.1-pro-preview",
      background: true,
      store: true,
      stream: true,
      tools: [],
    },
    inputItems: [{ type: "user_input", content: userText }],
    outputItems: [
      {
        type: "thought",
        summary: `Thinking ${padding.slice(0, 60)}`,
        signature: `sig_${padding.slice(0, 80)}`,
      },
      {
        type: "function_call",
        id: `call_${index}`,
        name: "read_web",
        arguments: { url: `https://example.com/${index}` },
      },
      {
        type: "function_result",
        call_id: `call_${index}`,
        result: { ok: true, content: padding },
      },
      ...(steerText
        ? [{ type: "user_input", content: `<steer_update>${steerText}</steer_update>` }]
        : []),
      {
        type: "model_output",
        content: [{ type: "text", text: answerText }],
      },
    ],
  };
}

describe("Core Pure Algebras — effect/Arbitrary Property-Based Verification", () => {
  it("Law 1: decideCellCommand(CellState, ThreadCommand) is total, absorbs Archived, and obeys Suspended resolution invariants", async () => {
    await assertProperty(
      Arbitrary.all({ state: cellStateArb, command: threadCommandArb }),
      ({ command, state }) => {
        const decision = decideCellCommand(state, command);
        // Archived is an absorbing state for every command
        if (CellState.$is("Archived")(state)) {
          return (
            decision._tag === "IgnoreStaleCommand" &&
            decision.reason === "already_archived"
          );
        }
        // ResolveCall resumes iff state is Suspended with matching callId
        if (ThreadCommand.$is("ResolveCall")(command)) {
          const matches =
            CellState.$is("Suspended")(state) &&
            state.pendingCallId === command.callId;
          return matches
            ? decision._tag === "ResumeSuspendedTurn"
            : decision._tag === "IgnoreStaleCommand";
        }
        // Submit without rollover while Suspended on an interactive question synthesizes ResumeSuspendedTurn
        if (
          CellState.$is("Suspended")(state) &&
          ThreadCommand.$is("Submit")(command) &&
          command.rollover !== true &&
          isSuspendReasonInteractiveQuestion(state.reason)
        ) {
          return (
            decision._tag === "ResumeSuspendedTurn" &&
            decision.synthesizedFromSubmit === true &&
            decision.callId === state.pendingCallId
          );
        }
        return typeof decision._tag === "string";
      },
      120,
    );
  });

  it("Law 2: evaluateThreadGate is monotone under transitions into settled states (Idle/Archived)", async () => {
    const gateArb = Arbitrary.all({
      kind: Arbitrary.schema(Schema.Literals(["All", "Quorum", "FirstSuspended"])),
      required: Arbitrary.schema(Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 3 }))),
      s1: cellStateArb,
      s2: cellStateArb,
      s3: cellStateArb,
    });

    await assertProperty(
      gateArb,
      ({ kind, required, s1, s2, s3 }) => {
        const ids = ["t1", "t2", "t3"];
        const gate: ThreadGateSpec =
          kind === "All"
            ? ThreadGateSpec.All({ threadIds: ids })
            : kind === "Quorum"
              ? ThreadGateSpec.Quorum({ threadIds: ids, required })
              : ThreadGateSpec.FirstSuspended({ threadIds: ids });
        const before = new Map<string, CellState>([
          ["t1", s1],
          ["t2", s2],
          ["t3", s3],
        ]);
        const after = new Map<string, CellState>([
          ["t1", isCellStateSettled(s1) ? s1 : CellState.Idle({ turnCount: 1 })],
          ["t2", s2],
          ["t3", s3],
        ]);
        const satBefore = evaluateThreadGate(gate, before);
        const satAfter = evaluateThreadGate(gate, after);
        // Settling t1 must never un-satisfy an already satisfied gate
        return !satBefore || satAfter;
      },
      100,
    );
  });

  it("Law 3: parseSseStream is invariant to arbitrary UTF-8 byte chunk boundaries", async () => {
    const sseArb = Arbitrary.all({
      frames: Arbitrary.array(
        Arbitrary.all({
          id: Arbitrary.schema(Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 999 }))),
          event: Arbitrary.schema(
            Schema.Literals([
              "ThreadStateChanged",
              "TurnStreamDelta",
              "TurnCommitted",
              "WorkspaceResourceChanged",
            ]),
          ),
          text: Arbitrary.schema(Schema.Literals(["hello", "中文片段", "a:b:c", "line"])),
        }),
        { minLength: 1, maxLength: 6 },
      ),
      cutPoints: Arbitrary.array(
        Arbitrary.schema(Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 60 }))),
        { minLength: 1, maxLength: 12 },
      ),
    });

    await assertProperty(
      sseArb,
      ({ cutPoints, frames }) =>
        Effect.promise(async () => {
          const wire = frames
            .map((f) => `id: ${f.id}\nevent: ${f.event}\ndata: ${JSON.stringify(f)}\n\n`)
            .join("");
          const bytes = new TextEncoder().encode(wire);

          const toAsync = async function* (items: readonly Uint8Array[]) {
            for (const c of items) yield c;
          };

          // Single chunk baseline
          const single: unknown[] = [];
          for await (const frame of parseSseStream(toAsync([bytes]))) {
            single.push(frame);
          }

          // Arbitrary multi-chunk split
          const chunks: Uint8Array[] = [];
          let offset = 0;
          for (const step of cutPoints) {
            if (offset >= bytes.length) break;
            const end = Math.min(bytes.length, offset + step);
            chunks.push(bytes.subarray(offset, end));
            offset = end;
          }
          if (offset < bytes.length) chunks.push(bytes.subarray(offset));

          const chunked: unknown[] = [];
          for await (const frame of parseSseStream(toAsync(chunks))) {
            chunked.push(frame);
          }
          return JSON.stringify(chunked) === JSON.stringify(single);
        }),
      60,
    );
  });

  it("Law 4: 180k mechanical folding preserves user/steer/final_answer text verbatim and is deterministic/idempotent", async () => {
    const historyArb = Arbitrary.all({
      provider: Arbitrary.schema(Schema.Literals(["openai", "gemini"])),
      turnCount: Arbitrary.schema(Schema.Int.check(Schema.isBetween({ minimum: 3, maximum: 6 }))),
      triggerChars: Arbitrary.schema(Schema.Int.check(Schema.isBetween({ minimum: 100, maximum: 2_500 }))),
      payloadChars: Arbitrary.schema(Schema.Int.check(Schema.isBetween({ minimum: 200, maximum: 900 }))),
      includeSteer: Arbitrary.schema(Schema.Boolean),
    });

    await assertProperty(
      historyArb,
      ({ includeSteer, payloadChars, provider, triggerChars, turnCount }) => {
        const turns: ResolvedTurn[] = [];
        for (let i = 0; i < turnCount; i += 1) {
          turns.push(
            makeSyntheticTurn(
              provider,
              i,
              `USER_TOKEN_${i}`,
              `FINAL_ANSWER_TOKEN_${i}`,
              payloadChars,
              includeSteer && i === 0 ? `STEER_TOKEN_${i}` : undefined,
            ),
          );
        }

        const plan1 = buildFoldedHistoryFromTurns(
          turns,
          provider,
          turns.at(-1)!.turnId,
          triggerChars,
        );
        const plan2 = buildFoldedHistoryFromTurns(
          turns,
          provider,
          turns.at(-1)!.turnId,
          triggerChars,
        );

        // Deterministic & idempotent
        if (JSON.stringify(plan1) !== JSON.stringify(plan2)) return false;

        // Every user prompt, steer update, and final answer survives verbatim across cold & hot turns!
        const serialized = JSON.stringify(plan1.history);
        for (let i = 0; i < turnCount; i += 1) {
          if (!serialized.includes(`USER_TOKEN_${i}`)) return false;
          if (!serialized.includes(`FINAL_ANSWER_TOKEN_${i}`)) return false;
        }
        if (includeSteer && !serialized.includes("STEER_TOKEN_0")) return false;

        // Direct cold-turn folding strips heavy raw tool payload while preserving user & answer
        const foldedCold = JSON.stringify(foldColdTurn(turns[0]!, provider));
        return (
          foldedCold.includes("USER_TOKEN_0") &&
          foldedCold.includes("FINAL_ANSWER_TOKEN_0") &&
          !foldedCold.includes("x".repeat(payloadChars))
        );
      },
      60,
    );
  });
});

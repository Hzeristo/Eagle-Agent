import { Effect } from "effect";
import {
  advanceTurnInteractionEffect,
  cancelRemoteStepForPreemptEffect,
  executeSandboxedToolBatches,
  isJsonObject,
  TOOL_BUDGET_EXCEEDED_CODE,
  TOOL_CALLS_PER_ROUND,
  tryPromiseEffect,
  type JsonObject,
  type LocalToolHost,
  type NativeItem,
  type NormalizedEvent,
  type RunScopedToolContext,
  type TurnExecutionController,
  type TurnRunStore,
} from "@mas-chat/protocol";
import { GeminiAssembler, GeminiProtocolError } from "./reducer.js";
import { buildGeminiRequest, snapshotGeminiRequest } from "./request.js";
import type { GeminiTransport } from "./transport.js";

export interface ActiveGeminiRun {
  assembler: GeminiAssembler;
  background: boolean;
  baseInput: NativeItem[];
  cursor: string | undefined;
  eventIndex: number;
  foldedThroughTurnId: string | null | undefined;
  interactionIndex: number;
  maxToolRounds: number;
  prefix: NativeItem[];
  request: ReturnType<typeof buildGeminiRequest>;
  sessionId: string;
  snapshotDirty: boolean;
  toolContext: RunScopedToolContext | undefined;
  toolHost: LocalToolHost | undefined;
  toolResults: Map<string, NativeItem>;
  turnId: string;
}

export type GeminiStreamOpener = () => Effect.Effect<
  AsyncIterable<JsonObject>,
  unknown
>;

export interface GeminiLocalToolStepDeps {
  commitTurn: () => Effect.Effect<void, unknown>;
  finalizeAbortedTurn: () => Effect.Effect<void, unknown>;
  idleTimeoutMs: number | undefined;
  openCreate: (request: ReturnType<typeof buildGeminiRequest>) => GeminiStreamOpener;
  store: TurnRunStore;
  terminalEvent: (sourceType: string) => NormalizedEvent;
}

function isToolBudgetExceeded(step: NativeItem): boolean {
  return (
    step.type === "function_result" &&
    isJsonObject(step.result) &&
    isJsonObject(step.result.error) &&
    step.result.error.code === TOOL_BUDGET_EXCEEDED_CODE
  );
}

export function advanceGeminiInteractionEffect(
  run: ActiveGeminiRun,
  completedStepItems: readonly NativeItem[],
  ctx: TurnExecutionController,
  deps: Pick<GeminiLocalToolStepDeps, "idleTimeoutMs" | "openCreate" | "store">,
  options: { preempted?: boolean } = {},
): Effect.Effect<"terminated" | GeminiStreamOpener, unknown> {
  return Effect.gen(function* () {
    const advanced = yield* advanceTurnInteractionEffect({
      sessionId: run.sessionId,
      turnId: run.turnId,
      provider: "gemini",
      prefix: run.prefix,
      interactionIndex: run.interactionIndex,
      completedStepItems,
      ctx,
      store: deps.store,
      preempted: options.preempted === true,
      buildNextStep: (nextPrefix) => {
        const nextSubmittedInput = [...run.baseInput, ...nextPrefix];
        const request = {
          ...run.request,
          input: nextSubmittedInput as ReturnType<
            typeof buildGeminiRequest
          >["input"],
        };
        return {
          configuration: snapshotGeminiRequest(
            request,
            deps.idleTimeoutMs,
            run.foldedThroughTurnId,
          ),
          prepared: { nextSubmittedInput, request },
        };
      },
    });
    if (advanced.kind === "terminated") return "terminated";

    run.prefix = advanced.prefix;
    run.interactionIndex = advanced.interactionIndex;
    run.eventIndex = advanced.metadata.lastEventIndex;
    run.request = advanced.prepared.request;
    run.cursor = undefined;
    run.snapshotDirty = false;
    run.toolResults.clear();
    run.assembler = new GeminiAssembler(
      run.turnId,
      advanced.prepared.nextSubmittedInput,
      run.prefix.length,
    );
    return deps.openCreate(advanced.prepared.request);
  });
}

export function preemptGeminiStreamStepEffect(
  run: ActiveGeminiRun,
  ctx: TurnExecutionController,
  deps: {
    idleTimeoutMs: number | undefined;
    store: TurnRunStore;
    transport: GeminiTransport;
  },
): Effect.Effect<"terminated" | GeminiStreamOpener, unknown> {
  return Effect.gen(function* () {
    run.snapshotDirty = false;
    yield* cancelRemoteStepForPreemptEffect({
      sessionId: run.sessionId,
      turnId: run.turnId,
      interactionIndex: run.interactionIndex,
      provider: "gemini",
      responseId: run.assembler.responseId,
      store: deps.store,
      cancelRemote: (id) => deps.transport.cancel(id),
      onEventIndex: (idx) => {
        run.eventIndex = idx;
      },
    });
    return yield* advanceGeminiInteractionEffect(
      run,
      [],
      ctx,
      {
        store: deps.store,
        idleTimeoutMs: deps.idleTimeoutMs,
        openCreate: (req) => () =>
          tryPromiseEffect(() => deps.transport.create(req, ctx.stepSignal())),
      },
      { preempted: true },
    );
  });
}

export function continueGeminiWithSteerOnlyEffect(
  run: ActiveGeminiRun,
  ctx: TurnExecutionController,
  deps: {
    idleTimeoutMs: number | undefined;
    store: TurnRunStore;
    transport: GeminiTransport;
  },
): Effect.Effect<"terminated" | GeminiStreamOpener, unknown> {
  run.snapshotDirty = false;
  return advanceGeminiInteractionEffect(run, run.assembler.output(), ctx, {
    store: deps.store,
    idleTimeoutMs: deps.idleTimeoutMs,
    openCreate: (req) => () =>
      tryPromiseEffect(() => deps.transport.create(req, ctx.stepSignal())),
  });
}

export function executeGeminiLocalToolStepEffect(
  run: ActiveGeminiRun,
  ctx: TurnExecutionController,
  deps: GeminiLocalToolStepDeps,
): Effect.Effect<"terminated" | GeminiStreamOpener, unknown> {
  return Effect.gen(function* () {
    if (!run.toolHost) {
      return yield* Effect.fail(
        new GeminiProtocolError("Gemini requested unsupported client tool execution"),
      );
    }
    const calls = run.assembler
      .output()
      .filter((step) => step.type === "function_call");
    if (!calls.length) {
      return yield* Effect.fail(
        new GeminiProtocolError("Gemini requested client action without a function call"),
      );
    }

    ctx.machine.enterLocalTools();
    const priorResults = run.prefix.filter(
      (step) => step.type === "function_result",
    );
    if (priorResults.some(isToolBudgetExceeded)) {
      run.assembler.markToolRoundLimit();
      yield* deps.commitTurn();
      ctx.machine.markTerminal("incomplete");
      yield* ctx.channel.emit(deps.terminalEvent("local.tool_round_limit"));
      return "terminated";
    }

    const budgetExceeded =
      run.interactionIndex >= run.maxToolRounds ||
      priorResults.length + calls.length >
        run.maxToolRounds * TOOL_CALLS_PER_ROUND;

    const outcome = yield* executeSandboxedToolBatches<NativeItem>({
      budgetExceeded,
      calls,
      ctx,
      interactionIndex: run.interactionIndex,
      sessionId: run.sessionId,
      store: deps.store,
      toolContext: run.toolContext,
      toolHost: run.toolHost,
      toolResults: run.toolResults,
      turnId: run.turnId,
      getCallId: (call) => call.id as string,
      getToolName: (call) => String(call.name ?? ""),
      parseArguments: (call) => ({
        ok: true,
        args: isJsonObject(call.arguments) ? call.arguments : {},
      }),
      buildOutputItem: (call, result) => ({
        type: "function_result",
        call_id: call.id as string,
        name: call.name!,
        result,
        is_error: result.ok === false,
      }),
      buildEventIds: (_call, callId) => ({
        itemId: `${run.turnId}:tool:${run.interactionIndex}:${callId}`,
        callId: `${run.assembler.streamId}:call:${run.assembler.outputOffset}:${callId}`,
      }),
      onEventIndex: (eventIndex) => {
        run.eventIndex = eventIndex;
      },
      onCancelTurn: deps.finalizeAbortedTurn,
      onCallerAborted: () => Effect.fail(ctx.callerSignal!.reason),
    });
    if (outcome === "terminated") return "terminated";

    return yield* advanceGeminiInteractionEffect(
      run,
      [
        ...run.assembler.output(),
        ...calls.map((call) => run.toolResults.get(call.id as string)!),
      ],
      ctx,
      deps,
      { preempted: ctx.phase() === "PREEMPTING_STEP" },
    );
  });
}

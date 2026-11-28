import {
  coerceTerminalStatus,
  DEFAULT_PREEMPT_FALLBACK_NOTE,
  executeSandboxedToolBatches,
  isJsonObject,
  isTurnOwnershipLostError,
  normalizeSteerNativeItems,
  normalizeTokenUsage,
  TOOL_BUDGET_EXCEEDED_CODE,
  TOOL_CALLS_PER_ROUND,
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

export interface GeminiLocalToolStepDeps {
  commitTurn: () => Promise<void>;
  finalizeAbortedTurn: () => Promise<void>;
  idleTimeoutMs: number | undefined;
  openCreate: (
    request: ReturnType<typeof buildGeminiRequest>,
  ) => () => Promise<AsyncIterable<JsonObject>>;
  store: TurnRunStore;
  terminalEvent: (sourceType: string) => NormalizedEvent;
}

function isToolBudgetExceeded(step: NativeItem): boolean {
  if (step.type !== "function_result" || !isJsonObject(step.result)) {
    return false;
  }
  const error = step.result.error;
  return isJsonObject(error) && error.code === TOOL_BUDGET_EXCEEDED_CODE;
}

export async function advanceGeminiInteraction(
  run: ActiveGeminiRun,
  completedStepItems: readonly NativeItem[],
  ctx: TurnExecutionController,
  deps: Pick<GeminiLocalToolStepDeps, "idleTimeoutMs" | "openCreate" | "store">,
  options: { preempted?: boolean } = {},
): Promise<"terminated" | (() => Promise<AsyncIterable<JsonObject>>)> {
  const preempted = options.preempted === true;
  const preemptedInteraction = run.interactionIndex;

  ctx.machine.enterStepBoundary();
  const rawSteer = ctx.machine.drainSteerQueue();
  const normalizedSteer =
    rawSteer.length > 0 || preempted
      ? normalizeSteerNativeItems(
          rawSteer,
          "gemini",
          preempted ? DEFAULT_PREEMPT_FALLBACK_NOTE : undefined,
        )
      : [];

  run.prefix = [...run.prefix, ...completedStepItems, ...normalizedSteer];
  run.interactionIndex += 1;

  const nextSubmittedInput = [...run.baseInput, ...run.prefix];
  const request = {
    ...run.request,
    input: nextSubmittedInput as ReturnType<typeof buildGeminiRequest>["input"],
  };
  let metadata;
  try {
    metadata = await deps.store.beginInteraction(
      run.sessionId,
      run.turnId,
      run.interactionIndex,
      run.prefix,
      snapshotGeminiRequest(
        request,
        deps.idleTimeoutMs,
        run.foldedThroughTurnId,
      ),
    );
  } catch (error) {
    if (isTurnOwnershipLostError(error)) {
      const latest = await deps.store.getMetadata(run.sessionId);
      ctx.machine.markTerminal(coerceTerminalStatus(latest.status));
      return "terminated";
    }
    throw error;
  }
  run.eventIndex = metadata.lastEventIndex;
  run.request = request;
  run.cursor = undefined;
  run.snapshotDirty = false;
  run.toolResults.clear();
  run.assembler = new GeminiAssembler(
    run.turnId,
    nextSubmittedInput,
    run.prefix.length,
  );

  ctx.rotateStepController();
  ctx.machine.beginNextStep(run.interactionIndex);
  if (preempted) {
    ctx.resolvePreemptedStep(preemptedInteraction);
  }

  return deps.openCreate(request);
}

export async function preemptGeminiStreamStep(
  run: ActiveGeminiRun,
  ctx: TurnExecutionController,
  deps: {
    idleTimeoutMs: number | undefined;
    store: TurnRunStore;
    transport: GeminiTransport;
  },
): Promise<"terminated" | (() => Promise<AsyncIterable<JsonObject>>)> {
  run.snapshotDirty = false;
  const responseId = run.assembler.responseId;
  if (responseId) {
    try {
      const cancelled = await deps.transport.cancel(responseId);
      const cancelUsage = normalizeTokenUsage(cancelled.usage, "gemini");
      if (cancelUsage !== undefined) {
        const meta = await deps.store.checkpointTurn(
          run.sessionId,
          run.turnId,
          {
            status: "in_progress",
            interactionIndex: run.interactionIndex,
            responseId,
            usage: cancelUsage,
          },
        );
        run.eventIndex = meta.lastEventIndex;
      }
    } catch {
      // Best-effort remote step cancel; 0..k-1 signed prefix stays untouched.
    }
  }

  return advanceGeminiInteraction(
    run,
    [],
    ctx,
    {
      store: deps.store,
      idleTimeoutMs: deps.idleTimeoutMs,
      openCreate: (req) => () => deps.transport.create(req, ctx.stepSignal()),
    },
    { preempted: true },
  );
}

export async function continueGeminiWithSteerOnly(
  run: ActiveGeminiRun,
  ctx: TurnExecutionController,
  deps: {
    idleTimeoutMs: number | undefined;
    store: TurnRunStore;
    transport: GeminiTransport;
  },
): Promise<"terminated" | (() => Promise<AsyncIterable<JsonObject>>)> {
  run.snapshotDirty = false;
  return advanceGeminiInteraction(run, run.assembler.output(), ctx, {
    store: deps.store,
    idleTimeoutMs: deps.idleTimeoutMs,
    openCreate: (req) => () => deps.transport.create(req, ctx.stepSignal()),
  });
}

export async function executeGeminiLocalToolStep(
  run: ActiveGeminiRun,
  ctx: TurnExecutionController,
  deps: GeminiLocalToolStepDeps,
): Promise<"terminated" | (() => Promise<AsyncIterable<JsonObject>>)> {
  if (!run.toolHost) {
    throw new GeminiProtocolError(
      "Gemini requested unsupported client tool execution",
    );
  }
  const calls = run.assembler
    .output()
    .filter((step) => step.type === "function_call");
  if (!calls.length) {
    throw new GeminiProtocolError(
      "Gemini requested client action without a function call",
    );
  }

  ctx.machine.enterLocalTools();
  const priorResults = run.prefix.filter(
    (step) => step.type === "function_result",
  );
  if (priorResults.some(isToolBudgetExceeded)) {
    run.assembler.markToolRoundLimit();
    await deps.commitTurn();
    ctx.machine.markTerminal("incomplete");
    await ctx.channel.emit(deps.terminalEvent("local.tool_round_limit"));
    return "terminated";
  }

  const budgetExceeded =
    run.interactionIndex >= run.maxToolRounds ||
    priorResults.length + calls.length >
      run.maxToolRounds * TOOL_CALLS_PER_ROUND;

  const outcome = await executeSandboxedToolBatches<NativeItem>({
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
    onCallerAborted: async () => {
      ctx.callerSignal!.throwIfAborted();
      return "terminated";
    },
  });
  if (outcome === "terminated") return "terminated";

  const completed = [
    ...run.assembler.output(),
    ...calls.map((call) => run.toolResults.get(call.id as string)!),
  ];
  return await advanceGeminiInteraction(run, completed, ctx, deps, {
    preempted: ctx.phase() === "PREEMPTING_STEP",
  });
}

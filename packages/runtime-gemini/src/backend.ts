import { randomUUID } from "node:crypto";
import {
  createTurnExecutionController,
  latestCompletedTurnIdFromTurns,
  resolveTurns,
  TurnStateMachine,
  unpackAttachOptions,
  type BackendAttachOptions,
  type BackendStartOptions,
  type LocalToolHost,
  type NativeItem,
  type NormalizedEvent,
  type RunBackend,
  type RunScopedToolContext,
  type RunSession,
  type TurnExecution,
  type TurnExecutionController,
  type TurnLineage,
  type TurnRunStore,
} from "@mas-chat/protocol";
import {
  ForegroundInteractionNotResumableError,
  GeminiProtocolError,
} from "./errors.js";
import type { ActiveGeminiRun } from "./local-tool-runner.js";
import { GeminiAssembler, stepText } from "./reducer.js";
import {
  buildGeminiContents,
  buildGeminiRequest,
  requestFromSnapshot,
  restoreGeminiBaseInput,
  snapshotGeminiRequest,
  type GeminiRequestSettings,
} from "./request.js";
import { acceptGeminiEvent, consumeGeminiRun } from "./stream-consumer.js";
import type { GeminiTransport } from "./transport.js";
import { cancelOrphanedGeminiTurn } from "./turn-cancel.js";

export const DEFAULT_MAX_LOCAL_TOOL_ROUNDS = 24;

function countGeminiVisibleChars(items: readonly NativeItem[]): number {
  let total = 0;
  for (const step of items) {
    if (step.type === "model_output") {
      total += stepText(step.content).length;
    }
  }
  return total;
}

/** O(1) trusted restoration of an active Gemini turn from inflight checkpoint. */
function restoreActiveRun(
  session: RunSession,
  toolHost: LocalToolHost | undefined,
  maxToolRounds: number,
  toolContext: RunScopedToolContext | undefined,
): ActiveGeminiRun {
  const {
    metadata: { sessionId },
    records,
    inflight,
  } = session;
  if (!inflight) {
    throw new GeminiProtocolError(
      "Session has no active Gemini turn",
      "no_resumable_task",
    );
  }
  const turns = resolveTurns(records);
  const baseInput = restoreGeminiBaseInput(
    turns,
    inflight.lineage.parentTurnId,
    inflight.configuration.foldedThroughTurnId,
    inflight.inputItems,
    toolHost,
  );
  const submittedInput = [...baseInput, ...inflight.prefix];
  const assembler = GeminiAssembler.fromCheckpoint(
    inflight.turnId,
    submittedInput,
    inflight.prefix.length,
    inflight.providerState,
  );
  const toolResults = new Map<string, NativeItem>(
    inflight.toolResults.map((entry) => [entry.callId, entry.item]),
  );

  return {
    sessionId,
    turnId: inflight.turnId,
    assembler,
    background: inflight.configuration.background,
    baseInput,
    eventIndex: inflight.eventIndex,
    foldedThroughTurnId: inflight.configuration.foldedThroughTurnId,
    cursor: inflight.providerEventId,
    interactionIndex: inflight.interactionIndex,
    maxToolRounds,
    prefix: [...inflight.prefix],
    request: requestFromSnapshot(inflight.configuration, submittedInput),
    snapshotDirty: false,
    toolContext,
    toolHost,
    toolResults,
  };
}

export class GeminiBackend implements RunBackend {
  readonly #store: TurnRunStore;
  readonly #transport: GeminiTransport;
  readonly #ids: () => string;
  readonly #settings: Readonly<GeminiRequestSettings>;
  readonly #defaultToolHost: LocalToolHost | undefined;

  constructor(
    store: TurnRunStore,
    transport: GeminiTransport,
    ids: () => string = randomUUID,
    settings: Readonly<GeminiRequestSettings> = {},
    toolHost?: LocalToolHost,
  ) {
    this.#store = store;
    this.#transport = transport;
    this.#ids = ids;
    this.#settings = settings;
    this.#defaultToolHost = toolHost;
  }

  promptInput(prompt: string): NativeItem[] {
    return [{ type: "user_input", content: [{ type: "text", text: prompt }] }];
  }

  #resolveRunToolHost(
    override: LocalToolHost | null | undefined,
  ): LocalToolHost | undefined {
    if (override === null) return undefined;
    if (override !== undefined) return override;
    return this.#defaultToolHost;
  }

  start(input: NativeItem[], options: BackendStartOptions): TurnExecution {
    const initialTurnId = this.#ids();
    const machine = new TurnStateMachine({
      phase: "PREPARING",
      turnId: initialTurnId,
    });
    return createTurnExecutionController(machine, options.signal, (ctx) =>
      this.#driveStart(input, options, ctx, initialTurnId),
    ).execution;
  }

  attach(
    session: RunSession,
    rawOptions?: AbortSignal | BackendAttachOptions,
  ): TurnExecution {
    const options = unpackAttachOptions(rawOptions);
    const inflight = session.inflight;
    const machine = new TurnStateMachine({
      phase: "STEP_QUEUED_OR_THINKING",
      turnId: session.metadata.activeTurnId,
      interactionIndex: inflight?.interactionIndex ?? 0,
      ...(session.metadata.responseId === undefined
        ? {}
        : { responseId: session.metadata.responseId }),
      visibleChars: inflight
        ? countGeminiVisibleChars(inflight.reducedItems)
        : 0,
    });
    return createTurnExecutionController(machine, options.signal, (ctx) =>
      this.#driveAttach(session, options, ctx),
    ).execution;
  }

  cancel(session: RunSession): Promise<NormalizedEvent> {
    return this.cancelOrphaned(session);
  }

  async cancelOrphaned(session: RunSession): Promise<NormalizedEvent> {
    const maxToolRounds =
      this.#settings.maxToolRounds ?? DEFAULT_MAX_LOCAL_TOOL_ROUNDS;
    return cancelOrphanedGeminiTurn({
      session,
      store: this.#store,
      transport: this.#transport,
      restoreRun: (target) =>
        restoreActiveRun(
          target,
          this.#defaultToolHost,
          maxToolRounds,
          undefined,
        ),
      acceptEvent: (run, event, ctx) =>
        acceptGeminiEvent(run, event, ctx, this.#store),
    });
  }

  async #driveStart(
    initialInput: NativeItem[],
    options: BackendStartOptions,
    ctx: TurnExecutionController,
    initialTurnId: string,
  ): Promise<void> {
    const {
      metadata: { sessionId },
      records,
    } = options.session;
    const turns = resolveTurns(records);
    const head =
      options.parentTurnId === undefined
        ? latestCompletedTurnIdFromTurns(turns)
        : options.parentTurnId;
    const effectiveToolHost = this.#resolveRunToolHost(options.toolHost);
    const folded = buildGeminiContents(
      turns,
      head,
      options.foldTriggerChars,
      effectiveToolHost,
    );
    const maxToolRounds =
      options.maxToolRounds ??
      this.#settings.maxToolRounds ??
      DEFAULT_MAX_LOCAL_TOOL_ROUNDS;

    const localToolDefinitions =
      options.toolHost === null
        ? []
        : options.toolHost !== undefined
          ? (effectiveToolHost?.definitions ?? [])
          : (this.#settings.localToolDefinitions ??
            effectiveToolHost?.definitions ??
            []);

    let currentInput = initialInput;
    let currentLineage: TurnLineage = {
      parentTurnId: head,
      ...(options.fork ? { fork: options.fork } : {}),
    };
    let preallocatedTurnId: string | undefined = initialTurnId;

    while (true) {
      if (
        ctx.phase() === "CANCELLING_TURN" &&
        ctx.machine.coalescingInput === undefined
      ) {
        ctx.resolveAbortedTurn("cancelled");
        return;
      }

      const request = buildGeminiRequest(folded.history, currentInput, {
        ...this.#settings,
        localToolDefinitions,
        ...(options.foldTriggerChars === undefined
          ? {}
          : { foldTriggerChars: options.foldTriggerChars }),
        ...(options.developerPrompt === undefined
          ? {}
          : { developerPrompt: options.developerPrompt }),
        ...(options.sessionFollowingInstruction === undefined
          ? {}
          : {
              sessionFollowingInstruction: options.sessionFollowingInstruction,
            }),
      });
      const turnId = preallocatedTurnId ?? this.#ids();
      preallocatedTurnId = undefined;
      ctx.machine.turnStarted(turnId, 0);
      await this.#store.beginTurn(
        sessionId,
        turnId,
        currentInput,
        snapshotGeminiRequest(
          request,
          this.#settings.idleTimeoutMs,
          folded.foldedThroughTurnId,
        ),
        currentLineage,
      );

      const baseInput = [...folded.history, ...currentInput];
      const run: ActiveGeminiRun = {
        sessionId,
        turnId,
        assembler: new GeminiAssembler(
          turnId,
          request.input as unknown as NativeItem[],
        ),
        background: request.background,
        baseInput,
        eventIndex: -1,
        foldedThroughTurnId: folded.foldedThroughTurnId,
        cursor: undefined,
        interactionIndex: 0,
        maxToolRounds,
        prefix: [],
        request,
        snapshotDirty: false,
        toolContext: options.toolContext,
        toolHost: effectiveToolHost,
        toolResults: new Map(),
      };

      const outcome = await consumeGeminiRun(
        run,
        () => this.#transport.create(request, ctx.stepSignal()),
        ctx,
        {
          store: this.#store,
          transport: this.#transport,
          idleTimeoutMs: this.#settings.idleTimeoutMs,
        },
      );
      if (outcome.kind === "coalesce_restart") {
        currentInput = outcome.mergedInput;
        currentLineage = {
          parentTurnId: head,
          fork: { kind: "coalesce", sourceTurnId: turnId },
        };
        const replacementTurnId = this.#ids();
        preallocatedTurnId = replacementTurnId;
        ctx.resolveCoalescedRestart(replacementTurnId, outcome.mergedInput, 0);
        continue;
      }
      return;
    }
  }

  async #driveAttach(
    session: RunSession,
    options: BackendAttachOptions,
    ctx: TurnExecutionController,
  ): Promise<void> {
    const { activeTurnId, responseId } = session.metadata;
    if (!activeTurnId || !responseId || !session.inflight) {
      ctx.machine.markTerminal("failed");
      throw new GeminiProtocolError(
        "Session has no resumable Gemini task",
        "no_resumable_task",
      );
    }
    if (!session.inflight.configuration.background) {
      ctx.machine.markTerminal("failed");
      throw new ForegroundInteractionNotResumableError();
    }
    const effectiveToolHost = this.#resolveRunToolHost(options.toolHost);
    const maxToolRounds =
      options.maxToolRounds ??
      this.#settings.maxToolRounds ??
      DEFAULT_MAX_LOCAL_TOOL_ROUNDS;

    await consumeGeminiRun(
      restoreActiveRun(
        session,
        effectiveToolHost,
        maxToolRounds,
        options.toolContext,
      ),
      undefined,
      ctx,
      {
        store: this.#store,
        transport: this.#transport,
        idleTimeoutMs: this.#settings.idleTimeoutMs,
      },
    );
  }
}

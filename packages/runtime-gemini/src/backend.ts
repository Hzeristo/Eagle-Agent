import { randomUUID } from "node:crypto";
import { Effect } from "effect";
import {
  createAttachedTurnMachine,
  createTurnExecutionController,
  resolveBackendStartContext,
  resolveTurns,
  runCoalescibleTurnStartLoop,
  tryPromiseEffect,
  trySyncEffect,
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
import {
  acceptGeminiEventEffect,
  consumeGeminiRunEffect,
} from "./stream-consumer.js";
import type { GeminiTransport } from "./transport.js";
import { cancelOrphanedGeminiTurnEffect } from "./turn-cancel.js";

export const DEFAULT_MAX_LOCAL_TOOL_ROUNDS = 24;

function countGeminiVisibleChars(items: readonly NativeItem[]): number {
  let total = 0;
  for (const step of items) {
    if (step.type === "model_output") total += stepText(step.content).length;
  }
  return total;
}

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
  const baseInput = restoreGeminiBaseInput(
    resolveTurns(records),
    inflight.lineage.parentTurnId,
    inflight.configuration.foldedThroughTurnId,
    inflight.inputItems,
    toolHost,
  );
  const submittedInput = [...baseInput, ...inflight.prefix];
  return {
    sessionId,
    turnId: inflight.turnId,
    assembler: GeminiAssembler.fromCheckpoint(
      inflight.turnId,
      submittedInput,
      inflight.prefix.length,
      inflight.providerState,
    ),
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
    toolResults: new Map(inflight.toolResults.map((e) => [e.callId, e.item])),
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

  resetConnections(): Promise<void> | void {
    return this.#transport.resetConnections?.();
  }

  #resolveRunToolHost(
    override: LocalToolHost | null | undefined,
  ): LocalToolHost | undefined {
    return override === null
      ? undefined
      : override !== undefined
        ? override
        : this.#defaultToolHost;
  }

  start(input: NativeItem[], options: BackendStartOptions): TurnExecution {
    const initialTurnId = this.#ids();
    const machine = new TurnStateMachine({
      phase: "PREPARING",
      turnId: initialTurnId,
    });
    return createTurnExecutionController(
      machine,
      options.signal,
      (ctx) => this.#driveStartEffect(input, options, ctx, initialTurnId),
      Effect.runPromise,
    ).execution;
  }

  attach(
    session: RunSession,
    rawOptions?: AbortSignal | BackendAttachOptions,
  ): TurnExecution {
    const options = unpackAttachOptions(rawOptions);
    return createTurnExecutionController(
      createAttachedTurnMachine(session, countGeminiVisibleChars),
      options.signal,
      (ctx) => this.#driveAttachEffect(session, options, ctx),
      Effect.runPromise,
    ).execution;
  }

  cancelOrphaned(session: RunSession): Promise<NormalizedEvent> {
    const maxToolRounds =
      this.#settings.maxToolRounds ?? DEFAULT_MAX_LOCAL_TOOL_ROUNDS;
    return Effect.runPromise(
      cancelOrphanedGeminiTurnEffect({
        session,
        store: this.#store,
        transport: this.#transport,
        restoreRun: (target) =>
          restoreActiveRun(target, this.#defaultToolHost, maxToolRounds, undefined),
        acceptEvent: (run, event, ctx) =>
          acceptGeminiEventEffect(run, event, ctx, this.#store),
      }),
    );
  }

  #driveStartEffect(
    initialInput: NativeItem[],
    options: BackendStartOptions,
    ctx: TurnExecutionController,
    initialTurnId: string,
  ): Effect.Effect<void, unknown> {
    const startCtx = resolveBackendStartContext(
      options,
      this.#defaultToolHost,
      this.#settings,
      DEFAULT_MAX_LOCAL_TOOL_ROUNDS,
    );
    const folded = buildGeminiContents(
      startCtx.turns,
      startCtx.parentTurnId,
      options.foldTriggerChars,
      startCtx.effectiveToolHost,
    );

    return runCoalescibleTurnStartLoop({
      ctx,
      initialInput,
      initialTurnId,
      nextTurnId: this.#ids,
      parentTurnId: startCtx.parentTurnId,
      startOptions: options,
      runAttempt: (turnId, currentInput, currentLineage) =>
        Effect.gen({ self: this }, function* () {
          const request = buildGeminiRequest(folded.history, currentInput, {
            ...this.#settings,
            localToolDefinitions: startCtx.localToolDefinitions,
            ...(options.foldTriggerChars === undefined
              ? {}
              : { foldTriggerChars: options.foldTriggerChars }),
            ...(options.developerPrompt === undefined
              ? {}
              : { developerPrompt: options.developerPrompt }),
            ...(options.sessionFollowingInstruction === undefined
              ? {}
              : {
                  sessionFollowingInstruction:
                    options.sessionFollowingInstruction,
                }),
          });
          yield* tryPromiseEffect(() =>
            this.#store.beginTurn(
              startCtx.sessionId,
              turnId,
              currentInput,
              snapshotGeminiRequest(
                request,
                this.#settings.idleTimeoutMs,
                folded.foldedThroughTurnId,
              ),
              currentLineage,
            ),
          );

          const run: ActiveGeminiRun = {
            sessionId: startCtx.sessionId,
            turnId,
            assembler: new GeminiAssembler(
              turnId,
              request.input as unknown as NativeItem[],
            ),
            background: request.background,
            baseInput: [...folded.history, ...currentInput],
            eventIndex: -1,
            foldedThroughTurnId: folded.foldedThroughTurnId,
            cursor: undefined,
            interactionIndex: 0,
            maxToolRounds: startCtx.maxToolRounds,
            prefix: [],
            request,
            snapshotDirty: false,
            toolContext: options.toolContext,
            toolHost: startCtx.effectiveToolHost,
            toolResults: new Map(),
          };

          const outcome = yield* consumeGeminiRunEffect(
            run,
            () =>
              tryPromiseEffect(() =>
                this.#transport.create(request, ctx.stepSignal()),
              ),
            ctx,
            {
              store: this.#store,
              transport: this.#transport,
              idleTimeoutMs: this.#settings.idleTimeoutMs,
            },
          );
          return outcome.kind === "coalesce_restart"
            ? {
                kind: "coalesce_restart" as const,
                mergedInput: outcome.mergedInput,
                sourceTurnId: turnId,
              }
            : outcome;
        }),
    });
  }

  #driveAttachEffect(
    session: RunSession,
    options: BackendAttachOptions,
    ctx: TurnExecutionController,
  ): Effect.Effect<void, unknown> {
    return Effect.gen({ self: this }, function* () {
      const { activeTurnId, responseId } = session.metadata;
      if (!activeTurnId || !responseId || !session.inflight) {
        ctx.machine.markTerminal("failed");
        return yield* Effect.fail(
          new GeminiProtocolError(
            "Session has no resumable Gemini task",
            "no_resumable_task",
          ),
        );
      }
      if (!session.inflight.configuration.background) {
        ctx.machine.markTerminal("failed");
        return yield* Effect.fail(new ForegroundInteractionNotResumableError());
      }

      const run = yield* trySyncEffect(() =>
        restoreActiveRun(
          session,
          this.#resolveRunToolHost(options.toolHost),
          options.maxToolRounds ??
            this.#settings.maxToolRounds ??
            DEFAULT_MAX_LOCAL_TOOL_ROUNDS,
          options.toolContext,
        ),
      );
      yield* consumeGeminiRunEffect(run, undefined, ctx, {
        store: this.#store,
        transport: this.#transport,
        idleTimeoutMs: this.#settings.idleTimeoutMs,
      });
    });
  }
}

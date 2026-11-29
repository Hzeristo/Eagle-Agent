import { randomUUID } from "node:crypto";
import { Effect } from "effect";
import type { ResponseInputItem } from "openai/resources/responses/responses";

import {
  ConsumerDetachedError,
  createAttachedTurnMachine,
  createTurnExecutionController,
  resolveBackendStartContext,
  runCoalescibleTurnStartLoop,
  settleLocalStopTurn,
  tryPromiseEffect,
  trySyncEffect,
  TurnStateMachine,
  unpackAttachOptions,
  type BackendAttachOptions,
  type BackendStartOptions,
  type JsonObject,
  type LocalToolHost,
  type NativeItem,
  type NormalizedEvent,
  type RunBackend,
  type RunConfigurationSnapshot,
  type RunSession,
  type TurnExecution,
  type TurnExecutionController,
  type TurnLineage,
  type TurnRunStore,
} from "@mas-chat/protocol";

import {
  ForegroundResponseNotResumableError,
  openAIErrorRecord,
} from "./errors.js";
import {
  restoreActiveTurn,
  type ActiveOpenAIRun,
} from "./local-tool-runner.js";
import {
  countVisibleMessageChars,
  createResponseProjection,
  extractFunctionCalls,
} from "./reducer.js";
import {
  buildOpenAIInput,
  buildStatelessResponseRequest,
  snapshotRunConfiguration,
  type OpenAIRequestSettings,
  type StatelessRequestOptions,
} from "./request.js";
import { consumeOpenAIRunEffect } from "./stream-consumer.js";
import type { ResponsesTransport } from "./transport.js";
import { cancelOrphanedOpenAIRunEffect } from "./turn-cancel.js";

export const DEFAULT_MAX_LOCAL_TOOL_ROUNDS = 24;

interface PreparedOpenAITurn {
  background: boolean;
  baseInput: ResponseInputItem[];
  configuration: RunConfigurationSnapshot;
  stream: AsyncIterable<JsonObject>;
  turnId: string;
}

function isUnsupportedBackgroundError(error: unknown): boolean {
  return (
    error instanceof Error &&
    (error as Error & { status?: unknown }).status === 400 &&
    /unsupported\s+parameter\s*:\s*background/i.test(error.message)
  );
}

export class OpenAIBackend implements RunBackend {
  readonly #store: TurnRunStore;
  readonly #transport: ResponsesTransport;
  readonly #settings: Readonly<OpenAIRequestSettings>;
  readonly #turnId: () => string;
  readonly #defaultToolHost: LocalToolHost | undefined;

  constructor(
    store: TurnRunStore,
    transport: ResponsesTransport,
    settings: Readonly<OpenAIRequestSettings> = {},
    turnId: () => string = randomUUID,
    toolHost?: LocalToolHost,
  ) {
    this.#store = store;
    this.#transport = transport;
    this.#settings = settings;
    this.#turnId = turnId;
    this.#defaultToolHost = toolHost;
  }

  promptInput(prompt: string): NativeItem[] {
    return [{ role: "user", content: prompt }];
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

  start(items: NativeItem[], options: BackendStartOptions): TurnExecution {
    const initialTurnId = this.#turnId();
    const machine = new TurnStateMachine({
      phase: "PREPARING",
      turnId: initialTurnId,
    });
    return createTurnExecutionController(
      machine,
      options.signal,
      (ctx) => this.#driveStartEffect(items, options, ctx, initialTurnId),
      Effect.runPromise,
    ).execution;
  }

  attach(
    session: RunSession,
    rawOptions?: AbortSignal | BackendAttachOptions,
  ): TurnExecution {
    const options = unpackAttachOptions(rawOptions);
    return createTurnExecutionController(
      createAttachedTurnMachine(session, countVisibleMessageChars),
      options.signal,
      (ctx) => this.#driveAttachEffect(session, options, ctx),
      Effect.runPromise,
    ).execution;
  }

  cancelOrphaned(session: RunSession): Promise<NormalizedEvent> {
    return Effect.runPromise(
      cancelOrphanedOpenAIRunEffect(session, {
        store: this.#store,
        transport: this.#transport,
        defaultToolHost: this.#defaultToolHost,
        maxToolRounds:
          this.#settings.maxToolRounds ?? DEFAULT_MAX_LOCAL_TOOL_ROUNDS,
      }),
    );
  }

  #prepareTurnEffect(options: {
    readonly background: boolean;
    readonly ctx: TurnExecutionController;
    readonly history: ResponseInputItem[];
    readonly lineage: TurnLineage;
    readonly newItems: ResponseInputItem[];
    readonly requestOptions: StatelessRequestOptions;
    readonly sessionId: string;
    readonly turnId: string;
  }): Effect.Effect<PreparedOpenAITurn, unknown> {
    return Effect.gen({ self: this }, function* () {
      const request = buildStatelessResponseRequest(
        options.history,
        options.newItems,
        options.requestOptions,
        options.background,
      );
      const configuration = snapshotRunConfiguration(
        request,
        options.requestOptions.foldedThroughTurnId,
      );
      yield* tryPromiseEffect(() =>
        this.#store.beginTurn(
          options.sessionId,
          options.turnId,
          options.newItems as unknown as NativeItem[],
          configuration,
          options.lineage,
        ),
      );

      return yield* tryPromiseEffect(() =>
        this.#transport.create(request, options.ctx.stepSignal()),
      ).pipe(
        Effect.map((stream) => ({
          stream,
          turnId: options.turnId,
          background: options.background,
          baseInput: [...options.history, ...options.newItems],
          configuration,
        })),
        Effect.catch((error) =>
          Effect.gen({ self: this }, function* () {
            if (options.ctx.channel.consumerDetached) {
              yield* settleLocalStopTurn({
                store: this.#store,
                sessionId: options.sessionId,
                activeTurnId: options.turnId,
              });
              return yield* Effect.fail(new ConsumerDetachedError());
            }
            const record = openAIErrorRecord(error);
            yield* tryPromiseEffect(() =>
              this.#store.abortTurnIfActive
                ? this.#store.abortTurnIfActive(
                    options.sessionId,
                    options.turnId,
                    record,
                  )
                : this.#store.failTurnIfActive(
                    options.sessionId,
                    options.turnId,
                    record,
                  ),
            );
            return yield* Effect.fail(error);
          }),
        ),
      );
    });
  }

  #driveAttachEffect(
    session: RunSession,
    options: BackendAttachOptions,
    ctx: TurnExecutionController,
  ): Effect.Effect<void, unknown> {
    return Effect.gen({ self: this }, function* () {
      const { metadata } = session;
      const { sessionId } = metadata;
      if (metadata.activeTurnId === undefined || !session.inflight) {
        return yield* Effect.fail(
          new Error(`Session ${sessionId} has no resumable response`),
        );
      }

      const run = yield* trySyncEffect(() =>
        restoreActiveTurn(
          session,
          this.#resolveRunToolHost(options.toolHost),
          options.maxToolRounds ??
            this.#settings.maxToolRounds ??
            DEFAULT_MAX_LOCAL_TOOL_ROUNDS,
          options.toolContext,
        ),
      );
      const pendingCalls =
        run.terminal?.status === "completed"
          ? extractFunctionCalls(run.terminal.items)
          : [];

      if (run.terminal !== undefined && pendingCalls.length === 0) {
        const responseId = metadata.responseId ?? run.projection.responseId;
        yield* tryPromiseEffect(() =>
          this.#store.recordTurnOutput(sessionId, metadata.activeTurnId!, {
            ...(responseId === undefined ? {} : { responseId }),
            status: run.terminal!.status,
            items: [...run.prefix, ...run.terminal!.items],
            ...(run.terminal!.response === undefined
              ? {}
              : { response: run.terminal!.response }),
            interactionIndex: run.interactionIndex,
          }),
        );
        ctx.machine.markTerminal(run.terminal.status);
        return;
      }

      if (!run.background) {
        ctx.machine.markTerminal("failed");
        return yield* Effect.fail(
          new ForegroundResponseNotResumableError(sessionId),
        );
      }

      if (pendingCalls.length > 0) {
        yield* consumeOpenAIRunEffect(run, undefined, ctx, {
          store: this.#store,
          transport: this.#transport,
        });
        return;
      }

      const responseId = metadata.responseId ?? run.projection.responseId;
      if (responseId === undefined) {
        ctx.machine.markTerminal("failed");
        return yield* Effect.fail(
          new Error(`Session ${sessionId} has no resumable response`),
        );
      }

      const stream = yield* tryPromiseEffect(() =>
        this.#transport.resume(
          responseId,
          run.projection.lastSequenceNumber,
          ctx.stepSignal(),
        ),
      );
      yield* consumeOpenAIRunEffect(run, stream, ctx, {
        store: this.#store,
        transport: this.#transport,
      });
    });
  }

  #driveStartEffect(
    initialItems: NativeItem[],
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
    const folded = buildOpenAIInput(startCtx.turns, {
      parentTurnId: startCtx.parentTurnId,
      ...(options.foldTriggerChars === undefined
        ? {}
        : { foldTriggerChars: options.foldTriggerChars }),
      ...(startCtx.effectiveToolHost?.specs === undefined
        ? {}
        : { customSpecs: startCtx.effectiveToolHost.specs }),
    });
    const requestOptions: StatelessRequestOptions = {
      ...this.#settings,
      localToolDefinitions: startCtx.localToolDefinitions,
      sessionId: startCtx.sessionId,
      foldedThroughTurnId: folded.foldedThroughTurnId,
      ...(options.foldTriggerChars === undefined
        ? {}
        : { foldTriggerChars: options.foldTriggerChars }),
      ...(options.developerPrompt === undefined
        ? {}
        : { developerPrompt: options.developerPrompt }),
      ...(options.sessionFollowingInstruction === undefined
        ? {}
        : { sessionFollowingInstruction: options.sessionFollowingInstruction }),
    };

    return runCoalescibleTurnStartLoop({
      ctx,
      initialInput: initialItems,
      initialTurnId,
      nextTurnId: this.#turnId,
      parentTurnId: startCtx.parentTurnId,
      startOptions: options,
      runAttempt: (candidateTurnId, input, lineage) =>
        Effect.gen({ self: this }, function* () {
          const newItems = input as unknown as ResponseInputItem[];
          const preparedOrControl = yield* this.#prepareTurnEffect({
            sessionId: startCtx.sessionId,
            history: folded.history,
            newItems,
            requestOptions,
            background: true,
            lineage,
            turnId: candidateTurnId,
            ctx,
          }).pipe(
            Effect.catch((error) =>
              Effect.gen({ self: this }, function* () {
                if (
                  error instanceof ConsumerDetachedError ||
                  ctx.channel.consumerDetached
                ) {
                  return yield* Effect.fail(new ConsumerDetachedError());
                }
                if (ctx.machine.coalescingInput !== undefined) {
                  return {
                    kind: "coalesce_restart" as const,
                    mergedInput: [...ctx.machine.coalescingInput],
                    sourceTurnId: candidateTurnId,
                  };
                }
                if (ctx.phase() === "CANCELLING_TURN" && ctx.hasAbortWaiters()) {
                  ctx.resolveAbortedTurn("cancelled");
                  return { kind: "completed" as const };
                }
                if (
                  this.#settings.backgroundFallback !== "on_unsupported" ||
                  !isUnsupportedBackgroundError(error)
                ) {
                  ctx.machine.markTerminal("failed");
                  return yield* Effect.fail(error);
                }
                const fallbackTurnId = this.#turnId();
                ctx.machine.turnStarted(fallbackTurnId, 0);
                return yield* this.#prepareTurnEffect({
                  sessionId: startCtx.sessionId,
                  history: folded.history,
                  newItems,
                  requestOptions,
                  background: false,
                  lineage: {
                    parentTurnId: startCtx.parentTurnId,
                    fork: {
                      kind: "transport_fallback",
                      sourceTurnId: candidateTurnId,
                    },
                  },
                  turnId: fallbackTurnId,
                  ctx,
                });
              }),
            ),
          );

          if ("kind" in preparedOrControl) return preparedOrControl;

          const run: ActiveOpenAIRun = {
            sessionId: startCtx.sessionId,
            turnId: preparedOrControl.turnId,
            background: preparedOrControl.background,
            baseInput: preparedOrControl.baseInput,
            configuration: preparedOrControl.configuration,
            eventIndex: -1,
            interactionIndex: 0,
            maxToolRounds: startCtx.maxToolRounds,
            prefix: [],
            projection: createResponseProjection(),
            snapshotDirty: false,
            terminal: undefined,
            toolContext: options.toolContext,
            toolHost: startCtx.effectiveToolHost,
            toolResults: new Map(),
          };

          const outcome = yield* consumeOpenAIRunEffect(
            run,
            preparedOrControl.stream,
            ctx,
            { store: this.#store, transport: this.#transport },
          );
          return outcome.kind === "coalesce_restart"
            ? {
                kind: "coalesce_restart" as const,
                mergedInput: outcome.mergedInput,
                sourceTurnId: run.turnId,
              }
            : outcome;
        }),
    });
  }
}

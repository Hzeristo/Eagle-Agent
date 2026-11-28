import { randomUUID } from "node:crypto";
import type { ResponseInputItem } from "openai/resources/responses/responses";

import {
  ConsumerDetachedError,
  createTurnExecutionController,
  latestCompletedTurnIdFromTurns,
  resolveTurns,
  settleLocalStopTurn,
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
import {
  consumeOpenAIRun,
  resolveRunStepSignal,
} from "./stream-consumer.js";
import type { ResponsesTransport } from "./transport.js";
import { cancelOrphanedOpenAIRun } from "./turn-cancel.js";

export const DEFAULT_MAX_LOCAL_TOOL_ROUNDS = 24;

interface PreparedOpenAITurn {
  background: boolean;
  baseInput: ResponseInputItem[];
  configuration: RunConfigurationSnapshot;
  stream: AsyncIterable<JsonObject>;
  turnId: string;
}

function isUnsupportedBackgroundError(error: unknown): boolean {
  if (!(error instanceof Error)) return false;
  const status = (error as Error & { status?: unknown }).status;
  return (
    status === 400 &&
    /unsupported\s+parameter\s*:\s*background/i.test(error.message)
  );
}

/**
 * Wraps a `TurnExecution` handle so consumer detach (`return` / `throw` / `asyncDispose`)
 * immediately aborts the local HTTP stream reader signal (closing the local TCP stream
 * without cancelling remote `background: true` tasks) and awaits `finally` settlement
 * (`flushDirtyOpenAISnapshot` for background runs, `stopTurn` sealing for foreground runs)
 * before resolving, preventing race conditions with subsequent `attach()` calls.
 */
function attachConsumerDetachHook(
  execution: TurnExecution,
  options: {
    readonly driverSettled: Promise<void>;
    readonly hasDriverStarted: () => boolean;
    readonly onDetach: () => void;
  },
): TurnExecution {
  const origReturn = execution.return.bind(execution);
  const origThrow = execution.throw.bind(execution);
  const origDispose = execution[Symbol.asyncDispose]?.bind(execution);

  execution.return = async () => {
    options.onDetach();
    const result = await origReturn();
    if (options.hasDriverStarted()) {
      await options.driverSettled;
    }
    return result;
  };
  execution.throw = async (error: unknown) => {
    options.onDetach();
    try {
      return await origThrow(error);
    } finally {
      if (options.hasDriverStarted()) {
        await options.driverSettled;
      }
    }
  };
  if (origDispose) {
    execution[Symbol.asyncDispose] = async () => {
      options.onDetach();
      await origDispose();
      if (options.hasDriverStarted()) {
        await options.driverSettled;
      }
    };
  }
  return execution;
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

  #resolveRunToolHost(
    override: LocalToolHost | null | undefined,
  ): LocalToolHost | undefined {
    if (override === null) return undefined;
    if (override !== undefined) return override;
    return this.#defaultToolHost;
  }

  #createManagedExecution(
    machine: TurnStateMachine,
    callerSignal: AbortSignal | undefined,
    drive: (
      ctx: TurnExecutionController,
      consumerDetachSignal: AbortSignal,
    ) => Promise<void>,
  ): TurnExecution {
    const consumerDetach = new AbortController();
    let driverStarted = false;
    let resolveDriverSettled!: () => void;
    const driverSettled = new Promise<void>((resolve) => {
      resolveDriverSettled = resolve;
    });
    const { execution } = createTurnExecutionController(
      machine,
      callerSignal,
      async (ctx) => {
        driverStarted = true;
        try {
          await drive(ctx, consumerDetach.signal);
        } finally {
          resolveDriverSettled();
        }
      },
    );
    return attachConsumerDetachHook(execution, {
      driverSettled,
      hasDriverStarted: () => driverStarted,
      onDetach: () => consumerDetach.abort(new ConsumerDetachedError()),
    });
  }

  start(items: NativeItem[], options: BackendStartOptions): TurnExecution {
    const initialTurnId = this.#turnId();
    const machine = new TurnStateMachine({
      phase: "PREPARING",
      turnId: initialTurnId,
    });
    return this.#createManagedExecution(
      machine,
      options.signal,
      (ctx, consumerDetachSignal) =>
        this.#driveStart(items, options, ctx, initialTurnId, consumerDetachSignal),
    );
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
        ? countVisibleMessageChars(inflight.reducedItems)
        : 0,
    });
    return this.#createManagedExecution(
      machine,
      options.signal,
      (ctx, consumerDetachSignal) =>
        this.#driveAttach(session, options, ctx, consumerDetachSignal),
    );
  }

  cancelOrphaned(session: RunSession): Promise<NormalizedEvent> {
    return cancelOrphanedOpenAIRun(session, {
      store: this.#store,
      transport: this.#transport,
      defaultToolHost: this.#defaultToolHost,
      maxToolRounds:
        this.#settings.maxToolRounds ?? DEFAULT_MAX_LOCAL_TOOL_ROUNDS,
    });
  }

  async #prepareTurn(options: {
    readonly background: boolean;
    readonly consumerDetachSignal?: AbortSignal;
    readonly ctx: TurnExecutionController;
    readonly history: ResponseInputItem[];
    readonly lineage: TurnLineage;
    readonly newItems: ResponseInputItem[];
    readonly requestOptions: StatelessRequestOptions;
    readonly sessionId: string;
    readonly turnId: string;
  }): Promise<PreparedOpenAITurn> {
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
    await this.#store.beginTurn(
      options.sessionId,
      options.turnId,
      options.newItems as unknown as NativeItem[],
      configuration,
      options.lineage,
    );

    const signal = resolveRunStepSignal(
      options.ctx,
      options.consumerDetachSignal,
    );
    try {
      return {
        stream: await this.#transport.create(request, signal),
        turnId: options.turnId,
        background: options.background,
        baseInput: [...options.history, ...options.newItems],
        configuration,
      };
    } catch (error) {
      if (options.ctx.channel.consumerDetached) {
        await settleLocalStopTurn({
          store: this.#store,
          sessionId: options.sessionId,
          activeTurnId: options.turnId,
        });
        throw new ConsumerDetachedError();
      }
      if (this.#store.abortTurnIfActive) {
        await this.#store.abortTurnIfActive(
          options.sessionId,
          options.turnId,
          openAIErrorRecord(error),
        );
      } else {
        await this.#store.failTurnIfActive(
          options.sessionId,
          options.turnId,
          openAIErrorRecord(error),
        );
      }
      throw error;
    }
  }

  async #driveAttach(
    session: RunSession,
    options: BackendAttachOptions,
    ctx: TurnExecutionController,
    consumerDetachSignal: AbortSignal,
  ): Promise<void> {
    const { metadata } = session;
    const { sessionId } = metadata;
    if (metadata.activeTurnId === undefined || !session.inflight) {
      throw new Error(`Session ${sessionId} has no resumable response`);
    }

    const effectiveToolHost = this.#resolveRunToolHost(options.toolHost);
    const maxToolRounds =
      options.maxToolRounds ??
      this.#settings.maxToolRounds ??
      DEFAULT_MAX_LOCAL_TOOL_ROUNDS;

    const run = restoreActiveTurn(
      session,
      effectiveToolHost,
      maxToolRounds,
      options.toolContext,
    );
    const pendingCalls =
      run.terminal?.status === "completed"
        ? extractFunctionCalls(run.terminal.items)
        : [];

    if (run.terminal !== undefined && pendingCalls.length === 0) {
      const responseId = metadata.responseId ?? run.projection.responseId;
      await this.#store.recordTurnOutput(sessionId, metadata.activeTurnId, {
        ...(responseId === undefined ? {} : { responseId }),
        status: run.terminal.status,
        items: [...run.prefix, ...run.terminal.items],
        ...(run.terminal.response === undefined
          ? {}
          : { response: run.terminal.response }),
        interactionIndex: run.interactionIndex,
      });
      ctx.machine.markTerminal(run.terminal.status);
      return;
    }

    if (!run.background) {
      ctx.machine.markTerminal("failed");
      throw new ForegroundResponseNotResumableError(sessionId);
    }

    if (pendingCalls.length > 0) {
      await consumeOpenAIRun(run, undefined, ctx, {
        store: this.#store,
        transport: this.#transport,
        consumerDetachSignal,
      });
      return;
    }

    const responseId = metadata.responseId ?? run.projection.responseId;
    if (responseId === undefined) {
      ctx.machine.markTerminal("failed");
      throw new Error(`Session ${sessionId} has no resumable response`);
    }

    const stream = await this.#transport.resume(
      responseId,
      run.projection.lastSequenceNumber,
      resolveRunStepSignal(ctx, consumerDetachSignal),
    );
    await consumeOpenAIRun(run, stream, ctx, {
      store: this.#store,
      transport: this.#transport,
      consumerDetachSignal,
    });
  }

  async #driveStart(
    initialItems: NativeItem[],
    options: BackendStartOptions,
    ctx: TurnExecutionController,
    initialTurnId: string,
    consumerDetachSignal: AbortSignal,
  ): Promise<void> {
    const { metadata, records } = options.session;
    const { sessionId } = metadata;
    const turns = resolveTurns(records);
    const parentTurnId =
      options.parentTurnId === undefined
        ? latestCompletedTurnIdFromTurns(turns)
        : options.parentTurnId;
    const effectiveToolHost = this.#resolveRunToolHost(options.toolHost);
    const folded = buildOpenAIInput(turns, {
      parentTurnId,
      ...(options.foldTriggerChars === undefined
        ? {}
        : { foldTriggerChars: options.foldTriggerChars }),
      ...(effectiveToolHost?.specs === undefined
        ? {}
        : { customSpecs: effectiveToolHost.specs }),
    });
    const history = folded.history;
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

    const requestOptions: StatelessRequestOptions = {
      ...this.#settings,
      localToolDefinitions,
      sessionId,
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

    let currentItems = initialItems as unknown as ResponseInputItem[];
    let currentLineage: TurnLineage = {
      parentTurnId,
      ...(options.fork === undefined ? {} : { fork: options.fork }),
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

      const candidateTurnId = preallocatedTurnId ?? this.#turnId();
      preallocatedTurnId = undefined;
      ctx.machine.turnStarted(candidateTurnId, 0);

      let prepared: PreparedOpenAITurn;
      try {
        prepared = await this.#prepareTurn({
          sessionId,
          history,
          newItems: currentItems,
          requestOptions,
          background: true,
          lineage: currentLineage,
          turnId: candidateTurnId,
          ctx,
          consumerDetachSignal,
        });
      } catch (error) {
        if (
          error instanceof ConsumerDetachedError ||
          ctx.channel.consumerDetached
        ) {
          throw new ConsumerDetachedError();
        }
        if (ctx.machine.coalescingInput !== undefined) {
          const merged = [...ctx.machine.coalescingInput];
          currentItems = merged as unknown as ResponseInputItem[];
          currentLineage = {
            parentTurnId,
            fork: { kind: "coalesce", sourceTurnId: candidateTurnId },
          };
          const replacementTurnId = this.#turnId();
          preallocatedTurnId = replacementTurnId;
          ctx.resolveCoalescedRestart(replacementTurnId, merged, 0);
          continue;
        }
        if (ctx.phase() === "CANCELLING_TURN" && ctx.hasAbortWaiters()) {
          ctx.resolveAbortedTurn("cancelled");
          return;
        }
        if (
          this.#settings.backgroundFallback !== "on_unsupported" ||
          !isUnsupportedBackgroundError(error)
        ) {
          ctx.machine.markTerminal("failed");
          throw error;
        }
        const fallbackTurnId = this.#turnId();
        ctx.machine.turnStarted(fallbackTurnId, 0);
        prepared = await this.#prepareTurn({
          sessionId,
          history,
          newItems: currentItems,
          requestOptions,
          background: false,
          lineage: {
            parentTurnId,
            fork: {
              kind: "transport_fallback",
              sourceTurnId: candidateTurnId,
            },
          },
          turnId: fallbackTurnId,
          ctx,
          consumerDetachSignal,
        });
      }

      const run: ActiveOpenAIRun = {
        sessionId,
        turnId: prepared.turnId,
        background: prepared.background,
        baseInput: prepared.baseInput,
        configuration: prepared.configuration,
        eventIndex: -1,
        interactionIndex: 0,
        maxToolRounds,
        prefix: [],
        projection: createResponseProjection(),
        snapshotDirty: false,
        terminal: undefined,
        toolContext: options.toolContext,
        toolHost: effectiveToolHost,
        toolResults: new Map(),
      };

      const outcome = await consumeOpenAIRun(run, prepared.stream, ctx, {
        store: this.#store,
        transport: this.#transport,
        consumerDetachSignal,
      });
      if (outcome.kind === "coalesce_restart") {
        currentItems = outcome.mergedInput as unknown as ResponseInputItem[];
        currentLineage = {
          parentTurnId,
          fork: { kind: "coalesce", sourceTurnId: run.turnId },
        };
        const replacementTurnId = this.#turnId();
        preallocatedTurnId = replacementTurnId;
        ctx.resolveCoalescedRestart(replacementTurnId, outcome.mergedInput, 0);
        continue;
      }
      return;
    }
  }
}

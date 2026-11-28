import { randomUUID } from "node:crypto";
import type { ResponseInputItem } from "openai/resources/responses/responses";

import {
  ConsumerDetachedError,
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
  type RunSession,
  type TurnExecution,
  type TurnExecutionController,
  type TurnLineage,
  type TurnRunStore,
} from "@mas-chat/protocol";

import type { ActiveOpenAIRun } from "./local-tool-runner.js";
import {
  countVisibleMessageChars,
  createResponseProjection,
} from "./reducer.js";
import {
  buildOpenAIInput,
  type OpenAIRequestSettings,
  type StatelessRequestOptions,
} from "./request.js";
import { consumeOpenAIRun } from "./stream-consumer.js";
import type { ResponsesTransport } from "./transport.js";
import { cancelOrphanedOpenAIRun } from "./turn-cancel.js";
import {
  attachForegroundDetachHook,
  driveOpenAIAttach,
  isUnsupportedBackgroundError,
  prepareOpenAITurn,
  type PreparedOpenAITurn,
} from "./turn-lifecycle.js";

export const DEFAULT_MAX_LOCAL_TOOL_ROUNDS = 24;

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

  start(items: NativeItem[], options: BackendStartOptions): TurnExecution {
    const initialTurnId = this.#turnId();
    const foregroundDetach = new AbortController();
    let isForegroundRun = false;
    let resolveDriverSettled!: () => void;
    const driverSettled = new Promise<void>((resolve) => {
      resolveDriverSettled = resolve;
    });

    const machine = new TurnStateMachine({
      phase: "PREPARING",
      turnId: initialTurnId,
    });
    const { execution } = createTurnExecutionController(
      machine,
      options.signal,
      async (ctx) => {
        try {
          await this.#driveStart(
            items,
            options,
            ctx,
            initialTurnId,
            foregroundDetach.signal,
            () => {
              isForegroundRun = true;
            },
          );
        } finally {
          resolveDriverSettled();
        }
      },
    );
    return attachForegroundDetachHook(execution, {
      driverSettled,
      isForegroundRun: () => isForegroundRun,
      onDetach: () => foregroundDetach.abort(new ConsumerDetachedError()),
    });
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
    return createTurnExecutionController(machine, options.signal, (ctx) =>
      driveOpenAIAttach(session, options, ctx, {
        store: this.#store,
        transport: this.#transport,
        effectiveToolHost: this.#resolveRunToolHost(options.toolHost),
        maxToolRounds:
          options.maxToolRounds ??
          this.#settings.maxToolRounds ??
          DEFAULT_MAX_LOCAL_TOOL_ROUNDS,
      }),
    ).execution;
  }

  cancel(session: RunSession): Promise<NormalizedEvent> {
    return this.cancelOrphaned(session);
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

  async #driveStart(
    initialItems: NativeItem[],
    options: BackendStartOptions,
    ctx: TurnExecutionController,
    initialTurnId: string,
    foregroundDetachSignal: AbortSignal,
    onEnterForeground: () => void,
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
        prepared = await prepareOpenAITurn({
          sessionId,
          history,
          newItems: currentItems,
          requestOptions,
          background: true,
          lineage: currentLineage,
          turnId: candidateTurnId,
          ctx,
          foregroundDetachSignal,
          store: this.#store,
          transport: this.#transport,
        });
      } catch (error) {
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
        if (ctx.channel.consumerDetached) {
          throw new ConsumerDetachedError();
        }
        onEnterForeground();
        const fallbackTurnId = this.#turnId();
        ctx.machine.turnStarted(fallbackTurnId, 0);
        prepared = await prepareOpenAITurn({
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
          foregroundDetachSignal,
          store: this.#store,
          transport: this.#transport,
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
        terminal: undefined,
        toolContext: options.toolContext,
        toolHost: effectiveToolHost,
        toolResults: new Map(),
      };

      const outcome = await consumeOpenAIRun(run, prepared.stream, ctx, {
        store: this.#store,
        transport: this.#transport,
        foregroundDetachSignal,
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

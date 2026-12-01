import { Data, Match } from "effect";
import type {
  NativeItem,
  TerminalNormalizedEvent,
  TerminalStatus,
} from "./types.js";
import { omitUndefined } from "./utils.js";

export * from "./steer-codec.js";

export const TERMINAL_STATUSES = [
  "completed",
  "failed",
  "incomplete",
  "cancelled",
] as const satisfies readonly TerminalStatus[];

const TERMINAL_STATUS_SET: ReadonlySet<string> = new Set(TERMINAL_STATUSES);

export function isTerminalStatus(value: unknown): value is TerminalStatus {
  return typeof value === "string" && TERMINAL_STATUS_SET.has(value);
}

export function coerceCancelledIfNonTerminal(status: unknown): TerminalStatus {
  return isTerminalStatus(status) ? status : "cancelled";
}

/** Explicit 8-state finite state machine governing a single turn's lifecycle. */
export type TurnPhase =
  | "PREPARING"
  | "STEP_QUEUED_OR_THINKING"
  | "STEP_STREAMING_TEXT"
  | "EXECUTING_LOCAL_TOOLS"
  | "STEP_BOUNDARY"
  | "PREEMPTING_STEP"
  | "CANCELLING_TURN"
  | "TERMINAL";

export type TurnMachinePhase = Data.TaggedEnum<{
  Preparing: {};
  StepQueuedOrThinking: {};
  StepStreamingText: {};
  ExecutingLocalTools: {};
  StepBoundary: {};
  PreemptingStep: {};
  CancellingTurn: { readonly coalescingInput?: readonly NativeItem[] };
  Terminal: { readonly status: TerminalStatus };
}>;

export const TurnMachinePhase = Data.taggedEnum<TurnMachinePhase>();

const isPreparing = TurnMachinePhase.$is("Preparing");
const isQueued = TurnMachinePhase.$is("StepQueuedOrThinking");
const isExecutingLocalTools = TurnMachinePhase.$is("ExecutingLocalTools");
const isStepBoundary = TurnMachinePhase.$is("StepBoundary");
const isPreempting = TurnMachinePhase.$is("PreemptingStep");
const isCancelling = TurnMachinePhase.$is("CancellingTurn");
const isTerminal = TurnMachinePhase.$is("Terminal");
const isCancellingOrTerminal = (p: TurnMachinePhase): boolean =>
  isCancelling(p) || isTerminal(p);
const isBlockedFromActiveUpdate = (p: TurnMachinePhase): boolean =>
  isPreempting(p) || isCancelling(p) || isTerminal(p);
const preemptUnlessBoundaryOrStopping = (
  p: TurnMachinePhase,
): TurnMachinePhase =>
  isStepBoundary(p) || isCancellingOrTerminal(p)
    ? p
    : TurnMachinePhase.PreemptingStep();

export function turnPhaseLabel(phase: TurnMachinePhase): TurnPhase {
  return Match.value(phase).pipe(
    Match.tagsExhaustive({
      Preparing: () => "PREPARING" as const,
      StepQueuedOrThinking: () => "STEP_QUEUED_OR_THINKING" as const,
      StepStreamingText: () => "STEP_STREAMING_TEXT" as const,
      ExecutingLocalTools: () => "EXECUTING_LOCAL_TOOLS" as const,
      StepBoundary: () => "STEP_BOUNDARY" as const,
      PreemptingStep: () => "PREEMPTING_STEP" as const,
      CancellingTurn: () => "CANCELLING_TURN" as const,
      Terminal: () => "TERMINAL" as const,
    }),
  );
}

export function turnMachinePhaseFromLabel(
  phase: TurnPhase,
  options?: {
    readonly coalescingInput?: readonly NativeItem[];
    readonly terminalStatus?: TerminalStatus;
  },
): TurnMachinePhase {
  switch (phase) {
    case "PREPARING":
      return TurnMachinePhase.Preparing();
    case "STEP_QUEUED_OR_THINKING":
      return TurnMachinePhase.StepQueuedOrThinking();
    case "STEP_STREAMING_TEXT":
      return TurnMachinePhase.StepStreamingText();
    case "EXECUTING_LOCAL_TOOLS":
      return TurnMachinePhase.ExecutingLocalTools();
    case "STEP_BOUNDARY":
      return TurnMachinePhase.StepBoundary();
    case "PREEMPTING_STEP":
      return TurnMachinePhase.PreemptingStep();
    case "CANCELLING_TURN":
      return TurnMachinePhase.CancellingTurn(
        omitUndefined({ coalescingInput: options?.coalescingInput }),
      );
    case "TERMINAL":
      return TurnMachinePhase.Terminal({
        status: options?.terminalStatus ?? "completed",
      });
  }
}

export type CoalesceFallbackMode = "steer" | "preempt_step" | "reject";

export type InterruptRequest = Data.TaggedEnum<{
  Coalesce: {
    readonly fallback?: CoalesceFallbackMode;
    readonly mergedInput: readonly NativeItem[];
  };
  PreemptStep: {
    readonly reason?: string;
    readonly steerItems?: readonly NativeItem[];
  };
  AbortTurn: { readonly reason?: string };
}>;

export const InterruptRequest = Data.taggedEnum<InterruptRequest>();

export type InterruptOutcome = Data.TaggedEnum<{
  Coalesced: {
    readonly mergedInput: readonly NativeItem[];
    readonly turnId: string;
  };
  Steered: {
    readonly downgradedFromCoalesce?: boolean;
    readonly queuedCount: number;
  };
  PreemptedStep: {
    readonly downgradedFromCoalesce?: boolean;
    readonly interactionIndex: number;
  };
  AbortedTurn: {
    readonly event?: TerminalNormalizedEvent;
    readonly status: TerminalStatus;
  };
  Rejected: {
    readonly phase: TurnPhase;
    readonly reason:
      | "already_cancelling"
      | "already_terminal"
      | "empty_input"
      | "visible_text_already_emitted";
  };
}>;

export const InterruptOutcome = Data.taggedEnum<InterruptOutcome>();

export interface SteerReceipt {
  readonly accepted: boolean;
  readonly queuedCount: number;
  readonly reason?: "already_terminal" | "cancelling_turn" | "empty_items";
}

export interface LiveTurnState {
  readonly canCoalesce: boolean;
  readonly interactionIndex: number;
  readonly pendingSteerCount: number;
  readonly phase: TurnPhase;
  readonly responseId?: string;
  readonly terminalStatus?: TerminalStatus;
  readonly turnId?: string;
  readonly visibleChars: number;
}

export interface TurnMachineSnapshot {
  readonly interactionIndex: number;
  readonly phaseState: TurnMachinePhase;
  readonly responseId?: string;
  readonly steerQueue: readonly NativeItem[];
  readonly turnId?: string;
  readonly visibleChars: number;
}

export type TurnMachineAction = Data.TaggedEnum<{
  TurnStarted: { readonly interactionIndex?: number; readonly turnId: string };
  ResponseIdAssigned: { readonly responseId: string };
  VisibleTextDelta: { readonly chars: number };
  EnterLocalTools: {};
  EnterStepBoundary: {};
  BeginNextStep: { readonly interactionIndex: number };
  EnqueueSteer: { readonly items: readonly NativeItem[] };
  DrainSteer: {};
  RequestCoalesce: {
    readonly fallback?: CoalesceFallbackMode;
    readonly mergedInput: readonly NativeItem[];
  };
  RequestPreemptStep: { readonly steerItems?: readonly NativeItem[] };
  RequestAbortTurn: {};
  CoalesceRestarted: {
    readonly interactionIndex?: number;
    readonly turnId: string;
  };
  MarkTerminal: { readonly status: TerminalStatus };
}>;

export const TurnMachineAction = Data.taggedEnum<TurnMachineAction>();

export function createInitialTurnMachineSnapshot(options?: {
  interactionIndex?: number | undefined;
  phase?: TurnPhase | undefined;
  phaseState?: TurnMachinePhase | undefined;
  responseId?: string | undefined;
  turnId?: string | undefined;
  visibleChars?: number | undefined;
}): TurnMachineSnapshot {
  return omitUndefined({
    phaseState:
      options?.phaseState ??
      turnMachinePhaseFromLabel(options?.phase ?? "PREPARING"),
    interactionIndex: options?.interactionIndex ?? 0,
    visibleChars: options?.visibleChars ?? 0,
    steerQueue: [] as readonly NativeItem[],
    turnId: options?.turnId,
    responseId: options?.responseId,
  });
}

export function canCoalesceTurnSnapshot(state: TurnMachineSnapshot): boolean {
  return (
    state.interactionIndex === 0 &&
    state.visibleChars === 0 &&
    (isPreparing(state.phaseState) || isQueued(state.phaseState))
  );
}

export function coalescingInputFromSnapshot(
  state: TurnMachineSnapshot,
): readonly NativeItem[] | undefined {
  return isCancelling(state.phaseState)
    ? state.phaseState.coalescingInput
    : undefined;
}

export function terminalStatusFromSnapshot(
  state: TurnMachineSnapshot,
): TerminalStatus | undefined {
  return isTerminal(state.phaseState) ? state.phaseState.status : undefined;
}

export function inspectTurnMachineSnapshot(
  state: TurnMachineSnapshot,
): LiveTurnState {
  return omitUndefined({
    phase: turnPhaseLabel(state.phaseState),
    interactionIndex: state.interactionIndex,
    visibleChars: state.visibleChars,
    pendingSteerCount: state.steerQueue.length,
    canCoalesce: canCoalesceTurnSnapshot(state),
    turnId: state.turnId,
    responseId: state.responseId,
    terminalStatus: terminalStatusFromSnapshot(state),
  });
}

export function transitionTurnMachine(
  state: TurnMachineSnapshot,
  action: TurnMachineAction,
): TurnMachineSnapshot {
  return Match.value(action).pipe(
    Match.tagsExhaustive({
      TurnStarted: ({ interactionIndex, turnId }) =>
        isCancellingOrTerminal(state.phaseState)
          ? { ...state, turnId }
          : {
              ...state,
              turnId,
              interactionIndex: interactionIndex ?? state.interactionIndex,
              phaseState: isPreparing(state.phaseState)
                ? TurnMachinePhase.StepQueuedOrThinking()
                : state.phaseState,
            },
      ResponseIdAssigned: ({ responseId }) =>
        isTerminal(state.phaseState) ? state : { ...state, responseId },
      VisibleTextDelta: ({ chars }) =>
        chars <= 0 || isBlockedFromActiveUpdate(state.phaseState)
          ? state
          : {
              ...state,
              visibleChars: state.visibleChars + chars,
              phaseState:
                isPreparing(state.phaseState) || isQueued(state.phaseState)
                  ? TurnMachinePhase.StepStreamingText()
                  : state.phaseState,
            },
      EnterLocalTools: () =>
        isBlockedFromActiveUpdate(state.phaseState) ||
        isExecutingLocalTools(state.phaseState)
          ? state
          : { ...state, phaseState: TurnMachinePhase.ExecutingLocalTools() },
      EnterStepBoundary: () =>
        isCancellingOrTerminal(state.phaseState)
          ? state
          : { ...state, phaseState: TurnMachinePhase.StepBoundary() },
      BeginNextStep: ({ interactionIndex }) => {
        if (isCancellingOrTerminal(state.phaseState)) return state;
        const { responseId: _prev, ...rest } = state;
        return {
          ...rest,
          phaseState: TurnMachinePhase.StepQueuedOrThinking(),
          interactionIndex,
        };
      },
      EnqueueSteer: ({ items }) =>
        items.length === 0 || isCancellingOrTerminal(state.phaseState)
          ? state
          : { ...state, steerQueue: [...state.steerQueue, ...items] },
      DrainSteer: () =>
        state.steerQueue.length === 0 ? state : { ...state, steerQueue: [] },
      RequestCoalesce: ({ fallback, mergedInput }) => {
        if (mergedInput.length === 0 || isCancellingOrTerminal(state.phaseState)) {
          return state;
        }
        if (canCoalesceTurnSnapshot(state)) {
          return {
            ...state,
            phaseState: TurnMachinePhase.CancellingTurn({
              coalescingInput: [...mergedInput],
            }),
          };
        }
        if (fallback === "steer") {
          return { ...state, steerQueue: [...state.steerQueue, ...mergedInput] };
        }
        if (fallback === "preempt_step") {
          return {
            ...state,
            phaseState: preemptUnlessBoundaryOrStopping(state.phaseState),
            steerQueue: [...state.steerQueue, ...mergedInput],
          };
        }
        return state;
      },
      RequestPreemptStep: ({ steerItems }) =>
        isCancellingOrTerminal(state.phaseState)
          ? state
          : {
              ...state,
              phaseState: preemptUnlessBoundaryOrStopping(state.phaseState),
              steerQueue:
                steerItems && steerItems.length > 0
                  ? [...state.steerQueue, ...steerItems]
                  : state.steerQueue,
            },
      RequestAbortTurn: () =>
        isTerminal(state.phaseState)
          ? state
          : { ...state, phaseState: TurnMachinePhase.CancellingTurn({}) },
      CoalesceRestarted: ({ interactionIndex, turnId }) => {
        const { responseId: _r, ...rest } = state;
        return {
          ...rest,
          turnId,
          interactionIndex: interactionIndex ?? 0,
          visibleChars: 0,
          phaseState: TurnMachinePhase.StepQueuedOrThinking(),
        };
      },
      MarkTerminal: ({ status }) => ({
        ...state,
        phaseState: TurnMachinePhase.Terminal({ status }),
        steerQueue: [],
      }),
    }),
  );
}

export type EvaluatedInterruptDecision = Data.TaggedEnum<{
  AbortTurn: {};
  Coalesce: { readonly mergedInput: readonly NativeItem[] };
  PreemptStep: {
    readonly downgradedFromCoalesce?: boolean;
    readonly interactionIndex: number;
  };
  Immediate: { readonly outcome: InterruptOutcome };
}>;

export const EvaluatedInterruptDecision =
  Data.taggedEnum<EvaluatedInterruptDecision>();

function rejectImmediate(
  phase: TurnPhase,
  reason: Extract<InterruptOutcome, { readonly _tag: "Rejected" }>["reason"],
): EvaluatedInterruptDecision {
  return EvaluatedInterruptDecision.Immediate({
    outcome: InterruptOutcome.Rejected({ phase, reason }),
  });
}

export class TurnStateMachine {
  #state: TurnMachineSnapshot;

  constructor(initial?: Parameters<typeof createInitialTurnMachineSnapshot>[0]) {
    this.#state = createInitialTurnMachineSnapshot(initial);
  }

  get snapshot(): TurnMachineSnapshot { return this.#state; }
  get phase(): TurnPhase { return turnPhaseLabel(this.#state.phaseState); }
  get phaseState(): TurnMachinePhase { return this.#state.phaseState; }
  get turnId(): string | undefined { return this.#state.turnId; }
  get responseId(): string | undefined { return this.#state.responseId; }
  get interactionIndex(): number { return this.#state.interactionIndex; }
  get pendingSteerCount(): number { return this.#state.steerQueue.length; }
  get coalescingInput(): readonly NativeItem[] | undefined {
    return coalescingInputFromSnapshot(this.#state);
  }

  inspect(): LiveTurnState {
    return inspectTurnMachineSnapshot(this.#state);
  }

  #apply(action: TurnMachineAction): void {
    this.#state = transitionTurnMachine(this.#state, action);
  }

  turnStarted(turnId: string, interactionIndex?: number): LiveTurnState {
    this.#apply(
      TurnMachineAction.TurnStarted(omitUndefined({ turnId, interactionIndex })),
    );
    return this.inspect();
  }

  responseIdAssigned(responseId: string): void {
    this.#apply(TurnMachineAction.ResponseIdAssigned({ responseId }));
  }

  visibleTextDelta(chars: number): void {
    this.#apply(TurnMachineAction.VisibleTextDelta({ chars }));
  }

  enterLocalTools(): void {
    this.#apply(TurnMachineAction.EnterLocalTools());
  }

  enterStepBoundary(): void {
    this.#apply(TurnMachineAction.EnterStepBoundary());
  }

  beginNextStep(interactionIndex: number): void {
    this.#apply(TurnMachineAction.BeginNextStep({ interactionIndex }));
  }

  coalesceRestarted(turnId: string, interactionIndex = 0): void {
    this.#apply(TurnMachineAction.CoalesceRestarted({ turnId, interactionIndex }));
  }

  markTerminal(status: TerminalStatus): void {
    this.#apply(TurnMachineAction.MarkTerminal({ status }));
  }

  steer(items: readonly NativeItem[]): SteerReceipt {
    if (isTerminal(this.#state.phaseState)) {
      return { accepted: false, queuedCount: 0, reason: "already_terminal" };
    }
    if (isCancelling(this.#state.phaseState)) {
      return {
        accepted: false,
        queuedCount: this.#state.steerQueue.length,
        reason: "cancelling_turn",
      };
    }
    if (items.length === 0) {
      return {
        accepted: false,
        queuedCount: this.#state.steerQueue.length,
        reason: "empty_items",
      };
    }
    this.#apply(TurnMachineAction.EnqueueSteer({ items }));
    return { accepted: true, queuedCount: this.#state.steerQueue.length };
  }

  drainSteerQueue(): NativeItem[] {
    const items = [...this.#state.steerQueue];
    this.#apply(TurnMachineAction.DrainSteer());
    return items;
  }

  evaluateInterrupt(request: InterruptRequest): EvaluatedInterruptDecision {
    if (isTerminal(this.#state.phaseState)) {
      return rejectImmediate("TERMINAL", "already_terminal");
    }
    const cancelling = isCancelling(this.#state.phaseState);
    const currentPhaseLabel = this.phase;

    return Match.value(request).pipe(
      Match.tagsExhaustive({
        AbortTurn: () => {
          this.#apply(TurnMachineAction.RequestAbortTurn());
          return EvaluatedInterruptDecision.AbortTurn();
        },
        Coalesce: ({ fallback, mergedInput }) => {
          if (cancelling) {
            return rejectImmediate("CANCELLING_TURN", "already_cancelling");
          }
          if (mergedInput.length === 0) {
            return rejectImmediate(currentPhaseLabel, "empty_input");
          }
          if (canCoalesceTurnSnapshot(this.#state)) {
            this.#apply(TurnMachineAction.RequestCoalesce({ mergedInput }));
            return EvaluatedInterruptDecision.Coalesce({
              mergedInput: [...mergedInput],
            });
          }
          if (fallback === "steer") {
            this.#apply(
              TurnMachineAction.RequestCoalesce({ mergedInput, fallback }),
            );
            return EvaluatedInterruptDecision.Immediate({
              outcome: InterruptOutcome.Steered({
                queuedCount: this.#state.steerQueue.length,
                downgradedFromCoalesce: true,
              }),
            });
          }
          if (fallback === "preempt_step") {
            const interactionIndex = this.#state.interactionIndex;
            this.#apply(
              TurnMachineAction.RequestCoalesce({ mergedInput, fallback }),
            );
            return EvaluatedInterruptDecision.PreemptStep({
              interactionIndex,
              downgradedFromCoalesce: true,
            });
          }
          return rejectImmediate(
            currentPhaseLabel,
            "visible_text_already_emitted",
          );
        },
        PreemptStep: ({ steerItems }) => {
          if (cancelling) {
            return rejectImmediate("CANCELLING_TURN", "already_cancelling");
          }
          const interactionIndex = this.#state.interactionIndex;
          this.#apply(
            TurnMachineAction.RequestPreemptStep(omitUndefined({ steerItems })),
          );
          return EvaluatedInterruptDecision.PreemptStep({ interactionIndex });
        },
      }),
    );
  }
}

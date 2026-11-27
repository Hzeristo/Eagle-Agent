import type {
  BackendProvider,
  NativeItem,
  TerminalNormalizedEvent,
  TerminalStatus,
} from "./index.js";
import { isJsonObject } from "./utils.js";

export const STEER_UPDATE_OPEN_TAG = "<steer_update>";
export const STEER_UPDATE_CLOSE_TAG = "</steer_update>";
export const DEFAULT_PREEMPT_FALLBACK_NOTE =
  "Previous step was preempted; proceed directly with the updated context.";

/**
 * Explicit 8-state finite state machine governing a single turn's lifecycle
 * across both OpenAI Responses and Gemini Interactions runtimes.
 */
export type TurnPhase =
  | "PREPARING"
  | "STEP_QUEUED_OR_THINKING"
  | "STEP_STREAMING_TEXT"
  | "EXECUTING_LOCAL_TOOLS"
  | "STEP_BOUNDARY"
  | "PREEMPTING_STEP"
  | "CANCELLING_TURN"
  | "TERMINAL";

export type CoalesceFallbackMode = "steer" | "preempt_step" | "reject";

export type InterruptRequest =
  | {
      readonly fallback?: CoalesceFallbackMode;
      readonly kind: "coalesce";
      readonly mergedInput: NativeItem[];
    }
  | {
      readonly kind: "preempt_step";
      readonly reason?: string;
      readonly steerItems?: NativeItem[];
    }
  | {
      readonly kind: "abort_turn";
      readonly reason?: string;
    };

export type InterruptOutcome =
  | {
      readonly kind: "coalesced";
      readonly mergedInput: NativeItem[];
      readonly turnId: string;
    }
  | {
      readonly downgradedFromCoalesce?: boolean;
      readonly kind: "steered";
      readonly queuedCount: number;
    }
  | {
      readonly downgradedFromCoalesce?: boolean;
      readonly interactionIndex: number;
      readonly kind: "preempted_step";
    }
  | {
      readonly event?: TerminalNormalizedEvent;
      readonly kind: "aborted_turn";
      readonly status: TerminalStatus;
    }
  | {
      readonly kind: "rejected";
      readonly phase: TurnPhase;
      readonly reason:
        | "already_cancelling"
        | "already_terminal"
        | "empty_input"
        | "visible_text_already_emitted";
    };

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
  readonly coalescingInput?: readonly NativeItem[];
  readonly interactionIndex: number;
  readonly phase: TurnPhase;
  readonly responseId?: string;
  readonly steerQueue: readonly NativeItem[];
  readonly terminalStatus?: TerminalStatus;
  readonly turnId?: string;
  readonly visibleChars: number;
}

export type TurnMachineAction =
  | {
      readonly interactionIndex?: number;
      readonly turnId: string;
      readonly type: "turn_started";
    }
  | {
      readonly responseId: string;
      readonly type: "response_id_assigned";
    }
  | {
      readonly chars: number;
      readonly type: "visible_text_delta";
    }
  | {
      readonly type: "enter_local_tools";
    }
  | {
      readonly type: "enter_step_boundary";
    }
  | {
      readonly interactionIndex: number;
      readonly type: "begin_next_step";
    }
  | {
      readonly items: readonly NativeItem[];
      readonly type: "enqueue_steer";
    }
  | {
      readonly type: "drain_steer";
    }
  | {
      readonly fallback?: CoalesceFallbackMode;
      readonly mergedInput: readonly NativeItem[];
      readonly type: "request_coalesce";
    }
  | {
      readonly steerItems?: readonly NativeItem[];
      readonly type: "request_preempt_step";
    }
  | {
      readonly type: "request_abort_turn";
    }
  | {
      readonly interactionIndex?: number;
      readonly turnId: string;
      readonly type: "coalesce_restarted";
    }
  | {
      readonly status: TerminalStatus;
      readonly type: "mark_terminal";
    };

export function createInitialTurnMachineSnapshot(options?: {
  interactionIndex?: number | undefined;
  phase?: TurnPhase | undefined;
  responseId?: string | undefined;
  turnId?: string | undefined;
  visibleChars?: number | undefined;
}): TurnMachineSnapshot {
  return {
    phase: options?.phase ?? "PREPARING",
    interactionIndex: options?.interactionIndex ?? 0,
    visibleChars: options?.visibleChars ?? 0,
    steerQueue: [],
    ...(options?.turnId === undefined ? {} : { turnId: options.turnId }),
    ...(options?.responseId === undefined
      ? {}
      : { responseId: options.responseId }),
  };
}

export function canCoalesceTurnSnapshot(state: TurnMachineSnapshot): boolean {
  return (
    state.interactionIndex === 0 &&
    state.visibleChars === 0 &&
    (state.phase === "PREPARING" || state.phase === "STEP_QUEUED_OR_THINKING")
  );
}

export function inspectTurnMachineSnapshot(
  state: TurnMachineSnapshot,
): LiveTurnState {
  return {
    phase: state.phase,
    interactionIndex: state.interactionIndex,
    visibleChars: state.visibleChars,
    pendingSteerCount: state.steerQueue.length,
    canCoalesce: canCoalesceTurnSnapshot(state),
    ...(state.turnId === undefined ? {} : { turnId: state.turnId }),
    ...(state.responseId === undefined ? {} : { responseId: state.responseId }),
    ...(state.terminalStatus === undefined
      ? {}
      : { terminalStatus: state.terminalStatus }),
  };
}

/**
 * Pure, deterministic reducer for the 8-state turn lifecycle.
 */
export function transitionTurnMachine(
  state: TurnMachineSnapshot,
  action: TurnMachineAction,
): TurnMachineSnapshot {
  switch (action.type) {
    case "turn_started": {
      if (state.phase === "CANCELLING_TURN" || state.phase === "TERMINAL") {
        return {
          ...state,
          turnId: action.turnId,
        };
      }
      const nextPhase =
        state.phase === "PREPARING" ? "STEP_QUEUED_OR_THINKING" : state.phase;
      return {
        ...state,
        turnId: action.turnId,
        interactionIndex: action.interactionIndex ?? state.interactionIndex,
        phase: nextPhase,
      };
    }

    case "response_id_assigned": {
      if (state.phase === "TERMINAL") return state;
      return {
        ...state,
        responseId: action.responseId,
      };
    }

    case "visible_text_delta": {
      if (
        action.chars <= 0 ||
        state.phase === "PREEMPTING_STEP" ||
        state.phase === "CANCELLING_TURN" ||
        state.phase === "TERMINAL"
      ) {
        return state;
      }
      const nextPhase =
        state.phase === "PREPARING" || state.phase === "STEP_QUEUED_OR_THINKING"
          ? "STEP_STREAMING_TEXT"
          : state.phase;
      return {
        ...state,
        phase: nextPhase,
        visibleChars: state.visibleChars + action.chars,
      };
    }

    case "enter_local_tools": {
      if (
        state.phase === "PREEMPTING_STEP" ||
        state.phase === "CANCELLING_TURN" ||
        state.phase === "TERMINAL"
      ) {
        return state;
      }
      return {
        ...state,
        phase: "EXECUTING_LOCAL_TOOLS",
      };
    }

    case "enter_step_boundary": {
      if (state.phase === "CANCELLING_TURN" || state.phase === "TERMINAL") {
        return state;
      }
      return {
        ...state,
        phase: "STEP_BOUNDARY",
      };
    }

    case "begin_next_step": {
      if (state.phase === "CANCELLING_TURN" || state.phase === "TERMINAL") {
        return state;
      }
      const { responseId: _prevResponseId, ...rest } = state;
      return {
        ...rest,
        phase: "STEP_QUEUED_OR_THINKING",
        interactionIndex: action.interactionIndex,
      };
    }

    case "enqueue_steer": {
      if (
        action.items.length === 0 ||
        state.phase === "CANCELLING_TURN" ||
        state.phase === "TERMINAL"
      ) {
        return state;
      }
      return {
        ...state,
        steerQueue: [...state.steerQueue, ...action.items],
      };
    }

    case "drain_steer": {
      if (state.steerQueue.length === 0) return state;
      return {
        ...state,
        steerQueue: [],
      };
    }

    case "request_coalesce": {
      if (
        state.phase === "TERMINAL" ||
        state.phase === "CANCELLING_TURN" ||
        action.mergedInput.length === 0
      ) {
        return state;
      }
      if (canCoalesceTurnSnapshot(state)) {
        return {
          ...state,
          phase: "CANCELLING_TURN",
          coalescingInput: [...action.mergedInput],
        };
      }
      if (action.fallback === "steer") {
        return {
          ...state,
          steerQueue: [...state.steerQueue, ...action.mergedInput],
        };
      }
      if (action.fallback === "preempt_step") {
        return {
          ...state,
          phase:
            state.phase === "STEP_BOUNDARY"
              ? "STEP_BOUNDARY"
              : "PREEMPTING_STEP",
          steerQueue: [...state.steerQueue, ...action.mergedInput],
        };
      }
      return state;
    }

    case "request_preempt_step": {
      if (state.phase === "TERMINAL" || state.phase === "CANCELLING_TURN") {
        return state;
      }
      const appended =
        action.steerItems && action.steerItems.length > 0
          ? [...state.steerQueue, ...action.steerItems]
          : state.steerQueue;
      return {
        ...state,
        phase:
          state.phase === "STEP_BOUNDARY" ? "STEP_BOUNDARY" : "PREEMPTING_STEP",
        steerQueue: appended,
      };
    }

    case "request_abort_turn": {
      if (state.phase === "TERMINAL") return state;
      const { coalescingInput: _unusedCoalesce, ...rest } = state;
      return {
        ...rest,
        phase: "CANCELLING_TURN",
      };
    }

    case "coalesce_restarted": {
      const {
        coalescingInput: _clearedCoalesce,
        responseId: _clearedResponseId,
        terminalStatus: _clearedTerminal,
        ...rest
      } = state;
      return {
        ...rest,
        turnId: action.turnId,
        interactionIndex: action.interactionIndex ?? 0,
        visibleChars: 0,
        phase: "STEP_QUEUED_OR_THINKING",
      };
    }

    case "mark_terminal": {
      const { coalescingInput: _clearedCoalesce, ...rest } = state;
      return {
        ...rest,
        phase: "TERMINAL",
        terminalStatus: action.status,
        steerQueue: [],
      };
    }
  }
}

/**
 * Synchronous in-memory controller wrapping `transitionTurnMachine`.
 */
export class TurnStateMachine {
  #state: TurnMachineSnapshot;

  constructor(initial?: Parameters<typeof createInitialTurnMachineSnapshot>[0]) {
    this.#state = createInitialTurnMachineSnapshot(initial);
  }

  get snapshot(): TurnMachineSnapshot {
    return this.#state;
  }

  get phase(): TurnPhase {
    return this.#state.phase;
  }

  get turnId(): string | undefined {
    return this.#state.turnId;
  }

  get interactionIndex(): number {
    return this.#state.interactionIndex;
  }

  get pendingSteerCount(): number {
    return this.#state.steerQueue.length;
  }

  get coalescingInput(): readonly NativeItem[] | undefined {
    return this.#state.coalescingInput;
  }

  inspect(): LiveTurnState {
    return inspectTurnMachineSnapshot(this.#state);
  }

  turnStarted(turnId: string, interactionIndex?: number): LiveTurnState {
    this.#state = transitionTurnMachine(this.#state, {
      type: "turn_started",
      turnId,
      ...(interactionIndex === undefined ? {} : { interactionIndex }),
    });
    return this.inspect();
  }

  responseIdAssigned(responseId: string): void {
    this.#state = transitionTurnMachine(this.#state, {
      type: "response_id_assigned",
      responseId,
    });
  }

  visibleTextDelta(chars: number): void {
    this.#state = transitionTurnMachine(this.#state, {
      type: "visible_text_delta",
      chars,
    });
  }

  enterLocalTools(): void {
    this.#state = transitionTurnMachine(this.#state, {
      type: "enter_local_tools",
    });
  }

  enterStepBoundary(): void {
    this.#state = transitionTurnMachine(this.#state, {
      type: "enter_step_boundary",
    });
  }

  beginNextStep(interactionIndex: number): void {
    this.#state = transitionTurnMachine(this.#state, {
      type: "begin_next_step",
      interactionIndex,
    });
  }

  coalesceRestarted(turnId: string, interactionIndex = 0): void {
    this.#state = transitionTurnMachine(this.#state, {
      type: "coalesce_restarted",
      turnId,
      interactionIndex,
    });
  }

  steer(items: readonly NativeItem[]): SteerReceipt {
    if (this.#state.phase === "TERMINAL") {
      return {
        accepted: false,
        queuedCount: 0,
        reason: "already_terminal",
      };
    }
    if (this.#state.phase === "CANCELLING_TURN") {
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
    this.#state = transitionTurnMachine(this.#state, {
      type: "enqueue_steer",
      items,
    });
    return {
      accepted: true,
      queuedCount: this.#state.steerQueue.length,
    };
  }

  drainSteerQueue(): NativeItem[] {
    const items = [...this.#state.steerQueue];
    this.#state = transitionTurnMachine(this.#state, { type: "drain_steer" });
    return items;
  }

  evaluateInterrupt(
    request: InterruptRequest,
  ):
    | { readonly action: "abort_turn" }
    | { readonly action: "coalesce"; readonly mergedInput: NativeItem[] }
    | {
        readonly action: "preempt_step";
        readonly downgradedFromCoalesce?: boolean;
        readonly interactionIndex: number;
      }
    | { readonly action: "immediate"; readonly outcome: InterruptOutcome } {
    if (this.#state.phase === "TERMINAL") {
      return {
        action: "immediate",
        outcome: {
          kind: "rejected",
          phase: "TERMINAL",
          reason: "already_terminal",
        },
      };
    }

    if (request.kind === "abort_turn") {
      this.#state = transitionTurnMachine(this.#state, {
        type: "request_abort_turn",
      });
      return { action: "abort_turn" };
    }

    if (this.#state.phase === "CANCELLING_TURN") {
      return {
        action: "immediate",
        outcome: {
          kind: "rejected",
          phase: "CANCELLING_TURN",
          reason: "already_cancelling",
        },
      };
    }

    if (request.kind === "coalesce") {
      if (request.mergedInput.length === 0) {
        return {
          action: "immediate",
          outcome: {
            kind: "rejected",
            phase: this.#state.phase,
            reason: "empty_input",
          },
        };
      }
      if (canCoalesceTurnSnapshot(this.#state)) {
        this.#state = transitionTurnMachine(this.#state, {
          type: "request_coalesce",
          mergedInput: request.mergedInput,
        });
        return { action: "coalesce", mergedInput: [...request.mergedInput] };
      }
      if (request.fallback === "steer") {
        this.#state = transitionTurnMachine(this.#state, {
          type: "request_coalesce",
          mergedInput: request.mergedInput,
          fallback: "steer",
        });
        return {
          action: "immediate",
          outcome: {
            kind: "steered",
            queuedCount: this.#state.steerQueue.length,
            downgradedFromCoalesce: true,
          },
        };
      }
      if (request.fallback === "preempt_step") {
        const targetInteraction = this.#state.interactionIndex;
        this.#state = transitionTurnMachine(this.#state, {
          type: "request_coalesce",
          mergedInput: request.mergedInput,
          fallback: "preempt_step",
        });
        return {
          action: "preempt_step",
          interactionIndex: targetInteraction,
          downgradedFromCoalesce: true,
        };
      }
      return {
        action: "immediate",
        outcome: {
          kind: "rejected",
          phase: this.#state.phase,
          reason: "visible_text_already_emitted",
        },
      };
    }

    const targetInteraction = this.#state.interactionIndex;
    this.#state = transitionTurnMachine(this.#state, {
      type: "request_preempt_step",
      ...(request.steerItems ? { steerItems: request.steerItems } : {}),
    });
    return {
      action: "preempt_step",
      interactionIndex: targetInteraction,
    };
  }

  markTerminal(status: TerminalStatus): void {
    this.#state = transitionTurnMachine(this.#state, {
      type: "mark_terminal",
      status,
    });
  }
}

const PRE_WRAPPED_ENVELOPE_RE =
  /^<(?:steer_update|board_delta|trigger_batch)\b[\s\S]*<\/(?:steer_update|board_delta|trigger_batch)>$/;

export function wrapSteerText(text: string): string {
  const trimmed = text.trim();
  if (!trimmed) return "";
  if (PRE_WRAPPED_ENVELOPE_RE.test(trimmed)) {
    return trimmed;
  }
  return `${STEER_UPDATE_OPEN_TAG}\n${trimmed}\n${STEER_UPDATE_CLOSE_TAG}`;
}

export function unwrapSteerText(raw: string): string {
  const trimmed = raw.trim();
  if (
    trimmed.startsWith(STEER_UPDATE_OPEN_TAG) &&
    trimmed.endsWith(STEER_UPDATE_CLOSE_TAG)
  ) {
    return trimmed
      .slice(
        STEER_UPDATE_OPEN_TAG.length,
        trimmed.length - STEER_UPDATE_CLOSE_TAG.length,
      )
      .trim();
  }
  return trimmed;
}

function extractRawItemText(value: unknown): string {
  if (typeof value === "string") return value;
  if (Array.isArray(value)) return value.map(extractRawItemText).join("");
  if (isJsonObject(value) && typeof value.text === "string") return value.text;
  return "";
}

/**
 * Ensures mid-turn steer items injected at `STEP_BOUNDARY` carry `<steer_update>` tags
 * in valid native provider item shape (`{ role: "user", ... }` or `{ type: "user_input", ... }`).
 */
export function normalizeSteerNativeItems(
  items: readonly NativeItem[],
  provider: BackendProvider,
  defaultFallbackNote?: string,
): NativeItem[] {
  const source =
    items.length > 0
      ? items
      : defaultFallbackNote
        ? [
            provider === "openai"
              ? { role: "user", content: defaultFallbackNote }
              : {
                  type: "user_input",
                  content: [{ type: "text", text: defaultFallbackNote }],
                },
          ]
        : [];

  return source.map((item) => {
    if (provider === "openai") {
      if (item.role === "user" && typeof item.content === "string") {
        return { ...item, content: wrapSteerText(item.content) };
      }
      if (item.type === "user_input") {
        const text = extractRawItemText(item.content);
        return { role: "user", content: wrapSteerText(text) };
      }
      return structuredClone(item);
    }

    if (item.type === "user_input") {
      const text = extractRawItemText(item.content);
      if (text.trim()) {
        return {
          ...item,
          type: "user_input",
          content: [{ type: "text", text: wrapSteerText(text) }],
        };
      }
      return structuredClone(item);
    }
    if (item.role === "user") {
      const text = extractRawItemText(item.content);
      return {
        type: "user_input",
        content: [{ type: "text", text: wrapSteerText(text) }],
      };
    }
    return structuredClone(item);
  });
}

export function extractMidTurnSteerText(
  item: NativeItem,
  provider: BackendProvider,
): { cleanText: string; rawText: string } | undefined {
  if (provider === "openai") {
    if (item.role !== "user") return undefined;
    const rawText = extractRawItemText(item.content).trim();
    if (!rawText) return undefined;
    return { rawText, cleanText: unwrapSteerText(rawText) };
  }
  if (item.type !== "user_input") return undefined;
  const rawText = extractRawItemText(item.content).trim();
  if (!rawText) return undefined;
  return { rawText, cleanText: unwrapSteerText(rawText) };
}

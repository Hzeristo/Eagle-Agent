import {
  isJsonObject,
  isTerminalStatus,
  normalizeTokenUsage,
  type JsonObject,
  type NativeItem,
  type NormalizedEvent,
  type RunStatus,
  type TokenUsage,
  type ToolStatus,
} from "@mas-chat/protocol";
import {
  GeminiProtocolError,
  GeminiProviderError,
  geminiTaskFailure,
} from "./errors.js";
import {
  applyStepDeltaPayload,
  buildGeminiToolEvent,
  emitStepTextAndCitations,
  LIFECYCLE_EVENT_TYPES,
  NATIVE_STEP_TYPES,
  parseInteractionStatus,
  reconcileTerminalSteps,
  SEMANTIC_EVENT_TYPES,
  stepText,
  TOOL_STEP_TYPES,
  type EventBase,
} from "./step-reducers.js";

export { GeminiProtocolError } from "./errors.js";
export { stepText } from "./step-reducers.js";

/** A fresh assembler belongs to exactly one interaction, across read connections. */
export class GeminiAssembler {
  readonly #steps = new Map<number, JsonObject>();
  readonly #stopped = new Set<number>();
  readonly #seenEventIds = new Set<string>();
  readonly #ambiguousSteps = new Set<number>();
  readonly #argumentFragments = new Map<number, string>();
  #responseId: string | undefined;
  #status: RunStatus = "queued";
  #terminal = false;
  #requiresAction = false;
  #usage: JsonObject | undefined;
  #response: JsonObject | undefined;
  #diagnostic: JsonObject | undefined;

  constructor(
    readonly streamId = "gemini-stream",
    readonly submittedInput: NativeItem[] = [],
    readonly outputOffset = 0,
  ) {}

  static fromCheckpoint(
    streamId: string,
    submittedInput: NativeItem[],
    outputOffset: number,
    checkpoint: JsonObject | undefined,
  ): GeminiAssembler {
    const assembler = new GeminiAssembler(
      streamId,
      submittedInput,
      outputOffset,
    );
    if (!checkpoint) return assembler;

    if (typeof checkpoint.responseId === "string") {
      assembler.#responseId = checkpoint.responseId;
    }
    if (typeof checkpoint.status === "string") {
      assembler.#status = checkpoint.status as RunStatus;
    }
    assembler.#terminal = checkpoint.terminal === true;
    assembler.#requiresAction = checkpoint.requiresAction === true;
    if (isJsonObject(checkpoint.usage)) {
      assembler.#usage = structuredClone(checkpoint.usage);
    }
    if (isJsonObject(checkpoint.response)) {
      assembler.#response = structuredClone(checkpoint.response);
    }
    if (isJsonObject(checkpoint.diagnostic)) {
      assembler.#diagnostic = structuredClone(checkpoint.diagnostic);
    }
    if (Array.isArray(checkpoint.steps)) {
      for (const entry of checkpoint.steps) {
        if (
          Array.isArray(entry) &&
          typeof entry[0] === "number" &&
          isJsonObject(entry[1])
        ) {
          assembler.#steps.set(entry[0], structuredClone(entry[1]));
        }
      }
    }
    if (Array.isArray(checkpoint.stopped)) {
      for (const index of checkpoint.stopped) {
        if (typeof index === "number") assembler.#stopped.add(index);
      }
    }
    if (Array.isArray(checkpoint.ambiguousSteps)) {
      for (const index of checkpoint.ambiguousSteps) {
        if (typeof index === "number") assembler.#ambiguousSteps.add(index);
      }
    }
    if (Array.isArray(checkpoint.argumentFragments)) {
      for (const entry of checkpoint.argumentFragments) {
        if (
          Array.isArray(entry) &&
          typeof entry[0] === "number" &&
          typeof entry[1] === "string"
        ) {
          assembler.#argumentFragments.set(entry[0], entry[1]);
        }
      }
    }
    if (Array.isArray(checkpoint.seenEventIds)) {
      for (const eventId of checkpoint.seenEventIds) {
        if (typeof eventId === "string") assembler.#seenEventIds.add(eventId);
      }
    }
    return assembler;
  }

  toCheckpoint(): JsonObject {
    return {
      status: this.#status,
      terminal: this.#terminal,
      requiresAction: this.#requiresAction,
      steps: [...this.#steps.entries()].map(([index, step]) => [
        index,
        structuredClone(step),
      ]),
      stopped: [...this.#stopped],
      ambiguousSteps: [...this.#ambiguousSteps],
      argumentFragments: [...this.#argumentFragments.entries()],
      seenEventIds: [...this.#seenEventIds],
      ...(this.#responseId === undefined
        ? {}
        : { responseId: this.#responseId }),
      ...(this.#usage === undefined
        ? {}
        : { usage: structuredClone(this.#usage) }),
      ...(this.#response === undefined
        ? {}
        : { response: structuredClone(this.#response) }),
      ...(this.#diagnostic === undefined
        ? {}
        : { diagnostic: structuredClone(this.#diagnostic) }),
    };
  }

  get responseId(): string | undefined {
    return this.#responseId;
  }
  get status(): RunStatus {
    return this.#status;
  }
  get terminal(): boolean {
    return this.#terminal;
  }
  get requiresAction(): boolean {
    return this.#requiresAction;
  }
  get response(): JsonObject | undefined {
    return this.#response;
  }
  get diagnostic(): JsonObject | undefined {
    return this.#diagnostic;
  }
  get usage(): TokenUsage | undefined {
    return normalizeTokenUsage(this.#usage, "gemini");
  }

  stepType(index: number): string | undefined {
    const type = this.#steps.get(index)?.type;
    return typeof type === "string" ? type : undefined;
  }

  stepEntries(): Array<readonly [number, NativeItem]> {
    return [...this.#steps]
      .sort(([a], [b]) => a - b)
      .map(([index, step]) => [this.outputOffset + index, step] as const);
  }

  output(): NativeItem[] {
    return this.stepEntries().map(([, step]) => step);
  }

  markToolRoundLimit(): void {
    this.#status = "incomplete";
    this.#requiresAction = false;
    this.#terminal = true;
    this.#response = {
      ...this.#response,
      localTermination: "tool_round_limit",
    };
  }

  accept(
    event: JsonObject,
    eventIndex: number,
  ): { duplicate: boolean; events: NormalizedEvent[] } {
    const eventId =
      typeof event.event_id === "string" ? event.event_id : undefined;
    if (eventId && this.#seenEventIds.has(eventId)) {
      return { duplicate: true, events: [] };
    }

    const type = String(event.event_type ?? "unknown");
    const semantic = SEMANTIC_EVENT_TYPES.has(type);
    if (
      !semantic &&
      (!/^(?:step|interaction)\./.test(type) ||
        /\.(?:metadata|heartbeat)$/.test(type))
    ) {
      if (eventId) this.#seenEventIds.add(eventId);
      return { duplicate: false, events: [] };
    }
    if (!semantic) {
      throw new GeminiProtocolError("Unsupported Gemini semantic event type");
    }
    if (type === "error") throw new GeminiProviderError(event.error ?? event);
    if (this.#terminal) {
      throw new GeminiProtocolError("Gemini event arrived after terminal status");
    }

    const interaction = isJsonObject(event.interaction)
      ? event.interaction
      : undefined;
    const incomingId =
      typeof interaction?.id === "string"
        ? interaction.id
        : typeof event.interaction_id === "string"
          ? event.interaction_id
          : undefined;
    if (incomingId && this.#responseId && incomingId !== this.#responseId) {
      throw new GeminiProtocolError("Gemini interaction ID changed during stream");
    }
    this.#responseId ??= incomingId;

    const base: EventBase = {
      ...(this.#responseId ? { responseId: this.#responseId } : {}),
      eventIndex,
      sourceType: type,
    };

    const events = LIFECYCLE_EVENT_TYPES.has(type)
      ? this.#acceptLifecycle(event, type, interaction, base)
      : this.#acceptStepEvent(event, type, base);

    if (eventId) this.#seenEventIds.add(eventId);
    return { duplicate: false, events };
  }

  #acceptLifecycle(
    event: JsonObject,
    type: string,
    interaction: JsonObject | undefined,
    base: EventBase,
  ): NormalizedEvent[] {
    const nativeStatus =
      interaction?.status ??
      event.status ??
      (type === "interaction.created" ? "queued" : undefined);
    const status = parseInteractionStatus(nativeStatus);
    const usage =
      (isJsonObject(interaction?.usage) ? interaction.usage : undefined) ??
      (isJsonObject(event.usage) ? event.usage : undefined) ??
      this.#usage;

    if (type !== "interaction.completed" && nativeStatus !== "requires_action") {
      this.#status = status;
      if (interaction) this.#response = structuredClone(interaction);
      this.#usage = usage;
      return [{ ...base, kind: "lifecycle", status }];
    }

    const requiresAction = nativeStatus === "requires_action";
    if (!requiresAction && !isTerminalStatus(status)) {
      throw new GeminiProtocolError(
        "Gemini completed event did not contain a terminal status",
      );
    }

    const events: NormalizedEvent[] = [];
    if (Array.isArray(interaction?.steps)) {
      reconcileTerminalSteps({
        incomingSteps: interaction.steps,
        status,
        base,
        events,
        steps: this.#steps,
        stopped: this.#stopped,
        ambiguousSteps: this.#ambiguousSteps,
        submittedInput: this.submittedInput,
        streamId: this.streamId,
        outputOffset: this.outputOffset,
      });
    }
    if (
      (status === "completed" || requiresAction) &&
      this.#ambiguousSteps.size
    ) {
      throw new GeminiProtocolError(
        "Ambiguous Gemini tool updates require a terminal native snapshot",
      );
    }
    if (
      (status === "completed" || requiresAction) &&
      [...this.#steps.keys()].some((index) => !this.#stopped.has(index))
    ) {
      throw new GeminiProtocolError("Gemini completed before all steps stopped");
    }
    if (requiresAction) {
      const ids = this.output()
        .filter((step) => step.type === "function_call")
        .map((step) => step.id);
      if (ids.length !== new Set(ids).size) {
        throw new GeminiProtocolError("Duplicate Gemini function call IDs");
      }
    }

    this.#status = status;
    this.#requiresAction = requiresAction;
    this.#terminal = !requiresAction;
    if (interaction) this.#response = structuredClone(interaction);
    this.#usage = usage;
    const diagnostic =
      this.#response && geminiTaskFailure(this.#response, this.#responseId);
    this.#diagnostic = diagnostic || undefined;
    if (diagnostic) events.push({ ...base, kind: "error", error: diagnostic });

    if (requiresAction) {
      events.push({ ...base, kind: "lifecycle", status: "in_progress" });
    } else if (isTerminalStatus(status)) {
      events.push({ ...base, kind: "terminal", status });
    }
    return events;
  }

  #acceptStepEvent(
    event: JsonObject,
    type: string,
    base: EventBase,
  ): NormalizedEvent[] {
    const events: NormalizedEvent[] = [];
    const index = event.index;
    if (
      typeof index !== "number" ||
      !Number.isSafeInteger(index) ||
      index < 0
    ) {
      throw new GeminiProtocolError("Invalid Gemini step index");
    }

    const itemId = `${this.streamId}:step:${this.outputOffset + index}`;
    const before = this.#steps.get(index);
    if (type === "step.start") {
      if (before) {
        throw new GeminiProtocolError(
          "Duplicate Gemini step start without event ID",
        );
      }
      const step = event.step;
      if (!isJsonObject(step) || !NATIVE_STEP_TYPES.has(String(step.type))) {
        throw new GeminiProtocolError("Unsupported Gemini native step type");
      }
      this.#steps.set(index, structuredClone(step));
    } else if (!before || this.#stopped.has(index)) {
      throw new GeminiProtocolError("Gemini delta/stop has no open step");
    }

    const step = this.#steps.get(index)!;
    if (type === "step.delta") {
      applyStepDeltaPayload({
        step,
        index,
        rawDelta: event.delta,
        itemId,
        base,
        events,
        argumentFragments: this.#argumentFragments,
        ambiguousSteps: this.#ambiguousSteps,
      });
    } else if (type === "step.start") {
      if (step.type === "thought" || step.type === "model_output") {
        const text = stepText(
          step.type === "thought" ? step.summary : step.content,
        );
        emitStepTextAndCitations(step, text, itemId, base, events);
      }
    } else if (type === "step.stop") {
      if (step.type === "function_call") {
        const fragments = this.#argumentFragments.get(index);
        if (fragments !== undefined) {
          try {
            step.arguments = JSON.parse(fragments) as JsonObject;
          } catch {
            throw new GeminiProtocolError(
              "Invalid Gemini function argument JSON",
            );
          }
        }
        if (
          typeof step.id !== "string" ||
          !step.id ||
          typeof step.name !== "string" ||
          !isJsonObject(step.arguments)
        ) {
          throw new GeminiProtocolError("Incomplete Gemini function call");
        }
      }
      this.#stopped.add(index);
    }

    if (TOOL_STEP_TYPES.has(String(step.type))) {
      const status: ToolStatus = step.is_error
        ? "failed"
        : type === "step.stop"
          ? "completed"
          : "in_progress";
      events.push(
        buildGeminiToolEvent({
          step,
          itemId,
          status,
          base,
          lookupSteps: this.#steps.values(),
          streamId: this.streamId,
          outputOffset: this.outputOffset,
        }),
      );
    }

    const metadata = isJsonObject(event.metadata) ? event.metadata : undefined;
    this.#usage =
      (isJsonObject(metadata?.total_usage) ? metadata.total_usage : undefined) ??
      (isJsonObject(event.usage) ? event.usage : undefined) ??
      this.#usage;

    return events;
  }
}

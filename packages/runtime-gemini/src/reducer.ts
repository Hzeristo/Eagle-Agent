import { isDeepStrictEqual } from "node:util";
import {
  buildNativeHistory,
  citationFromAnnotation,
  collectCitations,
  describeToolCall,
  isJsonObject,
  type InteractionInputRecord,
  type JournalRecord,
  type JsonObject,
  type JsonValue,
  type NativeItem,
  type NormalizedEvent,
  type ResolvedTurn,
  type ResponseEventRecord,
  type RunStatus,
  type TerminalStatus,
  type ToolDisplayDescription,
  type ToolStatus,
} from "@mas-chat/protocol";
import {
  GeminiProtocolError,
  GeminiProviderError,
  geminiTaskFailure,
} from "./errors.js";

export { GeminiProtocolError } from "./errors.js";

type EventBase = {
  eventIndex: number;
  responseId?: string;
  sourceType: string;
};

const TOOL_STEP_TYPES = new Set([
  "google_search_call",
  "google_search_result",
  "code_execution_call",
  "code_execution_result",
  "url_context_call",
  "url_context_result",
  "function_call",
  "function_result",
]);
const NATIVE_STEP_TYPES = new Set([
  "thought",
  "model_output",
  ...TOOL_STEP_TYPES,
]);
const SEMANTIC_EVENT_TYPES = new Set([
  "interaction.created",
  "interaction.status_update",
  "interaction.completed",
  "step.start",
  "step.delta",
  "step.stop",
  "error",
]);
const LIFECYCLE_EVENT_TYPES = new Set([
  "interaction.created",
  "interaction.status_update",
  "interaction.completed",
]);
const TERMINAL_STATUSES = new Set([
  "completed",
  "failed",
  "incomplete",
  "cancelled",
]);

export function stepText(value: unknown): string {
  return Array.isArray(value)
    ? value
        .map((part) =>
          isJsonObject(part) && part.type === "text" ? (part.text ?? "") : "",
        )
        .join("")
    : "";
}

function parseInteractionStatus(value: unknown): Exclude<RunStatus, "idle"> {
  if (value === "budget_exceeded") return "incomplete";
  if (value === "requires_action") return "in_progress";
  if (
    value === "queued" ||
    value === "in_progress" ||
    TERMINAL_STATUSES.has(String(value))
  ) {
    return value as Exclude<RunStatus, "idle">;
  }
  throw new GeminiProtocolError("Unknown Gemini interaction status");
}

function isTerminalStatus(value: RunStatus): value is TerminalStatus {
  return TERMINAL_STATUSES.has(value);
}

/** The wire may echo input despite include_input:false. Used only after acceptance. */
function snapshotOutput(steps: JsonObject[], inputCount: number): JsonObject[] {
  return steps[0]?.type === "user_input" ? steps.slice(inputCount) : steps;
}

// Text deltas append text. Native tool fields and opaque signatures replace fields.
function applyToolFields(
  target: JsonObject,
  delta: JsonObject,
  onAmbiguous: () => void,
): void {
  for (const [key, value] of Object.entries(delta)) {
    if (key === "type") continue;
    const previous = target[key];
    if (isJsonObject(previous) && isJsonObject(value)) {
      applyToolFields(previous, value, onAmbiguous);
      continue;
    }
    if (
      Array.isArray(previous) &&
      previous.length &&
      Array.isArray(value) &&
      !previous.every((item, index) => isDeepStrictEqual(item, value[index]))
    ) {
      // A disjoint array may be a fragment or a replacement. Only a terminal
      // snapshot can resolve that ambiguity without inventing native history.
      onAmbiguous();
    }
    target[key] = structuredClone(value);
  }
}

function appendTextPart(step: JsonObject, text: string): void {
  const parts = (step.content ??= []) as JsonValue[];
  const last = parts.at(-1);
  if (isJsonObject(last) && last.type === "text" && typeof last.text === "string") {
    last.text += text;
  } else {
    parts.push({ type: "text", text });
  }
}

function appendThoughtSummary(step: JsonObject, content: JsonObject): void {
  ((step.summary ??= []) as JsonValue[]).push(structuredClone(content));
}

function appendStepAnnotations(
  step: JsonObject,
  annotations: JsonValue[],
): boolean {
  const last = Array.isArray(step.content) ? step.content.at(-1) : undefined;
  if (!isJsonObject(last) || last.type !== "text") return false;
  last.annotations = [
    ...(Array.isArray(last.annotations) ? last.annotations : []),
    ...structuredClone(annotations),
  ];
  return true;
}

function emitStepTextAndCitations(
  step: JsonObject,
  delta: string,
  itemId: string,
  base: EventBase,
  events: NormalizedEvent[],
): void {
  if (delta) {
    events.push(
      step.type === "thought"
        ? { ...base, kind: "reasoning", itemId, delta, expandable: true }
        : { ...base, kind: "assistant_text", itemId, phase: "unknown", delta },
    );
  }
  if (step.type === "model_output") {
    events.push({
      ...base,
      kind: "citations",
      itemId,
      citations: collectCitations(step.content),
    });
  }
}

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

  /** Apply a trusted journal event directly without re-running stream validation. */
  applyAcceptedRecord(
    record: ResponseEventRecord,
    resolveInputCount: () => number = () => this.submittedInput.length,
  ): void {
    const { event } = record;
    if (record.providerEventId) this.#seenEventIds.add(record.providerEventId);
    this.#responseId = record.responseId ?? this.#responseId;
    this.#status = record.status;
    this.#diagnostic = record.diagnostic ?? this.#diagnostic;
    const interaction = isJsonObject(event.interaction)
      ? event.interaction
      : undefined;
    if (interaction) this.#response = interaction;
    this.#usage =
      (isJsonObject(interaction?.usage) ? interaction.usage : undefined) ??
      (isJsonObject(event.usage) ? event.usage : undefined) ??
      this.#usage;

    const index = event.index as number;
    if (event.event_type === "step.start") {
      this.#steps.set(index, structuredClone(event.step as JsonObject));
    } else if (event.event_type === "step.stop") {
      this.#stopped.add(index);
    } else if (event.event_type === "step.delta") {
      const step = this.#steps.get(index);
      if (step) this.#applyTrustedDelta(step, index, event.delta as JsonObject);
    } else if (
      event.event_type === "interaction.completed" ||
      interaction?.status === "requires_action" ||
      event.status === "requires_action"
    ) {
      if (!record.reducedItems && Array.isArray(interaction?.steps)) {
        const rawSteps = interaction.steps as JsonObject[];
        const output =
          rawSteps[0]?.type === "user_input"
            ? snapshotOutput(rawSteps, resolveInputCount())
            : rawSteps;
        this.#replaceSnapshotSteps(output);
      }
      this.#requiresAction =
        interaction?.status === "requires_action" ||
        event.status === "requires_action";
      this.#terminal = !this.#requiresAction;
    }

    if (record.reducedItems) {
      this.#steps.clear();
      record.reducedItems.forEach((step, idx) =>
        this.#steps.set(idx, structuredClone(step)),
      );
    }
  }

  #applyTrustedDelta(step: JsonObject, index: number, delta: JsonObject): void {
    switch (delta.type) {
      case "text":
        appendTextPart(step, delta.text as string);
        return;
      case "thought_summary":
        appendThoughtSummary(step, delta.content as JsonObject);
        return;
      case "thought_signature":
        step.signature = delta.signature!;
        return;
      case "arguments_delta":
        this.#argumentFragments.set(
          index,
          (this.#argumentFragments.get(index) ?? "") +
            String(delta.arguments ?? ""),
        );
        return;
      case "text_annotation_delta":
        appendStepAnnotations(step, delta.annotations as JsonValue[]);
        return;
      default:
        applyToolFields(step, delta, () => this.#ambiguousSteps.add(index));
    }
  }

  #replaceSnapshotSteps(outputSteps: JsonObject[]): void {
    const previous = new Map(this.#steps);
    this.#steps.clear();
    this.#stopped.clear();
    this.#ambiguousSteps.clear();
    outputSteps.forEach((step, index) => {
      this.#steps.set(index, { ...previous.get(index), ...structuredClone(step) });
      this.#stopped.add(index);
    });
    if (this.#status !== "completed") {
      for (const [index, step] of previous) {
        if (!this.#steps.has(index)) this.#steps.set(index, step);
      }
    }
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
    if (!isTerminalStatus(status) && !requiresAction) {
      throw new GeminiProtocolError(
        "Gemini completed event did not contain a terminal status",
      );
    }

    const events: NormalizedEvent[] = [];
    if (Array.isArray(interaction?.steps)) {
      this.#reconcileTerminalSteps(interaction.steps, status, base, events);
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
    events.push(
      requiresAction
        ? { ...base, kind: "lifecycle", status: "in_progress" }
        : {
            ...base,
            kind: "terminal",
            status: status as TerminalStatus,
            ...(this.#usage ? { usage: this.#usage } : {}),
          },
    );
    return events;
  }

  #reconcileTerminalSteps(
    steps: JsonValue[],
    status: RunStatus,
    base: EventBase,
    events: NormalizedEvent[],
  ): void {
    const echoedInput =
      isJsonObject(steps[0]) && steps[0].type === "user_input";
    if (
      echoedInput &&
      (this.submittedInput.length === 0 ||
        !this.submittedInput.every((item, index) =>
          isDeepStrictEqual(item, steps[index]),
        ))
    ) {
      throw new GeminiProtocolError(
        "Gemini retrieved input history does not match the submitted request",
      );
    }

    const output = echoedInput ? steps.slice(this.submittedInput.length) : steps;
    const complete: JsonObject[] = output.map((step, index) => {
      if (!isJsonObject(step) || !NATIVE_STEP_TYPES.has(String(step.type))) {
        throw new GeminiProtocolError("Unsupported Gemini terminal native step");
      }
      if (
        step.type === "function_call" &&
        (typeof step.id !== "string" ||
          !step.id ||
          typeof step.name !== "string" ||
          !isJsonObject(step.arguments))
      ) {
        throw new GeminiProtocolError("Incomplete Gemini terminal function call");
      }
      // Omitted optional fields do not revoke state already received,
      // especially opaque signatures. Explicit terminal fields win.
      return {
        ...structuredClone(this.#steps.get(index) ?? {}),
        ...structuredClone(step),
      };
    });

    for (const [index, streamed] of this.#steps) {
      let native = complete[index];
      // Failed/cancelled tasks may return no output, or only a truncated
      // snapshot. Keep already accepted partial steps for display; they
      // are never used as successful next-turn history.
      if (!native && status !== "completed") {
        native = structuredClone(streamed);
        complete[index] = native;
      }
      if (
        !native ||
        native.type !== streamed.type ||
        (streamed.id !== undefined && native.id !== streamed.id) ||
        (streamed.call_id !== undefined && native.call_id !== streamed.call_id)
      ) {
        throw new GeminiProtocolError(
          "Gemini terminal step identity disagrees with the stream",
        );
      }
    }

    for (const [index, native] of complete.entries()) {
      const streamed = this.#steps.get(index);
      const itemId = `${this.streamId}:step:${this.outputOffset + index}`;
      if (native.type === "model_output" || native.type === "thought") {
        const field = native.type === "thought" ? "summary" : "content";
        const before = stepText(streamed?.[field]);
        const after = stepText(native[field]);
        if (status === "completed" && !after.startsWith(before)) {
          throw new GeminiProtocolError(
            "Gemini terminal text disagrees with streamed text",
          );
        }
        const suffix = after.startsWith(before) ? after.slice(before.length) : "";
        emitStepTextAndCitations(native, suffix, itemId, base, events);
      }
      if (TOOL_STEP_TYPES.has(String(native.type))) {
        events.push(
          this.#buildToolEvent(
            native,
            itemId,
            native.is_error ? "failed" : "completed",
            base,
            complete,
          ),
        );
      }
    }

    // The terminal native snapshot is authoritative, including segmentation,
    // signatures, annotations and fields not included in streamed deltas.
    this.#steps.clear();
    this.#stopped.clear();
    this.#ambiguousSteps.clear();
    complete.forEach((step, index) => {
      this.#steps.set(index, step);
      this.#stopped.add(index);
    });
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
      this.#acceptStepDelta(step, index, event.delta, itemId, base, events);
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
      events.push(this.#buildToolEvent(step, itemId, status, base));
    }

    const metadata = isJsonObject(event.metadata) ? event.metadata : undefined;
    this.#usage =
      (isJsonObject(metadata?.total_usage) ? metadata.total_usage : undefined) ??
      (isJsonObject(event.usage) ? event.usage : undefined) ??
      this.#usage;

    return events;
  }

  #acceptStepDelta(
    step: JsonObject,
    index: number,
    rawDelta: JsonValue | undefined,
    itemId: string,
    base: EventBase,
    events: NormalizedEvent[],
  ): void {
    if (!isJsonObject(rawDelta)) {
      throw new GeminiProtocolError("Gemini step delta has no payload");
    }
    if (
      rawDelta.type === "text" &&
      step.type === "model_output" &&
      typeof rawDelta.text === "string"
    ) {
      appendTextPart(step, rawDelta.text);
      events.push({
        ...base,
        kind: "assistant_text",
        itemId,
        phase: "unknown",
        delta: rawDelta.text,
      });
    } else if (
      rawDelta.type === "arguments_delta" &&
      step.type === "function_call" &&
      typeof rawDelta.arguments === "string"
    ) {
      this.#argumentFragments.set(
        index,
        (this.#argumentFragments.get(index) ?? "") + rawDelta.arguments,
      );
    } else if (
      rawDelta.type === "thought_summary" &&
      step.type === "thought"
    ) {
      const content = rawDelta.content;
      if (
        !isJsonObject(content) ||
        content.type !== "text" ||
        typeof content.text !== "string"
      ) {
        throw new GeminiProtocolError(
          "Unsupported Gemini thought summary content",
        );
      }
      appendThoughtSummary(step, content);
      events.push({
        ...base,
        kind: "reasoning",
        itemId,
        delta: content.text,
        expandable: true,
      });
    } else if (
      rawDelta.type === "thought_signature" &&
      step.type === "thought" &&
      typeof rawDelta.signature === "string"
    ) {
      step.signature = rawDelta.signature;
    } else if (
      rawDelta.type === "text_annotation_delta" &&
      step.type === "model_output" &&
      Array.isArray(rawDelta.annotations)
    ) {
      for (const annotation of rawDelta.annotations) {
        if (!isJsonObject(annotation)) {
          throw new GeminiProtocolError("Invalid Gemini annotation");
        }
      }
      if (!appendStepAnnotations(step, rawDelta.annotations)) {
        throw new GeminiProtocolError("Gemini annotations have no text content");
      }
      for (const annotation of rawDelta.annotations) {
        const citation = citationFromAnnotation(annotation);
        if (citation) {
          events.push({
            ...base,
            kind: "annotation",
            itemId,
            annotation: { type: "url_citation", ...citation },
          });
        }
      }
    } else if (
      rawDelta.type === step.type &&
      TOOL_STEP_TYPES.has(String(step.type))
    ) {
      applyToolFields(step, rawDelta, () => this.#ambiguousSteps.add(index));
    } else {
      throw new GeminiProtocolError(
        "Unsupported Gemini native delta type; history cannot be safely replayed",
      );
    }
  }

  #buildToolEvent(
    step: JsonObject,
    itemId: string,
    status: ToolStatus,
    base: EventBase,
    lookupSteps: Iterable<JsonObject> = this.#steps.values(),
  ): NormalizedEvent {
    const stepType = String(step.type);
    const rawId =
      typeof step.id === "string" && step.id
        ? step.id
        : typeof step.call_id === "string" && step.call_id
          ? step.call_id
          : undefined;
    const callId = rawId
      ? `${this.streamId}:call:${this.outputOffset}:${rawId}`
      : itemId;

    let callStep: JsonObject | undefined;
    if (
      stepType.endsWith("_result") &&
      typeof step.call_id === "string" &&
      step.call_id
    ) {
      for (const candidate of lookupSteps) {
        if (candidate.id === step.call_id) {
          callStep = candidate;
          break;
        }
      }
    }

    const name =
      typeof step.name === "string"
        ? step.name
        : typeof callStep?.name === "string"
          ? callStep.name
          : undefined;
    const args = isJsonObject(step.arguments)
      ? step.arguments
      : isJsonObject(callStep?.arguments)
        ? callStep.arguments
        : undefined;
    const phase =
      status === "failed"
        ? "failed"
        : stepType === "function_call"
          ? "active"
          : status === "completed"
            ? "done"
            : "active";
    const desc: ToolDisplayDescription = describeToolCall({
      toolType: stepType,
      ...(name ? { name } : {}),
      ...(args ? { arguments: args } : {}),
      phase,
      ...(isJsonObject(step.result) ? { result: step.result } : {}),
    });

    return {
      ...base,
      kind: "tool",
      itemId,
      callId,
      toolType: stepType,
      status,
      icon: desc.icon,
      title: desc.title,
      ...(desc.detail ? { detail: desc.detail } : {}),
      ...(desc.errorText ? { errorText: desc.errorText } : {}),
    };
  }
}

export interface ReplayedGeminiTurn {
  assembler: GeminiAssembler;
  continuation: InteractionInputRecord | undefined;
  cursor: string | undefined;
  prefix: NativeItem[];
  toolResults: Map<string, NativeItem>;
}

/** Single-pass trusted replay of a turn's journal records without stream validation. */
export function replayTurnJournal(
  turn: ResolvedTurn,
  records: JournalRecord[],
  submittedInput?: NativeItem[],
): ReplayedGeminiTurn {
  const { turnId } = turn.input;
  let continuation: InteractionInputRecord | undefined;
  let start = 0;
  for (let i = records.length - 1; i >= 0; i -= 1) {
    const record = records[i]!;
    if (record.kind === "interaction.input" && record.turnId === turnId) {
      continuation = record;
      start = i + 1;
      break;
    }
  }

  const interactionIndex = continuation ? continuation.interactionIndex : 0;
  const outputOffset = continuation ? continuation.outputOffset : 0;
  const prefix = continuation
    ? continuation.items.slice(continuation.items.length - outputOffset)
    : [];
  const input = continuation ? continuation.items : (submittedInput ?? []);
  let cachedInputCount =
    continuation || submittedInput ? input.length : undefined;
  const resolveInputCount = () =>
    (cachedInputCount ??=
      buildNativeHistory(records, turn.parentTurnId).length +
      turn.input.items.length);

  const assembler = new GeminiAssembler(turnId, input, outputOffset);
  const toolResults = new Map<string, NativeItem>();
  let cursor: string | undefined;

  for (let i = start; i < records.length; i += 1) {
    const record = records[i]!;
    if (
      record.kind === "tool.result" &&
      record.turnId === turnId &&
      record.interactionIndex === interactionIndex
    ) {
      toolResults.set(record.callId, record.item);
    } else if (
      record.kind === "response.event" &&
      record.turnId === turnId &&
      !record.rejected
    ) {
      if (record.providerEventId !== undefined) cursor = record.providerEventId;
      assembler.applyAcceptedRecord(record, resolveInputCount);
    }
  }

  return { assembler, continuation, cursor, prefix, toolResults };
}

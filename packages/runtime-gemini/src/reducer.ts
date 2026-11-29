import { isDeepStrictEqual } from "node:util";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import {
  citationFromAnnotation,
  collectCitations,
  extractToolActivityDescriptor,
  isJsonObject,
  isTerminalStatus,
  normalizeTokenUsage,
  type JsonObject,
  type JsonValue,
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

export { GeminiProtocolError } from "./errors.js";

interface EventBase {
  eventIndex: number;
  responseId?: string;
  sourceType: string;
}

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
  if (value === "queued" || value === "in_progress") return value;
  if (isTerminalStatus(value)) return value;
  throw new GeminiProtocolError("Unknown Gemini interaction status");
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
      onAmbiguous();
    }
    target[key] = structuredClone(value);
  }
}

function appendTextPart(step: JsonObject, text: string): void {
  const parts = (step.content ??= []) as JsonValue[];
  const last = parts.at(-1);
  if (
    isJsonObject(last) &&
    last.type === "text" &&
    typeof last.text === "string"
  ) {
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

const JsonObjectSchema = Schema.Unknown.pipe(Schema.refine(isJsonObject));
const GeminiCheckpointSchema = Schema.Struct({
  responseId: Schema.optional(Schema.String),
  status: Schema.optional(Schema.String),
  terminal: Schema.optional(Schema.Boolean),
  requiresAction: Schema.optional(Schema.Boolean),
  usage: Schema.optional(JsonObjectSchema),
  response: Schema.optional(JsonObjectSchema),
  diagnostic: Schema.optional(JsonObjectSchema),
  steps: Schema.optional(
    Schema.Array(Schema.Tuple([Schema.Number, JsonObjectSchema])),
  ),
  stopped: Schema.optional(Schema.Array(Schema.Number)),
  ambiguousSteps: Schema.optional(Schema.Array(Schema.Number)),
  argumentFragments: Schema.optional(
    Schema.Array(Schema.Tuple([Schema.Number, Schema.String])),
  ),
  seenEventIds: Schema.optional(Schema.Array(Schema.String)),
});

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
    const assembler = new GeminiAssembler(streamId, submittedInput, outputOffset);
    if (!checkpoint) return assembler;
    const decoded = Schema.decodeUnknownOption(GeminiCheckpointSchema)(checkpoint);
    if (Option.isNone(decoded)) return assembler;
    const cp = decoded.value;
    assembler.#responseId = cp.responseId;
    if (cp.status !== undefined) assembler.#status = cp.status as RunStatus;
    assembler.#terminal = cp.terminal === true;
    assembler.#requiresAction = cp.requiresAction === true;
    if (cp.usage) assembler.#usage = structuredClone(cp.usage);
    if (cp.response) assembler.#response = structuredClone(cp.response);
    if (cp.diagnostic) assembler.#diagnostic = structuredClone(cp.diagnostic);
    for (const [idx, step] of cp.steps ?? []) {
      assembler.#steps.set(idx, structuredClone(step));
    }
    for (const idx of cp.stopped ?? []) assembler.#stopped.add(idx);
    for (const idx of cp.ambiguousSteps ?? []) assembler.#ambiguousSteps.add(idx);
    for (const [idx, frag] of cp.argumentFragments ?? []) {
      assembler.#argumentFragments.set(idx, frag);
    }
    for (const id of cp.seenEventIds ?? []) assembler.#seenEventIds.add(id);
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

  #buildToolEvent(
    step: JsonObject,
    itemId: string,
    status: ToolStatus,
    base: EventBase,
    lookupSteps: Iterable<JsonObject>,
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
    const descriptor = extractToolActivityDescriptor({
      toolType: stepType,
      ...(name ? { name } : {}),
      ...(args ? { arguments: args } : {}),
      result: step.result,
    });

    return {
      ...base,
      kind: "tool",
      itemId,
      callId,
      toolType: stepType,
      ...(name ? { name } : {}),
      status,
      descriptor,
    };
  }

  #applyStepDeltaPayload(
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

  #reconcileTerminalSteps(
    incomingSteps: JsonValue[],
    status: RunStatus,
    base: EventBase,
    events: NormalizedEvent[],
  ): void {
    const echoedInput =
      isJsonObject(incomingSteps[0]) && incomingSteps[0].type === "user_input";
    if (
      echoedInput &&
      (this.submittedInput.length === 0 ||
        !this.submittedInput.every((item, index) =>
          isDeepStrictEqual(item, incomingSteps[index]),
        ))
    ) {
      throw new GeminiProtocolError(
        "Gemini retrieved input history does not match the submitted request",
      );
    }

    const output = echoedInput
      ? incomingSteps.slice(this.submittedInput.length)
      : incomingSteps;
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
        throw new GeminiProtocolError(
          "Incomplete Gemini terminal function call",
        );
      }
      return {
        ...structuredClone(this.#steps.get(index) ?? {}),
        ...structuredClone(step),
      };
    });

    for (const [index, streamed] of this.#steps) {
      let native = complete[index];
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
        const suffix = after.startsWith(before)
          ? after.slice(before.length)
          : "";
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

    this.#steps.clear();
    this.#stopped.clear();
    this.#ambiguousSteps.clear();
    complete.forEach((step, index) => {
      this.#steps.set(index, step);
      this.#stopped.add(index);
    });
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

    if (
      type !== "interaction.completed" &&
      nativeStatus !== "requires_action"
    ) {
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
      this.#applyStepDeltaPayload(
        step,
        index,
        event.delta,
        itemId,
        base,
        events,
      );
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
        this.#buildToolEvent(
          step,
          itemId,
          status,
          base,
          this.#steps.values(),
        ),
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

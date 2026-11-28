import { isDeepStrictEqual } from "node:util";
import {
  citationFromAnnotation,
  collectCitations,
  extractToolActivityDescriptor,
  isJsonObject,
  isTerminalStatus,
  type JsonObject,
  type JsonValue,
  type NativeItem,
  type NormalizedEvent,
  type RunStatus,
  type ToolStatus,
} from "@mas-chat/protocol";
import { GeminiProtocolError } from "./errors.js";

export interface EventBase {
  eventIndex: number;
  responseId?: string;
  sourceType: string;
}

export const TOOL_STEP_TYPES = new Set([
  "google_search_call",
  "google_search_result",
  "code_execution_call",
  "code_execution_result",
  "url_context_call",
  "url_context_result",
  "function_call",
  "function_result",
]);

export const NATIVE_STEP_TYPES = new Set([
  "thought",
  "model_output",
  ...TOOL_STEP_TYPES,
]);

export const SEMANTIC_EVENT_TYPES = new Set([
  "interaction.created",
  "interaction.status_update",
  "interaction.completed",
  "step.start",
  "step.delta",
  "step.stop",
  "error",
]);

export const LIFECYCLE_EVENT_TYPES = new Set([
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

export function parseInteractionStatus(
  value: unknown,
): Exclude<RunStatus, "idle"> {
  if (value === "budget_exceeded") return "incomplete";
  if (value === "requires_action") return "in_progress";
  if (value === "queued" || value === "in_progress") return value;
  if (isTerminalStatus(value)) return value;
  throw new GeminiProtocolError("Unknown Gemini interaction status");
}

// Text deltas append text. Native tool fields and opaque signatures replace fields.
export function applyToolFields(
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

export function emitStepTextAndCitations(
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

export function buildGeminiToolEvent(options: {
  base: EventBase;
  itemId: string;
  lookupSteps: Iterable<JsonObject>;
  outputOffset: number;
  status: ToolStatus;
  step: JsonObject;
  streamId: string;
}): NormalizedEvent {
  const { base, itemId, lookupSteps, outputOffset, status, step, streamId } =
    options;
  const stepType = String(step.type);
  const rawId =
    typeof step.id === "string" && step.id
      ? step.id
      : typeof step.call_id === "string" && step.call_id
        ? step.call_id
        : undefined;
  const callId = rawId ? `${streamId}:call:${outputOffset}:${rawId}` : itemId;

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

export function applyStepDeltaPayload(options: {
  ambiguousSteps: Set<number>;
  argumentFragments: Map<number, string>;
  base: EventBase;
  events: NormalizedEvent[];
  index: number;
  itemId: string;
  rawDelta: JsonValue | undefined;
  step: JsonObject;
}): void {
  const {
    ambiguousSteps,
    argumentFragments,
    base,
    events,
    index,
    itemId,
    rawDelta,
    step,
  } = options;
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
    argumentFragments.set(
      index,
      (argumentFragments.get(index) ?? "") + rawDelta.arguments,
    );
  } else if (rawDelta.type === "thought_summary" && step.type === "thought") {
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
    applyToolFields(step, rawDelta, () => ambiguousSteps.add(index));
  } else {
    throw new GeminiProtocolError(
      "Unsupported Gemini native delta type; history cannot be safely replayed",
    );
  }
}

export function reconcileTerminalSteps(options: {
  ambiguousSteps: Set<number>;
  base: EventBase;
  events: NormalizedEvent[];
  incomingSteps: JsonValue[];
  outputOffset: number;
  status: RunStatus;
  steps: Map<number, JsonObject>;
  stopped: Set<number>;
  streamId: string;
  submittedInput: readonly NativeItem[];
}): void {
  const {
    ambiguousSteps,
    base,
    events,
    incomingSteps,
    outputOffset,
    status,
    steps,
    stopped,
    streamId,
    submittedInput,
  } = options;
  const echoedInput =
    isJsonObject(incomingSteps[0]) && incomingSteps[0].type === "user_input";
  if (
    echoedInput &&
    (submittedInput.length === 0 ||
      !submittedInput.every((item, index) =>
        isDeepStrictEqual(item, incomingSteps[index]),
      ))
  ) {
    throw new GeminiProtocolError(
      "Gemini retrieved input history does not match the submitted request",
    );
  }

  const output = echoedInput
    ? incomingSteps.slice(submittedInput.length)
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
      throw new GeminiProtocolError("Incomplete Gemini terminal function call");
    }
    return {
      ...structuredClone(steps.get(index) ?? {}),
      ...structuredClone(step),
    };
  });

  for (const [index, streamed] of steps) {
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
    const streamed = steps.get(index);
    const itemId = `${streamId}:step:${outputOffset + index}`;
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
        buildGeminiToolEvent({
          step: native,
          itemId,
          status: native.is_error ? "failed" : "completed",
          base,
          lookupSteps: complete,
          streamId,
          outputOffset,
        }),
      );
    }
  }

  steps.clear();
  stopped.clear();
  ambiguousSteps.clear();
  complete.forEach((step, index) => {
    steps.set(index, step);
    stopped.add(index);
  });
}

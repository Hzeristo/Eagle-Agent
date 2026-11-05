import { collectCitations, citationFromAnnotation, buildNativeHistory, resolveTurns } from "@mas-chat/protocol";
import { isDeepStrictEqual } from "node:util";
import { GeminiProtocolError, GeminiProviderError } from "./errors.js";
import { geminiTaskFailure } from "./errors.js";
export { GeminiProtocolError } from "./errors.js";
import type {
  JsonObject,
  JsonValue,
  JournalRecord,
  NativeItem,
  NormalizedEvent,
  RunStatus,
  TerminalStatus,
} from "@mas-chat/protocol";

export function object(value: unknown): JsonObject | undefined {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as JsonObject)
    : undefined;
}

function textContent(value: unknown): string {
  return Array.isArray(value)
    ? value
        .map((part) =>
          object(part)?.type === "text" ? (object(part)?.text ?? "") : "",
        )
        .join("")
    : "";
}

function status(value: unknown): Exclude<RunStatus, "idle"> {
  if (value === "budget_exceeded") return "incomplete";
  if (value === "requires_action") return "in_progress";
  if (
    [
      "queued",
      "in_progress",
      "completed",
      "failed",
      "incomplete",
      "cancelled",
    ].includes(String(value))
  )
    return value as Exclude<RunStatus, "idle">;
  throw new GeminiProtocolError("Unknown Gemini interaction status");
}

export function isTerminal(value: RunStatus): value is TerminalStatus {
  return ["completed", "failed", "incomplete", "cancelled"].includes(value);
}

const TOOL_STEP_TYPES = new Set([
  "google_search_call", "google_search_result",
  "code_execution_call", "code_execution_result",
  "url_context_call", "url_context_result",
  "function_call", "function_result",
]);
const NATIVE_STEP_TYPES = new Set(["thought", "model_output", ...TOOL_STEP_TYPES]);

/** The wire may echo input despite include_input:false. Used only after acceptance. */
export function snapshotOutput(steps: JsonObject[], inputCount: number): JsonObject[] {
  return steps[0]?.type === "user_input" ? steps.slice(inputCount) : steps;
}

// Text deltas append text. Native tool fields and opaque signatures replace fields.
function applyToolFields(
  target: JsonObject,
  delta: JsonObject,
  ambiguous: () => void,
): void {
  for (const [key, value] of Object.entries(delta)) {
    if (key === "type") continue;
    const previous = target[key];
    if (object(previous) && object(value)) {
      applyToolFields(previous as JsonObject, value as JsonObject, ambiguous);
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
      ambiguous();
    }
    target[key] = structuredClone(value);
  }
}

function appendText(
  step: JsonObject,
  field: "content" | "summary",
  text: string,
  content: JsonObject = { type: "text", text },
): void {
  const parts = (step[field] ??= []) as JsonValue[];
  const last = object(parts.at(-1));
  if (last?.type === "text" && typeof last.text === "string") {
    last.text += text;
    for (const [key, value] of Object.entries(content)) {
      if (key === "text" || key === "type") continue;
      if (key === "annotations" && Array.isArray(value))
        last.annotations = [
          ...(Array.isArray(last.annotations) ? last.annotations : []),
          ...structuredClone(value),
        ];
      else if (last[key] === undefined) last[key] = structuredClone(value);
      else
        throw new GeminiProtocolError(
          "Cannot safely merge Gemini text metadata",
        );
    }
  } else parts.push(structuredClone(content));
}

/** A fresh assembler belongs to exactly one interaction, across read connections. */
export class GeminiAssembler {
  readonly steps = new Map<number, JsonObject>();
  readonly stopped = new Set<number>();
  readonly seenEventIds = new Set<string>();
  readonly ambiguousSteps = new Set<number>();
  responseId: string | undefined;
  status: RunStatus = "queued";
  terminal = false;
  boundary = false;
  requiresAction = false;
  readonly argumentFragments = new Map<number, string>();
  usage: JsonObject | undefined;
  response: JsonObject | undefined;
  diagnostic: JsonObject | undefined;

  readonly #submittedInput: NativeItem[];
  constructor(readonly streamId = "gemini-stream", submittedInput: NativeItem[] = [], readonly outputOffset = 0) {
    this.#submittedInput = submittedInput;
  }
  get submittedInput(): NativeItem[] { return this.#submittedInput; }

  /** Trusted journal replay only: never send accepted events through accept again. */
  static restore(turnId: string, records: JournalRecord[]): GeminiAssembler {
    const turn = resolveTurns(records).find((turn) => turn.input.turnId === turnId)!;
    const continuation = records.findLast((record) => record.kind === "interaction.input" && record.turnId === turnId);
    const state = new GeminiAssembler(turnId, continuation?.kind === "interaction.input" ? continuation.items : [
      ...buildNativeHistory(records, turn.parentTurnId), ...turn.input.items,
    ], continuation?.kind === "interaction.input" ? continuation.outputOffset : 0);
    for (const record of records.slice(continuation ? records.indexOf(continuation) + 1 : 0)) {
      if (record.kind !== "response.event" || record.turnId !== turnId || record.rejected) continue;
      const event = record.event;
      if (record.providerEventId) state.seenEventIds.add(record.providerEventId);
      state.responseId = record.responseId ?? state.responseId;
      state.status = record.status;
      state.diagnostic = record.diagnostic ?? state.diagnostic;
      const interaction = event.interaction as JsonObject | undefined;
      if (interaction) state.response = interaction;
      state.usage = (interaction?.usage ?? event.usage ?? state.usage) as JsonObject | undefined;
      const index = event.index as number;
      if (event.event_type === "step.start") {
        state.steps.set(index, structuredClone(event.step as JsonObject));
      } else if (event.event_type === "step.stop") {
        state.stopped.add(index);
      } else if (event.event_type === "step.delta") {
        const step = state.steps.get(index)!;
        const delta = event.delta as JsonObject;
        if (delta.type === "text") {
          const parts = (step.content ??= []) as JsonObject[];
          const last = parts.at(-1);
          if (last?.type === "text") last.text = String(last.text) + String(delta.text);
          else parts.push({ type: "text", text: delta.text! });
        } else if (delta.type === "thought_summary") {
          ((step.summary ??= []) as JsonValue[]).push(structuredClone(delta.content!));
        } else if (delta.type === "thought_signature") {
          step.signature = delta.signature!;
        } else if (delta.type === "arguments_delta") {
          state.argumentFragments.set(index, (state.argumentFragments.get(index) ?? "") + String(delta.arguments ?? ""));
        } else if (delta.type === "text_annotation_delta") {
          const part = (step.content as JsonObject[]).at(-1)!;
          part.annotations = [...(part.annotations as JsonValue[] ?? []), ...delta.annotations as JsonValue[]];
        } else {
          applyToolFields(step, delta, () => state.ambiguousSteps.add(index));
        }
      } else if (event.event_type === "interaction.completed" || interaction?.status === "requires_action" || event.status === "requires_action") {
        if (interaction?.steps) {
          const previous = new Map(state.steps);
          state.steps.clear();
          state.stopped.clear();
          state.ambiguousSteps.clear();
          snapshotOutput(interaction.steps as JsonObject[], state.#submittedInput.length).forEach((step, index) => {
            state.steps.set(index, { ...previous.get(index), ...structuredClone(step) });
            state.stopped.add(index);
          });
        }
        state.requiresAction = interaction?.status === "requires_action" || event.status === "requires_action";
        state.boundary = true;
        state.terminal = !state.requiresAction;
      }
      if (record.reducedItems) {
        state.steps.clear();
        record.reducedItems.forEach((step, index) => state.steps.set(index, structuredClone(step)));
      }
    }
    return state;
  }

  output(): JsonObject[] {
    return [...this.steps].sort(([a], [b]) => a - b).map(([, value]) => value);
  }

  accept(
    event: JsonObject,
    eventIndex: number,
  ): { duplicate: boolean; events: NormalizedEvent[] } {
    const eventId =
      typeof event.event_id === "string" ? event.event_id : undefined;
    if (eventId && this.seenEventIds.has(eventId))
      return { duplicate: true, events: [] };
    const type = String(event.event_type ?? "unknown");
    const semantic = [
      "interaction.created",
      "interaction.status_update",
      "interaction.completed",
      "step.start",
      "step.delta",
      "step.stop",
      "error",
    ].includes(type);
    if (
      !semantic &&
      (!/^(?:step|interaction)\./.test(type) ||
        /\.(?:metadata|heartbeat)$/.test(type))
    ) {
      if (eventId) this.seenEventIds.add(eventId);
      return { duplicate: false, events: [] };
    }
    if (!semantic)
      throw new GeminiProtocolError("Unsupported Gemini semantic event type");
    if (type === "error") throw new GeminiProviderError(event.error ?? event);
    if (this.terminal)
      throw new GeminiProtocolError(
        "Gemini event arrived after terminal status",
      );
    const interaction = object(event.interaction);
    const incomingId =
      typeof interaction?.id === "string"
        ? interaction.id
        : typeof event.interaction_id === "string"
          ? event.interaction_id
          : undefined;
    if (incomingId && this.responseId && incomingId !== this.responseId)
      throw new GeminiProtocolError(
        "Gemini interaction ID changed during stream",
      );
    this.responseId ??= incomingId;
    const base = {
      provider: "gemini" as const,
      ...(this.responseId ? { responseId: this.responseId } : {}),
      eventIndex,
      sequenceNumber: eventIndex,
      sourceType: String(event.event_type ?? "unknown"),
    };
    const events: NormalizedEvent[] = [];
    const lifecycle = [
      "interaction.created",
      "interaction.status_update",
      "interaction.completed",
    ].includes(String(event.event_type));
    if (lifecycle) {
      const nativeStatus = interaction?.status ??
          event.status ??
          (type === "interaction.created" ? "queued" : undefined);
      this.status = status(nativeStatus);
      this.response = interaction
        ? structuredClone(interaction)
        : this.response;
      this.usage =
        object(interaction?.usage) ?? object(event.usage) ?? this.usage;
      if (event.event_type === "interaction.completed" || nativeStatus === "requires_action") {
        this.requiresAction = nativeStatus === "requires_action";
        if (!isTerminal(this.status) && !this.requiresAction)
          throw new GeminiProtocolError(
            "Gemini completed event did not contain a terminal status",
          );
        if (Array.isArray(interaction?.steps)) {
          const steps = interaction.steps;
          const echoedInput = object(steps[0])?.type === "user_input";
          if (echoedInput && (
            this.#submittedInput.length === 0 ||
            !this.#submittedInput.every((item, index) => isDeepStrictEqual(item, steps[index]))
          )) throw new GeminiProtocolError("Gemini retrieved input history does not match the submitted request");
          const output = echoedInput ? steps.slice(this.#submittedInput.length) : steps;
          const complete = output.map((step, index) => {
            const native = object(step);
            if (
              !native ||
              !NATIVE_STEP_TYPES.has(String(native.type))
            )
              throw new GeminiProtocolError(
                "Unsupported Gemini terminal native step",
              );
            if (native.type === "function_call" && (typeof native.id !== "string" || !native.id ||
              typeof native.name !== "string" || !object(native.arguments)))
              throw new GeminiProtocolError("Incomplete Gemini terminal function call");
            // Omitted optional fields do not revoke state already received,
            // especially opaque signatures. Explicit terminal fields win.
            return {
              ...structuredClone(this.steps.get(index) ?? {}),
              ...structuredClone(native),
            };
          });
          for (const [index, streamed] of this.steps) {
            let native = complete[index];
            // Failed/cancelled tasks may return no output, or only a truncated
            // snapshot. Keep already accepted partial steps for display; they
            // are never used as successful next-turn history.
            if (!native && this.status !== "completed") {
              native = structuredClone(streamed);
              complete[index] = native;
            }
            if (
              !native ||
              native.type !== streamed.type ||
              (streamed.id !== undefined && native.id !== streamed.id) ||
              (streamed.call_id !== undefined &&
                native.call_id !== streamed.call_id)
            ) {
              throw new GeminiProtocolError(
                "Gemini terminal step identity disagrees with the stream",
              );
            }
          }
          for (const [index, native] of complete.entries()) {
            const streamed = this.steps.get(index);
            if (native.type === "model_output" || native.type === "thought") {
              const field = native.type === "thought" ? "summary" : "content";
              const before = textContent(streamed?.[field]);
              const after = textContent(native[field]);
              if (this.status === "completed" && !after.startsWith(before)) {
                throw new GeminiProtocolError(
                  "Gemini terminal text disagrees with streamed text",
                );
              }
              const suffix = after.startsWith(before)
                ? after.slice(before.length)
                : "";
              if (suffix)
                events.push(
                  native.type === "thought"
                    ? {
                        ...base,
                        kind: "reasoning",
                        itemId: `${this.streamId}:step:${this.outputOffset + index}`,
                        outputIndex: this.outputOffset + index,
                        delta: suffix,
                      }
                    : {
                        ...base,
                        kind: "assistant_text",
                        itemId: `${this.streamId}:step:${this.outputOffset + index}`,
                        outputIndex: this.outputOffset + index,
                        phase: "unknown",
                        delta: suffix,
                      },
                );
              if (native.type === "model_output")
                events.push({
                  ...base,
                  kind: "citations",
                  itemId: `${this.streamId}:step:${this.outputOffset + index}`,
                  outputIndex: this.outputOffset + index,
                  citations: collectCitations(native.content),
                });
            }
            if (TOOL_STEP_TYPES.has(String(native.type))) {
              events.push({
                ...base,
                kind: "tool",
                itemId: `${this.streamId}:step:${this.outputOffset + index}`,
                outputIndex: this.outputOffset + index,
                toolType: String(native.type),
                status: native.is_error ? "failed" : "completed",
              });
            }
          }
          // The terminal native snapshot is authoritative, including segmentation,
          // signatures, annotations and fields not included in streamed deltas.
          this.steps.clear();
          this.stopped.clear();
          this.ambiguousSteps.clear();
          complete.forEach((step, index) => {
            this.steps.set(index, structuredClone(step));
            this.stopped.add(index);
          });
        }
        if ((this.status === "completed" || this.requiresAction) && this.ambiguousSteps.size) {
          throw new GeminiProtocolError(
            "Ambiguous Gemini tool updates require a terminal native snapshot",
          );
        }
        if (
          (this.status === "completed" || this.requiresAction) &&
          [...this.steps.keys()].some((index) => !this.stopped.has(index))
        )
          throw new GeminiProtocolError(
            "Gemini completed before all steps stopped",
          );
        this.boundary = true;
        if (this.requiresAction) {
          const ids = this.output().filter((step) => step.type === "function_call").map((step) => step.id);
          if (ids.length !== new Set(ids).size) throw new GeminiProtocolError("Duplicate Gemini function call IDs");
        }
        this.terminal = !this.requiresAction;
        const diagnostic = this.response && geminiTaskFailure(this.response, this.responseId);
        this.diagnostic = diagnostic || undefined;
        if (diagnostic) events.push({ ...base, kind: "error", error: diagnostic });
        if (this.requiresAction) events.push({ ...base, kind: "lifecycle", status: "in_progress" });
        else events.push({
          ...base,
          kind: "terminal",
          status: this.status as TerminalStatus,
          ...(this.usage ? { usage: this.usage } : {}),
        });
      } else {
        events.push({
          ...base,
          kind: "lifecycle",
          status: this.status as Exclude<RunStatus, "idle">,
        });
      }
    } else if (
      ["step.start", "step.delta", "step.stop"].includes(
        String(event.event_type),
      )
    ) {
      const index = event.index;
      if (
        typeof index !== "number" ||
        !Number.isSafeInteger(index) ||
        index < 0
      )
        throw new GeminiProtocolError("Invalid Gemini step index");
      const itemId = `${this.streamId}:step:${this.outputOffset + index}`;
      const before = this.steps.get(index);
      if (event.event_type === "step.start") {
        if (before)
          throw new GeminiProtocolError(
            "Duplicate Gemini step start without event ID",
          );
        const step = object(event.step);
        if (
          !step ||
          !NATIVE_STEP_TYPES.has(String(step.type))
        )
          throw new GeminiProtocolError("Unsupported Gemini native step type");
        this.steps.set(index, structuredClone(step));
      } else if (!before || this.stopped.has(index)) {
        throw new GeminiProtocolError("Gemini delta/stop has no open step");
      }
      const step = this.steps.get(index)!;
      const delta = object(event.delta);
      if (event.event_type === "step.delta") {
        if (!delta)
          throw new GeminiProtocolError("Gemini step delta has no payload");
        if (
          delta.type === "text" &&
          step.type === "model_output" &&
          typeof delta.text === "string"
        ) {
          appendText(step, "content", delta.text);
          events.push({
            ...base,
            kind: "assistant_text",
            itemId,
            outputIndex: this.outputOffset + index,
            phase: "unknown",
            delta: delta.text,
          });
        } else if (
          delta.type === "arguments_delta" && step.type === "function_call" && typeof delta.arguments === "string"
        ) {
          this.argumentFragments.set(index, (this.argumentFragments.get(index) ?? "") + delta.arguments);
        } else if (
          delta.type === "thought_summary" &&
          step.type === "thought"
        ) {
          const content = object(delta.content);
          if (
            !content ||
            content.type !== "text" ||
            typeof content.text !== "string"
          )
            throw new GeminiProtocolError(
              "Unsupported Gemini thought summary content",
            );
          const summary = (step.summary ??= []) as JsonValue[];
          summary.push(structuredClone(content));
          events.push({
            ...base,
            kind: "reasoning",
            itemId,
            outputIndex: this.outputOffset + index,
            delta: content.text,
          });
        } else if (
          delta.type === "thought_signature" &&
          step.type === "thought" &&
          typeof delta.signature === "string"
        ) {
          step.signature = delta.signature;
        } else if (
          delta.type === "text_annotation_delta" &&
          step.type === "model_output" &&
          Array.isArray(delta.annotations)
        ) {
          const parts = step.content as JsonValue[] | undefined;
          const part = object(parts?.at(-1));
          if (!part || part.type !== "text")
            throw new GeminiProtocolError(
              "Gemini annotations have no text content",
            );
          part.annotations = [
            ...(Array.isArray(part.annotations) ? part.annotations : []),
            ...structuredClone(delta.annotations),
          ];
          for (const annotation of delta.annotations) {
            if (!object(annotation))
              throw new GeminiProtocolError("Invalid Gemini annotation");
            const citation = citationFromAnnotation(annotation);
            if (citation)
              events.push({
                ...base,
                kind: "annotation",
                itemId,
                outputIndex: this.outputOffset + index,
                annotation: { type: "url_citation", ...citation },
              });
          }
        } else if (
          delta.type === step.type &&
          TOOL_STEP_TYPES.has(String(step.type))
        ) {
          applyToolFields(step, delta, () => this.ambiguousSteps.add(index));
        } else
          throw new GeminiProtocolError(
            "Unsupported Gemini native delta type; history cannot be safely replayed",
          );
      }
      if (
        event.event_type === "step.start" &&
        (step.type === "thought" || step.type === "model_output")
      ) {
        const text = textContent(
          step.type === "thought" ? step.summary : step.content,
        );
        if (text)
          events.push(
            step.type === "thought"
              ? {
                  ...base,
                  kind: "reasoning",
                  itemId,
                  outputIndex: this.outputOffset + index,
                  delta: text,
                }
              : {
                  ...base,
                  kind: "assistant_text",
                  itemId,
                  outputIndex: this.outputOffset + index,
                  phase: "unknown",
                  delta: text,
                },
          );
      }
      if (event.event_type === "step.start" && step.type === "model_output") {
        events.push({
          ...base,
          kind: "citations",
          itemId,
          outputIndex: this.outputOffset + index,
          citations: collectCitations(step.content),
        });
      }
      if (event.event_type === "step.stop") {
        if (step.type === "function_call") {
          const fragments = this.argumentFragments.get(index);
          if (fragments !== undefined) {
            try { step.arguments = JSON.parse(fragments) as JsonObject; }
            catch { throw new GeminiProtocolError("Invalid Gemini function argument JSON"); }
          }
          if (typeof step.id !== "string" || !step.id || typeof step.name !== "string" || !object(step.arguments))
            throw new GeminiProtocolError("Incomplete Gemini function call");
        }
        this.stopped.add(index);
      }
      if (TOOL_STEP_TYPES.has(String(step.type)))
        events.push({
          ...base,
          kind: "tool",
          itemId,
          outputIndex: this.outputOffset + index,
          toolType: String(step.type),
          status: step.is_error
            ? "failed"
            : event.event_type === "step.stop"
              ? "completed"
              : "in_progress",
        });
      this.usage =
        object(object(event.metadata)?.total_usage) ??
        object(event.usage) ??
        this.usage;
    }
    // Unknown metadata stays in the raw journal and never reaches the UI.
    if (eventId) this.seenEventIds.add(eventId);
    return { duplicate: false, events };
  }
}

import {
  collectCitations,
  buildNativeHistory,
  type JournalRecord,
  type JsonObject,
  type NativeItem,
  type ResolvedTurn,
  type TurnTextProjection,
} from "@mas-chat/protocol";
import { snapshotOutput } from "./reducer.js";

type Message = TurnTextProjection["assistantMessages"][number];

function nativeText(value: unknown): string {
  return Array.isArray(value)
    ? (value as JsonObject[])
        .filter((part) => part.type === "text")
        .map((part) => part.text ?? "")
        .join("")
    : "";
}

function message(turnId: string, index: number, step: NativeItem): Message {
  return {
    id: `${turnId}:step:${index}`,
    phase: "unknown",
    text: nativeText(step.content),
    citations: collectCitations(step.content),
  };
}

/** Projects accepted journal events; never runs them through stream validation again. */
function partialMessages(turn: ResolvedTurn, records: JournalRecord[]): Message[] {
  const turnId = turn.input.turnId;
  const messages = new Map<number, Message>();
  let outputOffset = 0;
  let inputCount = buildNativeHistory(records, turn.parentTurnId).length + turn.input.items.length;
  for (const record of records) {
    if (record.kind === "interaction.input" && record.turnId === turnId) {
      outputOffset = record.outputOffset;
      inputCount = record.items.length;
      continue;
    }
    if (
      record.kind !== "response.event" ||
      record.turnId !== turnId ||
      record.rejected ||
      record.status === "failed"
    ) continue;
    const event = record.event;
    const index = outputOffset + (event.index as number);
    if (event.event_type === "step.start") {
      const step = event.step as NativeItem;
      if (step.type === "model_output")
        messages.set(index, message(turnId, index, step));
    } else if (event.event_type === "step.delta") {
      const current = messages.get(index);
      if (!current) continue; // Thought and tool steps do not create assistant messages.
      const delta = event.delta as JsonObject;
      if (delta.type === "text") current.text += delta.text as string;
      else if (delta.type === "text_annotation_delta")
        current.citations!.push(
          ...collectCitations([{ annotations: delta.annotations! }]),
        );
    } else if (event.event_type === "interaction.completed" || (record.reducedItems && String(event.event_type).startsWith("interaction."))) {
      const steps = record.reducedItems ?? (event.interaction as JsonObject | undefined)?.steps as
        | NativeItem[]
        | undefined;
      if (steps) {
        for (const index of messages.keys()) if (index >= outputOffset) messages.delete(index);
        (record.reducedItems ?? snapshotOutput(steps, inputCount)).forEach((step, index) => {
          if (step.type === "model_output") messages.set(outputOffset + index, message(turnId, outputOffset + index, step));
        });
      }
    }
  }
  return [...messages]
    .sort(([left], [right]) => left - right)
    .map(([, value]) => value);
}

export function projectGeminiTurn(
  turn: ResolvedTurn,
  records: JournalRecord[],
): TurnTextProjection {
  const messages = !turn.output || turn.output.response?.localStop === true
    ? partialMessages(turn, records)
    : turn.output.items.flatMap((step, index) =>
        step.type === "model_output"
          ? [message(turn.input.turnId, index, step)] : [],
      );
  return {
    userText: turn.input.items
      .filter((step) => step.type === "user_input")
      .map((step) => nativeText(step.content))
      .join("\n"),
    assistantMessages: messages.filter((item) => item.text !== ""),
  };
}

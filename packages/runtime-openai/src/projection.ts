import {
  collectCitations,
  isJsonObject,
  type AssistantMessagePhase,
  type JournalRecord,
  type NativeItem,
  type ResolvedTurn,
  type TurnTextProjection,
} from "@mas-chat/protocol";
import { createResponseProjection, replayResponseEvent } from "./reducer.js";

function stringValue(value: unknown): string | undefined {
  return typeof value === "string" ? value : undefined;
}

function textValue(value: unknown): string {
  if (typeof value === "string") return value;
  if (Array.isArray(value)) return value.map(textValue).join("");
  if (isJsonObject(value)) return stringValue(value.text) ?? "";
  return "";
}

function phaseValue(item: NativeItem): AssistantMessagePhase {
  const phase = stringValue(item.phase);
  return phase === "commentary" || phase === "final_answer" ? phase : "unknown";
}

function turnAssistantItems(
  turn: ResolvedTurn,
  records: JournalRecord[],
): TurnTextProjection["assistantMessages"] {
  if (turn.output !== undefined) {
    return turn.output.items.flatMap((item, index) => {
      if (item.type !== "message") return [];
      const text = textValue(item.content);
      return text === ""
        ? []
        : [
            {
              id:
                stringValue(item.id) ??
                `${turn.input.turnId}:assistant:${index}`,
              phase: phaseValue(item),
              text,
              citations: collectCitations(item.content),
            },
          ];
    });
  }

  let projection = createResponseProjection();
  for (const record of records) {
    if (
      record.kind === "response.event" &&
      record.turnId === turn.input.turnId
    ) {
      projection = replayResponseEvent(projection, record).state;
    }
  }
  return Object.values(projection.assistantMessages)
    .sort((left, right) => left.outputIndex - right.outputIndex)
    .filter((message) => message.text !== "")
    .map((message) => ({
      id: message.id,
      phase: message.phase,
      text: message.text,
      citations: collectCitations([{ annotations: message.annotations }]),
    }));
}

export function projectOpenAITurn(
  turn: ResolvedTurn,
  records: JournalRecord[],
): TurnTextProjection {
  return {
    userText: turn.input.items
      .filter((item) => stringValue(item.role) === "user")
      .map((item) => textValue(item.content))
      .join("\n"),
    assistantMessages: turnAssistantItems(turn, records),
  };
}

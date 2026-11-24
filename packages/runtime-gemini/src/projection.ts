import {
  collectCitations,
  type JournalRecord,
  type NativeItem,
  type ResolvedTurn,
  type TurnTextProjection,
} from "@mas-chat/protocol";
import { replayTurnJournal, stepText } from "./reducer.js";

type Message = TurnTextProjection["assistantMessages"][number];

function toMessage(turnId: string, index: number, step: NativeItem): Message {
  return {
    id: `${turnId}:step:${index}`,
    phase: "unknown",
    text: stepText(step.content),
    citations: collectCitations(step.content),
  };
}

export function projectGeminiTurn(
  turn: ResolvedTurn,
  records: JournalRecord[],
): TurnTextProjection {
  const { turnId } = turn.input;
  let entries: Array<readonly [number, NativeItem]>;
  if (!turn.output || turn.output.response?.localStop === true) {
    const { prefix, assembler } = replayTurnJournal(turn, records);
    entries = [
      ...prefix.map((step, index) => [index, step] as const),
      ...assembler.stepEntries(),
    ];
  } else {
    entries = turn.output.items.map((step, index) => [index, step] as const);
  }

  return {
    userText: turn.input.items
      .filter((step) => step.type === "user_input")
      .map((step) => stepText(step.content))
      .join("\n"),
    assistantMessages: entries.flatMap(([index, step]) => {
      if (step.type !== "model_output") return [];
      const message = toMessage(turnId, index, step);
      return message.text ? [message] : [];
    }),
  };
}

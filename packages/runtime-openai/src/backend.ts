import { collectCitations } from "@mas-chat/protocol";
import type {
  JournalRecord,
  NativeItem,
  ResolvedTurn,
  BackendStartOptions,
  RunBackend,
  TurnTextProjection,
  OpenAINativeItem,
  NormalizedEvent,
  RunSession,
} from "@mas-chat/protocol";
import type { ResponseInputItem } from "openai/resources/responses/responses";
import { RunController } from "./controller.js";
import { createResponseProjection, replayResponseEvent } from "./reducer.js";
type SessionMessageView = { phase: "commentary" | "final_answer" | "unknown" };
function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function stringValue(value: unknown): string | undefined {
  return typeof value === "string" ? value : undefined;
}

function textValue(value: unknown): string {
  if (typeof value === "string") {
    return value;
  }
  if (Array.isArray(value)) {
    return value.map(textValue).join("");
  }
  if (isObject(value)) {
    return stringValue(value.text) ?? "";
  }
  return "";
}

function itemText(item: OpenAINativeItem): string {
  return textValue(item.content);
}

function phaseValue(item: OpenAINativeItem): SessionMessageView["phase"] {
  const phase = stringValue(item.phase);
  return phase === "commentary" || phase === "final_answer" ? phase : "unknown";
}

function turnAssistantItems(
  turn: ResolvedTurn,
  records: JournalRecord[],
): Array<{
  id: string;
  phase: SessionMessageView["phase"];
  text: string;
  citations?: import("@mas-chat/protocol").SourceCitation[];
}> {
  if (turn.output !== undefined) {
    return turn.output.items.flatMap((item, index) => {
      if (item.type !== "message") {
        return [];
      }
      const text = itemText(item);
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

function userText(turn: ResolvedTurn): string {
  return turn.input.items
    .filter((item) => stringValue(item.role) === "user")
    .map(itemText)
    .join("\n");
}

export function projectOpenAITurn(
  turn: ResolvedTurn,
  records: JournalRecord[],
): TurnTextProjection {
  return {
    userText: userText(turn),
    assistantMessages: turnAssistantItems(
      turn,
      records,
    ) as TurnTextProjection["assistantMessages"],
  };
}

export class OpenAIBackend implements RunBackend {
  readonly provider = "openai" as const;
  readonly #controller: RunController;
  readonly #settings: Omit<
    import("./controller.js").StartRunOptions,
    "session"
  >;
  constructor(
    controller: RunController,
    settings: Omit<import("./controller.js").StartRunOptions, "session"> = {},
  ) {
    this.#controller = controller;
    this.#settings = settings;
  }
  promptInput(prompt: string): NativeItem[] {
    return [{ role: "user", content: prompt }];
  }
  start(
    items: NativeItem[],
    options: BackendStartOptions,
  ): AsyncIterable<NormalizedEvent> {
    return this.#controller.start(items as unknown as ResponseInputItem[], {
      ...this.#settings,
      ...options,
    });
  }

  attach(session: RunSession, signal?: AbortSignal) {
    return this.#controller.attach(session, signal);
  }
  cancel(session: RunSession) {
    return this.#controller.cancel(session);
  }
  project(turn: ResolvedTurn, records: JournalRecord[]): TurnTextProjection {
    return projectOpenAITurn(turn, records);
  }
}

import { Match } from "effect";
import {
  CellState,
  type NormalizedEvent,
  type TurnStreamDeltaPayload,
  type WorkspaceEvent,
} from "@mas-chat/protocol";

export interface OutputWriter {
  error(text: string): void;
  write(text: string): void;
}

export const consoleWriter: OutputWriter = {
  error(text) {
    process.stderr.write(text);
  },
  write(text) {
    process.stdout.write(text);
  },
};

export function renderWorkspaceDelta(
  delta: TurnStreamDeltaPayload,
  writer: OutputWriter,
): void {
  Match.value(delta).pipe(
    Match.tagsExhaustive({
      Reasoning: ({ text }) => {
        writer.error(text);
      },
      AssistantText: ({ phase, text }) => {
        if (phase === "commentary") {
          writer.error(text);
        } else {
          writer.write(text);
        }
      },
      ToolActivity: ({ phase, summary, toolName }) => {
        writer.error(
          `\n[${toolName}: ${phase}${summary ? ` — ${summary}` : ""}]\n`,
        );
      },
    }),
  );
}

export function renderWorkspaceEvent(
  event: WorkspaceEvent,
  writer: OutputWriter,
): void {
  Match.value(event).pipe(
    Match.tagsExhaustive({
      TurnStreamDelta: ({ delta }) => {
        renderWorkspaceDelta(delta, writer);
      },
      TurnCommitted: ({ turn }) => {
        writer.write("\n");
        if (turn.status !== "completed") {
          writer.error(`[turn ${turn.turnId}: ${turn.status}]\n`);
        }
      },
      ThreadStateChanged: ({ thread }) => {
        if (CellState.$is("Suspended")(thread.state)) {
          writer.error(
            `\n[suspended call=${thread.state.pendingCallId} reason=${thread.state.reason._tag}]\n`,
          );
        }
      },
      WorkspaceResourceChanged: () => undefined,
    }),
  );
}

export function renderEvent(event: NormalizedEvent, writer: OutputWriter): void {
  switch (event.kind) {
    case "assistant_text":
      if (event.delta === undefined) return;
      if (event.phase === "commentary") {
        writer.error(event.delta);
      } else {
        writer.write(event.delta);
      }
      return;
    case "reasoning":
      if (event.delta !== undefined) {
        writer.error(event.delta);
      }
      return;
    case "tool":
      writer.error(`\n[${event.name ?? event.toolType}: ${event.status}]\n`);
      return;
    case "terminal":
      writer.write("\n");
      if (event.status !== "completed") {
        writer.error(`[response ${event.status}]\n`);
      }
      return;
    case "error":
      writer.error(`\n[stream error: ${JSON.stringify(event.error)}]\n`);
      return;
    case "citations":
    case "annotation":
    case "lifecycle":
    case "unknown":
      return;
  }
}

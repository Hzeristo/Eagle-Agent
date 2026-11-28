import {
  analyzeTurn,
  type AssistantMessagePhase,
  type BackendProvider,
  type ResolvedTurn,
  type SourceCitation,
  type ToolActivityDescriptor,
  type ToolStatus,
} from "@mas-chat/protocol";
import { describeToolActivity } from "./process-tool-renderers.js";
import {
  clampText,
  splitReasoningHeadline,
  visualToolPhase,
  type DescribeToolActivityOptions,
  type SplitReasoningResult,
  type ToolDisplayDescription,
  type ToolDisplayPhase,
  type ToolIconKind,
  type TurnProcessStep,
  type WebTurnProjection,
} from "./process-types-and-clamp.js";

export type SanitizedClientTurnPart =
  | {
      readonly expandable: boolean;
      readonly id: string;
      readonly kind: "reasoning";
      readonly summaryText: string;
    }
  | {
      readonly callId: string;
      readonly descriptor: ToolActivityDescriptor;
      readonly id: string;
      readonly isError: boolean;
      readonly kind: "tool_exchange";
      readonly origin: "local" | "hosted";
      readonly status: ToolStatus;
      readonly toolName: string;
      readonly toolType: string;
    }
  | {
      readonly id: string;
      readonly kind: "steer";
      readonly text: string;
    }
  | {
      readonly id: string;
      readonly kind: "commentary";
      readonly text: string;
    }
  | {
      readonly citations: readonly SourceCitation[];
      readonly id: string;
      readonly kind: "final_answer";
      readonly phase: AssistantMessagePhase;
      readonly text: string;
    };

export {
  describeToolActivity,
  splitReasoningHeadline,
  visualToolPhase,
};
export type {
  DescribeToolActivityOptions,
  SplitReasoningResult,
  ToolDisplayDescription,
  ToolDisplayPhase,
  ToolIconKind,
  TurnProcessStep,
  WebTurnProjection,
};

export function summarizeProcessSteps(
  steps: ReadonlyArray<{ kind: "reasoning" | "tool"; status?: string }>,
): string {
  let toolCount = 0;
  let thoughtCount = 0;
  let failedCount = 0;
  for (const step of steps) {
    if (step.kind === "tool") {
      toolCount += 1;
      if (step.status === "failed") failedCount += 1;
    } else if (step.kind === "reasoning") {
      thoughtCount += 1;
    }
  }
  const suffix = failedCount > 0 ? ` · ${failedCount} 处受阻` : "";
  if (toolCount > 0 && thoughtCount > 0) {
    return `调用了 ${toolCount} 次工具 · 经过 ${thoughtCount} 步思考${suffix}`;
  }
  if (toolCount > 0) {
    return `调用了 ${toolCount} 次工具${suffix}`;
  }
  if (thoughtCount > 0) {
    return `经过 ${thoughtCount} 步思考`;
  }
  return "执行过程";
}

/**
 * Pure Layer-5 presentation mapping from sanitized daemon turn parts into Web UI steps & prose.
 */
export function projectSanitizedPartsForWeb(
  parts: readonly SanitizedClientTurnPart[],
  provider: BackendProvider,
  userText = "",
): WebTurnProjection {
  const processSteps: TurnProcessStep[] = [];
  const assistantMessages: WebTurnProjection["assistantMessages"] = [];

  for (const part of parts) {
    if (part.kind === "reasoning") {
      if (!part.summaryText) continue;
      const split = splitReasoningHeadline(part.summaryText, part.expandable);
      processSteps.push({
        kind: "reasoning",
        id: part.id,
        title: split.title,
        text: split.text,
        expandable: split.expandable,
      });
    } else if (part.kind === "tool_exchange") {
      const phase: ToolDisplayPhase =
        part.status === "failed"
          ? "failed"
          : part.status === "completed"
            ? "done"
            : "active";
      const explicitName =
        part.origin === "local" ? part.toolName : undefined;
      const desc = describeToolActivity({
        toolType: part.toolType,
        ...(explicitName ? { name: explicitName } : {}),
        phase,
        descriptor: part.descriptor,
      });
      processSteps.push({
        kind: "tool",
        id: part.id,
        toolType: part.toolType,
        status: part.status,
        icon: desc.icon,
        title: desc.title,
        ...(desc.detail ? { detail: desc.detail } : {}),
        ...(desc.errorText ? { errorText: desc.errorText } : {}),
      });
    } else if (part.kind === "steer") {
      processSteps.push({
        kind: "reasoning",
        id: part.id,
        title: `转向指令：${clampText(part.text, 64)}`,
        text: part.text.length > 64 ? part.text : "",
        expandable: part.text.length > 64,
      });
    } else if (part.kind === "commentary") {
      assistantMessages.push({
        id: part.id,
        phase: provider === "openai" ? "commentary" : "unknown",
        text: part.text,
      });
    } else if (part.kind === "final_answer") {
      assistantMessages.push({
        id: part.id,
        phase: part.phase,
        text: part.text,
        citations: [...part.citations],
      });
    }
  }

  return {
    userText,
    assistantMessages,
    ...(processSteps.length > 0 ? { processSteps } : {}),
  };
}

/**
 * Pure Layer-5 presentation mapping from canonical `TurnAnatomy` into Web UI view-model.
 */
export function projectTurnForWeb(
  turn: ResolvedTurn,
  provider: BackendProvider,
): WebTurnProjection {
  const anatomy = analyzeTurn(turn, provider);
  return projectSanitizedPartsForWeb(
    anatomy.parts,
    provider,
    anatomy.userInput.text,
  );
}

import type { ResponseInputItem } from "openai/resources/responses/responses";
import { buildNativeHistory, type JournalRecord } from "@mas-chat/protocol";
export {
  buildTurnPath,
  resolveTurns,
  latestCompletedTurnId,
} from "@mas-chat/protocol";
export type { ResolvedTurn } from "@mas-chat/protocol";

export function buildReplayHistory(
  records: JournalRecord[],
  headTurnId?: string | null,
): ResponseInputItem[] {
  return buildNativeHistory(records, headTurnId) as ResponseInputItem[];
}

import {
  isErrnoCode,
  projectSanitizedTurns,
  sanitizeTurnPartsForClient,
  type ProjectedTurn,
  type SanitizedTurnPart,
} from "@mas-chat/protocol";
import type { RunJournalStore } from "@mas-chat/storage";

export { projectSanitizedTurns, sanitizeTurnPartsForClient };
export type SanitizedTurnPartDto = SanitizedTurnPart;
export type ProjectedTurnDto = ProjectedTurn;

export async function loadProjectedTurnsForRun(
  journalStore: RunJournalStore,
  runId: string,
): Promise<ProjectedTurnDto[]> {
  try {
    const snapshot = await journalStore.inspectRun(runId);
    return projectSanitizedTurns(
      runId,
      snapshot.metadata.binding.provider,
      snapshot.records,
      snapshot.inflight,
    );
  } catch (error) {
    if (isErrnoCode(error, "ENOENT")) {
      return [];
    }
    throw error;
  }
}

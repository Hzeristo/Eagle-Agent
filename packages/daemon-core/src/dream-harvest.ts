import { readdir, readFile } from "node:fs/promises";
import path from "node:path";
import {
  analyzeTurn,
  buildMechanicalToolStubsFromParts,
  isErrnoCode,
  resolveTurns,
  type JsonObject,
  type LocalToolDefinition,
  type ToolPack,
} from "@mas-chat/protocol";
import {
  resolveContainedSandboxPath,
  type MemoryStore,
} from "@mas-chat/memory";
import type {
  EpochStatus,
  FrictionEventRecord,
  RunJournalStore,
  StateStore,
} from "@mas-chat/storage";

export interface AuditedEpochWatermark {
  readonly lastTurnId?: string;
  readonly status: EpochStatus;
  readonly turnCount: number;
}

export interface DreamCursorState {
  readonly auditedArchiveFiles?: Readonly<Record<string, number>>;
  readonly auditedEpochTurns: Readonly<Record<string, string>>;
  readonly auditedEpochWatermarks?: Readonly<
    Record<string, AuditedEpochWatermark>
  >;
  readonly lastDreamAt: string;
  readonly lastDreamId: string;
}

export const DREAM_SYSTEM_INSTRUCTIONS = `You are the offline Memory Consolidation & Cascading State Adjudication engine (Dream).
Consolidate recent dehydrated conversation turns, inbox notes, archived working-board sections, and human interaction friction events into the 4-layer Markdown memory sandbox:

1. Original Terms & Epistemic Structure: preserve user-coined concepts and phrasing verbatim; record conditions, counter-examples, and verified EntityRef citations (\`turn:<bot>/<turn>\`, \`doc:<id>#L...\`, \`archive:<YYYY-MM>#<slug>\`).
2. Cascading State Adjudication (Explicit & Implicit Invalidation): when user facts, architecture premises, or preferences changed, inspect \`user.md\` and \`topics/*.md\` and update or remove stale downstream assumptions so outdated conclusions never coexist alongside current truth.
3. Post-Rejection Restraint: distill \`step_preempted\`, \`turn_coalesced\`, \`board_user_override\`, and dismissed deliverables into explicit restraint boundaries.
4. Prune Zero-Hit Dead Weight & Maintain Neutral Router: prune obsolete entries with zero \`recall_hit\` utility; keep \`MEMORY.md\` strictly <= 200 lines as a purely neutral 1-hop navigation router (zero personal preference spoilers or style directives in \`MEMORY.md\`); ensure every \`topics/*.md\` has frontmatter \`kind: "topic" | "rubric"\` and single-line \`summary\` (<= 120 chars); remove consolidated \`inbox/*.md\` notes via \`remove_inbox_note\`.
Anchor all relative dates to explicit ISO \`YYYY-MM-DD\` dates.`;

/**
 * Slices an append-only UTF-8 file strictly by byte offset (`Buffer.subarray`) rather than
 * UTF-16 `string.slice` (`P0-3c`), preventing multi-byte CJK truncation or offset overshoot.
 */
export async function readUtf8ByteTail(
  filePath: string,
  priorByteOffset: number,
): Promise<{ readonly byteLength: number; readonly deltaText: string }> {
  const buf = await readFile(filePath);
  const byteLength = buf.byteLength;
  if (priorByteOffset > 0 && byteLength === priorByteOffset) {
    return { byteLength, deltaText: "" };
  }
  const safeOffset =
    priorByteOffset > 0 && priorByteOffset < byteLength ? priorByteOffset : 0;
  const deltaText = buf.subarray(safeOffset).toString("utf8");
  return { byteLength, deltaText };
}

export async function harvestBoardArchives(
  archiveRoot: string,
  priorByteOffsets: Readonly<Record<string, number>>,
  nextByteOffsets: Record<string, number>,
): Promise<string[]> {
  let entries;
  try {
    entries = await readdir(archiveRoot, { withFileTypes: true });
  } catch (error) {
    if (isErrnoCode(error, "ENOENT")) return [];
    throw error;
  }

  const lines: string[] = [];
  const mdFiles = entries
    .filter((e) => e.isFile() && e.name.endsWith(".md"))
    .map((e) => e.name)
    .sort();

  for (const fileName of mdFiles) {
    const fullPath = path.join(archiveRoot, fileName);
    const priorBytes = priorByteOffsets[fileName] ?? 0;
    const { byteLength, deltaText } = await readUtf8ByteTail(
      fullPath,
      priorBytes,
    );
    nextByteOffsets[fileName] = byteLength;
    if (!deltaText.trim()) continue;

    const deltaBytes =
      byteLength >= priorBytes ? byteLength - priorBytes : byteLength;
    const month = fileName.slice(0, -3);
    const headings = [...deltaText.matchAll(/^##\s+(.+)$/gm)].map((m) =>
      m[1]!.trim(),
    );
    lines.push(
      `- archive:${month} (+${deltaBytes} bytes): ${headings.length > 0 ? headings.join(" | ") : "archived board section"}`,
    );
  }
  return lines;
}

export async function harvestEpochTurnsSinceCursor(options: {
  readonly journalStore: RunJournalStore;
  readonly priorCursor: DreamCursorState;
  readonly stateStore: StateStore;
}): Promise<{
  readonly dehydratedTurnsByRef: Map<string, string>;
  readonly nextAuditedEpochTurns: Record<string, string>;
  readonly nextAuditedEpochWatermarks: Record<string, AuditedEpochWatermark>;
  readonly turnDigestLines: string[];
}> {
  const { journalStore, priorCursor, stateStore } = options;
  const nextAuditedEpochTurns: Record<string, string> = {
    ...priorCursor.auditedEpochTurns,
  };
  const nextAuditedEpochWatermarks: Record<string, AuditedEpochWatermark> = {
    ...(priorCursor.auditedEpochWatermarks ?? {}),
  };
  const dehydratedTurnsByRef = new Map<string, string>();
  const turnDigestLines: string[] = [];

  for (const epoch of stateStore.listEpochs()) {
    const priorWatermark = priorCursor.auditedEpochWatermarks?.[epoch.epochId];
    if (epoch.turnCount === 0) {
      nextAuditedEpochWatermarks[epoch.epochId] = {
        status: epoch.status,
        turnCount: 0,
      };
      continue;
    }
    // Skip unchanged epochs via persisted turnCount watermarks (`P1-10`)!
    if (
      priorWatermark !== undefined &&
      priorWatermark.turnCount === epoch.turnCount
    ) {
      nextAuditedEpochWatermarks[epoch.epochId] = {
        ...priorWatermark,
        status: epoch.status,
      };
      continue;
    }

    let records;
    try {
      records = await journalStore.readJournal(epoch.epochId);
    } catch (error) {
      if (isErrnoCode(error, "ENOENT")) continue;
      throw error;
    }

    const turns = resolveTurns(records).filter((t) => t.status === "completed");
    const lastSeenTurnId = priorCursor.auditedEpochTurns[epoch.epochId];
    const foundIdx = lastSeenTurnId
      ? turns.findIndex((t) => t.turnId === lastSeenTurnId)
      : -1;
    const freshTurns = foundIdx >= 0 ? turns.slice(foundIdx + 1) : turns;

    for (const t of freshTurns) {
      const ref = `turn:${epoch.botId}/${t.turnId}`;
      const anatomy = analyzeTurn(t, epoch.binding.provider);
      const stubs = buildMechanicalToolStubsFromParts(anatomy.parts);
      const steers = anatomy.parts
        .filter((p) => p.kind === "steer")
        .map((p) => `Steer: ${p.text}`);
      const answer = anatomy.finalAnswers.map((a) => a.text).join("\n");
      const dehydrated = [
        `[${ref}] (${t.at})`,
        `User: ${anatomy.userInput.text}`,
        ...steers,
        ...(stubs.length > 0 ? [`Tools: ${stubs.join(" | ")}`] : []),
        ...(t.digest ? [`Digest: ${t.digest}`] : []),
        `Assistant: ${answer}`,
      ].join("\n");
      dehydratedTurnsByRef.set(ref, dehydrated);
      turnDigestLines.push(
        `- ${ref}: User=${JSON.stringify(anatomy.userInput.text.slice(0, 120))}${steers.length > 0 ? ` [${steers.length} mid-turn steers]` : ""}`,
      );
    }

    const latestTurnId = turns.at(-1)?.turnId ?? lastSeenTurnId;
    if (latestTurnId) {
      nextAuditedEpochTurns[epoch.epochId] = latestTurnId;
    }
    nextAuditedEpochWatermarks[epoch.epochId] = {
      status: epoch.status,
      turnCount: epoch.turnCount,
      ...(latestTurnId ? { lastTurnId: latestTurnId } : {}),
    };
  }

  return {
    dehydratedTurnsByRef,
    nextAuditedEpochTurns,
    nextAuditedEpochWatermarks,
    turnDigestLines,
  };
}

export function buildDreamBriefPacket(input: {
  readonly archivedBoardLines: readonly string[];
  readonly memIndex: Awaited<ReturnType<MemoryStore["inspectIndex"]>>;
  readonly recallHitCounts: ReadonlyMap<string, number>;
  readonly todayIso: string;
  readonly turnDigestLines: readonly string[];
  readonly unconsumedFriction: readonly FrictionEventRecord[];
}): string {
  const topicLines = input.memIndex.topics.map((t) => {
    const hits = input.recallHitCounts.get(t.ref) ?? 0;
    return `- ${t.path} [kind=${t.kind}, recallHits=${hits}]: ${t.summary}`;
  });
  const inboxLines = input.memIndex.inbox.map(
    (n) =>
      `- ${n.path} [category=${n.category}${n.sourceTurnRef ? `, source=${n.sourceTurnRef}` : ""}]: ${n.summary}`,
  );
  const frictionLines = input.unconsumedFriction.map(
    (f) =>
      `- [${f.kind}] actor=${f.actorId ?? "user"} target=${f.targetRef ?? "n/a"} detail=${JSON.stringify(f.detail)}`,
  );

  return [
    `<dream_consolidation_brief date="${input.todayIso}">`,
    "## Current Topic Pages & Recall Utility",
    topicLines.length > 0 ? topicLines.join("\n") : "(none)",
    "",
    "## Pending Inbox Notes to Consolidate",
    inboxLines.length > 0 ? inboxLines.join("\n") : "(none)",
    "",
    "## Newly Archived Working Board Sections (inspect via read_board_archive)",
    input.archivedBoardLines.length > 0
      ? input.archivedBoardLines.join("\n")
      : "(none)",
    "",
    "## Human Interaction Friction Telemetry (Corrections, Preemptions, Overrides, Dispositions)",
    frictionLines.length > 0 ? frictionLines.join("\n") : "(none)",
    "",
    "## New Dehydrated Conversation Turns Since Last Dream",
    input.turnDigestLines.length > 0
      ? input.turnDigestLines.join("\n")
      : "(none)",
    "</dream_consolidation_brief>",
  ].join("\n");
}

export function createDreamMaintenanceToolPack(options: {
  readonly allowedInboxFiles: ReadonlySet<string>;
  readonly archiveRoot: string;
  readonly dehydratedTurnsByRef: ReadonlyMap<string, string>;
  readonly memoryStore: MemoryStore;
  readonly tracker: { modifiedFiles: Set<string>; removedNotes: Set<string> };
}): ToolPack {
  const {
    allowedInboxFiles,
    archiveRoot,
    dehydratedTurnsByRef,
    memoryStore,
    tracker,
  } = options;
  const definitions: LocalToolDefinition[] = [
    {
      name: "read_memory",
      capability: "personal_memory",
      mutability: "read_only",
      description:
        "Read a managed file inside memory/ ('MEMORY.md', 'user.md', 'topics/*.md', or 'inbox/*.md').",
      parameters: {
        type: "object",
        additionalProperties: false,
        properties: {
          path: { type: "string", minLength: 1 },
          start_line: { type: "integer", minimum: 1 },
          end_line: { type: "integer", minimum: 1 },
        },
        required: ["path"],
      },
    },
    {
      name: "inspect_turn",
      capability: "personal_memory",
      mutability: "read_only",
      description:
        "Inspect the dehydrated transcript of a specific turn ('turn:<botId>/<turnId>').",
      parameters: {
        type: "object",
        additionalProperties: false,
        properties: {
          turn_ref: { type: "string", minLength: 1 },
        },
        required: ["turn_ref"],
      },
    },
    {
      name: "read_board_archive",
      capability: "personal_memory",
      mutability: "read_only",
      description:
        "Read an archived working-board log inside board/archive/ (e.g. '2026-11' or '2026-11.md').",
      parameters: {
        type: "object",
        additionalProperties: false,
        properties: {
          month: { type: "string", minLength: 1 },
        },
        required: ["month"],
      },
    },
    {
      name: "write_memory_file",
      capability: "personal_memory",
      mutability: "state_mutating",
      description:
        "Atomically write 'MEMORY.md' (neutral router <= 200 lines), 'user.md', or 'topics/<slug>.md' (requires frontmatter kind: 'topic'|'rubric' and single-line summary <= 120 chars).",
      parameters: {
        type: "object",
        additionalProperties: false,
        properties: {
          path: { type: "string", minLength: 1 },
          content: { type: "string", minLength: 1 },
        },
        required: ["path", "content"],
      },
    },
    {
      name: "remove_inbox_note",
      capability: "personal_memory",
      mutability: "state_mutating",
      description:
        "Remove a consolidated note from 'inbox/<filename>.md' captured in the pre-Dream snapshot.",
      parameters: {
        type: "object",
        additionalProperties: false,
        properties: {
          path: { type: "string", minLength: 1 },
        },
        required: ["path"],
      },
    },
  ];

  return {
    name: "dream-maintenance",
    definitions,
    async execute(name, args): Promise<JsonObject> {
      try {
        if (name === "read_memory") {
          const targetPath = typeof args.path === "string" ? args.path : "";
          return await memoryStore.readSpan(targetPath, {
            ...(typeof args.start_line === "number"
              ? { startLine: args.start_line }
              : {}),
            ...(typeof args.end_line === "number"
              ? { endLine: args.end_line }
              : {}),
          });
        }

        if (name === "inspect_turn") {
          const ref =
            typeof args.turn_ref === "string" ? args.turn_ref.trim() : "";
          const text = dehydratedTurnsByRef.get(ref);
          if (!text) {
            return {
              ok: false,
              error: {
                code: "not_found",
                message: `Turn '${ref}' not in current Dream window`,
              },
            };
          }
          return { ok: true, turn_ref: ref, content: text };
        }

        if (name === "read_board_archive") {
          const rawMonth =
            typeof args.month === "string" ? args.month.trim() : "";
          const filename = rawMonth.endsWith(".md")
            ? rawMonth
            : `${rawMonth}.md`;
          const target = await resolveContainedSandboxPath(archiveRoot, [
            filename,
          ]);
          const content = await readFile(target, "utf8");
          return { ok: true, archive: filename, content };
        }

        if (name === "write_memory_file") {
          const targetPath = typeof args.path === "string" ? args.path : "";
          const content = typeof args.content === "string" ? args.content : "";
          const res = await memoryStore.writeManagedFile(targetPath, content);
          tracker.modifiedFiles.add(res.path);
          return {
            ok: true,
            path: res.path,
            line_count: res.lineCount,
            byte_length: res.byteLength,
          };
        }

        if (name === "remove_inbox_note") {
          const targetPath =
            typeof args.path === "string" ? args.path.trim() : "";
          const normalized = targetPath.startsWith("inbox/")
            ? targetPath
            : `inbox/${targetPath}`;
          if (!allowedInboxFiles.has(normalized)) {
            return {
              ok: false,
              error: {
                code: "inbox_note_not_in_snapshot",
                message: `Inbox note '${normalized}' was not present in the pre-Dream snapshot; concurrent notes are protected until the next Dream run`,
              },
            };
          }
          await memoryStore.removeInboxNote(normalized);
          tracker.removedNotes.add(normalized);
          return { ok: true, path: normalized };
        }

        return {
          ok: false,
          error: {
            code: "unknown_tool",
            message: `Unknown Dream tool '${name}'`,
          },
        };
      } catch (error) {
        return {
          ok: false,
          error: {
            code: "validation_failed",
            message: error instanceof Error ? error.message : String(error),
          },
        };
      }
    },
  };
}

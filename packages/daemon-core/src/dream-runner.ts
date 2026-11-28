import { randomUUID } from "node:crypto";
import { mkdir, open, readdir, readFile, rm } from "node:fs/promises";
import path from "node:path";
import {
  analyzeTurn,
  buildMechanicalToolStubsFromParts,
  composeLocalToolHost,
  isErrnoCode,
  resolveTurns,
  type BackendProvider,
  type JsonObject,
  type LocalToolDefinition,
  type ProtocolToolSpec,
  type RunBackend,
  type SessionBinding,
  type TokenUsage,
  type ToolPack,
  type TurnExecution,
} from "@mas-chat/protocol";
import { resolveAmbientProvider, type AppConfig } from "@mas-chat/config";
import {
  resolveContainedSandboxPath,
  writeTextAtomically,
  type MemoryStore,
} from "@mas-chat/memory";
import {
  acquirePidSafeFileLock,
  PidSafeFileLockError,
  type EpochStatus,
  type FrictionEventRecord,
  type PidSafeFileLockHandle,
  type RunJournalStore,
  type StateStore,
} from "@mas-chat/storage";
import { DaemonKernelError } from "./errors.js";
import { estimateUsageCostUsd, type ModelRateCard } from "./pricing.js";
import type { KernelEventBus } from "./trigger-bus.js";

export interface DreamRunOutcome {
  readonly consumedFrictionCount: number;
  readonly dreamId: string;
  readonly modifiedFiles: readonly string[];
  readonly removedInboxNotes: readonly string[];
  readonly snapshotId: string;
  readonly usage?: TokenUsage;
}

export interface DreamRunnerDependencies {
  readonly config: AppConfig;
  readonly customRates?: Readonly<Record<string, ModelRateCard>>;
  readonly dataDirectory: string;
  readonly eventBus: KernelEventBus;
  readonly journalStore: RunJournalStore;
  readonly memoryStore: MemoryStore;
  readonly now?: () => Date;
  readonly resolveBackend?: (binding: SessionBinding) => RunBackend;
  readonly resolveCustomSpecs?: (
    provider: BackendProvider,
  ) => Readonly<Record<string, ProtocolToolSpec>> | undefined;
  readonly stateStore: StateStore;
}

interface AuditedEpochWatermark {
  readonly lastTurnId?: string;
  readonly status: EpochStatus;
  readonly turnCount: number;
}

interface DreamCursorState {
  readonly auditedArchiveFiles?: Readonly<Record<string, number>>;
  readonly auditedEpochTurns: Readonly<Record<string, string>>;
  readonly auditedEpochWatermarks?: Readonly<
    Record<string, AuditedEpochWatermark>
  >;
  readonly lastDreamAt: string;
  readonly lastDreamId: string;
}

interface ActiveDreamSession {
  execution?: TurnExecution;
  readonly settled: Promise<void>;
}

const MAX_PROMPTED_FRICTION_EVENTS = 200;

const DREAM_SYSTEM_INSTRUCTIONS = `You are the offline Memory Consolidation & Cascading State Adjudication engine (Dream).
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

async function harvestBoardArchives(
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

function buildDreamBriefPacket(input: {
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

/**
 * Manual `Dream` Consolidation Engine (`docs/agent-memory-design.md` §5):
 * - Acquires suspend-safe `memory/.dream/dream.lock` via `acquirePidSafeFileLock` (`P0-3a`);
 * - Consumes ONLY the exact `eventIds` included in the Dream briefing (`P0-3b`);
 * - Slices `board/archive/*.md` by UTF-8 `Buffer` byte offset (`P0-3c`) and skips unchanged epochs (`P1-10`);
 * - Restricts `remove_inbox_note` to `snapshot.inboxFiles`, rolls back once on failure (`P0-3d`),
 *   and drains cleanly on `close()`.
 */
export class DreamRunner {
  readonly #deps: DreamRunnerDependencies;
  #activeSession: ActiveDreamSession | undefined;
  #closed = false;

  constructor(deps: DreamRunnerDependencies) {
    this.#deps = deps;
  }

  #now(): Date {
    return this.#deps.now ? this.#deps.now() : new Date();
  }

  async runDream(options?: {
    binding?: SessionBinding;
    force?: boolean;
  }): Promise<DreamRunOutcome> {
    if (this.#closed) {
      throw new DaemonKernelError(
        "dream_disabled",
        "DreamRunner is shutting down",
      );
    }
    if (this.#deps.config.daemon.autoDream === "off" && !options?.force) {
      throw new DaemonKernelError(
        "dream_disabled",
        "Dream consolidation is disabled via MAS_CHAT_AUTO_DREAM=off",
      );
    }

    const binding = options?.binding ?? this.#resolveDefaultDreamBinding();
    // Verify backend credentials upfront when a backend resolver is configured
    const backend = this.#deps.resolveBackend
      ? this.#deps.resolveBackend(binding)
      : undefined;

    await this.#deps.memoryStore.initialize();
    const dreamDir = path.join(this.#deps.memoryStore.memoryRoot, ".dream");
    await mkdir(dreamDir, { recursive: true });
    const lockPath = path.join(dreamDir, "dream.lock");

    let lockHandle: PidSafeFileLockHandle;
    try {
      lockHandle = await acquirePidSafeFileLock(lockPath, {
        now: () => this.#now(),
      });
    } catch (error) {
      if (error instanceof PidSafeFileLockError) {
        throw new DaemonKernelError(
          "dream_locked",
          "Another Dream consolidation run is already holding memory/.dream/dream.lock",
          error.holderPid !== undefined
            ? { holderPid: error.holderPid }
            : undefined,
        );
      }
      throw error;
    }

    let resolveSettled!: () => void;
    const settled = new Promise<void>((resolve) => {
      resolveSettled = resolve;
    });
    const session: ActiveDreamSession = { settled };
    this.#activeSession = session;

    const dreamId = `dream-${randomUUID().slice(0, 8)}`;
    const now = this.#now();
    const todayIso = now.toISOString().slice(0, 10);

    try {
      const statePath = path.join(dreamDir, "state.json");
      let priorCursor: DreamCursorState = {
        lastDreamAt: "1970-01-01T00:00:00.000Z",
        lastDreamId: "none",
        auditedEpochTurns: {},
        auditedEpochWatermarks: {},
        auditedArchiveFiles: {},
      };
      try {
        priorCursor = JSON.parse(
          await readFile(statePath, "utf8"),
        ) as DreamCursorState;
      } catch (error) {
        if (!isErrnoCode(error, "ENOENT")) throw error;
      }

      const {
        dehydratedTurnsByRef,
        nextAuditedEpochTurns,
        nextAuditedEpochWatermarks,
        turnDigestLines,
      } = await this.#harvestEpochTurnsSinceCursor(priorCursor);

      const archiveRoot = path.join(
        this.#deps.dataDirectory,
        "board",
        "archive",
      );
      const nextAuditedArchiveFiles: Record<string, number> = {
        ...(priorCursor.auditedArchiveFiles ?? {}),
      };
      const archivedBoardLines = await harvestBoardArchives(
        archiveRoot,
        priorCursor.auditedArchiveFiles ?? {},
        nextAuditedArchiveFiles,
      );

      // Snapshot backup BEFORE reading inbox overview so `allowedInboxFiles` matches the backup
      const snapshotMeta = await this.#deps.memoryStore.createSnapshot(dreamId);
      const { snapshotId } = snapshotMeta;
      const allowedInboxFiles = new Set<string>(snapshotMeta.inboxFiles);

      const memIndex = await this.#deps.memoryStore.inspectIndex();
      const rawUnconsumed =
        this.#deps.stateStore.listUnconsumedFrictionEvents(1_000);
      const promptedNonRecall = rawUnconsumed
        .filter((ev) => ev.kind !== "recall_hit")
        .slice(0, MAX_PROMPTED_FRICTION_EVENTS);
      const aggregatedRecallHits = rawUnconsumed.filter(
        (ev) => ev.kind === "recall_hit",
      );
      const consumedEventIds = [
        ...promptedNonRecall.map((ev) => ev.eventId),
        ...aggregatedRecallHits.map((ev) => ev.eventId),
      ];
      const recallHitCounts = this.#deps.stateStore.getRecallHitCounts();

      const tracker = {
        modifiedFiles: new Set<string>(),
        removedNotes: new Set<string>(),
      };

      let dreamUsage: TokenUsage | undefined;

      if (backend) {
        const scratchRunDir = path.join(dreamDir, "runs", dreamId);
        const unregisterRun = this.#deps.journalStore.registerEphemeralRun(
          dreamId,
          scratchRunDir,
        );
        try {
          if (this.#closed) {
            throw new Error("Dream aborted due to daemon shutdown");
          }
          await this.#deps.journalStore.createRunJournal(dreamId, binding, {
            directory: scratchRunDir,
            now,
          });
          const snapshot = await this.#deps.journalStore.inspectRun(dreamId);
          const pack = this.#createMaintenanceToolPack({
            archiveRoot,
            dehydratedTurnsByRef,
            allowedInboxFiles,
            tracker,
          });
          const toolHost = composeLocalToolHost([pack], {
            actor: "dream",
            actorId: dreamId,
            allowedCapabilities: ["personal_memory"],
          });

          const promptPacket = buildDreamBriefPacket({
            todayIso,
            turnDigestLines,
            archivedBoardLines,
            memIndex,
            unconsumedFriction: promptedNonRecall,
            recallHitCounts,
          });

          const execution = backend.start(backend.promptInput(promptPacket), {
            session: snapshot,
            developerPrompt: DREAM_SYSTEM_INSTRUCTIONS,
            sessionFollowingInstruction: null,
            foldTriggerChars: this.#deps.config.foldTriggerChars,
            maxToolRounds: this.#deps.config.daemon.workerMaxToolRounds,
            toolHost,
            toolContext: {
              actor: "dream",
              actorId: dreamId,
            },
          });
          session.execution = execution;

          let terminalStatus = "completed";
          for await (const ev of execution.events) {
            if (ev.kind === "terminal") {
              terminalStatus = ev.status;
            }
          }
          if (terminalStatus === "failed" || terminalStatus === "cancelled") {
            throw new Error(
              `Dream backend terminated with status '${terminalStatus}'`,
            );
          }

          const dreamRecords =
            await this.#deps.journalStore.readJournal(dreamId);
          const resolvedDream = resolveTurns(dreamRecords);
          dreamUsage = resolvedDream.at(-1)?.usage?.totals;
        } catch (error) {
          await this.#deps.memoryStore.restoreSnapshot(snapshotId);
          throw error;
        } finally {
          unregisterRun();
          await rm(scratchRunDir, { recursive: true, force: true });
        }
      }

      // Mark ONLY the exact `consumedEventIds` included in this Dream run (`P0-3b`)!
      const consumedFrictionCount =
        this.#deps.stateStore.markFrictionEventsConsumed(
          dreamId,
          consumedEventIds,
        );

      const nextCursor: DreamCursorState = {
        lastDreamAt: now.toISOString(),
        lastDreamId: dreamId,
        auditedEpochTurns: nextAuditedEpochTurns,
        auditedEpochWatermarks: nextAuditedEpochWatermarks,
        auditedArchiveFiles: nextAuditedArchiveFiles,
      };
      await writeTextAtomically(
        statePath,
        `${JSON.stringify(nextCursor, null, 2)}\n`,
      );

      const ledgerPath = path.join(dreamDir, "ledger.jsonl");
      const ledgerEntry = {
        dreamId,
        at: now.toISOString(),
        snapshotId,
        provider: binding.provider,
        model: binding.model,
        modifiedFiles: [...tracker.modifiedFiles],
        removedInboxNotes: [...tracker.removedNotes],
        consumedFrictionCount,
        ...(dreamUsage ? { usage: dreamUsage } : {}),
      };
      const ledgerHandle = await open(ledgerPath, "a", 0o600);
      try {
        await ledgerHandle.writeFile(
          `${JSON.stringify(ledgerEntry)}\n`,
          "utf8",
        );
        await ledgerHandle.sync();
      } finally {
        await ledgerHandle.close();
      }

      if (dreamUsage) {
        this.#deps.stateStore.recordUsage({
          role: "dream",
          ownerId: dreamId,
          provider: binding.provider,
          model: binding.model,
          usage: dreamUsage,
          estimatedCostUsd: estimateUsageCostUsd(
            binding.provider,
            binding.model,
            dreamUsage,
            this.#deps.customRates,
          ),
          createdAt: now.toISOString(),
        });
      }

      const outcome: DreamRunOutcome = {
        dreamId,
        snapshotId,
        modifiedFiles: [...tracker.modifiedFiles],
        removedInboxNotes: [...tracker.removedNotes],
        consumedFrictionCount,
        ...(dreamUsage ? { usage: dreamUsage } : {}),
      };

      this.#deps.eventBus.publish({
        kind: "dream_completed",
        payload: {
          dreamId,
          snapshotId,
          modifiedCount: outcome.modifiedFiles.length,
          removedInboxCount: outcome.removedInboxNotes.length,
          consumedFrictionCount: outcome.consumedFrictionCount,
        },
      });

      return outcome;
    } finally {
      if (this.#activeSession === session) {
        this.#activeSession = undefined;
      }
      await lockHandle.release().catch(() => undefined);
      resolveSettled();
    }
  }

  async close(): Promise<void> {
    this.#closed = true;
    const active = this.#activeSession;
    if (!active) return;
    if (active.execution) {
      await active.execution
        .interrupt({ kind: "abort_turn", reason: "daemon_shutdown" })
        .catch(() => undefined);
    }
    await Promise.allSettled([active.settled]);
  }

  async #harvestEpochTurnsSinceCursor(
    priorCursor: DreamCursorState,
  ): Promise<{
    readonly dehydratedTurnsByRef: Map<string, string>;
    readonly nextAuditedEpochTurns: Record<string, string>;
    readonly nextAuditedEpochWatermarks: Record<string, AuditedEpochWatermark>;
    readonly turnDigestLines: string[];
  }> {
    const nextAuditedEpochTurns: Record<string, string> = {
      ...priorCursor.auditedEpochTurns,
    };
    const nextAuditedEpochWatermarks: Record<string, AuditedEpochWatermark> = {
      ...(priorCursor.auditedEpochWatermarks ?? {}),
    };
    const dehydratedTurnsByRef = new Map<string, string>();
    const turnDigestLines: string[] = [];

    for (const epoch of this.#deps.stateStore.listEpochs()) {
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
        records = await this.#deps.journalStore.readJournal(epoch.epochId);
      } catch (error) {
        if (isErrnoCode(error, "ENOENT")) continue;
        throw error;
      }

      const turns = resolveTurns(records).filter(
        (t) => t.status === "completed",
      );
      const lastSeenTurnId = priorCursor.auditedEpochTurns[epoch.epochId];
      const foundIdx = lastSeenTurnId
        ? turns.findIndex((t) => t.turnId === lastSeenTurnId)
        : -1;
      const freshTurns = foundIdx >= 0 ? turns.slice(foundIdx + 1) : turns;

      const customSpecs = this.#deps.resolveCustomSpecs?.(
        epoch.binding.provider,
      );
      for (const t of freshTurns) {
        const ref = `turn:${epoch.botId}/${t.turnId}`;
        const anatomy = analyzeTurn(t, epoch.binding.provider);
        const stubs = buildMechanicalToolStubsFromParts(
          anatomy.parts,
          customSpecs,
        );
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

  #createMaintenanceToolPack(options: {
    readonly allowedInboxFiles: ReadonlySet<string>;
    readonly archiveRoot: string;
    readonly dehydratedTurnsByRef: ReadonlyMap<string, string>;
    readonly tracker: { modifiedFiles: Set<string>; removedNotes: Set<string> };
  }): ToolPack {
    const { allowedInboxFiles, archiveRoot, dehydratedTurnsByRef, tracker } =
      options;
    const memoryStore = this.#deps.memoryStore;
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
              actor: "dream",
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
            const content =
              typeof args.content === "string" ? args.content : "";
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

  #resolveDefaultDreamBinding(): SessionBinding {
    const selected = resolveAmbientProvider(this.#deps.config, {
      activeBots: this.#deps.stateStore.listBots(),
    });
    const profile = this.#deps.config.providers[selected];
    return {
      provider: profile.provider,
      api: profile.api,
      model: profile.model,
    } as SessionBinding;
  }
}

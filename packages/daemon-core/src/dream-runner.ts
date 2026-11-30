import { randomUUID } from "node:crypto";
import { mkdir, open, readdir, readFile, rm } from "node:fs/promises";
import path from "node:path";
import { Deferred, Effect } from "effect";
import * as Schema from "effect/Schema";
import {
  analyzeTurn,
  buildMechanicalToolStubsFromParts,
  composeLocalToolHost,
  defineTool,
  forEachStream,
  isErrnoCode,
  resolveTurns,
  tryPromiseEffect,
  trySyncEffect,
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
import { resolveContainedSandboxPath, writeTextAtomically, type MemoryStore } from "@mas-chat/memory";
import {
  acquirePidSafeFileLock,
  PidSafeFileLockError,
  type EpochStatus,
  type FrictionEventRecord,
  type RunJournalStore,
  type StateStore,
} from "@mas-chat/storage";
import { DaemonKernelError, makeKernelRuntime, type KernelRuntime } from "./effect-kernel.js";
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
  readonly runtime?: KernelRuntime;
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
  readonly auditedEpochWatermarks?: Readonly<Record<string, AuditedEpochWatermark>>;
  readonly lastDreamAt: string;
  readonly lastDreamId: string;
}

interface ActiveDreamSession {
  execution?: TurnExecution;
  readonly settled: Deferred.Deferred<void>;
}

const MAX_PROMPTED_FRICTION_EVENTS = 200;

const DREAM_SYSTEM_INSTRUCTIONS = `You are the offline Memory Consolidation & Cascading State Adjudication engine (Dream).
Consolidate recent dehydrated conversation turns, inbox notes, archived working-board sections, and human interaction friction events into the 4-layer Markdown memory sandbox:

1. Original Terms & Epistemic Structure: preserve user-coined concepts and phrasing verbatim; record conditions, counter-examples, and verified EntityRef citations (\`turn:<bot>/<turn>\`, \`doc:<id>#L...\`, \`archive:<YYYY-MM>#<slug>\`).
2. Cascading State Adjudication (Explicit & Implicit Invalidation): when user facts, architecture premises, or preferences changed, inspect \`user.md\` and \`topics/*.md\` and update or remove stale downstream assumptions so outdated conclusions never coexist alongside current truth.
3. Post-Rejection Restraint: distill \`step_preempted\`, \`turn_coalesced\`, \`board_user_override\`, and dismissed deliverables into explicit restraint boundaries.
4. Prune Zero-Hit Dead Weight & Maintain Neutral Router: prune obsolete entries with zero \`recall_hit\` utility; keep \`MEMORY.md\` strictly <= 200 lines as a purely neutral 1-hop navigation router (zero personal preference spoilers or style directives in \`MEMORY.md\`); ensure every \`topics/*.md\` has frontmatter \`kind: "topic" | "rubric"\` and single-line \`summary\` (<= 120 chars); remove consolidated \`inbox/*.md\` notes via \`remove_inbox_note\`.
Anchor all relative dates to explicit ISO \`YYYY-MM-DD\` dates.`;

export async function readUtf8ByteTail(
  filePath: string,
  priorByteOffset: number,
): Promise<{ readonly byteLength: number; readonly deltaText: string }> {
  const buf = await readFile(filePath);
  const byteLength = buf.byteLength;
  if (priorByteOffset > 0 && byteLength === priorByteOffset) {
    return { byteLength, deltaText: "" };
  }
  const safeOffset = priorByteOffset > 0 && priorByteOffset < byteLength ? priorByteOffset : 0;
  return { byteLength, deltaText: buf.subarray(safeOffset).toString("utf8") };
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
    const priorBytes = priorByteOffsets[fileName] ?? 0;
    const { byteLength, deltaText } = await readUtf8ByteTail(
      path.join(archiveRoot, fileName),
      priorBytes,
    );
    nextByteOffsets[fileName] = byteLength;
    if (!deltaText.trim()) continue;
    const deltaBytes = byteLength >= priorBytes ? byteLength - priorBytes : byteLength;
    const headings = [...deltaText.matchAll(/^##\s+(.+)$/gm)].map((m) => m[1]!.trim());
    lines.push(
      `- archive:${fileName.slice(0, -3)} (+${deltaBytes} bytes): ${headings.length > 0 ? headings.join(" | ") : "archived board section"}`,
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
  const topicLines = input.memIndex.topics.map(
    (t) => `- ${t.path} [kind=${t.kind}, recallHits=${input.recallHitCounts.get(t.ref) ?? 0}]: ${t.summary}`,
  );
  const inboxLines = input.memIndex.inbox.map(
    (n) => `- ${n.path} [category=${n.category}${n.sourceTurnRef ? `, source=${n.sourceTurnRef}` : ""}]: ${n.summary}`,
  );
  const frictionLines = input.unconsumedFriction.map(
    (f) => `- [${f.kind}] actor=${f.actorId ?? "user"} target=${f.targetRef ?? "n/a"} detail=${JSON.stringify(f.detail)}`,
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
    input.archivedBoardLines.length > 0 ? input.archivedBoardLines.join("\n") : "(none)",
    "",
    "## Human Interaction Friction Telemetry (Corrections, Preemptions, Overrides, Dispositions)",
    frictionLines.length > 0 ? frictionLines.join("\n") : "(none)",
    "",
    "## New Dehydrated Conversation Turns Since Last Dream",
    input.turnDigestLines.length > 0 ? input.turnDigestLines.join("\n") : "(none)",
    "</dream_consolidation_brief>",
  ].join("\n");
}

export class DreamRunner {
  readonly #deps: DreamRunnerDependencies;
  readonly #runtime: KernelRuntime;
  #activeSession: ActiveDreamSession | undefined;
  #closed = false;

  constructor(deps: DreamRunnerDependencies) {
    this.#deps = deps;
    this.#runtime = deps.runtime ?? makeKernelRuntime();
  }

  #now(): Date {
    return this.#deps.now ? this.#deps.now() : new Date();
  }

  runDreamEffect(options?: { binding?: SessionBinding; force?: boolean }): Effect.Effect<DreamRunOutcome, unknown> {
    return Effect.gen({ self: this }, function* () {
      if (this.#closed) {
        return yield* Effect.fail(new DaemonKernelError("dream_disabled", "DreamRunner is shutting down"));
      }
      if (this.#deps.config.daemon.autoDream === "off" && !options?.force) {
        return yield* Effect.fail(
          new DaemonKernelError("dream_disabled", "Dream consolidation is disabled via MAS_CHAT_AUTO_DREAM=off"),
        );
      }

      const binding = yield* trySyncEffect(() => options?.binding ?? this.#resolveDefaultDreamBinding());
      const backend = this.#deps.resolveBackend
        ? yield* trySyncEffect(() => this.#deps.resolveBackend!(binding))
        : undefined;

      const dreamDir = path.join(this.#deps.memoryStore.memoryRoot, ".dream");
      const lockHandle = yield* tryPromiseEffect(async () => {
        await this.#deps.memoryStore.initialize();
        await mkdir(dreamDir, { recursive: true });
        return acquirePidSafeFileLock(path.join(dreamDir, "dream.lock"), { now: () => this.#now() });
      }).pipe(
        Effect.mapError((error) =>
          error instanceof PidSafeFileLockError
            ? new DaemonKernelError(
                "dream_locked",
                "Another Dream consolidation run is already holding memory/.dream/dream.lock",
                error.holderPid !== undefined ? { holderPid: error.holderPid } : undefined,
              )
            : error,
        ),
      );

      const settled = yield* Deferred.make<void>();
      const session: ActiveDreamSession = { settled };
      this.#activeSession = session;

      const dreamId = `dream-${randomUUID().slice(0, 8)}`;
      const now = this.#now();
      const todayIso = now.toISOString().slice(0, 10);
      const statePath = path.join(dreamDir, "state.json");
      const archiveRoot = path.join(this.#deps.dataDirectory, "board", "archive");

      return yield* Effect.gen({ self: this }, function* () {
        const prepared = yield* tryPromiseEffect(async () => {
          let priorCursor: DreamCursorState = {
            lastDreamAt: "1970-01-01T00:00:00.000Z",
            lastDreamId: "none",
            auditedEpochTurns: {},
            auditedEpochWatermarks: {},
            auditedArchiveFiles: {},
          };
          try {
            priorCursor = JSON.parse(await readFile(statePath, "utf8")) as DreamCursorState;
          } catch (error) {
            if (!isErrnoCode(error, "ENOENT")) throw error;
          }
          const harvested = await this.#harvestEpochTurnsSinceCursor(priorCursor);
          const nextAuditedArchiveFiles: Record<string, number> = {
            ...(priorCursor.auditedArchiveFiles ?? {}),
          };
          const archivedBoardLines = await harvestBoardArchives(
            archiveRoot,
            priorCursor.auditedArchiveFiles ?? {},
            nextAuditedArchiveFiles,
          );
          const snapshotMeta = await this.#deps.memoryStore.createSnapshot(dreamId);
          const memIndex = await this.#deps.memoryStore.inspectIndex();
          return { ...harvested, nextAuditedArchiveFiles, archivedBoardLines, snapshotMeta, memIndex };
        });

        const { snapshotId, inboxFiles } = prepared.snapshotMeta;
        const allowedInboxFiles = new Set<string>(inboxFiles);
        const rawUnconsumed = this.#deps.stateStore.listUnconsumedFrictionEvents(1_000);
        const promptedNonRecall = rawUnconsumed
          .filter((ev) => ev.kind !== "recall_hit")
          .slice(0, MAX_PROMPTED_FRICTION_EVENTS);
        const consumedEventIds = [
          ...promptedNonRecall.map((ev) => ev.eventId),
          ...rawUnconsumed.filter((ev) => ev.kind === "recall_hit").map((ev) => ev.eventId),
        ];
        const tracker = { modifiedFiles: new Set<string>(), removedNotes: new Set<string>() };
        let dreamUsage: TokenUsage | undefined;

        if (backend) {
          const scratchRunDir = path.join(dreamDir, "runs", dreamId);
          const unregisterRun = this.#deps.journalStore.registerEphemeralRun(dreamId, scratchRunDir);
          yield* Effect.gen({ self: this }, function* () {
            if (this.#closed) return yield* Effect.fail(new Error("Dream aborted due to daemon shutdown"));
            const snapshot = yield* tryPromiseEffect(async () => {
              await this.#deps.journalStore.createRunJournal(dreamId, binding, { directory: scratchRunDir, now });
              return this.#deps.journalStore.inspectRun(dreamId);
            });
            const pack = this.#createMaintenanceToolPack({
              archiveRoot,
              dehydratedTurnsByRef: prepared.dehydratedTurnsByRef,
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
              turnDigestLines: prepared.turnDigestLines,
              archivedBoardLines: prepared.archivedBoardLines,
              memIndex: prepared.memIndex,
              unconsumedFriction: promptedNonRecall,
              recallHitCounts: this.#deps.stateStore.getRecallHitCounts(),
            });

            const execution = yield* trySyncEffect(() =>
              backend.start(backend.promptInput(promptPacket), {
                session: snapshot,
                developerPrompt: DREAM_SYSTEM_INSTRUCTIONS,
                sessionFollowingInstruction: null,
                foldTriggerChars: this.#deps.config.foldTriggerChars,
                maxToolRounds: this.#deps.config.daemon.workerMaxToolRounds,
                toolHost,
                toolContext: { actor: "dream", actorId: dreamId },
              }),
            );
            session.execution = execution;

            let terminalStatus = "completed";
            yield* forEachStream(execution.events, (ev) =>
              Effect.sync(() => {
                if (ev.kind === "terminal") terminalStatus = ev.status;
              }),
            );
            if (terminalStatus === "failed" || terminalStatus === "cancelled") {
              return yield* Effect.fail(new Error(`Dream backend terminated with status '${terminalStatus}'`));
            }
            const dreamRecords = yield* tryPromiseEffect(() => this.#deps.journalStore.readJournal(dreamId));
            dreamUsage = resolveTurns(dreamRecords).at(-1)?.usage?.totals;
          }).pipe(
            Effect.tapError(() => tryPromiseEffect(() => this.#deps.memoryStore.restoreSnapshot(snapshotId))),
            Effect.ensuring(
              tryPromiseEffect(async () => {
                unregisterRun();
                await rm(scratchRunDir, { recursive: true, force: true });
              }).pipe(Effect.ignore),
            ),
          );
        }

        const consumedFrictionCount = this.#deps.stateStore.markFrictionEventsConsumed(dreamId, consumedEventIds);
        const nextCursor: DreamCursorState = {
          lastDreamAt: now.toISOString(),
          lastDreamId: dreamId,
          auditedEpochTurns: prepared.nextAuditedEpochTurns,
          auditedEpochWatermarks: prepared.nextAuditedEpochWatermarks,
          auditedArchiveFiles: prepared.nextAuditedArchiveFiles,
        };

        yield* tryPromiseEffect(async () => {
          await writeTextAtomically(statePath, `${JSON.stringify(nextCursor, null, 2)}\n`);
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
          const ledgerHandle = await open(path.join(dreamDir, "ledger.jsonl"), "a", 0o600);
          try {
            await ledgerHandle.writeFile(`${JSON.stringify(ledgerEntry)}\n`, "utf8");
            await ledgerHandle.sync();
          } finally {
            await ledgerHandle.close();
          }
        });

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
      }).pipe(
        Effect.ensuring(
          tryPromiseEffect(() => lockHandle.release()).pipe(
            Effect.ignore,
            Effect.ensuring(
              Effect.sync(() => {
                if (this.#activeSession === session) this.#activeSession = undefined;
                Deferred.doneUnsafe(settled, Effect.void);
              }),
            ),
          ),
        ),
      );
    });
  }

  runDream(options?: { binding?: SessionBinding; force?: boolean }): Promise<DreamRunOutcome> {
    return this.#runtime.runPromise(this.runDreamEffect(options));
  }

  closeEffect(): Effect.Effect<void> {
    return Effect.gen({ self: this }, function* () {
      this.#closed = true;
      const active = this.#activeSession;
      if (!active) return;
      if (active.execution) {
        yield* tryPromiseEffect(() =>
          active.execution!.interrupt({ kind: "abort_turn", reason: "daemon_shutdown" }),
        ).pipe(Effect.ignore);
      }
      yield* Deferred.await(active.settled);
    });
  }

  close(): Promise<void> {
    return this.#runtime.runPromise(this.closeEffect());
  }

  async #harvestEpochTurnsSinceCursor(priorCursor: DreamCursorState): Promise<{
    readonly dehydratedTurnsByRef: Map<string, string>;
    readonly nextAuditedEpochTurns: Record<string, string>;
    readonly nextAuditedEpochWatermarks: Record<string, AuditedEpochWatermark>;
    readonly turnDigestLines: string[];
  }> {
    const nextAuditedEpochTurns: Record<string, string> = { ...priorCursor.auditedEpochTurns };
    const nextAuditedEpochWatermarks: Record<string, AuditedEpochWatermark> = {
      ...(priorCursor.auditedEpochWatermarks ?? {}),
    };
    const dehydratedTurnsByRef = new Map<string, string>();
    const turnDigestLines: string[] = [];

    for (const epoch of this.#deps.stateStore.listEpochs()) {
      const priorWatermark = priorCursor.auditedEpochWatermarks?.[epoch.epochId];
      if (epoch.turnCount === 0) {
        nextAuditedEpochWatermarks[epoch.epochId] = { status: epoch.status, turnCount: 0 };
        continue;
      }
      if (priorWatermark !== undefined && priorWatermark.turnCount === epoch.turnCount) {
        nextAuditedEpochWatermarks[epoch.epochId] = { ...priorWatermark, status: epoch.status };
        continue;
      }

      let records;
      try {
        records = await this.#deps.journalStore.readJournal(epoch.epochId);
      } catch (error) {
        if (isErrnoCode(error, "ENOENT")) continue;
        throw error;
      }

      const turns = resolveTurns(records).filter((t) => t.status === "completed");
      const lastSeenTurnId = priorCursor.auditedEpochTurns[epoch.epochId];
      const foundIdx = lastSeenTurnId ? turns.findIndex((t) => t.turnId === lastSeenTurnId) : -1;
      const freshTurns = foundIdx >= 0 ? turns.slice(foundIdx + 1) : turns;
      const customSpecs = this.#deps.resolveCustomSpecs?.(epoch.binding.provider);

      for (const t of freshTurns) {
        const ref = `turn:${epoch.botId}/${t.turnId}`;
        const anatomy = analyzeTurn(t, epoch.binding.provider);
        const stubs = buildMechanicalToolStubsFromParts(anatomy.parts, customSpecs);
        const steers = anatomy.parts.filter((p) => p.kind === "steer").map((p) => `Steer: ${p.text}`);
        const answer = anatomy.finalAnswers.map((a) => a.text).join("\n");
        dehydratedTurnsByRef.set(
          ref,
          [
            `[${ref}] (${t.at})`,
            `User: ${anatomy.userInput.text}`,
            ...steers,
            ...(stubs.length > 0 ? [`Tools: ${stubs.join(" | ")}`] : []),
            ...(t.digest ? [`Digest: ${t.digest}`] : []),
            `Assistant: ${answer}`,
          ].join("\n"),
        );
        turnDigestLines.push(
          `- ${ref}: User=${JSON.stringify(anatomy.userInput.text.slice(0, 120))}${steers.length > 0 ? ` [${steers.length} mid-turn steers]` : ""}`,
        );
      }

      const latestTurnId = turns.at(-1)?.turnId ?? lastSeenTurnId;
      if (latestTurnId) nextAuditedEpochTurns[epoch.epochId] = latestTurnId;
      nextAuditedEpochWatermarks[epoch.epochId] = {
        status: epoch.status,
        turnCount: epoch.turnCount,
        ...(latestTurnId ? { lastTurnId: latestTurnId } : {}),
      };
    }

    return { dehydratedTurnsByRef, nextAuditedEpochTurns, nextAuditedEpochWatermarks, turnDigestLines };
  }

  #createMaintenanceToolPack(options: {
    readonly allowedInboxFiles: ReadonlySet<string>;
    readonly archiveRoot: string;
    readonly dehydratedTurnsByRef: ReadonlyMap<string, string>;
    readonly tracker: { modifiedFiles: Set<string>; removedNotes: Set<string> };
  }): ToolPack {
    const { allowedInboxFiles, archiveRoot, dehydratedTurnsByRef, tracker } = options;
    const memoryStore = this.#deps.memoryStore;
    const PosInt = Schema.Int.check(Schema.isGreaterThanOrEqualTo(1));
    const definitions: LocalToolDefinition[] = [
      defineTool({
        name: "read_memory",
        capability: "personal_memory",
        mutability: "read_only",
        description: "Read a managed file inside memory/ ('MEMORY.md', 'user.md', 'topics/*.md', or 'inbox/*.md').",
        parameters: Schema.Struct({
          path: Schema.NonEmptyString,
          start_line: Schema.optionalKey(PosInt),
          end_line: Schema.optionalKey(PosInt),
        }),
      }),
      defineTool({
        name: "inspect_turn",
        capability: "personal_memory",
        mutability: "read_only",
        description: "Inspect the dehydrated transcript of a specific turn ('turn:<botId>/<turnId>').",
        parameters: Schema.Struct({ turn_ref: Schema.NonEmptyString }),
      }),
      defineTool({
        name: "read_board_archive",
        capability: "personal_memory",
        mutability: "read_only",
        description: "Read an archived working-board log inside board/archive/ (e.g. '2026-11' or '2026-11.md').",
        parameters: Schema.Struct({ month: Schema.NonEmptyString }),
      }),
      defineTool({
        name: "write_memory_file",
        capability: "personal_memory",
        mutability: "state_mutating",
        description:
          "Atomically write 'MEMORY.md' (neutral router <= 200 lines), 'user.md', or 'topics/<slug>.md' (requires frontmatter kind: 'topic'|'rubric' and single-line summary <= 120 chars).",
        parameters: Schema.Struct({ path: Schema.NonEmptyString, content: Schema.NonEmptyString }),
      }),
      defineTool({
        name: "remove_inbox_note",
        capability: "personal_memory",
        mutability: "state_mutating",
        description: "Remove a consolidated note from 'inbox/<filename>.md' captured in the pre-Dream snapshot.",
        parameters: Schema.Struct({ path: Schema.NonEmptyString }),
      }),
    ];

    return {
      name: "dream-maintenance",
      definitions,
      async execute(name, args): Promise<JsonObject> {
        try {
          if (name === "read_memory") {
            return await memoryStore.readSpan(String(args.path ?? ""), {
              actor: "dream",
              ...(typeof args.start_line === "number" ? { startLine: args.start_line } : {}),
              ...(typeof args.end_line === "number" ? { endLine: args.end_line } : {}),
            });
          }
          if (name === "inspect_turn") {
            const ref = String(args.turn_ref ?? "").trim();
            const text = dehydratedTurnsByRef.get(ref);
            return text
              ? { ok: true, turn_ref: ref, content: text }
              : { ok: false, error: { code: "not_found", message: `Turn '${ref}' not in current Dream window` } };
          }
          if (name === "read_board_archive") {
            const rawMonth = String(args.month ?? "").trim();
            const filename = rawMonth.endsWith(".md") ? rawMonth : `${rawMonth}.md`;
            const target = await resolveContainedSandboxPath(archiveRoot, [filename]);
            return { ok: true, archive: filename, content: await readFile(target, "utf8") };
          }
          if (name === "write_memory_file") {
            const res = await memoryStore.writeManagedFile(String(args.path ?? ""), String(args.content ?? ""));
            tracker.modifiedFiles.add(res.path);
            return { ok: true, path: res.path, line_count: res.lineCount, byte_length: res.byteLength };
          }
          if (name === "remove_inbox_note") {
            const targetPath = String(args.path ?? "").trim();
            const normalized = targetPath.startsWith("inbox/") ? targetPath : `inbox/${targetPath}`;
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
          return { ok: false, error: { code: "unknown_tool", message: `Unknown Dream tool '${name}'` } };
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
    return { provider: profile.provider, api: profile.api, model: profile.model } as SessionBinding;
  }
}

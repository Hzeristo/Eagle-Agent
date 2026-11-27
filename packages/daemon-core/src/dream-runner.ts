import { randomUUID } from "node:crypto";
import { mkdir, open, readdir, readFile, rm, stat } from "node:fs/promises";
import path from "node:path";
import {
  analyzeTurn,
  buildMechanicalToolStubsFromParts,
  composeLocalToolHost,
  isErrnoCode,
  resolveTurns,
  type LocalToolDefinition,
  type RunBackend,
  type SessionBinding,
  type TokenUsage,
  type ToolPack,
} from "@mas-chat/protocol";
import type { AppConfig } from "@mas-chat/config";
import {
  resolveContainedSandboxPath,
  writeTextAtomically,
  type MemoryStore,
} from "@mas-chat/memory";
import type {
  FrictionEventRecord,
  RunJournalStore,
  StateStore,
} from "@mas-chat/storage";
import { DaemonKernelError } from "./errors.js";
import { estimateUsageCostUsd, type ModelRateCard } from "./pricing.js";
import type { KernelEventBus } from "./trigger-bus.js";

interface DreamCursorState {
  readonly auditedArchiveFiles?: Readonly<Record<string, number>>;
  readonly auditedEpochTurns: Readonly<Record<string, string>>;
  readonly lastDreamAt: string;
  readonly lastDreamId: string;
}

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
  readonly stateStore: StateStore;
}

const DREAM_SYSTEM_INSTRUCTIONS = `You are the offline Memory Consolidation & Cascading State Adjudication engine (Dream).
Consolidate recent dehydrated conversation turns, inbox notes, archived working-board sections, and human interaction friction events into the 4-layer Markdown memory sandbox:

1. Original Terms & Epistemic Structure: preserve user-coined concepts and phrasing verbatim; record conditions, counter-examples, and verified EntityRef citations (\`turn:<bot>/<turn>\`, \`doc:<id>#L...\`, \`archive:<YYYY-MM>#<slug>\`).
2. Cascading State Adjudication (Explicit & Implicit Invalidation): when user facts, architecture premises, or preferences changed, inspect \`user.md\` and \`topics/*.md\` and update or remove stale downstream assumptions so outdated conclusions never coexist alongside current truth.
3. Post-Rejection Restraint: distill \`step_preempted\`, \`turn_coalesced\`, \`board_user_override\`, and dismissed deliverables into explicit restraint boundaries.
4. Prune Zero-Hit Dead Weight & Maintain Neutral Router: prune obsolete entries with zero \`recall_hit\` utility; keep \`MEMORY.md\` strictly <= 200 lines as a purely neutral 1-hop navigation router (zero personal preference spoilers or style directives in \`MEMORY.md\`); ensure every \`topics/*.md\` has frontmatter \`kind: "topic" | "rubric"\` and single-line \`summary\` (<= 120 chars); remove consolidated \`inbox/*.md\` notes via \`remove_inbox_note\`.
Anchor all relative dates to explicit ISO \`YYYY-MM-DD\` dates.`;

function createDreamMaintenanceToolPack(
  memoryStore: MemoryStore,
  archiveRoot: string,
  dehydratedTurnsByRef: ReadonlyMap<string, string>,
  tracker: { modifiedFiles: Set<string>; removedNotes: Set<string> },
): ToolPack {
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
          path: { type: "string" },
          start_line: { type: "integer" },
          end_line: { type: "integer" },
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
          turn_ref: { type: "string" },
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
          month: { type: "string" },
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
          path: { type: "string" },
          content: { type: "string" },
        },
        required: ["path", "content"],
      },
    },
    {
      name: "remove_inbox_note",
      capability: "personal_memory",
      mutability: "state_mutating",
      description:
        "Remove a consolidated note from 'inbox/<filename>.md' after folding its signal into user.md or topics/*.md.",
      parameters: {
        type: "object",
        additionalProperties: false,
        properties: {
          path: { type: "string" },
        },
        required: ["path"],
      },
    },
  ];

  return {
    name: "dream-maintenance",
    definitions,
    async execute(name, args): Promise<import("@mas-chat/protocol").JsonObject> {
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
          const targetPath = typeof args.path === "string" ? args.path : "";
          const normalized = targetPath.startsWith("inbox/")
            ? targetPath
            : `inbox/${targetPath}`;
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

/**
 * Manual `Dream` Consolidation Engine (`docs/agent-memory-design.md` §5):
 * - Acquires exclusive `memory/.dream/dream.lock`;
 * - Harvests dehydrated turns, `inbox/*.md`, `board/archive/*.md`, and `state.sqlite` `friction_events` + `recall_hit` counts;
 * - Reuses `RunJournalStore` via ephemeral run registration (zero legacy v3 `SessionStore` or duplicate SDK clients);
 * - Takes pre-write snapshot backup and automatically rolls back on unhandled failure;
 * - Appends transparent `TokenUsage` & file manifest to `memory/.dream/ledger.jsonl` and `usage_ledger`.
 */
export class DreamRunner {
  readonly #deps: DreamRunnerDependencies;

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
    if (this.#deps.config.daemon.autoDream === "off" && !options?.force) {
      throw new DaemonKernelError(
        "dream_disabled",
        "Dream consolidation is disabled via MAS_CHAT_AUTO_DREAM=off",
      );
    }

    await this.#deps.memoryStore.initialize();
    const dreamDir = path.join(this.#deps.memoryStore.memoryRoot, ".dream");
    await mkdir(dreamDir, { recursive: true });
    const lockPath = path.join(dreamDir, "dream.lock");

    let lockHandle;
    try {
      lockHandle = await open(lockPath, "wx", 0o600);
      await lockHandle.writeFile(
        `${JSON.stringify({ pid: process.pid, startedAt: this.#now().toISOString() })}\n`,
        "utf8",
      );
    } catch (error) {
      if (isErrnoCode(error, "EEXIST")) {
        throw new DaemonKernelError(
          "dream_locked",
          "Another Dream consolidation run is already holding memory/.dream/dream.lock",
        );
      }
      throw error;
    } finally {
      if (lockHandle) await lockHandle.close();
    }

    const dreamId = `dream-${randomUUID().slice(0, 8)}`;
    const now = this.#now();
    const todayIso = now.toISOString().slice(0, 10);

    try {
      const statePath = path.join(dreamDir, "state.json");
      let priorCursor: DreamCursorState = {
        lastDreamAt: "1970-01-01T00:00:00.000Z",
        lastDreamId: "none",
        auditedEpochTurns: {},
        auditedArchiveFiles: {},
      };
      try {
        priorCursor = JSON.parse(
          await readFile(statePath, "utf8"),
        ) as DreamCursorState;
      } catch (error) {
        if (!isErrnoCode(error, "ENOENT")) throw error;
      }

      // 1. Harvest dehydrated turns, inbox notes, board archives, friction_events, & recall_hit telemetry
      const nextAuditedEpochTurns: Record<string, string> = {
        ...priorCursor.auditedEpochTurns,
      };
      const dehydratedTurnsByRef = new Map<string, string>();
      const turnDigestLines: string[] = [];

      for (const epoch of this.#deps.stateStore.listEpochs()) {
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
        const startIdx = lastSeenTurnId
          ? turns.findIndex((t) => t.turnId === lastSeenTurnId) + 1
          : 0;
        const freshTurns = startIdx >= 0 ? turns.slice(startIdx) : turns;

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

        if (turns.length > 0) {
          nextAuditedEpochTurns[epoch.epochId] = turns.at(-1)!.turnId;
        }
      }

      const archiveRoot = path.join(this.#deps.dataDirectory, "board", "archive");
      const nextAuditedArchiveFiles: Record<string, number> = {
        ...(priorCursor.auditedArchiveFiles ?? {}),
      };
      const archivedBoardLines = await this.#harvestBoardArchives(
        archiveRoot,
        priorCursor.auditedArchiveFiles ?? {},
        nextAuditedArchiveFiles,
      );

      const memIndex = await this.#deps.memoryStore.inspectIndex();
      const rawUnconsumed = this.#deps.stateStore.listUnconsumedFrictionEvents(500);
      const allUnconsumedIds = rawUnconsumed.map((ev) => ev.eventId);
      const unconsumedFriction = rawUnconsumed
        .filter((ev) => ev.kind !== "recall_hit")
        .slice(0, 200);
      const recallHitCounts = this.#deps.stateStore.getRecallHitCounts();

      // Stage 1: Snapshot backup before any write
      const { snapshotId } = await this.#deps.memoryStore.createSnapshot(dreamId);
      const tracker = {
        modifiedFiles: new Set<string>(),
        removedNotes: new Set<string>(),
      };

      const binding = options?.binding ?? this.#resolveDefaultDreamBinding();
      let dreamUsage: TokenUsage | undefined;

      if (this.#deps.resolveBackend) {
        const scratchRunDir = path.join(dreamDir, "runs", dreamId);
        const unregisterRun = this.#deps.journalStore.registerEphemeralRun(
          dreamId,
          scratchRunDir,
        );
        try {
          await this.#deps.journalStore.createRunJournal(dreamId, binding, {
            directory: scratchRunDir,
            now,
          });
          const snapshot = await this.#deps.journalStore.inspectRun(dreamId);
          const backend = this.#deps.resolveBackend(binding);
          const pack = createDreamMaintenanceToolPack(
            this.#deps.memoryStore,
            archiveRoot,
            dehydratedTurnsByRef,
            tracker,
          );
          const toolHost = composeLocalToolHost([pack], {
            actor: "dream",
            actorId: dreamId,
            allowedCapabilities: ["personal_memory"],
          });

          const promptPacket = this.#buildDreamBriefPacket({
            todayIso,
            turnDigestLines,
            archivedBoardLines,
            memIndex,
            unconsumedFriction,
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

          let terminalStatus = "completed";
          for await (const ev of execution.events) {
            if (ev.kind === "terminal") {
              terminalStatus = ev.status;
            }
          }
          if (terminalStatus === "failed" || terminalStatus === "cancelled") {
            await this.#deps.memoryStore.restoreSnapshot(snapshotId);
            throw new Error(
              `Dream backend terminated with status '${terminalStatus}'`,
            );
          }

          const dreamRecords = await this.#deps.journalStore.readJournal(dreamId);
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

      // Stage 4: Seal cursor, consume friction events, and append ledger.jsonl
      this.#deps.stateStore.markFrictionEventsConsumed(
        allUnconsumedIds,
        dreamId,
      );

      const nextCursor: DreamCursorState = {
        lastDreamAt: now.toISOString(),
        lastDreamId: dreamId,
        auditedEpochTurns: nextAuditedEpochTurns,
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
        consumedFrictionCount: unconsumedFriction.length,
        ...(dreamUsage ? { usage: dreamUsage } : {}),
      };
      const ledgerHandle = await open(ledgerPath, "a", 0o600);
      try {
        await ledgerHandle.writeFile(`${JSON.stringify(ledgerEntry)}\n`, "utf8");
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
        consumedFrictionCount: unconsumedFriction.length,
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
      await rm(lockPath, { force: true });
    }
  }

  async #harvestBoardArchives(
    archiveRoot: string,
    priorSizes: Readonly<Record<string, number>>,
    nextSizes: Record<string, number>,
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
      const info = await stat(fullPath);
      const priorSize = priorSizes[fileName] ?? 0;
      nextSizes[fileName] = info.size;
      if (info.size <= priorSize) continue;

      const raw = await readFile(fullPath, "utf8");
      const deltaSlice = priorSize > 0 ? raw.slice(priorSize) : raw;
      const month = fileName.slice(0, -3);
      const headings = [...deltaSlice.matchAll(/^##\s+(.+)$/gm)].map((m) =>
        m[1]!.trim(),
      );
      lines.push(
        `- archive:${month} (+${info.size - priorSize} bytes): ${headings.length > 0 ? headings.join(" | ") : "archived board section"}`,
      );
    }
    return lines;
  }

  #resolveDefaultDreamBinding(): SessionBinding {
    const selected = this.#deps.config.selectedBackend ?? "openai";
    const profile = this.#deps.config.providers[selected];
    return {
      provider: profile.provider,
      api: profile.api,
      model: profile.model,
    } as SessionBinding;
  }

  #buildDreamBriefPacket(input: {
    archivedBoardLines: readonly string[];
    memIndex: Awaited<ReturnType<MemoryStore["inspectIndex"]>>;
    recallHitCounts: ReadonlyMap<string, number>;
    todayIso: string;
    turnDigestLines: readonly string[];
    unconsumedFriction: readonly FrictionEventRecord[];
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
}

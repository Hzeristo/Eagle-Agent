import {
  appendFile,
  mkdtemp,
  readFile,
  rm,
  stat,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

import { afterEach, describe, expect, it, vi } from "vitest";

import {
  inspectSessionContext,
  JOURNAL_SCHEMA_VERSION,
  normalizeTokenUsage,
  resolveTurns,
  type JsonObject,
  type RunConfigurationSnapshot,
} from "@mas-chat/protocol";

import {
  parseJournal,
  SessionStore,
  type HistoricalJournalRecord,
} from "./index.js";

import * as journalBoundary from "./parse-journal.js";

const temporaryDirectories: string[] = [];

async function temporaryStore(): Promise<SessionStore> {
  const directory = await mkdtemp(path.join(tmpdir(), "mas-chat-storage-"));
  temporaryDirectories.push(directory);
  return new SessionStore(directory);
}

const configuration: RunConfigurationSnapshot = {
  model: "gpt-6-astra",
  background: true,
  stream: true,
  store: false,
  instructions: "test",
  reasoning: { effort: "max", summary: "auto", context: "all_turns" },
  text: { verbosity: "medium" },
  tools: [{ type: "web_search" }],
  include: ["reasoning.encrypted_content", "web_search_call.action.sources"],
};

afterEach(async () => {
  vi.restoreAllMocks();
  SessionStore.closeAll();
  await Promise.all(
    temporaryDirectories
      .splice(0)
      .map((directory) => rm(directory, { recursive: true, force: true })),
  );
});

describe("session turns.jsonl, inflight.json write tiering, and SQLite index", () => {
  it.each([
    {
      provider: "gemini",
      api: "interactions",
      background: false,
      store: false,
      accepted: true,
    },
    {
      provider: "gemini",
      api: "interactions",
      background: true,
      store: true,
      accepted: true,
    },
    {
      provider: "openai",
      api: "responses",
      background: true,
      store: true,
      accepted: false,
    },
  ] as const)(
    "enforces $provider background=$background store=$store at its storage boundary",
    async (mode) => {
      const store = await temporaryStore();
      const binding =
        mode.provider === "gemini"
          ? ({
              provider: "gemini",
              api: "interactions",
              model: "gemini-4-argon",
            } as const)
          : ({
              provider: "openai",
              api: "responses",
              model: "gpt-6-astra",
            } as const);
      await store.createSession("session", binding);
      const attempt = store.beginTurn("session", "turn", [], {
        ...configuration,
        background: mode.background,
        store: mode.store,
      });
      if (!mode.accepted) {
        await expect(attempt).rejects.toThrow("request configuration");
        return;
      }
      await attempt;
      const reopening = new SessionStore(store.rootDirectory).inspectSession(
        "session",
      );
      await expect(reopening).resolves.toMatchObject({
        metadata: { activeTurnId: "turn" },
      });
    },
  );

  it("writes zero streaming deltas to disk, seals 1 line per turn in turns.jsonl, and unlinks inflight.json", async () => {
    const store = await temporaryStore();
    await store.createSession("session-1", {
      provider: "openai",
      api: "responses",
      model: "gpt-6-astra",
    });

    await store.beginTurn(
      "session-1",
      "turn-1",
      [{ type: "message", role: "user", content: "Hello" }],
      configuration,
    );
    const inflightFile = store.inflightPath("session-1");
    const milestone1 = await readFile(inflightFile, "utf8");
    expect(JSON.parse(milestone1)).toMatchObject({
      turnId: "turn-1",
      status: "queued",
      lastSequenceNumber: -1,
    });

    // Milestone 2: acquiring responseId flushes inflight.json once so crash attach works.
    await store.checkpointTurn("session-1", "turn-1", {
      responseId: "resp-1",
      status: "in_progress",
      sequenceNumber: 0,
    });
    const milestone2 = await readFile(inflightFile, "utf8");
    expect(JSON.parse(milestone2)).toMatchObject({
      responseId: "resp-1",
      status: "in_progress",
      lastSequenceNumber: 0,
    });

    // Streaming 50 deltas in memory does NOT rewrite inflight.json or touch turns.jsonl!
    for (let seq = 1; seq <= 50; seq += 1) {
      await store.checkpointTurn("session-1", "turn-1", {
        responseId: "resp-1",
        status: "in_progress",
        sequenceNumber: seq,
        reducedItems: [
          {
            id: "msg",
            type: "message",
            role: "assistant",
            content: [{ type: "output_text", text: `chunk-${seq}` }],
          },
        ],
      });
    }
    expect(await readFile(inflightFile, "utf8")).toBe(milestone2);
    expect((await store.getMetadata("session-1")).lastSequenceNumber).toBe(50);

    // Explicit flush on disconnect persists the latest cursor once.
    await store.flushTurn("session-1", "turn-1");
    expect(JSON.parse(await readFile(inflightFile, "utf8"))).toMatchObject({
      lastSequenceNumber: 50,
    });

    // Sealing turn writes 1 line to turns.jsonl and deletes inflight.json!
    await store.recordTurnOutput("session-1", "turn-1", {
      responseId: "resp-1",
      status: "completed",
      items: [
        {
          id: "msg",
          type: "message",
          role: "assistant",
          phase: "final_answer",
          content: [{ type: "output_text", text: "Final answer" }],
        },
      ],
    });

    await expect(stat(inflightFile)).rejects.toMatchObject({ code: "ENOENT" });
    const rawJournal = await readFile(store.journalPath("session-1"), "utf8");
    const lines = rawJournal.trim().split("\n");
    expect(lines).toHaveLength(2); // session.created + 1 turn.committed!
    expect(lines.map((line) => (JSON.parse(line) as JsonObject).kind)).toEqual([
      "session.created",
      "turn.committed",
    ]);

    const metadata = await store.getMetadata("session-1");
    expect(metadata).toMatchObject({
      status: "completed",
      responseId: "resp-1",
      lastSequenceNumber: 50,
    });
    expect(metadata.activeTurnId).toBeUndefined();
  });

  it("serves session list & metadata from SQLite without parsing turns.jsonl, and self-heals if index.sqlite is deleted", async () => {
    const store = await temporaryStore();
    await store.createSession(
      "s-jp",
      { provider: "gemini", api: "interactions", model: "gemini-4-argon" },
      new Date("2026-11-20T00:00:00Z"),
    );
    await store.beginTurn(
      "s-jp",
      "t1",
      [
        {
          type: "user_input",
          content: [{ type: "text", text: "冬馬かずさと雪菜の対比を分析して" }],
        },
      ],
      { ...configuration, background: true, store: true },
    );
    await store.recordTurnOutput("s-jp", "t1", {
      responseId: "task-1",
      status: "completed",
      items: [
        {
          type: "model_output",
          content: [
            {
              type: "text",
              text: "ストラスブールの空港で冬馬曜子が語った言葉が決定打となった。",
            },
          ],
        },
      ],
    });
    await store.setSessionTitle("s-jp", "冬马与雪菜对位考", "auto");
    store.close();

    // Reopen fresh process: listSessionSummaries & getMetadata hit SQLite in O(1) with ZERO parseJournal calls!
    const reopened = new SessionStore(store.rootDirectory);
    const parseSpy = vi.spyOn(journalBoundary, "parseJournal");

    const summaries = await reopened.listSessionSummaries();
    expect(summaries).toHaveLength(1);
    expect(summaries[0]).toMatchObject({
      sessionId: "s-jp",
      title: "冬马与雪菜对位考",
      preview: "冬馬かずさと雪菜の対比を分析して",
      status: "completed",
    });
    const meta = await reopened.getMetadata("s-jp");
    expect(meta.title).toBe("冬马与雪菜对位考");
    expect(parseSpy).not.toHaveBeenCalled();

    // Trigram FTS5 (>= 3 chars) and 2-char CJK LIKE fallback both hit accurately!
    const trigramHits = await reopened.searchTurns("ストラスブール");
    expect(trigramHits).toHaveLength(1);
    expect(trigramHits[0]).toMatchObject({
      sessionId: "s-jp",
      turnId: "t1",
      title: "冬马与雪菜对位考",
    });

    const twoCharHits = await reopened.searchTurns("雪菜");
    expect(twoCharHits).toHaveLength(1);
    expect(twoCharHits[0]?.turnId).toBe("t1");

    // Delete index.sqlite (and WAL/SHM) on disk -> store automatically rebuilds from turns.jsonl!
    reopened.close();
    await rm(store.indexPath, { force: true });
    await rm(`${store.indexPath}-wal`, { force: true });
    await rm(`${store.indexPath}-shm`, { force: true });

    const healed = new SessionStore(store.rootDirectory);
    const rebuiltList = await healed.listSessionSummaries();
    expect(rebuiltList).toHaveLength(1);
    expect(rebuiltList[0]?.title).toBe("冬马与雪菜对位考");
    expect(await healed.searchTurns("冬馬かずさ")).toHaveLength(1);
  });

  it("rejects a stale turn's writes after a new turn takes ownership", async () => {
    const store = await temporaryStore();
    await store.createSession("session", {
      provider: "openai",
      api: "responses",
      model: "gpt-6-astra",
    });
    await store.beginTurn("session", "old", [], configuration);
    await store.stopTurn("session", "old");
    await store.beginTurn("session", "new", [], configuration);
    const before = await store.readJournal("session");

    await expect(
      store.checkpointTurn("session", "old", {
        responseId: "response",
        status: "completed",
        sequenceNumber: 1,
      }),
    ).rejects.toThrow("not active");
    await expect(
      store.recordTurnOutput("session", "old", {
        responseId: "response",
        status: "completed",
        items: [],
      }),
    ).rejects.toThrow("not active");
    expect(
      await store.failTurnIfActive("session", "old", {
        name: "Stale",
        message: "stale",
      }),
    ).toBeUndefined();
    expect(
      await store.abortTurnIfActive("session", "old", {
        name: "Stale",
        message: "stale",
      }),
    ).toBeUndefined();
    expect(await store.readJournal("session")).toEqual(before);
    expect((await store.getMetadata("session")).activeTurnId).toBe("new");
  });

  it("rejects broken record references at the disk boundary", async () => {
    const store = await temporaryStore();
    await store.createSession("session", {
      provider: "openai",
      api: "responses",
      model: "gpt-6-astra",
    });
    await store.beginTurn("session", "turn", [], configuration);
    await store.recordTurnOutput("session", "turn", {
      responseId: "r1",
      status: "completed",
      items: [],
    });
    const text = await readFile(store.journalPath("session"), "utf8");
    const records = text.trim().split("\n");
    const committed = JSON.parse(records[1]!) as JsonObject;
    expect(() => parseJournal(text + records[1] + "\n", "session")).toThrow(
      "duplicate commit",
    );
    committed.lineage = { parentTurnId: "missing" };
    expect(() =>
      parseJournal(
        records[0] + "\n" + JSON.stringify(committed) + "\n",
        "session",
      ),
    ).toThrow("unknown parent");
    expect(() => parseJournal(text, "another-session")).toThrow(
      "contains record",
    );
  });

  it("moves an idle session into the archive directory and excludes it from default search", async () => {
    const store = await temporaryStore();
    await store.createSession("to-archive", {
      provider: "openai",
      api: "responses",
      model: "gpt-6-astra",
    });
    await store.beginTurn(
      "to-archive",
      "t1",
      [{ role: "user", content: "Archive searchable phrase" }],
      configuration,
    );
    await store.recordTurnOutput("to-archive", "t1", {
      status: "completed",
      items: [],
    });

    await store.archiveSession("to-archive");

    await expect(
      stat(path.join(store.sessionsDirectory, "to-archive")),
    ).rejects.toMatchObject({ code: "ENOENT" });
    await expect(
      stat(store.sessionDirectory("to-archive", true)),
    ).resolves.toBeTruthy();
    const listed = await store.listSessionSummaries();
    expect(listed).toHaveLength(1);
    expect(listed[0]).toMatchObject({
      archived: true,
      sessionId: "to-archive",
    });
    expect(await store.searchTurns("searchable phrase")).toHaveLength(0);
    expect(
      await store.searchTurns("searchable phrase", {
        includeArchived: true,
      }),
    ).toHaveLength(1);
  });

  it("lists and searches sessions in pure CQS read mode without creating directories or format.json", async () => {
    const parent = await mkdtemp(path.join(tmpdir(), "mas-chat-cqs-"));
    temporaryDirectories.push(parent);
    const untouchedRoot = path.join(parent, "uninitialized-data-dir");
    const empty = new SessionStore(untouchedRoot);

    expect(await empty.listSessionSummaries()).toEqual([]);
    expect(await empty.querySessions()).toEqual([]);
    expect(await empty.searchTurns("anything")).toEqual([]);
    // Pure CQS: read queries must NOT create rootDirectory, format.json, or index.sqlite!
    await expect(stat(untouchedRoot)).rejects.toMatchObject({
      code: "ENOENT",
    });

    const store = await temporaryStore();
    await store.createSession(
      "older",
      { provider: "openai", api: "responses", model: "gpt-6-astra" },
      new Date("2026-09-20T00:00:00Z"),
    );
    await store.createSession(
      "newer",
      { provider: "openai", api: "responses", model: "gpt-6-astra" },
      new Date("2026-09-21T00:00:00Z"),
    );

    const sessions = await store.listSessionSummaries();
    expect(sessions.map((session) => session.sessionId)).toEqual([
      "newer",
      "older",
    ]);
    expect(sessions[0]).toMatchObject({
      status: "idle",
      archived: false,
    });
  });

  it("preserves sequence zero after rebuilding an unsequenced bootstrap across reopen", async () => {
    const store = await temporaryStore();
    await store.createSession("session-1", {
      provider: "openai",
      api: "responses",
      model: "gpt-6-astra",
    });
    await store.beginTurn(
      "session-1",
      "turn-1",
      [{ role: "user", content: "Hello" }],
      configuration,
    );
    await store.checkpointTurn("session-1", "turn-1", {
      responseId: "resp-1",
      status: "in_progress",
    });
    store.close();

    const reopened = new SessionStore(store.rootDirectory);
    expect(
      (await reopened.inspectSession("session-1")).metadata.lastSequenceNumber,
    ).toBe(-1);
    expect((await reopened.getMetadata("session-1")).lastSequenceNumber).toBe(
      -1,
    );

    await reopened.checkpointTurn("session-1", "turn-1", {
      responseId: "resp-1",
      status: "in_progress",
      sequenceNumber: 0,
      flush: true,
    });
    expect((await reopened.getMetadata("session-1")).lastSequenceNumber).toBe(
      0,
    );
  });

  it("creates an independent session from completed native history", async () => {
    const store = await temporaryStore();
    await store.createSession("source", {
      provider: "openai",
      api: "responses",
      model: "gpt-6-astra",
    });
    await store.beginTurn(
      "source",
      "turn-1",
      [{ type: "message", role: "user", content: "Hello" }],
      configuration,
      { parentTurnId: null },
    );
    await store.recordTurnOutput("source", "turn-1", {
      responseId: "resp-1",
      status: "completed",
      items: [
        { id: "message-1", type: "message", role: "assistant", content: [] },
      ],
    });
    const sourceRecords = await store.readJournal("source");
    const history = sourceRecords.filter(
      (record): record is HistoricalJournalRecord =>
        record.kind === "turn.committed",
    );

    await store.createSessionFromHistory(
      "forked",
      history,
      { sourceSessionId: "source", sourceTurnId: "turn-1" },
      { provider: "openai", api: "responses", model: "gpt-6-astra" },
      new Date("2026-09-26T00:00:00Z"),
    );

    const snapshot = await store.inspectSession("forked");
    expect(snapshot.metadata).toMatchObject({
      sessionId: "forked",
      status: "completed",
      fork: { sourceSessionId: "source", sourceTurnId: "turn-1" },
    });
    expect(snapshot.metadata.activeTurnId).toBeUndefined();
    expect(snapshot.records).toHaveLength(2);
    expect(snapshot.records.map((record) => record.sessionId)).toEqual([
      "forked",
      "forked",
    ]);
  });

  it("ignores only a torn final JSONL line", async () => {
    const complete =
      JSON.stringify({
        schemaVersion: JOURNAL_SCHEMA_VERSION,
        kind: "session.created",
        sessionId: "s",
        at: "2026-09-20T00:00:00.000Z",
        binding: { provider: "openai", api: "responses", model: "test-model" },
      }) + "\n";
    expect(parseJournal(`${complete}{"schemaVersion":`)).toHaveLength(1);
    expect(() => parseJournal(`${complete}{bad}\n`)).toThrow();
    expect(() =>
      parseJournal(
        complete.replace('"api":"responses"', '"api":"interactions"'),
      ),
    ).toThrow("Invalid persisted session binding");

    const store = await temporaryStore();
    await store.createSession("session-torn", {
      provider: "openai",
      api: "responses",
      model: "gpt-6-astra",
    });
    await appendFile(store.journalPath("session-torn"), '{"kind":', "utf8");
    expect(
      await new SessionStore(store.rootDirectory).readJournal("session-torn"),
    ).toHaveLength(1);
  });

  it("persists session.titled records, rebuilds metadata on reopen, and protects user titles from auto overwrite", async () => {
    const store = await temporaryStore();
    const createdAt = new Date("2026-11-20T00:00:00.000Z");
    await store.createSession(
      "titled-session",
      { provider: "gemini", api: "interactions", model: "gemini-4-argon" },
      createdAt,
    );

    const autoMeta = await store.setSessionTitle(
      "titled-session",
      "  初拟主题  ",
      "auto",
      { onlyIfNotUserTitled: true },
    );
    expect(autoMeta).toMatchObject({
      title: "初拟主题",
      titleSource: "auto",
      updatedAt: createdAt.toISOString(),
    });

    const userMeta = await store.setSessionTitle(
      "titled-session",
      "手动重命名主题",
      "user",
    );
    expect(userMeta).toMatchObject({
      title: "手动重命名主题",
      titleSource: "user",
    });

    const skippedAuto = await store.setSessionTitle(
      "titled-session",
      "晚到的自动标题",
      "auto",
      { onlyIfNotUserTitled: true },
    );
    expect(skippedAuto).toMatchObject({
      title: "手动重命名主题",
      titleSource: "user",
    });
    store.close();

    const reopened = new SessionStore(store.rootDirectory);
    expect(await reopened.getMetadata("titled-session")).toMatchObject({
      title: "手动重命名主题",
      titleSource: "user",
    });

    expect(() =>
      parseJournal(
        JSON.stringify({
          schemaVersion: JOURNAL_SCHEMA_VERSION,
          kind: "session.created",
          sessionId: "s",
          at: createdAt.toISOString(),
          binding: { provider: "gemini", api: "interactions", model: "m" },
        }) +
          "\n" +
          JSON.stringify({
            schemaVersion: JOURNAL_SCHEMA_VERSION,
            kind: "session.titled",
            sessionId: "s",
            at: createdAt.toISOString(),
            title: "   ",
            source: "auto",
          }) +
          "\n",
      ),
    ).toThrow("Invalid persisted session title");
  });

  it("persists turn.digest records and enforces the cold-watermark immutability lock", async () => {
    const store = await temporaryStore();
    await store.createSession("digest-session", {
      provider: "openai",
      api: "responses",
      model: "gpt-6-astra",
    });

    for (const [id, parentId] of [
      ["t1", null],
      ["t2", "t1"],
    ] as const) {
      await store.beginTurn(
        "digest-session",
        id,
        [{ role: "user", content: `Ask ${id}` }],
        configuration,
        { parentTurnId: parentId },
      );
      await store.recordTurnOutput("digest-session", id, {
        responseId: `resp-${id}`,
        status: "completed",
        items: [
          {
            id: `msg-${id}`,
            type: "message",
            role: "assistant",
            content: [{ type: "output_text", text: `Ans ${id}` }],
          },
        ],
      });
    }

    // Write digest on t2 before it is folded -> succeeds once, idempotent on repeat.
    expect(
      await store.setTurnDigest("digest-session", "t2", "  - 核查了第 10-80 行  "),
    ).toBe(true);
    expect(
      await store.setTurnDigest("digest-session", "t2", "- 重复写入应忽略"),
    ).toBe(false);

    // Turn t3 seals with foldedThroughTurnId = "t1", locking t1 in the cold zone.
    await store.beginTurn(
      "digest-session",
      "t3",
      [{ role: "user", content: "Ask t3" }],
      { ...configuration, foldedThroughTurnId: "t1" },
      { parentTurnId: "t2" },
    );
    await store.recordTurnOutput("digest-session", "t3", {
      responseId: "resp-t3",
      status: "completed",
      items: [],
    });

    // Late async digest for t1 MUST be rejected by the cold-watermark immutability lock!
    expect(
      await store.setTurnDigest(
        "digest-session",
        "t1",
        "- 迟到的预热不可篡改已冻结冷轮",
      ),
    ).toBe(false);

    const resolved = resolveTurns(await store.readJournal("digest-session"));
    expect(resolved.find((t) => t.turnId === "t1")?.digest).toBeUndefined();
    expect(resolved.find((t) => t.turnId === "t2")?.digest).toBe(
      "- 核查了第 10-80 行",
    );

    // Deleting index.sqlite and rebuilding preserves turn.digest from turns.jsonl.
    await store.rebuildIndex();
    const afterRebuild = resolveTurns(await store.readJournal("digest-session"));
    expect(afterRebuild.find((t) => t.turnId === "t2")?.digest).toBe(
      "- 核查了第 10-80 行",
    );
  });

  it("supports SQL-filtered querySessions, session-scoped searchTurns, and Symbol.dispose", async () => {
    const store = await temporaryStore();
    await store.createSession(
      "s-oa",
      { provider: "openai", api: "responses", model: "gpt-6-astra" },
      new Date("2026-11-25T00:00:00.000Z"),
    );
    await store.beginTurn(
      "s-oa",
      "oa-t1",
      [{ role: "user", content: "冬马和纱雪夜" }],
      configuration,
    );
    await store.recordTurnOutput("s-oa", "oa-t1", {
      status: "completed",
      items: [
        {
          id: "m1",
          type: "message",
          role: "assistant",
          content: [{ type: "output_text", text: "钢琴独奏" }],
        },
      ],
      now: new Date("2026-11-25T01:00:00.000Z"),
    });

    await store.createSession(
      "s-gm",
      { provider: "gemini", api: "interactions", model: "gemini-4-argon" },
      new Date("2026-11-26T00:00:00.000Z"),
    );
    await store.beginTurn(
      "s-gm",
      "gm-t1",
      [{ type: "user_input", content: [{ type: "text", text: "小木曾雪菜雪夜" }] }],
      { ...configuration, store: true },
    );
    await store.recordTurnOutput("s-gm", "gm-t1", {
      status: "completed",
      items: [
        { type: "model_output", content: [{ type: "text", text: "机场送别" }] },
      ],
      now: new Date("2026-11-26T01:00:00.000Z"),
    });

    expect(
      (await store.querySessions({ provider: "gemini" })).map((s) => s.sessionId),
    ).toEqual(["s-gm"]);
    expect(
      (
        await store.querySessions({
          updatedAfter: "2026-11-25T12:00:00.000Z",
        })
      ).map((s) => s.sessionId),
    ).toEqual(["s-gm"]);

    const allHits = await store.searchTurns("雪夜");
    expect(allHits).toHaveLength(2);
    const scopedHits = await store.searchTurns("雪夜", { sessionId: "s-oa" });
    expect(scopedHits.map((h) => h.turnId)).toEqual(["oa-t1"]);

    store[Symbol.dispose]();
  });

  it("accumulates slot-indexed interaction usage idempotently, preserves billed turns on cancel/fail, strips redundant response arrays, and aggregates sidecar billing", async () => {
    // Verify cross-provider arithmetic normalization invariant
    const oaUsage = normalizeTokenUsage(
      {
        input_tokens: 10_000,
        input_tokens_details: { cached_tokens: 8_000 },
        output_tokens: 1_500,
        output_tokens_details: { reasoning_tokens: 1_100 },
        total_tokens: 11_500,
      },
      "openai",
    );
    expect(oaUsage).toEqual({
      inputTokens: 10_000,
      cachedInputTokens: 8_000,
      visibleOutputTokens: 400,
      reasoningTokens: 1_100,
      toolUseTokens: 0,
      totalTokens: 11_500,
    });

    const gmUsage0 = normalizeTokenUsage(
      {
        total_input_tokens: 20_000,
        total_cached_tokens: 15_000,
        total_output_tokens: 120,
        total_thought_tokens: 880,
        total_tokens: 21_000,
      },
      "gemini",
    )!;
    const gmUsage1 = normalizeTokenUsage(
      {
        total_input_tokens: 35_000,
        total_cached_tokens: 28_000,
        total_output_tokens: 500,
        total_thought_tokens: 1_200,
        total_tokens: 36_700,
      },
      "gemini",
    )!;

    const store = await temporaryStore();
    await store.ensureFormat();
    const binding = {
      provider: "gemini",
      api: "interactions",
      model: "gemini-4-carbon",
    } as const;
    await store.createSession("s-bill", binding);

    // Turn 1: 2 interactions, with duplicate checkpoint replay on slot 0 + echoed steps on response
    await store.beginTurn(
      "s-bill",
      "t1",
      [{ type: "user_input", content: [{ type: "text", text: "Q1" }] }],
      { ...configuration, store: true },
    );
    await store.checkpointTurn("s-bill", "t1", {
      status: "in_progress",
      interactionIndex: 0,
      responseId: "int-0",
      usage: gmUsage0,
      flush: true,
    });
    // Replayed duplicate event on slot 0 must overwrite idempotently, never double-count
    await store.checkpointTurn("s-bill", "t1", {
      status: "in_progress",
      interactionIndex: 0,
      responseId: "int-0",
      usage: gmUsage0,
    });
    await store.beginInteraction(
      "s-bill",
      "t1",
      1,
      [{ type: "function_call", id: "c1", name: "baka_tsuki", arguments: {} }],
      { ...configuration, store: true },
    );
    await store.checkpointTurn("s-bill", "t1", {
      status: "completed",
      interactionIndex: 1,
      responseId: "int-1",
      usage: gmUsage1,
      flush: true,
    });
    await store.recordTurnOutput("s-bill", "t1", {
      interactionIndex: 1,
      responseId: "int-1",
      status: "completed",
      items: [{ type: "model_output", content: [{ type: "text", text: "A1" }] }],
      response: {
        id: "int-1",
        status: "completed",
        steps: [{ type: "model_output", content: [{ type: "text", text: "ECHO" }] }],
      },
    });

    await store.setSessionTitle("s-bill", "计费核查", "auto", {
      usage: {
        inputTokens: 400,
        cachedInputTokens: 0,
        visibleOutputTokens: 8,
        reasoningTokens: 92,
        toolUseTokens: 0,
        totalTokens: 500,
      },
    });
    await store.setTurnDigest("s-bill", "t1", "- 核查摘要", {
      usage: {
        inputTokens: 2_000,
        cachedInputTokens: 0,
        visibleOutputTokens: 150,
        reasoningTokens: 350,
        toolUseTokens: 0,
        totalTokens: 2_500,
      },
    });

    // Turn 2: Interaction 0 billed, then Interaction 1 cancelled locally via stopTurn
    await store.beginTurn(
      "s-bill",
      "t2-cancelled",
      [{ type: "user_input", content: [{ type: "text", text: "Q2" }] }],
      { ...configuration, store: true },
      { parentTurnId: "t1" },
    );
    await store.checkpointTurn("s-bill", "t2-cancelled", {
      status: "in_progress",
      interactionIndex: 0,
      responseId: "int-2a",
      usage: gmUsage0,
      flush: true,
    });
    await store.beginInteraction("s-bill", "t2-cancelled", 1, [], {
      ...configuration,
      store: true,
    });
    await store.stopTurn("s-bill", "t2-cancelled");

    // Turn 3: Continues from t1 (leaving t2-cancelled on an abandoned branch!)
    await store.beginTurn(
      "s-bill",
      "t3",
      [{ type: "user_input", content: [{ type: "text", text: "Q3" }] }],
      { ...configuration, store: true },
      { parentTurnId: "t1" },
    );
    await store.checkpointTurn("s-bill", "t3", {
      status: "completed",
      interactionIndex: 0,
      responseId: "int-3",
      usage: gmUsage0,
      flush: true,
    });
    await store.recordTurnOutput("s-bill", "t3", {
      interactionIndex: 0,
      responseId: "int-3",
      status: "completed",
      items: [{ type: "model_output", content: [{ type: "text", text: "A3" }] }],
    });

    const snap = await store.inspectSession("s-bill");
    const committedT1 = snap.records.find(
      (r): r is Extract<typeof r, { kind: "turn.committed" }> =>
        r.kind === "turn.committed" && r.turnId === "t1",
    );
    expect(committedT1?.response).toEqual({
      id: "int-1",
      status: "completed",
    });
    expect(committedT1?.usage).toEqual({
      interactions: [gmUsage0, gmUsage1],
      totals: {
        inputTokens: 55_000,
        cachedInputTokens: 43_000,
        visibleOutputTokens: 620,
        reasoningTokens: 2_080,
        toolUseTokens: 0,
        totalTokens: 57_700,
      },
    });

    const committedT2 = snap.records.find(
      (r): r is Extract<typeof r, { kind: "turn.committed" }> =>
        r.kind === "turn.committed" && r.turnId === "t2-cancelled",
    );
    expect(committedT2?.usage?.totals.totalTokens).toBe(21_000);

    const report = inspectSessionContext(snap.records, binding, {
      headTurnId: "t3",
    });
    expect(report.billing.branch.callCount).toBe(3);
    expect(report.billing.branch.totalTokens).toBe(57_700 + 21_000);
    expect(report.billing.abandoned.callCount).toBe(1);
    expect(report.billing.abandoned.totalTokens).toBe(21_000);
    expect(report.billing.sidecars.callCount).toBe(2);
    expect(report.billing.sidecars.totalTokens).toBe(500 + 2_500);
    expect(report.billing.sessionTotal.totalTokens).toBe(
      57_700 + 21_000 + 21_000 + 3_000,
    );

    store[Symbol.dispose]();
  });
});

import {
  appendFile,
  mkdtemp,
  readFile,
  rm,
  stat,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

import { afterEach, describe, expect, it, vi } from "vitest";

import type { JsonObject, RunConfigurationSnapshot } from "@mas-chat/protocol";

import {
  parseJournal,
  SessionStore,
  type HistoricalJournalRecord,
} from "./journal.js";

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
  await Promise.all(
    temporaryDirectories
      .splice(0)
      .map((directory) => rm(directory, { recursive: true, force: true })),
  );
});

describe("session journal", () => {
  it.each([
    { provider: "gemini", api: "interactions", background: false, store: false, accepted: true },
    { provider: "gemini", api: "interactions", background: true, store: true, accepted: true },
    { provider: "openai", api: "responses", background: true, store: true, accepted: false },
  ] as const)("reads $provider background=$background store=$store at its journal boundary", async (mode) => {
    const store = await temporaryStore();
    const binding = mode.provider === "gemini"
      ? { provider: "gemini", api: "interactions", model: "gemini-4-argon" } as const
      : { provider: "openai", api: "responses", model: "gpt-6-astra" } as const;
    await store.createSession("session", binding);
    await store.beginTurn("session", "turn", [], { ...configuration, background: mode.background, store: mode.store });
    const reopening = new SessionStore(store.rootDirectory).inspectSession("session");
    if (mode.accepted) await expect(reopening).resolves.toMatchObject({ metadata: { activeTurnId: "turn" } });
    else await expect(reopening).rejects.toThrow("request configuration");
  });

  it("validates a loaded session once across repeated reads and streaming writes", async () => {
    const original = await temporaryStore();
    await original.createSession("once", { provider: "openai", api: "responses", model: "gpt-6-astra" });
    const parse = vi.spyOn(journalBoundary, "parseJournal");
    const store = new SessionStore(original.rootDirectory);
    const initial = await store.inspectSession("once");
    await store.readJournal("once");
    await store.getMetadata("once");
    await store.listSessionSnapshots();
    await store.beginTurn("once", "turn", [{ role: "user", content: "Hello" }], configuration);
    await recordOpenAIEvent(store, "once", "turn", "response", {
      type: "response.completed", sequence_number: 0,
      response: { id: "response", status: "completed", output: [] },
    });
    await store.recordTurnOutput("once", "turn", { responseId: "response", status: "completed", items: [] });
    const final = await store.inspectSession("once");
    expect(parse).toHaveBeenCalledTimes(1);
    expect(initial.records).toHaveLength(1);
    expect(final.records).toHaveLength(4);
    expect(final.metadata.status).toBe("completed");
  });

  it("rejects a stale turn's writes after a new turn takes ownership", async () => {
    const store = await temporaryStore();
    await store.createSession("session", {
      provider: "openai", api: "responses", model: "gpt-6-astra",
    });
    await store.beginTurn("session", "old", [], configuration);
    await store.stopTurn("session", "old");
    await store.beginTurn("session", "new", [], configuration);
    const before = await store.readJournal("session");
    await expect(store.recordEvent("session", "old", "response", {}, {
      status: "completed", sequenceNumber: 1,
    })).rejects.toThrow("not active");
    await expect(store.recordTurnOutput("session", "old", { responseId: "response", status: "completed", items: [] }))
      .rejects.toThrow("not active");
    expect(await store.failTurnIfActive("session", "old", { name: "Stale", message: "stale" }))
      .toBeUndefined();
    expect(await store.abortTurnIfActive("session", "old", { name: "Stale", message: "stale" }))
      .toBeUndefined();
    expect(await store.readJournal("session")).toBe(before);
    expect((await store.getMetadata("session")).activeTurnId).toBe("new");
  });

  it("rejects broken record references at the disk boundary", async () => {
    const original = await temporaryStore();
    await original.createSession("session", {
      provider: "openai", api: "responses", model: "gpt-6-astra",
    });
    await original.beginTurn("session", "turn", [], configuration);
    const text = await readFile(original.journalPath("session"), "utf8");
    const records = text.trim().split("\n");
    const input = JSON.parse(records[1]!) as JsonObject;
    expect(() => parseJournal(text + records[1] + "\n", "session"))
      .toThrow("duplicate input");
    input.lineage = { parentTurnId: "missing" };
    expect(() => parseJournal(records[0] + "\n" + JSON.stringify(input) + "\n", "session"))
      .toThrow("unknown parent");
    expect(() => parseJournal(text, "another-session")).toThrow("contains record");
  });

  it("moves an idle session into the archive directory", async () => {
    const store = await temporaryStore();
    await store.createSession("to-archive", {
      provider: "openai",
      api: "responses",
      model: "gpt-6-astra",
    });

    await store.archiveSession("to-archive");

    await expect(
      stat(path.join(store.sessionsDirectory, "to-archive")),
    ).rejects.toMatchObject({ code: "ENOENT" });
    await expect(
      stat(store.archivedSessionDirectory("to-archive")),
    ).resolves.toBeTruthy();
    const listed = await store.listSessionSnapshots();
    expect(listed).toHaveLength(1);
    expect(listed[0]).toMatchObject({
      archived: true,
      metadata: { sessionId: "to-archive" },
    });
  });

  it("lists sessions in most recently updated order without creating missing directories", async () => {
    const empty = await temporaryStore();
    expect(await empty.listSessionSnapshots()).toEqual([]);
    await expect(stat(empty.sessionsDirectory)).rejects.toMatchObject({ code: "ENOENT" });
    await expect(stat(empty.archivedDirectory)).rejects.toMatchObject({ code: "ENOENT" });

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

    const sessions = await store.listSessions();

    expect(sessions.map((session) => session.sessionId)).toEqual([
      "newer",
      "older",
    ]);
    expect(sessions[0]).toMatchObject({
      status: "idle",
      lastSequenceNumber: -1,
    });
  });

  it("inspects and reads journal-derived state without repairing metadata", async () => {
    const store = await temporaryStore();
    await store.createSession("session-read", {
      provider: "openai",
      api: "responses",
      model: "gpt-6-astra",
    });
    const metadataPath = store.metadataPath("session-read");
    const stale = JSON.parse(
      await readFile(metadataPath, "utf8"),
    ) as JsonObject;
    stale.status = "failed";
    const staleText = `${JSON.stringify(stale)}\n`;
    await writeFile(metadataPath, staleText, "utf8");

    const snapshot = await store.inspectSession("session-read");
    const metadata = await store.getMetadata("session-read");
    const listed = await store.listSessionSnapshots();

    expect(snapshot.metadata.status).toBe("idle");
    expect(metadata.status).toBe("idle");
    expect(listed[0]?.metadata.status).toBe("idle");
    expect(await readFile(metadataPath, "utf8")).toBe(staleText);
  });

  it("flushes accepted events before advancing the cursor", async () => {
    const store = await temporaryStore();
    await store.createSession(
      "session-1",
      { provider: "openai", api: "responses", model: "gpt-6-astra" },
      new Date("2026-09-20T00:00:00Z"),
    );
    await store.beginTurn(
      "session-1",
      "turn-1",
      [{ type: "message", role: "user", content: "Hello" }],
      configuration,
    );

    const events: JsonObject[] = [
      {
        type: "response.created",
        sequence_number: 0,
        response: { id: "resp-1", status: "queued", output: [] },
      },
      {
        type: "response.in_progress",
        sequence_number: 1,
        response: { id: "resp-1", status: "in_progress", output: [] },
      },
      {
        type: "response.completed",
        sequence_number: 2,
        response: { id: "resp-1", status: "completed", output: [] },
      },
    ];

    await recordOpenAIEvent(store, "session-1", "turn-1", "resp-1", events[0]!);
    await recordOpenAIEvent(store, "session-1", "turn-1", "resp-1", events[1]!);
    await recordOpenAIEvent(store, "session-1", "turn-1", "resp-1", {
      type: "response.output_text.delta",
      sequence_number: 3,
      item_id: "msg",
      output_index: 0,
      content_index: 0,
      delta: "sparse",
    });
    await recordOpenAIEvent(store, "session-1", "turn-1", "resp-1", {
      type: "response.completed",
      sequence_number: 5,
      response: { id: "resp-1", status: "completed", output: [] },
    });
    await store.recordTurnOutput("session-1", "turn-1", {
      responseId: "resp-1",
      status: "completed",
      items: [{ id: "msg", type: "message", role: "assistant", content: [] }],
    });

    const metadata = await store.getMetadata("session-1");
    expect(metadata).toMatchObject({
      status: "completed",
      responseId: "resp-1",
      lastSequenceNumber: 5,
    });
    expect(metadata.activeTurnId).toBeUndefined();

    const records = await store.readJournal("session-1");
    expect(records.map((record) => record.kind)).toEqual([
      "session.created",
      "turn.input",
      "response.event",
      "response.event",
      "response.event",
      "response.event",
      "turn.output",
    ]);

    expect(
      records
        .filter((record) => record.kind === "response.event")
        .map((record) => record.sequenceNumber),
    ).toEqual([0, 1, 3, 5]);
  });

  it("persists an unsequenced lifecycle event without advancing the provider cursor", async () => {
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

    const result = await recordOpenAIEvent(
      store,
      "session-1",
      "turn-1",
      "resp-1",
      {
        type: "response.created",
        response: { id: "resp-1", status: "queued", output: [] },
      },
    );

    expect(result).toMatchObject({
      responseId: "resp-1",
      lastSequenceNumber: -1,
      status: "queued",
    });
    const eventRecord = (await store.readJournal("session-1")).find(
      (record) => record.kind === "response.event",
    )!;
    expect(eventRecord.kind).toBe("response.event");
    if (eventRecord.kind === "response.event") {
      expect(eventRecord.sequenceNumber).toBeUndefined();
    }
  });

  it("preserves sequence zero after rebuilding an unsequenced bootstrap", async () => {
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
    await recordOpenAIEvent(store, "session-1", "turn-1", "resp-1", {
      type: "response.created",
      response: { id: "resp-1", status: "in_progress", output: [] },
    });

    const reopened = new SessionStore(store.rootDirectory);
    expect(
      (await reopened.inspectSession("session-1")).metadata.lastSequenceNumber,
    ).toBe(-1);
    expect((await reopened.getMetadata("session-1")).lastSequenceNumber).toBe(
      -1,
    );

    const event: JsonObject = {
      type: "response.output_text.delta",
      sequence_number: 0,
      item_id: "msg-1",
      output_index: 0,
      content_index: 0,
      delta: "Hello",
    };
    await recordOpenAIEvent(reopened, "session-1", "turn-1", "resp-1", event);
    expect((await reopened.getMetadata("session-1")).lastSequenceNumber).toBe(
      0,
    );
    const persisted = (await reopened.readJournal("session-1")).filter(
      (record) => record.kind === "response.event",
    );
    expect(persisted.map((record) => record.event.type)).toEqual([
      "response.created",
      "response.output_text.delta",
    ]);
  });

  it("keeps the acknowledged cursor for an unsequenced terminal event", async () => {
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
    await recordOpenAIEvent(store, "session-1", "turn-1", "resp-1", {
      type: "response.created",
      sequence_number: 0,
      response: { id: "resp-1", status: "in_progress", output: [] },
    });

    const result = await recordOpenAIEvent(
      store,
      "session-1",
      "turn-1",
      "resp-1",
      {
        type: "response.failed",
        response: { id: "resp-1", status: "failed", output: [] },
      },
    );

    expect(result.lastSequenceNumber).toBe(0);
    const last = (await store.readJournal("session-1"))
      .filter((record) => record.kind === "response.event")
      .at(-1)!;
    expect(last.sequenceNumber).toBeUndefined();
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
    await recordOpenAIEvent(store, "source", "turn-1", "resp-1", {
      type: "response.completed",
      sequence_number: 2,
      response: { id: "resp-1", status: "completed", output: [] },
    });
    await store.recordTurnOutput("source", "turn-1", {
      responseId: "resp-1",
      status: "completed",
      items: [{ id: "message-1", type: "message", role: "assistant", content: [] }],
    });
    const sourceRecords = await store.readJournal("source");
    const history = sourceRecords.filter(
      (record): record is HistoricalJournalRecord =>
        record.kind !== "session.created",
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
    expect(await new SessionStore(store.rootDirectory).inspectSession("forked"))
      .toEqual(snapshot);
    expect(snapshot.records.map((record) => record.sessionId)).toEqual([
      "forked",
      "forked",
      "forked",
      "forked",
    ]);
    expect(snapshot.records[0]).toMatchObject({
      binding: { provider: "openai", api: "responses", model: "gpt-6-astra" },
      kind: "session.created",
      fork: { sourceSessionId: "source", sourceTurnId: "turn-1" },
    });
  });

  it("repairs a stale metadata cursor from the durable journal explicitly", async () => {
    const store = await temporaryStore();
    await store.createSession("session-repair", {
      provider: "openai",
      api: "responses",
      model: "gpt-6-astra",
    });
    await store.beginTurn(
      "session-repair",
      "turn-1",
      [{ type: "message", role: "user", content: "Hello" }],
      configuration,
    );
    await recordOpenAIEvent(store, "session-repair", "turn-1", "resp-1", {
      type: "response.created",
      sequence_number: 0,
      response: { id: "resp-1", status: "queued", output: [] },
    });

    const metadataPath = store.metadataPath("session-repair");
    const stale = JSON.parse(
      await readFile(metadataPath, "utf8"),
    ) as JsonObject;
    stale.lastSequenceNumber = -1;
    stale.responseId = null;
    await writeFile(metadataPath, JSON.stringify(stale), "utf8");

    const repaired = await store.repairMetadata("session-repair");
    expect(repaired.lastSequenceNumber).toBe(0);
    expect(repaired.responseId).toBe("resp-1");
    expect(JSON.parse(await readFile(metadataPath, "utf8"))).toMatchObject({
      lastSequenceNumber: 0,
      responseId: "resp-1",
    });
  });

  it("ignores only a torn final JSONL line", async () => {
    const complete =
      JSON.stringify({
        schemaVersion: 2,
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
    expect(await new SessionStore(store.rootDirectory).readJournal("session-torn")).toHaveLength(1);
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

    const reopened = new SessionStore(store.rootDirectory);
    expect(await reopened.getMetadata("titled-session")).toMatchObject({
      title: "手动重命名主题",
      titleSource: "user",
    });

    expect(() =>
      parseJournal(
        JSON.stringify({
          schemaVersion: 2,
          kind: "session.created",
          sessionId: "s",
          at: createdAt.toISOString(),
          binding: { provider: "gemini", api: "interactions", model: "m" },
        }) +
          "\n" +
          JSON.stringify({
            schemaVersion: 2,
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
});

async function recordOpenAIEvent(
  store: SessionStore,
  session: string,
  turn: string,
  response: string,
  event: JsonObject,
) {
  const statuses: Record<string, import("@mas-chat/protocol").RunStatus> = {
    "response.created": "queued",
    "response.queued": "queued",
    "response.in_progress": "in_progress",
    "response.completed": "completed",
    "response.failed": "failed",
    "response.incomplete": "incomplete",
    "response.cancelled": "cancelled",
  };
  return store.recordEvent(session, turn, response, event, {
    status: statuses[String(event.type)] ?? "in_progress",
    ...(typeof event.sequence_number === "number"
      ? { sequenceNumber: event.sequence_number }
      : {}),
  });
}

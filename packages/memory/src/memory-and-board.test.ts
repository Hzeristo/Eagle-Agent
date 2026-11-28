import { mkdtemp, readdir, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import {
  composeLocalToolHost,
  formatToolMechanicalStub,
  isCodedDomainError,
} from "@mas-chat/protocol";
import { mergeBoardThreeWay } from "./board-merge.js";
import {
  BoardStore,
  createBoardToolPack,
  createMemoryToolPack,
  extractRelatedEntityRefs,
  MAX_BOARD_LINES,
  MEMORY_ERROR_CODES,
  MemorySandboxError,
  MemoryStore,
  validateNeutralMemoryIndex,
  type BoardRevisionState,
} from "./index.js";
import { MEMORY_TOOL_SPECS } from "./memory-tool-specs.js";

const SEED_CRAFT_PATH = fileURLToPath(
  new URL("../../../prompts/topics/reading-craft.md", import.meta.url),
);

const tempRoots: string[] = [];

afterEach(async () => {
  MemoryStore.closeAll();
  await Promise.all(
    tempRoots
      .splice(0)
      .map((dir) => rm(dir, { recursive: true, force: true })),
  );
});

async function makeTempDir(): Promise<string> {
  const dir = await mkdtemp(path.join(tmpdir(), "mas-chat-memory-test-"));
  tempRoots.push(dir);
  return dir;
}

describe("@mas-chat/memory — 4-layer flat memory sandbox & FTS5 panorama index", () => {
  it("idempotently seeds reading-craft.md rubric, neutral MEMORY.md, and user.md without overwriting user edits", async () => {
    const dataDir = await makeTempDir();
    const hits: string[] = [];
    const store = new MemoryStore({
      dataDirectory: dataDir,
      seedReadingCraftPath: SEED_CRAFT_PATH,
      onRecallHit: (ev) => hits.push(`${ev.actor}:${ev.ref}:${ev.kind}`),
    });

    await store.initialize();
    const overview = await store.inspectIndex();
    expect(overview.memoryIndex.exists).toBe(true);
    expect(overview.userProfile.exists).toBe(true);
    expect(overview.topics).toHaveLength(1);
    expect(overview.topics[0]).toMatchObject({
      path: "topics/reading-craft.md",
      ref: "mem:topics/reading-craft.md",
      kind: "rubric",
    });

    const span = await store.readSpan("topics/reading-craft.md", {
      startLine: 1,
      endLine: 15,
    });
    expect(span).toMatchObject({
      ok: true,
      path: "topics/reading-craft.md",
      ref: "mem:topics/reading-craft.md",
      start_line: 1,
      end_line: 15,
      has_more: true,
    });
    expect(hits).toEqual(["bot:mem:topics/reading-craft.md:rubric"]);

    // User customizes user.md; re-initializing a fresh MemoryStore preserves user edits
    await store.writeManagedFile(
      "user.md",
      "# User Profile\n\n- 常用开发环境：macOS (MBA) 与 Windows 11 双主力机。\n",
    );
    const secondStore = new MemoryStore({
      dataDirectory: dataDir,
      seedReadingCraftPath: SEED_CRAFT_PATH,
    });
    await secondStore.initialize();
    const userSpan = await secondStore.readSpan("user.md");
    expect(String(userSpan.content)).toContain("双主力机");
  });

  it("blocks path traversal, Windows drive paths, symlink escapes, .dream internal files, and multi-level summary pyramids", async () => {
    const dataDir = await makeTempDir();
    const outsideDir = await makeTempDir();
    const outsideSecret = path.join(outsideDir, "secret.md");
    await writeFile(outsideSecret, "# Secret\n", "utf8");

    const store = new MemoryStore({
      dataDirectory: dataDir,
      seedReadingCraftPath: SEED_CRAFT_PATH,
    });
    await store.initialize();

    for (const malicious of [
      "",
      "../secret.md",
      "topics/../../secret.md",
      "/etc/passwd",
      "C:\\Users\\hzer\\secret.md",
      "topics\\backslash.md",
      "file:///etc/hosts",
      ".dream/state.json",
      ".dream/memory-index.sqlite",
      "topics/.hidden.md",
      "topics/not-markdown.txt",
      "arbitrary-root.md",
      "topics/sub/nested-pyramid.md",
      "L1/recursive-summary.md",
    ]) {
      await expect(store.readSpan(malicious)).rejects.toBeInstanceOf(
        MemorySandboxError,
      );
    }

    // Symlink inside topics/ pointing outside memoryRoot must be blocked!
    const symlinkTarget = path.join(store.memoryRoot, "topics", "leak.md");
    await symlink(outsideSecret, symlinkTarget);
    await expect(store.readSpan("topics/leak.md")).rejects.toMatchObject({
      code: "path_escape",
    });
  });

  it("enforces MEMORY.md neutral 1-hop router gatekeeper and topics/*.md thin frontmatter rules", async () => {
    const dataDir = await makeTempDir();
    const store = new MemoryStore({ dataDirectory: dataDir });
    await store.initialize();

    // 1. Rejects direct persona/preference spoiler assertions inside MEMORY.md
    for (const spoiler of [
      "# Memory\n- 用户喜欢冷峻反讽文风，讨厌心理学术语。\n",
      "# Memory\n- 你必须始终使用简短段落回答。\n",
      "# Memory\n- The user prefers concise bullet points in every reply.\n",
      "# Memory\n```json\n{\"spoiler\":true}\n```\n",
      `# Memory\n- ${"长段剧透".repeat(60)}\n`,
      Array.from({ length: 201 }, (_, i) => `- \`topics/t-${i}.md\` — 路由项`).join(
        "\n",
      ),
    ]) {
      expect(() => validateNeutralMemoryIndex(spoiler)).toThrow(
        MemorySandboxError,
      );
      await expect(
        store.writeManagedFile("MEMORY.md", spoiler),
      ).rejects.toBeInstanceOf(MemorySandboxError);
    }

    // Accepts clean neutral routing pointers
    await expect(
      store.writeManagedFile(
        "MEMORY.md",
        "# Memory Directory\n\n## Literature\n- `topics/wa2-notes.md` (`topic`) — 《WHITE ALBUM 2》跨篇对读脉络与已核实行号索引（讨论 WA2 时查阅）。\n",
      ),
    ).resolves.toMatchObject({ path: "MEMORY.md" });

    // 2. Enforces thin topic frontmatter (kind + <=120 char single-line summary + updatedAt)
    await expect(
      store.writeManagedFile("topics/missing-fm.md", "# No Frontmatter\n"),
    ).rejects.toMatchObject({ code: "invalid_frontmatter" });

    await expect(
      store.writeManagedFile(
        "topics/bad-kind.md",
        '---\nkind: "invalid"\nsummary: "ok"\nupdatedAt: "2026-11-27"\n---\n# Body\n',
      ),
    ).rejects.toMatchObject({ code: "invalid_frontmatter" });

    await expect(
      store.writeManagedFile(
        "topics/too-long-summary.md",
        `---\nkind: "topic"\nsummary: "${"超".repeat(121)}"\nupdatedAt: "2026-11-27"\n---\n# Body\n`,
      ),
    ).rejects.toMatchObject({ code: "invalid_frontmatter" });
  });

  it("supports broad panorama search (CJK 2-char + FTS5 trigram + 1-hop relatedRefs + transcript port), append-only inbox, Worker rubric isolation, and snapshot rollback", async () => {
    const dataDir = await makeTempDir();
    const store = new MemoryStore({
      dataDirectory: dataDir,
      seedReadingCraftPath: SEED_CRAFT_PATH,
      transcriptSearch: async (queries) => [
        {
          source: "transcript",
          ref: "turn:s-1/t-9",
          sessionId: "s-1",
          turnId: "t-9",
          title: "WA2 3907 共读",
          excerpt: `原话核对命中: ${queries.join(",")}`,
          matchedQueries: queries,
          updatedAt: "2026-11-27T05:00:00.000Z",
        },
      ],
    });
    await store.initialize();

    await store.writeManagedFile(
      "topics/wa2-coda.md",
      [
        "---",
        'kind: "topic"',
        'summary: "《WHITE ALBUM 2》Coda 3907 与 3908 雪原至机场场次的人物认知边界与关键台词坐标。"',
        'updatedAt: "2026-11-27"',
        "---",
        "",
        "# WA2 Coda 对读脉络",
        "",
        "## 雪原拒绝（3907）",
        "- 参见 [[topics/reading-craft]] 方法论与原文快照 doc:3907#L722-L792、对话记录 turn:astra/t_19。",
        "- 冬马五年来从未变过的自我判决在澄碧天空下完成最后一次验证。",
      ].join("\n"),
    );

    // Snapshot BEFORE mutating topics or adding live concurrent inbox notes
    const preSnap = await store.createSnapshot("pre-dream-test");
    expect(preSnap.inboxFiles).toEqual([]);
    const { snapshotId } = preSnap;

    // Simulate an uncommitted topic created after the snapshot (will be removed on rollback)
    await store.writeManagedFile(
      "topics/uncommitted-dream.md",
      '---\nkind: "topic"\nsummary: "Transient dream topic"\nupdatedAt: "2026-11-27"\n---\n# Transient\n',
    );

    // Live ToolPack test: note collision disambiguation + panorama search + mechanical stub formatting
    const host = composeLocalToolHost([createMemoryToolPack(store)], {
      actor: "bot",
    });

    const n1 = await host.execute(
      "memory",
      {
        action: "note",
        category: "feedback",
        slug: "No Psych Jargon!",
        content: "讨论冬马与春希时不要使用原生家庭或依恋类型标签。",
      },
      "inv-n1",
      undefined,
      { sessionId: "sess-a", turnId: "turn-a" },
    );
    const n2 = await host.execute(
      "memory",
      {
        action: "note",
        category: "feedback",
        slug: "No Psych Jargon!",
        content: "第二条同日同 slug 便签自动加序号不覆盖。",
      },
      "inv-n2",
    );
    expect(n1.ok).toBe(true);
    expect(n2.ok).toBe(true);
    expect(n1.path).not.toBe(n2.path);
    expect(String(n2.path)).toMatch(/-2\.md$/);

    const epochBlock = await store.buildEpochMemorySnapshot();
    expect(epochBlock).toContain("<memory_index>");
    expect(epochBlock).toContain("## Unconsolidated Inbox Notes");
    expect(epochBlock).toContain("no-psych-jargon");

    // Broad panorama search with 2-char CJK ("冬马") + >=3 char ("自我判决")
    const searchRes = await host.execute(
      "memory",
      {
        action: "search",
        queries: ["冬马", "自我判决"],
        scope: "all",
      },
      "inv-search",
    );
    expect(searchRes.ok).toBe(true);
    const memHits = searchRes.memory_hits as Array<Record<string, unknown>>;
    expect(memHits.length).toBeGreaterThanOrEqual(2);
    const wa2Card = memHits.find((h) => h.path === "topics/wa2-coda.md")!;
    expect(wa2Card).toMatchObject({
      ref: "mem:topics/wa2-coda.md",
      kind: "topic",
      summary:
        "《WHITE ALBUM 2》Coda 3907 与 3908 雪原至机场场次的人物认知边界与关键台词坐标。",
      matchedQueries: ["冬马", "自我判决"],
      relatedRefs: [
        "mem:topics/reading-craft.md",
        "doc:3907#L722-L792",
        "turn:astra/t_19",
      ],
    });
    expect(
      (searchRes.transcript_hits as Array<Record<string, unknown>>)[0],
    ).toMatchObject({
      ref: "turn:s-1/t-9",
    });

    // Verify mechanical stub compatibility with MEMORY_TOOL_SPECS.memory
    expect(
      formatToolMechanicalStub(
        {
          toolName: "memory",
          origin: "local",
          isError: false,
          arguments: { action: "search", queries: ["冬马", "自我判决"] },
          result: searchRes,
          descriptor: {},
        },
        MEMORY_TOOL_SPECS,
      ),
    ).toContain("hits");

    // Worker persona isolation:
    // 1. Direct memory tool call by worker is denied
    const workerCall = await createMemoryToolPack(store).execute(
      "memory",
      { action: "index" },
      {
        actor: "worker",
        invocationId: "w-1",
        sessionId: "j-1",
        turnId: "t-1",
      },
    );
    expect(workerCall).toMatchObject({
      ok: false,
      error: { code: "capability_denied" },
    });

    // 2. Worker readSpan (used by Slice 3 `recall` on `rubricRefs`) blocks personal `topic` & `user.md`,
    //    and ONLY permits `kind: "rubric"` explicitly authorized in `allowedRefs`!
    const allowedRubrics = new Set(["mem:topics/reading-craft.md"]);
    await expect(
      store.readSpan("user.md", {
        actor: "worker",
        allowedRefs: new Set(["mem:user.md"]),
      }),
    ).rejects.toMatchObject({ code: "capability_denied" });
    await expect(
      store.readSpan("topics/wa2-coda.md", {
        actor: "worker",
        allowedRefs: new Set(["mem:topics/wa2-coda.md"]),
      }),
    ).rejects.toMatchObject({ code: "capability_denied" });
    await expect(
      store.readSpan("topics/reading-craft.md", {
        actor: "worker",
        allowedRefs: new Set(),
      }),
    ).rejects.toMatchObject({ code: "capability_denied" });
    await expect(
      store.readSpan("topics/reading-craft.md", {
        actor: "worker",
        allowedRefs: allowedRubrics,
        startLine: 1,
        endLine: 10,
      }),
    ).resolves.toMatchObject({
      ok: true,
      ref: "mem:topics/reading-craft.md",
    });

    // Diff-aware snapshot rollback removes post-snapshot Dream topics while preserving concurrent new inbox notes!
    await store.restoreSnapshot(snapshotId);
    const restoredOverview = await store.inspectIndex();
    expect(restoredOverview.inbox).toHaveLength(2);
    expect(
      restoredOverview.topics.map((t) => t.path).sort(),
    ).toEqual(["topics/reading-craft.md", "topics/wa2-coda.md"]);
  });

  it("tolerates hand-edited raw topic drafts without crashing index/search, extracts CJK board# refs, and re-indexes same-ms equal-byte edits", async () => {
    const dataDir = await makeTempDir();
    const store = new MemoryStore({ dataDirectory: dataDir });
    await store.initialize();

    // 1. Hand-saved raw Markdown file in topics/ without YAML frontmatter must NOT crash inspectIndex or search!
    const rawDraftPath = path.join(store.memoryRoot, "topics", "hand-draft.md");
    await writeFile(
      rawDraftPath,
      "# 随手草稿\n\n关联中文白板小节 board#当前焦点 与归档 archive:2026-11#当前焦点。\n",
      "utf8",
    );

    const overview = await store.inspectIndex();
    const draftEntry = overview.topics.find(
      (t) => t.path === "topics/hand-draft.md",
    );
    expect(draftEntry).toMatchObject({
      path: "topics/hand-draft.md",
      kind: "topic",
      frontmatterValid: false,
      summary: "随手草稿",
      relatedRefs: ["board#当前焦点", "archive:2026-11#当前焦点"],
    });

    // Unvalidated draft can NEVER be read by a Worker even if listed in allowedRefs
    await expect(
      store.readSpan("topics/hand-draft.md", {
        actor: "worker",
        allowedRefs: new Set(["mem:topics/hand-draft.md"]),
      }),
    ).rejects.toMatchObject({ code: "capability_denied" });

    // 2. Rapid equal-byte-length overwrite updates FTS index immediately via #dirtyPaths
    await store.writeManagedFile(
      "topics/rapid.md",
      '---\nkind: "topic"\nsummary: "AlphaBeta1"\nupdatedAt: "2026-11-27"\n---\n# Body\nTokenAAA\n',
    );
    expect((await store.search(["TokenAAA"], { scope: "memory" })).memoryHits).toHaveLength(1);

    // Exact same byte length ("TokenAAA" -> "TokenBBB") immediately after!
    await store.writeManagedFile(
      "topics/rapid.md",
      '---\nkind: "topic"\nsummary: "AlphaBeta1"\nupdatedAt: "2026-11-27"\n---\n# Body\nTokenBBB\n',
    );
    expect((await store.search(["TokenAAA"], { scope: "memory" })).memoryHits).toHaveLength(0);
    expect((await store.search(["TokenBBB"], { scope: "memory" })).memoryHits).toHaveLength(1);
  });

  it("enforces strict CQS on uninitialized directories (zero mkdir/writes on read) and wires inbox sourceTurnRef provenance", async () => {
    const emptyDataDir = await makeTempDir();
    const roMemory = new MemoryStore({
      dataDirectory: emptyDataDir,
      seedReadingCraftPath: SEED_CRAFT_PATH,
    });
    const roBoard = new BoardStore({ dataDirectory: emptyDataDir });

    const overview = await roMemory.inspectIndex();
    expect(overview.memoryIndex.exists).toBe(false);
    expect(overview.topics).toHaveLength(1);
    expect(overview.topics[0]?.path).toBe("topics/reading-craft.md");
    expect(
      await roMemory.readSpan("topics/reading-craft.md", {
        startLine: 1,
        endLine: 5,
      }),
    ).toMatchObject({ ok: true, path: "topics/reading-craft.md" });
    expect(
      (await roMemory.search(["白描"], { scope: "memory" })).memoryHits,
    ).toEqual([]);
    expect(await roMemory.buildEpochMemorySnapshot()).toContain(
      "<memory_index>",
    );

    expect(await roBoard.read()).toMatchObject({ revision: 0 });
    expect(await roBoard.computeDeltaSince(0)).toBeNull();
    expect((await roBoard.buildEpochBoardSnapshot()).revision).toBe(0);

    // Pure CQS proof: zero directories or files created inside emptyDataDir!
    expect(await readdir(emptyDataDir)).toEqual([]);

    // Provenance closure: sourceSessionId + sourceTurnId -> turn:<sessionId>/<turnId>
    await roMemory.appendInboxNote({
      category: "project",
      slug: "provenance-check",
      content: "核对收件箱便签自动关联来源轮次指针。",
      sourceSessionId: "sess-1",
      sourceTurnId: "turn-9",
    });
    const postNoteIndex = await roMemory.inspectIndex();
    expect(postNoteIndex.inbox[0]?.sourceTurnRef).toBe("turn:sess-1/turn-9");
    const searchHits = await roMemory.search(["来源轮次指针"], {
      scope: "memory",
    });
    expect(searchHits.memoryHits[0]?.relatedRefs).toContain(
      "turn:sess-1/turn-9",
    );
  });
});

describe("@mas-chat/memory — BOARD.md deterministic 3-way section merge, archive & delta", () => {
  it("auto-merges orthogonal section edits and orthogonal same-section bullet additions while catching real line overwrites", () => {
    const base = [
      "# Working Board",
      "",
      "## Active Focus",
      "",
      "- [user] 核对 Coda 3907 与 3908 时间线",
      "",
      "## Open Questions",
      "",
      "- [hypothesis: @astra] 机场对话发生在次日清晨",
      "",
    ].join("\n");

    // Case 1: Orthogonal sections modified + new section added
    const headOrthogonal = [
      "# Working Board",
      "",
      "## Active Focus",
      "",
      "- [user] 核对 Coda 3907 与 3908 时间线",
      "- [verified: doc:3907#L792] 雪原告别台词已核准",
      "",
      "## Open Questions",
      "",
      "- [hypothesis: @astra] 机场对话发生在次日清晨",
      "",
    ].join("\n");

    const candOrthogonal = [
      "# Working Board",
      "",
      "## Active Focus",
      "",
      "- [user] 核对 Coda 3907 与 3908 时间线",
      "",
      "## Open Questions",
      "",
      "- [verified: doc:3908#L120] 机场场次实为数日后",
      "",
      "## Deliverables",
      "",
      "- [verified: job:j_01] 跨章对照表已封存",
      "",
    ].join("\n");

    const merged1 = mergeBoardThreeWay(base, headOrthogonal, candOrthogonal);
    expect(merged1.ok).toBe(true);
    if (merged1.ok) {
      expect(merged1.merged).toBe(true);
      expect(merged1.content).toContain("雪原告别台词已核准");
      expect(merged1.content).toContain("机场场次实为数日后");
      expect(merged1.content).toContain("## Deliverables");
    }

    // Case 2: Both sides append distinct bullets to the SAME section -> clean merge!
    const candSameSecAppend = [
      "# Working Board",
      "",
      "## Active Focus",
      "",
      "- [user] 核对 Coda 3907 与 3908 时间线",
      "- [hypothesis: @argon] 同步比对里志桥头独白标尺",
      "",
      "## Open Questions",
      "",
      "- [hypothesis: @astra] 机场对话发生在次日清晨",
      "",
    ].join("\n");

    const merged2 = mergeBoardThreeWay(base, headOrthogonal, candSameSecAppend);
    expect(merged2.ok).toBe(true);
    if (merged2.ok) {
      expect(merged2.content).toContain("雪原告别台词已核准");
      expect(merged2.content).toContain("同步比对里志桥头独白标尺");
    }

    // Case 3: User rewrites the base bullet while bot concurrently rewrites the same section -> CONFLICT!
    const userOverrideHead = [
      "# Working Board",
      "",
      "## Open Questions",
      "",
      "- [user] 已确认无需再查机场日期，改查音乐会曲目单",
      "",
    ].join("\n");

    const botStaleRewrite = [
      "# Working Board",
      "",
      "## Active Focus",
      "",
      "- [user] 核对 Coda 3907 与 3908 时间线",
      "",
      "## Open Questions",
      "",
      "- [verified: doc:3908#L120] 机场对话在三天后",
      "",
    ].join("\n");

    const conflictRes = mergeBoardThreeWay(
      base,
      userOverrideHead,
      botStaleRewrite,
    );
    expect(conflictRes.ok).toBe(false);
    if (!conflictRes.ok) {
      expect(conflictRes.conflicts).toHaveLength(1);
      expect(conflictRes.conflicts[0]).toMatchObject({
        slug: "open-questions",
        ref: "board#open-questions",
      });
    }
  });

  it("persists revisions, enforces <= 120 line ceiling, archives finished sections, and generates <board_delta> via BoardStore & ToolPack", async () => {
    const dataDir = await makeTempDir();
    const board = new BoardStore({ dataDirectory: dataDir });
    const pack = createBoardToolPack(board);
    const host = composeLocalToolHost([pack], {
      actor: "bot",
      actorId: "astra",
    });

    const initial = await host.execute("board", { action: "read" }, "b-0");
    expect(initial).toMatchObject({ ok: true, revision: 0 });

    // Patch section 1 (rev 0 -> 1)
    const p1 = await host.execute(
      "board",
      {
        action: "patch",
        base_revision: 0,
        section: "当前焦点",
        section_content: "- [user] 完成 Slice 2 记忆与白板引擎验收",
      },
      "b-1",
    );
    expect(p1).toMatchObject({ ok: true, revision: 1 });

    // Stale patch from base_revision=0 adding an orthogonal section auto-merges to rev 2!
    const p2 = await host.execute(
      "board",
      {
        action: "patch",
        base_revision: 0,
        section: "Completed Items",
        section_content: "- [verified: turn:astra/t_1] Slice 1 已清债提交",
      },
      "b-2",
    );
    expect(p2).toMatchObject({
      ok: true,
      revision: 2,
      merged: true,
      changed_sections: ["completed-items"],
    });

    // Capacity guard: > 120 lines rejected without mutating rev 2
    const bloated = Array.from(
      { length: MAX_BOARD_LINES + 5 },
      (_, i) => `- line ${i + 1}`,
    ).join("\n");
    const overCap = await host.execute(
      "board",
      {
        action: "patch",
        section: "Bloated",
        section_content: bloated,
      },
      "b-cap",
    );
    expect(overCap).toMatchObject({
      ok: false,
      error: { code: "capacity_exceeded" },
    });
    expect((await board.read()).revision).toBe(2);

    // Archive completed section into board/archive/YYYY-MM.md (rev 2 -> 3)
    const archived = await board.archiveSection({
      section: "Completed Items",
      summaryNote: "All 276 Slice 1 tests green.",
      now: new Date("2026-11-27T06:00:00.000Z"),
    });
    expect(archived).toMatchObject({
      ok: true,
      revision: 3,
      archivePath: "board/archive/2026-11.md",
      archiveRef: "archive:2026-11#completed-items",
    });

    const archiveText = await readFile(
      path.join(dataDir, archived.archivePath),
      "utf8",
    );
    expect(archiveText).toContain("## Completed Items {#completed-items}");
    expect(archiveText).toContain("All 276 Slice 1 tests green.");

    // Net delta from rev 1 -> rev 3 compacts add+archive of Completed Items into a zero-op (null),
    // while watermark delta from rev 2 -> rev 3 reports the archived section!
    expect(await board.computeDeltaSince(1)).toBeNull();
    const delta2To3 = await board.computeDeltaSince(2);
    expect(delta2To3).toContain('<board_delta rev="2->3">');
    expect(delta2To3).toContain(
      "[archived/removed section: ## Completed Items (board#completed-items)]",
    );
    expect(await board.computeDeltaSince(3)).toBeNull();

    // External user edit on disk advances revision automatically on next read!
    await writeFile(
      path.join(dataDir, "board/BOARD.md"),
      "# Working Board\n\n## 当前焦点\n\n- [user] 手工编辑直接生效并推进版本号\n",
      "utf8",
    );
    const afterManual = await board.read();
    expect(afterManual.revision).toBe(4);
    expect(await board.computeDeltaSince(3)).toContain("手工编辑直接生效并推进版本号");
  });

  it("rejects out-of-range or evicted baseRevision and flags conflict when one side deletes a premise while the other appends to the same section", async () => {
    // 1. Same-section premise deletion + concurrent conclusion append MUST conflict (no orphaned conclusion!)
    const base = "# Working Board\n\n## Hypotheses\n\n- [hypothesis: @astra] Premise P\n";
    const userDeletedPremise = "# Working Board\n\n## Hypotheses\n";
    const botAppendedConclusion =
      "# Working Board\n\n## Hypotheses\n\n- [hypothesis: @astra] Premise P\n- [hypothesis: @astra] Conclusion Q derived from P\n";
    const res = mergeBoardThreeWay(base, userDeletedPremise, botAppendedConclusion);
    expect(res.ok).toBe(false);

    // 2. Out-of-range and evicted baseRevision handling in BoardStore
    const dataDir = await makeTempDir();
    const board = new BoardStore({ dataDirectory: dataDir });
    await board.initialize();

    await expect(
      board.patch({
        baseRevision: 99,
        section: "Focus",
        sectionContent: "- Future rev",
      }),
    ).rejects.toMatchObject({ code: "invalid_arguments" });

    // Advance 35 revisions so revision 1 rolls out of the 32-revision retention ring
    for (let i = 1; i <= 35; i += 1) {
      await board.patch({
        section: "Focus",
        sectionContent: `- Step ${i}`,
      });
    }

    const evictedPatch = await board.patch({
      baseRevision: 1,
      section: "Other",
      sectionContent: "- Based on evicted rev 1",
    });
    expect(evictedPatch).toMatchObject({
      ok: false,
      headRevision: 35,
      conflicts: [expect.objectContaining({ slug: "_evicted_base" })],
    });
  });

  it("classifies all MemorySandboxError codes via CodedDomainError and strips dead snap: entity refs", () => {
    const categories = new Map(
      MEMORY_ERROR_CODES.map((code) => {
        const err = new MemorySandboxError(code, `test ${code}`);
        expect(isCodedDomainError(err)).toBe(true);
        return [code, err.domainCategory] as const;
      }),
    );

    expect(categories.get("board_conflict")).toBe("conflict");
    expect(categories.get("already_exists")).toBe("conflict");
    expect(categories.get("not_found")).toBe("not_found");
    expect(categories.get("capability_denied")).toBe("forbidden");
    expect(categories.get("forbidden_target")).toBe("forbidden");
    expect(categories.get("path_escape")).toBe("forbidden");
    expect(categories.get("invalid_arguments")).toBe("bad_request");
    expect(categories.get("capacity_exceeded")).toBe("bad_request");

    // Dead `snap:` prefix is ignored while valid EntityRefs are extracted
    const refs = extractRelatedEntityRefs(
      "See snap:legacy-123, doc:3907#L1-L5, and board#focus.",
    );
    expect(refs).toEqual(["doc:3907#L1-L5", "board#focus"]);
  });

  it("enforces fail-closed boundary decoding, strict readSpan line ranges, and 100% ToolOperationSpec schema contracts (validateReturns: true)", async () => {
    const dataDir = await makeTempDir();
    const store = new MemoryStore({
      dataDirectory: dataDir,
      seedReadingCraftPath: SEED_CRAFT_PATH,
      transcriptSearch: async (queries) => [
        {
          source: "transcript",
          ref: "turn:astra/t-1",
          sessionId: "astra",
          turnId: "t-1",
          title: "Contract test",
          excerpt: `Matched ${queries.join(",")}`,
          matchedQueries: queries,
          updatedAt: "2026-11-28T00:00:00.000Z",
        },
      ],
    });
    const board = new BoardStore({ dataDirectory: dataDir });
    await store.initialize();
    await board.initialize();

    // 1. Strict readSpan line-range validation (P1-4)
    await expect(
      store.readSpan("user.md", { startLine: 0 }),
    ).rejects.toMatchObject({ code: "invalid_arguments" });
    await expect(
      store.readSpan("user.md", { endLine: 0 }),
    ).rejects.toMatchObject({ code: "invalid_arguments" });
    await expect(
      store.readSpan("user.md", { startLine: 10, endLine: 5 }),
    ).rejects.toMatchObject({ code: "invalid_arguments" });
    await expect(
      store.readSpan("user.md", { startLine: 999 }),
    ).rejects.toMatchObject({ code: "invalid_arguments" });

    // 2. Non-empty content checks on writeManagedFile & appendInboxNote + strict scope enum in search
    await expect(store.writeManagedFile("user.md", "")).rejects.toMatchObject({
      code: "invalid_arguments",
    });
    await expect(
      store.writeManagedFile("user.md", "   \n  "),
    ).rejects.toMatchObject({ code: "invalid_arguments" });
    await expect(
      store.appendInboxNote({
        category: "user",
        slug: "empty-check",
        content: "   ",
      }),
    ).rejects.toMatchObject({ code: "invalid_arguments" });
    await expect(
      store.search(["test"], { scope: "bogus" as "all" }),
    ).rejects.toMatchObject({ code: "invalid_arguments" });

    // 3. Strict baseRevision integer check ("3" NEVER coerced to undefined) & exclusiveMode on board.patch
    await expect(
      board.patch({
        baseRevision: "3" as unknown as number,
        section: "Focus",
        sectionContent: "- bad rev",
      }),
    ).rejects.toMatchObject({ code: "invalid_arguments" });

    await expect(
      board.patch({
        content: "# Working Board\n\n## A\n- x\n",
        section: "A",
        sectionContent: "- y",
      }),
    ).rejects.toMatchObject({ code: "invalid_arguments" });

    await expect(
      board.patch({
        section: "A",
        deleteSection: "B",
      }),
    ).rejects.toMatchObject({ code: "invalid_arguments" });

    await expect(
      board.patch({
        deleteSection: "A",
        sectionContent: "- orphan body",
      }),
    ).rejects.toMatchObject({ code: "invalid_arguments" });

    // Direct ToolPack boundary checks (bypassing ToolHub gate) also reject string base_revision & bad scope!
    const rawBoardPack = createBoardToolPack(board);
    const badRevRes = await rawBoardPack.execute(
      "board",
      {
        action: "patch",
        base_revision: "3",
        section: "Focus",
        section_content: "- must reject",
      },
      { actor: "bot", invocationId: "r-1", sessionId: "s", turnId: "t" },
    );
    expect(badRevRes).toMatchObject({
      ok: false,
      error: { code: "invalid_arguments" },
    });

    const rawMemPack = createMemoryToolPack(store);
    const badScopeRes = await rawMemPack.execute(
      "memory",
      { action: "search", queries: ["test"], scope: "unknown" },
      { actor: "bot", invocationId: "r-2", sessionId: "s", turnId: "t" },
    );
    expect(badScopeRes).toMatchObject({
      ok: false,
      error: { code: "invalid_arguments" },
    });

    // 4. Full ToolHub contract test with validateReturns: true across ALL memory & board operations!
    const host = composeLocalToolHost(
      [createMemoryToolPack(store), createBoardToolPack(board)],
      { actor: "bot", actorId: "astra", validateReturns: true },
    );

    const noteRes = await host.execute(
      "memory",
      {
        action: "note",
        category: "project",
        slug: "contract-note",
        content: "Schema return validation check for memory_note.",
      },
      "c-note",
      undefined,
      { sessionId: "astra", turnId: "t-1" },
    );
    expect(noteRes.ok).toBe(true);

    const indexRes = await host.execute("memory", { action: "index" }, "c-idx");
    expect(indexRes.ok).toBe(true);

    const readRes = await host.execute(
      "memory",
      {
        action: "read",
        path: "topics/reading-craft.md",
        start_line: 1,
        end_line: 5,
      },
      "c-read",
    );
    expect(readRes.ok).toBe(true);

    const searchRes = await host.execute(
      "memory",
      {
        action: "search",
        queries: ["Schema"],
        scope: "all",
      },
      "c-search",
    );
    expect(searchRes.ok).toBe(true);

    // Also validate SDK read-only operations under validateReturns: true
    expect(
      (await host.executeSdkOperation("memory_index", {}, "sdk-idx")).ok,
    ).toBe(true);
    expect(
      (
        await host.executeSdkOperation(
          "memory_read",
          { path: "user.md", start_line: 1, end_line: 2 },
          "sdk-read",
        )
      ).ok,
    ).toBe(true);
    expect(
      (
        await host.executeSdkOperation(
          "memory_search",
          { queries: ["Schema"], scope: "memory" },
          "sdk-search",
        )
      ).ok,
    ).toBe(true);

    const bRead = await host.execute("board", { action: "read" }, "c-b-read");
    expect(bRead.ok).toBe(true);
    expect(
      (await host.executeSdkOperation("board_read", {}, "sdk-b-read")).ok,
    ).toBe(true);

    const bPatch = await host.execute(
      "board",
      {
        action: "patch",
        base_revision: 0,
        section: "Contract Section",
        section_content: "- Verified under validateReturns: true",
      },
      "c-b-patch",
    );
    expect(bPatch.ok).toBe(true);

    const bArchive = await host.execute(
      "board",
      {
        action: "archive",
        base_revision: 1,
        section: "Contract Section",
        summary_note: "Done",
      },
      "c-b-archive",
    );
    expect(bArchive.ok).toBe(true);
  });

  it("resolves 120-line BOARD.md self-deadlock (P1-8) and keeps disk & revisionBackend consistent on failure", async () => {
    const dataDir = await makeTempDir();
    let persistedState: BoardRevisionState | undefined;
    let failNextBackendWrite = false;

    const board = new BoardStore({
      dataDirectory: dataDir,
      revisionBackend: {
        readState: () => persistedState,
        writeState: (next) => {
          if (failNextBackendWrite) {
            failNextBackendWrite = false;
            throw new Error("Simulated CAS conflict in revisionBackend");
          }
          persistedState = next;
        },
      },
    });
    await board.initialize();

    // Build an external manual edit of exactly 135 lines across two sections (65 + 65 + 5 framing lines = 135 lines)
    const secALines = Array.from({ length: 65 }, (_, i) => `- active item ${i + 1}`);
    const secBLines = Array.from({ length: 65 }, (_, i) => `- done item ${i + 1}`);
    const manual135 = [
      "# Working Board",
      "",
      "## Active Work",
      ...secALines,
      "",
      "## Completed Log",
      ...secBLines,
      "",
    ].join("\n");
    const boardPath = path.join(dataDir, "board", "BOARD.md");
    await writeFile(boardPath, manual135, "utf8");

    // 1. read() succeeds cleanly on 135-line BOARD.md!
    const snap135 = await board.read();
    expect(snap135.lineCount).toBe(135);
    expect(snap135.revision).toBe(1);

    // 2. patch() adding lines rejects with capacity_exceeded before writing!
    await expect(
      board.patch({
        section: "Extra",
        sectionContent: "- more lines",
      }),
    ).rejects.toMatchObject({
      code: "capacity_exceeded",
      domainCategory: "bad_request",
    });
    expect((await board.read()).lineCount).toBe(135);

    // 3. archiveSection() shrinking the 135-line board <= 120 lines succeeds cleanly!
    const archived = await board.archiveSection({
      section: "Completed Log",
      summaryNote: "Shrunk board back below 120 lines",
    });
    expect(archived.ok).toBe(true);
    const afterShrink = await board.read();
    expect(afterShrink.lineCount).toBeLessThanOrEqual(MAX_BOARD_LINES);
    expect(afterShrink.sections.map((s) => s.slug)).toEqual(["active-work"]);

    // 4. If revisionBackend.writeState fails mid-patch, BOARD.md on disk rolls back to match revisionBackend!
    const diskBeforeFail = await readFile(boardPath, "utf8");
    failNextBackendWrite = true;
    await expect(
      board.patch({
        section: "Should Rollback",
        sectionContent: "- transient",
      }),
    ).rejects.toThrow("Simulated CAS conflict");
    expect(await readFile(boardPath, "utf8")).toBe(diskBeforeFail);
    expect((await board.read()).revision).toBe(persistedState?.currentRevision);
  });

  it("performs diff-aware non-destructive snapshot rollback (P0-3d), preserving concurrent post-snapshot inbox notes", async () => {
    const dataDir = await makeTempDir();
    const store = new MemoryStore({ dataDirectory: dataDir });
    await store.initialize();

    await store.writeManagedFile(
      "user.md",
      "# User Profile\n\n- Baseline preference before Dream.\n",
    );
    await store.writeManagedFile(
      "topics/existing-topic.md",
      '---\nkind: "topic"\nsummary: "Pre-existing topic"\nupdatedAt: "2026-11-28"\n---\n# Existing\nBaseline body.\n',
    );
    const preExistingNote = await store.appendInboxNote({
      category: "feedback",
      slug: "pre-dream-note",
      content: "Pre-existing inbox note captured in snapshot.",
      now: new Date("2026-11-28T01:00:00.000Z"),
    });

    // Sync FTS5 index before snapshot so rollback also exercises open-DB resync
    await store.syncIndex();

    const snap = await store.createSnapshot("dream-p0-3d");
    expect(snap.inboxFiles).toEqual([preExistingNote.path]);

    // Simulate an in-flight Dream run mutating user.md, creating a new topic, and removing the pre-existing note...
    await store.writeManagedFile(
      "user.md",
      "# User Profile\n\n- Corrupted mid-Dream rewrite that will abort!\n",
    );
    await store.writeManagedFile(
      "topics/aborted-dream-topic.md",
      '---\nkind: "topic"\nsummary: "Created during aborted Dream"\nupdatedAt: "2026-11-28"\n---\n# AbortedTopic\n',
    );
    await store.removeInboxNote(preExistingNote.path);

    // ...WHILE a foreground resident bot concurrently appends a brand-new live inbox note!
    const concurrentLiveNote = await store.appendInboxNote({
      category: "user",
      slug: "concurrent-live-note",
      content: "Concurrent live user note appended while Dream was running!",
      now: new Date("2026-11-28T01:05:00.000Z"),
    });

    // Dream aborts -> restoreSnapshot!
    await store.restoreSnapshot(snap.snapshotId);

    // 1. Pre-existing user.md & topics restored; post-snapshot topic removed!
    const userAfter = await store.readSpan("user.md");
    expect(String(userAfter.content)).toContain("Baseline preference before Dream.");
    expect(String(userAfter.content)).not.toContain("Corrupted mid-Dream");

    const indexAfter = await store.inspectIndex();
    expect(indexAfter.topics.map((t) => t.path)).toEqual([
      "topics/existing-topic.md",
    ]);

    // 2. Pre-existing deleted inbox note is RESTORED, AND concurrent post-snapshot inbox note is PRESERVED!
    expect(indexAfter.inbox.map((n) => n.path).sort()).toEqual(
      [preExistingNote.path, concurrentLiveNote.path].sort(),
    );

    // 3. FTS5 index reflects both preserved concurrent note and removed aborted topic!
    expect(
      (await store.search(["Concurrent live user note"], { scope: "memory" }))
        .memoryHits,
    ).toHaveLength(1);
    expect(
      (await store.search(["AbortedTopic"], { scope: "memory" })).memoryHits,
    ).toHaveLength(0);
  });

  it("separates raw CQS document reads (>200 lines, zero line prefixes), gates recall_hit strictly to bot|worker, and includes headContent on archiveSection conflict", async () => {
    const dataDir = await makeTempDir();
    const hits: string[] = [];
    const store = new MemoryStore({
      dataDirectory: dataDir,
      seedReadingCraftPath: SEED_CRAFT_PATH,
      onRecallHit: (ev) => hits.push(`${ev.actor}:${ev.ref}`),
    });

    // Uninitialized virtual raw reads work without creating memory/ on disk or recording recall_hit
    const rawVirtualIndex = await store.readRawDocument("MEMORY.md");
    expect(rawVirtualIndex.content).toContain("# Memory Directory");
    expect(rawVirtualIndex.content).not.toMatch(/^1:\s/);
    expect(hits).toEqual([]);

    // Write a 240-line topic file and verify readRawDocument returns all 240 lines unnumbered
    const bodyLines = Array.from(
      { length: 235 },
      (_, idx) => `Line ${idx + 1} of long topic`,
    ).join("\n");
    const fullTopic = `---\nkind: "rubric"\nsummary: "240-line rubric"\nupdatedAt: "2026-11-28"\n---\n${bodyLines}\n`;
    await store.writeManagedFile("topics/long-rubric.md", fullTopic);

    const rawDoc = await store.readRawDocument("topics/long-rubric.md");
    expect(rawDoc.lineCount).toBe(240);
    expect(rawDoc.content).toBe(fullTopic);
    expect(rawDoc.content).not.toContain("1: ---");
    expect(hits).toEqual([]);

    // user and dream reads must NEVER record recall_hit
    await store.readSpan("topics/long-rubric.md", { actor: "user" });
    await store.readSpan("topics/long-rubric.md", { actor: "dream" });
    expect(hits).toEqual([]);

    // bot and authorized worker reads DO record recall_hit
    await store.readSpan("topics/long-rubric.md", { actor: "bot" });
    await store.readSpan("topics/long-rubric.md", {
      actor: "worker",
      allowedRefs: new Set(["mem:topics/long-rubric.md"]),
    });
    expect(hits).toEqual([
      "bot:mem:topics/long-rubric.md",
      "worker:mem:topics/long-rubric.md",
    ]);

    // BoardStore.archiveSection conflict includes headRevision, headContent, and conflicts
    const board = new BoardStore({ dataDirectory: dataDir });
    await board.initialize();
    const r1 = await board.patch({
      author: "user",
      section: "活跃焦点",
      sectionContent: "- v1 item",
    });
    expect(r1.ok).toBe(true);
    if (!r1.ok) throw new Error("expected patch ok");

    const r2 = await board.patch({
      author: "bot",
      section: "活跃焦点",
      sectionContent: "- v1 item\n- concurrent bot addition",
    });
    expect(r2.ok).toBe(true);

    await expect(
      board.archiveSection({
        author: "user",
        section: "活跃焦点",
        baseRevision: r1.revision,
      }),
    ).rejects.toMatchObject({
      code: "board_conflict",
      details: {
        headRevision: 2,
        headContent: expect.stringContaining("concurrent bot addition"),
        conflicts: expect.arrayContaining([
          expect.objectContaining({ slug: "活跃焦点" }),
        ]),
      },
    });
  });
});

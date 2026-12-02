import { describe, expect, it } from "vitest";
import {
  applyModelStepResult,
  assertEntityRef,
  canCoalesceDraft,
  composeLocalToolHost,
  createThread,
  decideThreadCommand,
  DEFAULT_INLINE_CHAR_BUDGET,
  deriveFramePlan,
  EntityRefError,
  extractInlineEntityRefs,
  formatInlineAndSpill,
  isValidEntityRef,
  ModelStepResult,
  normalizeSteerNativeItems,
  parseEntityRef,
  partitionToolCallsByMutability,
  recordFirstVisibleText,
  recordModelResponseId,
  ThreadCommand,
  TrajectoryState,
  unwrapSteerText,
  wrapSteerText,
  type LocalToolDefinition,
  type RunConfigurationSnapshot,
  type ToolPack,
} from "./index.js";

const testConfig: RunConfigurationSnapshot = {
  model: "gpt-6-astra",
  background: true,
  stream: true,
  store: false,
  tools: [],
};

describe("Layer 0 Protocol Infrastructure (Coupled Thread Gear 1-4, EntityRef v5 & ToolPack)", () => {
  describe("Coupled Thread algebra Gear 1-4 & steer wrapping", () => {
    it("allows Gear 1 coalesce only on step 0 before visible text, locks on first text, and supports Gear 2 steer + Gear 3 preempt", () => {
      const now = "2026-12-01T00:00:00.000Z";
      let thread = createThread({
        threadId: "root-gear",
        parentThreadId: null,
        sourceTurnRef: null,
        binding: { provider: "openai", api: "responses", model: "gpt-6-astra" },
        title: null,
        objective: null,
        mountPersonalMemory: true,
        mountWorkingBoardWrite: true,
        mountSubagentControl: true,
        allowedRefs: null,
        rubricRefs: [],
        createdAt: now,
      });

      const startPlan = decideThreadCommand(
        thread,
        ThreadCommand.Submit({
          commandId: "cmd-0",
          prompt: "Initial prompt",
          source: "user",
          busyPolicy: "coalesce_or_steer",
        }),
        now,
      );
      expect(startPlan._tag).toBe("StartTurn");
      if (startPlan._tag !== "StartTurn") throw new Error("expected StartTurn");
      const started = startPlan.apply({
        turnId: "turn-0",
        inputItems: [{ role: "user", content: "Initial prompt" }],
        configuration: testConfig,
        framePlan: deriveFramePlan(thread.trajectory.base, {
          turnId: "turn-0",
          freshInstructions: "sys",
          currentBoardRev: 0,
          nextFoldedThroughTurnId: null,
          rollover: false,
        }),
      });
      expect(started.stepEpoch).toBe(1);
      thread = started.thread;

      const respRecorded = recordModelResponseId(thread, "turn-0", 1, "resp-0", now);
      expect(respRecorded.applied).toBe(true);
      thread = respRecorded.thread;
      expect(TrajectoryState.$is("Running")(thread.trajectory)).toBe(true);
      if (TrajectoryState.$is("Running")(thread.trajectory)) {
        expect(canCoalesceDraft(thread.trajectory.draft)).toBe(true);
      }

      // Gear 1 Coalesce via decideThreadCommand(coalesce_or_steer) succeeds before visible text
      const coalPlan = decideThreadCommand(
        thread,
        ThreadCommand.Submit({
          commandId: "cmd-1",
          prompt: "Merged prompt",
          source: "user",
          busyPolicy: "coalesce_or_steer",
        }),
        now,
      );
      expect(coalPlan._tag).toBe("Coalesce");
      if (coalPlan._tag !== "Coalesce") throw new Error("expected Coalesce");
      const coalesced = coalPlan.apply({
        turnId: "turn-1",
        inputItems: [{ role: "user", content: "Merged prompt" }],
        configuration: testConfig,
        framePlan: deriveFramePlan(thread.trajectory.base, {
          turnId: "turn-1",
          freshInstructions: "sys",
          currentBoardRev: 0,
          nextFoldedThroughTurnId: null,
          rollover: false,
        }),
      });
      expect(coalesced.invalidatedStep).toEqual({ turnId: "turn-0", stepEpoch: 1 });
      expect(coalesced.nextStepEpoch).toBe(2);
      expect(coalesced.cancelledRecord.status).toBe("cancelled");
      expect(coalesced.cancelledRecord.turnId).toBe("turn-0");
      thread = coalesced.thread;

      // Once visible text streams, coalesce_or_steer automatically downgrades to Gear 2 Steer!
      const firstText = recordFirstVisibleText(thread, "turn-1", 2);
      expect(firstText.applied).toBe(true);
      thread = firstText.thread;
      expect(recordFirstVisibleText(thread, "turn-1", 2).applied).toBe(false);

      // Bare Interrupt(coalesce) without text after visible text is cleanly Ignored(coalesce_window_closed)
      const rejectedCoalesce = decideThreadCommand(
        thread,
        ThreadCommand.Interrupt({
          commandId: "cmd-intr-coal",
          mode: "coalesce",
          actorId: "user",
        }),
        now,
      );
      expect(rejectedCoalesce._tag).toBe("Ignored");

      // coalesce_or_steer Submit after visible text routes to Gear 2 Steer
      const steerPlan = decideThreadCommand(
        thread,
        ThreadCommand.Submit({
          commandId: "cmd-steer",
          prompt: "Downgraded steer",
          source: "user",
          busyPolicy: "coalesce_or_steer",
        }),
        now,
      );
      expect(steerPlan._tag).toBe("Steer");
      if (steerPlan._tag !== "Steer") throw new Error("expected Steer");
      thread = steerPlan.apply(
        normalizeSteerNativeItems([{ role: "user", content: "Downgraded steer" }], "openai"),
      ).thread;

      // Gear 3 Preempt advances interactionIndex, invalidates epoch 2, drains steers + new steer into prefix
      const preemptPlan = decideThreadCommand(
        thread,
        ThreadCommand.Submit({
          commandId: "cmd-preempt",
          prompt: "Upgraded preempt",
          source: "user",
          busyPolicy: "preempt",
        }),
        now,
      );
      expect(preemptPlan._tag).toBe("Preempt");
      if (preemptPlan._tag !== "Preempt") throw new Error("expected Preempt");
      const preempted = preemptPlan.apply(
        normalizeSteerNativeItems([{ role: "user", content: "Upgraded preempt" }], "openai"),
        [],
      );
      expect(preempted.invalidatedStep).toEqual({ turnId: "turn-1", stepEpoch: 2 });
      expect(preempted.nextStepEpoch).toBe(3);
      thread = preempted.thread;
      if (TrajectoryState.$is("Running")(thread.trajectory)) {
        expect(thread.trajectory.draft.interactionIndex).toBe(1);
        expect(thread.trajectory.draft.pendingSteers).toHaveLength(0);
        expect(thread.trajectory.draft.prefix).toHaveLength(2);
        expect(canCoalesceDraft(thread.trajectory.draft)).toBe(false);
      }

      // Finishing step 1 completes the turn and advances CommittedBase; Interrupt on Idle is Ignored
      const completed = applyModelStepResult(
        thread,
        ModelStepResult.Completed({
          turnId: "turn-1",
          stepEpoch: 3,
          status: "completed",
          items: [{ type: "message", role: "assistant", phase: "final_answer", content: "Done" }],
          responseId: "resp-1",
          response: null,
          diagnostic: null,
          usage: null,
        }),
        now,
      );
      expect(completed._tag).toBe("FinishedTurn");
      if (completed._tag === "FinishedTurn") {
        expect(completed.advancesBase).toBe(true);
        thread = completed.thread;
      }
      expect(
        decideThreadCommand(
          thread,
          ThreadCommand.Interrupt({ commandId: "cmd-late", mode: "preempt_step", actorId: "user" }),
          now,
        )._tag,
      ).toBe("Ignored");
    });

    it("wraps and unwraps <steer_update> idempotently across OpenAI and Gemini native items", () => {
      const wrapped = wrapSteerText("改看 3908 第 797 行");
      expect(wrapped).toBe("<steer_update>\n改看 3908 第 797 行\n</steer_update>");
      expect(wrapSteerText(wrapped)).toBe(wrapped);
      expect(unwrapSteerText(wrapped)).toBe("改看 3908 第 797 行");

      expect(
        normalizeSteerNativeItems(
          [{ role: "user", content: "聚焦雪原对白" }],
          "openai",
        ),
      ).toEqual([
        {
          role: "user",
          content: "<steer_update>\n聚焦雪原对白\n</steer_update>",
        },
      ]);

      expect(
        normalizeSteerNativeItems(
          [{ type: "user_input", content: [{ type: "text", text: "聚焦雪原对白" }] }],
          "gemini",
        ),
      ).toEqual([
        {
          type: "user_input",
          content: [
            {
              type: "text",
              text: "<steer_update>\n聚焦雪原对白\n</steer_update>",
            },
          ],
        },
      ]);
    });
  });

  describe("Portable Schema v5 EntityRef & 2,400-char Inline-and-Spill", () => {
    it("parses Schema v5 EntityRef namespaces (`thread:`, `turn:`, `doc:`, `artifact:`), rejects retired `job:`/`epoch:`/`group:` and host paths", () => {
      expect(DEFAULT_INLINE_CHAR_BUDGET).toBe(2_400);
      expect(parseEntityRef("turn:astra/t_42")).toEqual({
        raw: "turn:astra/t_42",
        namespace: "turn",
        target: "astra/t_42",
      });
      expect(parseEntityRef("thread:sub_7f2")).toEqual({
        raw: "thread:sub_7f2",
        namespace: "thread",
        target: "sub_7f2",
      });
      expect(parseEntityRef("board#active-hypotheses")).toEqual({
        raw: "board#active-hypotheses",
        namespace: "board",
        target: "BOARD.md",
        anchor: "active-hypotheses",
      });
      expect(parseEntityRef("doc:3907#L722-L792")).toEqual({
        raw: "doc:3907#L722-L792",
        namespace: "doc",
        target: "3907",
        anchor: "L722-L792",
      });
      expect(assertEntityRef("mem:topics/reading-craft.md")).toBe(
        "mem:topics/reading-craft.md",
      );
      expect(assertEntityRef("vault:papers/2026/stale.pdf")).toBe(
        "vault:papers/2026/stale.pdf",
      );
      expect(assertEntityRef("artifact:sub_9/biblio.bib")).toBe(
        "artifact:sub_9/biblio.bib",
      );
      expect(assertEntityRef("ext:arxiv:2607.04576")).toBe(
        "ext:arxiv:2607.04576",
      );
      expect(assertEntityRef("kg:state_node_1")).toBe("kg:state_node_1");
      expect(assertEntityRef("skill:close-read-v1")).toBe("skill:close-read-v1");

      expect(
        extractInlineEntityRefs(
          "See thread:sub_1, doc:3907#L1-L10, and legacy job:old_1 or epoch:e_1.",
        ),
      ).toEqual(["thread:sub_1", "doc:3907#L1-L10"]);

      for (const bad of [
        "",
        "job:j_7f2",
        "epoch:ep_1",
        "group:grp_1",
        "thread:nested/path",
        "/Users/hzer/secret.md",
        "mem:/Users/hzer/memory/user.md",
        "vault:C:\\Users\\hzer\\doc.pdf",
        "mem:topics/../../etc/passwd",
        "mem:file:///etc/hosts",
        "doc:3907#../secret",
        "doc:3907#/Users/hzer/key",
        "doc:3907#/home/user/key",
        "doc:3907#C:\\Windows\\win.ini",
        "doc:3907#foo\\bar",
        "doc:3907#foo\0bar",
        "turn:missing_slash",
        "ext:missing_second_colon",
        "unknown:123",
      ]) {
        expect(isValidEntityRef(bad)).toBe(false);
        expect(() => parseEntityRef(bad)).toThrow(EntityRefError);
      }
    });

    it("formats Inline & Spill envelopes with 2,400 default budget, 1-hop relatedRefs, and deterministic recall cursors", () => {
      const body = Array.from(
        { length: 40 },
        (_, i) => `Line ${i + 1}: Verified evidence block from script.`,
      ).join("\n");

      const fitsDefault = formatInlineAndSpill({
        ref: "thread:sub_7f2",
        content: body,
      });
      expect(fitsDefault.hasMore).toBe(false);

      const spilled = formatInlineAndSpill({
        ref: "thread:sub_7f2",
        summary: "Completed verification across 3 chapters.",
        relatedRefs: ["doc:3907#L722-L792", "mem:topics/reading-craft.md"],
        content: body,
        inlineBudgetChars: 240,
      });

      expect(spilled.hasMore).toBe(true);
      expect(spilled.spilledChars).toBeGreaterThan(0);
      expect(spilled.nextOffset).toBe(spilled.inlineText.length);
      expect(spilled.formattedBlock).toContain("[ref: thread:sub_7f2]");
      expect(spilled.formattedBlock).toContain(
        "Related: doc:3907#L722-L792, mem:topics/reading-craft.md",
      );
      expect(spilled.formattedBlock).toContain(
        `recall("thread:sub_7f2", offset=${spilled.nextOffset})`,
      );

      const tail = formatInlineAndSpill({
        ref: "thread:sub_7f2",
        content: body,
        offset: spilled.nextOffset!,
        inlineBudgetChars: 10_000,
      });
      expect(tail.hasMore).toBe(false);
      expect(tail.spilledChars).toBe(0);
      expect(spilled.inlineText + tail.inlineText).toBe(body);
    });
  });

  describe("Modular ToolPack composition & mutability batching", () => {
    const webDef: LocalToolDefinition = {
      name: "read_web",
      capability: "public_web",
      mutability: "read_only",
      description: "Read web",
      parameters: { type: "object" },
    };
    const recallDef: LocalToolDefinition = {
      name: "recall",
      capability: "graph_recall",
      mutability: "read_only",
      description: "Recall entity",
      parameters: { type: "object" },
    };
    const memDef: LocalToolDefinition = {
      name: "memory",
      capability: "personal_memory",
      mutability: "append_only",
      description: "Personal memory",
      parameters: { type: "object" },
    };
    const boardDef: LocalToolDefinition = {
      name: "board",
      capability: "working_board",
      mutability: "state_mutating",
      description: "Working board",
      parameters: { type: "object" },
    };

    const packs: ToolPack[] = [
      {
        name: "pack-a",
        definitions: [webDef, recallDef],
        execute: async (name, _args, ctx) => ({
          ok: true,
          tool: name,
          threadId: ctx.threadId,
        }),
      },
      {
        name: "pack-b",
        definitions: [memDef, boardDef],
        execute: async (name) => ({ ok: true, tool: name }),
      },
    ];

    it("enforces capability whitelists for isolated Subagent hosts and blocks unauthorized calls", async () => {
      const subagentHost = composeLocalToolHost(packs, {
        threadId: "sub-1",
        allowedCapabilities: ["public_web", "graph_recall"],
        allowedRefs: null,
      });
      expect(subagentHost.definitions.map((d) => d.name)).toEqual([
        "read_web",
        "recall",
      ]);
      expect(subagentHost.definitionFor("memory")).toBeUndefined();

      expect(
        await subagentHost.execute("read_web", {}, "inv-1"),
      ).toMatchObject({ ok: true, tool: "read_web", threadId: "sub-1" });

      expect(
        await subagentHost.execute("memory", { action: "read" }, "inv-2"),
      ).toMatchObject({
        ok: false,
        error: { code: "capability_denied" },
      });
    });

    it("partitions contiguous read_only calls into parallel batches while keeping mutating calls serial", () => {
      const fullHost = composeLocalToolHost(packs);
      const sequence = [
        { id: "1", name: "read_web" },
        { id: "2", name: "recall" },
        { id: "3", name: "board" },
        { id: "4", name: "memory" },
        { id: "5", name: "read_web" },
        { id: "6", name: "read_web" },
      ];
      const batches = partitionToolCallsByMutability(
        sequence,
        (c) => c.name,
        (name) => fullHost.definitionFor(name),
      );
      expect(
        batches.map((b) => ({
          parallel: b.parallel,
          ids: b.calls.map((c) => c.id),
        })),
      ).toEqual([
        { parallel: true, ids: ["1", "2"] },
        { parallel: false, ids: ["3"] },
        { parallel: false, ids: ["4"] },
        { parallel: true, ids: ["5", "6"] },
      ]);

      const unregisteredBatches = partitionToolCallsByMutability(
        [
          { id: "u1", name: "read_web" },
          { id: "u2", name: "recall" },
        ],
        (c) => c.name,
        () => undefined,
      );
      expect(unregisteredBatches).toEqual([
        { parallel: false, calls: [{ id: "u1", name: "read_web" }] },
        { parallel: false, calls: [{ id: "u2", name: "recall" }] },
      ]);
    });
  });
});

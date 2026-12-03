import { describe, expect, it } from "vitest";
import {
  assertEntityRef,
  composeLocalToolHost,
  DEFAULT_INLINE_CHAR_BUDGET,
  EntityRefError,
  EvaluatedInterruptDecision,
  extractInlineEntityRefs,
  formatInlineAndSpill,
  InterruptOutcome,
  InterruptRequest,
  isValidEntityRef,
  normalizeSteerNativeItems,
  parseEntityRef,
  partitionToolCallsByMutability,
  TurnStateMachine,
  unwrapSteerText,
  wrapSteerText,
  type LocalToolDefinition,
  type ToolPack,
} from "./index.js";

describe("Layer 0 Protocol Infrastructure (TurnStateMachine, EntityRef v5 & ToolPack)", () => {
  describe("8-state TurnStateMachine & Gear 1-4 exhaustive ADT semantics", () => {
    it("allows Gear 1 coalesce only in Phase 0 before visible text and supports atomic fallback once text streams", () => {
      const fsm = new TurnStateMachine();
      expect(fsm.inspect()).toMatchObject({
        phase: "PREPARING",
        interactionIndex: 0,
        visibleChars: 0,
        canCoalesce: true,
      });

      fsm.turnStarted("turn-0", 0);
      fsm.responseIdAssigned("resp-0");
      expect(fsm.inspect()).toMatchObject({
        phase: "STEP_QUEUED_OR_THINKING",
        turnId: "turn-0",
        responseId: "resp-0",
        canCoalesce: true,
      });

      const c1 = fsm.evaluateInterrupt(
        InterruptRequest.Coalesce({
          mergedInput: [{ role: "user", content: "Merged prompt" }],
        }),
      );
      expect(c1).toEqual(
        EvaluatedInterruptDecision.Coalesce({
          mergedInput: [{ role: "user", content: "Merged prompt" }],
        }),
      );
      expect(fsm.phase).toBe("CANCELLING_TURN");

      fsm.coalesceRestarted("turn-1", 0);
      expect(fsm.inspect()).toMatchObject({
        phase: "STEP_QUEUED_OR_THINKING",
        turnId: "turn-1",
        visibleChars: 0,
        canCoalesce: true,
      });

      fsm.visibleTextDelta(4);
      expect(fsm.inspect()).toMatchObject({
        phase: "STEP_STREAMING_TEXT",
        visibleChars: 4,
        canCoalesce: false,
      });

      expect(
        fsm.evaluateInterrupt(
          InterruptRequest.Coalesce({
            mergedInput: [{ role: "user", content: "Too late" }],
          }),
        ),
      ).toEqual(
        EvaluatedInterruptDecision.Immediate({
          outcome: InterruptOutcome.Rejected({
            phase: "STEP_STREAMING_TEXT",
            reason: "visible_text_already_emitted",
          }),
        }),
      );

      expect(
        fsm.evaluateInterrupt(
          InterruptRequest.Coalesce({
            fallback: "steer",
            mergedInput: [{ role: "user", content: "Downgraded steer" }],
          }),
        ),
      ).toEqual(
        EvaluatedInterruptDecision.Immediate({
          outcome: InterruptOutcome.Steered({
            queuedCount: 1,
            downgradedFromCoalesce: true,
          }),
        }),
      );
      expect(fsm.pendingSteerCount).toBe(1);

      expect(
        fsm.evaluateInterrupt(
          InterruptRequest.Coalesce({
            fallback: "preempt_step",
            mergedInput: [{ role: "user", content: "Upgraded preempt" }],
          }),
        ),
      ).toEqual(
        EvaluatedInterruptDecision.PreemptStep({
          interactionIndex: 0,
          downgradedFromCoalesce: true,
        }),
      );
      expect(fsm.phase).toBe("PREEMPTING_STEP");
      expect(fsm.pendingSteerCount).toBe(2);

      fsm.enterStepBoundary();
      expect(fsm.phase).toBe("STEP_BOUNDARY");
      const drained = fsm.drainSteerQueue();
      expect(drained).toHaveLength(2);
      expect(fsm.pendingSteerCount).toBe(0);

      fsm.beginNextStep(1);
      expect(fsm.inspect()).toMatchObject({
        phase: "STEP_QUEUED_OR_THINKING",
        interactionIndex: 1,
        canCoalesce: false,
      });

      fsm.markTerminal("completed");
      expect(fsm.steer([{ role: "user", content: "After terminal" }])).toEqual({
        accepted: false,
        queuedCount: 0,
        reason: "already_terminal",
      });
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

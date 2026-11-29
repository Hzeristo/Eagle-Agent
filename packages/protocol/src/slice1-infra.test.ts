import { Effect } from "effect";
import { describe, expect, it } from "vitest";
import {
  assertEntityRef,
  composeLocalToolHost,
  createTurnExecutionController,
  createTurnExecutionHandle,
  EntityRefError,
  formatInlineAndSpill,
  isValidEntityRef,
  normalizeSteerNativeItems,
  parseEntityRef,
  partitionToolCallsByMutability,
  TurnEventChannel,
  TurnStateMachine,
  unwrapSteerText,
  wrapSteerText,
  type LocalToolDefinition,
  type NormalizedEvent,
  type ToolPack,
} from "./index.js";

describe("Slice 1 Protocol Infrastructure", () => {
  describe("8-state TurnStateMachine & Gear 1-4 semantics", () => {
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

      // Coalesce succeeds in STEP_QUEUED_OR_THINKING with 0 visible chars
      const c1 = fsm.evaluateInterrupt({
        kind: "coalesce",
        mergedInput: [{ role: "user", content: "Merged prompt" }],
      });
      expect(c1).toEqual({
        action: "coalesce",
        mergedInput: [{ role: "user", content: "Merged prompt" }],
      });
      expect(fsm.phase).toBe("CANCELLING_TURN");

      // Restart after coalesce resets to STEP_QUEUED_OR_THINKING
      fsm.coalesceRestarted("turn-1", 0);
      expect(fsm.inspect()).toMatchObject({
        phase: "STEP_QUEUED_OR_THINKING",
        turnId: "turn-1",
        visibleChars: 0,
        canCoalesce: true,
      });

      // First visible text character flips phase to STEP_STREAMING_TEXT and locks out coalesce
      fsm.visibleTextDelta(4);
      expect(fsm.inspect()).toMatchObject({
        phase: "STEP_STREAMING_TEXT",
        visibleChars: 4,
        canCoalesce: false,
      });

      expect(
        fsm.evaluateInterrupt({
          kind: "coalesce",
          mergedInput: [{ role: "user", content: "Too late" }],
        }),
      ).toEqual({
        action: "immediate",
        outcome: {
          kind: "rejected",
          phase: "STEP_STREAMING_TEXT",
          reason: "visible_text_already_emitted",
        },
      });

      // Fallback="steer" atomically downgrades coalesce into Gear 2 steer queue
      expect(
        fsm.evaluateInterrupt({
          kind: "coalesce",
          fallback: "steer",
          mergedInput: [{ role: "user", content: "Downgraded steer" }],
        }),
      ).toEqual({
        action: "immediate",
        outcome: {
          kind: "steered",
          queuedCount: 1,
          downgradedFromCoalesce: true,
        },
      });
      expect(fsm.pendingSteerCount).toBe(1);

      // Fallback="preempt_step" atomically upgrades coalesce into Gear 3 preemption
      expect(
        fsm.evaluateInterrupt({
          kind: "coalesce",
          fallback: "preempt_step",
          mergedInput: [{ role: "user", content: "Upgraded preempt" }],
        }),
      ).toEqual({
        action: "preempt_step",
        interactionIndex: 0,
        downgradedFromCoalesce: true,
      });
      expect(fsm.phase).toBe("PREEMPTING_STEP");
      expect(fsm.pendingSteerCount).toBe(2);

      // Step boundary drains steer queue cleanly and moves to interaction 1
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

    it("maintains step-by-step backpressure on TurnEventChannel while waking immediately on interrupt()", async () => {
      let emittedSecond = false;
      let interruptResolved = false;
      const fsm = new TurnStateMachine();
      fsm.turnStarted("t-chan", 0);

      let resolveInterrupt!: () => void;
      const interruptPromise = new Promise<void>((r) => {
        resolveInterrupt = r;
      });

      const channel = new TurnEventChannel(
        Effect.gen(function* () {
          const ev0: NormalizedEvent = {
            kind: "lifecycle",
            sourceType: "test",
            status: "in_progress",
            eventIndex: 0,
          };
          yield* channel.emit(ev0);
          // Should pause on demand until either next() or interrupt()!
          emittedSecond = true;
          if (fsm.phase === "CANCELLING_TURN") {
            fsm.markTerminal("cancelled");
            resolveInterrupt();
          }
        }).pipe((eff) => () => eff),
        Effect.runPromise,
      );

      const handle = createTurnExecutionHandle({
        channel,
        inspectState: () => fsm.inspect(),
        steer: (items) => fsm.steer(items),
        interrupt: async (req) => {
          fsm.evaluateInterrupt(req);
          await interruptPromise;
          interruptResolved = true;
          return { kind: "aborted_turn", status: "cancelled" };
        },
      });

      const first = await handle.next();
      expect(first.value).toMatchObject({ kind: "lifecycle", eventIndex: 0 });
      expect(emittedSecond).toBe(false);

      // Calling interrupt() without calling next() must NOT deadlock!
      const outcome = await handle.interrupt({ kind: "abort_turn" });
      expect(interruptResolved).toBe(true);
      expect(outcome).toEqual({ kind: "aborted_turn", status: "cancelled" });
      expect(await handle.next()).toEqual({ value: undefined, done: true });
    });

    it("settles all pending interrupt() waiters via RAII finally on driver failure or consumer detach", async () => {
      // 1. Driver throws unexpected failure while preempt_step waiter is pending
      let rejectDriver!: (err: Error) => void;
      const fsm1 = new TurnStateMachine();
      fsm1.turnStarted("t-err", 0);
      fsm1.visibleTextDelta(5);

      const { execution: execErr } = createTurnExecutionController(
        fsm1,
        undefined,
        () =>
          new Promise<void>((_resolve, reject) => {
            rejectDriver = reject;
          }),
        Effect.runPromise,
      );

      const nextPromise = execErr.next();
      const preemptPromise = execErr.interrupt({ kind: "preempt_step" });
      rejectDriver(new Error("transport socket blown"));

      await expect(nextPromise).rejects.toThrow("transport socket blown");
      await expect(preemptPromise).resolves.toEqual({
        kind: "rejected",
        phase: "TERMINAL",
        reason: "already_terminal",
      });

      // 2. Consumer detaches via return() while abort waiter is pending
      const fsm2 = new TurnStateMachine();
      fsm2.turnStarted("t-detach", 0);
      const { execution: execDetach } = createTurnExecutionController(
        fsm2,
        undefined,
        (ctx) =>
          Effect.gen(function* () {
            yield* ctx.channel.emit({
              kind: "lifecycle",
              sourceType: "test",
              status: "in_progress",
              eventIndex: 0,
            });
            yield* ctx.channel.emit({
              kind: "lifecycle",
              sourceType: "test",
              status: "in_progress",
              eventIndex: 1,
            });
          }),
        Effect.runPromise,
      );

      await execDetach.next();
      const abortWait = execDetach.interrupt({ kind: "abort_turn" });
      await execDetach.return(undefined);
      await expect(abortWait).resolves.toEqual({
        kind: "aborted_turn",
        status: "cancelled",
      });

      // 3. Calling return() BEFORE next() latches #closed = true without starting the driver,
      //    and subsequent interrupt() resolves immediately without spawning startDriver (P2-1)!
      let driverStarted = false;
      const fsm3 = new TurnStateMachine({ turnId: "t-unstarted" });
      const { execution: execUnstarted } = createTurnExecutionController(
        fsm3,
        undefined,
        async () => {
          driverStarted = true;
        },
        Effect.runPromise,
      );
      await expect(execUnstarted.return(undefined)).resolves.toEqual({
        value: undefined,
        done: true,
      });
      expect(driverStarted).toBe(false);
      expect(execUnstarted.inspectState()).toMatchObject({
        phase: "TERMINAL",
        terminalStatus: "cancelled",
      });
      await expect(
        execUnstarted.interrupt({ kind: "abort_turn" }),
      ).resolves.toEqual({
        kind: "rejected",
        phase: "TERMINAL",
        reason: "already_terminal",
      });
      expect(driverStarted).toBe(false);
    });
  });

  describe("Portable EntityRef & Inline-and-Spill", () => {
    it("parses all active and reserved EntityRef namespaces and rejects absolute host paths", () => {
      expect(parseEntityRef("turn:astra/t_42")).toEqual({
        raw: "turn:astra/t_42",
        namespace: "turn",
        target: "astra/t_42",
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
      expect(assertEntityRef("artifact:job_9/biblio.bib")).toBe(
        "artifact:job_9/biblio.bib",
      );
      expect(assertEntityRef("ext:arxiv:2607.04576")).toBe(
        "ext:arxiv:2607.04576",
      );
      expect(assertEntityRef("kg:state_node_1")).toBe("kg:state_node_1");
      expect(assertEntityRef("skill:close-read-v1")).toBe("skill:close-read-v1");

      for (const bad of [
        "",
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

    it("formats Inline & Spill envelopes with 1-hop relatedRefs and deterministic recall cursors", () => {
      const body = Array.from(
        { length: 40 },
        (_, i) => `Line ${i + 1}: Verified evidence block from script.`,
      ).join("\n");

      const spilled = formatInlineAndSpill({
        ref: "job:j_7f2",
        summary: "Completed verification across 3 chapters.",
        relatedRefs: ["doc:3907#L722-L792", "mem:topics/reading-craft.md"],
        content: body,
        inlineBudgetChars: 240,
      });

      expect(spilled.hasMore).toBe(true);
      expect(spilled.spilledChars).toBeGreaterThan(0);
      expect(spilled.nextOffset).toBe(spilled.inlineText.length);
      expect(spilled.formattedBlock).toContain("[ref: job:j_7f2]");
      expect(spilled.formattedBlock).toContain(
        "Related: doc:3907#L722-L792, mem:topics/reading-craft.md",
      );
      expect(spilled.formattedBlock).toContain(
        `recall("job:j_7f2", offset=${spilled.nextOffset})`,
      );

      const tail = formatInlineAndSpill({
        ref: "job:j_7f2",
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
          actor: ctx.actor,
        }),
      },
      {
        name: "pack-b",
        definitions: [memDef, boardDef],
        execute: async (name) => ({ ok: true, tool: name }),
      },
    ];

    it("enforces capability whitelists for zero-persona Worker hosts and blocks unauthorized calls", async () => {
      const workerHost = composeLocalToolHost(packs, {
        actor: "worker",
        allowedCapabilities: ["public_web", "graph_recall"],
      });
      expect(workerHost.definitions.map((d) => d.name)).toEqual([
        "read_web",
        "recall",
      ]);
      expect(workerHost.definitionFor("memory")).toBeUndefined();

      expect(
        await workerHost.execute("read_web", {}, "inv-1"),
      ).toMatchObject({ ok: true, tool: "read_web", actor: "worker" });

      expect(
        await workerHost.execute("memory", { action: "read" }, "inv-2"),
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

      // Unregistered definitions must NEVER infer read_only from tool names: conservative serial fallback!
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

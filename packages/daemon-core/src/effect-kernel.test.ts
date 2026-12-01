import { Effect, Exit, Fiber, Optic, Scope } from "effect";
import { describe, expect, it } from "vitest";
import {
  isCodedDomainError,
  SuspendReason,
  ThreadGateSpec,
  type ThreadMountPolicy,
  YieldGateSignal,
} from "@mas-chat/protocol";
import {
  analyzeSelectiveWorkflowStatic,
  CapApprovalGate,
  CapPersonalMemory,
  CapPublicWeb,
  CapSubagentControl,
  CapSuspendGate,
  capabilitiesForMountPolicy,
  DaemonKernelError,
  executeSelectiveWorkflowEffect,
  KernelBudgetExceededError,
  KernelInputValidationError,
  makePtcReadOnlyCapabilityContext,
  makeRootCapabilityContext,
  makeSubagentCapabilityContext,
  modifyOptionalEffect,
  modifyTraversalEffect,
  runScopedCellBurst,
  type SelectiveWorkflowProgram,
} from "./effect-kernel.js";

describe("Official Effect 4 Kernel Foundation (@mas-chat/daemon-core Schema v5)", () => {
  it("enforces compile-time CapabilityEnv (R) boundaries across Root, Subagent, and Read-Only PTC roles", async () => {
    const subagentProgram = Effect.gen(function* () {
      const web = yield* CapPublicWeb;
      return web.threadId;
    });

    const ranInSubagent = await Effect.runPromise(
      Effect.provide(subagentProgram, makeSubagentCapabilityContext("sub-42")),
    );
    expect(ranInSubagent).toBe("sub-42");

    const memoryProgram = Effect.gen(function* () {
      const mem = yield* CapPersonalMemory;
      return mem.scope;
    });

    const ranInRoot = await Effect.runPromise(
      Effect.provide(memoryProgram, makeRootCapabilityContext("thr-root")),
    );
    expect(ranInRoot).toBe("personal_memory");

    const rootPolicy: ThreadMountPolicy = {
      mountPersonalMemory: true,
      mountWorkingBoardWrite: true,
      mountSubagentControl: true,
    };
    const subPolicy: ThreadMountPolicy = {
      mountPersonalMemory: false,
      mountWorkingBoardWrite: false,
      mountSubagentControl: false,
    };

    expect(capabilitiesForMountPolicy(rootPolicy)).toEqual(
      expect.arrayContaining([
        "public_web",
        "graph_recall",
        "suspend_gate",
        "personal_memory",
        "working_board_read",
        "working_board",
        "subagent_control",
      ]),
    );
    const subCaps = capabilitiesForMountPolicy(subPolicy);
    expect(subCaps).toContain("public_web");
    expect(subCaps).toContain("graph_recall");
    expect(subCaps).toContain("suspend_gate");
    expect(subCaps).not.toContain("personal_memory");
    expect(subCaps).not.toContain("working_board");
    expect(subCaps).not.toContain("subagent_control");

    // Compile-time negative proof: Subagent and PTC environments physically lack privileged tags!
    if (false as boolean) {
      // @ts-expect-error SubagentCapabilityEnv excludes CapPersonalMemory at compile time
      void Effect.runPromise(Effect.provide(memoryProgram, makeSubagentCapabilityContext("sub-42")));
      // @ts-expect-error SubagentCapabilityEnv excludes CapSubagentControl at compile time
      void Effect.runPromise(Effect.provide(CapSubagentControl, makeSubagentCapabilityContext("sub-42")));
      // @ts-expect-error SubagentCapabilityEnv excludes CapApprovalGate at compile time
      void Effect.runPromise(Effect.provide(CapApprovalGate, makeSubagentCapabilityContext("sub-42")));
      // @ts-expect-error PtcReadOnlyCapabilityEnv excludes CapSuspendGate at compile time
      void Effect.runPromise(Effect.provide(CapSuspendGate, makePtcReadOnlyCapabilityContext("sub-42")));
    }
  });

  it("narrows TaggedError unions via Effect.catchTag and satisfies CodedDomainError invariants", async () => {
    const kernelErr = new DaemonKernelError("unknown_thread", "Thread 'x' missing");
    expect(isCodedDomainError(kernelErr)).toBe(true);
    expect(kernelErr.domainCategory).toBe("not_found");

    const budgetErr = new KernelBudgetExceededError({
      code: "daily_budget_exceeded",
      message: "Daily cap hit",
    });
    expect(isCodedDomainError(budgetErr)).toBe(true);
    expect(budgetErr.domainCategory).toBe("rate_limited");

    const failing: Effect.Effect<
      string,
      KernelInputValidationError | KernelBudgetExceededError
    > = Effect.fail(budgetErr);

    const recovered = await Effect.runPromise(
      failing.pipe(
        Effect.catchTag("KernelBudgetExceededError", (err) =>
          Effect.succeed(`recovered:${err.code}`),
        ),
        Effect.catchTag("KernelInputValidationError", (err) =>
          Effect.succeed(`bad_input:${err.code}`),
        ),
      ),
    );
    expect(recovered).toBe("recovered:daily_budget_exceeded");
  });

  it("guarantees reverse-order Scope RAII teardown across Completed, YieldGateSignal Suspended, and Interrupted cell bursts", async () => {
    const releaseLog: string[] = [];

    const gate = ThreadGateSpec.All({ threadIds: ["sub-a", "sub-b"] });
    const suspendedOutcome = await Effect.runPromise(
      runScopedCellBurst(
        Effect.gen(function* () {
          yield* Effect.acquireRelease(Effect.succeed("socket"), () =>
            Effect.sync(() => {
              releaseLog.push("close:socket");
            }),
          );
          yield* Effect.acquireRelease(Effect.succeed("sandbox-proc"), () =>
            Effect.sync(() => {
              releaseLog.push("close:sandbox-proc");
            }),
          );
          return yield* Effect.fail(
            new YieldGateSignal({
              callId: "call_wait_1",
              reason: SuspendReason.AwaitingThreads({ gate }),
              deadlineAt: "2026-12-01T12:00:00.000Z",
            }),
          );
        }),
      ),
    );

    expect(suspendedOutcome._tag).toBe("Suspended");
    if (suspendedOutcome._tag === "Suspended") {
      expect(suspendedOutcome.callId).toBe("call_wait_1");
      expect(suspendedOutcome.reason).toEqual(SuspendReason.AwaitingThreads({ gate }));
      expect(suspendedOutcome.deadlineAt).toBe("2026-12-01T12:00:00.000Z");
    }
    expect(releaseLog).toEqual(["close:sandbox-proc", "close:socket"]);

    const interruptReleases: string[] = [];
    await Effect.runPromise(
      Effect.gen(function* () {
        const scope = yield* Scope.make();
        const fiber = yield* Effect.acquireRelease(
          Effect.succeed("child-python"),
          () =>
            Effect.sync(() => {
              interruptReleases.push("killed:child-python");
            }),
        ).pipe(
          Effect.andThen(Effect.never),
          Scope.provide(scope),
          Effect.forkDetach,
        );
        yield* Effect.yieldNow;
        yield* Fiber.interrupt(fiber);
        yield* Scope.close(scope, Exit.void);
      }),
    );
    expect(interruptReleases).toEqual(["killed:child-python"]);
  });

  it("executes parallel Effectful Traversals via official effect/Optic with identity short-circuit", async () => {
    interface SectionItem {
      readonly id: string;
      readonly status: "pending" | "verified";
      readonly text: string;
    }
    interface ResearchPlan {
      readonly sections: ReadonlyArray<SectionItem>;
      readonly title: string;
    }

    const plan: ResearchPlan = {
      title: "Vol 3 Cross-Check",
      sections: [
        { id: "s1", status: "pending", text: "alpha" },
        { id: "s2", status: "verified", text: "beta" },
        { id: "s3", status: "pending", text: "gamma" },
      ],
    };

    const pendingSectionsT = Optic.id<ResearchPlan>()
      .key("sections")
      .forEach((sec) =>
        sec.refine(
          (s): s is SectionItem & { readonly status: "pending" } =>
            s.status === "pending",
        ),
      );

    const noopResult = await Effect.runPromise(
      modifyTraversalEffect(plan, pendingSectionsT, (sec) => Effect.succeed(sec)),
    );
    expect(noopResult).toBe(plan);

    const allSectionsT = Optic.id<ResearchPlan>()
      .key("sections")
      .forEach((sec) => sec);
    const updated = await Effect.runPromise(
      modifyTraversalEffect(
        plan,
        allSectionsT,
        (sec) =>
          sec.status === "pending"
            ? Effect.succeed({ ...sec, status: "verified" as const, text: sec.text.toUpperCase() })
            : Effect.succeed(sec),
        { concurrency: 2 },
      ),
    );
    expect(updated.sections[0]).toEqual({ id: "s1", status: "verified", text: "ALPHA" });
    expect(updated.sections[1]).toBe(plan.sections[1]);
    expect(updated.sections[2]).toEqual({ id: "s3", status: "verified", text: "GAMMA" });

    const titleL = Optic.id<ResearchPlan>().key("title");
    const retitled = await Effect.runPromise(
      modifyOptionalEffect(updated, titleL, (t) => Effect.succeed(`${t} [OK]`)),
    );
    expect(retitled.title).toBe("Vol 3 Cross-Check [OK]");
  });

  it("evaluates Selective Workflow programs via both 0-IO Static Analyzer and Live Effect Interpreter (TypeLambda)", async () => {
    let executedCount = 0;

    const workflow: SelectiveWorkflowProgram<string> = (alg) => {
      const fetchPair = alg.parAll([
        alg.step({
          id: "fetch-web",
          capability: "public_web",
          estimatedCostUsd: 0.005,
          run: () => Effect.sync(() => ((executedCount += 1), "doc:1")),
        }),
        alg.step({
          id: "scan-vault",
          capability: "local_vault_ro",
          estimatedCostUsd: 0.002,
          run: () => Effect.sync(() => ((executedCount += 1), "vault:notes/a.md")),
        }),
      ]);

      const hasConflict = alg.map(fetchPair, ([w, v]) => w.length > 0 && v.length > 0);
      return alg.branch(
        hasConflict,
        alg.step({
          id: "commit-outbox-approval",
          capability: "working_board",
          requiresApproval: true,
          estimatedCostUsd: 0.02,
          run: () => Effect.sync(() => ((executedCount += 1), "approved-update")),
        }),
        alg.step({
          id: "silent-archive",
          capability: "sandbox_artifact",
          estimatedCostUsd: 0.004,
          run: () => Effect.sync(() => ((executedCount += 1), "archived")),
        }),
      );
    };

    const staticMeta = analyzeSelectiveWorkflowStatic(workflow);
    expect(executedCount).toBe(0);
    expect(staticMeta.stepIds).toEqual([
      "fetch-web",
      "scan-vault",
      "commit-outbox-approval",
      "silent-archive",
    ]);
    expect([...staticMeta.requiredCapabilities].sort()).toEqual([
      "local_vault_ro",
      "public_web",
      "sandbox_artifact",
      "working_board",
    ]);
    expect(staticMeta.approvalStepIds).toEqual(["commit-outbox-approval"]);
    expect(staticMeta.maxParallelism).toBe(2);
    expect(staticMeta.estimatedMaxCostUsd).toBe(0.027);

    const liveResult = await Effect.runPromise(executeSelectiveWorkflowEffect(workflow));
    expect(liveResult).toBe("approved-update");
    expect(executedCount).toBe(3);
  });
});

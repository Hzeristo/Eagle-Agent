import { Effect, Exit, Fiber, Optic, Scope } from "effect";
import { describe, expect, it } from "vitest";
import { isCodedDomainError } from "@mas-chat/protocol";
import {
  analyzeSelectiveWorkflowStatic,
  CapApprovalGate,
  CapPersonalMemory,
  CapPublicWeb,
  CapSuspendGate,
  executeSelectiveWorkflowEffect,
  KernelBudgetExceededError,
  KernelInputValidationError,
  makeBotCapabilityContext,
  makePtcReadOnlyCapabilityContext,
  makeWorkerCapabilityContext,
  modifyOptionalEffect,
  modifyTraversalEffect,
  runScopedCellBurst,
  type SelectiveWorkflowProgram,
  yieldContinuationGate,
} from "./effect-kernel.js";

describe("Official Effect 4 Kernel Foundation (@mas-chat/daemon-core)", () => {
  it("enforces compile-time CapabilityEnv (R) boundaries across Bot, Worker, and Read-Only PTC roles", async () => {
    const workerProgram = Effect.gen(function* () {
      const web = yield* CapPublicWeb;
      return web.actorId;
    });

    const ranInWorker = await Effect.runPromise(
      Effect.provide(workerProgram, makeWorkerCapabilityContext("job-42")),
    );
    expect(ranInWorker).toBe("job-42");

    const memoryProgram = Effect.gen(function* () {
      const mem = yield* CapPersonalMemory;
      return mem.scope;
    });

    // Bot context satisfies CapPersonalMemory:
    const ranInBot = await Effect.runPromise(
      Effect.provide(memoryProgram, makeBotCapabilityContext("astra")),
    );
    expect(ranInBot).toBe("personal_memory");

    // Compile-time negative proof: Worker context physically lacks CapPersonalMemory!
    if (false as boolean) {
      // @ts-expect-error WorkerCapabilityEnv excludes CapPersonalMemory at compile time
      void Effect.runPromise(Effect.provide(memoryProgram, makeWorkerCapabilityContext("job-42")));

      const suspendInPtc = yieldContinuationGate({
        kind: "state_edge",
        edgeKey: "approval:1",
      });
      // @ts-expect-error PtcReadOnlyCapabilityEnv excludes CapSuspendGate & CapApprovalGate at compile time
      void Effect.runPromise(Effect.provide(suspendInPtc, makePtcReadOnlyCapabilityContext("job-42")));
      // @ts-expect-error WorkerCapabilityEnv excludes CapApprovalGate at compile time
      void Effect.runPromise(Effect.provide(CapApprovalGate, makeWorkerCapabilityContext("job-42")));
    }
  });

  it("narrows TaggedError unions via Effect.catchTag and satisfies CodedDomainError invariants", async () => {
    const failing: Effect.Effect<
      string,
      KernelInputValidationError | KernelBudgetExceededError
    > = Effect.fail(
      new KernelBudgetExceededError({
        code: "daily_budget_exceeded",
        message: "Daily cap hit",
      }),
    );

    const budgetErr = new KernelBudgetExceededError({
      code: "daily_budget_exceeded",
      message: "Daily cap hit",
    });
    expect(isCodedDomainError(budgetErr)).toBe(true);
    expect(budgetErr.domainCategory).toBe("rate_limited");

    const partiallyHandled = failing.pipe(
      Effect.catchTag("KernelBudgetExceededError", (err) =>
        Effect.succeed(`recovered:${err.code}`),
      ),
      Effect.catchTag("KernelInputValidationError", (err) =>
        Effect.succeed(`bad_input:${err.code}`),
      ),
    );

    expect(await Effect.runPromise(partiallyHandled)).toBe(
      "recovered:daily_budget_exceeded",
    );
  });

  it("guarantees reverse-order Scope RAII teardown across Completed, Suspended, and Interrupted cell bursts", async () => {
    const releaseLog: string[] = [];

    // 1. Delimited cold suspension closes Scope cleanly before returning Suspended<GateSpec>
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
          return yield* yieldContinuationGate(
            { kind: "all", refs: ["job:a", "job:b"] },
            { stage: 2 },
          ).pipe(Effect.provide(makeWorkerCapabilityContext("job-parent")));
        }),
      ),
    );

    expect(suspendedOutcome).toEqual({
      _tag: "Suspended",
      gate: { kind: "all", refs: ["job:a", "job:b"] },
      resumePayload: { stage: 2 },
    });
    // Reverse acquisition order guaranteed!
    expect(releaseLog).toEqual(["close:sandbox-proc", "close:socket"]);

    // 2. Fiber interruption also runs Scope finalizers deterministically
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

    // No-op returns exact same root reference
    const noopResult = await Effect.runPromise(
      modifyTraversalEffect(plan, pendingSectionsT, (sec) =>
        Effect.succeed(sec),
      ),
    );
    expect(noopResult).toBe(plan);

    // Concurrent update transforms only focused pending items while preserving s2 reference!
    const allSectionsT = Optic.id<ResearchPlan>()
      .key("sections")
      .forEach((sec) => sec);
    const updated = await Effect.runPromise(
      modifyTraversalEffect(
        plan,
        allSectionsT,
        (sec) =>
          sec.status === "pending"
            ? Effect.succeed({
                ...sec,
                status: "verified" as const,
                text: sec.text.toUpperCase(),
              })
            : Effect.succeed(sec),
        { concurrency: 2 },
      ),
    );
    expect(updated.sections[0]).toEqual({
      id: "s1",
      status: "verified",
      text: "ALPHA",
    });
    expect(updated.sections[1]).toBe(plan.sections[1]);
    expect(updated.sections[2]).toEqual({
      id: "s3",
      status: "verified",
      text: "GAMMA",
    });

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
          run: () =>
            Effect.sync(() => {
              executedCount += 1;
              return "doc:1";
            }),
        }),
        alg.step({
          id: "scan-vault",
          capability: "local_vault_ro",
          estimatedCostUsd: 0.002,
          run: () =>
            Effect.sync(() => {
              executedCount += 1;
              return "vault:notes/a.md";
            }),
        }),
      ]);

      const hasConflict = alg.map(fetchPair, ([w, v]) => w.length > 0 && v.length > 0);

      const resolution = alg.branch(
        hasConflict,
        alg.step({
          id: "commit-outbox-approval",
          capability: "working_board",
          requiresApproval: true,
          estimatedCostUsd: 0.02,
          run: () =>
            Effect.sync(() => {
              executedCount += 1;
              return "approved-update";
            }),
        }),
        alg.step({
          id: "silent-archive",
          capability: "sandbox_artifact",
          estimatedCostUsd: 0.004,
          run: () =>
            Effect.sync(() => {
              executedCount += 1;
              return "archived";
            }),
        }),
      );

      return resolution;
    };

    // 1. Static interpretation runs ZERO side-effects and extracts full topology + worst-case budget!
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

    // 2. Live Effect interpretation executes the parallel intake and only the taken branch!
    const liveResult = await Effect.runPromise(
      executeSelectiveWorkflowEffect(workflow),
    );
    expect(liveResult).toBe("approved-update");
    expect(executedCount).toBe(3);
  });
});

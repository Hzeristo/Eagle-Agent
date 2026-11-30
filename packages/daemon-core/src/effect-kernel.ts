import {
  Cause,
  Context,
  Data,
  Effect,
  Exit,
  type Fiber,
  type HKT,
  Layer,
  ManagedRuntime,
  type Optic,
  Result,
  Scope,
} from "effect";
import {
  assertNever,
  exhaustiveTuple,
  type CodedDomainError,
  type DomainErrorCategory,
  type EntityRef,
  type JsonObject,
  type ToolCapabilityScope,
} from "@mas-chat/protocol";

export type KernelRuntime = Pick<
  ManagedRuntime.ManagedRuntime<never, never>,
  "dispose" | "disposeEffect" | "runFork" | "runPromise" | "runSync"
>;

export function makeKernelRuntime(): ManagedRuntime.ManagedRuntime<never, never> {
  return ManagedRuntime.make(Layer.empty);
}

export function trackForkedFiber(
  runtime: KernelRuntime,
  set: Set<Fiber.Fiber<void, never>>,
  effect: Effect.Effect<unknown, unknown>,
): Fiber.Fiber<void, never> {
  let completedSync = false;
  let tracked: Fiber.Fiber<void, never> | undefined;
  const fiber = runtime.runFork(
    effect.pipe(
      Effect.ignore,
      Effect.ensuring(
        Effect.sync(() => {
          completedSync = true;
          if (tracked) set.delete(tracked);
        }),
      ),
    ),
  );
  tracked = fiber;
  if (!completedSync) {
    set.add(fiber);
  }
  return fiber;
}

export interface CapabilityToken<ScopeName extends string> {
  readonly actorId: string;
  readonly grantedAt: string;
  readonly scope: ScopeName;
}

export class CapPublicWeb extends Context.Service<
  CapPublicWeb,
  CapabilityToken<"public_web">
>()("@mas-chat/daemon-core/CapPublicWeb") {}

export class CapPersonalMemory extends Context.Service<
  CapPersonalMemory,
  CapabilityToken<"personal_memory">
>()("@mas-chat/daemon-core/CapPersonalMemory") {}

export class CapWorkingBoardRead extends Context.Service<
  CapWorkingBoardRead,
  CapabilityToken<"working_board_read">
>()("@mas-chat/daemon-core/CapWorkingBoardRead") {}

export class CapWorkingBoardWrite extends Context.Service<
  CapWorkingBoardWrite,
  CapabilityToken<"working_board">
>()("@mas-chat/daemon-core/CapWorkingBoardWrite") {}

export class CapWorkerControl extends Context.Service<
  CapWorkerControl,
  CapabilityToken<"worker_control">
>()("@mas-chat/daemon-core/CapWorkerControl") {}

export class CapGraphRecall extends Context.Service<
  CapGraphRecall,
  CapabilityToken<"graph_recall">
>()("@mas-chat/daemon-core/CapGraphRecall") {}

export class CapSandboxArtifact extends Context.Service<
  CapSandboxArtifact,
  CapabilityToken<"sandbox_artifact">
>()("@mas-chat/daemon-core/CapSandboxArtifact") {}

export class CapLocalVaultRo extends Context.Service<
  CapLocalVaultRo,
  CapabilityToken<"local_vault_ro">
>()("@mas-chat/daemon-core/CapLocalVaultRo") {}

export class CapApprovalGate extends Context.Service<
  CapApprovalGate,
  CapabilityToken<"approval_gate">
>()("@mas-chat/daemon-core/CapApprovalGate") {}

export class CapSuspendGate extends Context.Service<
  CapSuspendGate,
  CapabilityToken<"suspend_gate">
>()("@mas-chat/daemon-core/CapSuspendGate") {}

/** Resident Bot compile-time capability environment. */
export type BotCapabilityEnv =
  | CapPublicWeb
  | CapPersonalMemory
  | CapWorkingBoardRead
  | CapWorkingBoardWrite
  | CapWorkerControl
  | CapGraphRecall
  | CapSandboxArtifact
  | CapLocalVaultRo
  | CapApprovalGate
  | CapSuspendGate;

/**
 * Non-personalized Background Worker compile-time capability environment.
 * Physically excludes `CapPersonalMemory`, `CapWorkingBoardWrite`, `CapWorkerControl`, and `CapApprovalGate`.
 */
export type WorkerCapabilityEnv =
  | CapPublicWeb
  | CapGraphRecall
  | CapSandboxArtifact
  | CapLocalVaultRo
  | CapSuspendGate;

/**
 * Ring-1 `PtcHostBridge` compile-time capability environment.
 * Physically excludes all state-mutating, personal-persona, approval, and suspension capabilities.
 */
export type PtcReadOnlyCapabilityEnv =
  | CapPublicWeb
  | CapGraphRecall
  | CapLocalVaultRo;

function token<S extends string>(
  scope: S,
  actorId: string,
  grantedAt: string,
): CapabilityToken<S> {
  return { scope, actorId, grantedAt };
}

export function makeBotCapabilityContext(
  actorId: string,
  nowIso: string = new Date().toISOString(),
): Context.Context<BotCapabilityEnv> {
  return Context.empty().pipe(
    Context.add(CapPublicWeb, token("public_web", actorId, nowIso)),
    Context.add(CapPersonalMemory, token("personal_memory", actorId, nowIso)),
    Context.add(CapWorkingBoardRead, token("working_board_read", actorId, nowIso)),
    Context.add(CapWorkingBoardWrite, token("working_board", actorId, nowIso)),
    Context.add(CapWorkerControl, token("worker_control", actorId, nowIso)),
    Context.add(CapGraphRecall, token("graph_recall", actorId, nowIso)),
    Context.add(CapSandboxArtifact, token("sandbox_artifact", actorId, nowIso)),
    Context.add(CapLocalVaultRo, token("local_vault_ro", actorId, nowIso)),
    Context.add(CapApprovalGate, token("approval_gate", actorId, nowIso)),
    Context.add(CapSuspendGate, token("suspend_gate", actorId, nowIso)),
  );
}

export function makeWorkerCapabilityContext(
  jobId: string,
  nowIso: string = new Date().toISOString(),
): Context.Context<WorkerCapabilityEnv> {
  return Context.empty().pipe(
    Context.add(CapPublicWeb, token("public_web", jobId, nowIso)),
    Context.add(CapGraphRecall, token("graph_recall", jobId, nowIso)),
    Context.add(CapSandboxArtifact, token("sandbox_artifact", jobId, nowIso)),
    Context.add(CapLocalVaultRo, token("local_vault_ro", jobId, nowIso)),
    Context.add(CapSuspendGate, token("suspend_gate", jobId, nowIso)),
  );
}

export function makePtcReadOnlyCapabilityContext(
  actorId: string,
  nowIso: string = new Date().toISOString(),
): Context.Context<PtcReadOnlyCapabilityEnv> {
  return Context.empty().pipe(
    Context.add(CapPublicWeb, token("public_web", actorId, nowIso)),
    Context.add(CapGraphRecall, token("graph_recall", actorId, nowIso)),
    Context.add(CapLocalVaultRo, token("local_vault_ro", actorId, nowIso)),
  );
}

// ---------------------------------------------------------------------------
// Yieldable Tagged Domain Errors (bridged to CodedDomainError for HTTP/CLI)
// ---------------------------------------------------------------------------

export type DaemonKernelErrorCode =
  | "unknown_bot"
  | "unknown_job"
  | "unknown_epoch"
  | "bot_busy"
  | "job_not_active"
  | "daily_budget_exceeded"
  | "invalid_brief"
  | "ref_not_authorized"
  | "dream_locked"
  | "dream_disabled"
  | "invalid_arguments";

export const DAEMON_KERNEL_ERROR_CODES =
  exhaustiveTuple<DaemonKernelErrorCode>()([
    "unknown_bot",
    "unknown_job",
    "unknown_epoch",
    "bot_busy",
    "job_not_active",
    "daily_budget_exceeded",
    "invalid_brief",
    "ref_not_authorized",
    "dream_locked",
    "dream_disabled",
    "invalid_arguments",
  ]);

function classifyDaemonKernelError(
  code: DaemonKernelErrorCode,
): DomainErrorCategory {
  switch (code) {
    case "unknown_bot":
    case "unknown_job":
    case "unknown_epoch":
      return "not_found";
    case "ref_not_authorized":
      return "forbidden";
    case "bot_busy":
    case "job_not_active":
    case "dream_locked":
      return "conflict";
    case "daily_budget_exceeded":
      return "rate_limited";
    case "invalid_brief":
    case "invalid_arguments":
    case "dream_disabled":
      return "bad_request";
    default:
      return assertNever(code);
  }
}

export class DaemonKernelError
  extends Data.TaggedError("DaemonKernelError")<{
    readonly code: DaemonKernelErrorCode;
    readonly details?: Readonly<Record<string, unknown>>;
    readonly domainCategory: DomainErrorCategory;
    readonly message: string;
  }>
  implements CodedDomainError
{
  constructor(
    code: DaemonKernelErrorCode,
    message: string,
    details?: Readonly<Record<string, unknown>>,
  ) {
    super({
      code,
      domainCategory: classifyDaemonKernelError(code),
      message,
      ...(details !== undefined ? { details } : {}),
    });
  }
}

export class KernelInputValidationError
  extends Data.TaggedError("KernelInputValidationError")<{
    readonly code: string;
    readonly details?: JsonObject;
    readonly message: string;
  }>
  implements CodedDomainError
{
  readonly domainCategory: DomainErrorCategory = "bad_request";
}

export class KernelConflictError
  extends Data.TaggedError("KernelConflictError")<{
    readonly code: string;
    readonly details?: JsonObject;
    readonly message: string;
  }>
  implements CodedDomainError
{
  readonly domainCategory: DomainErrorCategory = "conflict";
}

export class KernelBudgetExceededError
  extends Data.TaggedError("KernelBudgetExceededError")<{
    readonly code: string;
    readonly details?: JsonObject;
    readonly message: string;
  }>
  implements CodedDomainError
{
  readonly domainCategory: DomainErrorCategory = "rate_limited";
}

export class KernelCapabilityDeniedError
  extends Data.TaggedError("KernelCapabilityDeniedError")<{
    readonly capability: string;
    readonly code: string;
    readonly message: string;
  }>
  implements CodedDomainError
{
  readonly domainCategory: DomainErrorCategory = "forbidden";
}

export type KernelDomainError =
  | KernelInputValidationError
  | KernelConflictError
  | KernelBudgetExceededError
  | KernelCapabilityDeniedError;

// ---------------------------------------------------------------------------
// Algebraic Continuation Gate & 4-State Scoped Cell Burst Effect
// ---------------------------------------------------------------------------

export type CellGateSpec =
  | { readonly kind: "all"; readonly refs: readonly EntityRef[] }
  | {
      readonly kind: "quorum";
      readonly refs: readonly EntityRef[];
      readonly required: number;
    }
  | { readonly branches: readonly CellGateSpec[]; readonly kind: "race" }
  | { readonly edgeKey: string; readonly kind: "state_edge" };

export class YieldGateSignal extends Data.TaggedError("YieldGateSignal")<{
  readonly gate: CellGateSpec;
  readonly resumePayload?: JsonObject;
}> {}

export type CellBurstOutcome<A, E = never> =
  | { readonly _tag: "Completed"; readonly value: A }
  | {
      readonly _tag: "Suspended";
      readonly gate: CellGateSpec;
      readonly resumePayload?: JsonObject;
    }
  | { readonly _tag: "Failed"; readonly error: E }
  | { readonly _tag: "Interrupted" };

/**
 * Yields delimited cold suspension to the Kernel (`CapSuspendGate` must be present in `R`).
 * `runScopedCellBurst` deterministically closes the active `Scope` (releasing child processes,
 * file locks, and sockets to 0 RAM) before returning `Suspended`.
 */
export function yieldContinuationGate(
  gate: CellGateSpec,
  resumePayload?: JsonObject,
): Effect.Effect<never, YieldGateSignal, CapSuspendGate> {
  return CapSuspendGate.use(() =>
    Effect.fail(
      new YieldGateSignal({
        gate,
        ...(resumePayload ? { resumePayload } : {}),
      }),
    ),
  );
}

/**
 * Pure `Effect` 4-state `AgentCell` burst runner inside a fresh deterministic `Scope`,
 * guaranteeing reverse-order finalizer teardown across `Completed`, `Suspended`, `Failed`, and `Interrupted`.
 */
export function runScopedCellBurst<A, E = never, R = never>(
  program: Effect.Effect<A, E | YieldGateSignal, R>,
): Effect.Effect<CellBurstOutcome<A, E>, never, Exclude<R, Scope.Scope>> {
  return Effect.gen(function* () {
    const scope = yield* Scope.make();
    const exit = yield* program.pipe(Scope.provide(scope), Effect.exit);
    yield* Scope.close(scope, exit);

    if (Exit.isSuccess(exit)) {
      return { _tag: "Completed", value: exit.value } as const;
    }
    if (Cause.hasInterruptsOnly(exit.cause)) {
      return { _tag: "Interrupted" } as const;
    }
    const foundFail = Cause.findFail(exit.cause);
    if (Result.isSuccess(foundFail)) {
      const err = foundFail.success.error;
      if (err instanceof YieldGateSignal) {
        return {
          _tag: "Suspended",
          gate: err.gate,
          ...(err.resumePayload ? { resumePayload: err.resumePayload } : {}),
        } as const;
      }
      return { _tag: "Failed", error: err as E } as const;
    }
    return yield* Effect.failCause(exit.cause as Cause.Cause<never>);
  });
}

// ---------------------------------------------------------------------------
// Official `effect/Optic` Effectful Traversals (`modifyOptionalEffect` / `modifyTraversalEffect`)
// ---------------------------------------------------------------------------

export function modifyOptionalEffect<S, A, E, R>(
  source: S,
  optic: Optic.Optional<S, A>,
  fn: (focus: A) => Effect.Effect<A, E, R>,
): Effect.Effect<S, E, R> {
  const current = optic.getResult(source);
  if (Result.isFailure(current)) {
    return Effect.succeed(source);
  }
  return fn(current.success).pipe(
    Effect.map((updated) =>
      Object.is(updated, current.success)
        ? source
        : optic.replace(updated, source),
    ),
  );
}

export function modifyTraversalEffect<S, A, E, R>(
  source: S,
  traversal: Optic.Traversal<S, A>,
  fn: (focus: A, index: number) => Effect.Effect<A, E, R>,
  options?: { readonly concurrency?: number | "unbounded" },
): Effect.Effect<S, E, R> {
  const current = traversal.getResult(source);
  if (Result.isFailure(current) || current.success.length === 0) {
    return Effect.succeed(source);
  }
  return Effect.forEach(current.success, fn, {
    concurrency: options?.concurrency ?? "unbounded",
  }).pipe(
    Effect.map((updated) => {
      const unchanged = updated.every((next, idx) =>
        Object.is(next, current.success[idx]),
      );
      return unchanged ? source : traversal.replace(updated, source);
    }),
  );
}

// ---------------------------------------------------------------------------
// Contained `effect/HKT` (`TypeLambda`) Selective Workflow Dual-Interpreter
// ---------------------------------------------------------------------------

export interface SelectiveStepMeta<A> {
  readonly capability: ToolCapabilityScope;
  readonly estimatedCostUsd?: number;
  readonly id: string;
  readonly requiresApproval?: boolean;
  readonly run: () => Effect.Effect<A, KernelDomainError>;
}

export interface SelectivePlanAlgebra<F extends HKT.TypeLambda> {
  readonly branch: <A, B>(
    condition: HKT.Kind<F, never, KernelDomainError, never, boolean>,
    onTrue: HKT.Kind<F, never, KernelDomainError, never, A>,
    onFalse: HKT.Kind<F, never, KernelDomainError, never, B>,
  ) => HKT.Kind<F, never, KernelDomainError, never, A | B>;
  readonly map: <A, B>(
    fa: HKT.Kind<F, never, KernelDomainError, never, A>,
    fn: (a: A) => B,
  ) => HKT.Kind<F, never, KernelDomainError, never, B>;
  readonly parAll: <const Items extends readonly unknown[]>(items: {
    readonly [K in keyof Items]: HKT.Kind<
      F,
      never,
      KernelDomainError,
      never,
      Items[K]
    >;
  }) => HKT.Kind<F, never, KernelDomainError, never, Items>;
  readonly seq: <A, B>(
    first: HKT.Kind<F, never, KernelDomainError, never, A>,
    second: HKT.Kind<F, never, KernelDomainError, never, B>,
  ) => HKT.Kind<F, never, KernelDomainError, never, readonly [A, B]>;
  readonly step: <A>(
    meta: SelectiveStepMeta<A>,
  ) => HKT.Kind<F, never, KernelDomainError, never, A>;
}

export interface StaticWorkflowPlanAnalysis {
  readonly approvalStepIds: readonly string[];
  readonly estimatedMaxCostUsd: number;
  readonly maxParallelism: number;
  readonly requiredCapabilities: ReadonlySet<ToolCapabilityScope>;
  readonly stepIds: readonly string[];
}

interface StaticPlanConstTypeLambda extends HKT.TypeLambda {
  readonly type: StaticWorkflowPlanAnalysis;
}

interface LivePlanEffectTypeLambda extends HKT.TypeLambda {
  readonly type: Effect.Effect<this["Target"], this["Out2"], this["Out1"]>;
}

function roundCost(n: number): number {
  return Math.round(n * 1e8) / 1e8;
}

const staticPlanInterpreter: SelectivePlanAlgebra<StaticPlanConstTypeLambda> = {
  step: (meta) => ({
    stepIds: [meta.id],
    requiredCapabilities: new Set([meta.capability]),
    approvalStepIds: meta.requiresApproval ? [meta.id] : [],
    maxParallelism: 1,
    estimatedMaxCostUsd: meta.estimatedCostUsd ?? 0,
  }),
  map: (fa) => fa,
  seq: (first, second) => ({
    stepIds: [...first.stepIds, ...second.stepIds],
    requiredCapabilities: new Set([
      ...first.requiredCapabilities,
      ...second.requiredCapabilities,
    ]),
    approvalStepIds: [...first.approvalStepIds, ...second.approvalStepIds],
    maxParallelism: Math.max(first.maxParallelism, second.maxParallelism),
    estimatedMaxCostUsd: roundCost(
      first.estimatedMaxCostUsd + second.estimatedMaxCostUsd,
    ),
  }),
  parAll: (items) => {
    const analyses = items as unknown as readonly StaticWorkflowPlanAnalysis[];
    const stepIds: string[] = [];
    const caps = new Set<ToolCapabilityScope>();
    const approvals: string[] = [];
    let parallelSum = 0;
    let costSum = 0;
    for (const a of analyses) {
      stepIds.push(...a.stepIds);
      for (const c of a.requiredCapabilities) caps.add(c);
      approvals.push(...a.approvalStepIds);
      parallelSum += Math.max(1, a.maxParallelism);
      costSum += a.estimatedMaxCostUsd;
    }
    return {
      stepIds,
      requiredCapabilities: caps,
      approvalStepIds: approvals,
      maxParallelism: analyses.length === 0 ? 0 : parallelSum,
      estimatedMaxCostUsd: roundCost(costSum),
    };
  },
  branch: (cond, onTrue, onFalse) => ({
    stepIds: [...cond.stepIds, ...onTrue.stepIds, ...onFalse.stepIds],
    requiredCapabilities: new Set([
      ...cond.requiredCapabilities,
      ...onTrue.requiredCapabilities,
      ...onFalse.requiredCapabilities,
    ]),
    approvalStepIds: [
      ...cond.approvalStepIds,
      ...onTrue.approvalStepIds,
      ...onFalse.approvalStepIds,
    ],
    maxParallelism: Math.max(
      cond.maxParallelism,
      onTrue.maxParallelism,
      onFalse.maxParallelism,
    ),
    estimatedMaxCostUsd: roundCost(
      cond.estimatedMaxCostUsd +
        Math.max(onTrue.estimatedMaxCostUsd, onFalse.estimatedMaxCostUsd),
    ),
  }),
};

const livePlanInterpreter: SelectivePlanAlgebra<LivePlanEffectTypeLambda> = {
  step: (meta) => meta.run(),
  map: (fa, fn) => Effect.map(fa, fn),
  seq: (first, second) =>
    Effect.gen(function* () {
      const a = yield* first;
      const b = yield* second;
      return [a, b] as const;
    }),
  parAll: (items) =>
    Effect.all(
      items as unknown as ReadonlyArray<Effect.Effect<unknown, KernelDomainError>>,
      { concurrency: "unbounded" },
    ) as unknown as Effect.Effect<any, KernelDomainError>,
  branch: <A, B>(
    cond: Effect.Effect<boolean, KernelDomainError>,
    onTrue: Effect.Effect<A, KernelDomainError>,
    onFalse: Effect.Effect<B, KernelDomainError>,
  ): Effect.Effect<A | B, KernelDomainError> =>
    Effect.flatMap(
      cond,
      (flag): Effect.Effect<A | B, KernelDomainError> => (flag ? onTrue : onFalse),
    ),
};

export type SelectiveWorkflowProgram<A> = <F extends HKT.TypeLambda>(
  alg: SelectivePlanAlgebra<F>,
) => HKT.Kind<F, never, KernelDomainError, never, A>;

/** Zero-IO, zero-token static DAG, capability-closure, and worst-case budget analyzer. */
export function analyzeSelectiveWorkflowStatic<A>(
  program: SelectiveWorkflowProgram<A>,
): StaticWorkflowPlanAnalysis {
  return program(staticPlanInterpreter);
}

/** Executes the exact same Selective Workflow program on the live `Effect` Fiber runtime. */
export function executeSelectiveWorkflowEffect<A>(
  program: SelectiveWorkflowProgram<A>,
): Effect.Effect<A, KernelDomainError> {
  return program(livePlanInterpreter);
}

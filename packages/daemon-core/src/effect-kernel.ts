import {
  Context,
  Data,
  Effect,
  type Fiber,
  type HKT,
  Layer,
  ManagedRuntime,
  type Optic,
  Result,
} from "effect";
import {
  assertNever,
  omitUndefined,
  runScopedCellBurst,
  YieldGateSignal,
  type CellBurstOutcome,
  type CodedDomainError,
  type DomainErrorCategory,
  type JsonObject,
  type ThreadMountPolicy,
  type ToolCapabilityScope,
} from "@mas-chat/protocol";

export { runScopedCellBurst, YieldGateSignal, type CellBurstOutcome };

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
  if (!completedSync) set.add(fiber);
  return fiber;
}

export interface CapabilityToken<ScopeName extends string> {
  readonly grantedAt: string;
  readonly scope: ScopeName;
  readonly threadId: string;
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

export class CapSubagentControl extends Context.Service<
  CapSubagentControl,
  CapabilityToken<"subagent_control">
>()("@mas-chat/daemon-core/CapSubagentControl") {}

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

/** Root Resident `Thread` compile-time capability environment. */
export type RootCapabilityEnv =
  | CapPublicWeb
  | CapPersonalMemory
  | CapWorkingBoardRead
  | CapWorkingBoardWrite
  | CapSubagentControl
  | CapGraphRecall
  | CapSandboxArtifact
  | CapLocalVaultRo
  | CapApprovalGate
  | CapSuspendGate;

/**
 * Isolated `Subagent` `Thread` compile-time capability environment.
 * Physically excludes `CapPersonalMemory`, `CapWorkingBoardWrite`, `CapSubagentControl`, and `CapApprovalGate`.
 */
export type SubagentCapabilityEnv =
  | CapPublicWeb
  | CapGraphRecall
  | CapSandboxArtifact
  | CapLocalVaultRo
  | CapSuspendGate;

/** Ring-1 `PtcHostBridge` compile-time capability environment (read-only only). */
export type PtcReadOnlyCapabilityEnv =
  | CapPublicWeb
  | CapGraphRecall
  | CapLocalVaultRo;

const capToken = <S extends string>(
  scope: S,
  threadId: string,
  grantedAt: string,
): CapabilityToken<S> => ({ scope, threadId, grantedAt });

export function makeRootCapabilityContext(
  threadId: string,
  nowIso: string = new Date().toISOString(),
): Context.Context<RootCapabilityEnv> {
  return Context.empty().pipe(
    Context.add(CapPublicWeb, capToken("public_web", threadId, nowIso)),
    Context.add(CapPersonalMemory, capToken("personal_memory", threadId, nowIso)),
    Context.add(CapWorkingBoardRead, capToken("working_board_read", threadId, nowIso)),
    Context.add(CapWorkingBoardWrite, capToken("working_board", threadId, nowIso)),
    Context.add(CapSubagentControl, capToken("subagent_control", threadId, nowIso)),
    Context.add(CapGraphRecall, capToken("graph_recall", threadId, nowIso)),
    Context.add(CapSandboxArtifact, capToken("sandbox_artifact", threadId, nowIso)),
    Context.add(CapLocalVaultRo, capToken("local_vault_ro", threadId, nowIso)),
    Context.add(CapApprovalGate, capToken("approval_gate", threadId, nowIso)),
    Context.add(CapSuspendGate, capToken("suspend_gate", threadId, nowIso)),
  );
}

export function makeSubagentCapabilityContext(
  threadId: string,
  nowIso: string = new Date().toISOString(),
): Context.Context<SubagentCapabilityEnv> {
  return Context.empty().pipe(
    Context.add(CapPublicWeb, capToken("public_web", threadId, nowIso)),
    Context.add(CapGraphRecall, capToken("graph_recall", threadId, nowIso)),
    Context.add(CapSandboxArtifact, capToken("sandbox_artifact", threadId, nowIso)),
    Context.add(CapLocalVaultRo, capToken("local_vault_ro", threadId, nowIso)),
    Context.add(CapSuspendGate, capToken("suspend_gate", threadId, nowIso)),
  );
}

export function makePtcReadOnlyCapabilityContext(
  threadId: string,
  nowIso: string = new Date().toISOString(),
): Context.Context<PtcReadOnlyCapabilityEnv> {
  return Context.empty().pipe(
    Context.add(CapPublicWeb, capToken("public_web", threadId, nowIso)),
    Context.add(CapGraphRecall, capToken("graph_recall", threadId, nowIso)),
    Context.add(CapLocalVaultRo, capToken("local_vault_ro", threadId, nowIso)),
  );
}

/** Projects a `ThreadMountPolicy` to the exact `ToolCapabilityScope` set for `composeLocalToolHost`. */
export function capabilitiesForMountPolicy(
  policy: ThreadMountPolicy,
): ToolCapabilityScope[] {
  const scopes: ToolCapabilityScope[] = [
    "public_web",
    "graph_recall",
    "suspend_gate",
  ];
  if (policy.mountPersonalMemory) scopes.push("personal_memory");
  if (policy.mountWorkingBoardWrite) {
    scopes.push("working_board_read", "working_board");
  }
  if (policy.mountSubagentControl) scopes.push("subagent_control");
  if (policy.mountSandboxArtifact) scopes.push("sandbox_artifact");
  if (policy.mountApprovalGate) scopes.push("approval_gate");
  return scopes;
}

// ---------------------------------------------------------------------------
// Yieldable Tagged Domain Errors (bridged to CodedDomainError for HTTP/CLI)
// ---------------------------------------------------------------------------

export const DAEMON_KERNEL_ERROR_CODES = [
  "unknown_thread",
  "unknown_subagent",
  "thread_archived",
  "thread_conflict",
  "daily_budget_exceeded",
  "concurrency_limit_exceeded",
  "ref_not_authorized",
  "invalid_arguments",
] as const;
export type DaemonKernelErrorCode = (typeof DAEMON_KERNEL_ERROR_CODES)[number];

function classifyDaemonKernelError(
  code: DaemonKernelErrorCode,
): DomainErrorCategory {
  switch (code) {
    case "unknown_thread":
    case "unknown_subagent":
      return "not_found";
    case "ref_not_authorized":
      return "forbidden";
    case "thread_archived":
    case "thread_conflict":
      return "conflict";
    case "daily_budget_exceeded":
    case "concurrency_limit_exceeded":
      return "rate_limited";
    case "invalid_arguments":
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
    super(
      omitUndefined({
        code,
        domainCategory: classifyDaemonKernelError(code),
        message,
        details,
      }),
    );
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
// Official `effect/Optic` Effectful Traversals
// ---------------------------------------------------------------------------

export function modifyOptionalEffect<S, A, E, R>(
  source: S,
  optic: Optic.Optional<S, A>,
  fn: (focus: A) => Effect.Effect<A, E, R>,
): Effect.Effect<S, E, R> {
  const current = optic.getResult(source);
  if (Result.isFailure(current)) return Effect.succeed(source);
  return fn(current.success).pipe(
    Effect.map((updated) =>
      Object.is(updated, current.success) ? source : optic.replace(updated, source),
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
    Effect.map((updated) =>
      updated.every((next, idx) => Object.is(next, current.success[idx]))
        ? source
        : traversal.replace(updated, source),
    ),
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
    readonly [K in keyof Items]: HKT.Kind<F, never, KernelDomainError, never, Items[K]>;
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

const roundCost = (n: number): number => Math.round(n * 1e8) / 1e8;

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
    Effect.flatMap(cond, (flag): Effect.Effect<A | B, KernelDomainError> =>
      flag ? onTrue : onFalse,
    ),
};

export type SelectiveWorkflowProgram<A> = <F extends HKT.TypeLambda>(
  alg: SelectivePlanAlgebra<F>,
) => HKT.Kind<F, never, KernelDomainError, never, A>;

export function analyzeSelectiveWorkflowStatic<A>(
  program: SelectiveWorkflowProgram<A>,
): StaticWorkflowPlanAnalysis {
  return program(staticPlanInterpreter);
}

export function executeSelectiveWorkflowEffect<A>(
  program: SelectiveWorkflowProgram<A>,
): Effect.Effect<A, KernelDomainError> {
  return program(livePlanInterpreter);
}

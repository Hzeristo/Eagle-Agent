import * as Schema from "effect/Schema";
import {
  defineTool,
  defineToolOperation,
  isCodedDomainError,
  type EntityRef,
  type LocalToolDefinition,
  type ToolInvocationContext,
  type ToolOperationSpec,
  type ToolPack,
} from "@mas-chat/protocol";
import {
  DELIVERABLE_DISPOSITIONS,
  WORKER_JOB_STATUSES,
  type StateStore,
} from "@mas-chat/storage";
import { DAEMON_TOOL_SPECS } from "./daemon-tool-specs.js";
import type { WorkerPoolScheduler } from "./worker-pool.js";

const NonNegInt = Schema.Int.check(Schema.isGreaterThanOrEqualTo(0));
const DeliveryPolicySchema = Schema.Literals(["notify", "stage_silent"]);
const VisibilitySchema = Schema.Literals(["standard", "isolated"]);
const SteerModeSchema = Schema.Literals(["steer", "preempt_step"]);

const WorkerStatusItemSchema = Schema.Struct({
  job_id: Schema.String,
  ref: Schema.String,
  status: Schema.Literals(WORKER_JOB_STATUSES),
  model: Schema.String,
  summary: Schema.optionalKey(Schema.String),
  blocked_reason: Schema.optionalKey(Schema.String),
  spilled_chars: NonNegInt,
  disposition: Schema.optionalKey(Schema.Literals(DELIVERABLE_DISPOSITIONS)),
});

export const workerToolDefinition: LocalToolDefinition = defineTool({
  name: "worker",
  capability: "worker_control",
  mutability: "state_mutating",
  description:
    "Dispatch, steer, inspect, or cancel isolated non-personalized background Worker jobs (`depth = 1`, `maxToolRounds = 24`). Use `spawn` for multi-step reading/verification tasks; Workers deliver an `Inline & Spill` summary and never see personal `user.md` or `MEMORY.md`.",
  parameters: Schema.Struct({
    action: Schema.Literals(["spawn", "steer", "status", "cancel"]).annotate({
      description:
        "'spawn' dispatches a new background Worker; 'steer' sends a mid-flight course correction; 'status' inspects jobs; 'cancel' aborts a job.",
    }),
    objective: Schema.optionalKey(
      Schema.NonEmptyString.annotate({
        description:
          "Self-contained objective for action='spawn'. Include all required context objectively without framing bias.",
      }),
    ),
    refs: Schema.optionalKey(
      Schema.Array(Schema.NonEmptyString).annotate({
        description:
          "Authorized EntityRefs for action='spawn' (e.g. ['doc:abc123', 'board#focus', 'turn:astra/turn-1']).",
      }),
    ),
    rubric_refs: Schema.optionalKey(
      Schema.Array(Schema.NonEmptyString).annotate({
        description:
          "Optional methodological rubrics (`mem:topics/*.md` with `kind: 'rubric'`, e.g. ['mem:topics/reading-craft.md']) for action='spawn'.",
      }),
    ),
    delivery_policy: Schema.optionalKey(
      DeliveryPolicySchema.annotate({
        description:
          "Delivery policy for action='spawn': 'notify' (default) or 'stage_silent' (quiet background staging).",
      }),
    ),
    group_id: Schema.optionalKey(
      Schema.NonEmptyString.annotate({
        description:
          "Optional group identifier for double-blind multi-worker verification batches.",
      }),
    ),
    visibility: Schema.optionalKey(
      VisibilitySchema.annotate({
        description:
          "Use 'isolated' for double-blind twin jobs so workers cannot observe siblings.",
      }),
    ),
    job_id: Schema.optionalKey(
      Schema.NonEmptyString.annotate({
        description: "Target job ID for action='steer', 'status', or 'cancel'.",
      }),
    ),
    message: Schema.optionalKey(
      Schema.NonEmptyString.annotate({
        description: "Course-correction instruction for action='steer'.",
      }),
    ),
    mode: Schema.optionalKey(
      SteerModeSchema.annotate({
        description:
          "Steer mode for action='steer': 'steer' (step boundary, default) or 'preempt_step' (surgical step preemption).",
      }),
    ),
  }),
});

export const workerToolOperations: readonly ToolOperationSpec[] = [
  defineToolOperation({
    id: "worker_status",
    toolName: "worker",
    action: "status",
    capability: "worker_control",
    mutability: "read_only",
    summary:
      "Inspect a specific background Worker job or list recent Worker jobs and their deliverable status.",
    parameters: Schema.Struct({
      job_id: Schema.optionalKey(Schema.NonEmptyString),
    }),
    returns: Schema.Struct({
      ok: Schema.Boolean,
      job_id: Schema.optionalKey(Schema.String),
      ref: Schema.optionalKey(Schema.String),
      status: Schema.optionalKey(Schema.Literals(WORKER_JOB_STATUSES)),
      model: Schema.optionalKey(Schema.String),
      summary: Schema.optionalKey(Schema.String),
      blocked_reason: Schema.optionalKey(Schema.String),
      spilled_chars: Schema.optionalKey(NonNegInt),
      disposition: Schema.optionalKey(
        Schema.Literals(DELIVERABLE_DISPOSITIONS),
      ),
      jobs: Schema.optionalKey(Schema.Array(WorkerStatusItemSchema)),
    }),
  }),
  defineToolOperation({
    id: "worker_spawn",
    toolName: "worker",
    action: "spawn",
    capability: "worker_control",
    mutability: "state_mutating",
    exposure: "top_level",
    summary:
      "Dispatch an isolated non-personalized background Worker job (top-level declarative only).",
    parameters: Schema.Struct({
      objective: Schema.NonEmptyString,
      refs: Schema.optionalKey(Schema.Array(Schema.NonEmptyString)),
      rubric_refs: Schema.optionalKey(Schema.Array(Schema.NonEmptyString)),
      delivery_policy: Schema.optionalKey(DeliveryPolicySchema),
      group_id: Schema.optionalKey(Schema.NonEmptyString),
      visibility: Schema.optionalKey(VisibilitySchema),
    }),
    returns: Schema.Struct({
      ok: Schema.Boolean,
      job_id: Schema.String,
      ref: Schema.String,
      status: Schema.Literals(WORKER_JOB_STATUSES),
      model: Schema.String,
      delivery_policy: DeliveryPolicySchema,
    }),
  }),
  defineToolOperation({
    id: "worker_steer",
    toolName: "worker",
    action: "steer",
    capability: "worker_control",
    mutability: "state_mutating",
    exposure: "top_level",
    summary:
      "Send a mid-flight course correction or surgical step preemption to an active Worker job.",
    parameters: Schema.Struct({
      job_id: Schema.NonEmptyString,
      message: Schema.NonEmptyString,
      mode: Schema.optionalKey(SteerModeSchema),
    }),
    returns: Schema.Struct({
      ok: Schema.Boolean,
      job_id: Schema.String,
      accepted: Schema.Boolean,
      mode: Schema.String,
    }),
  }),
  defineToolOperation({
    id: "worker_cancel",
    toolName: "worker",
    action: "cancel",
    capability: "worker_control",
    mutability: "state_mutating",
    exposure: "top_level",
    summary: "Cancel a queued or running background Worker job.",
    parameters: Schema.Struct({
      job_id: Schema.NonEmptyString,
    }),
    returns: Schema.Struct({
      ok: Schema.Boolean,
      job_id: Schema.String,
      status: Schema.Literals(WORKER_JOB_STATUSES),
    }),
  }),
];

export function createWorkerToolPack(
  scheduler: WorkerPoolScheduler,
  stateStore: StateStore,
): ToolPack {
  return {
    name: "worker",
    definitions: [workerToolDefinition],
    operations: workerToolOperations,
    specs: { worker: DAEMON_TOOL_SPECS.worker },
    async execute(_name, args, context: ToolInvocationContext) {
      if (context.actor === "worker") {
        return {
          ok: false,
          error: {
            code: "capability_denied",
            message:
              "Workers have depth = 1 and are forbidden from spawning sub-workers",
          },
        };
      }

      const action = typeof args.action === "string" ? args.action.trim() : "";
      try {
        if (action === "spawn") {
          const objective =
            typeof args.objective === "string" ? args.objective : "";
          const refs = Array.isArray(args.refs)
            ? args.refs.filter((r): r is string => typeof r === "string")
            : [];
          const rubricRefs = Array.isArray(args.rubric_refs)
            ? args.rubric_refs.filter((r): r is string => typeof r === "string")
            : [];
          const deliveryPolicy =
            args.delivery_policy === "stage_silent"
              ? ("stage_silent" as const)
              : ("notify" as const);
          const visibility =
            args.visibility === "isolated"
              ? ("isolated" as const)
              : ("standard" as const);
          const groupId =
            typeof args.group_id === "string" && args.group_id.trim()
              ? args.group_id.trim()
              : undefined;
          const sourceTurnRef: EntityRef | undefined =
            context.actorId && context.turnId
              ? (`turn:${context.actorId}/${context.turnId}` as EntityRef)
              : undefined;

          const created = await scheduler.dispatchJob({
            objective,
            refs,
            rubricRefs,
            deliveryPolicy,
            visibility,
            ...(groupId ? { groupId } : {}),
            ...(context.actorId ? { ownerBotId: context.actorId } : {}),
            ...(sourceTurnRef ? { sourceTurnRef } : {}),
          });

          return {
            ok: true,
            job_id: created.jobId,
            ref: `job:${created.jobId}`,
            status: created.status,
            model: created.binding.model,
            delivery_policy: created.deliveryPolicy,
          };
        }

        if (action === "steer") {
          const jobId =
            typeof args.job_id === "string" ? args.job_id.trim() : "";
          const message = typeof args.message === "string" ? args.message : "";
          const mode =
            args.mode === "preempt_step" ? "preempt_step" : "steer";
          const res = await scheduler.steerJob(jobId, message, mode);
          return {
            ok: true,
            job_id: jobId,
            accepted: res.accepted,
            mode: res.mode,
          };
        }

        if (action === "cancel") {
          const jobId =
            typeof args.job_id === "string" ? args.job_id.trim() : "";
          const cancelled = await scheduler.cancelJob(jobId);
          return {
            ok: true,
            job_id: cancelled.jobId,
            status: cancelled.status,
          };
        }

        if (action === "status") {
          const jobId =
            typeof args.job_id === "string" ? args.job_id.trim() : "";
          if (jobId) {
            const job = stateStore.getJob(jobId);
            if (!job) {
              return {
                ok: false,
                error: {
                  code: "unknown_job",
                  message: `Unknown job '${jobId}'`,
                },
              };
            }
            return {
              ok: true,
              job_id: job.jobId,
              ref: `job:${job.jobId}`,
              status: job.status,
              model: job.binding.model,
              ...(job.deliverableSummary
                ? { summary: job.deliverableSummary }
                : {}),
              ...(job.blockedReason
                ? { blocked_reason: job.blockedReason }
                : {}),
              spilled_chars: job.deliverableSpilledChars,
              disposition: job.disposition,
            };
          }

          const jobs = stateStore
            .listJobs({
              limit: 16,
              ...(context.actorId ? { ownerBotId: context.actorId } : {}),
            })
            .map((j) => ({
              job_id: j.jobId,
              ref: `job:${j.jobId}`,
              status: j.status,
              model: j.binding.model,
              ...(j.deliverableSummary
                ? { summary: j.deliverableSummary }
                : {}),
              ...(j.blockedReason ? { blocked_reason: j.blockedReason } : {}),
              spilled_chars: j.deliverableSpilledChars,
              disposition: j.disposition,
            }));
          return { ok: true, jobs };
        }

        return {
          ok: false,
          error: {
            code: "invalid_arguments",
            message: `Unsupported worker action '${action}'`,
          },
        };
      } catch (error) {
        const code = isCodedDomainError(error) ? error.code : "worker_error";
        return {
          ok: false,
          error: {
            code,
            message: error instanceof Error ? error.message : String(error),
          },
        };
      }
    },
  };
}

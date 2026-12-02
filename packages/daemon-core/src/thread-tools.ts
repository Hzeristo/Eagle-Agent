import * as Schema from "effect/Schema";
import {
  DEFAULT_INLINE_CHAR_BUDGET,
  defineTool,
  defineToolOperation,
  EntityRefSchema,
  formatInlineAndSpill,
  isCodedDomainError,
  omitUndefined,
  SafeIdSchema,
  SuspendReason,
  ThreadGateSpec,
  ToolOutcome,
  type BackendProvider,
  type EntityRef,
  type JsonObject,
  type LocalToolDefinition,
  type ToolOperationSpec,
  type ToolPack,
} from "@mas-chat/protocol";
import { DAEMON_TOOL_SPECS } from "./daemon-tool-specs.js";

const SUBAGENT_ACTIONS = ["spawn", "send", "steer", "abort", "status"] as const;
const AWAIT_MODES = ["all", "quorum", "first_suspended"] as const;

const SubagentArgsSchema = Schema.Struct({
  action: Schema.Literals(SUBAGENT_ACTIONS),
  thread_id: Schema.optionalKey(SafeIdSchema),
  task: Schema.optionalKey(Schema.NonEmptyString),
  objective: Schema.optionalKey(Schema.NonEmptyString),
  prompt: Schema.optionalKey(Schema.NonEmptyString),
  provider: Schema.optionalKey(Schema.Literals(["openai", "gemini"] as const)),
  model: Schema.optionalKey(Schema.NonEmptyString),
  refs: Schema.optionalKey(Schema.Array(EntityRefSchema)),
  rubric_refs: Schema.optionalKey(Schema.Array(EntityRefSchema)),
  preempt: Schema.optionalKey(Schema.Boolean),
  archive: Schema.optionalKey(Schema.Boolean),
});

const AskParentArgsSchema = Schema.Struct({
  question: Schema.NonEmptyString.annotate({
    description: "Clear question requiring a decision or missing context from the parent thread or user.",
  }),
  options: Schema.optionalKey(Schema.Array(Schema.NonEmptyString)),
  refs: Schema.optionalKey(Schema.Array(EntityRefSchema)),
  timeout_ms: Schema.optionalKey(
    Schema.Int.check(Schema.isGreaterThanOrEqualTo(1_000), Schema.isLessThanOrEqualTo(86_400_000)),
  ),
});

const AwaitThreadsArgsSchema = Schema.Struct({
  thread_ids: Schema.Array(SafeIdSchema).check(Schema.isMinLength(1), Schema.isMaxLength(24)),
  mode: Schema.optionalKey(Schema.Literals(AWAIT_MODES)),
  quorum: Schema.optionalKey(Schema.Int.check(Schema.isGreaterThanOrEqualTo(1))),
  timeout_ms: Schema.optionalKey(
    Schema.Int.check(Schema.isGreaterThanOrEqualTo(1_000), Schema.isLessThanOrEqualTo(86_400_000)),
  ),
});

const decodeSubagentArgs = Schema.decodeUnknownSync(SubagentArgsSchema);
const decodeAskParentArgs = Schema.decodeUnknownSync(AskParentArgsSchema);
const decodeAwaitArgs = Schema.decodeUnknownSync(AwaitThreadsArgsSchema);

export const subagentToolDefinition: LocalToolDefinition = defineTool({
  name: "subagent",
  capability: "subagent_control",
  mutability: "state_mutating",
  exposure: "top_level",
  description:
    "Spawn, message, steer, abort, or inspect isolated Subagent Threads (clean context inheriting parent frontier model by default, or targeting a cross-provider model for blind review). Use `await_threads` to suspend cleanly until children finish or ask a question.",
  parameters: SubagentArgsSchema,
  returns: Schema.Struct({ ok: Schema.Boolean }),
  strictReturns: false,
});

export const askParentToolDefinition: LocalToolDefinition = defineTool({
  name: "ask_parent",
  capability: "suspend_gate",
  mutability: "state_mutating",
  exposure: "top_level",
  description:
    "Suspend this Thread cleanly at 0 RAM/CPU until the parent Thread or user answers your question and resumes the turn.",
  parameters: AskParentArgsSchema,
  returns: Schema.Struct({ ok: Schema.Boolean }),
  strictReturns: false,
});

export const awaitThreadsToolDefinition: LocalToolDefinition = defineTool({
  name: "await_threads",
  capability: "subagent_control",
  mutability: "state_mutating",
  exposure: "top_level",
  description:
    "Suspend this Thread cleanly at 0 RAM/CPU until the specified Subagent Threads satisfy the convergence gate (`all`, `quorum`, or `first_suspended`), resuming automatically with their Inline & Spill summaries.",
  parameters: AwaitThreadsArgsSchema,
  returns: Schema.Struct({ ok: Schema.Boolean }),
  strictReturns: false,
});

export const threadToolOperations: readonly ToolOperationSpec[] = [
  defineToolOperation({
    id: "subagent_status",
    toolName: "subagent",
    action: "status",
    capability: "subagent_control",
    mutability: "read_only",
    exposure: "both",
    summary: "Inspect status and latest Inline & Spill summary of child Subagent Threads.",
    parameters: Schema.Struct({ thread_id: Schema.optionalKey(SafeIdSchema) }),
    returns: Schema.Struct({ ok: Schema.Boolean }),
    strictReturns: false,
  }),
  defineToolOperation({
    id: "subagent_spawn",
    toolName: "subagent",
    action: "spawn",
    capability: "subagent_control",
    mutability: "state_mutating",
    exposure: "top_level",
    summary: "Spawn an isolated Subagent Thread and submit its initial task.",
    parameters: SubagentArgsSchema,
    returns: Schema.Struct({ ok: Schema.Boolean }),
    strictReturns: false,
  }),
  defineToolOperation({
    id: "subagent_send",
    toolName: "subagent",
    action: "send",
    capability: "subagent_control",
    mutability: "state_mutating",
    exposure: "top_level",
    summary: "Send a follow-up message or answer to an existing Subagent Thread.",
    parameters: SubagentArgsSchema,
    returns: Schema.Struct({ ok: Schema.Boolean }),
    strictReturns: false,
  }),
  defineToolOperation({
    id: "subagent_steer",
    toolName: "subagent",
    action: "steer",
    capability: "subagent_control",
    mutability: "state_mutating",
    exposure: "top_level",
    summary: "Steer or preempt an actively running Subagent Thread.",
    parameters: SubagentArgsSchema,
    returns: Schema.Struct({ ok: Schema.Boolean }),
    strictReturns: false,
  }),
  defineToolOperation({
    id: "subagent_abort",
    toolName: "subagent",
    action: "abort",
    capability: "subagent_control",
    mutability: "state_mutating",
    exposure: "top_level",
    summary: "Abort and optionally archive a Subagent Thread.",
    parameters: SubagentArgsSchema,
    returns: Schema.Struct({ ok: Schema.Boolean }),
    strictReturns: false,
  }),
];

export interface SpawnChildSpec {
  readonly allowedRefs: readonly EntityRef[] | null;
  readonly model?: string;
  readonly objective?: string;
  readonly provider?: BackendProvider;
  readonly rubricRefs: readonly EntityRef[] | null;
  readonly sourceTurnRef?: EntityRef;
  readonly task: string;
}

/**
 * Unforgeable child-thread capability witness minted solely by `ParentSubagentFacet.resolveOwnedChild`
 * after SQLite confirms `child.parent_thread_id === callerThreadId`.
 * Physically exposes ONLY parent-sanctioned child operations (zero `rewind`, zero `rename`).
 */
export interface OwnedChildFacet {
  archiveChild(): Promise<JsonObject>;
  inspect(): Promise<JsonObject>;
  interruptFromParent(): Promise<JsonObject>;
  submitFromParent(
    prompt: string,
    busyPolicy: "queue" | "steer" | "preempt",
    refs: readonly EntityRef[] | null,
  ): Promise<JsonObject>;
  readonly threadId: string;
}

/**
 * Per-thread Object-Capability Facet closed over a fixed `parentThreadId`.
 * Eliminates cross-thread ID spoofing and `_watcherId` parameter swallowing by construction.
 */
export interface ParentSubagentFacet {
  evaluateOwnedGate(gate: ThreadGateSpec): Promise<JsonObject | undefined>;
  hasParent(): boolean;
  listOwnedChildren(): Promise<JsonObject[]>;
  resolveOwnedChild(childThreadId: string): Promise<OwnedChildFacet>;
  spawnAndSubmitChild(spec: SpawnChildSpec): Promise<JsonObject>;
}

function toolErr(code: string, message: string): ToolOutcome {
  return ToolOutcome.Immediate({ output: { ok: false, error: { code, message } } });
}

export function formatSubagentSummaryInline(
  threadId: string,
  text: string,
): JsonObject {
  const ref = `thread:${threadId}` as EntityRef;
  const sliced = formatInlineAndSpill({
    content: text,
    ref,
    inlineBudgetChars: DEFAULT_INLINE_CHAR_BUDGET,
  });
  return omitUndefined({
    ref,
    summary: sliced.inlineText,
    total_chars: sliced.totalChars,
    spilled_chars: sliced.spilledChars,
    has_more: sliced.hasMore,
    next_offset: sliced.nextOffset,
  });
}

export function createThreadToolPack(facet: ParentSubagentFacet): ToolPack {
  return {
    name: "thread_tools",
    definitions: [
      subagentToolDefinition,
      askParentToolDefinition,
      awaitThreadsToolDefinition,
    ],
    operations: threadToolOperations,
    specs: {
      subagent: DAEMON_TOOL_SPECS.subagent,
      ask_parent: DAEMON_TOOL_SPECS.ask_parent,
      await_threads: DAEMON_TOOL_SPECS.await_threads,
    },
    async execute(name, rawArgs, context): Promise<ToolOutcome> {
      try {
        if (name === "ask_parent") {
          const args = decodeAskParentArgs(rawArgs);
          const reason = facet.hasParent()
            ? SuspendReason.AskingParent(
                omitUndefined({
                  question: args.question,
                  options: args.options,
                  refs: args.refs,
                }),
              )
            : SuspendReason.AskingUser(
                omitUndefined({
                  question: args.question,
                  options: args.options,
                }),
              );
          return ToolOutcome.Deferred(
            omitUndefined({ reason, deadlineMs: args.timeout_ms }),
          );
        }

        if (name === "await_threads") {
          const args = decodeAwaitArgs(rawArgs);
          const mode = args.mode ?? "all";
          const gate: ThreadGateSpec =
            mode === "quorum"
              ? ThreadGateSpec.Quorum({
                  threadIds: args.thread_ids,
                  required: args.quorum ?? Math.ceil(args.thread_ids.length / 2),
                })
              : mode === "first_suspended"
                ? ThreadGateSpec.FirstSuspended({ threadIds: args.thread_ids })
                : ThreadGateSpec.All({ threadIds: args.thread_ids });

          const immediate = await facet.evaluateOwnedGate(gate);
          if (immediate !== undefined) {
            return ToolOutcome.Immediate({ output: immediate });
          }
          return ToolOutcome.Deferred(
            omitUndefined({
              reason: SuspendReason.AwaitingThreads({ gate }),
              deadlineMs: args.timeout_ms,
            }),
          );
        }

        if (name !== "subagent") {
          return toolErr("unknown_tool", `Unknown tool '${name}'`);
        }

        const args = decodeSubagentArgs(rawArgs);
        if (args.action === "spawn") {
          const task = args.task ?? args.prompt;
          if (!task) {
            return toolErr("invalid_arguments", "subagent(action='spawn') requires 'task'");
          }
          const out = await facet.spawnAndSubmitChild(
            omitUndefined({
              sourceTurnRef:
                context.threadId && context.turnId
                  ? (`turn:${context.threadId}/${context.turnId}` as EntityRef)
                  : undefined,
              task,
              objective: args.objective,
              provider: args.provider,
              model: args.model,
              allowedRefs: args.refs ?? null,
              rubricRefs: args.rubric_refs ?? null,
            }),
          );
          return ToolOutcome.Immediate({ output: out });
        }

        if (args.action === "status") {
          if (args.thread_id) {
            const child = await facet.resolveOwnedChild(args.thread_id);
            const item = await child.inspect();
            return ToolOutcome.Immediate({ output: { ok: true, subagent: item } });
          }
          const subagents = await facet.listOwnedChildren();
          return ToolOutcome.Immediate({ output: { ok: true, subagents } });
        }

        if (!args.thread_id) {
          return toolErr(
            "invalid_arguments",
            `subagent(action='${args.action}') requires 'thread_id'`,
          );
        }

        const child = await facet.resolveOwnedChild(args.thread_id);

        if (args.action === "abort") {
          const out = args.archive
            ? await child.archiveChild()
            : await child.interruptFromParent();
          return ToolOutcome.Immediate({ output: out });
        }

        const prompt = args.prompt ?? args.task;
        if (!prompt) {
          return toolErr(
            "invalid_arguments",
            `subagent(action='${args.action}') requires 'prompt'`,
          );
        }
        const busyPolicy: "preempt" | "steer" | "queue" =
          args.action === "steer"
            ? args.preempt
              ? "preempt"
              : "steer"
            : "queue";
        const out = await child.submitFromParent(
          prompt,
          busyPolicy,
          args.refs ?? null,
        );
        return ToolOutcome.Immediate({ output: out });
      } catch (error) {
        if (isCodedDomainError(error)) {
          return toolErr(error.code, error.message);
        }
        return toolErr(
          "invalid_arguments",
          error instanceof Error ? error.message : String(error),
        );
      }
    },
  };
}

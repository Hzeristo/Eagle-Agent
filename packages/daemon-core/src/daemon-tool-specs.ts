import {
  describeToolErrorOutcome,
  parseToolResultObject,
  type ProtocolToolSpec,
} from "@mas-chat/protocol";

export const DAEMON_TOOL_SPECS: Readonly<
  Record<"ask_parent" | "await_threads" | "recall" | "subagent", ProtocolToolSpec>
> = {
  subagent: {
    name: "subagent",
    kind: "local",
    foldHint: "call recall(ref=\"thread:<id>\") or subagent(action=\"status\") if full subagent output is needed",
    formatMechanicalStub(part) {
      const args = part.arguments;
      const rawResult = parseToolResultObject(part.result);
      const failed = part.isError || rawResult?.ok === false;
      const action =
        typeof args?.action === "string" ? args.action.trim() : "status";
      const threadId =
        (typeof rawResult?.thread_id === "string" && rawResult.thread_id) ||
        (typeof args?.thread_id === "string" && args.thread_id) ||
        "";
      const label = threadId ? `thread=${JSON.stringify(threadId)}` : "";
      return failed
        ? `subagent.${action}(${label}) -> ${describeToolErrorOutcome(rawResult)}`
        : `subagent.${action}(${label}) -> ok`;
    },
  },

  ask_parent: {
    name: "ask_parent",
    kind: "local",
    formatMechanicalStub(part) {
      const rawResult = parseToolResultObject(part.result);
      const failed = part.isError || rawResult?.ok === false;
      return failed
        ? `ask_parent() -> ${describeToolErrorOutcome(rawResult)}`
        : "ask_parent() -> answered";
    },
  },

  await_threads: {
    name: "await_threads",
    kind: "local",
    foldHint: "call recall(ref=\"thread:<id>\") to inspect full spilled child results",
    formatMechanicalStub(part) {
      const rawResult = parseToolResultObject(part.result);
      const failed = part.isError || rawResult?.ok === false;
      const count = Array.isArray(part.arguments?.thread_ids)
        ? part.arguments.thread_ids.length
        : 0;
      return failed
        ? `await_threads(n=${count}) -> ${describeToolErrorOutcome(rawResult)}`
        : `await_threads(n=${count}) -> converged`;
    },
  },

  recall: {
    name: "recall",
    kind: "local",
    foldHint: "call recall with ref and offset/limit if spilled entity slices are needed",
    formatMechanicalStub(part) {
      const args = part.arguments;
      const rawResult = parseToolResultObject(part.result);
      const failed = part.isError || rawResult?.ok === false;
      const ref = typeof args?.ref === "string" ? args.ref : "";
      const offsetClause =
        typeof args?.offset === "number" ? `, offset=${args.offset}` : "";
      if (failed) {
        return `recall(ref=${JSON.stringify(ref)}${offsetClause}) -> ${describeToolErrorOutcome(rawResult)}`;
      }
      const spilled =
        typeof rawResult?.spilled_chars === "number"
          ? rawResult.spilled_chars
          : 0;
      return spilled > 0
        ? `recall(ref=${JSON.stringify(ref)}${offsetClause}) -> ok (+${spilled} chars spilled)`
        : `recall(ref=${JSON.stringify(ref)}${offsetClause}) -> complete`;
    },
  },
};

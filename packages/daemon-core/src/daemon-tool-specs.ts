import {
  describeToolErrorOutcome,
  parseToolResultObject,
  type ProtocolToolSpec,
} from "@mas-chat/protocol";

export const DAEMON_TOOL_SPECS: Readonly<
  Record<"recall" | "worker", ProtocolToolSpec>
> = {
  worker: {
    name: "worker",
    kind: "local",
    formatMechanicalStub(part) {
      const args = part.arguments;
      const rawResult = parseToolResultObject(part.result);
      const failed = part.isError || rawResult?.ok === false;
      const action =
        typeof args?.action === "string" ? args.action.trim() : "status";
      const jobId =
        (typeof rawResult?.job_id === "string" && rawResult.job_id) ||
        (typeof args?.job_id === "string" && args.job_id) ||
        "";
      const label = jobId ? `job=${JSON.stringify(jobId)}` : "";
      return failed
        ? `worker.${action}(${label}) -> ${describeToolErrorOutcome(rawResult)}`
        : `worker.${action}(${label}) -> ok`;
    },
  },

  recall: {
    name: "recall",
    kind: "local",
    foldHint:
      "call recall with ref and offset/limit if spilled entity slices are needed",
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

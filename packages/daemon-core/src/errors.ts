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

export class DaemonKernelError extends Error {
  readonly code: DaemonKernelErrorCode;
  readonly details?: Readonly<Record<string, unknown>>;

  constructor(
    code: DaemonKernelErrorCode,
    message: string,
    details?: Readonly<Record<string, unknown>>,
  ) {
    super(message);
    this.name = "DaemonKernelError";
    this.code = code;
    if (details !== undefined) {
      this.details = details;
    }
  }
}

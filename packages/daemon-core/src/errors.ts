import {
  assertNever,
  createBoundaryDecoders,
  exhaustiveTuple,
  type BoundaryDecoders,
  type CodedDomainError,
  type DomainErrorCategory,
} from "@mas-chat/protocol";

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

export class DaemonKernelError extends Error implements CodedDomainError {
  readonly code: DaemonKernelErrorCode;
  readonly domainCategory: DomainErrorCategory;
  readonly details?: Readonly<Record<string, unknown>>;

  constructor(
    code: DaemonKernelErrorCode,
    message: string,
    details?: Readonly<Record<string, unknown>>,
  ) {
    super(message);
    this.name = "DaemonKernelError";
    this.code = code;
    this.domainCategory = classifyDaemonKernelError(code);
    if (details !== undefined) {
      this.details = details;
    }
  }
}

export const daemonBoundary: BoundaryDecoders = createBoundaryDecoders(
  (message) => {
    throw new DaemonKernelError("invalid_arguments", message);
  },
);

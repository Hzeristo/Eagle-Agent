import {
  assertNever,
  toErrorRecord,
  type CodedDomainError,
  type DomainErrorCategory,
  type JsonObject,
} from "@mas-chat/protocol";

export type OpenAIDomainErrorCode =
  | "response_sequence_error"
  | "response_identity_mismatch"
  | "stream_ended_without_terminal"
  | "response_stream_error"
  | "foreground_response_not_resumable"
  | "foreground_response_not_cancellable";

export function categoryForOpenAIErrorCode(
  code: OpenAIDomainErrorCode,
): DomainErrorCategory {
  switch (code) {
    case "foreground_response_not_resumable":
    case "foreground_response_not_cancellable":
      return "conflict";
    case "response_sequence_error":
    case "response_identity_mismatch":
    case "stream_ended_without_terminal":
    case "response_stream_error":
      return "upstream_failure";
    default:
      return assertNever(code);
  }
}

export class ResponseSequenceError extends Error implements CodedDomainError {
  readonly code = "response_sequence_error" as const;
  readonly domainCategory: DomainErrorCategory;
  readonly expected: number;
  readonly received: number | undefined;
  readonly eventType?: string;
  readonly eventKeys?: string[];

  constructor(
    expected: number,
    received: number | undefined,
    details?: { eventType?: string; eventKeys?: string[] },
  ) {
    const reason =
      received === undefined
        ? "missing sequence_number"
        : received < 0
          ? "invalid sequence_number"
          : "sequence gap";
    super(
      received === undefined
        ? `Response event ${reason}: expected ${expected}`
        : `Response event ${reason}: expected ${expected}, received ${received}`,
    );
    this.name = "ResponseSequenceError";
    this.domainCategory = categoryForOpenAIErrorCode(this.code);
    this.expected = expected;
    this.received = received;
    if (details?.eventType !== undefined) this.eventType = details.eventType;
    if (details?.eventKeys !== undefined) this.eventKeys = details.eventKeys;
  }
}

export class ResponseIdentityError extends Error implements CodedDomainError {
  readonly code = "response_identity_mismatch" as const;
  readonly domainCategory: DomainErrorCategory;

  constructor(expected: string, received: string) {
    super(`Response ID mismatch: expected ${expected}, received ${received}`);
    this.name = "ResponseIdentityError";
    this.domainCategory = categoryForOpenAIErrorCode(this.code);
  }
}

export class StreamEndedWithoutTerminalError
  extends Error
  implements CodedDomainError
{
  readonly code = "stream_ended_without_terminal" as const;
  readonly domainCategory: DomainErrorCategory;
  readonly lastSequenceNumber: number;
  readonly responseId?: string;

  constructor(lastSequenceNumber: number, responseId?: string) {
    super(
      `Response stream ended without a terminal event after sequence ${lastSequenceNumber}`,
    );
    this.name = "StreamEndedWithoutTerminalError";
    this.domainCategory = categoryForOpenAIErrorCode(this.code);
    this.lastSequenceNumber = lastSequenceNumber;
    if (responseId !== undefined) {
      this.responseId = responseId;
    }
  }
}

export class ResponseStreamError extends Error implements CodedDomainError {
  readonly code = "response_stream_error" as const;
  readonly domainCategory: DomainErrorCategory;

  constructor(message?: string) {
    const detail =
      typeof message === "string" && message.length > 0
        ? message
        : "The response stream emitted an error event";
    super(`Response stream error: ${detail}`);
    this.name = "ResponseStreamError";
    this.domainCategory = categoryForOpenAIErrorCode(this.code);
  }
}

export class ForegroundResponseNotResumableError
  extends Error
  implements CodedDomainError
{
  readonly code = "foreground_response_not_resumable" as const;
  readonly domainCategory: DomainErrorCategory;

  constructor(sessionId: string) {
    super(
      `Session ${sessionId} is using foreground fallback and cannot be resumed after disconnect`,
    );
    this.name = "ForegroundResponseNotResumableError";
    this.domainCategory = categoryForOpenAIErrorCode(this.code);
  }
}

export { ForegroundResponseNotResumableError as ForegroundResponseNotAttachableError };

export class ForegroundResponseNotCancellableError
  extends Error
  implements CodedDomainError
{
  readonly code = "foreground_response_not_cancellable" as const;
  readonly domainCategory: DomainErrorCategory;

  constructor(sessionId: string) {
    super(
      `Session ${sessionId} is using foreground fallback; cancel it by terminating the active client connection`,
    );
    this.name = "ForegroundResponseNotCancellableError";
    this.domainCategory = categoryForOpenAIErrorCode(this.code);
  }
}

export function openAIErrorRecord(error: unknown): JsonObject {
  const base = toErrorRecord(error);
  if (!(error instanceof Error)) return base;
  const diagnostic = error as Error & {
    eventKeys?: unknown;
    eventType?: unknown;
  };
  return {
    ...base,
    ...(typeof diagnostic.eventType === "string"
      ? { eventType: diagnostic.eventType }
      : {}),
    ...(Array.isArray(diagnostic.eventKeys)
      ? { eventKeys: diagnostic.eventKeys }
      : {}),
  };
}

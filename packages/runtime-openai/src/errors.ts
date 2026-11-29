import * as Data from "effect/Data";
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

function codedFields<C extends OpenAIDomainErrorCode>(
  code: C,
  message: string,
): { readonly code: C; readonly domainCategory: DomainErrorCategory; readonly message: string } {
  return { code, domainCategory: categoryForOpenAIErrorCode(code), message };
}

export class ResponseSequenceError
  extends Data.TaggedError("ResponseSequenceError")<{
    readonly code: "response_sequence_error";
    readonly domainCategory: DomainErrorCategory;
    readonly eventKeys?: string[];
    readonly eventType?: string;
    readonly expected: number;
    readonly message: string;
    readonly received: number | undefined;
  }>
  implements CodedDomainError
{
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
    super({
      ...codedFields(
        "response_sequence_error",
        received === undefined
          ? `Response event ${reason}: expected ${expected}`
          : `Response event ${reason}: expected ${expected}, received ${received}`,
      ),
      expected,
      received,
      ...(details?.eventType !== undefined ? { eventType: details.eventType } : {}),
      ...(details?.eventKeys !== undefined ? { eventKeys: details.eventKeys } : {}),
    });
  }
}

export class ResponseIdentityError
  extends Data.TaggedError("ResponseIdentityError")<{
    readonly code: "response_identity_mismatch";
    readonly domainCategory: DomainErrorCategory;
    readonly message: string;
  }>
  implements CodedDomainError
{
  constructor(expected: string, received: string) {
    super(
      codedFields(
        "response_identity_mismatch",
        `Response ID mismatch: expected ${expected}, received ${received}`,
      ),
    );
  }
}

export class StreamEndedWithoutTerminalError
  extends Data.TaggedError("StreamEndedWithoutTerminalError")<{
    readonly code: "stream_ended_without_terminal";
    readonly domainCategory: DomainErrorCategory;
    readonly lastSequenceNumber: number;
    readonly message: string;
    readonly responseId?: string;
  }>
  implements CodedDomainError
{
  constructor(lastSequenceNumber: number, responseId?: string) {
    super({
      ...codedFields(
        "stream_ended_without_terminal",
        `Response stream ended without a terminal event after sequence ${lastSequenceNumber}`,
      ),
      lastSequenceNumber,
      ...(responseId !== undefined ? { responseId } : {}),
    });
  }
}

export class ResponseStreamError
  extends Data.TaggedError("ResponseStreamError")<{
    readonly code: "response_stream_error";
    readonly domainCategory: DomainErrorCategory;
    readonly message: string;
  }>
  implements CodedDomainError
{
  constructor(message?: string) {
    const detail =
      typeof message === "string" && message.length > 0
        ? message
        : "The response stream emitted an error event";
    super(codedFields("response_stream_error", `Response stream error: ${detail}`));
  }
}

export class ForegroundResponseNotResumableError
  extends Data.TaggedError("ForegroundResponseNotResumableError")<{
    readonly code: "foreground_response_not_resumable";
    readonly domainCategory: DomainErrorCategory;
    readonly message: string;
  }>
  implements CodedDomainError
{
  constructor(sessionId: string) {
    super(
      codedFields(
        "foreground_response_not_resumable",
        `Session ${sessionId} is using foreground fallback and cannot be resumed after disconnect`,
      ),
    );
  }
}

export { ForegroundResponseNotResumableError as ForegroundResponseNotAttachableError };

export class ForegroundResponseNotCancellableError
  extends Data.TaggedError("ForegroundResponseNotCancellableError")<{
    readonly code: "foreground_response_not_cancellable";
    readonly domainCategory: DomainErrorCategory;
    readonly message: string;
  }>
  implements CodedDomainError
{
  constructor(sessionId: string) {
    super(
      codedFields(
        "foreground_response_not_cancellable",
        `Session ${sessionId} is using foreground fallback; cancel it by terminating the active client connection`,
      ),
    );
  }
}

export function openAIErrorRecord(error: unknown): JsonObject {
  const base = toErrorRecord(error);
  if (!(error instanceof Error)) return base;
  const diagnostic = error as Error & { eventKeys?: unknown; eventType?: unknown };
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

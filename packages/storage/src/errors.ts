import {
  assertNever,
  exhaustiveTuple,
  type CodedDomainError,
  type DomainErrorCategory,
} from "@mas-chat/protocol";

export class InvalidSessionIdError extends Error implements CodedDomainError {
  readonly code = "invalid_session_id" as const;
  readonly domainCategory: DomainErrorCategory = "bad_request";

  constructor(id: string) {
    super(`Invalid session identifier: ${JSON.stringify(id)}`);
    this.name = "InvalidSessionIdError";
  }
}

export type SessionStateErrorCode =
  | "not_found"
  | "conflict"
  | "corrupt_state"
  | "migration_required"
  | "turn_ownership_lost"
  | "invalid_input";

export const SESSION_STATE_ERROR_CODES =
  exhaustiveTuple<SessionStateErrorCode>()([
    "not_found",
    "conflict",
    "corrupt_state",
    "migration_required",
    "turn_ownership_lost",
    "invalid_input",
  ]);

export class SessionStateError extends Error implements CodedDomainError {
  readonly code: SessionStateErrorCode;
  readonly domainCategory: DomainErrorCategory;

  constructor(message: string, code: SessionStateErrorCode) {
    super(message);
    this.name = "SessionStateError";
    this.code = code;
    switch (code) {
      case "not_found":
        this.domainCategory = "not_found";
        break;
      case "conflict":
      case "migration_required":
      case "turn_ownership_lost":
        this.domainCategory = "conflict";
        break;
      case "corrupt_state":
        this.domainCategory = "unprocessable";
        break;
      case "invalid_input":
        this.domainCategory = "bad_request";
        break;
      default:
        assertNever(code);
    }
  }
}

export class JournalCorruptionError extends Error implements CodedDomainError {
  readonly code = "journal_corrupt" as const;
  readonly domainCategory: DomainErrorCategory = "unprocessable";

  constructor(lineNumber: number, cause: unknown) {
    super(`Invalid JSONL journal record at line ${lineNumber}`, { cause });
    this.name = "JournalCorruptionError";
  }
}

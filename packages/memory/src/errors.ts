import {
  assertNever,
  createBoundaryDecoders,
  exhaustiveTuple,
  type BoundaryDecoders,
  type CodedDomainError,
  type DomainErrorCategory,
  type JsonObject,
} from "@mas-chat/protocol";

export type MemoryErrorCode =
  | "already_exists"
  | "board_conflict"
  | "capability_denied"
  | "capacity_exceeded"
  | "forbidden_target"
  | "invalid_arguments"
  | "invalid_extension"
  | "invalid_frontmatter"
  | "neutral_index_violation"
  | "not_found"
  | "path_escape";

export const MEMORY_ERROR_CODES = exhaustiveTuple<MemoryErrorCode>()([
  "already_exists",
  "board_conflict",
  "capability_denied",
  "capacity_exceeded",
  "forbidden_target",
  "invalid_arguments",
  "invalid_extension",
  "invalid_frontmatter",
  "neutral_index_violation",
  "not_found",
  "path_escape",
]);

export const MEMORY_SEARCH_SCOPES = ["memory", "transcripts", "all"] as const;
export type MemorySearchScope = (typeof MEMORY_SEARCH_SCOPES)[number];

function classifyMemoryErrorCode(code: MemoryErrorCode): DomainErrorCategory {
  switch (code) {
    case "board_conflict":
    case "already_exists":
      return "conflict";
    case "not_found":
      return "not_found";
    case "capability_denied":
    case "forbidden_target":
    case "path_escape":
      return "forbidden";
    case "capacity_exceeded":
    case "invalid_arguments":
    case "invalid_extension":
    case "invalid_frontmatter":
    case "neutral_index_violation":
      return "bad_request";
    default:
      return assertNever(code);
  }
}

export class MemorySandboxError extends Error implements CodedDomainError {
  readonly code: MemoryErrorCode;
  readonly details: JsonObject | undefined;
  readonly domainCategory: DomainErrorCategory;

  constructor(code: MemoryErrorCode, message: string, details?: JsonObject) {
    super(message);
    this.name = "MemorySandboxError";
    this.code = code;
    this.domainCategory = classifyMemoryErrorCode(code);
    this.details = details;
  }

  toToolResult(): JsonObject {
    return {
      ok: false,
      error: {
        code: this.code,
        message: this.message,
        ...(this.details === undefined ? {} : { details: this.details }),
      },
    };
  }
}

export const memoryBoundary: BoundaryDecoders = createBoundaryDecoders(
  (message) => {
    throw new MemorySandboxError("invalid_arguments", message);
  },
);

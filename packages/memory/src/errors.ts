import type { JsonObject } from "@mas-chat/protocol";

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

export class MemorySandboxError extends Error {
  readonly code: MemoryErrorCode;
  readonly details: JsonObject | undefined;

  constructor(code: MemoryErrorCode, message: string, details?: JsonObject) {
    super(message);
    this.name = "MemorySandboxError";
    this.code = code;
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

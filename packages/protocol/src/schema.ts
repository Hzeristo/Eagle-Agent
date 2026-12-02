import * as Data from "effect/Data";
import * as Schema from "effect/Schema";
import type { CodedDomainError, DomainErrorCategory } from "./domain-errors.js";
import { EntityRefError } from "./entities.js";
import type {
  LocalToolDefinition,
  ToolCapabilityScope,
  ToolExposureMode,
  ToolMutability,
  ToolOperationSpec,
} from "./tool-host.js";
import type { JsonObject } from "./types.js";
import { isJsonObject } from "./utils.js";

export const DEFAULT_MAX_ARRAY_ITEMS = 1_024;
export const SAFE_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;

export class InvalidSafeIdError
  extends Data.TaggedError("InvalidSafeIdError")<{
    readonly code: "invalid_id";
    readonly domainCategory: DomainErrorCategory;
    readonly id: string;
    readonly message: string;
  }>
  implements CodedDomainError
{
  constructor(id: string) {
    super({
      code: "invalid_id",
      domainCategory: "bad_request",
      id,
      message: `Invalid identifier '${id}'`,
    });
  }
}

export const SafeIdSchema: Schema.Codec<string> = Schema.String.check(
  Schema.makeFilter((id) => SAFE_ID_PATTERN.test(id), {
    message:
      "Expected safe identifier matching /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/",
  }),
);

export const isSafeId: (value: unknown) => value is string =
  Schema.is(SafeIdSchema);

export function assertSafeId(id: string): string {
  if (typeof id !== "string" || !SAFE_ID_PATTERN.test(id)) {
    throw new InvalidSafeIdError(String(id));
  }
  return id;
}

export interface StringDecodeOptions {
  readonly maxLength?: number;
  readonly minLength?: number;
}

export interface NonEmptyStringDecodeOptions {
  readonly maxLength?: number;
  readonly trim?: boolean;
}

export interface SafeIntDecodeOptions {
  readonly max?: number;
  readonly min?: number;
}

export interface StringArrayDecodeOptions {
  readonly maxItemLength?: number;
  readonly maxItems?: number;
  readonly minItems?: number;
  readonly nonEmptyItems?: boolean;
}

export interface SchemaBoundaryDecoders {
  exclusiveMode<const K extends string>(
    modes: Readonly<Record<K, boolean>>,
    options?: { readonly allowNone?: false; readonly label?: string },
  ): K;
  exclusiveMode<const K extends string>(
    modes: Readonly<Record<K, boolean>>,
    options: { readonly allowNone: true; readonly label?: string },
  ): K | undefined;
  optBoolean(raw: unknown, field: string): boolean | undefined;
  optEnum<const T extends string>(
    raw: unknown,
    field: string,
    allowed: readonly T[],
  ): T | undefined;
  optNonEmptyString(
    raw: unknown,
    field: string,
    options?: NonEmptyStringDecodeOptions,
  ): string | undefined;
  optSafeInt(
    raw: unknown,
    field: string,
    options?: SafeIntDecodeOptions,
  ): number | undefined;
  optString(
    raw: unknown,
    field: string,
    options?: StringDecodeOptions,
  ): string | undefined;
  optStringArray(
    raw: unknown,
    field: string,
    options?: StringArrayDecodeOptions,
  ): string[] | undefined;
  reqBoolean(raw: unknown, field: string): boolean;
  reqEnum<const T extends string>(
    raw: unknown,
    field: string,
    allowed: readonly T[],
  ): T;
  reqNonEmptyString(
    raw: unknown,
    field: string,
    options?: NonEmptyStringDecodeOptions,
  ): string;
  reqSafeInt(
    raw: unknown,
    field: string,
    options?: SafeIntDecodeOptions,
  ): number;
  reqString(
    raw: unknown,
    field: string,
    options?: StringDecodeOptions,
  ): string;
  reqStringArray(
    raw: unknown,
    field: string,
    options?: StringArrayDecodeOptions,
  ): string[];
}

export type SyncSchema = Schema.Decoder<unknown>;

export function decodeWithSchema<S extends SyncSchema>(
  schema: S,
  raw: unknown,
  onInvalid: (message: string) => never,
  fieldLabel?: string,
): S["Type"] {
  try {
    return Schema.decodeUnknownSync(schema, { onExcessProperty: "error" })(raw);
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    return onInvalid(fieldLabel ? `${fieldLabel}: ${detail}` : detail);
  }
}

export function boundedStringSchema(
  options?: StringDecodeOptions,
): Schema.Codec<string> {
  let s: Schema.Codec<string> = Schema.String;
  if (options?.minLength !== undefined) {
    s = s.check(Schema.isMinLength(options.minLength));
  }
  if (options?.maxLength !== undefined) {
    s = s.check(Schema.isMaxLength(options.maxLength));
  }
  return s;
}

export function nonEmptyStringSchema(
  options?: NonEmptyStringDecodeOptions,
): Schema.Codec<string> {
  if (options?.trim === false) {
    let s: Schema.Codec<string> = Schema.String.check(
      Schema.makeFilter((v) => v.trim().length > 0, {
        message: "must not be empty or whitespace-only",
      }),
    );
    if (options.maxLength !== undefined) {
      s = s.check(Schema.isMaxLength(options.maxLength));
    }
    return s;
  }
  let s: Schema.Codec<string> = Schema.Trim.check(Schema.isNonEmpty());
  if (options?.maxLength !== undefined) {
    s = s.check(Schema.isMaxLength(options.maxLength));
  }
  return s;
}

export function safeIntSchema(
  options?: SafeIntDecodeOptions,
): Schema.Codec<number> {
  let s: Schema.Codec<number> = Schema.Int;
  if (options?.min !== undefined) {
    s = s.check(Schema.isGreaterThanOrEqualTo(options.min));
  }
  if (options?.max !== undefined) {
    s = s.check(Schema.isLessThanOrEqualTo(options.max));
  }
  return s;
}

export function stringArraySchema(
  options?: StringArrayDecodeOptions,
): Schema.Codec<readonly string[]> {
  let item: Schema.Codec<string> = Schema.String;
  if (options?.nonEmptyItems) {
    item = item.check(
      Schema.makeFilter((v) => v.trim().length > 0, {
        message: "item must not be empty",
      }),
    );
  }
  if (options?.maxItemLength !== undefined) {
    item = item.check(Schema.isMaxLength(options.maxItemLength));
  }
  const maxItems = options?.maxItems ?? DEFAULT_MAX_ARRAY_ITEMS;
  let arr = Schema.Array(item).check(Schema.isMaxLength(maxItems));
  if (options?.minItems !== undefined) {
    arr = arr.check(Schema.isMinLength(options.minItems));
  }
  return arr;
}

/**
 * `Effect.Schema`-backed fail-closed boundary decoders (*Parse, Don't Coerce*):
 * delegates all primitive, range, literal, and array checks directly to `effect/Schema`.
 */
export function createSchemaDecoders(
  onInvalid: (message: string) => never,
): SchemaBoundaryDecoders {
  const reqString = (
    raw: unknown,
    field: string,
    options?: StringDecodeOptions,
  ): string =>
    decodeWithSchema(boundedStringSchema(options), raw, onInvalid, field);

  const reqNonEmptyString = (
    raw: unknown,
    field: string,
    options?: NonEmptyStringDecodeOptions,
  ): string =>
    decodeWithSchema(nonEmptyStringSchema(options), raw, onInvalid, field);

  const reqBoolean = (raw: unknown, field: string): boolean =>
    decodeWithSchema(Schema.Boolean, raw, onInvalid, field);

  const reqSafeInt = (
    raw: unknown,
    field: string,
    options?: SafeIntDecodeOptions,
  ): number => decodeWithSchema(safeIntSchema(options), raw, onInvalid, field);

  const reqEnum = <const T extends string>(
    raw: unknown,
    field: string,
    allowed: readonly T[],
  ): T => {
    if (allowed.length === 0) {
      return onInvalid(`${field} has empty allowed enum set`);
    }
    return decodeWithSchema(
      Schema.Literals(allowed as readonly [T, ...T[]]),
      raw,
      onInvalid,
      field,
    );
  };

  const reqStringArray = (
    raw: unknown,
    field: string,
    options?: StringArrayDecodeOptions,
  ): string[] => [
    ...decodeWithSchema(stringArraySchema(options), raw, onInvalid, field),
  ];

  function exclusiveMode<const K extends string>(
    modes: Readonly<Record<K, boolean>>,
    options?: { readonly allowNone?: boolean; readonly label?: string },
  ): K | undefined {
    const label = options?.label ?? "parameters";
    const keys = Object.keys(modes) as K[];
    const active = keys.filter((key) => modes[key] === true);
    if (active.length > 1) {
      return onInvalid(`${label}: ${active.join(", ")} are mutually exclusive`);
    }
    if (active.length === 0) {
      if (options?.allowNone === true) return undefined;
      return onInvalid(
        `${label}: exactly one of ${keys.join(", ")} must be specified`,
      );
    }
    return active[0];
  }

  return {
    reqString,
    reqNonEmptyString,
    optString: (raw, field, opts) =>
      raw === undefined ? undefined : reqString(raw, field, opts),
    optNonEmptyString: (raw, field, opts) =>
      raw === undefined ? undefined : reqNonEmptyString(raw, field, opts),
    reqBoolean,
    optBoolean: (raw, field) =>
      raw === undefined ? undefined : reqBoolean(raw, field),
    reqSafeInt,
    optSafeInt: (raw, field, opts) =>
      raw === undefined ? undefined : reqSafeInt(raw, field, opts),
    reqEnum,
    optEnum: (raw, field, allowed) =>
      raw === undefined ? undefined : reqEnum(raw, field, allowed),
    reqStringArray,
    optStringArray: (raw, field, opts) =>
      raw === undefined ? undefined : reqStringArray(raw, field, opts),
    exclusiveMode: exclusiveMode as SchemaBoundaryDecoders["exclusiveMode"],
  };
}

export interface ParsedLineAnchor {
  readonly endLine?: number;
  readonly startLine: number;
}

const STRICT_LINE_ANCHOR_RE = /^L([1-9]\d*)(?:-L([1-9]\d*))?$/;

export const StrictLineAnchorStringSchema: Schema.Codec<string> =
  Schema.String.check(
    Schema.makeFilter(
      (anchor) => {
        const match = STRICT_LINE_ANCHOR_RE.exec(anchor);
        if (!match) return false;
        const start = Number(match[1]);
        if (!Number.isSafeInteger(start) || start < 1) return false;
        if (match[2] === undefined) return true;
        const end = Number(match[2]);
        return Number.isSafeInteger(end) && end >= start;
      },
      {
        message:
          "Expected 1-based positive line anchor 'L<start>' or 'L<start>-L<end>' with end >= start",
      },
    ),
  );

export function parseStrictLineAnchor(
  anchor: string,
  onInvalid: (message: string) => never = (msg) => {
    throw new EntityRefError(msg);
  },
): ParsedLineAnchor {
  const valid = decodeWithSchema(
    StrictLineAnchorStringSchema,
    anchor,
    onInvalid,
  );
  const match = STRICT_LINE_ANCHOR_RE.exec(valid)!;
  const startLine = Number(match[1]);
  return match[2] === undefined
    ? { startLine }
    : { startLine, endLine: Number(match[2]) };
}

function serializeCanonicalInner(value: unknown, seen: Set<object>): string {
  if (value === null || value === undefined) return "null";
  if (typeof value === "boolean") return value ? "true" : "false";
  if (typeof value === "number") {
    return Number.isFinite(value) ? JSON.stringify(value) : "null";
  }
  if (typeof value === "string") return JSON.stringify(value);
  if (typeof value !== "object") return JSON.stringify(String(value));

  if (seen.has(value)) return '"[Circular]"';
  seen.add(value);
  try {
    if (Array.isArray(value)) {
      const items = value.map((entry) =>
        entry === undefined ? "null" : serializeCanonicalInner(entry, seen),
      );
      return `[${items.join(",")}]`;
    }
    const obj = value as Record<string, unknown>;
    const pairs: string[] = [];
    for (const key of Object.keys(obj).sort()) {
      const propVal = obj[key];
      if (propVal === undefined) continue;
      pairs.push(
        `${JSON.stringify(key)}:${serializeCanonicalInner(propVal, seen)}`,
      );
    }
    return `{${pairs.join(",")}}`;
  } finally {
    seen.delete(value);
  }
}

/** Deterministic sorted-key JSON serializer for identical tool-call loop fingerprinting. */
export function canonicalJsonStringify(value: unknown): string {
  return serializeCanonicalInner(value, new Set<object>());
}

/**
 * Compiles an `Effect.Schema` into a strict JSON Schema object (`additionalProperties: false`
 * by default) for OpenAI Responses / Gemini Interactions tool declarations and SDK stub compilers.
 */
export function toToolJsonSchema(
  schema: Schema.Top,
  options?: { readonly allowExcessProperties?: boolean },
): JsonObject {
  const doc = Schema.toJsonSchemaDocument(schema, {
    onExcessProperty: options?.allowExcessProperties ? "ignore" : "error",
  });
  return doc.schema as unknown as JsonObject;
}

export interface DefineToolInput {
  readonly capability: ToolCapabilityScope;
  readonly description: string;
  readonly exposure?: ToolExposureMode;
  readonly mutability: ToolMutability;
  readonly name: string;
  readonly parameters: SyncSchema;
  readonly returns?: SyncSchema;
  readonly strictReturns?: boolean;
}

/** Single-source `Effect.Schema` builder for top-level `LocalToolDefinition`s. */
export function defineTool(input: DefineToolInput): LocalToolDefinition {
  const strictReturns = input.strictReturns ?? true;
  return {
    name: input.name,
    capability: input.capability,
    mutability: input.mutability,
    ...(input.exposure !== undefined ? { exposure: input.exposure } : {}),
    description: input.description,
    parameterSchema: input.parameters,
    parameters: toToolJsonSchema(input.parameters),
    ...(input.returns !== undefined
      ? {
          returnSchema: input.returns,
          returns: toToolJsonSchema(input.returns, {
            allowExcessProperties: !strictReturns,
          }),
          strictReturns,
        }
      : {}),
  };
}

export interface DefineToolOperationInput {
  readonly action?: string;
  readonly capability: ToolCapabilityScope;
  readonly exposure?: ToolExposureMode;
  readonly id: string;
  readonly mutability: ToolMutability;
  readonly parameters: SyncSchema;
  readonly returns: SyncSchema;
  readonly strictReturns?: boolean;
  readonly summary: string;
  readonly toolName: string;
}

/** Single-source `Effect.Schema` builder for atomic `ToolOperationSpec`s. */
export function defineToolOperation(
  input: DefineToolOperationInput,
): ToolOperationSpec {
  const strictReturns = input.strictReturns ?? true;
  return {
    id: input.id,
    toolName: input.toolName,
    ...(input.action !== undefined ? { action: input.action } : {}),
    capability: input.capability,
    mutability: input.mutability,
    ...(input.exposure !== undefined ? { exposure: input.exposure } : {}),
    summary: input.summary,
    parameterSchema: input.parameters,
    parameters: toToolJsonSchema(input.parameters),
    returnSchema: input.returns,
    returns: toToolJsonSchema(input.returns, {
      allowExcessProperties: !strictReturns,
    }),
    strictReturns,
  };
}

export function validateToolValueWithSchema(
  value: unknown,
  schema: SyncSchema | undefined,
  options?: { readonly allowExcessProperties?: boolean },
): { readonly ok: true } | { readonly message: string; readonly ok: false } {
  if (!schema) return { ok: true };
  try {
    Schema.decodeUnknownSync(schema, {
      onExcessProperty: options?.allowExcessProperties ? "ignore" : "error",
    })(value);
    return { ok: true };
  } catch (error) {
    return {
      ok: false,
      message: error instanceof Error ? error.message : String(error),
    };
  }
}

export function assertValidToolReturn(
  toolLabel: string,
  result: JsonObject,
  op: Pick<ToolOperationSpec, "returnSchema" | "strictReturns">,
): void {
  const check = validateToolValueWithSchema(result, op.returnSchema, {
    allowExcessProperties: op.strictReturns === false,
  });
  if (!check.ok) {
    throw new Error(
      `Tool '${toolLabel}' return payload violated schema: ${check.message}`,
    );
  }
}

export function gateTopLevelToolCall(options: {
  readonly allowedCapabilities: ReadonlySet<ToolCapabilityScope> | undefined;
  readonly arguments_: unknown;
  readonly effectiveExposure: ToolExposureMode;
  readonly operations: readonly ToolOperationSpec[];
  readonly toolCapability: ToolCapabilityScope;
  readonly toolName: string;
}):
  | { readonly matchedOp: ToolOperationSpec; readonly ok: true }
  | { readonly error: JsonObject; readonly ok: false } {
  const {
    allowedCapabilities,
    arguments_,
    effectiveExposure,
    operations,
    toolCapability,
    toolName,
  } = options;

  if (
    allowedCapabilities !== undefined &&
    !allowedCapabilities.has(toolCapability)
  ) {
    return {
      ok: false,
      error: {
        ok: false,
        error: {
          code: "capability_denied",
          message: `Tool '${toolName}' requires capability '${toolCapability}', which is not enabled for this run`,
        },
      },
    };
  }
  if (effectiveExposure === "sdk_only") {
    return {
      ok: false,
      error: {
        ok: false,
        error: {
          code: "tool_not_exposed_top_level",
          message: `Tool '${toolName}' has exposure 'sdk_only' and cannot be invoked as a top-level tool`,
        },
      },
    };
  }
  if (!isJsonObject(arguments_)) {
    return {
      ok: false,
      error: {
        ok: false,
        error: {
          code: "invalid_tool_arguments",
          message: `Arguments for tool '${toolName}' must be a JSON object`,
        },
      },
    };
  }

  const hasActionOps = operations.some((op) => op.action !== undefined);
  let matchedOp: ToolOperationSpec | undefined;
  let argsForOpSchema: JsonObject = arguments_;

  if (hasActionOps) {
    const rawAction = arguments_.action;
    if (typeof rawAction !== "string") {
      return {
        ok: false,
        error: {
          ok: false,
          error: {
            code: "invalid_tool_arguments",
            message: `Tool '${toolName}' requires a string 'action' discriminator`,
          },
        },
      };
    }
    matchedOp = operations.find((op) => op.action === rawAction);
    if (!matchedOp) {
      return {
        ok: false,
        error: {
          ok: false,
          error: {
            code: "invalid_tool_arguments",
            message: `Unsupported action ${JSON.stringify(rawAction)} for tool '${toolName}'`,
          },
        },
      };
    }
    const opProps = isJsonObject(matchedOp.parameters.properties)
      ? matchedOp.parameters.properties
      : undefined;
    if (!opProps || !Object.hasOwn(opProps, "action")) {
      const { action: _disc, ...withoutAction } = arguments_;
      argsForOpSchema = withoutAction;
    }
  } else {
    matchedOp = operations[0]!;
  }

  if (
    allowedCapabilities !== undefined &&
    !allowedCapabilities.has(matchedOp.capability)
  ) {
    return {
      ok: false,
      error: {
        ok: false,
        error: {
          code: "capability_denied",
          message: `Operation '${matchedOp.id}' requires capability '${matchedOp.capability}'`,
        },
      },
    };
  }
  if ((matchedOp.exposure ?? effectiveExposure) === "sdk_only") {
    return {
      ok: false,
      error: {
        ok: false,
        error: {
          code: "tool_not_exposed_top_level",
          message: `Operation '${matchedOp.id}' is exposed only in the programmatic SDK`,
        },
      },
    };
  }

  const schemaCheck = validateToolValueWithSchema(
    argsForOpSchema,
    matchedOp.parameterSchema,
  );
  if (!schemaCheck.ok) {
    return {
      ok: false,
      error: {
        ok: false,
        error: {
          code: "invalid_tool_arguments",
          message: `Invalid arguments for '${matchedOp.id}': ${schemaCheck.message}`,
        },
      },
    };
  }

  return { ok: true, matchedOp };
}

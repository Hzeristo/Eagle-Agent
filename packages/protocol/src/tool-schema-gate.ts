import type {
  ToolCapabilityScope,
  ToolExposureMode,
  ToolOperationSpec,
} from "./tool-host.js";
import type { JsonObject } from "./types.js";
import { isJsonObject } from "./utils.js";

export type SchemaValidationResult =
  | { readonly ok: true }
  | {
      readonly message: string;
      readonly ok: false;
      readonly path: string;
    };

export interface SchemaValidationOptions {
  /**
   * When true, omits default unknown-property rejection on object schemas that omit
   * `additionalProperties` (used when validating partial `ToolOperationSpec.returns` contracts).
   * Explicit `additionalProperties: false` is always enforced regardless of this flag.
   */
  readonly allowUnknownObjectProperties?: boolean;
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

/**
 * Deterministic canonical JSON serializer with sorted object keys for tool-call
 * fingerprinting (`KernelWatchdog` loop detection across top-level & PTC calls).
 */
export function canonicalJsonStringify(value: unknown): string {
  return serializeCanonicalInner(value, new Set<object>());
}

function matchesSingleJsonType(value: unknown, expectedType: string): boolean {
  switch (expectedType) {
    case "object":
      return isJsonObject(value);
    case "string":
      return typeof value === "string";
    case "boolean":
      return typeof value === "boolean";
    case "integer":
      return typeof value === "number" && Number.isSafeInteger(value);
    case "number":
      return typeof value === "number" && Number.isFinite(value);
    case "array":
      return Array.isArray(value);
    case "null":
      return value === null;
    default:
      return true;
  }
}

/**
 * Zero-dependency, fail-closed JSON Schema validator enforcing single-source-of-truth
 * contracts on `ToolOperationSpec.parameters` and `ToolOperationSpec.returns`.
 * Never coerces strings to numbers, floats to integers, or `null` to `undefined`.
 */
export function validateJsonAgainstSchema(
  value: unknown,
  schema: JsonObject,
  path = "$",
  options?: SchemaValidationOptions,
): SchemaValidationResult {
  const rawType = schema.type;
  if (typeof rawType === "string") {
    if (!matchesSingleJsonType(value, rawType)) {
      return {
        ok: false,
        path,
        message: `${path} must be of type '${rawType}'`,
      };
    }
  } else if (Array.isArray(rawType) && rawType.length > 0) {
    const allowedTypes = rawType.filter(
      (entry): entry is string => typeof entry === "string",
    );
    if (
      allowedTypes.length > 0 &&
      !allowedTypes.some((t) => matchesSingleJsonType(value, t))
    ) {
      return {
        ok: false,
        path,
        message: `${path} must match type ${allowedTypes.join(" | ")}`,
      };
    }
  }

  if (Array.isArray(schema.enum)) {
    if (!schema.enum.some((entry) => Object.is(entry, value))) {
      return {
        ok: false,
        path,
        message: `${path} must be one of [${schema.enum.map((e) => JSON.stringify(e)).join(", ")}]`,
      };
    }
  }

  if (typeof value === "string") {
    if (typeof schema.minLength === "number" && value.length < schema.minLength) {
      return {
        ok: false,
        path,
        message: `${path} must have length >= ${schema.minLength}`,
      };
    }
    if (typeof schema.maxLength === "number" && value.length > schema.maxLength) {
      return {
        ok: false,
        path,
        message: `${path} must have length <= ${schema.maxLength}`,
      };
    }
    if (typeof schema.pattern === "string" && !new RegExp(schema.pattern).test(value)) {
      return {
        ok: false,
        path,
        message: `${path} must match pattern /${schema.pattern}/`,
      };
    }
  }

  if (typeof value === "number") {
    if (typeof schema.minimum === "number" && value < schema.minimum) {
      return { ok: false, path, message: `${path} must be >= ${schema.minimum}` };
    }
    if (typeof schema.maximum === "number" && value > schema.maximum) {
      return { ok: false, path, message: `${path} must be <= ${schema.maximum}` };
    }
    if (
      typeof schema.exclusiveMinimum === "number" &&
      value <= schema.exclusiveMinimum
    ) {
      return {
        ok: false,
        path,
        message: `${path} must be > ${schema.exclusiveMinimum}`,
      };
    }
    if (
      typeof schema.exclusiveMaximum === "number" &&
      value >= schema.exclusiveMaximum
    ) {
      return {
        ok: false,
        path,
        message: `${path} must be < ${schema.exclusiveMaximum}`,
      };
    }
  }

  if (Array.isArray(value)) {
    if (typeof schema.minItems === "number" && value.length < schema.minItems) {
      return {
        ok: false,
        path,
        message: `${path} must contain at least ${schema.minItems} items`,
      };
    }
    if (typeof schema.maxItems === "number" && value.length > schema.maxItems) {
      return {
        ok: false,
        path,
        message: `${path} must contain at most ${schema.maxItems} items`,
      };
    }
    if (isJsonObject(schema.items)) {
      for (let i = 0; i < value.length; i += 1) {
        const itemRes = validateJsonAgainstSchema(
          value[i],
          schema.items,
          `${path}[${i}]`,
          options,
        );
        if (!itemRes.ok) return itemRes;
      }
    }
  }

  if (isJsonObject(value)) {
    const props = isJsonObject(schema.properties) ? schema.properties : undefined;
    if (Array.isArray(schema.required)) {
      for (const reqKey of schema.required) {
        if (typeof reqKey !== "string") continue;
        if (!Object.hasOwn(value, reqKey) || value[reqKey] === undefined) {
          return {
            ok: false,
            path: `${path}.${reqKey}`,
            message: `Missing required property '${reqKey}' at ${path}`,
          };
        }
      }
    }

    const disallowUnknown =
      schema.additionalProperties === false ||
      (!options?.allowUnknownObjectProperties &&
        schema.additionalProperties === undefined &&
        props !== undefined &&
        Object.keys(props).length > 0);

    for (const [key, propValue] of Object.entries(value)) {
      if (propValue === undefined) continue;
      if (props && Object.hasOwn(props, key)) {
        const propSchema = props[key];
        if (isJsonObject(propSchema)) {
          const propRes = validateJsonAgainstSchema(
            propValue,
            propSchema,
            `${path}.${key}`,
            options,
          );
          if (!propRes.ok) return propRes;
        }
      } else if (disallowUnknown) {
        return {
          ok: false,
          path: `${path}.${key}`,
          message: `Unknown property '${key}' is not allowed at ${path}`,
        };
      } else if (isJsonObject(schema.additionalProperties)) {
        const extraRes = validateJsonAgainstSchema(
          propValue,
          schema.additionalProperties,
          `${path}.${key}`,
          options,
        );
        if (!extraRes.ok) return extraRes;
      }
    }
  }

  return { ok: true };
}

/**
 * Validates a `ToolPack.execute` return payload against `ToolOperationSpec.returns`.
 */
export function assertValidToolReturn(
  toolLabel: string,
  result: JsonObject,
  returnsSchema: JsonObject,
): void {
  const check = validateJsonAgainstSchema(result, returnsSchema, "$return", {
    allowUnknownObjectProperties: returnsSchema.additionalProperties !== false,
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

  if (allowedCapabilities !== undefined && !allowedCapabilities.has(toolCapability)) {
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

  const schemaCheck = validateJsonAgainstSchema(
    argsForOpSchema,
    matchedOp.parameters,
    "$",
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

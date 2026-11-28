import type { JsonObject } from "./index.js";
import type {
  LocalToolHost,
  PtcRunFailure,
  ToolOperationSpec,
} from "./tool-host.js";
import { isJsonObject } from "./utils.js";

function toPascalCase(snakeOrKebab: string): string {
  return snakeOrKebab
    .split(/[^a-zA-Z0-9]+/)
    .filter((s) => s.length > 0)
    .map((s) => s[0]!.toUpperCase() + s.slice(1))
    .join("");
}

function sanitizeOneLineDoc(text: string): string {
  return text.replace(/\s+/g, " ").trim();
}

function renderPythonSchemaType(
  schema: JsonObject | undefined,
  namedTypedDicts?: {
    defs: string[];
    hintName: string;
  },
): string {
  if (!schema) return "dict[str, Any]";

  const enumValues = schema.enum;
  if (Array.isArray(enumValues) && enumValues.length > 0) {
    const literals = enumValues
      .map((v) => (typeof v === "string" ? JSON.stringify(v) : String(v)))
      .join(", ");
    return `Literal[${literals}]`;
  }

  const rawType = schema.type;
  if (rawType === "string") return "str";
  if (rawType === "integer") return "int";
  if (rawType === "number") return "float";
  if (rawType === "boolean") return "bool";

  if (rawType === "array") {
    const itemSchema = isJsonObject(schema.items) ? schema.items : undefined;
    const itemType = renderPythonSchemaType(
      itemSchema,
      namedTypedDicts
        ? {
            defs: namedTypedDicts.defs,
            hintName: `${namedTypedDicts.hintName}Item`,
          }
        : undefined,
    );
    return `list[${itemType}]`;
  }

  if (rawType === "object" || isJsonObject(schema.properties)) {
    const props = isJsonObject(schema.properties) ? schema.properties : undefined;
    if (!props || Object.keys(props).length === 0 || !namedTypedDicts) {
      return "dict[str, Any]";
    }
    const reqSet = new Set(
      Array.isArray(schema.required)
        ? schema.required.filter((k): k is string => typeof k === "string")
        : [],
    );
    const className = namedTypedDicts.hintName;
    const fieldLines: string[] = [];
    for (const [propName, rawPropSchema] of Object.entries(props)) {
      if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(propName)) continue;
      const propSchema = isJsonObject(rawPropSchema) ? rawPropSchema : undefined;
      const innerType = renderPythonSchemaType(propSchema, {
        defs: namedTypedDicts.defs,
        hintName: `${className}${toPascalCase(propName)}`,
      });
      const wrapped = reqSet.has(propName)
        ? innerType
        : `NotRequired[${innerType}]`;
      fieldLines.push(`    ${propName}: ${wrapped}`);
    }
    if (fieldLines.length === 0) return "dict[str, Any]";
    namedTypedDicts.defs.push(
      `class ${className}(TypedDict):\n${fieldLines.join("\n")}`,
    );
    return className;
  }

  return "Any";
}

function renderTsSchemaType(
  schema: JsonObject | undefined,
  indent = "  ",
): string {
  if (!schema) return "Record<string, unknown>";

  const enumValues = schema.enum;
  if (Array.isArray(enumValues) && enumValues.length > 0) {
    return enumValues
      .map((v) => (typeof v === "string" ? JSON.stringify(v) : String(v)))
      .join(" | ");
  }

  const rawType = schema.type;
  if (rawType === "string") return "string";
  if (rawType === "integer" || rawType === "number") return "number";
  if (rawType === "boolean") return "boolean";

  if (rawType === "array") {
    const itemSchema = isJsonObject(schema.items) ? schema.items : undefined;
    const itemTs = renderTsSchemaType(itemSchema, indent);
    return itemTs.includes(" | ")
      ? `readonly (${itemTs})[]`
      : `readonly ${itemTs}[]`;
  }

  if (rawType === "object" || isJsonObject(schema.properties)) {
    const props = isJsonObject(schema.properties) ? schema.properties : undefined;
    if (!props || Object.keys(props).length === 0) {
      return "Record<string, unknown>";
    }
    const reqSet = new Set(
      Array.isArray(schema.required)
        ? schema.required.filter((k): k is string => typeof k === "string")
        : [],
    );
    const nextIndent = `${indent}  `;
    const lines: string[] = [];
    for (const [key, rawProp] of Object.entries(props)) {
      const propSchema = isJsonObject(rawProp) ? rawProp : undefined;
      const safeKey = /^[A-Za-z_$][A-Za-z0-9_$]*$/.test(key)
        ? key
        : JSON.stringify(key);
      const opt = reqSet.has(key) ? "" : "?";
      lines.push(
        `${nextIndent}readonly ${safeKey}${opt}: ${renderTsSchemaType(propSchema, nextIndent)};`,
      );
    }
    return `{\n${lines.join("\n")}\n${indent}}`;
  }

  return "unknown";
}

/**
 * Deterministically compiles CQS-verified read-only `ToolOperationSpec`s into a compact,
 * LLM-transparent Python `.pyi` stub module (`TypedDict` outputs + synchronous keyword functions).
 * Zero I/O, zero vendor dependencies, ~4x smaller than raw JSON Schemas.
 */
export function compilePythonToolStubs(
  operations: readonly ToolOperationSpec[],
): string {
  const sorted = [...operations].sort((a, b) => a.id.localeCompare(b.id));
  const typedDictDefs: string[] = [];
  const fnDefs: string[] = [];

  for (const op of sorted) {
    const pascal = toPascalCase(op.id);
    const returnType = renderPythonSchemaType(op.returns, {
      defs: typedDictDefs,
      hintName: `${pascal}Result`,
    });

    const props = isJsonObject(op.parameters.properties)
      ? op.parameters.properties
      : {};
    const reqSet = new Set(
      Array.isArray(op.parameters.required)
        ? op.parameters.required.filter((k): k is string => typeof k === "string")
        : [],
    );

    const requiredParams: string[] = [];
    const optionalParams: string[] = [];
    for (const [paramName, rawParamSchema] of Object.entries(props)) {
      if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(paramName)) continue;
      const paramSchema = isJsonObject(rawParamSchema)
        ? rawParamSchema
        : undefined;
      const pyType = renderPythonSchemaType(paramSchema);
      if (reqSet.has(paramName)) {
        requiredParams.push(`${paramName}: ${pyType}`);
      } else {
        optionalParams.push(`${paramName}: ${pyType} | None = None`);
      }
    }

    const allParams = [...requiredParams, ...optionalParams];
    const sigParams = allParams.length > 0 ? `*, ${allParams.join(", ")}` : "";
    const doc = sanitizeOneLineDoc(op.summary);
    fnDefs.push(
      `def ${op.id}(${sigParams}) -> ${returnType}:\n    """${doc}"""\n    ...`,
    );
  }

  const sections: string[] = [
    "# Auto-generated read-only Tool Hub SDK stubs (CQS-enforced: state-mutating tools are top-level only).",
    "from typing import Any, Literal, NotRequired, TypedDict",
  ];
  if (typedDictDefs.length > 0) {
    sections.push(typedDictDefs.join("\n\n"));
  }
  if (fnDefs.length > 0) {
    sections.push(fnDefs.join("\n\n"));
  }
  return `${sections.join("\n\n")}\n`;
}

/**
 * Deterministically compiles CQS-verified read-only `ToolOperationSpec`s into a TypeScript `.d.ts`
 * SDK declaration (`ToolArgsMap`, `ToolOutputMap`, and `declare namespace tools`).
 */
export function compileTypeScriptToolStubs(
  operations: readonly ToolOperationSpec[],
  options: { asyncFunctions?: boolean; namespaceName?: string } = {},
): string {
  const sorted = [...operations].sort((a, b) => a.id.localeCompare(b.id));
  const ns = options.namespaceName ?? "tools";
  const asyncFn = options.asyncFunctions === true;

  const interfaces: string[] = [];
  const argsMapLines: string[] = [];
  const outMapLines: string[] = [];
  const nsFns: string[] = [];

  for (const op of sorted) {
    const pascal = toPascalCase(op.id);
    const argsTypeName = `${pascal}Args`;
    const outTypeName = `${pascal}Result`;

    const props = isJsonObject(op.parameters.properties)
      ? op.parameters.properties
      : {};
    const reqSet = new Set(
      Array.isArray(op.parameters.required)
        ? op.parameters.required.filter((k): k is string => typeof k === "string")
        : [],
    );
    const hasRequiredArgs = reqSet.size > 0;
    const hasAnyArgs = Object.keys(props).length > 0;

    const argsBody = renderTsSchemaType(op.parameters, "");
    const outBody = renderTsSchemaType(op.returns, "");

    interfaces.push(`export type ${argsTypeName} = ${argsBody};`);
    interfaces.push(`export type ${outTypeName} = ${outBody};`);
    argsMapLines.push(`  readonly ${op.id}: ${argsTypeName};`);
    outMapLines.push(`  readonly ${op.id}: ${outTypeName};`);

    const ret = asyncFn ? `Promise<${outTypeName}>` : outTypeName;
    const paramSig = !hasAnyArgs
      ? ""
      : hasRequiredArgs
        ? `args: ${argsTypeName}`
        : `args?: ${argsTypeName}`;
    nsFns.push(
      `  /** ${sanitizeOneLineDoc(op.summary)} */\n  export function ${op.id}(${paramSig}): ${ret};`,
    );
  }

  return [
    "// Auto-generated read-only Tool Hub SDK declarations (CQS-enforced).",
    ...interfaces,
    `export interface ToolArgsMap {\n${argsMapLines.join("\n")}\n}`,
    `export interface ToolOutputMap {\n${outMapLines.join("\n")}\n}`,
    `export declare namespace ${ns} {\n${nsFns.join("\n")}\n}`,
    "",
  ].join("\n");
}

export function renderCompactToolSdkBlock(
  host: { readonly sdkOperations?: readonly ToolOperationSpec[] },
  language: "python" | "typescript" = "python",
): string {
  const ops = host.sdkOperations ?? [];
  if (ops.length === 0) return "";
  const body =
    language === "python"
      ? compilePythonToolStubs(ops)
      : compileTypeScriptToolStubs(ops);
  return `<tool_hub_sdk language="${language}" mode="read_only">\n${body.trimEnd()}\n</tool_hub_sdk>`;
}

/**
 * Formats a `PtcRunFailure` into a canonical structured tool error result while preserving
 * all partial stdout, bridge call counts, workspace file names, and minted artifacts.
 */
export function formatPtcFailureResult(failure: PtcRunFailure): JsonObject {
  return {
    ok: false,
    error: {
      code: failure.kind,
      kind: failure.kind,
      message: failure.message,
    },
    ...(failure.capturedStdout !== undefined
      ? { captured_stdout: failure.capturedStdout }
      : {}),
    ...(failure.bridgeCalls !== undefined
      ? { bridge_calls: failure.bridgeCalls }
      : {}),
    ...(failure.workspaceFiles && failure.workspaceFiles.length > 0
      ? { workspace_files: [...failure.workspaceFiles] }
      : {}),
    ...(failure.artifacts && failure.artifacts.length > 0
      ? { artifacts: [...failure.artifacts] }
      : {}),
  };
}

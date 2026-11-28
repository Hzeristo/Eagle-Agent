import { EntityRefError } from "./entities.js";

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

export const DEFAULT_MAX_ARRAY_ITEMS = 1_024;

export interface BoundaryDecoders {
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

/**
 * Zero-dependency, fail-closed (*Parse, Don't Coerce*) boundary decoder suite:
 * - ONLY `raw === undefined` returns `undefined` on optional decoders;
 * - `null`, wrong primitive types, whitespace-only `NonEmpty` strings, `NaN`, floats,
 *   out-of-range integers, non-string array elements, or oversized arrays invoke `onInvalid`.
 */
export function createBoundaryDecoders(
  onInvalid: (message: string) => never,
): BoundaryDecoders {
  const reqString = (
    raw: unknown,
    field: string,
    options?: StringDecodeOptions,
  ): string => {
    if (typeof raw !== "string") {
      return onInvalid(`${field} must be a string`);
    }
    if (options?.minLength !== undefined && raw.length < options.minLength) {
      return onInvalid(
        `${field} must be at least ${options.minLength} characters`,
      );
    }
    if (options?.maxLength !== undefined && raw.length > options.maxLength) {
      return onInvalid(
        `${field} must be at most ${options.maxLength} characters`,
      );
    }
    return raw;
  };

  const reqNonEmptyString = (
    raw: unknown,
    field: string,
    options?: NonEmptyStringDecodeOptions,
  ): string => {
    if (typeof raw !== "string") {
      return onInvalid(`${field} must be a non-empty string`);
    }
    const trimmed = raw.trim();
    if (trimmed.length === 0) {
      return onInvalid(`${field} must not be empty or whitespace-only`);
    }
    const result = options?.trim === false ? raw : trimmed;
    if (options?.maxLength !== undefined && result.length > options.maxLength) {
      return onInvalid(
        `${field} must be at most ${options.maxLength} characters`,
      );
    }
    return result;
  };

  const optString = (
    raw: unknown,
    field: string,
    options?: StringDecodeOptions,
  ): string | undefined => {
    if (raw === undefined) return undefined;
    return reqString(raw, field, options);
  };

  const optNonEmptyString = (
    raw: unknown,
    field: string,
    options?: NonEmptyStringDecodeOptions,
  ): string | undefined => {
    if (raw === undefined) return undefined;
    return reqNonEmptyString(raw, field, options);
  };

  const reqBoolean = (raw: unknown, field: string): boolean => {
    if (typeof raw !== "boolean") {
      return onInvalid(`${field} must be a boolean`);
    }
    return raw;
  };

  const optBoolean = (raw: unknown, field: string): boolean | undefined => {
    if (raw === undefined) return undefined;
    return reqBoolean(raw, field);
  };

  const reqSafeInt = (
    raw: unknown,
    field: string,
    options?: SafeIntDecodeOptions,
  ): number => {
    if (typeof raw !== "number" || !Number.isSafeInteger(raw)) {
      return onInvalid(`${field} must be a safe integer`);
    }
    if (options?.min !== undefined && raw < options.min) {
      return onInvalid(`${field} must be >= ${options.min}`);
    }
    if (options?.max !== undefined && raw > options.max) {
      return onInvalid(`${field} must be <= ${options.max}`);
    }
    return raw;
  };

  const optSafeInt = (
    raw: unknown,
    field: string,
    options?: SafeIntDecodeOptions,
  ): number | undefined => {
    if (raw === undefined) return undefined;
    return reqSafeInt(raw, field, options);
  };

  const reqEnum = <const T extends string>(
    raw: unknown,
    field: string,
    allowed: readonly T[],
  ): T => {
    if (
      typeof raw !== "string" ||
      !(allowed as readonly string[]).includes(raw)
    ) {
      return onInvalid(`${field} must be one of: ${allowed.join(", ")}`);
    }
    return raw as T;
  };

  const optEnum = <const T extends string>(
    raw: unknown,
    field: string,
    allowed: readonly T[],
  ): T | undefined => {
    if (raw === undefined) return undefined;
    return reqEnum(raw, field, allowed);
  };

  const reqStringArray = (
    raw: unknown,
    field: string,
    options?: StringArrayDecodeOptions,
  ): string[] => {
    if (!Array.isArray(raw)) {
      return onInvalid(`${field} must be an array of strings`);
    }
    const maxItems = options?.maxItems ?? DEFAULT_MAX_ARRAY_ITEMS;
    if (options?.minItems !== undefined && raw.length < options.minItems) {
      return onInvalid(
        `${field} must contain at least ${options.minItems} items`,
      );
    }
    if (raw.length > maxItems) {
      return onInvalid(`${field} must contain at most ${maxItems} items`);
    }
    const out: string[] = [];
    for (let i = 0; i < raw.length; i += 1) {
      const item: unknown = raw[i];
      if (typeof item !== "string") {
        return onInvalid(`${field}[${i}] must be a string`);
      }
      if (options?.nonEmptyItems && item.trim().length === 0) {
        return onInvalid(`${field}[${i}] must not be empty`);
      }
      if (
        options?.maxItemLength !== undefined &&
        item.length > options.maxItemLength
      ) {
        return onInvalid(
          `${field}[${i}] must be at most ${options.maxItemLength} characters`,
        );
      }
      out.push(item);
    }
    return out;
  };

  const optStringArray = (
    raw: unknown,
    field: string,
    options?: StringArrayDecodeOptions,
  ): string[] | undefined => {
    if (raw === undefined) return undefined;
    return reqStringArray(raw, field, options);
  };

  function exclusiveMode<const K extends string>(
    modes: Readonly<Record<K, boolean>>,
    options?: { readonly allowNone?: boolean; readonly label?: string },
  ): K | undefined {
    const label = options?.label ?? "parameters";
    const keys = Object.keys(modes) as K[];
    const active = keys.filter((key) => modes[key] === true);
    if (active.length > 1) {
      return onInvalid(
        `${label}: ${active.join(", ")} are mutually exclusive`,
      );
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
    optString,
    optNonEmptyString,
    reqBoolean,
    optBoolean,
    reqSafeInt,
    optSafeInt,
    reqEnum,
    optEnum,
    reqStringArray,
    optStringArray,
    exclusiveMode: exclusiveMode as BoundaryDecoders["exclusiveMode"],
  };
}

export interface ParsedLineAnchor {
  readonly endLine?: number;
  readonly startLine: number;
}

const STRICT_LINE_ANCHOR_RE = /^L([1-9]\d*)(?:-L([1-9]\d*))?$/;

/**
 * Strictly parses a 1-based line anchor `L<start>` or `L<start>-L<end>` (`1 <= start <= end`),
 * rejecting `L0`, leading zeros (`L01`), inverted spans (`L10-L5`), missing `L` prefixes, or arbitrary strings.
 */
export function parseStrictLineAnchor(
  anchor: string,
  onInvalid: (message: string) => never = (msg) => {
    throw new EntityRefError(msg);
  },
): ParsedLineAnchor {
  if (typeof anchor !== "string") {
    return onInvalid("Line anchor must be a string");
  }
  const match = STRICT_LINE_ANCHOR_RE.exec(anchor);
  if (!match) {
    return onInvalid(
      `Invalid line anchor ${JSON.stringify(anchor)} (expected 'L<start>' or 'L<start>-L<end>' with 1-based positive integers)`,
    );
  }
  const startLine = Number(match[1]);
  if (!Number.isSafeInteger(startLine) || startLine < 1) {
    return onInvalid(`Invalid start line in anchor ${JSON.stringify(anchor)}`);
  }
  if (match[2] === undefined) {
    return { startLine };
  }
  const endLine = Number(match[2]);
  if (!Number.isSafeInteger(endLine) || endLine < startLine) {
    return onInvalid(
      `Invalid line range in anchor ${JSON.stringify(anchor)}: endLine (${endLine}) must be >= startLine (${startLine})`,
    );
  }
  return { startLine, endLine };
}

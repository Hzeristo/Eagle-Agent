export interface CliIntDecodeOptions {
  readonly max?: number;
  readonly min?: number;
}

export interface CliArgReader {
  allOptions(flag: `--${string}`): string[];
  flag(flag: `--${string}`): boolean;
  leadAndOptionalRestText(leadLabel: string): [string, string | undefined];
  leadAndRestText(leadLabel: string, restLabel: string): [string, string];
  noPositionals(): void;
  onePositional(label: string): string;
  optEnum<const T extends readonly string[]>(
    flag: `--${string}`,
    allowed: T,
  ): T[number] | undefined;
  optInt(
    flag: `--${string}`,
    options?: CliIntDecodeOptions,
  ): number | undefined;
  optionalRestText(): string | undefined;
  optString(flag: `--${string}`): string | undefined;
  reqString(flag: `--${string}`): string;
  restText(label: string): string;
  takeOption(flag: `--${string}`): string | undefined;
  twoPositionals(labelA: string, labelB: string): [string, string];
}

type ParsedArgEntry =
  | {
      consumed: boolean;
      readonly flag: string;
      readonly hasInlineValue: true;
      readonly inlineValue: string;
      readonly kind: "option";
    }
  | {
      consumed: boolean;
      readonly flag: string;
      readonly hasInlineValue: false;
      readonly kind: "option";
    }
  | {
      readonly afterDashDash: boolean;
      consumed: boolean;
      readonly kind: "positional";
      readonly value: string;
    };

class CliArgScope implements CliArgReader {
  readonly #entries: ParsedArgEntry[] = [];
  #sealed = false;

  constructor(rawArgv: readonly string[]) {
    let afterDashDash = false;
    for (const token of rawArgv) {
      if (!afterDashDash && token === "--") {
        afterDashDash = true;
        continue;
      }
      if (afterDashDash) {
        this.#entries.push({
          kind: "positional",
          value: token,
          afterDashDash: true,
          consumed: false,
        });
        continue;
      }
      if (token.startsWith("--") && token.length > 2) {
        const eqIdx = token.indexOf("=");
        if (eqIdx !== -1) {
          this.#entries.push({
            kind: "option",
            flag: token.slice(0, eqIdx),
            hasInlineValue: true,
            inlineValue: token.slice(eqIdx + 1),
            consumed: false,
          });
        } else {
          this.#entries.push({
            kind: "option",
            flag: token,
            hasInlineValue: false,
            consumed: false,
          });
        }
      } else {
        this.#entries.push({
          kind: "positional",
          value: token,
          afterDashDash: false,
          consumed: false,
        });
      }
    }
  }

  assertSealed(): void {
    if (!this.#sealed) {
      this.#assertZeroUnconsumedFlags();
      throw new Error(
        "CLI internal invariant violation: command exited without sealing positional arguments",
      );
    }
  }

  flag(name: `--${string}`): boolean {
    this.#assertNotSealed();
    const indices = this.#findOptionIndices(name);
    if (indices.length === 0) return false;
    if (indices.length > 1) {
      throw new Error(`Duplicate option '${name}'`);
    }
    const entry = this.#entries[indices[0]!]!;
    entry.consumed = true;
    if (entry.kind === "option" && entry.hasInlineValue) {
      if (entry.inlineValue === "true" || entry.inlineValue === "1") {
        return true;
      }
      if (entry.inlineValue === "false" || entry.inlineValue === "0") {
        return false;
      }
      throw new Error(
        `${name} must be a boolean flag (received '${entry.inlineValue}')`,
      );
    }
    return true;
  }

  takeOption(name: `--${string}`): string | undefined {
    this.#assertNotSealed();
    const indices = this.#findOptionIndices(name);
    if (indices.length === 0) return undefined;
    if (indices.length > 1) {
      throw new Error(`Duplicate option '${name}'`);
    }
    return this.#consumeValueAt(indices[0]!, name);
  }

  optString(name: `--${string}`): string | undefined {
    return this.takeOption(name);
  }

  reqString(name: `--${string}`): string {
    const val = this.takeOption(name);
    if (val === undefined || val.trim().length === 0) {
      throw new Error(`${name} is required`);
    }
    return val;
  }

  allOptions(name: `--${string}`): string[] {
    this.#assertNotSealed();
    const indices = this.#findOptionIndices(name);
    const values: string[] = [];
    for (const idx of indices) {
      values.push(this.#consumeValueAt(idx, name));
    }
    return values;
  }

  optInt(
    name: `--${string}`,
    options?: CliIntDecodeOptions,
  ): number | undefined {
    const raw = this.takeOption(name);
    if (raw === undefined) return undefined;
    const trimmed = raw.trim();
    const parsed =
      /^-?\d+$/.test(trimmed) ? Number(trimmed) : Number.NaN;
    if (!Number.isSafeInteger(parsed)) {
      throw new Error(
        `${name} must be ${this.#describeIntRange(options)}, received '${raw}'`,
      );
    }
    if (options?.min !== undefined && parsed < options.min) {
      throw new Error(
        `${name} must be ${this.#describeIntRange(options)}, received '${raw}'`,
      );
    }
    if (options?.max !== undefined && parsed > options.max) {
      throw new Error(
        `${name} must be ${this.#describeIntRange(options)}, received '${raw}'`,
      );
    }
    return parsed;
  }

  optEnum<const T extends readonly string[]>(
    name: `--${string}`,
    allowed: T,
  ): T[number] | undefined {
    const raw = this.takeOption(name);
    if (raw === undefined) return undefined;
    if (!allowed.includes(raw)) {
      throw new Error(`${name} must be one of: ${allowed.join(", ")}`);
    }
    return raw as T[number];
  }

  noPositionals(): void {
    const pos = this.#sealAndCollectPositionals();
    if (pos.length > 0) {
      throw new Error(`Unexpected positional argument '${pos[0]!}'`);
    }
  }

  onePositional(label: string): string {
    const pos = this.#sealAndCollectPositionals();
    const first = pos[0]?.trim() ?? "";
    if (!first) {
      throw new Error(`${label} is required`);
    }
    if (pos.length > 1) {
      throw new Error(`Unexpected extra argument '${pos[1]!}'`);
    }
    return first;
  }

  twoPositionals(labelA: string, labelB: string): [string, string] {
    const pos = this.#sealAndCollectPositionals();
    const first = pos[0]?.trim() ?? "";
    const second = pos[1]?.trim() ?? "";
    if (!first || !second) {
      throw new Error(`${labelA} and ${labelB} are required`);
    }
    if (pos.length > 2) {
      throw new Error(`Unexpected extra argument '${pos[2]!}'`);
    }
    return [first, second];
  }

  restText(label: string): string {
    const pos = this.#sealAndCollectPositionals();
    const joined = pos.join(" ").trim();
    if (!joined) {
      throw new Error(`${label} is required`);
    }
    return joined;
  }

  optionalRestText(): string | undefined {
    const pos = this.#sealAndCollectPositionals();
    const joined = pos.join(" ").trim();
    return joined.length > 0 ? joined : undefined;
  }

  leadAndRestText(leadLabel: string, restLabel: string): [string, string] {
    const pos = this.#sealAndCollectPositionals();
    const lead = pos[0]?.trim() ?? "";
    if (!lead) {
      throw new Error(`${leadLabel} is required`);
    }
    const rest = pos.slice(1).join(" ").trim();
    if (!rest) {
      throw new Error(`${restLabel} is required`);
    }
    return [lead, rest];
  }

  leadAndOptionalRestText(leadLabel: string): [string, string | undefined] {
    const pos = this.#sealAndCollectPositionals();
    const lead = pos[0]?.trim() ?? "";
    if (!lead) {
      throw new Error(`${leadLabel} is required`);
    }
    const rest = pos.slice(1).join(" ").trim();
    return [lead, rest.length > 0 ? rest : undefined];
  }

  #assertNotSealed(): void {
    if (this.#sealed) {
      throw new Error(
        "CLI internal error: cannot read options after positional arguments are sealed",
      );
    }
  }

  #findOptionIndices(flag: string): number[] {
    const out: number[] = [];
    for (let i = 0; i < this.#entries.length; i += 1) {
      const entry = this.#entries[i]!;
      if (!entry.consumed && entry.kind === "option" && entry.flag === flag) {
        out.push(i);
      }
    }
    return out;
  }

  #consumeValueAt(index: number, flag: string): string {
    const entry = this.#entries[index]!;
    if (entry.kind !== "option") {
      throw new Error(`${flag} requires a value`);
    }
    entry.consumed = true;
    if (entry.hasInlineValue) {
      if (entry.inlineValue.length === 0) {
        throw new Error(`${flag} requires a value`);
      }
      return entry.inlineValue;
    }
    const next = this.#entries[index + 1];
    if (
      !next ||
      next.consumed ||
      next.kind === "option" ||
      next.afterDashDash
    ) {
      throw new Error(`${flag} requires a value`);
    }
    next.consumed = true;
    return next.value;
  }

  #assertZeroUnconsumedFlags(): void {
    for (const entry of this.#entries) {
      if (entry.consumed) continue;
      if (entry.kind === "option") {
        throw new Error(`Unknown option '${entry.flag}'`);
      }
      if (
        !entry.afterDashDash &&
        entry.value.startsWith("-") &&
        entry.value.length > 1
      ) {
        throw new Error(`Unknown option '${entry.value}'`);
      }
    }
  }

  #sealAndCollectPositionals(): string[] {
    this.#assertNotSealed();
    this.#assertZeroUnconsumedFlags();
    this.#sealed = true;
    const positionals: string[] = [];
    for (const entry of this.#entries) {
      if (!entry.consumed && entry.kind === "positional") {
        entry.consumed = true;
        positionals.push(entry.value);
      }
    }
    return positionals;
  }

  #describeIntRange(options?: CliIntDecodeOptions): string {
    if (options?.min === 1 && options.max === undefined) {
      return "a positive integer";
    }
    if (options?.min === 0 && options.max === undefined) {
      return "a non-negative integer";
    }
    if (options?.min !== undefined && options?.max !== undefined) {
      return `an integer between ${options.min} and ${options.max}`;
    }
    return "a safe integer";
  }
}

/**
 * Self-sealing CLI argument scope (`Pillar 2.3`): hides raw `string[]` behind `CliArgReader`
 * and guarantees every terminal positional extractor verifies zero unconsumed flags before `--`.
 */
export function runWithCliArgs<T>(
  rawArgv: readonly string[],
  fn: (cli: CliArgReader) => T,
): T {
  const scope = new CliArgScope(rawArgv);
  const out = fn(scope);
  if (out instanceof Promise) {
    return out.then((resolved) => {
      scope.assertSealed();
      return resolved;
    }) as T;
  }
  scope.assertSealed();
  return out;
}

export function splitCliSubcommand(
  rawArgv: readonly string[],
  options: { readonly defaultSubcommand?: string; readonly groupName: string },
): { readonly rest: readonly string[]; readonly sub: string } {
  const first = rawArgv[0];
  if (first !== undefined && !first.startsWith("-")) {
    return { sub: first, rest: rawArgv.slice(1) };
  }
  if (options.defaultSubcommand !== undefined) {
    return { sub: options.defaultSubcommand, rest: rawArgv };
  }
  if (first !== undefined && first.startsWith("-") && first !== "--") {
    const eqIdx = first.indexOf("=");
    const flagName = eqIdx === -1 ? first : first.slice(0, eqIdx);
    throw new Error(`Unknown option '${flagName}'`);
  }
  throw new Error(`Missing ${options.groupName} subcommand`);
}

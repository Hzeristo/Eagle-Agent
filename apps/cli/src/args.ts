export function takeFlag(argv: string[], flag: string): boolean {
  const idx = argv.indexOf(flag);
  if (idx === -1) return false;
  argv.splice(idx, 1);
  return true;
}

export function takeOption(argv: string[], flag: string): string | undefined {
  const idx = argv.indexOf(flag);
  if (idx === -1) return undefined;
  const value = argv[idx + 1];
  if (value === undefined || value.startsWith("--")) {
    throw new Error(`${flag} requires a value`);
  }
  argv.splice(idx, 2);
  return value;
}

export function takeAllOptions(argv: string[], flag: string): string[] {
  const values: string[] = [];
  while (true) {
    const val = takeOption(argv, flag);
    if (val === undefined) break;
    values.push(val);
  }
  return values;
}

export function takeNonNegativeIntOption(
  argv: string[],
  flag: string,
): number | undefined {
  const raw = takeOption(argv, flag);
  if (raw === undefined) return undefined;
  const trimmed = raw.trim();
  const parsed = trimmed === "" ? Number.NaN : Number(trimmed);
  if (!Number.isSafeInteger(parsed) || parsed < 0) {
    throw new Error(`${flag} must be a non-negative integer, received '${raw}'`);
  }
  return parsed;
}

export function takePositiveIntOption(
  argv: string[],
  flag: string,
): number | undefined {
  const raw = takeOption(argv, flag);
  if (raw === undefined) return undefined;
  const trimmed = raw.trim();
  const parsed = trimmed === "" ? Number.NaN : Number(trimmed);
  if (!Number.isSafeInteger(parsed) || parsed < 1) {
    throw new Error(`${flag} must be a positive integer, received '${raw}'`);
  }
  return parsed;
}

export function takeEnumOption<const T extends readonly string[]>(
  argv: string[],
  flag: string,
  allowed: T,
): T[number] | undefined {
  const raw = takeOption(argv, flag);
  if (raw === undefined) return undefined;
  if (!allowed.includes(raw)) {
    throw new Error(`${flag} must be one of: ${allowed.join(", ")}`);
  }
  return raw as T[number];
}

export function requireText(parts: string[], label: string): string {
  const text = parts.join(" ").trim();
  if (!text) {
    throw new Error(`${label} is required`);
  }
  return text;
}

export function assertNoUnknownFlags(argv: readonly string[]): void {
  const unknown = argv.find((token) => token.startsWith("--"));
  if (unknown) {
    throw new Error(`Unknown option '${unknown}'`);
  }
}

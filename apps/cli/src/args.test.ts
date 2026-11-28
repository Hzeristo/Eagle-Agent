import { describe, expect, it } from "vitest";
import {
  assertNoUnknownFlags,
  takeEnumOption,
  takeNonNegativeIntOption,
  takePositiveIntOption,
} from "./args.js";

describe("CLI argument validators (`apps/cli/src/args.ts`)", () => {
  it("validates integer options strictly and rejects NaN, floats, and out-of-range values", () => {
    const valid = ["--offset", "0", "--limit", "25"];
    expect(takeNonNegativeIntOption(valid, "--offset")).toBe(0);
    expect(takePositiveIntOption(valid, "--limit")).toBe(25);
    expect(valid).toEqual([]);

    expect(() =>
      takePositiveIntOption(["--limit", "abc"], "--limit"),
    ).toThrow(/positive integer/);
    expect(() =>
      takePositiveIntOption(["--limit", "0"], "--limit"),
    ).toThrow(/positive integer/);
    expect(() =>
      takeNonNegativeIntOption(["--offset", "-1"], "--offset"),
    ).toThrow(/non-negative integer/);
    expect(() =>
      takePositiveIntOption(["--limit", "3.14"], "--limit"),
    ).toThrow(/positive integer/);
  });

  it("validates enum options and unknown flags at CLI entry", () => {
    const argv = ["--status", "staged"];
    expect(
      takeEnumOption(argv, "--status", ["pending", "staged", "consumed"] as const),
    ).toBe("staged");

    expect(() =>
      takeEnumOption(
        ["--status", "delivered"],
        "--status",
        ["pending", "staged", "consumed"] as const,
      ),
    ).toThrow(/must be one of: pending, staged, consumed/);

    expect(() => assertNoUnknownFlags(["--statu", "staged"])).toThrow(
      /Unknown option '--statu'/,
    );
  });
});

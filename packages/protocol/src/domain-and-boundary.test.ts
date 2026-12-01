import * as Optic from "effect/Optic";
import { describe, expect, it } from "vitest";
import {
  assertNever,
  assertSafeId,
  canonicalJsonStringify,
  coerceCancelledIfNonTerminal,
  ConsumerDetachedError,
  createSchemaDecoders,
  DOMAIN_ERROR_CATEGORIES,
  EntityRefError,
  exhaustiveTuple,
  FRAME_ROLLOVER_REASONS,
  InvalidSafeIdError,
  isCodedDomainError,
  isSafeId,
  isTerminalStatus,
  parseStrictLineAnchor,
  RunInterruptedError,
  TERMINAL_STATUSES,
  toErrorRecord,
  TOOL_CAPABILITY_SCOPES,
  TurnHistoryError,
} from "./index.js";

describe("Domain error taxonomy, SafeIdSchema, and boundary decoders", () => {
  it("carries CodedDomainError metadata across protocol error classes and proves tuple exhaustiveness", () => {
    type DemoUnion = "alpha" | "beta";
    const tuple = exhaustiveTuple<DemoUnion>()(["alpha", "beta"]);
    expect(tuple).toEqual(["alpha", "beta"]);
    expect(DOMAIN_ERROR_CATEGORIES).toHaveLength(9);
    expect(TOOL_CAPABILITY_SCOPES).toHaveLength(13);
    expect(FRAME_ROLLOVER_REASONS).toEqual(["idle", "ceiling", "manual"]);
    expect(TERMINAL_STATUSES).toEqual([
      "completed",
      "failed",
      "incomplete",
      "cancelled",
    ]);

    const entityErr = new EntityRefError("bad ref");
    const safeIdErr = new InvalidSafeIdError("../bad");
    const conflictErr = new TurnHistoryError("active");
    const lineageErr = new TurnHistoryError("cycle", "turn_lineage_cycle");
    const interruptedErr = new RunInterruptedError({ message: "disconnected" });
    const detachedErr = new ConsumerDetachedError();

    for (const [err, code, category] of [
      [entityErr, "invalid_entity_ref", "bad_request"],
      [safeIdErr, "invalid_id", "bad_request"],
      [conflictErr, "active_turn_conflict", "conflict"],
      [lineageErr, "turn_lineage_cycle", "bad_request"],
      [interruptedErr, "run_interrupted", "conflict"],
      [detachedErr, "consumer_detached", "conflict"],
    ] as const) {
      expect(isCodedDomainError(err)).toBe(true);
      expect(err.code).toBe(code);
      expect(err.domainCategory).toBe(category);
    }

    expect(isCodedDomainError(new Error("plain"))).toBe(false);
    expect(() => assertNever("boom" as never)).toThrow(/Unhandled/);

    expect(assertSafeId("thread_astra-1.v5")).toBe("thread_astra-1.v5");
    expect(isSafeId("thread_astra-1.v5")).toBe(true);
    for (const badId of [
      "",
      "-leading-dash",
      ".leading-dot",
      "../escape",
      "has/slash",
      "has space",
      "a".repeat(129),
    ]) {
      expect(isSafeId(badId)).toBe(false);
      expect(() => assertSafeId(badId)).toThrow(InvalidSafeIdError);
    }

    expect(isTerminalStatus("completed")).toBe(true);
    expect(isTerminalStatus("requires_action")).toBe(false);
    expect(coerceCancelledIfNonTerminal("requires_action")).toBe("cancelled");
    expect(coerceCancelledIfNonTerminal("incomplete")).toBe("incomplete");
  });

  it("enforces fail-closed Parse-Don't-Coerce semantics on createSchemaDecoders, parseStrictLineAnchor, and effect/Optic", () => {
    const d = createSchemaDecoders((msg) => {
      throw new EntityRefError(msg);
    });

    expect(d.reqString("", "s")).toBe("");
    expect(d.reqNonEmptyString("  hello  ", "s")).toBe("hello");
    expect(d.optString(undefined, "s")).toBeUndefined();
    expect(d.optNonEmptyString(undefined, "s")).toBeUndefined();
    expect(d.optBoolean(undefined, "b")).toBeUndefined();
    expect(d.optSafeInt(undefined, "n")).toBeUndefined();
    expect(d.optEnum(undefined, "e", ["a", "b"])).toBeUndefined();
    expect(d.optStringArray(undefined, "arr")).toBeUndefined();

    expect(d.reqBoolean(false, "b")).toBe(false);
    expect(d.reqSafeInt(0, "n", { min: 0, max: 10 })).toBe(0);
    expect(d.reqEnum("b", "e", ["a", "b"])).toBe("b");
    expect(d.optStringArray(["x", "y"], "arr", { maxItems: 2 })).toEqual([
      "x",
      "y",
    ]);

    expect(
      d.exclusiveMode({ patchSection: true, fullContent: false }),
    ).toBe("patchSection");
    expect(
      d.exclusiveMode(
        { patchSection: false, fullContent: false },
        { allowNone: true },
      ),
    ).toBeUndefined();

    const badCases: Array<() => unknown> = [
      () => d.optString(null, "s"),
      () => d.optNonEmptyString("   ", "s"),
      () => d.optNonEmptyString(null, "s"),
      () => d.optBoolean(null, "b"),
      () => d.reqBoolean("true", "b"),
      () => d.optSafeInt(null, "n"),
      () => d.reqSafeInt("3", "n"),
      () => d.reqSafeInt(Number.NaN, "n"),
      () => d.reqSafeInt(1.5, "n"),
      () => d.reqSafeInt(5, "n", { max: 4 }),
      () => d.reqSafeInt(-1, "n", { min: 0 }),
      () => d.optEnum(null, "e", ["a"]),
      () => d.reqEnum("c", "e", ["a", "b"]),
      () => d.optStringArray(null, "arr"),
      () => d.optStringArray(["ok", 123], "arr"),
      () => d.optStringArray(["a", "b", "c"], "arr", { maxItems: 2 }),
      () => d.exclusiveMode({ a: true, b: true }),
      () => d.exclusiveMode({ a: false, b: false }),
    ];
    for (const runBad of badCases) {
      expect(runBad).toThrow(EntityRefError);
    }

    expect(parseStrictLineAnchor("L1")).toEqual({ startLine: 1 });
    expect(parseStrictLineAnchor("L10-L25")).toEqual({
      startLine: 10,
      endLine: 25,
    });
    for (const badAnchor of [
      "",
      "L0",
      "L01",
      "L10-L5",
      "L10-25",
      "l10",
      "bad",
      "L1-L0",
    ]) {
      expect(() => parseStrictLineAnchor(badAnchor)).toThrow(EntityRefError);
    }

    type State = { readonly counts: Readonly<Record<string, { readonly n: number }>> };
    const astraN = Optic.id<State>().key("counts").at("astra").key("n");
    expect(astraN.modify((n) => n + 2)({ counts: { astra: { n: 3 } } })).toEqual({
      counts: { astra: { n: 5 } },
    });
    expect(astraN.modify((n) => n + 2)({ counts: {} })).toEqual({ counts: {} });
  });

  it("traverses nested error.cause chains by default and canonicalizes JSON deterministically", () => {
    const socketCause = Object.assign(new Error("connect ECONNREFUSED"), {
      code: "ECONNREFUSED",
      errno: -61,
      syscall: "connect",
    });
    const middle = new Error("fetch failed", { cause: socketCause });
    const outer = Object.assign(new Error("Request failed", { cause: middle }), {
      status: 502,
    });

    const record = toErrorRecord(outer);
    expect(record).toMatchObject({
      name: "Error",
      message: "Request failed",
      status: 502,
      cause: {
        message: "fetch failed",
        cause: {
          message: "connect ECONNREFUSED",
          code: "ECONNREFUSED",
          errno: -61,
          syscall: "connect",
        },
      },
    });

    expect(
      canonicalJsonStringify({ b: 2, a: { y: true, x: 1, z: undefined } }),
    ).toBe('{"a":{"x":1,"y":true},"b":2}');
  });
});

import * as Arbitrary from "effect/Arbitrary";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import { describe, expect, it } from "vitest";
import { mergeBoardThreeWay } from "./board-merge.js";

async function assertProperty<A>(
  arb: Arbitrary.Arbitrary<A>,
  predicate: (value: A) => boolean,
  runs = 80,
): Promise<void> {
  const result = await Effect.runPromise(
    Arbitrary.checkEffect(arb, predicate, { runs, seed: 20260507 }),
  );
  const failure = Arbitrary.formatCheckFailure(result);
  expect(failure, failure).toBeUndefined();
}

const lineArb = Arbitrary.schema(
  Schema.Literals([
    "Alpha milestone",
    "Beta review note",
    "Gamma verification",
    "Delta follow-up",
    "中文要点记录",
  ]),
);

function buildBoard(secA: string, secB: string, secC?: string): string {
  const parts = [
    "# Working Board",
    "",
    "## Alpha",
    secA,
    "",
    "## Beta",
    secB,
  ];
  if (secC !== undefined) {
    parts.push("", "## Gamma", secC);
  }
  return `${parts.join("\n")}\n`;
}

describe("BOARD.md 3-Way Section Merge — effect/Arbitrary Algebraic Laws", () => {
  it("satisfies left/right identity, disjoint-section commutativity, and identical-edit idempotency", async () => {
    const arb = Arbitrary.all({
      baseA: lineArb,
      baseB: lineArb,
      editA: lineArb,
      editB: lineArb,
      extraC: lineArb,
    });

    await assertProperty(
      arb,
      ({ baseA, baseB, editA, editB, extraC }) => {
        const base = buildBoard(baseA, baseB);
        const editAlphaOnly = buildBoard(`${editA} (A-updated)`, baseB);
        const editBetaOnly = buildBoard(baseA, `${editB} (B-updated)`, extraC);

        // 1. Identity: merge(base, base, candidate) === candidate
        const rightId = mergeBoardThreeWay(base, base, editAlphaOnly);
        if (!rightId.ok || !rightId.content.includes(`${editA} (A-updated)`)) {
          return false;
        }

        // 2. Identity: merge(base, head, base) === head
        const leftId = mergeBoardThreeWay(base, editBetaOnly, base);
        if (!leftId.ok || !leftId.content.includes(`${editB} (B-updated)`)) {
          return false;
        }

        // 3. Disjoint-section commutativity: editing Alpha vs Beta merges conflict-free in both orders!
        const m1 = mergeBoardThreeWay(base, editAlphaOnly, editBetaOnly);
        const m2 = mergeBoardThreeWay(base, editBetaOnly, editAlphaOnly);
        if (!m1.ok || !m2.ok) return false;
        if (
          !m1.content.includes(`${editA} (A-updated)`) ||
          !m1.content.includes(`${editB} (B-updated)`) ||
          !m1.content.includes(extraC)
        ) {
          return false;
        }
        if (
          !m2.content.includes(`${editA} (A-updated)`) ||
          !m2.content.includes(`${editB} (B-updated)`) ||
          !m2.content.includes(extraC)
        ) {
          return false;
        }

        // 4. Convergent idempotency: identical edits on both sides merge cleanly with 0 conflicts
        const same = mergeBoardThreeWay(base, editAlphaOnly, editAlphaOnly);
        return same.ok && same.content.includes(`${editA} (A-updated)`);
      },
      80,
    );
  });
});

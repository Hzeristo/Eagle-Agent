---
name: step-audit
description: >-
  Mandatory manual step-by-step architecture blueprint and dual Gemini 4 Neon (flash)
  zero-context blind-audit workflow for code changes in this repository. Activate before
  coding any structural step (to present contract Mermaid + full architectural explanation)
  and after coding (to extract AST-truth Mermaid and run the dual Neon blind audit via
  run_workflow before handing back to the user). Also triggered by /step-audit.
---

# Step-by-Step Architecture Blueprint & Dual Neon Blind Audit

This skill governs manual, slice-free incremental engineering in `/Users/hzer/chatter`. Never batch multiple steps together, and never substitute diagrams for thorough engineering explanations.

## Phase 1 — Pre-Step Blueprint & Rationale (Before Coding Structural Changes)

Before editing production `.ts` files on a new structural step:

1. **Contract Mermaid Diagram**: Draw a `classDiagram` or `flowchart` showing every module/Facet touched, the **exact methods** exposed on each Facet/interface, who holds references to whom, and which `#private` stores lie behind the boundary. Pure state-algebra ADTs and reducers must be 100% pure data (zero embedded `.apply(...)` closures or formatting callbacks).
2. **Full Architectural Explanation**: Accompany the diagram with clear prose explaining:
   - What Parnas design secret each module hides and why the boundary is cut there;
   - How all 6 entity lifecycle phases (`Mint -> Hydrate/Reconcile -> Mutate+Publish -> Suspend/Resume -> Inspect -> Retire`) and cross-medium write ordering (`Persist -> SubscriptionRef -> PubSub`) hold;
   - Which shrink-only baseline items in `packages/protocol/src/architecture-dag.test.ts` this step will eliminate.
3. **Obsolete Test & Shim Purge Manifest**: On any destructive refactor or contract cutover, enumerate every obsolete test file/case, superseded fixture, dual-track field, and compatibility shim to be deleted.
4. Wait for user alignment if any boundary or trade-off is non-obvious.

## Phase 2 — Closed-World Implementation & Deterministic Gates

1. **Delete Obsolete Tests First**: On destructive refactors, **physically delete or gut obsolete test cases and legacy fixtures first** before touching production `.ts` files—never add fallback overloads, default parameters, dead hooks, or duplicate wire/snapshot fields to keep old tests passing.
2. Implement **only** the scoped step (atomic closed-world cutover, `T | null` over `?:` on internal cursor/authority contracts and function parameters, zero `_param` swallowing, narrow Object-Capability Facets, 100% pure-data state-algebra transitions).
3. Remove every resolved entry from the shrink-only baselines in `packages/protocol/src/architecture-dag.test.ts`.
4. Write paired tests against the **new** contract only: happy path + **negative cross-boundary rejection** (e.g. cross-thread/sibling escalation) + **cross-phase survival** (`Running` / `Suspended -> Resume` / `Archived` / `Live === Inspect`).
5. Run `pnpm run typecheck && pnpm test` and confirm `13/13` AST Gates pass.

## Phase 3 — AST-Truth Mermaid & Dual Gemini 4 Neon (`model="flash"`) Blind Audit

Before presenting completed code to the user, run both verification tools:

1. **Mechanical AST Surface Extraction** (prevents hallucinated post-code diagrams):
   ```bash
   node .agents/plugins/step-audit/skills/step-audit/scripts/extract_surface_mermaid.mjs <modified-prod-ts-files...>
   ```
2. **Dual Zero-Context Gemini 4 Neon Blind Audit** via the `run_workflow` tool:
   - Call `run_workflow` with:
     - `ScriptPath`: `"/Users/hzer/chatter/.agents/plugins/step-audit/skills/step-audit/scripts/blind_audit.py"`
     - `Description`: `"Dual Gemini 4 Neon blind audit (test oracle + implementation inquisitor)"`
     - `Args`:
       ```json
       {
         "step_title": "<Step name>",
         "requirements": "<Verbatim requirement bullets from capability-checklist.md / remediation plan — DO NOT include your implementation rationale>",
         "base_ref": "HEAD",
         "paths": ["<explicit list of modified/added production and test files for this step>"]
       }
       ```
   - `blind_audit.py` physically isolates **Neon Agent #1 (`Test Oracle Adversary`, `model="flash"`)** so it receives **only** `requirements` + `.test.ts` diffs (zero implementation `.ts` paths or code), while **Neon Agent #2 (`Implementation Inquisitor`, `model="flash"`)** audits SQL/capability predicates, `Match.tagsExhaustive` cold branches, `Persist -> SubscriptionRef -> PubSub` crash windows, and prompt-cache mutability under strict JSON Schema enforcement.
   - *(Fallback for tiny 1-file tweaks)*: You may invoke `invoke_subagent(TypeName: "blind-inquisitor", Model: "flash", ...)` directly when `run_workflow` fan-out is unnecessary.

3. **Pre-Handback Fix Loop**:
   - If either Neon agent returns `verdict: "BLOCK"`, fix every valid defect, add the missing regression test, re-run `pnpm run typecheck && pnpm test`, and re-run `blind_audit.py` **before** handing back.

## Phase 4 — User Handback & Stop Point

Present a complete, transparent handback and **stop** (never start the next step automatically):

1. **Engineering Explanation**: Clear prose detailing the landed design, key invariants, atomicity ordering, and any subtle edge cases or trade-offs.
2. **AST-Verified Mermaid Topology**: The actual landed module/Facet structure verified against `extract_surface_mermaid.mjs`.
3. **Neon Blind Audit Summary**: Present the structured audit findings from both Gemini 4 Neon agents (explicitly noting any `BLOCK`/`WARN` caught and fixed during Phase 3, or surfacing any genuine product trade-off for user arbitration).

import json
import os
import subprocess

step_title = args.get("step_title", "Unnamed Step") if isinstance(args, dict) else "Unnamed Step"
requirements = args.get("requirements", "") if isinstance(args, dict) else ""
base_ref = args.get("base_ref", "HEAD") if isinstance(args, dict) else "HEAD"
explicit_paths = args.get("paths", []) if isinstance(args, dict) else []


def run_git(cmd_args):
    res = subprocess.run(
        ["git"] + cmd_args,
        capture_output=True,
        text=True,
        check=False,
    )
    return res.stdout


def discover_changed_ts_files():
    if explicit_paths:
        return [p for p in explicit_paths if p.endswith(".ts") and os.path.exists(p)]
    tracked = run_git(["diff", "--name-only", base_ref, "--", "packages", "apps"]).splitlines()
    untracked = run_git(["ls-files", "--others", "--exclude-standard", "--", "packages", "apps"]).splitlines()
    seen = []
    for p in tracked + untracked:
        p = p.strip()
        if p and p.endswith(".ts") and os.path.exists(p) and p not in seen:
            seen.append(p)
    return seen


def diff_for_file(rel_path):
    tracked_check = subprocess.run(
        ["git", "ls-files", "--error-unmatch", rel_path],
        capture_output=True,
        text=True,
        check=False,
    )
    if tracked_check.returncode == 0:
        d = run_git(["diff", "-U5", base_ref, "--", rel_path])
        if d.strip():
            return d
    with open(rel_path, "r", encoding="utf-8") as fh:
        lines = fh.read().splitlines()
    body = "\n".join(f"+{line}" for line in lines)
    return f"--- /dev/null\n+++ b/{rel_path}\n@@ -0,0 +1,{len(lines)} @@\n{body}\n"


changed_files = discover_changed_ts_files()
test_files = [f for f in changed_files if f.endswith(".test.ts") or "/test/" in f]
impl_files = [f for f in changed_files if f not in test_files]

MAX_DIFF_CHARS = 90_000


def bundle_diffs(files):
    chunks = []
    total = 0
    for f in files:
        d = diff_for_file(f)
        if not d.strip():
            continue
        if total + len(d) > MAX_DIFF_CHARS:
            remain = max(0, MAX_DIFF_CHARS - total)
            chunks.append(d[:remain] + f"\n... [TRUNCATED {f}; use read_file if full file needed] ...\n")
            break
        chunks.append(d)
        total += len(d)
    return "\n".join(chunks)


test_diff = bundle_diffs(test_files)
impl_diff = bundle_diffs(impl_files)

log(f"[{step_title}] Discovered {len(impl_files)} prod file(s) and {len(test_files)} test file(s).")

TEST_AUDIT_SCHEMA = {
    "type": "object",
    "required": [
        "verdict",
        "cheating_vectors",
        "missing_adversarial_or_phase_cases",
        "improper_mocks",
        "tautological_assertions",
    ],
    "properties": {
        "verdict": {"type": "string", "enum": ["PASS", "WARN", "BLOCK"]},
        "cheating_vectors": {
            "type": "array",
            "items": {"type": "string"},
            "description": "Concrete ways a buggy/lazy implementation could still pass every assertion in these tests.",
        },
        "missing_adversarial_or_phase_cases": {
            "type": "array",
            "items": {"type": "string"},
            "description": "Missing negative cross-thread/unauthorized rejection tests or Suspend->Resume / Running / Archived / Live===Inspect tests.",
        },
        "improper_mocks": {
            "type": "array",
            "items": {"type": "string"},
            "description": "Internal domain/storage modules mocked instead of outer network/clock boundaries.",
        },
        "tautological_assertions": {
            "type": "array",
            "items": {"type": "string"},
            "description": "Assertions that lock in degraded behavior or check only {ok: true} without verifying state invariants.",
        },
    },
}

IMPL_AUDIT_SCHEMA = {
    "type": "object",
    "required": [
        "verdict",
        "predicate_table",
        "cold_branch_table",
        "atomicity_table",
        "prompt_and_wire_table",
        "blocking_defects",
    ],
    "properties": {
        "verdict": {"type": "string", "enum": ["PASS", "WARN", "BLOCK"]},
        "predicate_table": {
            "type": "array",
            "items": {
                "type": "object",
                "required": [
                    "location",
                    "predicate",
                    "edge_matrix_outcome",
                    "status",
                ],
                "properties": {
                    "location": {"type": "string"},
                    "predicate": {"type": "string"},
                    "edge_matrix_outcome": {
                        "type": "string",
                        "description": "Exact outcome under (1) root thread, (2) foreign/sibling child, (3) archived thread, (4) user-locked title.",
                    },
                    "status": {"type": "string", "enum": ["OK", "WEAK", "MISSING"]},
                },
            },
        },
        "cold_branch_table": {
            "type": "array",
            "items": {
                "type": "object",
                "required": ["location", "branch", "behavior", "status"],
                "properties": {
                    "location": {"type": "string"},
                    "branch": {"type": "string"},
                    "behavior": {"type": "string"},
                    "status": {"type": "string", "enum": ["OK", "VACUOUS_OR_BUGGY"]},
                },
            },
        },
        "atomicity_table": {
            "type": "array",
            "items": {
                "type": "object",
                "required": ["location", "sequence", "crash_window_risk", "status"],
                "properties": {
                    "location": {"type": "string"},
                    "sequence": {
                        "type": "string",
                        "description": "Line-ordered steps across SQLite / .jsonl / SubscriptionRef / PubSub.",
                    },
                    "crash_window_risk": {"type": "string"},
                    "status": {"type": "string", "enum": ["OK", "OUT_OF_ORDER_OR_DIVERGENCE"]},
                },
            },
        },
        "prompt_and_wire_table": {
            "type": "array",
            "items": {
                "type": "object",
                "required": ["location", "item", "classification", "status"],
                "properties": {
                    "location": {"type": "string"},
                    "item": {"type": "string"},
                    "classification": {
                        "type": "string",
                        "description": "INVARIANT_IN_FRAME vs MUTATES_PER_TURN, or aux-model reasoning/token cap.",
                    },
                    "status": {"type": "string", "enum": ["OK", "CACHE_BUST_OR_WIRE_HAZARD"]},
                },
            },
        },
        "blocking_defects": {
            "type": "array",
            "items": {
                "type": "object",
                "required": ["location", "category", "explanation"],
                "properties": {
                    "location": {"type": "string"},
                    "category": {"type": "string"},
                    "explanation": {"type": "string"},
                },
            },
        },
    },
}

test_prompt = f"""You are Gemini 4 Neon Blind Auditor #1 (Test Oracle Adversary).
CRITICAL BLIND-REVIEW CONSTRAINT: Do NOT read any non-test implementation `.ts` files! Judge strictly from the raw requirements and the `.test.ts` diff below (you may only call `read_file` on `{test_files}` if surrounding test lines are needed).

## Step Title
{step_title}

## Raw Requirements (Unfiltered)
{requirements}

## Modified Test Files (`{test_files}`)
```diff
{test_diff if test_diff.strip() else "(NO TEST FILES MODIFIED IN THIS STEP!)"}
```

Audit ruthlessly:
1. If NO test files were modified for a behavioral requirement, verdict MUST be "BLOCK".
2. Identify concrete `cheating_vectors` (how a half-baked or cross-thread-insecure implementation could pass all these tests).
3. Identify `missing_adversarial_or_phase_cases` (cross-parent/root escalation, Suspend->Resume survival, Running/Archived transitions, Live===Inspect parity).
4. Identify `improper_mocks` (mocking internal stores/engines instead of network/clock boundaries) and `tautological_assertions` — INCLUDING any obsolete test cases, legacy fixtures, optional-argument omissions, or dual-field assertions retained from a superseded contract that force production code to keep backwards-compatibility shims!
Verdict calibration:
- Set `verdict` to "BLOCK" when behavioral/domain test coverage misses required negative rejection cases, cross-phase survival cases, uses improper internal mocks, has tautological assertions, or retains obsolete legacy-contract tests/fixtures instead of deleting them first.
- Set `verdict` to "WARN" (not "BLOCK") if the only remaining `cheating_vectors` are multi-hop syntactic obfuscations against a static AST linter test where direct idiomatic patterns are already tested."""

impl_prompt = f"""You are Gemini 4 Neon Blind Auditor #2 (Implementation Inquisitor).
Operate with zero deference to the author. Use `read_file` on any of `{impl_files}` (and direct upstream interfaces in `/Users/hzer/chatter/packages/` or `/Users/hzer/chatter/apps/`) whenever surrounding context is needed to verify callers, types, or SQL schemas. Never guess unseen lines.

## Step Title
{step_title}

## Raw Requirements
{requirements}

## Modified Production Files (`{impl_files}`)
```diff
{impl_diff if impl_diff.strip() else "(NO PRODUCTION TS FILES MODIFIED)"}
```

Fill out ALL 4 structured tables completely (citing exact `file:line`):
1. `predicate_table`: Every SQL `WHERE` clause and capability/ownership guard in the diff; verify exact behavior for (a) root thread, (b) foreign/sibling subagent, (c) archived thread, (d) user-locked state.
2. `cold_branch_table`: Every `Match.tagsExhaustive` or non-happy state branch (`Running`, `Suspended`, `Interrupted`, `Archived`, `Resume`) touched; flag vacuous no-ops, dropped fields, OR closures/callbacks embedded inside pure state-algebra ADTs.
3. `atomicity_table`: Every write method touching >1 medium (`SQLite`, `.jsonl`, `SubscriptionRef`, `PubSub`); verify strict `Persist -> SubscriptionRef -> PubSub` order and fiber-interruption safety.
4. `prompt_and_wire_table`: Every prompt template variable (`INVARIANT_IN_FRAME` vs `MUTATES_PER_TURN` in `frozenInstructions`), provider request cap (`thinkingLevel` / `reasoningEffort` / `maxOutputTokens`), AND scorched-earth hygiene (flag as `CACHE_BUST_OR_WIRE_HAZARD` any backwards-compatibility shim, dual legacy method/field, optional cursor `?:` masking, or dead hook kept only to placate old tests).
Set `verdict` to "BLOCK" and populate `blocking_defects` if ANY table row is not "OK" or if any requirement or closed-world cutover invariant is violated."""

phase("Dual Gemini 4 Neon Blind Audit")

tasks = []
if test_files or impl_files:
    results = await parallel(
        ["test_oracle", "impl_inquisitor"],
        lambda kind: (
            agent(
                test_prompt,
                schema=TEST_AUDIT_SCHEMA,
                role="Neon #1: Test Oracle Adversary",
                type_name="research",
                model="flash",
            )
            if kind == "test_oracle"
            else agent(
                impl_prompt,
                schema=IMPL_AUDIT_SCHEMA,
                role="Neon #2: Implementation Inquisitor",
                type_name="research",
                model="flash",
            )
        ),
    )
    test_report, impl_report = results[0], results[1]
else:
    test_report = {
        "verdict": "WARN",
        "cheating_vectors": [],
        "missing_adversarial_or_phase_cases": ["No .ts files changed against base_ref"],
        "improper_mocks": [],
        "tautological_assertions": [],
    }
    impl_report = {
        "verdict": "WARN",
        "predicate_table": [],
        "cold_branch_table": [],
        "atomicity_table": [],
        "prompt_and_wire_table": [],
        "blocking_defects": [],
    }

overall = (
    "BLOCK"
    if "BLOCK" in (test_report["verdict"], impl_report["verdict"])
    else ("WARN" if "WARN" in (test_report["verdict"], impl_report["verdict"]) else "PASS")
)
log(
    f"Overall Verdict: {overall} "
    f"(Test Oracle={test_report['verdict']}, Impl Inquisitor={impl_report['verdict']})"
)

print(
    json.dumps(
        {
            "step_title": step_title,
            "overall_verdict": overall,
            "changed_impl_files": impl_files,
            "changed_test_files": test_files,
            "neon_test_oracle": test_report,
            "neon_impl_inquisitor": impl_report,
        },
        ensure_ascii=False,
        indent=2,
    )
)

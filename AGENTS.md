# Repository guidance

## Environment

- macOS, Linux, and Windows are first-class targets. Use Bash/zsh on macOS and Linux, and PowerShell 7 (`pwsh`) on Windows for shell operations and platform-specific examples. macOS and Linux must not require PowerShell.
- Keep package scripts portable across platforms. Use Node.js APIs for file operations instead of shell-specific commands or paths.
- Use Node.js 24 and pnpm unless an architecture decision explicitly changes them.
- Never commit API keys, OAuth tokens, cookies, response payloads containing secrets, or local runtime journals.

## Product boundary

This repository is evolving from a thin reading runtime into a local-first, desktop **resident multi-bot personal agent** built directly on native OpenAI Responses and Gemini Interactions backends (see `docs/daemon-architecture-design.md` and `docs/agent-memory-design.md`). It is **not** a coding agent.

The core must not automatically:

- inspect the host working directory, Git repository, or `AGENTS.md` files;
- expose host shell, arbitrary host filesystem, code-patch, test-runner, browser-control, or OS computer-use tools;
- create coding worktrees, commits, or pull requests;
- inject bloated hidden system prompts, `SOUL.md` persona masks that flatten heterogeneous frontier base models, or third-party provider-independent agent frameworks.

Concise, versioned, visible, user-editable LLM-facing prompts (`prompts/personal-agent.md` for task-agnostic resident bots and `prompts/worker-executor.md` for non-personalized task workers, replacing `prompts/literature-reader.md` whose reading craft migrates into seed topic memory `memory/topics/reading-craft.md`) and focused tool descriptions are first-class defaults.

All tools remain strictly sandboxed behind modular, run-scoped, capability-governed `LocalToolHost` / `ToolPack` ports (`ToolCapabilityScope` + `mutability` parallel batching + self-describing `ProtocolToolSpec`) inside `<MAS_CHAT_DATA_DIR>`:
- Public/managed text reading (`@mas-chat/web-tools`, zero provider-SDK dependencies): SSRF-checked public HTTP(S) webpage reading & multi-URL search (`read_web`, pure W3C HTML/text) and Baka-Tsuki MediaWiki reading (`baka_tsuki`), backed by a zero-RAM `SnapshotStore`.
- Sandboxed personal memory & system working board (`@mas-chat/memory`, zero provider-SDK dependencies): 4-layer Markdown personal memory (`memory/MEMORY.md` ≤ 200 lines, `user.md`, `topics/*.md` including `kind: "rubric"` methodological rubrics, append-only live `inbox/*.md` + manual `Dream` consolidation consuming `friction_events`) and the slot-free global working board (`board/BOARD.md` ≤ 120 lines with deterministic section-level 3-way merge + kernel-supplied `<live_state>`).
- Non-personalized background task execution, `Inline & Spill` chain-of-recall & extensible tool slots (`worker` + `recall` in `@mas-chat/daemon-core`, plus near-memory compute & read-only PTC in `@mas-chat/sandbox-compute` [Slice 6] under `sandbox_artifact` / `artifact:`, and reserved `ToolCapabilityScope` / `EntityRef` slots for allowlisted read-only `vault:`, read-only `academic_api`, `state_kg`, and `skill_bank`): resident bots (capped at lightweight foreground `maxToolRounds = 6`) or the user may dispatch/steer/cancel isolated, single-depth (`depth = 1`), non-personalized background `Worker` jobs (`maxToolRounds = 24`, `JobBrief` + capability-scoped `recall` over `refs ∪ rubricRefs` + run-minted `doc:`/`artifact:` provenance + M:N scope subscriptions for fast-path pass-through + hard round/token/daily-spend circuit breakers) that deliver `Inline & Spill` structured `Deliverable`s (or `blocked` escalations) without mutating committed turn prefixes.
- Near-memory compute & read-only Programmatic Tool Calling boundary (`sandbox_artifact`, see `docs/daemon-architecture-design.md` §4.4 and `docs/technical-route.md`): distinguish repo-mutating SWE coding agents (forbidden) from sandboxed single-file compute-to-data execution (sanctioned). Any local compute runner (`python3 -I -B` with PEP 578 `sys.addaudithook` + OS network/fs jail, or Node.js `worker_threads` isolate) must run with sanitized empty `env`, zero direct network/socket/subprocess access, filesystem access jailed strictly to `<MAS_CHAT_DATA_DIR>/sandbox/<runId>/` (writing durable outputs only to `<MAS_CHAT_DATA_DIR>/artifacts/<ownerId>/` as `artifact:` `EntityRef`s), and a CQS-pure `PtcHostBridge` that exposes **only `mutability === "read_only"` tools** through `LocalToolHost` under explicit call/timeout budgets and `stepController` preemption. Never persist machine-specific absolute host paths in journals/SQLite; never expose LLM-callable bot-to-bot `peer` DM tools (preventing framing bias and mutual sycophancy); any new tool pack outside these locked scopes requires an architecture decision, and general host shell (`bash`/`zsh`/`pwsh`), package installers (`pip`/`npm`), or arbitrary host filesystem tools remain forbidden.

## Architecture rules

- Use the official `openai` and `@google/genai` JavaScript SDKs directly. Do not introduce agent frameworks without an explicit decision record.
- Keep both runtime packages independent of any CLI, web, desktop, React, Ink, or terminal-rendering library, and independent of each other's provider implementation. Shared application, storage, and configuration code must not import provider SDK types.
- OpenAI and Gemini configuration are peers: load both profiles once under `providers`, use `OPENAI_*` and `GEMINI_*` names, and never select a provider implicitly. Missing credentials are checked only for the provider actually used.
- Each native runtime owns its SDK client, transport, controller, and typed settings behind its factory. `backends` only selects factories from a readonly configuration snapshot; it must not construct SDK clients or reread configuration. Shared run options must not carry arbitrary vendor parameter bags.
- Bind each bot epoch or worker run to its provider, API, and model. Default configuration changes only affect newly opened epochs/runs; native histories never cross providers implicitly (cross-provider continuity goes strictly through human-readable `board/BOARD.md` and `memory/`).
- Use canonical append-only `turns.jsonl` (one `turn.committed` line per sealed turn with slot-indexed cumulative `TokenUsage`, zero raw SSE delta spam) and ephemeral milestone-flushed `inflight.json` (unlinked once sealed), backed by `node:sqlite` (WAL + `busy_timeout = 5000` + FTS5 `trigram`) in `.chat-runtime-v2` (transitioning from schema v3 single-session `index.sqlite` to schema v4 single-writer daemon `state.sqlite` with explicit migration; never silently rewrite unmarked directories). Keep idle epochs, runs, and `SnapshotStore` at zero permanent V8 heap residency. Preserve unrelated local data.
- Preserve Responses API structure. Do not flatten reasoning summaries, assistant phases, tool calls, annotations, usage, or terminal statuses into one text string.
- Every Response request must use `store: false` (with deterministic per-session `prompt_cache_key`). Do not use `previous_response_id` or Conversations as the source of cross-turn state; assemble cross-turn history strictly from locally persisted `turns.jsonl` records (applying monotonic cross-turn trajectory folding when `MAS_CHAT_FOLD_TRIGGER_CHARS` is reached while keeping `user` and `final_answer` items verbatim).
- Preserve every completed `response.output` item in `turns.jsonl`, including encrypted reasoning content and assistant phase values, before allowing the next turn.
- For OpenAI, prefer background streaming. Foreground fallback is allowed only after an explicit HTTP 400 unsupported-`background` error and only when the global policy enables it; never fallback for authentication, rate-limit, model, or network failures.
- New Gemini turns use background Interactions streaming with `store:true` and no `previous_interaction_id`. Local journals remain the source of cross-turn history. Persist complete native steps (including thought/tool signatures) in `turns.jsonl`; replay hot turns unchanged and strip intermediate `thought` + tool call/result steps cleanly on folded cold turns while keeping `model_output` prose untouched. Existing foreground records remain readable.
- A local-tool turn may span multiple Interactions. Persist tool results before continuation, scope provider IDs/cursors to each interaction, and keep one monotonically increasing local event index across the user turn. Because continuations replay complete local history without `previous_interaction_id`, a continuation `create` that fails transiently (network/socket/timeout/5xx) before receiving a task ID may retry with bounded backoff on a fresh connection; if it still fails (or loses its process owner before receiving a task ID), fail the turn cleanly rather than wedging the session in an unrecoverable stop-only state.
- Persist Gemini task IDs and opaque event cursors before publication. Once a task ID has been received, recover interrupted background reads using that same task (`retrieve` / cursor `resume`) rather than repeating `create`, and keep attachable/cancellable ownership until remote status resolves. Confirm background cancellation using the server endpoint; local abort alone does not confirm remote cancellation.
- Never log or expose API keys, tokens, cookies, or raw credential-bearing payloads in diagnostics, but do traverse nested `error.cause` chains for transport/socket codes and structured parameter field violations so local connection, proxy, timeout, and schema errors remain actionable.
- Journal the actual execution mode. Foreground runs are not attachable after disconnect and cannot use the server-side cancel endpoint; do not represent them as durable background runs.
- Accumulate streaming deltas in memory without per-delta disk `fsync`s; flush `inflight.json` at recovery milestones (`beginTurn`, initial provider `responseId` acquisition, durable `tool.result`, `beginInteraction`, and stream disconnect/interruption), and seal completed native output to `turns.jsonl` before publishing terminal completion.
- Keep provider cursors separate from local event indices. Gemini event IDs are opaque strings; never treat them as OpenAI sequence numbers.
- Treat `sequence_number` as a non-negative monotonic recovery cursor; provider event numbers may be sparse, so a gap is not by itself a protocol error. Ignore duplicate or replayed events idempotently.
- Event replay must be idempotent. Duplicate events after reconnect must not duplicate visible text or tool state.
- Keep LLM-facing prompts (`prompts/personal-agent.md` and `prompts/worker-executor.md`) concise (a few hundred words), versioned, visible, and user-editable, and freeze assembled top-level `instructions` across all turns of a single epoch so prefix caches never invalidate at token 0 (deliver mid-epoch `BOARD.md` changes via `<board_delta>` on the input tail).
- Expose `TurnExecution` (`inspectState`, `steer`, `interrupt`: `coalesce | preempt_step | abort_turn`) backed by an explicit, pure `TurnStateMachine` and split `stepController` / `turnController` as first-class runtime infrastructure across both native runtimes (`cancelOrphaned` is reserved for post-crash orphan cleanup). Preserve mid-turn `<steer_update>` user items as first-class `SteerTurnPart` anchors during `180k` cold-turn folding so mid-turn course corrections never drop from folded history.
- Treat `response.completed`, `response.failed`, `response.incomplete`, and `response.cancelled` as distinct terminal outcomes.

- Validate untrusted data at entry points (environment, HTTP/CLI, provider streams, and persisted journals). Internal typed modules trust each other's results; avoid rechecking bindings, inference settings, and already-reduced events in multiple layers.
- Enforce at most one validation pass for each of these paths: configuration injection into a backend, a persisted session entering a client request, and a client result entering the journal. Reuse the loaded configuration and session snapshots; do not reread journals or rerun stream validators during projection or persistence. Keep lock-protected turn ownership checks, which govern concurrent writes rather than data shape.

## Verification

- Unit-test the event reducer with recorded synthetic SSE fixtures.
- Test disconnect and resume from multiple sequence numbers, including duplicate delivery.
- Test cancellation, incomplete responses, tool failures, and a stream ending without a terminal event.
- Live API tests must be opt-in and skipped unless the required environment variable is present.
- Do not claim 30-minute durability until a timed live run has survived a forced client disconnect and resumed without missing or duplicated visible events.

## Engineering & slice discipline

- Enforce a strict one-way package dependency DAG: `Layer 0 (@mas-chat/protocol, @mas-chat/config)` -> `Layer 1 (@mas-chat/web-tools, @mas-chat/memory, @mas-chat/storage, @mas-chat/sandbox-compute)` -> `Layer 2 (@mas-chat/runtime-openai, @mas-chat/runtime-gemini)` -> `Layer 3 (@mas-chat/backends)` -> `Layer 4 (@mas-chat/daemon-core)` -> `Layer 5 (apps/*)`.
- Keep `@mas-chat/protocol` pure, stateless, and side-effect-free: never introduce module-level mutable registries, and never hardcode concrete tool names or business heuristics in Layer 0 abstractions (unregistered or untyped tool definitions must conservatively default to serial `"state_mutating"` execution).
- Settle concurrency primitives via single-exit RAII boundaries: any async driver owning Promise waiter queues (`coalesce` / `preempt_step` / `abort_turn`), split `AbortController`s, or backpressure channels must advance to `TERMINAL` and deterministically resolve or reject all pending waiters inside a single outer `try / catch / finally` block so no caller Promise can hang on provider errors, early connection failures, or consumer detach (`return()`).
- Prevent multi-responsibility God files and cross-provider copy-paste: extract provider-independent turn-control, channel, and tool-batch primitives into `@mas-chat/protocol`, and keep provider SSE reduction, local tool batch execution, and orphan recovery in focused modules rather than duplicating control harnesses across `runtime-openai` and `runtime-gemini`.
- Separate **same-slice implementation tech debt** from **scheduled cross-slice seams** before sealing any slice commit:
  - *Implementation debt* (DRY/SRP violations, dead fields or no-op expressions, unsettled edge-case races, layer leaks) must be fixed to zero before committing the slice.
  - *Cross-slice transitional seams* and reserved protocol fields must be explicitly registered in `docs/implementation-plan.md` (§2.3–§2.4 Field Liveness Matrix) with their target owner slice and retirement gate; never leave unwired fields without a tracked consumer slice, and flip reserved entries to `Live` when their target slice seals.
- Maintain high-signal architecture diagrams without maintenance bloat:
  - Keep `docs/architecture-diagrams.md` (package layer DAG, 8-state `TurnStateMachine` & RAII settlement lifecycle, turn concurrency/persistence sequence, and v4.1 kernel dataflow) and the executable layer guard `packages/protocol/src/architecture-dag.test.ts` updated in the same slice whenever package boundaries, turn state transitions, persistence milestones, or kernel dataflows change.
  - Do **not** maintain hand-drawn UML interface/method signature diagrams (TypeScript definitions are authoritative) or spaghetti field-level node graphs (track field liveness strictly via the tabular matrix in `docs/implementation-plan.md`).

## Change discipline

- Preserve unrelated user changes and local runtime data.
- Prefer small, reviewable commits when commits are requested.
- Update `docs/technical-route.md` when an implementation decision changes a locked architectural boundary, and update `docs/architecture-diagrams.md` and `docs/implementation-plan.md` as slices and cross-slice seams evolve.

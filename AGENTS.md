# Repository guidance

## Environment

- macOS, Linux, and Windows are first-class targets. Use Bash/zsh on macOS and Linux, and PowerShell 7 (`pwsh`) on Windows for shell operations and platform-specific examples. macOS and Linux must not require PowerShell.
- Keep package scripts portable across platforms. Use Node.js APIs for file operations instead of shell-specific commands or paths.
- Use Node.js 24 and pnpm unless an architecture decision explicitly changes them.
- Never commit API keys, OAuth tokens, cookies, response payloads containing secrets, or local runtime journals.

## Product boundary

This repository is transitioning from a thin chat runtime into a lightweight literature-reader agent built on native OpenAI Responses and Gemini Interactions backends. It is not a coding agent.

The core must not automatically:

- inspect the current directory, Git repository, or `AGENTS.md` files;
- expose shell, arbitrary filesystem, patch, test, browser-control, or computer-use tools;
- create subagents, plans, worktrees, commits, or pull requests;
- inject bloated hidden system prompts or third-party provider-independent agent frameworks.

A concise, versioned, visible, user-editable LLM-facing literature-reader prompt (on the order of a few hundred words) and focused reading-tool descriptions are first-class defaults. Provider-hosted tools and local reading tools are configurable per profile: SSRF-checked public HTTP(S) webpage reading & multi-URL search (`read_web`, pure W3C HTML/text without site-specific hacks) and the dedicated Baka-Tsuki MediaWiki reader (`baka_tsuki` for `www.baka-tsuki.org` title search, subpage index, and cached chapter/script reading & multi-page search), backed by a shared write-through `SnapshotStore` (`GEMINI_LOCAL_WEB_TOOLS=true` by default, with optional `GEMINI_BAKA_TSUKI_TOOLS` override). Keep `@mas-chat/web-tools` independent of provider SDKs. Any new tool outside public/managed text reading still requires an architecture decision; general host filesystem or shell tools remain forbidden.

Upcoming agent memory capabilities must be designed through a dedicated architecture decision behind narrow, provider-independent ports, keeping the native SDK runtimes, durable WAL journal, and UI cleanly decoupled.

## Architecture rules

- Use the official `openai` and `@google/genai` JavaScript SDKs directly. Do not introduce agent frameworks without an explicit decision record.
- Keep both runtime packages independent of any CLI, web, desktop, React, Ink, or terminal-rendering library, and independent of each other's provider implementation. Shared application, storage, and configuration code must not import provider SDK types.
- OpenAI and Gemini configuration are peers: load both profiles once under `providers`, use `OPENAI_*` and `GEMINI_*` names, and never select a provider implicitly. Missing credentials are checked only for the provider actually used.
- Each native runtime owns its SDK client, transport, controller, and typed settings behind its factory. `backends` only selects factories from a readonly configuration snapshot; it must not construct SDK clients or reread configuration. Shared run options must not carry arbitrary vendor parameter bags.
- Bind each new session to its provider, API, and model. Default configuration changes only affect new sessions; native histories never cross providers implicitly.
- Use storage schema v3 in `.chat-runtime-v2` by default: canonical append-only `turns.jsonl` (one `turn.committed` line per sealed turn, zero raw SSE delta spam), ephemeral milestone-flushed `inflight.json` (unlinked once sealed), and disposable/rebuildable `node:sqlite` `index.sqlite` (WAL + `busy_timeout = 5000` + FTS5 `trigram`). Reject unmarked or older `format.json` directories without silently rewriting them, and keep idle sessions and `SnapshotStore` at zero permanent V8 heap residency. Preserve unrelated local data.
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
- Keep the LLM-facing developer/literature-reader prompt concise (a few hundred words), versioned, visible, and user-editable.
- Treat `response.completed`, `response.failed`, `response.incomplete`, and `response.cancelled` as distinct terminal outcomes.

- Validate untrusted data at entry points (environment, HTTP/CLI, provider streams, and persisted journals). Internal typed modules trust each other's results; avoid rechecking bindings, inference settings, and already-reduced events in multiple layers.
- Enforce at most one validation pass for each of these paths: configuration injection into a backend, a persisted session entering a client request, and a client result entering the journal. Reuse the loaded configuration and session snapshots; do not reread journals or rerun stream validators during projection or persistence. Keep lock-protected turn ownership checks, which govern concurrent writes rather than data shape.

## Verification

- Unit-test the event reducer with recorded synthetic SSE fixtures.
- Test disconnect and resume from multiple sequence numbers, including duplicate delivery.
- Test cancellation, incomplete responses, tool failures, and a stream ending without a terminal event.
- Live API tests must be opt-in and skipped unless the required environment variable is present.
- Do not claim 30-minute durability until a timed live run has survived a forced client disconnect and resumed without missing or duplicated visible events.

## Change discipline

- Preserve unrelated user changes and local runtime data.
- Prefer small, reviewable commits when commits are requested.
- Update `docs/technical-route.md` when an implementation decision changes a locked architectural boundary.

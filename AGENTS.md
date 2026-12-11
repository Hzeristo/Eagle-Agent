# Repository guidance

## Environment & verification

- **Targets & toolchain**: macOS/Linux (`bash`/`zsh`, do not require PowerShell) and Windows (`pwsh`); Node.js >= 24, TypeScript 7 (`tsc`), `pnpm`, and `effect`.
- **Verification**:
  - `pnpm run typecheck`
  - `pnpm test` (use `pnpm exec vitest run <path>` for targeted inner loops; live API tests skip automatically without credentials)
- **Hygiene**: Never commit API keys, secrets, cookies, `.env`, or runtime data directories (`.chat-runtime-v2/`).

## Collaboration

- **Align before coding on design forks**: When multiple reasonable designs exist or a change affects module boundaries, cross-package interfaces, persistence formats (`state.sqlite` / `.jsonl`), cancellation/error semantics, or user-visible behavior, stop and align with the user (stating trade-offs and blast radius) before writing multi-file changes. Do not paper over mismatches with silent fallbacks or swallowed errors.
- **Git vs. GitHub bot boundary**: Keep coding, `git commit`, and pushing branches on the standard `git` identity (the maintainer's primary account). For agent-driven GitHub interactions—creating or commenting on RFCs/issues, managing labels, and opening or updating pull requests (from short-lived branches off `main`)—use `gh-bot` instead of the maintainer's personal `gh` login so agent discussions and PRs stay distinct from human decisions. If `gh-bot` is unavailable or fails authentication, stop and report to the user rather than silently falling back to `gh`; do not merge PRs or push directly to `main` unless explicitly requested.

## Product & security baselines

- **Product boundary**: Local-first desktop personal agent built on native OpenAI Responses and Gemini Interactions APIs—not a repository-mutating SWE coding agent (`docs/product-boundary.md`). `Thread` refers to a persistent agent conversation trajectory (`Turn / Attempt / Step` DAG stored in `state.sqlite`), not OS `worker_threads`.
- **Security baselines**:
  - Never expose raw host shells (`bash`/`zsh`/`pwsh`), unrestricted host filesystem writes, or code-patching/computer-use tools to the model.
  - Never persist machine-specific absolute host paths in portable state (`state.sqlite`, exported `.jsonl`, or workspace markdown).
  - Never leak API keys, passwords, tokens, or cookies into prompts, logs, error diagnostics, or outbound requests.

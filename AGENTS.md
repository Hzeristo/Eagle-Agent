# Repository guidance

## Environment & verification

- **Targets & toolchain**: macOS/Linux (`bash`/`zsh`, do not require PowerShell) and Windows (`pwsh`); Node.js >= 24, TypeScript 7 (`tsc`), `pnpm`, and `effect`.
- **Verification**:
  - `pnpm run typecheck`
  - `pnpm test` (use `pnpm exec vitest run <path>` for targeted inner loops; live API tests skip automatically without credentials)
- **Hygiene**: Never commit API keys, secrets, cookies, `.env`, or runtime data directories (`.chat-runtime-v2/`).

## Collaboration

- **Align before coding on design forks**: When multiple reasonable designs exist or a change affects module boundaries, cross-package interfaces, persistence formats (`state.sqlite` / `.jsonl`), cancellation/error semantics, or user-visible behavior, stop and align with the user (stating trade-offs and blast radius) before writing multi-file changes. Do not paper over mismatches with silent fallbacks or swallowed errors.

## Product & security baselines

- **Product boundary**: Local-first desktop personal agent built on native OpenAI Responses and Gemini Interactions APIs—not a repository-mutating SWE coding agent (`docs/product-boundary.md`). `Thread` refers to a persistent agent conversation trajectory (`threads/<threadId>/turns.jsonl`), not OS `worker_threads`.
- **Security baselines**:
  - Never expose raw host shells (`bash`/`zsh`/`pwsh`), unrestricted host filesystem writes, or code-patching/computer-use tools to the model.
  - Never persist machine-specific absolute host paths in portable state (`turns.jsonl` / `state.sqlite`).
  - Never leak API keys, passwords, tokens, or cookies into prompts, logs, error diagnostics, or outbound requests.

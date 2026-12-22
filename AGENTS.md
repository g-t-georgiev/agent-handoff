# Agent instructions

This file is for AI coding agents (Claude Code, Codex, Cursor, Copilot and others) working in this repository. The full rules are in [CONTRIBUTING.md](CONTRIBUTING.md).

## Branches and pull requests

- Permanent branches: `dev` (integration, default) and `main` (releases).
- Start every work branch from `origin/dev` as `<type>/<description>` (`feat/`, `fix/`, `docs/`, `chore/`; `hotfix/` from `main` only). Never use `claude/` or other agent prefixes.
- Pull requests target `dev`, are titled like a Conventional Commit header, and are squash-merged with a blank body.
- `dev` reaches `main` only through a `chore: merge dev into main` pull request with a merge commit.
- Write review comments in Conventional Comments format.

## Commits

Conventional Commits. Scopes in use: `core`, `adapters`, `export`, `cli`, `server`, `ui`, `bridge`, `extension`, `deps`.

## Code rules

- Keep `src/core` free of UI code, CLI argument parsing and Bun-only APIs, so it runs under Node (tests) and Bun alike.
- Every new operation starts as a command in `src/cli/commands/` that returns plain data. The CLI prints it and the server exposes it to the UI. Do not put logic in the server or UI that the CLI cannot reach.
- Never read or write a real home directory in tests. Use `tests/fixtures/`.
- Session data can contain secrets. Anything that lands in an export goes through the redactor.
- API keys (Meshy's and any other service's) are read only from environment variables at run time. Never store, log or print them, and never write them into configs, bundles or error messages.

## Commands

```sh
bun install
bun run check     # format, lint and type check (Vite+)
bun run test      # unit and end-to-end tests (Vite+ / Vitest)
bun run test:browsers   # the app in the installed Chrome, Edge and Firefox (scratch data)
bun run cli -- --help
```

Import test APIs from `vite-plus/test`, not from `vitest`.

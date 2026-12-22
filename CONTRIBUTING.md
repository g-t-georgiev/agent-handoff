# Contributing

These rules apply to people and to AI agents alike. Agents also have them as skills in [`.claude/skills/`](.claude/skills/): `conventional-branch`, `conventional-commits` and `conventional-comments`.

## Branches ([Conventional Branch](https://conventional-branch.github.io/))

There are two permanent branches:

- **`dev`** is the integration branch and the default branch. Every work branch starts from `origin/dev` and its pull request targets `dev`.
- **`main`** holds releases. It only changes by merging `dev` into it (or a `hotfix/` branch).

Never commit directly to `dev` or `main`.

Name work branches `<type>/<description>`:

| Type                  | For                                             | Base   |
| --------------------- | ----------------------------------------------- | ------ |
| `feat/` or `feature/` | New features                                    | `dev`  |
| `fix/` or `bugfix/`   | Bug fixes                                       | `dev`  |
| `docs/`               | Documentation and design documents only         | `dev`  |
| `chore/`              | Maintenance, dependencies, tooling, refactoring | `dev`  |
| `hotfix/`             | Urgent fixes to a release                       | `main` |

- The description uses lowercase letters, numbers and hyphens only, 3 to 5 words, with an issue number right after the slash when there is one: `fix/42-null-session-title`.
- Do not use `release/` or agent prefixes such as `claude/`. Rename such a branch before its first push.
- Delete a branch after it merges.

## Commits ([Conventional Commits 1.0](https://www.conventionalcommits.org/en/v1.0.0/))

```
<type>[(scope)][!]: <description>

[optional body: what changed and why]

[optional footers, e.g. BREAKING CHANGE: ..., Refs: #12]
```

- **Types:** `feat` (minor), `fix` (patch), `perf` (patch), `revert` (patch), `docs`, `style`, `refactor`, `test`, `build`, `ci`, `chore`.
- **Scopes** name the area touched: `core`, `adapters`, `export`, `cli`, `server`, `ui`, `bridge`, `extension` (the browser extension in `extension/`), `deps`.
- **Header:** imperative ("add", not "added"), lowercase first letter, no trailing period, at most 72 characters.
- **Breaking changes:** `!` before the colon (`feat(cli)!: rename --out to --dest`) and a `BREAKING CHANGE:` footer that says how to migrate.
- One logical change per commit. Never commit `.env` files, credentials or build output.

## Pull requests

- **Work PRs** target `dev` and are **squash-merged**. Title the PR exactly like a commit header; GitHub appends ` (#<id>)` and it becomes the one commit on `dev`. Leave the squash commit body **blank**: `feat:`/`fix:` lines in a body would become duplicate changelog entries once release tooling is added.
- Pick the type for what users get. A PR that mixes a feature and a fix takes the larger type, or is split.
- **Release PRs** go from `dev` into `main`, are titled `chore: merge dev into main`, and use a **merge commit** with a blank body.
- **Hotfixes** branch from `main`, merge into `main` with a merge commit titled `chore: merge <branch> into main`, and are then merged back into `dev`.
- The PR description says what changed, why, and how it was verified.
- `bun run check` and `bun run test` must pass before review; for changes to the app or the extension, `bun run test:browsers` too.
- For changes to how agents are started or prompted, also run `bun scripts/live-agent.ts --agent claude|codex|gemini` (add `--binary <path>` for a compiled build). It starts the real agent on your plan, about eight short runs and, with Claude, a dozen more for its team checks (`--only` picks checks), in temporary homes.
- Prefer small PRs.

## Branch protection

`.github/rulesets/` holds the GitHub rulesets for `dev` and `main`. Both block deletion and force pushes and require a pull request with resolved review threads. `dev` allows only squash merges and `main` only merge commits. To apply or update them:

```sh
gh api -X POST repos/g-t-georgiev/agent-handoff/rulesets --input .github/rulesets/dev.json
gh api -X POST repos/g-t-georgiev/agent-handoff/rulesets --input .github/rulesets/main.json
```

To update an existing ruleset, use `-X PUT repos/g-t-georgiev/agent-handoff/rulesets/<id>` with the same file. `gh api repos/g-t-georgiev/agent-handoff/rulesets` lists the ids.

After `dev` is merged into `main`, the `Sync dev` workflow fast-forwards `dev` to `main`, so both point at the same commit. If `dev` gained commits in the meantime, it fails and leaves `dev` alone. `protect-dev` lets only deploy keys push directly (a repository owned by a personal account cannot let the GitHub Actions app bypass a ruleset), so the workflow pushes with a deploy key. It is set up for this repository (deploy key "sync-dev workflow", secret `DEV_SYNC_DEPLOY_KEY`). To set it up again, for example in a fork (the private key goes straight into the secret and is then deleted):

```sh
ssh-keygen -t ed25519 -N "" -C "sync-dev" -f sync-dev-key
gh repo deploy-key add sync-dev-key.pub --allow-write --title "sync-dev workflow"
gh secret set DEV_SYNC_DEPLOY_KEY < sync-dev-key
rm sync-dev-key sync-dev-key.pub
```

Run it by hand with `gh workflow run sync-dev.yml`.

## Review comments ([Conventional Comments](https://conventionalcomments.org/))

Start every review comment with `<label> [(decorations)]: <subject>`, then optionally a blank line and the reasoning with a concrete fix.

- **Labels:** `praise`, `nitpick`, `suggestion`, `issue`, `question`, `thought`, `chore`.
- **Decorations:** `blocking`, `non-blocking`, `if-minor`, and a domain such as `security`, `performance` or `testing`.
- Put blocking issues first. `nitpick` is always non-blocking.

Example: `issue (blocking, security): session text reaches the export without going through the redactor`

## Code comments

- Comment **why**, not what.
- Every exported function, type and constant gets a short TSDoc comment (`/** ... */`).
- When code relies on a format we do not control (an agent's session files, a config path), say where it comes from and when it was last checked, for example `// Checked against Claude Code 2.x, Dec 2026.`
- Mark known gaps with `// TODO(<scope>): <what and why>`.
- No commented-out code.

## Tests

- Unit tests sit next to the code as `*.test.ts`.
- End-to-end tests in `tests/` drive the real CLI against `tests/fixtures/`, never a real home directory.
- Tests never call a live third-party API. Use a local mock (see `tests/meshy-mock.ts`).

## Secrets

- API keys (Meshy's and any other service's) are read only from environment variables at run time, for example `MESHY_API_KEY`. Never store, log or print them, and never write them into configs, bundles or error messages.
- Anything that lands in an export goes through the redactor. Files that exist to hold secrets (`.env`, `settings.local.json`, credential files) are never exported.

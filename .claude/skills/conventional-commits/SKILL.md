---
name: conventional-commits
description: Stage changes and create Git commits following the Conventional Commits 1.0.0 specification. Use when the user asks to commit changes, split commits, or draft commit messages or pull request titles.
argument-hint: "[optional scope or commit hint]"
allowed-tools: Bash(git status *), Bash(git diff *), Bash(git log *), Bash(git add *), Bash(git commit *), Read, Grep
---

# Conventional Commits

Additional user context or hint: `$ARGUMENTS`

## 1. Inspect the repository

Before drafting a commit:

1. `git status --short` and `git diff --staged` (if nothing is staged, `git diff`).
2. `git log -n 8 --oneline` to match the scopes and style in use.
3. Read `AGENTS.md`: it lists the scopes in use and the repository's commit rules.

## 2. Group into atomic commits

- Split unrelated changes (a feature and a refactor, say) into separate commits.
- Stage specific files or hunks (`git add <path>`). Never stage `.env` files, credentials or build output.

## 3. Format

`<type>[(scope)][!]: <description>`

- **Types:** `feat` (minor), `fix` (patch), `perf` (patch), `revert` (patch), `docs`, `style`, `refactor`, `test`, `build`, `ci`, `chore`.
- **Header:** imperative ("add", not "added"), lowercase first letter, no trailing period, at most 72 characters.
- **Breaking changes:** `!` before the `:` (`feat(api)!: remove the v1 command`) and a `BREAKING CHANGE: <reason>` footer.
- **Body (optional):** a blank line after the header, then what changed and why.

## 4. Pull request titles

- Work pull requests are squash-merged into `dev`: the PR title becomes the commit header and the body stays **blank**. Title the PR exactly like a commit header. Never paste the PR description or a list of commits into the squash body: release-please reads bodies too, and `feat:`/`fix:` lines there become duplicate changelog entries.
- The `dev` → `main` pull request is titled `chore: merge dev into main` and merged with a merge commit and a blank body, never with a `feat`/`fix` title (every change would count twice).
- The type is what release-please reads from `main`: `feat` raises the minor version, `fix`/`perf`/`revert` the patch, and they will make up `CHANGELOG.md` once release-please is set up; other types release nothing. A `feat`/`fix`/`perf`/`revert` merged into `dev` also builds a pre-release. Pick the type for what users get, not for the largest file in the diff. A pull request mixing a feature and a fix takes the larger type, or is split.
- Commits inside a branch can be granular; only the title lands.

## 5. Safety

- Show the proposed message(s) and file list before running `git commit`, unless the user asked to commit right away.
- Use a heredoc (`git commit -F - <<'EOF' … EOF`) for multi-line messages.
- Never pass `--no-verify` or `--amend` unless asked.

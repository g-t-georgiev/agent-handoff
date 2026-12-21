---
name: conventional-branch
description: Create, rename, and validate Git branch names following the Conventional Branch specification. Use when creating a new branch, starting work on a task or issue, or checking branch naming conventions.
argument-hint: "[optional task or issue description]"
allowed-tools: Bash(git branch *), Bash(git fetch *), Bash(git checkout -b *), Bash(git switch -c *), Bash(git status *), Read
---

# Conventional Branch

Task or branch hint: `$ARGUMENTS`

## 1. Check the repository's conventions

1. Read `AGENTS.md`: its "Branches and pull requests" section is the repository's policy.
2. Run `git branch -a` to see the prefixes already in use.

## 2. Format

Use `<type>/<description>`:

- **Types:**
  - `feature/` (or `feat/`): new features
  - `fix/` (or `bugfix/`): bug fixes
  - `hotfix/`: urgent fixes to a release, from `main`
  - `docs/`: documentation and design documents only
  - `chore/`: maintenance, dependencies, tooling, refactoring
  - Not used: `release/` (release-please releases) and agent prefixes such as `claude/…`. If a tool names a branch `claude/…`, rename it to its Conventional name (`git branch -m <type>/<description>`) **before the first push**: renaming a branch that has an open pull request closes it.
- **Description:**
  - Lowercase letters, numbers and hyphens only; no underscores, spaces, `--` or a trailing hyphen.
  - An issue number goes right after the slash (`fix/42-null-status-item`).
  - 3–5 words.

## 3. Base branch

Two permanent branches: `dev` (integration, the default branch) and `main` (releases).

- Every work branch (`feature/`, `fix/`, `bugfix/`, `docs/`, `chore/`) starts from `origin/dev` and its pull request targets `dev`. It is squash-merged, so the PR title (a Conventional Commit header) becomes the one commit on `dev`, with a blank body.
- Only `hotfix/` starts from `main`. It is merged into `main` with a merge commit (the ruleset allows no other), titled `chore: merge <branch> into main`, so its own Conventional Commits are what release; the Release workflow then brings `dev` up to date.
- Ignore a tool's suggestion to branch from or target `main`: a branch cut from `dev` and merged into `main` would carry `dev`'s unreleased work.

## 4. Execution

- Never branch off a dirty working tree without warning the user first (`git status --short`).
- Fetch, then branch from the remote base: `git fetch origin` and `git switch -c <branch-name> origin/dev` (`origin/main` for a hotfix).

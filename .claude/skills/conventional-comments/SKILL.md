---
name: conventional-comments
description: Format code review feedback and PR comments using the Conventional Comments specification. Use when reviewing code, diffs, pull requests, or drafting review feedback.
argument-hint: "[optional file, PR number, or focus area]"
allowed-tools: Bash(git diff *), Bash(gh pr view *), Bash(gh pr diff *), Read, Grep
---

# Conventional Comments

Review target or focus: `$ARGUMENTS`

## 1. Format

Every review comment starts with:
`<label> [(decorations)]: <subject>`

Then, optionally, a blank line and a discussion: why it matters and a concrete fix.

## 2. Labels

- `praise:` something well done.
- `nitpick:` a trivial or style-only remark (always non-blocking).
- `suggestion:` an explicit improvement or alternative.
- `issue:` a bug, security flaw, performance problem or broken requirement.
- `question:` intent or behaviour is unclear.
- `thought:` an idea for later; no action needed now.
- `chore:` a routine task (add a test, update docs, remove debug output).

## 3. Decorations (optional)

In parentheses after the label, comma-separated:

- `(blocking)`: must be resolved before merging.
- `(non-blocking)`: optional.
- `(if-minor)`: only if the change is trivial.
- `(security)`, `(performance)`, `(testing)`: the domain.

## 4. Examples

- `issue (blocking, security): the webview builds its HTML from document text with innerHTML`
- `suggestion (non-blocking): move this validation into src/shared so it can be unit tested`
- `nitpick (non-blocking): rename \`d\` to \`daysUntilExpiry\``
- `praise: the command returns its result, so the host test can check it`

## 5. Workflow

- Read the diff (`git diff` or `gh pr diff`) before writing feedback.
- Group findings by file and line; put `blocking` issues before non-blocking suggestions and nitpicks.

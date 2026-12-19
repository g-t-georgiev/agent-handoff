# Moving a Claude project to another account or agent

A corrected version of the original handover guide. What changed and why is at the end.

## 1. Export what lives on your computer

Close running Claude Code sessions first, then run:

```sh
agent-handoff projects                       # find the project key
agent-handoff export --project <key> --out <folder>
```

That writes one folder per project with `START_HERE.md`, `HANDOVER.md`, one transcript per session, the project's auto-memory notes and `manifest.json`, with likely secrets redacted. Claude Code deletes transcripts after 30 days by default, so do this early.

If you also want a raw backup, copy the folders in PowerShell:

```powershell
$backup = "$env:USERPROFILE\Desktop\Claude-Migration-Backup"
New-Item -ItemType Directory -Force $backup | Out-Null
Copy-Item "$env:USERPROFILE\.claude" "$backup\.claude" -Recurse -Force
Copy-Item "$env:USERPROFILE\.claude.json" "$backup\.claude.json" -Force -ErrorAction SilentlyContinue
```

Keep the backup private. It holds full transcripts and `~/.claude/.credentials.json`. Never copy credentials into another account.

## 2. Export what lives in claude.ai

Web chats, project knowledge and project memory are only on Anthropic's servers. Use **Settings → Privacy → Export data** to download them. For project memory and coordinator context that the export doesn't include, ask the project's coordinator for a handover (step 3).

## 3. Have the agents fill in the handover

For each important thread or session, ask its agent to complete the bundle's `HANDOVER.md`:

```md
Read START_HERE.md and HANDOVER.md in <bundle folder>. Using the transcripts,
the notes, the repository and its Git state, fill in every section of
HANDOVER.md: objective, current state, findings, decisions and why,
approaches rejected, blockers, next steps, and dependencies on other work.
Say what you could not verify instead of guessing. Do not change the project.
```

Also record the Git state, because the latest commit is rarely the whole story:

```sh
git status
git branch -a
git log -20 --oneline
git diff
git diff --cached
git stash list
```

## 4. Set up the new account or agent

1. Sign in to the new account and create the project.
2. Connect the same GitHub repository and local folder.
3. Copy the project's standing instructions, `CLAUDE.md` / `AGENTS.md` and `.claude/` (skills, rules, agents).
4. Add the bundle folder as project context.
5. Start with: "Read START_HERE.md, then HANDOVER.md, then check the repository before trusting either. List what is done, what is open and what conflicts."

The new project gets a new coordinator and new threads. Nothing carries over automatically, which is why the bundle exists.

## What changed from the original guide

- The PowerShell `Copy-Item` commands were split across lines and would not run. They are fixed above.
- There were two phases called "PHASE 4". The steps are renumbered.
- The guide implied that Project threads are on your computer. Only sessions that ran locally are. Web chats and project memory are server-side (step 2).
- The `%APPDATA%\Claude\claude-code-sessions\` folder holds only session titles and settings. The transcripts are in `~/.claude/projects/`.
- The guide didn't mention the 30-day transcript cleanup or that transcripts can contain secrets.
- The manual "ask each thread" prompt is replaced by the exported bundle plus a shorter prompt that fills in `HANDOVER.md`.

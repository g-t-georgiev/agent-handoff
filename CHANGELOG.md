# Changelog

All notable changes, grouped by release. The format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/) and versions follow [Semantic Versioning](https://semver.org/).

## [Unreleased]

## [0.4.0] - 2026-12-22

### Added

- Collaboration mode, part 1: a task board in every exchange channel. `task post|list|show|claim|done|update` and the MCP tools `list_tasks`, `post_task`, `claim_task` and `update_task` (also over the live link). States follow Google's Agent2Agent (A2A) protocol: submitted, working, input-required, completed, failed, canceled, rejected. Only one agent wins a claim, only the owner reports on a task, and result files are pinned to their version. The user can move any open task and reopen closed ones; remote agents can't.
- Exchange files are versioned. Putting a name again adds a version instead of a new name, `get_file` takes a version, `list_file_versions` lists them, and `put_file`'s `baseVersion` refuses an edit based on an old version. Messages can be addressed to one agent (`send --to`, `post_message` `to`).
- Collaboration mode, part 2: agent identities. `identity add|list|channels|key|bind|unbind|remove|policy` name agents and the channels each may use. An identity proves itself over the live link with its own key (`ahk_...`, shown once or written with `--key-file`, stored only as a hash) or through a signed-in connector bound to it (`mcp clients` lists their ids). It posts under its name and sees only its channels. Connectors without an identity can't use an identity's name or "user", and `identity policy --unbound none` shuts them out.
- Collaboration mode, part 3: the runner. `identity run <name> --run claude|codex|gemini --cwd <folder>` makes an identity a CLI agent on this computer, and `runner` wakes it headless for messages and tasks addressed to it (a preview unless `--apply`; `--watch` keeps going). Replies and task results go back to the channel, redacted. Agents run read-only unless `--write`, and then edit files only for work from the user or an identity the user trusts (`identity trust`). Work from remote agents is marked as such and wakes an agent only with `--from-remote`. Tested live with Claude Code; Codex and Gemini CLI follow their documentation and have not been run live yet. `AGENT_HANDOFF_AGENT` makes `mcp serve` act as that identity.
- Exchange writes hold a lock file, so the CLI, the local MCP server and `mcp serve --http` never interleave. A lock left by a process that died is taken over after 30 seconds.

- A manual for newcomers (docs/MANUAL.md): the words it uses, installing, first start, every screen of the app, step-by-step recipes and every command. A test keeps it in step with the CLI help.
- A guided tour of the app. It runs on first start, spotlighting each part with a card that says what it is for, and the ? button in the top bar starts it again.

- Teams (docs/TEAM_ORCHESTRATION.md, steps 1 to 21):
  - Team rooms in the app: participants with what each does now, a live board and the team chat. `AGENT_HANDOFF_DATA_DIR` and `--data-dir` move the data folder. `hub serve` runs the exchange on an always-on host, with health and an events stream.
  - Live-link sign-ins approved from the CLI and the app (`mcp pending|approve|deny`). Trust levels for identities (`identity trust <name> remote|peer|owner`). The runner works against a remote hub (`runner hub`, `runner config`).
  - Project team configuration (`.agent-handoff/team.json`) checked against hub policy (`hub.json`: model aliases, allowed vendors, budget ceilings, notification targets): `team init|save|check|apply|show|diff`, and New team and Team settings in the app. Member briefs (`team brief`, `get_brief`) and the roster (`get_team`); coordinators propose changes with `propose_team_change`.
  - Model routing by tier with fallbacks; subtasks, dependencies, skills and acceptance criteria; review with approve or reject (`task review`, `review_task`) and escalation on retries (`task tree`).
  - Progress reports, heartbeats and activity (`task progress`); usage recording and budgets (`team report`, `get_usage`).
  - API workers: members of kind `api` run by the hub on a vendor API (`worker`, `hub serve --workers`).
  - Standups (`team standup`, `get_standup`), notifications to webhooks (`hub notify test`), path claims (`task paths`, `claim_paths`, `release_paths`) and an audit log (`team audit`).
  - People on the team: one-time invites, passkey sign-in on the hub's `/team/` page, chat, comments (`task comment`, `comment_task`) and tasks (`person invite|list|end|remove`).
  - Briefs for web chats: `brief`, `get_brief` with a task, notices when work waits for a chat, and Copy brief in the app.
  - The browser extension (`extension/`, step 19): pairing with a one-time code (`extension pair|unpair|list`, **Pair extension** in a team room), a side panel that lists a web chat's waiting tasks, fills the brief into the chat and returns its answer on a click, never sending, with site adapters for ChatGPT, Claude and Gemini that are off until turned on. A web chat's `runBy` names the person who runs it, and brief notices link to the task on their team page.
  - An A2A endpoint on the hub (`/.well-known/agent-card.json`, `POST /a2a`), `hub backup` under the exchange locks, operator keys (`hub operator-key`) and a remote hub for the app (`hub remote`, **Team setup → Hub**).
  - Outside agents as team members (`"kind": "a2a"` with `agent` and `keyEnv`): `agent-handoff a2a [--apply] [--watch]` and `hub serve --workers` send them their tasks and chat messages over A2A and follow each task (progress, questions answered from the card, results into review); **Team setup → Outside agents (A2A)** and **Outside agent (A2A)** in New team.

- Agents the runner wakes get agent-handoff's own tools for the work they were woken for, on this computer and for a hub: they report progress, ask questions, comment, claim paths and save files. A team's coordinator can also post, answer and cancel tasks, read the roster, usage and standup, and propose team changes, so it can plan and hand out work without a session you start. API workers use the same tools.
- A coordinator is woken when a task of its team waits for an answer or a decision, once per question, and can answer it, give it to someone else, or pass it on to you.
- A2A 1.0, next to 0.3, for platforms that call the hub and for outside agents the hub calls. Platforms can also follow a task as a stream, list their tasks, send files and data, and answer a task's question.
- Work whose runner went away (computer off, program killed) goes back on the board after 5 minutes without a heartbeat, and starts again by itself. **Put back** in the app does it at once.
- `runner`, and its preview in the app, say why work runs read-only.
- Files in the exchange record who put each version there.
- `bun run compile` writes to the folder in `AGENT_HANDOFF_BIN_DIR`, read from the environment or the repo's `.env` (see `.env.example`), and still defaults to `dist/bin`. A copy that agents are running is moved aside to `.old` instead of failing the build on Windows. `/bin/` is ignored by Git.

### Changed

- A review runs on the tier of the task it checks, no longer on the CLI's default model. `"review": { "heavy": { "by": "QA", "tier": "standard" } }` in `team.json`, or the Review step in the app, chooses another tier.
- An identity's trust (`identity trust`) also counts for work it posts on this computer, so a trusted coordinator can have files changed. Before, such work always ran read-only. Identities you trusted for the live link get this too.
- What a trusted agent replies to an untrusted message is no longer trusted.
- A file put into the exchange under a name that exists becomes its next version (`notes@v2.md` on disk), no longer `notes-2.md`. `list_files` shows each name once, and `handover import exchange:<channel>` reads every version of the reply file.

### Fixed

- Ctrl+C in `runner`, `runner hub`, `worker` and `hub serve --workers` ends the running agent and gives its work back, instead of leaving the task in progress. Two runners for one identity no longer both answer the same message.
- On Windows, a time limit also ends Codex and Gemini CLI themselves, not only the shell that started them.
- `hub serve` ends at once after a stop signal.
- Applying a team configuration makes its rooms. Before, **New team** without a goal ended on "No room".
- **New team** and **Team settings** say when a tier has no model and is left out of `team.json`, and what goes with it (its review, its budget). Before, it went without a word.
- `person end` and `person remove` refuse a name nobody signs in as, instead of reporting success.
- The app's header, forms and long session titles fit narrow windows.
- Answering an outside agent's question with **Answer**, or through a coordinator, continues its task instead of canceling it and starting over.
- After an update, the browser could keep showing the old app: the page is now sent with `Cache-Control: no-cache`, and its hashed files may be kept.
- An outside A2A agent on this computer is accepted when its card says `127.0.0.1` and its address says `localhost` (or the other way round).
- `runner`, `worker` and `a2a` with `--watch` try again after a round that failed, instead of stopping.
- Revoking an operator key also ends the live updates of an app that is still connected with it.
- The app's live updates come back by themselves after a remote hub was down.
- An agent that gets a task again now sees why it came back (the reviewer's notes, or the answer to its question) and its earlier result. Agents woken for a task also get the results of the tasks it builds on, and its comments. An agent that may change files gets no such text from remote agents you have not trusted.
- On Windows, arguments with spaces reach Codex and Gemini CLI whole, from the runner and from `handover fill`.
- On Windows, a state file read at the moment another process replaced it could count as empty, or the replacement could fail. Both are tried again now. A damaged identities, keys or sign-ins file is an error instead of "no rules".
- Agents the runner wakes for a review could not open the result files. The runner now puts them in the prompt, also when it works for a hub on another computer.

### Security

- Read-only Claude Code runs (the runner without write access, and `handover request --via agent`) can no longer write files through a shell. Before, an allow rule for Bash or PowerShell in the user's settings let them. They now run with `--restricted` and only the read and search tools, inside their folder; `handover request` puts the repository's Git state and latest commits in the prompt instead. Needs a recent Claude Code.
- `handover fill` with Claude Code also blocks PowerShell, not only Bash.

## [0.3.0] - 2026-12-20

### Changed

- Bundles use the PROJECT_HANDOVER layout: `PROJECT_HANDOVER/` (14 files, from `START_HERE.md` to `NEXT_ACTIONS.md`), one `THREAD_HANDOVER/<thread>.md` with 12 sections per session, `CLAUDE_DATA_BACKUP/` for transcripts, notes and raw files, and `MIGRATION_VERIFICATION.md`. agent-handoff fills what it can read (context, instructions, memory, thread registry, each folder's Git state); the rest starts as TO FILL sections and is never invented. `handover write` and MCP `write_handover` take the file name. Manifest version 2.

### Added

- Projects that span several repositories get `PROJECT_HANDOVER/REPOS/<repo>/` (REPO_CONTEXT, INSTRUCTIONS, MEMORY, ARCHITECTURE, DECISIONS, CURRENT_STATE, GIT_STATE, NEXT_ACTIONS) for each repository worked in, named after the Git repository; the top-level files then cover the whole project. New `REFERENCES.md` lists what was only read and what is history only (deprecated), with the branch and commit it is at, and what was written outside the project's folders. Claude Code sessions record the files their tools used, so worked and read-only places are detected; group roles win. The prompts, `handover import`, `handover read` and `write_handover` know the new files.

- `handover fill` runs Claude Code, Codex or Gemini CLI in a bundle to fill its TO FILL sections, with no shell or web access; `--dry-run` shows the plan.
- `prompt coordinator` and `prompt thread` print self-contained, agent-neutral prompts that carry the file format, for any agent (Claude, ChatGPT, Gemini, Codex); `--file` and `--zip` save them. `handover import` brings the answers back from a folder, a zip, a pasted reply or an exchange channel (`exchange:<channel>`).
- `handover request` and MCP `request_handover`: one agent asks another for the handover files, through the exchange or by running a CLI agent read-only in a repository; a preview until confirmed. MCP `get_handover_prompt` returns the prompt. `export` picks up `.handover/` folders committed in the project's repositories.
- The app shows what is still TO FILL after an export and copies the coordinator and thread prompts.

- Project groups: `group create|add|remove|delete|list` join several folders (repositories) into one project, `group:<name>`, with an optional role per folder. `projects`, `export`, the app and MCP `list_projects` show it as one project; `START_HERE.md` lists the folders with roles and session counts and marks reference/deprecated folders as history only. A claude.ai Project can be linked to a group (#36).

### Fixed

- `handover import` takes `.handover/MIGRATION_NOTES.md` (an agent's notes on what it could not retrieve) and shows it in `MIGRATION_VERIFICATION.md` under "Notes from the agent"; other files in a handover folder are listed as skipped instead of being ignored silently. Importing the same files twice no longer appends them a second time.

- Projects: on Windows, the same folder written with different letter case (Claude Code `C:\Users`, Gemini CLI `c:\users`) is one project, and Claude Code worktrees (`.claude/worktrees/<name>`) join their repository's project (#34).
- Session titles of Remote Control sessions show the message instead of the `<wake ...>` envelope (#34).
- `mcp install` writes Claude Desktop's config where the Windows (MSIX) build reads it, `%LOCALAPPDATA%\Claude-Data\<package>\claude_desktop_config.json`, instead of the old `%APPDATA%\Claude` folder (#35).
- An empty MCP config file (such as VS Code's `mcp.json`) counts as an empty config instead of an error (#34).
- `link` accepts ChatGPT and Gemini app keys (`chatgpt:...`, `gemini-web:app`), not only claude.ai ones, as the docs said (#33).
- The app's import button and message name all three exports (claude.ai, ChatGPT, Google Takeout) (#33).
- CLI help: `import` names every export, `meshy export` lists `--type`, `--since` and `--limit` (they were shown under `meshy import`, which ignores them), and `tunnel list` is listed (#33).
- README, GUIDE and CONTRIBUTING brought up to date with 0.2.0 (#33).

## [0.2.0] - 2026-12-19

The first release.

### Sessions and projects

- Discover sessions of Claude Code, Codex CLI and Gemini CLI on this computer, grouped by project (#1, #2, #6), and Claude Desktop Cowork sessions kept on the computer (#29).
- Import claude.ai data exports and link a claude.ai Project to a local folder (#10). Import ChatGPT data exports too (#17), and the Gemini app's Google Takeout, best effort (#30).
- Export handover bundles (START_HERE.md, HANDOVER.md, sessions, notes) with likely secrets redacted (#1). Optionally carry Claude Code transcripts, subagents, memory and configuration (#14), claude.ai account memory (#15), a Meshy catalog (#18), and a zip (#16).

### Handing over to another agent

- `prepare` for claude.ai, the Claude desktop app, Claude Code (resume old sessions with `--sessions`), Codex/Cursor/Copilot (AGENTS.md), Gemini CLI (GEMINI.md), ChatGPT projects and Gemini Gems (#13, #14, #15, #16). `prepare` and `handover` also accept `export`'s output folder when it holds one project, and GUIDE walks through Claude → Gemini and OpenAI step by step (#24).

### Connecting agents

- agent-handoff as an MCP server, with `handover` and `meshy_brief` prompts (#7, #19). A live link for claude.ai, ChatGPT and the Gemini app: `agent-handoff tunnel` (Tailscale Funnel, or Cloudflare) puts a message and file exchange online, with OAuth sign-in approved by a code in your terminal; `send`, `inbox` and `share` are your side of it. Remote agents reach only the exchange (#27).
- Add MCP servers such as Meshy's to every installed agent, and connect or disconnect agent-handoff from the app (#5, #8).

### Meshy

- `meshy balance`, `meshy tasks` (#12), `meshy export` with downloads and `--zip` (#18, #25), `meshy run` / `meshy upload` with a credit cap (#19), `meshy import` into another account, keeping meshes or retexturing from the saved texture maps, with an id map and resumable runs (#20, #28). The key is read from `MESHY_API_KEY` only.

### Distribution

- Standalone binaries for Windows, macOS and Linux (#9). CI on Ubuntu and Windows; rulesets protect `dev` and `main` (#4); `dev` follows `main` after each release, pushed with a deploy key (#21, #26).

### Fixes and docs

- The UI dev server proxies only `/api/` paths (#3).
- A step-by-step GUIDE replaces the data-locations doc (#11), with a matrix of which agents can reach which (#22). Version 0.2.0 (#23).

[0.4.0]: https://github.com/g-t-georgiev/agent-handoff/releases/tag/v0.4.0
[0.3.0]: https://github.com/g-t-georgiev/agent-handoff/releases/tag/v0.3.0
[0.2.0]: https://github.com/g-t-georgiev/agent-handoff/releases/tag/v0.2.0

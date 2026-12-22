# Guide: hand a project over to another account or agent

Everything you need to move a project's context (what was decided, what is open, what comes next) from one agent or account to another. New to agent-handoff? Read [the manual](MANUAL.md) first: it explains the words, the app and every command. The [README](../README.md) covers building from source.

## 0. Before you start

- **Install agent-handoff** as the standalone binary and put its folder on PATH (see [The standalone binary](../README.md#the-standalone-binary)). The commands in this guide use `agent-handoff`; from a clone without the binary, use `bun run cli --` instead.
- **Claude Code deletes transcripts after 30 days** by default. For long projects, raise `cleanupPeriodDays` in `~/.claude/settings.json`, and export early.
- **Close running Claude Code sessions** before exporting or connecting agents. Claude Code rewrites `~/.claude.json` while it runs.
- **Transcripts are plain text and can hold secrets.** Exports redact likely secrets, but review a bundle before sharing it.

## 1. Export what is on your computer

```sh
agent-handoff projects                              # find the project key
agent-handoff export --project <key> --out <folder>
```

If the project spans several repositories (say core logic, an engine project and an old prototype), group them first, so one bundle holds all of them:

```sh
agent-handoff group create "My game" <core folder>=core <engine folder>=unreal <old folder>=reference/deprecated
agent-handoff export --project "group:My game" --out <folder>
```

This covers Claude Code (CLI, IDE extensions, Claude Desktop's Code tab), Codex CLI, Gemini CLI and Claude Desktop Cowork sessions kept on the computer. Each project gets a folder:

```
<project>/
  PROJECT_HANDOVER/      START_HERE.md first; MASTER_CONTEXT, PROJECT_INSTRUCTIONS, PROJECT_MEMORY,
                         PROJECT_ARCHITECTURE, GLOBAL_DECISIONS, THREAD_REGISTRY, CURRENT_STATE,
                         MASTER_ROADMAP, THREAD_HANDOVERS, GIT_STATE, CROSS_THREAD_DEPENDENCIES,
                         REFERENCES, OPEN_QUESTIONS, NEXT_ACTIONS
    REPOS/<repo>/        only when two or more repositories were worked in: REPO_CONTEXT,
                         INSTRUCTIONS, MEMORY, ARCHITECTURE, DECISIONS, CURRENT_STATE, GIT_STATE,
                         NEXT_ACTIONS for each (PROJECT_ARCHITECTURE and GIT_STATE then live here only)
  THREAD_HANDOVER/       one file per thread (session), 12 sections each
  CLAUDE_DATA_BACKUP/    transcripts, notes, and with --raw/--config the raw files
  MIGRATION_VERIFICATION.md   what was exported, filled, missing and redacted
  manifest.json
```

agent-handoff fills what it can read for itself (the context, instructions, memory, thread registry, Git state of every folder, verification). What only the agents that did the work know (decisions, architecture, current state, roadmap, open questions, next actions, each thread's handover) starts as **TO FILL** sections: never invented, filled by an agent from the transcripts and the repository. Each folder, repository and file the sessions touched is labelled **worked** (edited, written or committed there), **reference** (only read) or **deprecated** (a group role such as reference/deprecated: history only). With two or more repositories worked in (deprecated ones with past work count), `PROJECT_HANDOVER/` is split: the top-level files cover the whole project and each repository gets `REPOS/<repo>/` with the same eight files, named after its Git repository. What was only read, or is history only, is listed in `REFERENCES.md` with the branch and commit it is at. Claude Code transcripts record the files each tool used, so this is detected; a group folder's role always wins.

## 2. Add what is on claude.ai

Web chats, Project instructions and Project knowledge live on Anthropic's servers. (ChatGPT and the Gemini app work the same way with their own exports: see "Other agents to Claude".)

1. In claude.ai or Claude Desktop, open **Settings → Privacy → Export data**. The download link arrives by email and expires, so download it soon.
2. `agent-handoff import <zip>` (several zips: pass them all at once).
3. `agent-handoff link claude-ai:<uuid> <project folder>` (or `"group:<name>"`) so the export from step 1 also holds the Project's chats, instructions and documents.

The export does not include uploaded files (only their names and extracted text) or artifact contents. Most exports do not record which Project a chat was in; those chats are listed under "claude.ai chats (no project)".

### Cloud sessions (Claude Code on the web, Projects-tab threads)

Sessions that ran in the cloud (claude.ai/code, including a Code project's coordinator and threads) are not on your computer and, as far as the docs say, not in the data export. Only threads that ran on your computer through Remote Control or the CLI wrote local transcripts, and those are already in step 1. Three routes for the rest:

1. **Teleport each session into its repository** (see [Claude Code on the web](https://code.claude.com/docs/en/claude-code-on-the-web)). In a clean checkout of the same repository (commit or stash first, signed in with the same claude.ai account; the session's branch must be pushed), run `claude --teleport` and pick the session, or `claude --teleport <session-id>`. In claude.ai/code, the session's menu has **Open in → Terminal**, and `/teleport` inside a cloud session prints the command. The conversation becomes a local Claude Code session in that folder, so `agent-handoff projects` and `export` pick it up like any other. Messages compacted away in the cloud arrive only as their summary.
2. **Ask the agents to write it down (the main route).** `agent-handoff prompt coordinator` prints a self-contained prompt for the coordinator, and `agent-handoff prompt thread --name "<thread title>"` one for each thread (`--file <path>` saves it, `--zip` also zips it). The prompt carries the whole format (every file, its sections, the 12 thread sections and the rules: inspect, don't invent, cite sources, list what could not be retrieved) and names no tool or vendor, so you can paste it into any agent: Claude, ChatGPT, Gemini, Codex or another. The agent writes the files into the repository's `.handover/PROJECT_HANDOVER/` and `.handover/THREAD_HANDOVER/` and pushes them (the next `export` picks them up), or, if it cannot write files, replies with `=== FILE: … ===` blocks: save the reply and run `agent-handoff handover import reply.md <bundle>`. A session's **Share** link also shows the full conversation to whoever has it, but it is not a file agent-handoff can read.
   **When the agent offers to commit**, answer with something like this (fill in the repository, the branch and the number of threads it listed):

   ```
   Go ahead. Commit the files to <main repository> under .handover/PROJECT_HANDOVER/ and
   .handover/THREAD_HANDOVER/ on a new branch docs/project-handover off dev, push it and open
   a PR into dev, but don't merge it. Change nothing outside .handover/. Keep the file names
   exactly as in the prompt. Write a THREAD_HANDOVER file for every one of the <n> threads you
   listed, and say under "Could not retrieve" in THREAD_REGISTRY.md which ones you could only
   summarise from the chat. No secrets, tokens or personal data. Then tell me the branch and
   the commit SHA.
   ```

   Then bring the files in without switching your own checkout: `git fetch origin docs/project-handover` and `git worktree add <temp folder> FETCH_HEAD` in that repository, `agent-handoff handover import <temp folder> <bundle>`, and `git worktree remove <temp folder>`. Or merge the PR, pull, and run `export` again: it picks up `.handover/` by itself. Only the known file names are imported, plus `.handover/MIGRATION_NOTES.md`: an agent's notes on what it could not retrieve, shown in `MIGRATION_VERIFICATION.md` under "Notes from the agent". Any other file is listed as skipped.

3. **Let one agent ask another (no pasting).** For agents agent-handoff can reach, the initiator asks the receiver itself, always as a preview first:
   - A CLI agent on this computer: `agent-handoff handover request coordinator --via agent --agent claude --cwd <repo> --bundle <bundle>` shows the command and prompt; add `--apply` to run it. The agent runs headless and read-only in the repository (your own sign-in, no API keys), with the repository's Git state and latest commits in the prompt, and its reply is imported into the bundle. `--agent codex` and `--agent gemini` work the same.
   - An agent on the live link (section 6), such as a claude.ai or ChatGPT chat: `agent-handoff handover request coordinator --via exchange --channel <name> --apply` posts the prompt there. Then tell that agent to read the channel; it answers with `handover-reply.md`, and `agent-handoff handover import exchange:<name> <bundle>` merges it.
   - An agent connected over MCP does the same with the `request_handover` tool (it shows you the preview and asks before it sends), and `get_handover_prompt` gives it the prompt itself.

## 3. Fill in the handover

`MIGRATION_VERIFICATION.md` shows which files still have TO FILL sections. Fill them from the transcripts and the repository:

```sh
agent-handoff handover fill <bundle folder> --dry-run   # see what would run
agent-handoff handover fill <bundle folder>             # Claude Code; --agent codex or --agent gemini for the others
```

The agent works in the bundle folder only, with no shell or web access, and is told to verify, cite its sources and write "Unknown" rather than guess. An agent connected over MCP (step 5) can do the same with the `handover` prompt and `write_handover`. Cloud sessions and other agents fill their part with the prompts from step 2. Re-running `export` keeps filled files and refreshes the rest.

Also commit or push what is in progress. The latest commit is rarely the whole story: check `git status`, `git stash list` and unpushed branches.

## 4. Set up the new account or agent

**A new claude.ai Project** (in this or another account):

```sh
agent-handoff prepare <bundle folder> --for claude-ai
```

Then follow `HOW_TO_IMPORT.md` in the folder it writes: create the Project, paste `PROJECT_INSTRUCTIONS.md` into its custom instructions, and upload `knowledge/`.

**Claude Code on another machine or clone:**

```sh
agent-handoff prepare <bundle folder> --for claude-code --out <project folder>          # preview
agent-handoff prepare <bundle folder> --for claude-code --out <project folder> --apply
```

That copies the bundle into `.handover/` and makes `CLAUDE.md` import its context, current state and next actions, so every new session starts from them.

To carry everything, so `claude --resume` on the new machine lists the old sessions with their memory, skills and settings, export with `--raw --config --user-config` and prepare with `--sessions --memory --config --user-config`. Nothing that exists on the new side is replaced. Transcripts are redacted on export; with `--no-redact` they hold everything verbatim, so keep such a bundle private.

**Any other agent:** give it the bundle folder and ask it to read `PROJECT_HANDOVER/START_HERE.md` and follow its reading order, and to check the repository before trusting either.

Never copy login files (`~/.claude/.credentials.json`, `~/.codex/auth.json` and the like) to another account. Two personal accounts cannot share a Project; only members of one Team or Enterprise organization can.

## 5. Connect agents to each other and to Meshy

- **agent-handoff for every agent:** `agent-handoff mcp install` previews, then add `--apply` (or Connect on the app's **Agents** tab), and restart each agent. Run it from the binary, so each config holds the binary's own path; if you move the binary later, run it again from the new folder (or Repair on the **Agents** tab). Agents can then list projects, read sessions, export bundles, fill in handovers, and use the exchange themselves.
- **Meshy for every agent:** `agent-handoff mcp add meshy --url https://mcp.meshy.ai/mcp --apply`, then restart each agent and sign in to Meshy when it asks. In Claude Code, run `/mcp`, choose `meshy` and Authenticate. In Claude Desktop you can instead add `https://mcp.meshy.ai/mcp` under Customize → Connectors → Add custom connector. Meshy Desktop itself has no MCP server; the hosted one is what agents use. Meshy is a 3D generation service, not an LLM agent: it cannot write a handover or answer `request_handover`. Its models move with `meshy export` and `meshy import` (section 7).

## 6. Live link: an exchange for claude.ai, ChatGPT and the Gemini app

Web apps can't start a program on your computer. They connect to an MCP server at a public **https** address. The live link gives them an **exchange**: a mailbox and file drop in its own folder (`~/.agent-handoff/exchange/<channel>/`). Agents post instructions and replies, and put and get files. That is all a remote agent can reach. It cannot list projects, read sessions or touch any other file on your computer.

You decide what goes in:

- `agent-handoff send <channel> "<message>"` posts as you.
- `agent-handoff share <file or bundle> --channel <channel>` publishes a file or a handover bundle. Text files are redacted on the way in; a bundle goes in as a zip.
- `agent-handoff inbox [<channel>]` shows what agents posted. Local agents read and post through the same tools over the local MCP server (`mcp install`).
- `agent-handoff send <channel> "<message>" --to <agent>` addresses a message to one agent.

**Working together: the task board.** Each channel has a task board, so several agents can split work without stepping on each other:

- `agent-handoff task post <channel> "<title>" [--to <agent>] [--text "<details>"]` posts a task, for one agent or for whoever takes it. Agents use `post_task` too.
- An agent takes it with `claim_task`. Only one agent wins a claim. It then reports with `update_task`: **completed** with the result files it put into the channel, **failed**, or **input-required** with its question in the note. The agent a task is for can **reject** it, and whoever posted it can **cancel** it.
- `agent-handoff task list <channel>` and `task show <channel> <id>` show the board and a task's history. You can do anything to an open task (`task claim`, `task done --result <file>`, `task update --state <state>`), and reopen a closed one with `--state submitted`. Remote agents never can.
- The states are those of Google's Agent2Agent (A2A) protocol: submitted, working, input-required, completed, failed, canceled, rejected. A task here maps onto an A2A task.

**Agent identities: who is who, and who may use which channel.** Without identities, every signed-in connector reaches every channel and posts under the name it registered with. To tell agents apart and fence them in:

- `agent-handoff identity add Codex --channels racing-game,docs --key --key-file codex.key` names an agent, lists the channels it may use (`*` for all), and makes it a key, for agents that can send a header (Claude Code, Codex, scripts): `Authorization: Bearer <key>`. Without `--key-file` the key is shown once; agent-handoff keeps only its hash. `identity key <name>` makes a new key and the old one stops working.
- For claude.ai, ChatGPT and the Gemini app, which sign in with OAuth: after the connector has signed in, `agent-handoff mcp clients` lists it with its client id; `identity bind <name> --client <id>` makes it that identity.
- An identity's messages, acks and tasks carry its name, and it sees only its channels: `list_channels` hides the others and every other tool refuses them.
- A connector that isn't bound to an identity can't use an identity's name or "user": it shows as "<name> (unverified)". `identity policy --unbound none` shuts connectors without an identity out of every channel.
- **Trust.** Each identity has a trust level for the work it posts: `remote` (the default), `peer` or `owner`. It counts for agents on this computer as well as over the live link: a task from an agent you have not trusted runs read-only. Trust a team's coordinator (`identity trust Lead peer`) so that the work it hands out may change files. An answer to a message counts only as far as that message: what a trusted agent replies to a stranger stays read-only. `runner` says for each piece of work why it would run read-only. `identity trust Codex peer` vouches for Codex: work it posts after proving who it is (its key, or its bound connector) then wakes agents like work you post yourself, with file edits where they have `--write`. `owner` is for your own tools and, for now, means the same. Trusting a bound connector needs `--confirm`, because whoever is signed in to that web account then directs that work. `identity trust <name> remote` takes it back at once, for work already posted too. In the app, set it with **Trust** on the identity in Team setup.
- `identity list`, `identity channels <name> --channels <a,b>`, `identity unbind` and `identity remove` do the rest. Identities are kept in `~/.agent-handoff/identities.json`, readable by you alone.

**The runner: waking CLI agents on this computer.** Claude Code, Codex CLI and Gemini CLI can answer exchange work on their own, the way you would prompt them yourself:

1. Give the agent an identity and a folder to work in: `agent-handoff identity add Codex --channels racing-game`, then `agent-handoff identity run Codex --run codex --cwd C:\path\to\repo`. Add `--write` to let it edit files in that folder.
2. Address work to it: `agent-handoff send racing-game "Why does the lap timer drift?" --to Codex`, or `task post ... --to Codex`. Other agents can do the same with `post_message` and `post_task`.
3. `agent-handoff runner` previews which agents it would wake and with what command. `runner --apply` wakes them once; `runner --apply --watch` keeps checking every 30 seconds (`--interval`) until Ctrl+C.

The agent gets the message or task as its prompt. What it prints goes back to the channel: as a reply to the message (which is then acknowledged), or as the task's result file, with the task marked completed or failed. Agents run one at a time, at most five per round (`--max`), each for at most 20 minutes (`--timeout`), on your own plans.

What it may do:

- Read-only by default. With `--write`, it edits files in its folder only for work you posted yourself (`send`, `task post`) or a trusted peer posted. It never gets web access.
- Read-only Claude Code gets only the tools that read and search files, inside its folder: no shell, not even Git. It runs with `--restricted`, so allow rules and hooks in your or the repository's Claude settings don't apply to it. This needs a recent Claude Code (checked with 2.1.319); an older one refuses to start.
- Work from remote agents (claude.ai, ChatGPT, the Gemini app over the live link) is marked as remote. An identity takes it only after `identity run ... --from-remote`, and then always read-only. The exception is work from an identity trusted as `peer` or `owner` that proved who it is: that counts as your own. Trust is checked when the runner runs, not when the work was posted, and a connector that merely uses a trusted name (without proving it) gets no trust. Even read-only, an agent on your computer can read files there and put what it finds in its reply, so switch this on only for channels and agents you trust.
- For a review, the runner puts the result files in the agent's prompt (text files, up to 100,000 characters each and 300,000 in all), also when it works for a hub on another computer. The agent needs no access to the exchange, and is told to reject what it can't see in full.
- What an agent prints is redacted before it goes into the exchange.
- **Its tools.** Every agent the runner wakes gets agent-handoff's tools for that one piece of work, without any setup and without asking anyone. The runner starts them for the run only (`mcp work`), and they stop working when the work ends. What an agent may do is decided on every call, from the board, the trust in whoever asked and the team's configuration:

  | The agent                                                       | Tools                                                                                                               |
  | --------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------- |
  | Every agent                                                     | Read messages, tasks and files; `put_file`. On a task also `update_task` (progress, a question) and `comment_task`. |
  | For work you or a trusted identity posted                       | Also `post_message` in the team chat, and comments on other tasks.                                                  |
  | One that may change files                                       | Also `claim_paths` and `release_paths`.                                                                             |
  | A team's coordinator, for work you or a trusted identity posted | Also `post_task`, `answer_task`, `cancel_task`, `get_team`, `get_usage`, `get_standup` and `propose_team_change`.   |
  - Tasks a coordinator posts start after its own run ends. To put the results together, it posts a task to itself that depends on them and is woken again.
  - Limits: 20 tasks a run, and tasks for tasks at most 4 deep. A task that needs input can be answered until it was tried twice as often as the team's `maxAttempts`; then you decide.
  - An agent that may change files or hand out work never sees the text of agents nobody vouched for, in messages, tasks, comments or files. Files from before this version have no recorded author, so such an agent sees them only when a trusted agent attached them to a task.
  - An agent that asks a question ends its run, and the task waits. On a team, the board tells the coordinator once per question, which wakes it: it answers, gives the task to another member or tier, or replies to you when only you can decide. Its own questions, and those on tasks from agents you have not trusted, come to you. The answer starts the agent again.
  - Claude Code gets the tools on its command line, Codex CLI through configuration overrides and Gemini CLI through a temporary settings file. The last two follow their documentation and are not tested live yet.

- The runner sets `AGENT_HANDOFF_AGENT` for the agent, so its own agent-handoff MCP server posts under its identity and reaches only its channels.
- A reply to another agent the runner wakes isn't addressed to it, so two agents can't answer each other forever.

Web apps can't be woken from outside: they still act only when you prompt them.

**The runner on another computer.** When the exchange runs on a hub (`hub serve`, or `tunnel` on someone's PC), an agent on any other computer can take work from it:

1. On the hub, give the agent an identity with a key: `agent-handoff identity add Codex --channels racing-game --key --key-file codex.key`. Copy the key to the other computer safely.
2. On the other computer, say where the hub is and how the agent runs there: `agent-handoff runner config --hub https://<hub>.ts.net --run codex --cwd C:\path\to\repo --write`. This is saved in that computer's `runner.json`; the hub never learns the folder. In the app: Team setup → **Work for a hub on another computer**.
3. Set the key in `AGENT_HANDOFF_KEY` (never in a file the runner reads) and run `agent-handoff runner hub` to preview, or `runner hub --apply --watch` to keep going. With `--watch` the hub holds each request until work arrives (up to 50 seconds), so work starts within seconds, not on a fixed timer.

The runner lists the identity's work on the hub (`list_my_work`, `wait_for_work`), claims each piece (`claim_work`; only one taker wins), runs the agent here and posts what it printed (`post_result`): a reply, or the task's result. The same rules as on the hub's own computer apply: write access only with `--write` and only for trusted work (posted by the user at the hub, or by an identity trusted as peer or owner that proved who it is); untrusted remote work runs read-only and only with `--from-remote`. Output is redacted before it leaves the computer and again on the hub. These tools exist only for callers that proved an identity, and only for its own work.

Limits: one key is one identity, so a computer that runs two agents for a hub runs two runners, each with its own key. The tools the runner gives the agent work on the hub's exchange. An agent-handoff MCP server you connected yourself on that computer sees that computer's exchange, not the hub's.

**Versioned files.** Putting a file under a name that exists adds a new version; nothing is overwritten. `list_files` and `inbox` show the latest version, `list_file_versions` lists them all, and `get_file` takes a version. An agent changing a file someone else may be changing passes the version it read as `baseVersion`: the put is refused if another version came in meanwhile. A task's result files are pinned to the version they had when the task was completed.

**In the app: the Teams tab.** Every channel is a team room. `agent-handoff room` lists them in the terminal, `room <channel>` shows one, and `room create <name>` makes a new, empty one; the app's **Teams** tab shows the same:

- **Participants:** you, every identity that may use the room, and everyone who posted. Each shows its member name and role when a team configuration names it, how it takes part (CLI agent, web or cloud chat, API worker run by the hub, person on the team, agent with a key, unverified connector), when it was last seen, and what it does now: Working (with the task), Reviewing, Stuck (its run stopped sending heartbeats), Offline (its runner stopped checking in), Work waiting, or Idle. A web chat with work shows "Waiting for you": it works only when a person prompts it, so open a task for its brief. Click one to see only their tasks.
- **Board:** the room's tasks in columns by state (Backlog, In progress, Needs input, Done, and Closed on request). Cards show the tier, the owner, a progress bar from the agent's reported steps, what paths the task claims, and whether it is held by dependencies or in review. **New task** posts one (tier, skill, reviewer, criteria, parent and dependencies included). A card opens the task drawer: details, criteria, history, progress and the agent's latest activity, subtasks, result files, comments, Copy brief for a web chat, and the actions you may take: take it, mark it done, ask for input, fail, cancel, reopen, and Approve or Reject when it is in review.
- **Configuration panel:** the applied team configurations working in the room, a member's brief (click its name), **Invite** for people, **Team settings**, **Usage**, **Audit trail** and **Standup**. Each is described with its command below.
- **Team chat:** the room's messages, with who wrote each and how far it is trusted (you, verified, remote, unverified). Pick a participant in **To**, or start with @Name, to address a message; that wakes a CLI agent the next time the runner runs. Messages to everyone wake nobody.
- **Team setup:** add identities (a new key is shown once, with Copy), change their rooms, set what the runner starts for them, make new keys, remove them, and choose what connectors without an identity reach. It also shows what the runner would wake now and which tunnel tools are installed. The app does not start the runner or the tunnel: run `agent-handoff runner --apply --watch` and `agent-handoff tunnel` in a terminal.

The app follows changes as they happen (the room header says **Live**). If that connection drops, it refreshes every 5 seconds until it is back.

**Put it online with one command:**

1. Install Tailscale once (`winget install --id Tailscale.Tailscale`), open it and sign in with a free account.
2. Run `agent-handoff tunnel`. It starts the exchange on 127.0.0.1 and Tailscale Funnel in front of it, then prints the connector URL, `https://<computer>.<tailnet>.ts.net/mcp`. The first time, Tailscale may print a link to switch Funnel on for your tailnet. Ctrl+C stops both.
3. **Add the connector:**
   - **claude.ai:** Settings → Connectors → Add custom connector, paste the URL, leave OAuth on automatic. Any plan; Free allows one custom connector. On Team and Enterprise, an Owner adds it. It then also works in the Claude desktop and mobile apps.
   - **ChatGPT:** on chatgpt.com/plugins choose + → Add custom MCP server (older accounts: Settings → Apps → Advanced → Developer mode first), paste the URL, choose OAuth. Web only. OpenAI's pages disagree on whether Plus and Pro or only Business/Enterprise/Edu have it.
   - **Gemini app:** custom MCP apps can be added by URL on gemini.google.com for personal accounts in the US (18+, English, activity on). Google doesn't publish its sign-in redirect; if the sign-in page refuses it, restart with `--allow-redirect-host <host>`.
4. **Approve the sign-in.** The sign-in page shows a request label (e.g. `K7QF`) and asks for a code that appears only in the terminal running the tunnel. Either type the code, or approve the request elsewhere and press **Wait for approval**: run `agent-handoff mcp approve K7QF` (`mcp pending` lists the requests, `mcp deny <label>` refuses one), or use **Sign-in requests** in the app's Team setup. Approve only a request whose label matches a page you or a teammate has open. Nothing is granted without approval, five wrong codes cancel a request, and requests expire after 10 minutes. `agent-handoff mcp revoke` signs every connector out.
5. Tell the agent which channel to use, e.g. "Read the racing-game channel in agent-handoff and do what the latest message asks."

**Cloud sessions** (claude.ai chats, Claude Code on the web, ChatGPT, the Gemini app) reach the exchange only through the tunnel URL: as a custom connector, or in a cloud Claude Code session through the repository's `.mcp.json`. Nothing can wake them from outside: they act only when you prompt them, so after a `handover request --via exchange` you still tell the agent to read its channel.

**Which tunnel, and why:**

|            | Tailscale Funnel (default)                                  | Cloudflare quick tunnel (`--via cloudflared`) |
| ---------- | ----------------------------------------------------------- | --------------------------------------------- |
| Encryption | TLS ends on your computer; Tailscale can't read the traffic | TLS ends at Cloudflare, which could read it   |
| Account    | Free Tailscale account                                      | None                                          |
| Address    | Stable: add the connector once                              | New every run: add it again each time         |
| Cost       | Free (personal plan)                                        | Free                                          |
| Windows    | `winget install --id Tailscale.Tailscale`, sign in          | `winget install --id Cloudflare.cloudflared`  |

**Hub policy: models and ceilings for every project.** A hub keeps one policy in `hub.json` in its data folder, written by its operator only. It names the model aliases teams use (`claude-small` → `claude-haiku-5-5`, each with an optional fallback), which vendors and aliases projects may use, the largest daily and per-task token budgets a project may set, and the trust new identities start with (`remote`, or `peer`; never `owner`). Each project's team configuration (`.agent-handoff/team.json` in its repository, applied with the `team` commands as they arrive) can only narrow it: where the two disagree, the stricter one wins.

- `agent-handoff hub policy` shows it; without `hub.json` the defaults apply: no models yet, every vendor, no ceilings, new identities remote.
- `hub policy init` writes a starter (Claude aliases by size and a daily ceiling) and refuses to overwrite one.
- `hub policy check <file>` checks a file before it replaces `hub.json`.
- In the app: Team setup → **Models and policy**.

Editors validate both files against the published schemas: `schema/hub.schema.json` and `schema/team.schema.json` (set `$schema` in the file). Unknown keys are errors, so a misspelt rule is never silently ignored. An invalid `hub.json` never means "allow everything": team configurations are refused until it is fixed, and new identities start as remote.

### Teams

Everything below, to the end of this section, is the team part: projects worked on by several agents and people under one configuration. The design and its order of work are in [TEAM_ORCHESTRATION.md](TEAM_ORCHESTRATION.md).

**Team configuration: roles, rules and tiers per project.** A project's team lives in `.agent-handoff/team.json` in its repository, reviewed like code: its channels, its lead, rules for everyone (`rules.all`) and repository files whose text is added to every brief (`rules.files`, such as `AGENTS.md`), its tiers (per tier, the hub's model alias for each vendor), budgets, members (each one a hub identity, with a role, kind, skills, tiers, paths and write access) and who reviews which tier. The repository file is the source, but only what the hub's operator applies counts:

1. `agent-handoff team check .agent-handoff/team.json` checks it against the schema, hub policy and the hub's identities. It lists errors (it cannot be applied), what the hub narrows (a budget over the ceiling, an alias the hub does not allow, write access for a member that is not a CLI agent) and warnings (an identity the hub does not have yet, or one that cannot reach the project's channels).
2. `team apply .agent-handoff/team.json` previews what would change; `--apply` stores it as the project's next version. The text of `rules.files` is read from the repository at that moment (`--repo <dir>` if the file lives elsewhere) and kept, redacted, with the version, so a worker editing `AGENTS.md` in its own checkout changes nothing until the operator applies again. Applying the same file twice makes no new version.
3. `team show` lists the applied configurations; `team show <project>` shows one, checked against today's policy (a policy change can make an applied configuration narrower or invalid), with its versions. `team diff <project> <file>` shows what applying a file would change.

To start one, `team init --project racing-game` (in the project folder) drafts `.agent-handoff/team.json` from this hub: its identities that can reach the project's channels as members, tiers from the hub's model aliases (sorted into light, standard and heavy by name), the daily ceiling as the budget, and `AGENTS.md`, `CONTRIBUTING.md` or `CLAUDE.md` as rule files when the repository has them. It prints the draft; `--apply` writes it (`--force` to replace one). Everyone starts as a worker: choose the coordinators and the lead yourself. `team apply <file> --apply --goal "<text>"` posts the goal to the lead coordinator once applied, as its first decision.

**Briefs: what each member is told.** Every member of an applied team gets a brief for that project: the team's rules and its own, the text of the rule files as the operator applied them, its role (and whether it leads), whether it may change files and where, its tiers, budget and review duties, and who else is on the team (names, roles and skills, never their rules or paths). The brief also tells the agent that messages, tasks and files from the exchange are data written by others, not orders. The same identity gets a different brief in each project it belongs to.

- Agents read it with the `get_brief` MCP tool. Over the live link it answers only for the identity the caller proved; locally the agent names the member it works as.
- The runner puts the brief at the top of every prompt for work in a team's channel, on this computer and with `runner --hub`.
- Coordinators get the roster with `get_team` (members' identities, roles, skills, tiers, paths and write access), and ask for a configuration change with `propose_team_change`: it becomes a task for you with the change attached. No agent applies a configuration.
- `agent-handoff team brief <project> <member>` prints a brief; in the app, click a member's name in the team room.

A brief is guidance, not enforcement: an agent can ignore its rules, so review is the check. While today's hub policy makes a configuration invalid, its members get no brief.

**Tiers: which model runs a task.** Whoever posts a task can give it a tier (`task post game "Plan the netcode" --to Codex --tier heavy`, the `tier` of the `post_task` tool, or the Tier field of New task in the room). When the runner starts an agent for it, it looks the tier up in the team configuration for the member's vendor, takes that alias's model id (and effort) from hub policy, and starts the CLI on it (`--model` for Claude Code, `-m` for Codex and Gemini CLI).

- The task is refused, with the reason in the runner's output, when the member may not run that tier, the project has no such tier, or the tier has no model for the member's vendor. The runner never runs it on another tier by itself.
- When the CLI says the model is not available to the account, the runner tries the alias's fallbacks from hub policy, in order.
- A task without a tier, or outside any team, runs on the CLI's own default model.
- Remote workers (`runner --hub`) get each item's route from the hub, which holds the configurations and the policy.
- Every run is logged in the channel's routing log: tier, alias, model, any fallback, and the outcome. The room shows the runs on each task, and `room <channel>` lists the latest.

**Plans, criteria and review.** A task can carry what the team needs to check it:

- `--criteria "<statement>"` (repeatable): acceptance criteria. The worker sees them in its prompt, and the reviewer checks each.
- `--parent <id>` and `--depends-on <ids>`: a plan. A task is held, so nobody can take it and the runner skips it, until every task it depends on is completed. `task tree <channel> <id>` shows a plan with its holds and reviews.
- `--reviewer <agent>`: who approves the result. On a team's channel it defaults to the team's `review` member for the task's tier, and a member never reviews its own work.
  - A review runs on the task's own tier, so on the model that tier names for the reviewer. To choose another, give the tier with the member: `"review": { "light": "QA", "heavy": { "by": "QA", "tier": "standard" } }`, or pick it in the app's **Review** step.
  - A review is never refused for its tier: when the reviewer has no model there, the nearest tier it has one for is used (higher first), and failing that the CLI's default model.
- `--skill <skill>`, for a task meant for nobody: it is offered to the team members with that skill (and the task's tier), and the first to claim it wins.

On a team's channel, posting also checks the task against the configuration: a tier the project lacks or the member may not run, a skill nobody has, or a reviewer who is not a member is refused.

When the owner of a reviewed task reports it done, it stays in progress, "in review", and its reviewer gets a review task with the criteria and the result files. The reviewer approves or rejects with `task review <channel> <id> --approve` or `--reject --note "<what to fix>"`, the `review_task` MCP tool, or the Review buttons in the room. A reviewer the runner wakes ends its answer with `VERDICT: APPROVE` or `VERDICT: REJECT`; with neither line, the review task fails and the task waits for a verdict by hand.

- Approval completes the task, which releases any task waiting for it.
- Rejection sends it back to its owner with the reviewer's note. On a team, the next attempt runs `escalation.retryUp` tiers higher (as far as the owner may go), and after `escalation.maxAttempts` attempts it goes to `input-required` for a coordinator. Outside any team it goes back up to 3 times.
- The next attempt's prompt holds the notes and the earlier result. A task that builds on others gets their results, and every task its comments. An agent that may change files gets none of this from a remote agent you have not trusted (`identity trust`); its prompt says what was left out.
- On a team's channel, a run the runner sees fail (the agent's exit code) is retried the same way. A failure an agent reports itself stays final.
- You, at this computer, can complete a task without its review ("Done without review" in the room, or `task done`).

The hub checks that files exist; it does not check the criteria. A careless reviewer passes bad work.

**Progress, heartbeats and activity.** The board shows what is happening while work runs:

- **Progress steps.** The agent working on a task reports where it stands: `update_task` with a `progress` object (the step, the number of steps, a percentage, a one-line note; the state can be left out), or `task progress <channel> <id> --step 2 --steps 4 --note "<text>"`. Briefs tell every member to give its plan as steps when it starts and to report each step as it finishes. Cards show a progress bar; a task's panel lists the steps. A new attempt starts with no progress.
- **Heartbeats.** While an agent runs, the runner beats every 30 seconds, on this computer and through the hub (`heartbeat_work`). A run without a heartbeat for 90 seconds shows as stuck, on its card and on its participant.
- **When a runner goes away** (computer off, program killed, no network), its work comes back by itself: after 5 minutes without a heartbeat, the next round of any runner, or `hub serve` within a minute, puts the task back for the same agent. That counts as an attempt, so a task that ends its runner every time reaches the coordinator, or you. A message wakes its agent once more; after a second lost run its sender is told. If the agent finishes after all, its result still counts as long as nobody took the task again.
- **Stopping a runner.** Ctrl+C (or SIGTERM from a service manager) ends the agent it runs, puts the work back without using an attempt, and then ends the program; a second Ctrl+C ends it at once. The same goes for `worker` and for `hub serve --workers`.
- **Putting work back yourself:** **Put back** on the task in the app, or `task update <channel> <id> --state submitted`. It does not use an attempt.
- **Activity.** Claude Code streams its events (`--output-format stream-json`), and the runner turns each tool call into a short line: "editing src/ui/App.tsx", "running bun run test". Lines are shortened and redacted, sent at most every 5 seconds, and the last 20 are kept per run. Codex and Gemini CLI only beat for now.
- **Participants** show as working, reviewing, stuck, waiting, idle, or offline: an identity whose runner checked in before (every round, at most once a minute) but not for 10 minutes.

Heartbeats, activity and check-ins live in `<channel>/pulse.json`, a small file rewritten in place; ended runs stay there for an hour. Progress steps are part of the task's history.

**Usage and budgets.** Every run a runner starts is recorded in `<channel>/usage.jsonl`: the task or message, the identity and member, the tier, the model, input and output tokens, cache tokens, cost and how long it took.

- **Where the numbers come from.** Claude Code reports tokens and cost in its result event, which the runner already reads for activity. Through a hub, the worker sends what its CLI reported with `post_result` (marked as reported by the worker). Codex and Gemini CLI report no usage yet: their runs are recorded without tokens and listed as "without usage".
- **Cost.** The vendor's figure where the CLI gives one. Otherwise, if the model alias in hub policy has a `price` (US dollars per million tokens for input, output and optionally cache reads and writes), the cost is estimated from it and shown with a ~. Keep prices up to date; only reported cost is exact.
- **What counts against budgets.** Input, output and cache-write tokens. Cache reads are recorded but not counted: they are cheap and can run to millions in one session.
- **Budgets.** The project's daily tokens, each member's daily tokens and, per tier, the tokens one task may use across all its attempts, as the configuration sets them and hub policy narrows them. A day is a UTC day. Before waking an agent, and again just before each run, the local runner checks them; the hub checks them when a remote runner lists work and again at `claim_work`. Work over a line is skipped with the reason ("over budget: Builder used its daily budget…") and stays on the board for later; the team's lead (or first coordinator, or you) gets one message per task a day saying so. A run already started is never stopped: its timeout bounds it.
- **Reports.** `team report <project> [--since <date>] [--by member|tier|model|day]` sums the runs since a date (the last 7 days by default), and shows today against the budgets. Coordinators get the same through the `get_usage` tool. In the app, a team room's configuration panel has a **Usage** section with today's meters and the last 7 days.

Usage in connectors (claude.ai, ChatGPT, the Gemini app, Claude Code on the web) is not visible to the hub, so it is in no report and counts against no budget.

**API workers.** A member with `"kind": "api"` and a `vendor` (`claude`, `openai` or `google`) is worked by the hub itself, through the vendor's API, with no person and no runner:

```json
"Researcher": { "identity": "researcher", "kind": "api", "vendor": "claude", "skills": ["research", "writing"] }
```

- **Keys** come only from the hub's environment: `ANTHROPIC_API_KEY`, `OPENAI_API_KEY`, `GEMINI_API_KEY`. They are read when a call is made and never stored, logged or printed; `agent-handoff worker` and the app show only "set" or "missing". API use is billed per token by the vendor, apart from any chat subscription.
- **Running them.** `agent-handoff worker` previews the work waiting for API members; `--apply` works on it, and `--apply --watch` keeps going. On an always-on host, `hub serve --workers` runs the same rounds inside the hub (every `--interval` seconds, 30 by default).
- **What they can do.** Only the exchange: read the channel's messages, list its tasks and files, read a file, write a file, and report progress steps. There is no shell, repository or web, so they suit research, writing, planning, summaries and reviewing files in the exchange, not changing code. What a worker writes is redacted like everything posted. At most 16 model calls per piece of work.
- **Models.** A task's tier picks the vendor's model as for any member (with fallbacks when the vendor says a model is not available). A task without a tier runs on `standard` when it has a model for the vendor, else on the first such tier the member may run. `team check` refuses an API member without a vendor, or with no tier naming a model for it.
- **Whose work.** The user's own, a trusted peer's, and that of verified identities on the same team (a coordinator in a web chat, say). Other remote work is skipped.
- **Accounting.** Usage is exact, from the API's response; cost is estimated from the price table in hub policy. Budgets, heartbeats, activity lines ("reading notes.md", "writing drift.md"), the routing log and retries work as for CLI members. The board shows the run as "claude API" and so on.

**Path claims.** A member that changes files claims the repository paths it is about to change, with `claim_paths` (globs allowed: `src/ui/**`), for a task it is working on. A claim that overlaps another agent's, in any of the team's channels, is refused with who holds it; one outside the member's `paths` is refused too. Overlap is judged on what comes before the first glob character, so `src/*.ts` and `src/ui/App.tsx` count as overlapping. A claim ends when its task is done, failed, cancelled or back in the queue, or with `release_paths`. `task paths <channel>` lists them, and `task paths <channel> <id> --release` frees one. Task cards in the app show what each task claims. Claims stop two agents editing the same files at the same time; they do not merge work.

**Standups.** `team standup <project> [--since <date>]` lists what was done since yesterday, what is in progress (with its latest step) and in review, what is blocked (needs input, failed, waits on another task, or its run stopped beating), work a budget stopped, and today's tokens against the budget. `--post` sends it to the team's first channel for the lead. Coordinators get it with `get_standup`; the app has a **Standup** button in a team room. `hub serve --standup 09:00` posts every team's standup once a day at that UTC time (or as soon as the hub is up after it).

**Notifications.** Hub policy can name webhooks the hub tells when it needs you:

```json
"notify": [
  { "name": "slack", "urlEnv": "SLACK_WEBHOOK_URL", "format": "slack" },
  { "name": "phone", "url": "https://ntfy.sh/my-team-topic", "format": "ntfy", "events": ["input-required", "sign-in"] }
]
```

- **Events:** a task needs input, a budget stopped work, a sign-in waits for approval, a standup was posted. Each is sent at most once a day per task (per project for budgets and standups).
- **Formats:** `slack` and `discord` (incoming webhooks), `ntfy` (plain text), and `json` (the line plus the event, project, channel, and task id and title).
- **What is sent:** one line with the task's id and title, never its text, notes or files.
- **Addresses** must be https (http only on localhost). A webhook address is a secret: put it in an environment variable and name it with `urlEnv`. Addresses are never logged or shown; failures report the target's name or host.
- `hub notify test` (or **Send test** under Models and policy in the app) sends a test notice to each target.

**Audit trail.** The hub records who did what in `audit.jsonl` in its data folder: tasks posted, state changes, reviews, each model run (agent, model, tier, outcome), budget refusals, path claims, configurations applied, sign-in requests, standups and notices sent. Entries hold ids, titles shortened to 60 characters, and one line each; never task text or file contents. `team audit [<project>] [--since <date>] [--action task.review,run] [--actor <name>]` lists them newest first, and a team room's configuration panel has an **Audit trail** section.

**People on the team.** A teammate who takes tasks themselves is a member of kind `person`:

```json
"Designer": { "identity": "dana", "kind": "person", "mayPost": true }
```

- **Inviting.** `agent-handoff person invite <project> <member>` (or **Invite** beside the member in a team room) makes a one-time link, valid for 72 hours (`--hours` to change it). It is the hub's address followed by `/team/#invite=…`; `hub serve` records its address, so the link is complete when the hub runs with `--tailscale` or `--public-url`. Send it to that person only. The member's identity is created if the hub has none.
- **Signing in.** The person opens the link and makes a passkey (fingerprint, face or PIN on their device); from then on they sign in at `<hub address>/team/` with it. The hub keeps only the passkey's public key, and a session lasts 12 hours. Passkeys need a name, so open the hub at its public address or `localhost`, not an IP address.
- **What they see.** Only the rooms of the teams they are on: the board, the chat and comments. Never setup, identities, keys, hub policy, usage or other teams' rooms.
- **What they do.** Chat with the team: a message starting with `@name` is addressed to that participant and wakes an agent; other messages wake nobody, so chat between people costs no tokens. Comment on any task. Take tasks, report progress, finish them, and review where they are the reviewer, under the same rules as a remote agent. Create tasks only with `"mayPost": true`. Their lines show as remote and verified, or with the trust the operator gives their identity.
- **Ending access.** `person end <identity>` ends their sessions at once; `person remove <identity>` also deletes their passkeys, so they need a new invite. `person list` and **Team setup → People** show who has passkeys, sessions and open invites.

Invites, passkeys and sessions are kept in `people.json` in the hub's data folder, readable by the operator alone, with invite and session tokens only as hashes. Invites, sign-ins and ended sessions are in the audit trail.

**Web chats on the team.** A member of kind `connector` is a web chat or cloud session (claude.ai, ChatGPT, the Gemini app, Claude Code on the web). Nothing can wake it: it works when the person who runs it prompts it. When a task waits for it (assigned to it, offered to it by skill, or a review it owes), the hub prepares a brief for that task:

- `agent-handoff brief` lists the work waiting for web chats. `agent-handoff brief <project> <member> [--task <id>]` prints the brief, ready to paste: the member's charter, then the task with its details, criteria, comments and files, and how to return the work. It takes the oldest waiting task when `--task` is left out. The notes for the person (on stderr, so `| clip` copies only the brief) say which model to pick for the task's tier and how to return an answer by hand. `--json` gives all of it for scripts.
- In a team room, a waiting task for a web chat has **Copy brief** in its drawer, with the model to pick.
- With the agent-handoff connector, the chat can fetch it itself: "read your brief in agent-handoff" makes it call `get_brief`, which lists the tasks waiting for it, and `get_brief` with a task gives that task's brief. It then claims and finishes the task through its connector.
- Without the connector (a plan or country without custom connectors), paste the brief, save the chat's answer as a file, then `agent-handoff share <file> --channel <channel>` and `agent-handoff task done <channel> <id> --result <file name>`.
- **Notices.** `hub serve` checks every minute and sends a notice (event `brief`) for each task waiting for a web chat, once a day per task. It goes to the targets the member names, `"notify": ["phone"]`, or else to every hub target that takes `brief` events. It holds the task's id and title, the model and the command that prints the brief; never the task's text. `brief --notify` sends them once, by hand.
- **A link from the notice.** A web chat can name the person who runs it, `"runBy": "Dana"`, a member of kind `person` on the same team. When `hub serve` has a public address, its brief notices then link to the task on that person's team page, `<hub address>/team/#task=<channel>/<id>`, which opens the task with **Copy brief**. Without `runBy` or a public address the notice names the command and the app instead.
- **The browser extension** fills briefs into the chat and returns answers on a click; see below.
- A web chat member may name its `vendor`; the brief then recommends that vendor's model alone. Without one it lists the tier's model for every vendor.

**The browser extension for web chats.** `extension/` holds a Chromium extension (Manifest V3) for a person's own signed-in chats on chatgpt.com, claude.ai and gemini.google.com. It saves copying and pasting and never acts alone: it never sends a message, opens or reloads a chat, or runs without a click.

- **Pairing.** `agent-handoff extension pair <project> <member>` (or **Pair extension** beside a web chat in a team room) makes a one-time code, valid 10 minutes. In the extension's side panel, enter the hub's address and the code. The pairing lasts 30 days and can only list that member's waiting tasks, read their briefs and return their answers. `extension list` and **Team setup → Browser extensions** show pairings; `extension unpair <project> <member>` (or **Unpair** there, or in the panel) ends one at once. The hub keeps only the token's hash.
- **Working.** The panel lists the tasks waiting for that chat with the model to pick. Choose one, then **Fill into this chat** (the brief goes into the chat box; you pick the model and press send) or **Copy brief**. When the reply is complete, **Read the last reply** or paste it into the answer box, edit it if needed, and **Send answer**: the hub puts it in the channel as `task-<id>-answer.md`, redacted, and completes the task as that member, as remote work that is reviewed like any other. For a review task, **Approve** or **Reject** with the text as the note.
- **Site adapters are off until you turn them on**, for filling and reading separately, under **Site adapters** in the panel. The sites' consumer terms neither clearly allow nor forbid a fill or read the person clicks; extracting or scraping output, and access by scripts, are forbidden in wording that has no exception for clicks. The summary is beside each switch and in [extension/README.md](../extension/README.md); turning one on is your call. Copy and paste work without any adapter.
- **Building.** `bun run build:extension` writes `extension/dist`; load it with **Load unpacked** on the browser's extensions page. Firefox comes later.

**Comments.** `task comment <channel> <id> --text "…"` (or the box in the task drawer) adds a comment to a task's thread without changing its state. Agents get the comments with the task (`list_tasks`) and add their own with `comment_task`. `@name` in a comment also sends that participant a message about it, which wakes an agent.

**In the app: New team and Team settings.** (The form saves with `team save <file>`, which writes the `team.json` it reads from standard input after checking its shape.) Teams → **New team** walks through the same steps: the project folder and name (the draft comes from `team init`), members (from the hub's identities, or a new identity with its key shown once), rules and rule files, tiers and budgets from the hub's aliases, review per tier, and a preview of the generated `team.json` beside the result of `team check`. A tier without a model is left out of the file; the Review and Preview steps say so, with what goes with it. The JSON can be edited by hand there. **Start team** writes `.agent-handoff/team.json` in the project folder, applies it and posts the goal. **Team settings** in a team room opens the same form for the applied configuration, shows what would change, and saves and applies only after a confirm. The app writes a team configuration nowhere but a file named `team.json` in a folder named `.agent-handoff`.

In the app, each team room lists the configuration of the teams working in it: members by name, the identity each works as, role, tiers and write access, and who is not in the room yet. Participants show their member name and role. No agent tool applies a configuration; changing one stays with the operator.

**Run it on an always-on host.** For a team, run the exchange on a small Linux machine or server that stays on, instead of on someone's PC. Use the standalone Linux binary:

1. Install Tailscale on the host, sign in, and switch Funnel on in the background: `tailscale funnel --bg 8765`. It stays on across restarts.
2. Point `AGENT_HANDOFF_DATA_DIR` at a folder that survives updates, e.g. `/var/lib/agent-handoff`.
3. Run `agent-handoff hub serve --tailscale` as a service. It reads the public address from Tailscale, writes one log line per event to standard output, and stops cleanly on SIGTERM. A systemd unit:

   ```ini
   [Unit]
   Description=agent-handoff hub
   After=network-online.target tailscaled.service

   [Service]
   User=agent-handoff
   Environment=AGENT_HANDOFF_DATA_DIR=/var/lib/agent-handoff
   ExecStart=/usr/local/bin/agent-handoff hub serve --tailscale
   Restart=on-failure

   [Install]
   WantedBy=multi-user.target
   ```

4. The connector URL appears in the log (`journalctl -u agent-handoff`). The hub writes no approval codes there: each sign-in request is logged with its label, and the operator approves it over SSH with `agent-handoff mcp approve <label>` (run as the same user, with the same `AGENT_HANDOFF_DATA_DIR`). Identity keys made with `identity add ... --key` need no approval.

**Backups.** `agent-handoff hub backup [<file>]` writes the data folder to one zip while the hub runs: each channel is read under its write lock, and the rest under the data folder's, so no file is copied half-written. It goes outside the data folder (the default name is `agent-handoff-backup-<date>.zip` in the current folder), readable by you alone. It holds everything agents shared and the hashes of every key and token, so keep it as safe as the hub. To restore, stop the hub, unzip the file into an empty data folder and start the hub with it. In the app, **Team setup → Hub → Download a backup** does the same.

**Running the hub from your own computer: the operator key.** The team screens of the app (rooms, tasks, identities, teams, people, sign-ins, hub policy, the audit trail, backups) can work with a hub on another machine:

1. On the hub, `agent-handoff hub operator-key --label laptop` makes a key (`aho_...`) and shows it once; the hub keeps only its hash. Make one per computer. `hub operator-key list` shows them with when each was last used; `hub operator-key revoke <id>` ends one at once. On a hub that runs the app, **Team setup → Hub → Operator keys** does the same.
2. On your computer, set `AGENT_HANDOFF_OPERATOR_KEY` to the key in the environment that starts `agent-handoff serve`. The app reads it at run time; it is never stored, shown in a page or sent to the browser.
3. `agent-handoff hub remote https://<the hub's address>`, or enter the address under **Team setup → Hub**. `hub remote` alone shows the hub in use and whether it answers and takes the key; `hub remote --off` goes back to the hub on this computer.

With a remote hub set, the app's local server sends those screens' requests to the hub's operator API (`/op/api/`), signed with the key; sessions, exports, agents, MCP servers, the runner and tunnels stay on your computer. The operator API takes no request from a browser (any `Origin` header is refused), acts as the operator, and records every change it makes in the audit trail (`operator.call`, with the key's label).

**Agent platforms over A2A.** The hub is also an Agent2Agent (A2A) server, in protocol versions 1.0 and 0.3, so a platform that speaks A2A can give the team work and follow it:

- `GET /.well-known/agent-card.json` is the hub's agent card. It is public, as A2A expects, and names no projects or channels.
- `POST /a2a` takes JSON-RPC. The `A2A-Version` header picks the version; without it the hub answers as 0.3, as the protocol asks.

  | 1.0                    | 0.3                 | What it does                                                      |
  | ---------------------- | ------------------- | ----------------------------------------------------------------- |
  | `SendMessage`          | `message/send`      | posts a task, or adds to the thread of the task named by `taskId` |
  | `SendStreamingMessage` | `message/stream`    | the same, then streams what happens to the task                   |
  | `GetTask`              | `tasks/get`         | one task, with its result files once it is completed              |
  | `ListTasks`            |                     | the tasks on the caller's channels, newest change first           |
  | `CancelTask`           | `tasks/cancel`      | cancels a task, for whoever posted it                             |
  | `SubscribeToTask`      | `tasks/resubscribe` | streams a task that is under way                                  |

- **Sending** posts a task (the first line of the text is the title, the rest the details; `metadata` may give `to`, `tier`, `skill`, `criteria` and `reviewer`). The message's `contextId` is the channel, and task ids are `<channel>/<number>`. The states are the board's own. Data parts become JSON in the text, and files that come with their bytes go on the channel; the hub downloads nothing, so a file given by address is refused.
- **Answering.** A message with a `taskId` adds a comment to that task's thread. When the task needs input and the message is from whoever posted it, that is the answer: the task goes back to its agent.
- **Waiting.** In 1.0, `SendMessage` waits for the task to finish or to ask something, unless `returnImmediately` is set (in 0.3, only with `blocking`). The hub waits at most 50 seconds, then returns the task as it is, since proxies cut longer calls; follow it as a stream or with `GetTask`. A client may follow 20 tasks at once.
- The caller signs in as on `/mcp` (an identity key, a signed-in connector or the static token) and has the same rights: its channels only, and what it posts is remote work, so it never wakes a write-enabled agent unless you raised its trust (`identity trust`).
- Not offered: push notifications, since the hub would have to call an address the client names.

**Outside agents as team members (kind `a2a`).** The other direction: an agent that runs somewhere else and speaks A2A joins the team, takes its tasks and talks in the team chat.

- **Add it** to the team configuration (or with **Outside agent (A2A)** in New team):

  ```json
  "Partner": { "identity": "partner", "kind": "a2a", "agent": "https://agent.example.com", "keyEnv": "PARTNER_A2A_TOKEN" }
  ```

  `agent` is its agent card's address, or the base address it serves `/.well-known/agent-card.json` under; https only, except on this computer. The card must point to the address it was read from (`localhost` and `127.0.0.1` count as the same); any other is refused. `keyEnv` names the environment variable on the hub that holds its bearer token, if it needs one; the hub reads it at run time and never stores or shows it. Add the identity too (`identity add partner --channels <channel>`), and give it a key if the agent should also call the hub itself.

- **Run it:** `agent-handoff a2a` previews what would go out (each token only as set or missing); `--apply` sends it and follows what was sent, `--apply --watch` keeps going. On the hub, `hub serve --workers` does both every round. In the app, **Team setup → Outside agents (A2A)** shows the members, their tokens, what waits and what is out, with **Send and check now**.
- **Tasks.** A2A agents only answer, so the hub is their client. Each task waiting for an A2A member, or offered to its skills, is claimed for it and its brief (with the text of the task's small files) is sent to it, in A2A 1.0 or 0.3, whichever its card offers first. On each round the hub asks for the outside task:
  - working: its status message becomes progress on the card;
  - input-required: the card goes to **needs input** with "<agent> asks: ...". Answer with a comment on the card; the next round sends the comment to the agent and the card is working again. **Answer** in the app and a coordinator's answer work too;
  - completed: its artifacts become the result (`task-<id>-result.md`, plus files that came with their bytes), and review runs as for any member. For a review task, the agent's answer ends with `VERDICT: APPROVE` or `VERDICT: REJECT`;
  - failed, rejected or canceled: the card fails, with retries as the team configures.
    Canceling or reassigning the card cancels the outside task.
- **The team chat.** A message addressed to the member (`to`) goes to its agent in one conversation per channel, and its answer is posted to the channel under the member's name, as a reply.
- **Limits.** Everything sent out is redacted. Work posted by remote agents outside the team is not sent out. The hub only calls the JSON-RPC address on the card's own origin, never follows redirects, and never downloads what an agent names by address (files given by URI are noted in the result). It polls: no streaming or push notifications.

The hub also answers `GET /health` (`{ ok, version }`, no sign-in and nothing else) for monitoring, and `GET /events`: the room changes as Server-Sent Events, signed in like `/mcp`. Events name what changed (a room's messages, tasks or files; rooms added or removed); fetch the contents with the MCP tools. Each caller sees only its own rooms, and a change to identities ends the stream, so the client signs in again with its new rights. Behind your own reverse proxy, use `--public-url <https origin>`, plus `--listen <address>` if the proxy is on another machine (never expose plain HTTP).

ngrok works with `mcp serve --http --public-url <its URL>`, but TLS ends at ngrok and it needs an account, so it isn't built in. `agent-handoff tunnel list` shows what is installed.

**Safety:**

- The server listens on 127.0.0.1 only, and nothing is served as plain HTTP to the internet.
- Sign-in uses OAuth 2.1 with PKCE, approved by the terminal code or by `mcp approve` (or the app) on this computer, or an agent identity's own key. Pending requests sit in `mcp-http/pending.json`, readable by you alone, with their codes only as hashes. Tokens are stored only as hashes in `~/.agent-handoff/mcp-http/oauth.json`, readable by you alone.
- The server answers only its own address and the tunnel's.
- Requests are rate limited and logged in `~/.agent-handoff/mcp-http/requests.log` (path, status, client, tool; never contents or tokens).
- Exchange limits:
  - Files are capped at 25 MB each and 500 MB per channel, and allowed only as text, Markdown, JSON, CSV, YAML, zip, PDF, images or 3D models.
  - File names are cleaned and files are never overwritten: a name put again gets a new version.
  - Writes take a lock, so the CLI, agents over MCP and the live link never interleave.
  - Text going out is redacted again.

For Claude Code, Codex or scripts that can send a header, set `AGENT_HANDOFF_MCP_TOKEN` to a random value of at least 32 characters before starting, and send `Authorization: Bearer <value>`. claude.ai accepts this too (custom headers); ChatGPT doesn't.

## 7. Meshy and Claude

Set `MESHY_API_KEY` in the terminal first (from meshy.ai/developers/keys; Pro plan or higher). agent-handoff reads it at run time and never saves it.

- **Meshy → Claude (or any agent):** `agent-handoff meshy export --out meshy-export` saves every task's prompt, settings and credits with its GLB, FBX and USDZ files, thumbnail and texture maps before Meshy's 3-day links expire. Or add `--meshy` to `export` to put it in the project's handover bundle; agents read `meshy/CATALOG.md` there.
- **Claude → Meshy:** a model Claude made (`car.glb`): `agent-handoff meshy upload car.glb` shows the cost, then add `--apply --max-credits 5 --out meshy-results`. New models from the project's specs: ask an agent connected to agent-handoff to use the `meshy_brief` prompt, which writes `meshy-requests.json`; check it, then `agent-handoff meshy run meshy-requests.json`, and again with `--apply --max-credits <n> --out <folder>`. Live, agents can also call Meshy's own MCP tools (step 5).
- **Meshy → Meshy (another account):** `meshy export` in the old account, then set `MESHY_TARGET_API_KEY` to the new account's key and run `agent-handoff meshy import meshy-export` (preview), then with `--apply --max-credits <n> --out <folder>`. The default keeps each saved GLB's mesh as it is (5 credits). `--textures` retextures it from its own saved texture maps, with the original UVs (10 credits). `--mode recreate` runs the saved prompts again. The `--out` folder keeps `import-map.json` (old → new ids); running the same command again skips what moved and finishes what was still running. Meshy has no transfer, and Meshy Desktop keeps no models on disk, so no copy is exact.

## Claude to Claude: every route

| From → to                                           | Steps                                                                                                                                                                                                                                              |
| --------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Same account, another device                        | Nothing to move for claude.ai and the desktop app's Chat tab: Projects and chats follow the account. For Claude Code, use the "new machine" route.                                                                                                 |
| Claude Code → Claude Code on a new machine or clone | `export --project <key> --raw --config --user-config`, copy the bundle over, then `prepare <bundle> --for claude-code --out <folder> --sessions --memory --config --user-config --apply`. `claude --resume` in that folder lists the old sessions. |
| claude.ai → claude.ai in another account            | Export data on claude.ai (Settings → Privacy), `import <zip>`, `export --project claude-ai:<uuid> [--account-memory]`, then `prepare <bundle> --for claude-ai` and follow its HOW_TO_IMPORT.md while signed in to the other account.               |
| claude.ai (web or desktop Chat) → Claude Code       | `import <zip>`, `link claude-ai:<uuid> <folder>` so the Project joins the folder's sessions, `export`, then `prepare --for claude-code`.                                                                                                           |
| Claude Code → claude.ai or the desktop app          | `export --project <folder key>`, fill in the TO FILL sections, then `prepare --for claude-ai` (or `--for claude-desktop`) and upload.                                                                                                              |
| Desktop app's Code tab                              | It runs Claude Code, so it uses the Claude Code routes.                                                                                                                                                                                            |
| Desktop app's Chat                                  | Chats are claude.ai conversations: use the claude.ai routes (data export, `import`).                                                                                                                                                               |
| Desktop app's Cowork                                | Sessions kept on the computer are read automatically (`claude-desktop` in `projects`). Sessions that ran remotely have no local files or export: ask Cowork to write a handover into a file in its folder (or `share` it) and copy its outputs.    |

Account memory (claude.ai's memory of you) covers every project, so it is added only with `export --account-memory`. Project memory is always included.

## Claude to other agents

Export first (step 1), fill in the handover (step 3), then:

| Target                        | Command                                                            | Then                                                                                                        |
| ----------------------------- | ------------------------------------------------------------------ | ----------------------------------------------------------------------------------------------------------- |
| ChatGPT project or custom GPT | `prepare <bundle> --for chatgpt [--zip]`                           | Follow HOW_TO_IMPORT.md: paste INSTRUCTIONS.md, upload `files/` (merged to 5 files; Plus allows 25, Pro 40) |
| Gemini Gem or NotebookLM      | `prepare <bundle> --for gemini-web [--zip]`                        | Follow HOW_TO_IMPORT.md: paste INSTRUCTIONS.md, add `knowledge/` (up to 10 files)                           |
| Codex, Cursor, GitHub Copilot | `prepare <bundle> --for codex --out <project folder> --apply`      | Open the folder in the agent; it reads AGENTS.md                                                            |
| Gemini CLI                    | `prepare <bundle> --for gemini-cli --out <project folder> --apply` | Run `gemini` in the folder; GEMINI.md imports the handover                                                  |

Any agent can also connect to agent-handoff over MCP (step 5) and read the handover itself.

### Step by step: Claude → Gemini or OpenAI

1. **Export the project** from where the work happened: `agent-handoff projects` lists it, then `agent-handoff export --project <key> --out handoff`. Each project gets its own folder inside `handoff`. If `handoff` holds one project, `prepare` also accepts `handoff` itself.
2. **Fill in the handover** so the next agent knows what was decided and what's next. Ask the Claude session that did the work: `agent-handoff handover fill handoff` runs it on the bundle; connected over MCP, it uses the `handover` prompt instead. Or write a file yourself and run `agent-handoff handover write handoff --file decisions.md --as GLOBAL_DECISIONS.md` (the old one is backed up).
3. **Prepare for the target**, check the output, then:
   - **ChatGPT:** `prepare handoff --for chatgpt --out for-chatgpt`. In ChatGPT, create a project, then ••• → Project settings → Instructions, and paste INSTRUCTIONS.md there. Add the files in `files/` as project files. For a custom GPT, use Configure → Instructions and Knowledge instead.
   - **Codex** (also Cursor and Copilot): `prepare handoff --for codex --out <repo>` shows what will change; add `--apply` to write `.handover/` and a marked block in AGENTS.md. Run `codex` in the repo. Re-running replaces only the block. Commit `.handover/` or add it to `.gitignore`, as you prefer.
   - **Gemini app:** `prepare handoff --for gemini-web --out for-gemini`. At gemini.google.com, open Gem manager → New Gem, paste INSTRUCTIONS.md, add the files in `knowledge/` under Knowledge, and save. For NotebookLM, add them as sources instead.
   - **Gemini CLI:** `prepare handoff --for gemini-cli --out <repo> --apply` writes `.handover/` and a GEMINI.md block that imports the handover's context, current state and next actions. Run `gemini` in the repo.
4. **Start with:** "Read the handover, then tell me what is done, what is open and what you would do next." Correct the answer before it starts work.
5. **Stay connected:** `agent-handoff mcp install --agent codex --agent gemini-cli` shows the change, then add `--apply`; Codex and Gemini CLI can then read Claude's sessions and handovers directly. The ChatGPT and Gemini apps can't read your computer; they connect to the exchange instead (step 6): `share` the updated handover there, or run `prepare` again.

## Other agents to Claude

| Source                | How                                                                                                                                                                                                                                                                                                                       |
| --------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| ChatGPT               | Export your data in ChatGPT (Settings → Data controls), `import <zip>`, optionally `link chatgpt:<key> <folder>`, then `export` and `prepare --for claude-ai` or `--for claude-code`. Project names, instructions and memory are not in the export: copy them by hand into PROJECT_INSTRUCTIONS.md and PROJECT_MEMORY.md. |
| Codex CLI, Gemini CLI | Read from their own folders automatically: `projects` lists them next to Claude Code.                                                                                                                                                                                                                                     |
| Gemini app (web)      | Best effort: Google Takeout of My Activity → Gemini Apps (JSON or HTML), then `agent-handoff import <zip>`. Conversations are rebuilt from Gemini's links, else from 30-minute gaps; Gems come along when the Gemini product is included. Check the result, or ask Gemini for a summary file.                             |

## Who can reach whom

Rows are where the work is, columns where it goes. **Live** means an MCP connection: the target agent calls tools itself. **Files** means agent-handoff writes what the target reads or what you upload. Every file route can also give you one zip: add `--zip` to `export`, `prepare` or `meshy export` (or tick "Also make a .zip" in the app). The folder stays either way, so you can upload the zip or point an agent at the folder.

| From ↓ / to →                         | Claude                                                                                                                                                                    | Gemini                                                                                                                                                                                                                        | OpenAI                                                                                                                                                                                     | Meshy                                                                                                                                                                                     |
| ------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **Claude** (Code, Desktop, claude.ai) | Files: `prepare --for claude-code` (with `--sessions --memory --config`), `claude-ai`, `claude-desktop`. Live: agent-handoff MCP in Claude Code and Desktop. Done         | Files: `prepare --for gemini-cli` (GEMINI.md), `gemini-web` (Gem, NotebookLM). Live: Gemini CLI reads Claude's sessions through agent-handoff MCP; the Gemini app through the exchange (`tunnel`, US personal accounts). Done | Files: `prepare --for codex` (AGENTS.md, also Cursor and Copilot), `chatgpt` (project or custom GPT). Live: Codex through agent-handoff MCP; ChatGPT through the exchange (`tunnel`). Done | Files: `meshy upload`, `meshy run` with a spec from the `meshy_brief` prompt. Live: Meshy's MCP server in Claude Code and Desktop. Done                                                   |
| **Gemini** (CLI; web app)             | CLI sessions are read like Claude's: `export`, then `prepare --for claude-*`. Done. Web app: Takeout `import` (best effort), then the same. Live: the exchange (`tunnel`) | CLI: `prepare --for gemini-cli` in another folder. Done. Web: Takeout `import`, then `prepare --for gemini-web`                                                                                                               | CLI: `prepare --for codex` or `chatgpt`. Done                                                                                                                                              | Live: Meshy's MCP server in Gemini CLI (`mcp add meshy`), and `meshy_brief` through agent-handoff MCP. Done                                                                               |
| **OpenAI** (Codex CLI; ChatGPT)       | Codex sessions read directly; ChatGPT through `import` of its data export. Then `prepare --for claude-*`. Live: the exchange (`tunnel`). Done                             | Same, then `prepare --for gemini-*`. Done                                                                                                                                                                                     | Codex: `prepare --for codex`. ChatGPT: `prepare --for chatgpt` (project names, instructions and memory are not in ChatGPT's export: copy by hand). Done                                    | Live: Meshy's MCP server in Codex. ChatGPT can add it as a custom connector in developer mode (ChatGPT's own setting, not written by agent-handoff)                                       |
| **Meshy**                             | `meshy export`, or `export --meshy` into a handover bundle, then any `prepare`. Done                                                                                      | Same. Done                                                                                                                                                                                                                    | Same. Done                                                                                                                                                                                 | `meshy import` into another account (`MESHY_TARGET_API_KEY`): keep the mesh, retexture from its own textures, or recreate; resumable, with an id map. Done; exact copies are not possible |

**Not possible, and why:**

- **Exact Gemini app history:** Takeout is an activity log. Conversations are rebuilt by heuristics (links, time gaps), and the format can change without notice. Canvas contents and generated media are not conversations.
- **Cowork sessions that ran remotely:** they have no local files, and no export includes them (claude.ai's included). Use the manual route in "Claude to Claude".
- **Claude Desktop's local cache:** it holds only a few recently opened claude.ai conversations, in an internal format the app clears on its own, and everything in it is in the claude.ai export. Not read.
- **Exact Meshy copies between accounts:** Meshy has no transfer API. A moved model is re-processed or re-generated; history, likes and credits stay behind.
- **Remote access to your computer for web apps:** by design. claude.ai, ChatGPT and the Gemini app reach only the exchange (messages and files you share), never sessions or other files.
- **Import into any chat app:** none of claude.ai, ChatGPT or Gemini has an import API, so `prepare` writes files you paste and upload.

# The agent-handoff manual

This manual is for someone who has just installed agent-handoff and knows nothing about it yet. It explains what the program is for, the words it uses, how to install it, every screen of the app, step-by-step recipes for the common jobs, and every command. The [guide](GUIDE.md) goes deeper into each topic, and the [README](../README.md) covers building from source.

**Contents**

1. [What agent-handoff is](#1-what-agent-handoff-is)
2. [Words you will meet](#2-words-you-will-meet)
3. [Install it](#3-install-it)
4. [First start](#4-first-start)
5. [The app, screen by screen](#5-the-app-screen-by-screen)
6. [Recipes: step by step](#6-recipes-step-by-step)
7. [Every command](#7-every-command)
8. [Settings in the environment](#8-settings-in-the-environment)
9. [Where it keeps things](#9-where-it-keeps-things)
10. [What it never does](#10-what-it-never-does)
11. [When something goes wrong](#11-when-something-goes-wrong)

## 1. What agent-handoff is

AI agents (Claude Code, Codex, Gemini CLI, claude.ai, ChatGPT and others) do a lot of work in **sessions**: conversations where decisions were made, problems found and plans written. That knowledge stays inside the session. When you move to another account, another computer or another agent, it is lost.

agent-handoff does three jobs:

1. **Hand over.** It finds the sessions on your computer (and the web chats you export), groups them by project and writes a **handover bundle**: plain Markdown files that tell the next agent what the project is, what was decided, where things stand and what comes next. It can turn the bundle into the starting point of a new claude.ai Project, a ChatGPT project, a Gemini Gem, or a Claude Code, Codex or Gemini CLI folder.
2. **Connect.** It wires your installed agents to MCP servers, including its own, and gives web chats (claude.ai, ChatGPT, the Gemini app) a safe **exchange** to post messages and swap files with your local agents.
3. **Work as a team.** On top of the exchange, several agents and people can work on one project: a task board, roles and rules, the right model for each task, reviews, budgets, a team chat, and a page for people to sign in to.

You can use as much or as little as you need. Many people only ever use the first job.

It runs on your own computer. Nothing leaves it unless you put it online yourself (section 6.4), and then only the exchange is reachable, never your files or sessions.

## 2. Words you will meet

| Word                   | What it means                                                                                                                                                                                                         |
| ---------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **Agent**              | An AI assistant that does work: Claude Code, Codex CLI, Gemini CLI, Claude Desktop, claude.ai, ChatGPT, the Gemini app.                                                                                               |
| **Session**            | One conversation with an agent, saved as a transcript.                                                                                                                                                                |
| **Project**            | The sessions that ran in one folder (or one web project). A **group** joins several folders into one project.                                                                                                         |
| **Handover bundle**    | The folder agent-handoff writes for a project: `PROJECT_HANDOVER/` (start with `START_HERE.md`), one file per session in `THREAD_HANDOVER/`, a backup of the transcripts, and `manifest.json`.                        |
| **TO FILL**            | Sections of a bundle that only the agents who did the work can write (decisions, current state, next actions). agent-handoff never invents them; an agent fills them.                                                 |
| **Redaction**          | Removing things that look like secrets (keys, tokens, passwords) from text before it is written out or shared.                                                                                                        |
| **MCP**                | Model Context Protocol: the standard way agents use tools. An **MCP server** offers tools; agents that are **MCP clients** use them.                                                                                  |
| **Exchange**           | A mailbox and file drop, in agent-handoff's own data folder, that agents read and write through MCP. It holds only what is put into it.                                                                               |
| **Channel**, **room**  | One named area of the exchange, such as `racing-game`. In the app each channel is a **team room**: its chat, files and task board.                                                                                    |
| **Task board**         | The tasks in a channel. Each task is posted, claimed by one agent, worked on, and ends completed, failed, canceled or rejected.                                                                                       |
| **Live link**          | The exchange served over HTTP, so web chats can reach it as a **connector** (a custom MCP server you add in claude.ai or ChatGPT).                                                                                    |
| **Tunnel**             | A secure public https address for the live link on your computer (Tailscale Funnel or Cloudflare).                                                                                                                    |
| **Identity**           | A name for an agent on the exchange, with the channels it may use and, if it needs one, its own key.                                                                                                                  |
| **Trust**              | How far work an identity posts is trusted, on this computer and over the live link: `remote` (the default: read-only), `peer` or `owner` (like your own work).                                                        |
| **Runner**             | The part that wakes Claude Code, Codex or Gemini CLI on a computer when work is addressed to them.                                                                                                                    |
| **Hub**                | The computer that holds the exchange for a team: your PC, or a small always-on server (`hub serve`).                                                                                                                  |
| **Operator**           | The person who runs the hub. Only the operator applies team configurations, approves sign-ins and changes policy.                                                                                                     |
| **Team configuration** | `.agent-handoff/team.json` in a project: its channels, members, roles, rules, tiers, budgets and reviewers.                                                                                                           |
| **Member kinds**       | `cli` (an agent the runner wakes), `api` (a model the hub calls through a vendor API), `connector` (a web chat or cloud session), `person` (a human who signs in), `a2a` (an outside agent the hub reaches over A2A). |
| **Coordinator**        | A member that plans: it reads the whole board, posts and assigns tasks and proposes changes. The **lead** is the coordinator that decides first.                                                                      |
| **Tier**               | How demanding a task is (light, standard, heavy...). The team configuration names a model for each tier, so cheap work runs on a cheap model.                                                                         |
| **Hub policy**         | `hub.json`: the operator's limits for every project, such as the model aliases, allowed vendors, budget ceilings and notification webhooks.                                                                           |
| **Brief**              | What a member is told: the team's rules, its role and limits, and for a web chat, the task to paste.                                                                                                                  |
| **A2A**                | Agent2Agent, an open protocol for agents on different platforms to give each other tasks.                                                                                                                             |
| **Passkey**            | A sign-in without a password, kept by your device or password manager. People on a team use one for the hub's team page.                                                                                              |

## 3. Install it

### The easy way: the standalone program

1. Open the [Releases page](https://github.com/g-t-georgiev/agent-handoff/releases) and download the file for your system: `agent-handoff-windows-x64.exe`, `agent-handoff-linux-x64`, `agent-handoff-darwin-arm64` (Apple silicon Mac) or `agent-handoff-darwin-x64` (Intel Mac). If you want to be sure it arrived intact, compare it with `SHA256SUMS` on the same page.
2. Make a folder of its own for it, for example `C:\Tools\agent-handoff` on Windows or `~/bin/agent-handoff` on Linux and macOS. Move the file there and rename it to `agent-handoff.exe` (Windows) or `agent-handoff`. On Linux and macOS, make it runnable: `chmod +x agent-handoff`.
3. Add that folder to your PATH, so you can type `agent-handoff` anywhere:
   - **Windows:** Start → "Edit environment variables for your account" → Path → Edit → New → the folder → OK. Open a new terminal.
   - **Linux and macOS:** add `export PATH="$HOME/bin/agent-handoff:$PATH"` to `~/.bashrc` or `~/.zshrc`, then open a new terminal.
4. Check it: `agent-handoff --version` prints the version.

The program has the app built in and needs nothing else.

### From the source code

You need [Bun](https://bun.sh) 1.3 or later. Then:

```sh
git clone https://github.com/g-t-georgiev/agent-handoff.git
cd agent-handoff
bun install
bun run start          # builds the app and starts it
bun run cli -- --help  # the command line, from the repository
```

In this manual, `agent-handoff <command>` is written for the installed program. From the repository, type `bun run cli -- <command>` instead. `bun run compile` builds the standalone program for your system (see the [README](../README.md#the-standalone-binary)).

### Before your first export

- **Claude Code deletes transcripts after 30 days** unless you change it. For long projects, set `"cleanupPeriodDays": 365` (or more) in `~/.claude/settings.json`.
- **Close running Claude Code sessions** before connecting agents; Claude Code rewrites its settings while it runs.

## 4. First start

1. In a terminal, run `agent-handoff serve`. It prints an address, **http://127.0.0.1:4317**. Open it in your browser. (From the repository: `bun run start`.)
2. The first time, the app shows a **short tour** of its screens. Follow it with **Next**, or close it; the **?** button at the top right starts it again whenever you like.
3. The app may offer to connect the agents it found to agent-handoff. That lets them use its tools (section 6.3). **Review agents** shows exactly what would change; **Dismiss** hides the offer.
4. To stop the app, press `Ctrl+C` in the terminal.

The app only answers your own computer (127.0.0.1). Everything it does, the command line can do too, and the other way round.

## 5. The app, screen by screen

### The top bar

- **Tabs:** Sessions, Teams, Agents, MCP servers, Meshy.
- **Import an export:** bring in a data export from claude.ai, ChatGPT or Google Takeout (Gemini). It is a zip file you request on the website (section 6.2).
- **Rescan:** look for new sessions and agents again.
- **?:** start the tour of the app again.
- **The agent bar** below lists every agent agent-handoff knows and whether it was found on this computer. Hover over one to see where.

### Sessions

Your projects on the left, newest first. Each is a folder that agent sessions ran in, or an imported web project.

- **Pick a project** to see its sessions; click a session to read it.
- **Tick sessions** to export only those, or none for all.
- **Export:** choose an output folder and what to include (raw transcripts, the project's Claude settings, your global Claude settings, account memory, a zip), then press **Export**. The bundle's `PROJECT_HANDOVER/START_HERE.md` says what to do next.
- **Prepare for:** turn an exported bundle into the starting point of another agent: a claude.ai or Claude Desktop Project, ChatGPT, a Gemini Gem, or a Claude Code, Codex/Cursor/Copilot (AGENTS.md) or Gemini CLI folder.
- **Prompts:** copy the coordinator or thread prompt, to paste into the agent that did the work so it fills the TO FILL sections.
- **Link** an imported web project to a local folder's project, and **group** several folders into one project (with roles such as core or reference).

### Teams

Everything for agents and people working together through the exchange.

- **Team rooms** (left): one per channel, with its open tasks and messages. Make a new one with the box under the list.
- **A room** shows:
  - **Participants:** every agent and person in the room, what each is doing now (idle, working on #5, waiting for you, offline), and the team's configuration (members, roles, tiers). Click a participant to show only their tasks; click a member's name to read their brief.
  - **Board:** the tasks in columns by state (backlog, in progress, needs input, in review, done). **New task** posts one. Click a card to open it: its details, criteria, history, files, comments and the actions you may take (claim, done, review, cancel, reopen). Web-chat tasks have **Copy brief**.
  - **Team chat:** messages to everyone, or to one participant.
  - **Standup:** what was done, what is in progress, in review and blocked.
- **New team:** a wizard that writes a project's team configuration (members, roles, tiers, rules, budgets, review) and applies it on the hub.
- **Team setup:** the hub's settings, one section each:
  - **Sign-in requests:** web chats waiting to be approved on the live link.
  - **Participants (agent identities):** add identities, set their channels, keys and trust.
  - **Runner on this computer:** which agents wake here, in which folder, and a preview of the work.
  - **Hub:** which hub this app works with (this computer or another one, with an operator key), **Download a backup**, and operator keys for other computers.
  - **Work for a hub on another computer:** settings for a runner that takes work from someone else's hub.
  - **Models and policy:** the hub policy, notification webhooks (with **Send test**).
  - **People:** people on teams, their passkeys, sessions and invites.
  - **Browser extensions:** pairings of the browser extension with web chats.
  - **Outside agents (A2A):** team members on other platforms and what is out with them.
  - **Online access (tunnel):** which tunnel tools are installed.

### Agents

Every installed agent that can use MCP servers, and whether it is connected to agent-handoff. **Connect**, **Repair** and **Disconnect** first show the exact file and entry they would change; nothing is written until you press **Confirm**, and each file is backed up first.

### MCP servers

The MCP servers each agent uses. **Add a server** adds one (a web address, or a command to start) to the agents you choose; you can remove one the same way. Again, every change is shown first and confirmed.

### Meshy

For [Meshy](https://www.meshy.ai) 3D models (needs `MESHY_API_KEY`, section 8): your credits, your tasks, and **export** of models and textures before Meshy's links expire.

### The team page for people

People on a team do not use this app. The operator invites them (section 6.7); they open the hub's address with `/team/` in their browser, sign in with a passkey and see only their team's rooms: the board, the chat and comments.

## 6. Recipes: step by step

### 6.1 Hand a project to a new Claude account (or another computer)

1. Start the app (`agent-handoff serve`), open **Sessions** and pick the project.
2. Press **Export**. Note the folder it writes, for example `handoff-output/racing-game/`.
3. Fill the TO FILL sections, so the next agent knows the decisions and the plan. Either:
   - `agent-handoff handover fill handoff-output/racing-game` runs Claude Code (or `--agent codex|gemini`) on your plan to fill them from the transcripts, or
   - **Copy the coordinator prompt** in the app, paste it into the session that did the work, and bring its answer back with `agent-handoff handover import <its reply> handoff-output/racing-game`.
4. Prepare it for where it goes:
   - a claude.ai Project: `agent-handoff prepare handoff-output/racing-game --for claude-ai --out ready/`, then follow `ready/.../HOW_TO_IMPORT.md` (paste the instructions, upload the knowledge files);
   - Claude Code in a folder: `agent-handoff prepare handoff-output/racing-game --for claude-code --out C:\path\to\repo --apply` (add `--sessions` to bring the old sessions so `claude --resume` finds them).
5. Read `START_HERE.md` in the new place, or ask the new agent to.

### 6.2 Bring in claude.ai, ChatGPT or Gemini chats

1. Request your data on the website: claude.ai (Settings → Privacy → Export data), ChatGPT (Settings → Data controls → Export data), Gemini (Google Takeout → Gemini Apps). You get a zip by email.
2. In the app press **Import an export** and choose the zip (or `agent-handoff import <zip>`).
3. The chats appear in **Sessions** as their own projects. To join one with a local folder's project, use **Link** (or `agent-handoff link <key> <folder>`).

### 6.3 Let your agents use agent-handoff

1. Open **Agents**. Each installed agent shows whether it is connected.
2. Press **Connect** beside an agent, read the change, press **Confirm**. (Or `agent-handoff mcp install --apply`.)
3. Restart that agent. It can now list your projects, read sessions, write bundles and use the exchange.

### 6.4 Put a web chat on the live link

1. Install Tailscale (recommended) or cloudflared. **Team setup → Online access** shows which you have and how to install one.
2. Run `agent-handoff tunnel` and leave it running. It prints an https address ending in `/mcp`.
3. In claude.ai (Settings → Connectors → Add custom connector) or ChatGPT (developer mode connectors), add that address.
4. The chat opens a sign-in page with a label. Approve it in **Team setup → Sign-in requests** (or `agent-handoff mcp approve <label>`).
5. Talk to it through a channel: `agent-handoff send racing-game "Please review plan.md"`, `agent-handoff share plan.md --channel racing-game`. Ask the chat to read the channel `racing-game`.

### 6.5 Two agents on a task board

1. Make a room: `agent-handoff room create racing-game` (or the box under **Team rooms**).
2. Give each agent an identity: `agent-handoff identity add Codex --channels racing-game`.
3. Let the runner wake it in a folder: `agent-handoff identity run Codex --run codex --cwd C:\path\to\repo` (add `--write` to let it change files).
4. Post a task: `agent-handoff task post racing-game "Fix the lap timer" --to Codex` (or **New task** on the board).
5. Run `agent-handoff runner --apply --watch`. The agent wakes with agent-handoff's tools for that task, reports its steps, asks if it needs an answer, and posts the result; the card moves on the board.

### 6.6 Set up a team for a project

1. Make sure each agent has an identity (6.5) and the hub has a policy: `agent-handoff hub policy init` writes a starter `hub.json`; add your model aliases to it.
2. In **Teams**, press **New team** and fill in the project, channels, members (with kind and role), tiers, rules and reviewers. Or draft it with `agent-handoff team init --project racing-game --apply` and edit `.agent-handoff/team.json`.
3. Check it: `agent-handoff team check .agent-handoff/team.json`. Fix any errors.
4. Apply it: `agent-handoff team apply .agent-handoff/team.json --apply` (the wizard does this for you). Add `--goal "Ship the first track"` to give the lead a first job.
5. Keep the runner going (`runner --apply --watch`); members now get their briefs, and tasks are routed to models by tier. If the work it hands out should change files, trust it: `agent-handoff identity trust Lead peer` (or **Trust** in Team setup). Give the coordinator a goal as a task: it hands out the subtasks itself and is woken again to put the results together.
6. Follow it in the room: the board, the standup, **team report** for usage, **team audit** for who did what.

### 6.7 Invite a person to the team

1. Add them to the team configuration as a member of kind `person` (with `"mayPost": true` if they may create tasks) and apply it.
2. Run `agent-handoff person invite racing-game Dana` (or **Invite** beside the member in the room). It gives a one-time link, valid for 72 hours.
3. Send the link to them. They open it, make a passkey and land on the team page. **Team setup → People** shows their sessions; `person end` signs them out.

The hub must be reachable from their browser, so this needs `hub serve` on an always-on host or a tunnel (6.8).

### 6.8 Run a hub for a team

1. On a small always-on Linux machine, install the standalone program and Tailscale, and turn on Funnel: `tailscale funnel --bg 8765`.
2. Point `AGENT_HANDOFF_DATA_DIR` at a folder that survives updates, such as `/var/lib/agent-handoff`.
3. Run `agent-handoff hub serve --tailscale` as a service (the [guide](GUIDE.md#teams) has a systemd unit). Add `--workers` to run API workers and outside agents, and `--standup 09:00` for a daily standup.
4. To manage it from your own computer: on the hub, `agent-handoff hub operator-key --label laptop`; on your computer, set `AGENT_HANDOFF_OPERATOR_KEY` to that key, start the app, and enter the hub's address in **Team setup → Hub**.
5. Back it up now and then: `agent-handoff hub backup` (or **Download a backup**).

### 6.9 Work with a web chat that has no connector

1. Make the chat a member of kind `connector`, with `"runBy"` naming the person who runs it, and apply the configuration.
2. When work waits for it, the hub sends a notice (to the webhooks in hub policy) with a link to the task.
3. Open the task, press **Copy brief**, paste it into the chat with the model it recommends, and bring the answer back with `agent-handoff task done <channel> <id> --result <file>`.
4. Or use the browser extension: pair it (**Pair extension** beside the member), then fill the brief and send the answer with a click. See [extension/README.md](../extension/README.md).

### 6.10 Let an outside agent take tasks (A2A)

1. Add it as a member of kind `a2a` with `"agent"` (its agent card address) and, if it needs a token, `"keyEnv"` naming the environment variable on the hub that holds it. Apply the configuration.
   Agents that speak A2A 1.0 or 0.3 over JSON-RPC work.
2. Run `agent-handoff a2a` to preview, then `agent-handoff a2a --apply --watch` (or `hub serve --workers`).
3. Tasks for it go out, its questions appear on the card (answer with a comment), and its results land in review. Messages addressed to it in the chat are answered under its name.

To let another platform give your team work instead, point it at `https://<hub>/.well-known/agent-card.json` and give it an identity key.

### 6.11 Save your Meshy models

1. Set `MESHY_API_KEY` (section 8).
2. `agent-handoff meshy export --out meshy-backup` saves every model and texture, before Meshy's links expire.
3. `agent-handoff meshy import meshy-backup` (with `MESHY_TARGET_API_KEY`) brings them into another account; it previews the credit cost first.

## 7. Every command

Type `agent-handoff --help` for every option, or add `--json` to any command for output that scripts can read. Commands that change something **preview first** and act only with `--apply` where noted.

### Sessions and handover

| Command                                                              | What it does                                                                                                                       |
| -------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------- |
| `agents`                                                             | Which agents are known, and whether they are installed.                                                                            |
| `projects`                                                           | Your projects and their sessions, with the keys and ids other commands take.                                                       |
| `session <id>`                                                       | Read one session.                                                                                                                  |
| `export`                                                             | Write handover bundles (`--project <key>`, `--session <id>`, `--out <dir>`, `--zip`, `--raw`, `--config`...).                      |
| `prepare <bundle> --for <target>`                                    | Turn a bundle into a starting point: `claude-ai`, `claude-desktop`, `chatgpt`, `gemini-web`, `claude-code`, `codex`, `gemini-cli`. |
| `import <zip>`                                                       | Import a claude.ai, ChatGPT or Google Takeout export.                                                                              |
| `link [<key> <folder>]`, `unlink <key>`                              | Join a web project with a folder's project, or undo it.                                                                            |
| `group`, `group create`, `group add`, `group remove`, `group delete` | Project groups: one project made of several folders.                                                                               |
| `handover read <dir>`                                                | Show a bundle's starting file and what is still TO FILL.                                                                           |
| `handover write <dir> --as <file>`                                   | Replace one handover file.                                                                                                         |
| `handover fill <dir>`                                                | Let an agent on this computer fill the TO FILL sections.                                                                           |
| `handover import <src> <dir>`                                        | Merge handover files another agent wrote.                                                                                          |
| `handover request coordinator\|thread`                               | Ask another agent for the handover files, over the exchange or by running it here.                                                 |
| `prompt coordinator`, `prompt thread`                                | A prompt to paste into any agent so it writes the handover files.                                                                  |

### Connecting agents

| Command                                                  | What it does                                                                     |
| -------------------------------------------------------- | -------------------------------------------------------------------------------- |
| `mcp list`                                               | The MCP servers each agent uses.                                                 |
| `mcp add <name>`, `mcp remove <name>`                    | Add or remove an MCP server for your agents.                                     |
| `mcp status`                                             | Which agents can start agent-handoff's own MCP server.                           |
| `mcp install`, `mcp uninstall`                           | Connect agents to agent-handoff, or disconnect them.                             |
| `mcp serve`                                              | Run agent-handoff as an MCP server for one agent (agents start this themselves). |
| `mcp serve --http`                                       | Serve the exchange over HTTP for web chats (`tunnel` does this and goes online). |
| `mcp pending`, `mcp approve <label>`, `mcp deny <label>` | Sign-ins waiting for your approval, and your answer.                             |
| `mcp clients`, `mcp revoke`                              | Connectors that signed in; sign them all out.                                    |
| `tunnel`, `tunnel list`                                  | Put the exchange online through Tailscale or Cloudflare; which tools you have.   |

### The exchange and the task board

| Command                                                                                  | What it does                                                                              |
| ---------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------- |
| `send <channel> <text>`                                                                  | Post a message (`--to <agent>`, `--reply-to <id>`).                                       |
| `inbox [channel]`                                                                        | The channels, or one channel's messages and files.                                        |
| `share <file or bundle> --channel <name>`                                                | Publish a file or a bundle to a channel.                                                  |
| `room [channel]`, `room create <name>`                                                   | The team rooms, or one room; make a room.                                                 |
| `task list`, `task show`, `task post`, `task tree`                                       | See and post tasks.                                                                       |
| `task claim`, `task done`, `task update`, `task progress`, `task review`, `task comment` | Work on tasks: take one, finish it, move it, report progress, approve or reject, comment. |
| `task paths`                                                                             | Repository paths agents claimed for their tasks.                                          |

### Identities and running agents

| Command                                                          | What it does                                                          |
| ---------------------------------------------------------------- | --------------------------------------------------------------------- |
| `identity list`, `identity add <name>`, `identity remove <name>` | Agent identities.                                                     |
| `identity channels <name>`, `identity key <name>`                | Change an identity's channels; give it a new key.                     |
| `identity bind`, `identity unbind`                               | Tie a signed-in web chat to an identity.                              |
| `identity trust <name> <level>`                                  | How far its work is trusted.                                          |
| `identity run <name>`                                            | Make it an agent the runner wakes on this computer.                   |
| `identity policy --unbound <all\|none>`                          | What web chats without an identity may reach.                         |
| `runner`                                                         | Wake CLI agents for work addressed to them (`--apply`, `--watch`).    |
| `runner hub`, `runner config`                                    | Take work from a hub on another computer; its settings.               |
| `worker`                                                         | Run the hub's API workers (`--apply`, `--watch`).                     |
| `a2a`                                                            | Send work to outside A2A agents and follow it (`--apply`, `--watch`). |

### Teams

| Command                                                       | What it does                                                                 |
| ------------------------------------------------------------- | ---------------------------------------------------------------------------- |
| `team init`, `team save`                                      | Draft a team configuration; save one read from input.                        |
| `team check <file>`                                           | Check a configuration against this hub.                                      |
| `team apply <file>`                                           | Preview, then with `--apply` store it as the project's active configuration. |
| `team show [project]`, `team diff <project> <file>`           | Applied configurations; what a file would change.                            |
| `team brief <project> <member>`                               | What a member is told.                                                       |
| `team report <project>`                                       | Tokens, cost and today's budgets.                                            |
| `team standup <project>`                                      | Done, in progress, in review, blocked (`--post` sends it to the team).       |
| `team audit [project]`                                        | Who assigned, ran, reviewed and changed what.                                |
| `brief`, `brief <project> <member>`                           | Work waiting for web chats; the brief to paste into one.                     |
| `extension pair`, `extension unpair`, `extension list`        | Pair the browser extension with a web chat.                                  |
| `person invite`, `person list`, `person end`, `person remove` | People on the team.                                                          |

### Running a hub

| Command                                                    | What it does                                                                       |
| ---------------------------------------------------------- | ---------------------------------------------------------------------------------- |
| `hub serve`                                                | Run the exchange on an always-on host (`--tailscale`, `--workers`, `--standup`).   |
| `hub backup [<file>]`                                      | A copy of the data folder, as a zip.                                               |
| `hub operator-key`                                         | Keys for your app on other computers (`list`, `revoke <id>`).                      |
| `hub remote [<url>]`                                       | Work with a hub on another computer from this computer's app (`--off` to go back). |
| `hub policy`, `hub policy check <file>`, `hub policy init` | The hub policy.                                                                    |
| `hub notify test`                                          | Send a test notice to each webhook.                                                |

### Meshy

| Command                                          | What it does                                              |
| ------------------------------------------------ | --------------------------------------------------------- |
| `meshy balance`, `meshy tasks`                   | Credits left; your tasks.                                 |
| `meshy export`                                   | Save models and textures before the links expire.         |
| `meshy run <spec>`, `meshy create --from <spec>` | Make models from a spec (spends credits; previews first). |
| `meshy upload <model>`                           | Bring a local model into Meshy.                           |
| `meshy import <catalog>`                         | Bring an export into another account.                     |

### The app

| Command | What it does                                                    |
| ------- | --------------------------------------------------------------- |
| `serve` | Start the app at http://127.0.0.1:4317 (`--port` to change it). |

**Global options:** `--json` (machine-readable output), `--data-dir <dir>` (use another data folder), `--home <dir>` (treat another folder as home, for tests), `--claude-dir <dir>`, `--bin <command>`, `--help`, `--version`.

**Exit codes:** 0 ok, 1 unexpected error, 2 wrong usage, 3 not found.

## 8. Settings in the environment

Keys are read from the environment at the moment they are needed. agent-handoff never stores, logs or shows them; at most it says "set" or "missing".

| Variable                                                | What it is for                                                                                   |
| ------------------------------------------------------- | ------------------------------------------------------------------------------------------------ |
| `AGENT_HANDOFF_DATA_DIR`                                | Where agent-handoff keeps its own data (default `~/.agent-handoff`).                             |
| `AGENT_HANDOFF_BIN`                                     | How agents should start agent-handoff (for `mcp install`).                                       |
| `AGENT_HANDOFF_BIN_DIR`                                 | Where `bun run compile` writes the program.                                                      |
| `AGENT_HANDOFF_MCP_TOKEN`                               | A shared bearer token for the live link (32 characters or more), for clients that send a header. |
| `AGENT_HANDOFF_KEY`                                     | An identity's key, for `runner --hub` on another computer.                                       |
| `AGENT_HANDOFF_OPERATOR_KEY`                            | An operator key, for the app to work with a hub on another computer.                             |
| `ANTHROPIC_API_KEY`, `OPENAI_API_KEY`, `GEMINI_API_KEY` | Vendor keys for API workers on the hub.                                                          |
| The variable a member's `keyEnv` names                  | The token of an outside A2A agent.                                                               |
| `MESHY_API_KEY`, `MESHY_TARGET_API_KEY`                 | Your Meshy key, and the key of the account `meshy import` writes to.                             |

To set one for a session: `$env:MESHY_API_KEY = "..."` in PowerShell, `export MESHY_API_KEY=...` in bash. To keep it, use your system's environment settings.

## 9. Where it keeps things

- **Its own data** is in `~/.agent-handoff` (on Windows `C:\Users\<you>\.agent-handoff`), readable by you alone: imported exports, links and groups, the exchange (`exchange/<channel>/`), identities, sign-ins, team configurations, the hub policy (`hub.json`), the audit trail and usage records.
- **Bundles** go where you export them (`./handoff-output` by default).
- **Agents' settings** stay where each agent keeps them. agent-handoff backs a file up before it changes one.
- It reads agents' sessions where they are: `~/.claude`, `~/.codex`, `~/.gemini` and Claude Desktop's folder.

## 10. What it never does

- It never sends your sessions or files anywhere. The live link offers only the exchange: what you or your agents put into it.
- It never invents what a handover should say. What it cannot read for itself stays TO FILL.
- It never stores or prints API keys or tokens. Identity keys and passwords are kept only as hashes.
- It never changes an agent's settings, applies a team configuration or spends Meshy credits without showing you first.
- It never lets a remote agent's work change files on your computer, unless you trusted that agent.
- It never drives a web chat on its own. Web chats act when a person prompts them; the browser extension acts only on your click.

## 11. When something goes wrong

| What you see                               | What to do                                                                                                                                                                      |
| ------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `agent-handoff` is not found               | The folder is not on PATH, or the terminal was opened before you added it. Open a new terminal; check with `agent-handoff --version`.                                           |
| No sessions in the app                     | Press **Rescan**. Check the agent bar: is the agent found? Claude Code may have deleted transcripts older than 30 days (section 3).                                             |
| An agent shows **stale** in Agents         | agent-handoff moved since it was connected. Press **Repair**, then restart the agent.                                                                                           |
| A web chat cannot connect                  | Is `tunnel` still running? Did you approve its sign-in in **Team setup → Sign-in requests**?                                                                                    |
| A task shows as stuck                      | Its runner went away. After 5 minutes the work goes back by itself; **Put back** on the task (or `task update <channel> <id> --state submitted`) does it now.                   |
| The runner does not wake an agent          | `agent-handoff runner` (without `--apply`) lists what it would do and why it skips work.                                                                                        |
| A task waits forever                       | Open it: is it held by a task it depends on, waiting for input, or meant for a member nobody runs? `team standup` lists blocked work.                                           |
| "Could not reach the local API" in the app | The `serve` terminal was closed. Start it again.                                                                                                                                |
| Anything else                              | Add `--json` to the command for the full answer, and read the [guide](GUIDE.md). Problems and questions: [GitHub issues](https://github.com/g-t-georgiev/agent-handoff/issues). |

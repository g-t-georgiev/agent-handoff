# agent-handoff

Find the projects and sessions your AI agents have worked on, and export what they know as a handover bundle that another Claude session, or any other agent, can pick up.

Repository files only tell part of the story. The findings, decisions, blockers and plans live in agent sessions. `agent-handoff` collects them and writes them out as plain Markdown, with a small JSON manifest, so the next agent starts where the last one stopped.

New to it? Start with [the manual](docs/MANUAL.md): what it is for, how to install it, every screen of the app, step-by-step recipes and every command.

## Status

Version 0.3.0 ([release](https://github.com/g-t-georgiev/agent-handoff/releases/tag/v0.3.0), [changelog](CHANGELOG.md)). What works:

1. **Discover.** Sessions of Claude Code (including Desktop's Code tab and the IDE extensions), Codex CLI, Gemini CLI and Claude Desktop Cowork sessions kept on the computer, grouped by project. claude.ai, ChatGPT and the Gemini app come in through their data exports (`import`).
2. **Export and prepare.** A handover bundle (Markdown plus `manifest.json`), and `prepare` turns it into the starting point of claude.ai, Claude Code, ChatGPT, Gemini, Codex and others.
3. **Bridge.** Wire installed agents together over MCP, and give claude.ai, ChatGPT and the Gemini app a message and file exchange over an encrypted tunnel (`tunnel`).
4. **Meshy.** Export, create and move Meshy models between accounts.

Collaboration mode: agents work together through the exchange, with a task board, versioned files, per-agent identities with channel access, and a runner that wakes Claude Code, Codex and Gemini CLI for work addressed to them. Teams: a project team configuration with roles, rules, model tiers and budgets under hub policy; subtasks, dependencies and review; usage reports and budgets; API workers; standups, notifications, path claims and an audit log; people on the team who sign in with a passkey; and briefs for web chats. See the guide's "Teams" part and [the design](docs/TEAM_ORCHESTRATION.md). A browser extension (`extension/`) fills briefs into a person's own web chats and returns their answers, one click at a time. The hub takes work from agent platforms over A2A and sends tasks and chat to outside A2A agents on the team, backs itself up (`hub backup`), and can be run from the operator's app on another computer with an operator key. Copilot CLI waits for a documented format.

## Architecture

```
src/
  core/   Runtime-agnostic logic: adapters, discovery, export. No UI, no CLI parsing.
  cli/    The headless interface. Every operation is a CLI command with --json output.
  server/ A thin HTTP layer over the same commands, used by the UI.
  mcp/    agent-handoff as an MCP server: stdio for local agents, and the HTTP exchange for web apps.
  ui/     The web UI (Vite+ and React).
```

The CLI is the source of truth. The UI and the tests call the same command functions the CLI runs, so anything the UI can do can be scripted.

## Requirements

To use the standalone binary, nothing. To run from the repo or build it:

- [Bun](https://bun.sh) 1.3 or later
- [Vite+](https://viteplus.dev) (installed as a dev dependency; the global `vp` CLI is optional)

## Getting started

```sh
bun install
```

Run this once after cloning, and again after pulling changes that touch `package.json`.

### The standalone binary

agent-handoff also comes as a single executable with the app built in, so it runs without Bun or a clone of the repo. It is also the most reliable way to connect agents (see [below](#connecting-agents-with-the-binary)).

#### 1. Get it

Download it from the [Releases](https://github.com/g-t-georgiev/agent-handoff/releases) page (`agent-handoff-windows-x64.exe`, `-linux-x64`, `-darwin-arm64` or `-darwin-x64`) and check it against `SHA256SUMS`. Or build it from the repo:

```sh
bun run compile        # this platform: <out>/agent-handoff[.exe]
bun run compile:all    # every platform: <out>/agent-handoff-<platform>[.exe]
```

`<out>` is the folder in `AGENT_HANDOFF_BIN_DIR`, or `dist/bin` when that is not set (see [Choosing where `compile` writes](#choosing-where-compile-writes)).

#### 2. Put it in a folder of its own

A downloaded binary: rename it to `agent-handoff` (`agent-handoff.exe` on Windows) and put it in a folder that stays where it is, such as `%LOCALAPPDATA%\Programs\agent-handoff\` on Windows or `~/.local/bin/` on macOS and Linux.

A binary you build: let `compile` write it straight into its folder.

##### Choosing where `compile` writes

`bun run compile` writes to the folder named by `AGENT_HANDOFF_BIN_DIR`. A relative path is taken from the repo root. It looks in two places, and the first one set wins:

1. **The environment,** for one build:

   ```sh
   AGENT_HANDOFF_BIN_DIR=bin bun run compile                  # macOS and Linux
   ```

   ```powershell
   $env:AGENT_HANDOFF_BIN_DIR = 'bin'; bun run compile        # Windows (stays set for that terminal)
   ```

2. **A `.env` file at the repo root,** for every build. Git ignores it. Start from the example, which points at `bin`:

   ```sh
   cp .env.example .env
   ```

   ```env
   AGENT_HANDOFF_BIN_DIR=bin
   ```

With neither set, it writes to `dist/bin`, which is build output that the next build replaces.

The `bin/` folder at the root of your clone is a good choice: Git ignores it (`/bin/` is in `.gitignore`), so the binary sits next to the code it was built from without being committed. `git clean -fdx` deletes ignored files, this folder and `.env` included; if that happens, set them up again and rebuild.

#### 3. Add the folder to PATH

So that `agent-handoff` works in any terminal:

- **Windows:** open **Edit environment variables for your account** from the Start menu, select **Path** under _User variables_, choose **Edit > New** and paste the folder's full path. Add a new entry rather than replacing one: other tools may already use the same folder.
- **macOS and Linux:** add `export PATH="<folder>:$PATH"` to your shell profile (`~/.zshrc` or `~/.bashrc`).

Open a new terminal and check it with `agent-handoff --version`. From then on, use `agent-handoff` in place of `bun run cli --` in every example below, and `agent-handoff serve` in place of `bun run start`.

#### Connecting agents with the binary

Run `agent-handoff mcp install --apply` (or press **Connect** on the app's **Agents** tab) from the binary. Each agent's config then gets the binary's own full path (`<binary> mcp serve`) instead of a Bun path plus the repo path, so it keeps working when the repo moves or Bun is updated. Agents do not depend on PATH for this. If you want the config to hold just the command name, and every agent sees your PATH, pass `--bin agent-handoff` (or set `AGENT_HANDOFF_BIN`).

#### Updating or moving it

- **Rebuilding in place:** `bun run compile` replaces the binary even while agents run it. Windows locks a running executable but lets it be renamed, so the build moves the running copy to `agent-handoff.exe.old` and writes the new one. Restart your agents to use the new build; the `.old` file is removed on a later build, once nothing runs it.
- **Replacing a downloaded binary:** close the agents that run it first. On Windows, the copy fails while the file is in use.
- **After moving it to another folder,** update PATH, run `agent-handoff mcp install --apply` from the new location (or press **Repair** on the **Agents** tab), then restart each agent. Until you do, their configs point at the old path and `mcp status` shows them as **stale**.

## Using it

There are two ways to use agent-handoff. Both read the same data on your computer and write the same bundles.

### The app (browser UI)

```sh
bun run start
```

This builds the UI and starts the app at **http://127.0.0.1:4317**. Open that address in your browser. Press `Ctrl+C` in the terminal to stop it. The first time, a short tour shows each part of the app; the **?** button at the top right shows it again.

In the app:

1. The bar at the top shows which agents were found on this computer. Hover over one to see where it was found.
2. The left column lists your projects. Each one is a folder that agent sessions ran in, newest first. Sessions from Claude Code, Codex CLI, Gemini CLI and Claude Desktop in the same folder are grouped together; imported web chats have their own groups.
3. Pick a project to see its sessions. Click a session to read its transcript.
4. Tick the sessions you want, or none for all of them. Choose an output folder and press **Export**.

The **Teams** tab shows each exchange channel as a team room: its participants and what each is doing, a task board, and the team chat, plus setup for agent identities (see [the guide](docs/GUIDE.md#6-live-link-an-exchange-for-claudeai-chatgpt-and-the-gemini-app)).

The **Agents** tab lists every installed agent that can use MCP servers, and whether it is connected to agent-handoff (see [Letting agents use agent-handoff over MCP](#letting-agents-use-agent-handoff-over-mcp)). **Connect**, **Repair** and **Disconnect** first show the exact entry and file they would change; nothing is written until you press **Confirm**. On first start the app offers to connect the agents it found; **Not now** hides that offer for good.

The export folder gets one subfolder per project:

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

### Filling in the handover

```sh
agent-handoff handover fill <bundle>                   # runs Claude Code in the bundle (or --agent codex|gemini)
agent-handoff handover fill <bundle> --dry-run         # shows the command and the instructions only
agent-handoff prompt coordinator --file coord.md       # a prompt to paste into any agent's coordinator (--zip too)
agent-handoff prompt thread --name "Plan AAA"          # the same for one thread
agent-handoff handover import <dir, zip or reply.md> <bundle>
agent-handoff handover request coordinator --via agent --cwd <repo> --bundle <bundle> [--apply]
                                                       # a CLI agent here writes it, read-only (--agent codex|gemini)
agent-handoff handover request coordinator --via exchange --channel <name> [--apply]
agent-handoff handover import exchange:<name> <bundle> # what the agent on the live link answered
```

`handover fill` gives the agent the bundle as its working folder, lets it edit files there, and denies it shell and web access. The main route for everything else is a prompt: `prompt coordinator` and `prompt thread` print a self-contained, agent-neutral prompt that spells out every file, its sections and the rules (inspect, don't invent, cite sources, list what could not be retrieved). Paste it into any agent (Claude, ChatGPT, Gemini, Codex or another, in the cloud or not); it needs no other instructions. `handover request` lets one agent ask another without pasting: a CLI agent on this computer runs headless and read-only in the repository, or the prompt goes to an agent on the live link through the exchange. Both are previews until `--apply`. Cloud agents still act only when you prompt them. Meshy is a 3D service, not an LLM agent, so it does not write handovers. The answer comes back as files in the repository's `.handover/` folder (picked up by the next `export` automatically) or as `=== FILE: … ===` blocks in a reply, which `handover import` reads. Import accepts only the known file names, redacts them, fills TO FILL files and appends to filled ones under "Imported from …", then updates `MIGRATION_VERIFICATION.md`.

### The command line

The CLI does everything the app does, and it is what scripts and other agents should use. Add `--json` to any command for machine-readable output.

```sh
bun run cli -- agents                          # which agents are installed
bun run cli -- projects                        # projects and their sessions, with keys and ids
bun run cli -- session <session id>            # read one session
bun run cli -- export --project <key> --out ./handoff-output
bun run cli -- export --session <id> --session <id>
bun run cli -- --help                          # every option
```

A project key or session id comes from the `projects` output.

#### Where agent-handoff keeps its own data

Imported exports, project links and groups, the exchange, agent identities and the live link's sign-ins live in `~/.agent-handoff` (readable by you alone). To keep them elsewhere, such as a persistent volume on a computer that hosts the exchange for a team, set `AGENT_HANDOFF_DATA_DIR` to that folder, or pass `--data-dir <folder>` to one command. A relative path is taken from the current folder. `--home` ignores the variable, so a test home never touches the real data.

### Starting a new Claude from a bundle

Neither claude.ai nor Claude Code can import a bundle directly, so `prepare` turns one into what each needs:

```sh
# A new claude.ai Project (in another account, for example)
agent-handoff prepare handoff-output/racing-game --for claude-ai
# -> handoff-output/racing-game-claude-ai/: PROJECT_INSTRUCTIONS.md to paste,
#    knowledge/ to upload, HOW_TO_IMPORT.md with the steps

# Claude Code on another machine or in another clone
agent-handoff prepare handoff-output/racing-game --for claude-code --out C:\code\racing-game          # preview
agent-handoff prepare handoff-output/racing-game --for claude-code --out C:\code\racing-game --apply  # write
# -> copies the bundle into .handover/ and adds a block to CLAUDE.md that imports the context, current state and next actions

# Everything, so the new machine can `claude --resume` the old sessions
agent-handoff export --project <key> --raw --config --user-config
agent-handoff prepare handoff-output/racing-game --for claude-code --out C:\code\racing-game --sessions --memory --config --user-config --apply
```

`--raw` adds Claude Code's transcripts (JSONL, every string redacted), subagent transcripts and memory files; `--config` the project's `CLAUDE.md`, `.claude/` (settings, rules, skills, agents, commands) and `.mcp.json`; `--user-config` the same from `~/.claude`. `CLAUDE.local.md`, `settings.local.json`, `.env` and credential files are never included, and values of secret-looking JSON keys are blanked. On the other side, `prepare` places the transcripts under the new folder's `~/.claude/projects/` entry (paths rewritten to the new folder) and never replaces a file that exists.

`--for claude-desktop` writes the same as `claude-ai`, with steps for the desktop app (its Projects are claude.ai Projects). `export --account-memory` adds claude.ai's account memory from an imported export. Every route is in [docs/GUIDE.md](docs/GUIDE.md#claude-to-claude-every-route).

Fill in the TO FILL sections first: they are what the new Claude needs most. In the app, **Prepare for a new claude.ai Project** appears after an export. The Claude Code variant backs up `CLAUDE.md` and keeps an older `.handover/` aside; consider adding `.handover/` to the project's `.gitignore`.

### Handing a project to Gemini, OpenAI and other agents

The same `prepare` writes what each agent reads:

| `--for`                                    | Output                                                                           | You then                                                                             |
| ------------------------------------------ | -------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------ |
| `chatgpt`                                  | `INSTRUCTIONS.md`, `files/` (at most 5, the Free plan limit), `HOW_TO_IMPORT.md` | Paste the instructions into a ChatGPT project (or a custom GPT) and upload the files |
| `gemini-web`                               | `INSTRUCTIONS.md`, `knowledge/` (at most 10, a Gem's limit), `HOW_TO_IMPORT.md`  | Create a Gem (or a NotebookLM notebook) with them                                    |
| `codex` (`agents-md`, `cursor`, `copilot`) | `.handover/` and a block in `AGENTS.md` telling the agent to read it             | Nothing: Codex, Cursor and GitHub Copilot read AGENTS.md                             |
| `gemini-cli`                               | `.handover/` and a block in `GEMINI.md` that imports the handover's key files    | Nothing: Gemini CLI loads GEMINI.md                                                  |

Folder targets take `--out <project folder>` and preview until `--apply`. Upload targets take `--zip` for a single file; `export --zip` does the same for bundles.

### claude.ai Projects

claude.ai keeps web chats and Projects on Anthropic's servers, so agent-handoff reads them from the account's data export:

1. In claude.ai (web or Claude Desktop), open **Settings → Privacy → Export data**. The download link arrives by email.
2. Import the zip. If the export came as several zips, import them together.

   ```sh
   bun run cli -- import ~/Downloads/data-2026-12-19.zip
   ```

   In the app, use **Import an export**. The zip is checked (size, entry count, no paths outside the target folder), and its JSON files are copied to `~/.agent-handoff/claude-ai/<date>/`. Importing a newer export later replaces what you see.

3. Each Project shows up as a project with its custom instructions and knowledge documents as notes. Chats show up as sessions. Most exports do not say which Project a chat was in, so those chats are listed under **claude.ai chats (no project)**.
4. Link a Project to the local folder where you work on it, so one handover holds the web chats, the Project's instructions and documents, and the folder's Claude Code, Codex and Gemini sessions:

   ```sh
   bun run cli -- projects                                   # find the claude-ai:<uuid> key
   bun run cli -- link claude-ai:<uuid> C:\Users\you\racing-game
   bun run cli -- link                                       # list links
   bun run cli -- unlink claude-ai:<uuid>
   ```

   In the app, select the Project and use **Link** (or **Unlink** on the folder's project). Exporting either key writes the same merged bundle; `PROJECT_INSTRUCTIONS.md` and `PROJECT_MEMORY.md` hold the Project's instructions and documents, and `THREAD_REGISTRY.md` marks which sessions came from claude.ai. Agents connected over MCP see the merged project too.

Everything from the export goes through the same redaction as other sessions.

### Project groups: one project, several folders

Some projects span several repositories, for example a game whose core logic, engine project and old prototype live in separate folders. A group joins them into one project, so `projects` lists them together and one export holds the sessions and notes of every folder:

```sh
agent-handoff group create "Racing game" C:\code\game-core=core C:\code\game-unreal=unreal C:\code\game-prototype=reference/deprecated
agent-handoff group add "Racing game" C:\code\game-tools --role tools   # add a folder, or change its role
agent-handoff group remove "Racing game" C:\code\game-tools
agent-handoff group                                                       # list groups
agent-handoff export --project "group:Racing game" --out handoff
agent-handoff link claude-ai:<uuid> "group:Racing game"                   # attach a claude.ai Project
```

`START_HERE.md` lists the folders with their roles and session counts, newest activity first, and says that folders with a `reference`, `deprecated`, `archive` or `legacy` role are history only. `THREAD_REGISTRY.md` marks each session with the folder it ran in, and `GIT_STATE.md` has each folder's branch, last commit and uncommitted changes. Groups live in `~/.agent-handoff/groups.json`. In the app, a folder's project has **Add to a group**, and a group lists its folders with **Remove** and **Add**. Over MCP, `list_projects` shows the group with its `folders`.

### ChatGPT conversations

`import` also takes a ChatGPT data export (ChatGPT → Settings → Data controls → Export data; the zip arrives by email). It is recognised by its format and kept apart from claude.ai imports:

```sh
agent-handoff import ~/Downloads/chatgpt-export.zip
agent-handoff projects     # ChatGPT project chats grouped as `chatgpt:g-p-...`, the rest under chatgpt:no-project
agent-handoff link chatgpt:g-p-... C:\code\racing-game
```

Each conversation shows the branch you last saw (edits and regenerations are dropped) and notes tool calls by name. The export holds no project names, project instructions or files, and has no documented memory file, so those are not read.

### Gemini app conversations (best effort)

`import` also takes a Google Takeout of the Gemini app: at takeout.google.com choose **My Activity**, click "All activity data included" and keep only **Gemini Apps** (JSON keeps more than the default HTML; both are read). Add the **Gemini** product too if you want your Gems.

```sh
agent-handoff import ~/Downloads/takeout-20261220.zip
agent-handoff projects     # everything under gemini-web:app, Gems as its notes
```

Takeout is an activity log, not a list of chats, so conversations are rebuilt: entries that link to the same `gemini.google.com/app/<id>` are one conversation, entries without a link join the previous one when they are at most 30 minutes apart, and "Prompted" is removed in several languages. Prompts, responses (as text) and attachment names are kept, attachments stay in the snapshot. Google does not document the format, so check the result.

### Meshy

agent-handoff reads your Meshy account through Meshy's API. It needs an API key from [meshy.ai/developers/keys](https://www.meshy.ai/developers/keys) (a Pro plan or higher) in the `MESHY_API_KEY` environment variable. agent-handoff never stores, prints or writes the key anywhere.

```powershell
$env:MESHY_API_KEY = "msy_..."     # this terminal only
agent-handoff meshy balance        # credits left
agent-handoff meshy tasks --type text-to-3d --since 2026-12-01 --limit 20
```

Both are read-only and cost no credits. Files from API tasks are kept by Meshy for 3 days after the task finishes, so save them soon:

```powershell
agent-handoff meshy export --out meshy-export               # catalog + GLB/FBX/USDZ, thumbnails, texture maps
agent-handoff meshy export --links-only --since 2026-12-01  # catalog with Meshy's links only
agent-handoff meshy export --zip                            # also meshy-export.zip, one file to upload or hand over
agent-handoff export --project <key> --meshy                # put the catalog into a handover bundle's meshy/
```

**Claude → Meshy** (spends credits; always a preview first):

```powershell
agent-handoff meshy upload models\car.glb                       # preview: ~5 credits (remesh keeps the model as is)
agent-handoff meshy upload models\car.glb --apply --max-credits 5 --out meshy-results
agent-handoff meshy upload models\car.glb --as retexture --prompt "matte red paint, carbon hood"
agent-handoff meshy run meshy-requests.json                     # several tasks from a spec
agent-handoff meshy run meshy-requests.json --apply --max-credits 120 --out meshy-results
```

An agent connected to agent-handoff writes `meshy-requests.json` from a project's handover with the `meshy_brief` MCP prompt (text-to-3d, image-to-3d, remesh, retexture, rigging). `--apply` needs `--max-credits`; the run stops before spending when the estimate is over the cap or the balance, or when an input file is missing. It waits for each task and saves the results like `meshy export`. Local models (GLB, glTF, FBX, OBJ, STL up to 100 MB; rigging GLB only) are sent as data URIs: Meshy has no other upload for its API.

**Meshy → Meshy** (another account; spends that account's credits):

```powershell
$env:MESHY_TARGET_API_KEY = "msy_..."                            # the account to bring models into
agent-handoff meshy import meshy-export                          # preview: keep each saved GLB as it is, 5 credits each
agent-handoff meshy import meshy-export --textures               # or retexture from its own texture maps, 10 each
agent-handoff meshy import meshy-export --mode recreate          # or run each prompt again, 20 to 35 each
agent-handoff meshy import meshy-export --apply --max-credits 50 --out meshy-moved
```

`meshy export` saves each model's texture maps next to it, so `--textures` can use the original base color map as the style image (with the original UVs). `--out` gets `import-map.json`: old id → new ids, name, prompt and settings, written after every task. Run the same command again to resume: moved models are skipped and models still running are finished, never paid for twice. Meshy has no transfer between accounts, so a moved model is re-processed or re-generated, never a byte-for-byte copy; history, likes and credits stay behind.

The catalog (`CATALOG.md` for people and agents, `catalog.json` with every task's full input) is what other agents read and what `meshy import` uses to bring models into another account. The app's **Meshy** tab shows credits and tasks and exports the catalog. Downloads go to Meshy's signed links without the key.

### Connecting agents to MCP servers

agent-handoff can add one MCP server to every installed agent at once, each in its own config format. For example, to give all your agents Meshy's 3D tools:

```sh
bun run cli -- mcp list                                              # what each agent has now
bun run cli -- mcp add meshy --url https://mcp.meshy.ai/mcp          # preview the changes
bun run cli -- mcp add meshy --url https://mcp.meshy.ai/mcp --apply  # write them
bun run cli -- mcp remove meshy                                      # preview taking it out again
bun run cli -- mcp remove meshy --apply                              # remove it
```

Use `--agent <id>` to pick agents, and `--header "Authorization: Bearer ..."` for servers that take an API key instead of a sign-in. Every changed file is backed up next to itself first. `mcp add` never replaces an existing entry, and `mcp remove` takes out only the named entry and leaves the rest of the file alone. Restart the agents afterwards. In the app, the same thing is on the **MCP servers** tab. Wrap keys with spaces in quotes.

### Letting agents use agent-handoff over MCP

agent-handoff is an MCP server too. Once it is added to an agent, that agent can list your projects and sessions, read a session, export a handover bundle, and read or fill in its handover files without you copying files around.

```sh
bun run cli -- mcp status             # which agents are connected
bun run cli -- mcp install            # preview connecting every installed agent
bun run cli -- mcp install --apply    # write it
bun run cli -- mcp uninstall          # preview disconnecting them
bun run cli -- mcp uninstall --apply  # remove the entries
```

`mcp status` shows each agent as **connected**, **stale** (an `agent-handoff` entry exists but starts it from somewhere else, for example after the repo moved), **not connected**, **unsupported**, or **error** (a config file that could not be parsed; it is never rewritten). Each agent starts agent-handoff by itself: `<binary> mcp serve` when you ran `mcp install` from the [standalone binary](#connecting-agents-with-the-binary), otherwise `bun <repo>/src/cli/main.ts mcp serve`. After moving either one, run `mcp install` again: it repairs stale entries. In the app, use the **Agents** tab.

agent-handoff never edits an agent's config on its own. Every change comes from a command with `--apply` or a confirmed button in the app, and the changed file is backed up first.

| Tool                  | What it does                                                                       |
| --------------------- | ---------------------------------------------------------------------------------- |
| `list_agents`         | Agents agent-handoff knows and whether they are installed                          |
| `list_projects`       | Projects with their sessions, newest first (`query` filters by name or path)       |
| `read_session`        | One session as Markdown, with likely secrets redacted                              |
| `export_handover`     | Writes a bundle for one project and returns its folder                             |
| `read_handover`       | A bundle's handover files, with the TO FILL count per file                         |
| `write_handover`      | Replaces one handover file (redacted; a filled-in earlier version is backed up)    |
| `get_handover_prompt` | The agent-neutral prompt that makes any agent write the handover files             |
| `request_handover`    | Asks another agent for them (exchange or a local CLI agent); preview, then confirm |
| `list_channels`       | Exchange channels, with message and file counts                                    |
| `read_messages`       | A channel's messages (redacted), with who read them                                |
| `post_message`        | Posts a message to a channel, optionally addressed `to` one agent                  |
| `ack_message`         | Marks a message as read by this agent                                              |
| `list_files`          | Files shared in a channel, with their latest version                               |
| `list_file_versions`  | Every version of one file                                                          |
| `get_file`            | One shared file, latest or a given version (text redacted)                         |
| `put_file`            | Adds a file, or a new version of it; `baseVersion` refuses stale edits             |
| `list_tasks`          | A channel's task board, with states, owners, history and result files              |
| `post_task`           | Posts a task, optionally for one agent                                             |
| `claim_task`          | Takes a task; only one agent wins                                                  |
| `update_task`         | Reports completed (with result files), failed or input-required; reject or cancel  |

Over the live link (`tunnel`), remote agents get only the twelve exchange tools.

The `handover` prompt tells an agent how to fill in a bundle's TO FILL sections. From a terminal, `handover read <dir>` and `handover write <dir> --file <md> --as <file name>` do the same as the last two tools.

### Live link: an exchange for claude.ai, ChatGPT and the Gemini app

```powershell
winget install --id Tailscale.Tailscale                          # once; open it and sign in
agent-handoff tunnel                                             # prints https://<computer>.<tailnet>.ts.net/mcp
agent-handoff send racing-game "Model the drift car from specs.md"
agent-handoff share docs\specs.md --channel racing-game          # text redacted; bundles go in as a zip
agent-handoff inbox racing-game                                  # replies, files and open tasks
agent-handoff task post racing-game "Texture the car" --to Claude
agent-handoff task list racing-game
agent-handoff identity add Codex --channels racing-game --key    # a named agent, fenced into its channels
agent-handoff mcp clients                                        # connectors that signed in, to bind to an identity
agent-handoff identity run Codex --run codex --cwd C:\code\racing-game   # a CLI agent the runner wakes
agent-handoff runner --apply --watch                             # wake agents for work addressed to them
agent-handoff team check .agent-handoff\team.json                # a project team: roles, tiers, budgets, review
agent-handoff team apply .agent-handoff\team.json --apply
agent-handoff room racing-game                                   # participants, board and latest messages
agent-handoff brief                                              # work waiting for web chats, with briefs to paste
```

Add the printed URL as a custom connector in claude.ai or ChatGPT, and type the code the terminal shows on the sign-in page. Remote agents get only the exchange: messages and the files you share. They can't read sessions or any other file. See the guide's "Live link" section.

## Developing

```sh
bun run dev       # API on :4317 and the UI with hot reload on http://localhost:5173
bun run test      # unit and end-to-end tests
bun run test:browsers   # the app in the installed Chrome, Edge and Firefox (scratch data)
bun run check     # format, lint and type check
bun run build     # production build of the UI into dist/ui
bun run compile   # standalone binary into AGENT_HANDOFF_BIN_DIR or dist/bin (see above)
bun run smoke:binary <out>/agent-handoff.exe   # check a built binary
```

Pushing a `v*` tag runs the release workflow, which builds every platform's binary and attaches them to a GitHub Release.

During development, use http://localhost:5173, not :4317. The page reloads when you edit the UI, and the API restarts when you edit the CLI or core.

## Docs

- [Manual: install, first start, every screen and command, for newcomers](docs/MANUAL.md)
- [Guide: hand a project over to another account or agent](docs/GUIDE.md)
- [Design: multi-agent team orchestration](docs/TEAM_ORCHESTRATION.md)

## Contributing

See [CONTRIBUTING.md](CONTRIBUTING.md) for commit, branch, pull request and code comment rules. Agents working in this repo should read [AGENTS.md](AGENTS.md).

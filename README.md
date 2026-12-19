# agent-handoff

Find the projects and sessions your AI agents have worked on, and export what they know as a handover bundle that another Claude session, or any other agent, can pick up.

Repository files only tell part of the story. The findings, decisions, blockers and plans live in agent sessions. `agent-handoff` collects them and writes them out as plain Markdown, with a small JSON manifest, so the next agent starts where the last one stopped.

## Status

Early development. The roadmap:

1. **Discover.** Find sessions for installed agents and group them by project. Claude Code (including Desktop's Code tab and the IDE extensions), Codex CLI and Gemini CLI work today; Claude Desktop chats, the claude.ai export and Copilot CLI are next.
2. **Export.** Write a handover bundle: Markdown documents plus `manifest.json`.
3. **Bridge.** Detect installed agents and wire them together over MCP so they can share context live.

## Architecture

```
src/
  core/   Runtime-agnostic logic: adapters, discovery, export. No UI, no CLI parsing.
  cli/    The headless interface. Every operation is a CLI command with --json output.
  server/ A thin HTTP layer over the same commands, used by the UI.
  mcp/    agent-handoff as an MCP server (stdio), over the same commands.
  ui/     The web UI (Vite+ and React).
```

The CLI is the source of truth. The UI and the tests call the same command functions the CLI runs, so anything the UI can do can be scripted.

## Requirements

- [Bun](https://bun.sh) 1.3 or later
- [Vite+](https://viteplus.dev) (installed as a dev dependency; the global `vp` CLI is optional)

## Getting started

```sh
bun install
```

Run this once after cloning, and again after pulling changes that touch `package.json`.

## Using it

There are two ways to use agent-handoff. Both read the same data on your computer and write the same bundles.

### The app (browser UI)

```sh
bun run start
```

This builds the UI and starts the app at **http://127.0.0.1:4317**. Open that address in your browser. Press `Ctrl+C` in the terminal to stop it.

In the app:

1. The bar at the top shows which agents were found on this computer. Hover over one to see where it was found.
2. The left column lists your projects. Each one is a folder that agent sessions ran in, newest first. Sessions from Claude Code, Codex CLI and Gemini CLI in the same folder are grouped together.
3. Pick a project to see its sessions. Click a session to read its transcript.
4. Tick the sessions you want, or none for all of them. Choose an output folder and press **Export**.

The export folder gets one subfolder per project. Open its `START_HERE.md` first. To pass the project on, give the folder to the next agent and ask it to read `START_HERE.md` and fill in `HANDOVER.md`.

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

### Connecting agents to MCP servers

agent-handoff can add one MCP server to every installed agent at once, each in its own config format. For example, to give all your agents Meshy's 3D tools:

```sh
bun run cli -- mcp list                                              # what each agent has now
bun run cli -- mcp add meshy --url https://mcp.meshy.ai/mcp          # preview the changes
bun run cli -- mcp add meshy --url https://mcp.meshy.ai/mcp --apply  # write them
```

Use `--agent <id>` to pick agents, and `--header "Authorization: Bearer ..."` for servers that take an API key instead of a sign-in. Every changed file is backed up next to itself first, and an existing entry is never replaced. Restart the agents afterwards. In the app, the same thing is on the **MCP servers** tab. Wrap keys with spaces in quotes.

### Letting agents use agent-handoff over MCP

agent-handoff is an MCP server too. Once it is added to an agent, that agent can list your projects and sessions, read a session, export a handover bundle, and read or fill in its `HANDOVER.md` without you copying files around.

```sh
bun run cli -- mcp install          # preview adding agent-handoff to every installed agent
bun run cli -- mcp install --apply  # write it
```

Each agent then starts agent-handoff by itself (`bun <repo>/src/cli/main.ts mcp serve`), so keep the repo where it is, or run `mcp install` again after moving it. In the app, choose **agent-handoff** in the preset list on the **MCP servers** tab.

| Tool              | What it does                                                                 |
| ----------------- | ---------------------------------------------------------------------------- |
| `list_agents`     | Agents agent-handoff knows and whether they are installed                    |
| `list_projects`   | Projects with their sessions, newest first (`query` filters by name or path) |
| `read_session`    | One session as Markdown, with likely secrets redacted                        |
| `export_handover` | Writes a bundle for one project and returns its folder                       |
| `read_handover`   | A bundle's `START_HERE.md` and `HANDOVER.md`                                 |
| `write_handover`  | Replaces `HANDOVER.md` (redacted; a filled-in earlier version is backed up)  |

The `handover` prompt tells an agent how to fill in a bundle's `HANDOVER.md`. From a terminal, `handover read <dir>` and `handover write <dir> --file <md>` do the same as the last two tools.

## Developing

```sh
bun run dev       # API on :4317 and the UI with hot reload on http://localhost:5173
bun run test      # unit and end-to-end tests
bun run check     # format, lint and type check
bun run build     # production build of the UI into dist/ui
```

During development, use http://localhost:5173, not :4317. The page reloads when you edit the UI, and the API restarts when you edit the CLI or core.

## Docs

- [Where agents keep their data](docs/agent-data-locations.md): session stores and MCP config files per agent, with sources.
- [Moving a Claude project to another account or agent](docs/migration-guide.md)

## Contributing

See [CONTRIBUTING.md](CONTRIBUTING.md) for commit, branch, pull request and code comment rules. Agents working in this repo should read [AGENTS.md](AGENTS.md).

# agent-handoff

Find the projects and sessions your AI agents have worked on, and export what they know as a handover bundle that another Claude session, or any other agent, can pick up.

Repository files only tell part of the story. The findings, decisions, blockers and plans live in agent sessions. `agent-handoff` collects them and writes them out as plain Markdown, with a small JSON manifest, so the next agent starts where the last one stopped.

## Status

Early development. The roadmap:

1. **Discover.** Find sessions for installed agents (Claude Code first, then Claude Desktop, IDE extensions and other agents) and group them by project.
2. **Export.** Write a handover bundle: Markdown documents plus `manifest.json`.
3. **Bridge.** Detect installed agents and wire them together over MCP so they can share context live.

## Architecture

```
src/
  core/   Runtime-agnostic logic: adapters, discovery, export. No UI, no CLI parsing.
  cli/    The headless interface. Every operation is a CLI command with --json output.
  server/ A thin HTTP layer over the same commands, used by the UI.
  ui/     The web UI (Vite+ and React).
```

The CLI is the source of truth. The UI and the tests call the same command functions the CLI runs, so anything the UI can do can be scripted.

## Requirements

- [Bun](https://bun.sh) 1.3 or later
- [Vite+](https://viteplus.dev) (installed as a dev dependency; the global `vp` CLI is optional)

## Getting started

```sh
bun install
bun run cli -- --help        # the headless CLI
bun run dev                   # API server and UI together
bun run test                  # tests
bun run check                 # format, lint and type check
```

## Docs

- [Where agents keep their data](docs/agent-data-locations.md): session stores and MCP config files per agent, with sources.
- [Moving a Claude project to another account or agent](docs/migration-guide.md)

## Contributing

See [CONTRIBUTING.md](CONTRIBUTING.md) for commit, branch, pull request and code comment rules. Agents working in this repo should read [AGENTS.md](AGENTS.md).

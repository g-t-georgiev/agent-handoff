# Where agents keep their data

Research for plan step 1, checked in December 2026. `src/core/agents/registry.ts` follows this document; update both together.

`~` is the home folder (`%USERPROFILE%` on Windows). `<appData>` is `%APPDATA%` on Windows, `~/Library/Application Support` on macOS and `~/.config` on Linux.

## Summary

| Agent                                               | Sessions                                           | MCP config (user scope)                                       | Readable by agent-handoff            |
| --------------------------------------------------- | -------------------------------------------------- | ------------------------------------------------------------- | ------------------------------------ |
| Claude Code (CLI, IDE extensions, Desktop Code tab) | `~/.claude/projects/<encoded cwd>/<session>.jsonl` | `~/.claude.json`; project: `.mcp.json`                        | Yes                                  |
| Claude Desktop (Chat, Cowork)                       | `<appData>/Claude/local-agent-mode-sessions/`      | `<appData>/Claude/claude_desktop_config.json`                 | Not yet                              |
| claude.ai web Projects and chats                    | On Anthropic's servers only                        | Connectors in claude.ai settings                              | Only through the account data export |
| GitHub Copilot CLI                                  | `~/.copilot/session-state/`                        | `~/.copilot/mcp-config.json`                                  | Not yet                              |
| VS Code (Copilot Chat)                              | Not researched yet                                 | workspace `.vscode/mcp.json` (`servers` key)                  | Not yet                              |
| OpenAI Codex CLI                                    | `~/.codex/sessions/**/*.jsonl`                     | `~/.codex/config.toml` (`[mcp_servers.<name>]`)               | Yes                                  |
| Gemini CLI                                          | `~/.gemini/tmp/<project id>/chats/session-*.jsonl` | `~/.gemini/settings.json`                                     | Yes                                  |
| Cursor                                              | Not researched yet                                 | `~/.cursor/mcp.json`; project: `.cursor/mcp.json`             | Not yet                              |
| Windsurf                                            | Not researched yet                                 | `~/.codeium/windsurf/mcp_config.json`                         | Not yet                              |
| Meshy                                               | Not an agent: no sessions                          | Not an MCP client. It is a server: `https://mcp.meshy.ai/mcp` | n/a                                  |

## Claude Code

Source: [Explore the .claude directory](https://code.claude.com/docs/en/claude-directory).

- **Transcripts:** `~/.claude/projects/<project>/<session>.jsonl`. Subagent transcripts are in `<session>/subagents/`, and large tool outputs are in `<session>/tool-results/`. `CLAUDE_CONFIG_DIR` moves the whole folder.
- **Auto memory:** `~/.claude/projects/<project>/memory/MEMORY.md` plus topic files. It is never swept by retention.
- **Retention:** transcripts are **deleted after 30 days** by default (`cleanupPeriodDays`). Sessions started or continued in Claude Desktop are kept at any age unless `desktopSessionCleanupPeriodDays` is set. Export early, or raise `cleanupPeriodDays` for long projects.
- **Plaintext:** transcripts are not encrypted and contain everything tools read, which is why exports go through the redactor.
- **Not covered yet:** `~/.claude/plans/`, `~/.claude/tasks/`, `history.jsonl`, and subagent transcripts.

## Claude Desktop

Sources: [Claude Desktop data storage](https://claude.com/docs/third-party/claude-desktop/data-storage) (written for third-party deployments, which use a `Claude-3p` folder; standard installs use `Claude`) and the folders present on a Windows install.

- **Code tab:** these are Claude Code sessions. `claude-code-sessions/` holds only each session's folder, title and settings, and the transcript is in `~/.claude/projects/`. Project-thread sessions that run on your computer are in the same place.
- **Chat and Cowork:** `local-agent-mode-sessions/`, one `local_<uuid>.json` plus a working folder per session. Project memory is under `spaces/<projectId>/memory/`.
- Claude's own folders are protected from the Claude Desktop folder tools, so agent-handoff has to read them from a normal process (the CLI) and not through Claude.

## claude.ai (web Projects, chats and project memory)

Web conversations, project knowledge and project memory live on Anthropic's servers. No MCP server exposes them. The supported way out is **Settings → Privacy → Export data**, a zip with `conversations.json` and `projects.json`, which the prototype's export adapter already parsed. Reading claude.ai by scraping (the prototype's Playwright bridge) is fragile and was dropped.

## OpenAI Codex CLI

Source: the [openai/codex](https://github.com/openai/codex) source (`codex-rs`, December 2026). The Codex IDE extension writes to the same store.

- **Transcripts ("rollouts"):** `~/.codex/sessions/YYYY/MM/DD/rollout-<time>-<session id>.jsonl`. `CODEX_HOME` moves `~/.codex` (not read yet).
- **Lines:** `{ timestamp, type, payload }`. `session_meta` holds the id, `cwd` and git branch. `response_item` holds the conversation: `message` items with `input_text`/`output_text` parts, and tool calls such as `function_call`.
- **Noise skipped:** the `developer` role and blocks Codex injects for the model, such as `<environment_context>` and `<user_instructions>`.
- **Older rollouts** have no envelope and no `cwd` in their meta; the folder is taken from the `<cwd>` in the injected environment block.

## Gemini CLI

Source: the [google-gemini/gemini-cli](https://github.com/google-gemini/gemini-cli) source (`chatRecordingService.ts`, `projectRegistry.ts`, December 2026). Written from the source only; no real Gemini folder was read.

- **Transcripts:** `~/.gemini/tmp/<project id>/chats/session-<time>-<id>.jsonl`. Older versions wrote one `.json` file per session.
- **Project folder:** `~/.gemini/projects.json` maps each folder to its short project id, and `tmp/<project id>/.project_root` names it too. Older versions named the folder by the sha256 of the project path, which the reader matches against the registry.
- **Log format:** the first line is metadata; a line with an `id` is a message, and a later line with the same id replaces it; `{"$set": …}` merges fields (with `messages`, it rebuilds the conversation); `{"$rewindTo": id}` drops that message and everything after it.
- **Kept:** `user` and `gemini` messages and their tool call names. `info`, `error` and `warning` lines are skipped.

## GitHub Copilot CLI

Not read yet: the `~/.copilot/session-state/` format is not documented, and that folder sits next to login tokens, so it was not inspected.

## Meshy

Sources: [Meshy remote MCP](https://docs.meshy.ai/api/remote-mcp) and [meshy-3d-agent](https://github.com/meshy-dev/meshy-3d-agent).

- Meshy is a 3D generation service, not an agent. It exposes a **hosted MCP server** at `https://mcp.meshy.ai/mcp` (Streamable HTTP), which you sign in to with OAuth or a `msy_` API key. Its tools include text and image to 3D, texturing, remeshing, rigging, animation and downloads.
- The Meshy Desktop app does not expose a local MCP server. On Windows it installs to `%LOCALAPPDATA%\Programs\Meshy`, `%APPDATA%\Meshy Desktop` and `~/.meshy-desktop`.
- The older local server `@meshy-ai/meshy-mcp-server` is retired on 15 March 2027. Use the hosted one.
- Meshy also ships agent skills (`meshy-3d-agent`) that drive the Meshy CLI from Claude Code (`.claude/skills/`), Cursor (`.cursor/skills/`) and Codex (`.agents/skills/`).

**Connecting Claude Code to Meshy:**

```sh
claude mcp add -s user --transport http meshy https://mcp.meshy.ai/mcp
# then run /mcp in Claude Code, choose meshy, and Authenticate
```

In Claude Desktop, go to Customize → Connectors → Add custom connector and enter the same URL.

## Your side questions

**Can two Anthropic accounts share one project?** Only inside a Team or Enterprise organization: projects can be shared with members of the same organization, who get "can view" or "can edit" access. Individual Pro and Max accounts cannot share a project with another account ([Using projects](https://support.claude.com/en/articles/9519177-using-projects-in-claude-ai)). Across accounts, the practical route is what this tool does: export the knowledge as files and load it into the other account's project.

**Can Claude talk to Meshy directly?** Yes. Add Meshy's hosted MCP server to Claude Code or Claude Desktop, as shown above. Claude then calls Meshy's tools itself. The desktop app is not involved. `agent-handoff mcp add meshy --url https://mcp.meshy.ai/mcp --apply` writes that entry into every installed agent's config file for you.

# agent-handoff plan

The project's working plan and decision log: what was built, in which pull request, and why. Steps 1 to 9 are below; the team work that followed is planned in [TEAM_ORCHESTRATION.md](TEAM_ORCHESTRATION.md). Names of people and projects are left out on purpose: the examples are generic.

## Scaffold and prerequisites

What this project started from, and what was changed before and while building it.

**Started from:**

- The maintainer's handover guide, written with ChatGPT: phases for backing up `~/.claude`, asking each thread for a summary, and setting up a new account.
- The AI Studio prototype: an express + tsx server with a Gemini dependency, a Playwright bridge that scraped claude.ai, adapters for `~/.claude` JSONL and the claude.ai export zip, a redactor, a Markdown emitter, an MCP server and a CLI.

**What changed, and why:**

- **Stack:** Bun + Vite+ + TypeScript instead of express/tsx, with one headless command layer that the CLI, the local API, the UI and the MCP server all call.
- **No Gemini key:** the tool calls no LLM. Agents fill in `HANDOVER.md` themselves, over MCP or from a prompt.
- **Playwright scraping of claude.ai dropped:** it is fragile and against the grain of the product. The account data export is the supported way out.
- **claude.ai export reader rewritten** (PR 10): safe unzip, current `projects/<uuid>.json` layout, branch-aware chats, Project links to local folders.
- **Guide errors fixed** (now `docs/GUIDE.md`):
  - The PowerShell `Copy-Item` commands were split across lines and would not run.
  - There were two phases called "PHASE 4".
  - It implied Project threads are on your computer. Only locally run sessions are; web chats, Project knowledge and memory are on Anthropic's servers.
  - The `%APPDATA%\Claude\claude-code-sessions\` folder holds only titles and settings; transcripts are in `~/.claude/projects/`.
  - It did not mention the 30-day transcript cleanup or that transcripts can contain secrets.
  - The "ask each thread" prompt is replaced by an exported bundle plus a short prompt that fills in `HANDOVER.md`.

## Goal

Discover AI agent sessions on this computer (any agent, any form: CLI, desktop app, IDE extension, web), group them by project, and export handover bundles (Markdown plus a JSON manifest) so another Claude session or another agent can continue the work. Connect installed agents over MCP so they share that context directly, and cover Claude and Meshy end to end.

Driving use case: a game project (a claude.ai Projects-tab project worked through Claude Code sessions in several local folders, with Meshy for 3D assets). Nothing in the tool is tied to it; it only supplied realistic shapes of data.

## Current state (2026-12-22)

- **Released:** v0.2.0 (PR 32, merge commit a7c6a12, https://github.com/g-t-georgiev/agent-handoff/releases/tag/v0.2.0). Binaries for Windows x64, macOS arm64/x64 and Linux x64 plus SHA256SUMS. `dev` and `main` are at the same commit; Sync dev fast-forwards `dev` with the "sync-dev workflow" deploy key.
- **Reads:**
  - Claude Code (CLI, IDE, Desktop Code tab), Codex CLI, Gemini CLI, and Claude Desktop Cowork sessions kept on the computer.
  - Imported exports of claude.ai, ChatGPT, and the Gemini app's Google Takeout (best effort).
- **Writes:**
  - Handover bundles (`export`, with `--raw --config --user-config --account-memory --meshy --zip`).
  - `prepare` for claude-ai, claude-desktop, claude-code, chatgpt, gemini-web, codex (also cursor, copilot) and gemini-cli.
- **Connects:**
  - `mcp install`/`uninstall`/`status`, and `mcp add`/`remove` for other servers (such as Meshy) in every installed agent.
  - Local MCP server: 6 handover tools plus 7 exchange tools.
  - The live link for claude.ai, ChatGPT and the Gemini app: an exchange of messages and files only, `tunnel` (Tailscale Funnel or Cloudflare), OAuth approved by a terminal code.
- **Meshy:**
  - `balance` and `tasks`.
  - `export`, with files, texture maps and `--zip`.
  - `run`/`create`/`upload`, which spend credits behind a preview and a cap.
  - `import` into another account: keep the mesh, `--textures`, or recreate. It's resumable, with an id map.
- **Handover (PR 38):** PROJECT_HANDOVER layout, agent-neutral prompts as the main route, `handover request`/`request_handover` between agents, `handover import`, `handover fill`.
- **Released:** v0.3.0 (PR 43 version bump, PR 44 merge commit 43b6e2f, https://github.com/g-t-georgiev/agent-handoff/releases/tag/v0.3.0), 2026-12-20. dev and main at 43b6e2f.
- **Then:** collaboration mode (step 9, PRs 51–53), followed by team orchestration (PRs 55–76, [TEAM_ORCHESTRATION.md](TEAM_ORCHESTRATION.md)), the manual and the first-run tour.
- **Then, after the live team run (2026-12-22):** agents the runner wakes get agent-handoff's tools and the context of their work; trusted coordinators on this computer can have files changed; reviews run on a tier; work comes back by itself when its runner goes away, and Ctrl+C gives it back; A2A 1.0 next to 0.3, with streams; browser tests (`bun run test:browsers`).
- **Released:** v0.4.0 (PR 92 version bump, PR 93 merge commit 8906c59, https://github.com/g-t-georgiev/agent-handoff/releases/tag/v0.4.0), 2026-12-22. dev and main at 8906c59.
- **Next:** what is open in step 9b. The whole `scripts/live-agent.ts` set passed with real Claude Code on this state. Most open items need something this computer or its accounts do not have: a second computer or a tunnel, Codex and Gemini signed in, API keys that are billed, the real chat sites, a phone. Two need time or a choice: a hub that runs for days, and a real project to set up as a team.

## Steps

### 1. Verify the facts: done (PR 2)

- Researched where each agent keeps sessions and MCP config (table under "Answered questions"), corrected the original guide (now `docs/GUIDE.md`, PR 11).

### 2. Scaffold the repo: done (PRs 1, 3, 4)

- Bun + Vite+ + TypeScript; `src/core`, headless CLI, localhost API, React UI (PR 1); dev-server proxy fix (PR 3).
- CI on Ubuntu and Windows; rulesets `protect-dev` (squash PRs only) and `protect-main` (merge commits only), both with a deploy-key bypass (PR 4, PR 26).

### 3. Session readers and the bundle: done (PRs 1, 2, 6, 10, 17, 29, 30)

- [x] Claude Code sessions and auto memory (PR 1).
- [x] Handover bundle: START_HERE.md, HANDOVER.md, sessions/, notes/, manifest.json, redaction (PR 1).
- [x] Codex CLI and Gemini CLI (PR 6, from public source, fake fixtures).
- [x] claude.ai export: `import`, `link`/`unlink` (PR 10).
- [x] ChatGPT export (PR 17).
- [x] Claude Desktop Cowork kept on the computer (PR 29).
- [x] Gemini app Takeout, best effort (PR 30).
- `link` takes any web project key (claude-ai, chatgpt, gemini-web). It accepted only claude-ai keys until PR 33.
- [ ] Copilot CLI: waits for a documented format (`~/.copilot` sits next to login tokens; not read).
- [ ] Redact secrets in session titles shown in listings, not only in exports.

### 4. Agents over MCP: done (PRs 5, 7, 8, 9)

- [x] `mcp list`/`add`/`remove`: write a server into every installed agent's config, dry run first, backups (PR 5).
- [x] `mcp serve` (stdio) with handover tools and the `handover` prompt; `mcp install` (PR 7).
- [x] Connection status, repair of stale entries, Agents tab with preview and confirm (PR 8).
- [x] Standalone binary and release workflow; configs point at the binary (PR 9).
- [ ] Prefer an agent's own installer where it has one (`claude mcp add`), falling back to editing the file.

### 5. Claude to Claude, and Claude to other agents: done (PRs 13, 14, 15, 16, 22, 24)

- `prepare --for claude-ai | claude-code` (PR 13).
- Full Claude Code carry-over (`--raw --config --user-config`, `--sessions --memory`) (PR 14).
- claude.ai memories and `--for claude-desktop` (PR 15).
- `--for chatgpt | gemini-web | codex | gemini-cli` and `--zip` (PR 16).
- The agent matrix in GUIDE (PR 22).
- Bundle folder handling (PR 24).

### 6. Meshy: done (PRs 12, 18, 19, 20, 25, 28)

#### What Meshy offers (docs.meshy.ai, read 2026-12-20)

- **REST API** `https://api.meshy.ai/openapi/v2/`, `Authorization: Bearer msy_...`. Needs a Pro plan or higher; Free accounts get `402`. **No test mode**: every create spends credits.
- **Tasks:** text-to-3d, image-to-3d, multi-image-to-3d, remesh, retexture, rigging, animations, plus convert, resize, uv-unwrap, text-to-image and others. One read API for all: `GET /tasks/{id}`, `GET /tasks?type=&page_num=&page_size=(≤100)&sort_by=` returning `{ data, has_more }`. Task fields: `id, type, status, progress, created_at/finished_at/expires_at` (Unix ms), `consumed_credits, input, output { model_urls{glb,fbx,obj,usdz,stl,3mf,blend}, thumbnail_url, texture_urls, face_count }`. `GET /balance` is free.
- **Assets expire:** API task files are kept **3 days** after the task finishes (14 on Studio); URLs are signed and stop working at `expires_at`. Models made through Meshy's MCP server or web app follow the web app's retention.
- **No upload, no transfer, no workspace API** (still true in Dec 2026). Inputs are public URLs or data URIs. Remesh, retexture and rigging accept `model_url` as a GLB data URI up to 100 MB, which is the only way to put an existing model into an account over REST (5 to 10 credits, and the result is re-processed, not a copy). The MCP server has `create_upload` (100 MiB) instead.
- **Rate limits:** 20 requests/s on paid plans; 10 to 100 concurrent tasks; `429` with `Retry-After`.
- **MCP server** `https://mcp.meshy.ai/mcp`: 21 tools, read-only ones are `get_balance, get_account, get_task, list_tasks` (web-app models), `list_animations`. `download_model` returns links.
- **Meshy CLI** (`meshy-cli`, `MESHY_API_KEY` or `meshy auth login`) and agent skills (`meshy-3d-agent`) for Claude Code, Cursor and Codex.
- **Meshy Desktop:** no documented project format or local API; its folders hold only small `store.sqlite` files, no models (see step 8).
- **Deadlines:** `meshy-7` 3D generation retires 2026-12-31, `meshy-6` 2027-01-28; legacy `/text-to-3d` read routes and `mode` stop 2027-03-15. Use `/tasks` and current `ai_model` names.

#### What was built

- PR 12: REST client, `meshy balance`, `meshy tasks`.
- PR 18: `meshy export` catalog and `export --meshy`, plus the Meshy tab.
- PR 19: `meshy_brief`, `meshy run`/`create`/`upload` (preview, `--apply`, `--max-credits`).
- PR 20: `meshy import`.
- PR 25: `--zip`, streamed.
- PR 28: texture maps, `--textures`, the id map, resumable runs.

#### Decisions (2026-12-19)

1. The first user had made nothing in Meshy yet; their one model was a .glb a Claude Code session generated, so Claude → Meshy upload matters most.
2. `meshy export` downloads files by default, `--links-only` optional. Later: a generic "product file export" for other agents (what to export would have to be specified).
3. Credit-spending features approved, with a preview first and a credit cap.
4. Keys only from environment variables, never stored, for Meshy and every other agent.

### 7. Release 0.2.0: done (PRs 21, 23, 26, 31, 32)

- Version 0.2.0 (PR 23). Sync dev after a release (PR 21), pushed with a deploy key (PR 26).
- Changelog for PRs 1–30 (PR 31). `chore: merge dev into main` (PR 32), tag `v0.2.0`.
- The release workflow published every binary. Sync dev succeeded.

### 8. Before release: four more: done (PRs 27–30, 2026-12-19)

1. [x] (PR 27) **Live link = exchange, not remote access** (decided 2026-12-19: agents only need to communicate and exchange files). `mcp serve --http` offers only exchange tools: list_channels, read_messages, post_message, ack_message, list_files, get_file, put_file. They work on `~/.agent-handoff/exchange/<channel>/`, with:
   - strict channel and file names, exclusive creates, link checks;
   - 25 MB per file, 500 MB per channel, an allowed type list;
   - text redacted going out.

   Local files enter only through `share` (text redacted, bundles zipped); `send` and `inbox` are the user's side. The local stdio server offers the same tools next to its own. Remote callers post under their signed-in client name. There is no `--allow-write` and no remote session reading.

   Auth: a built-in OAuth 2.1 authorization server with RFC 9728/8414 metadata, DCR and CIMD, PKCE S256, resource-bound tokens, RFC 9207 `iss`, rotating refresh tokens, and hashed tokens in a 0600 file. Approval needs a one-time terminal code. Also a Host/Origin allowlist, rate limits, a request log, and an optional `AGENT_HANDOFF_MCP_TOKEN`. The server binds to 127.0.0.1 only.

   Tunnel: `agent-handoff tunnel` starts **Tailscale Funnel** (recommended) or `--via cloudflared`, prints the connector URL and stops both with Ctrl+C. Compared:

   |         | Funnel               | Cloudflare quick   | Cloudflare named   | ngrok                        |
   | ------- | -------------------- | ------------------ | ------------------ | ---------------------------- |
   | TLS     | ends on the device   | ends at Cloudflare | ends at Cloudflare | ends at ngrok                |
   | Account | free                 | none               | yes, plus a domain | yes                          |
   | URL     | stable               | random each run    | stable             | one free stable domain       |
   | Notes   | ports 443/8443/10000 | no SSE             |                    | browser interstitial on GETs |

   Funnel wins on encryption and stability; quick tunnels win on setup.
   - claude.ai: DCR and CIMD by default, static headers, authless; callback `https://claude.ai/api/mcp/auth_callback` (claude.com too); sign-in starts only on a 401; `resource` must equal the connector URL; requests come from Anthropic's servers over the public internet; Free plan: one custom connector. Sources: https://claude.com/docs/connectors/building/authentication.md, https://claude.com/docs/connectors/custom/add-unlisted.md, https://github.com/anthropics/claude-ai-mcp/issues/53
   - ChatGPT: OAuth (static credentials, CIMD preferred, or DCR), "No authentication" or "Mixed"; no static bearer tokens; S256 must be advertised; redirect `https://chatgpt.com/connector_platform_oauth_redirect` when the server returns `iss` (RFC 9207), else `https://chatgpt.com/connector/oauth/{id}`. Plans conflict (help article: Business/Enterprise/Edu; developer docs and staff posts: Plus/Pro too). Sources: https://developers.openai.com/apps-sdk/build/auth, https://developers.openai.com/api/docs/guides/developer-mode.md, https://help.openai.com/en/articles/12584461-developer-mode-and-mcp-apps-in-chatgpt
   - Gemini app: custom MCP apps by URL, US personal accounts 18+, English, DCR or manual credentials; redirect host not published (use `--allow-redirect-host`). Gemini Enterprise: Streamable HTTP, redirect `https://vertexaisearch.cloud.google.com/oauth-redirect`. Sources: https://support.google.com/gemini/answer/17209137, https://docs.cloud.google.com/gemini/enterprise/docs/connectors/custom-mcp-server/set-up-custom-mcp-server
   - MCP auth spec: https://modelcontextprotocol.io/specification/2025-06-18/basic/authorization, https://modelcontextprotocol.io/specification/2025-11-25/basic/authorization, https://modelcontextprotocol.io/specification/2026-07-28/changelog.md (DCR deprecated in favour of CIMD; both offered here).
   - Tunnels: https://developers.cloudflare.com/cloudflare-one/networks/connectors/cloudflare-tunnel/do-more-with-tunnels/trycloudflare/ (quick tunnels carry no SSE, hence JSON responses), https://tailscale.com/kb/1223/funnel (ports 443/8443/10000), https://ngrok.com/docs/faq/browser-warning (warning only on browser GETs).
   - Not done: Enterprise "MCP tunnels" and OpenAI's "Secure MCP Tunnel" (account-specific); the 2026-07-28 stateless protocol (the SDK in use negotiates 2025 revisions, which both apps still accept).

2. [x] (PR 28) **Meshy: as faithful as Meshy allows.**

   Done:
   - `meshy export` saves the texture maps (base_color, metallic, normal, roughness, emission) next to each model.
   - Rehost uses remesh with `convert_format_only` (mesh unchanged, the same formats).
   - `--textures` uses retexture on the saved GLB, with the saved base color as `image_style_url` (a data URI), `enable_original_uv` and PBR when the source had metallic or roughness maps.
   - Recreate keeps ai_model, topology, polycount, symmetry, art style and pose.
   - `import-map.json` holds old id → new ids, name, prompt and settings, written after every create and finish.
   - Re-runs skip moved models and poll unfinished ones instead of creating them again.

   Still impossible:
   - **No transfer or import API.** The changelog to Dec 2026 lists none; the only ways in are `model_url` or `input_task_id`. https://docs.meshy.ai/en/api/changelog
   - **Share links are not a transfer.** They need the model published to the Community and a paid plan to download, and there is no Share for Enterprise. https://help.meshy.ai/en/articles/11854507-how-to-share-model-url
   - **Community "Remix" makes a new model.** https://docs.meshy.ai/web-app-interface
   - **Workspaces** only let teammates read tasks, e.g. for printability checks.
   - **History, likes, credits and exact task ids can't move.**
   - **`convert_format_only` is deprecated** in favour of the Convert API (May 2026). Move to it when its fields are documented.
   - **Asset links expire** (API 3 days, Studio 14). Export with files, not `--links-only`, before importing. https://docs.meshy.ai/api/asset-retention

   Meshy Desktop (Windows, checked by folder names only): `%APPDATA%\Meshy Desktop\project-folders\<numeric id>\store.sqlite` (32 KB) and `skill-folders\<id>\store.sqlite`. No model files are stored locally, so copying them moves no models. Meshy's DCC connectors write per-project `.meshy-dcc/` folders, and its local MCP saves to `./meshy_output`. Neither is a transfer route. https://docs.meshy.ai/en/webapp/plugins/meshy-dcc/connectors, https://docs.meshy.ai/en/api/local-mcp

3. [x] (PR 29) **Claude Desktop Chat and Cowork.**
   - **Chat** is claude.ai conversations, covered by the claude.ai export and `import`. https://support.claude.com/en/articles/9450526
   - **Cowork**: the new `claude-desktop` adapter reads `local-agent-mode-sessions/**/local_<id>.json` metadata plus `local_<id>/audit.jsonl`. It looks under the documented 3P layout (`<appData>/Claude-3p`), plus `<appData>/Claude` and the MSIX `%LOCALAPPDATA%/Claude-Data/<pkg>` and `Packages/Claude_*`. It's tolerant: any metadata names, Claude Code-style or plain role records, and bad lines are skipped. Tests use fake fixtures only. https://claude.com/docs/third-party/claude-desktop/data-storage
   - **A test machine** (checked by structure only): `local-agent-mode-sessions` holds only `remote-session-spaces.json` and `scheduled-tasks.json`. There's no local transcript, because Cowork ran remotely. https://github.com/anthropics/claude-code/issues/45076 (Cowork does not sync to claude.ai)
   - Reports put cached Cowork text in the app's IndexedDB (https://github.com/anthropics/claude-code/issues/42890); checked below. Cookies and credential stores are never read.
   - **IndexedDB structure check (2026-12-19, with the owner's consent).** This looked at structure only: databases, stores, key paths and value types. No text was printed or kept, and the auth and device-key stores were skipped. Found in `https_claude.ai_0.indexeddb.leveldb`:
     - Databases: `claude-conversation-store` (stores `meta` and `trees`), `frame-*` caches, `keyval-store` and `claude-device-binding` (both skipped).
     - It caches only about 5 recently opened conversations, with fields like `lastOpenedAt`, `clearedByRule`, `approxBytes`, a `product` of `project` or `hub`, and version fields `v` and `treeV`. Large trees sit in `.blob` files.
     - Messages use claude.ai's own shape: `uuid`, `sender`, `parent_message_uuid`, and `content[]` with text, tool_use and tool_result blocks.
     - No Cowork product appeared.
     - **Decision: no reader.**
       - It's a partial cache that the app evicts by rule.
       - It's an internal format with its own version fields.
       - Reading it needs a LevelDB, Snappy, Blink/V8 and blob-file parser.
       - What it holds is already in the claude.ai export.
     - Revisit only if Cowork text shows up there.
   - **Manual route** for remote Cowork: ask Claude in the session to write a handover file, and copy its outputs.
   - **Still impossible:** an official Cowork export. The claude.ai export does not mention Cowork.
4. [x] (PR 30) **Gemini Takeout reader. Best effort.**
   - `import` recognises a Takeout by content: activity entries with a Gemini header, product or link, or HTML `outer-cell`s that mention Gemini. It keeps only the Gemini folders (activity file, attachments, Gems) and stores them in `~/.agent-handoff/gemini-web/<date>`.
   - The `gemini-web` adapter reads MyActivity.json, or the HTML when there's no JSON.
   - Heuristics, as named in `src/core/gemini-web/takeout.ts`:
     1. Link `gemini.google.com/app/<id>` = one conversation.
     2. Unlinked entries join when ≤ 30 min apart.
     3. Localized "Prompted" prefixes are stripped (en, de, ru, fr, es, it).
     4. Entries with no prompt and no response are activity and are dropped.
     5. In HTML, the first date-and-time line splits prompt from response.
   - Gems come from JSON under a "Gems" path, with names and instructions under any key. The format is unconfirmed, so this is tolerant.
   - Fixtures are fake, in both formats.
   - Sources: https://support.google.com/gemini/answer/16920332, plus the public parsers sgrodnik/gemini-takeout-to-openwebui, matthewmcneill/gemini-takeout-viewer, AlexArchitect-Dev/gemini-takeout-refinery and purarue/google_takeout_parser.
   - **Still impossible:**
     - Exact conversation boundaries for unlinked entries.
     - Canvas contents.
     - Generated images and video beyond attachment files.
     - A documented format.
     - Localized date lines in HTML that `Date.parse` can't read lose their time (the order is kept).

### 8b. Real-data test and project groups: done (PRs 34–37, 2026-12-20)

- Ran v0.2.0 on real data, with the owner's consent: projects, export, `mcp install` for Claude Code and Claude Desktop, prepare. All passed.
- Fixed: Windows path case split projects; worktrees as projects; `<wake>` titles; empty `mcp.json` (#34). Claude Desktop MSIX config path `%LOCALAPPDATA%\Claude-Data\<package>\claude_desktop_config.json` (#35). Role with a slash (#37).
- Added project groups (#36): `group create|add|remove|delete|list`, `group:<name>`, roles, history-only folders, links to groups, app and MCP.
- A typical group: a core repository, an engine repository with no local sessions (role unreal), and an older repository kept as history (reference/deprecated).
- On the test machine, nearly all local Claude Code transcripts carry `entrypoint: claude-desktop`: Desktop's Code tab writes ordinary Claude Code sessions. Possible later: show the entrypoint (Desktop, VS Code, CLI) per session.
- Cloud sessions (Projects-tab coordinator and threads, claude.ai/code): not on disk and, per the docs, not in the data export; no export API. Route: `claude --teleport <id>` in a clean checkout of the same repo (branch pushed, same account) makes a local transcript; compacted messages arrive only as the summary. Otherwise ask each thread to write `.handover/HANDOVER.md` or post to the exchange. Documented in GUIDE step 2.
- Install location (#45): the binary can live in a folder of its own on PATH; `mcp install` repairs agents that point at an old location. README's binary section uses generic paths.
- Build output folder: `compile` reads `AGENT_HANDOFF_BIN_DIR` (shell env first, then the repo's ignored `.env`, default `dist/bin`), so a build can land straight in the installed folder; a running exe is renamed to `.old`.

### 8c. Handover in the PROJECT_HANDOVER structure: done (PR 38)

**Why (2026-12-20):** the first real export did not follow the structure of the original guide (separate .md files). The Projects-tab coordinator, a cloud session, knew nothing of the tool or the format, so "do a handover" could not work without pasting the GUIDE, which defeats the purpose. A full rework was chosen.

**Decision (2026-12-20):**

- **Main route is a prompt, not the tool itself.** The tool builds a self-contained, agent-neutral prompt from the GUIDE's rules (`prompt coordinator`, `prompt thread`). The user pastes it wherever they want (Claude, ChatGPT, Gemini, Codex, any agent), and that agent creates and fills the files itself. No Claude-only wording.
- **Agents on the user's computer connect automatically.** For agents reachable from this computer, the initiator asks the receiver for the structure itself instead of the user pasting: `request_handover` over the live-link exchange (`post_message`, files back with `put_file`), or a local CLI agent run headless. Always previewed and confirmed first.
- **Meshy is not an LLM agent:** it is a 3D generation service and cannot write a handover; it stays on `meshy export`/`import`.
- **Cloud sessions** reach the live link only through the tunnel URL (custom connector or `.mcp.json`) and cannot be woken from outside: they act only when the user prompts them.
- Collaboration mode (step 9) comes after this PR and its release.

**Layout:** `<bundle>/PROJECT_HANDOVER/` (START_HERE, MASTER_CONTEXT, PROJECT_INSTRUCTIONS, PROJECT_MEMORY, PROJECT_ARCHITECTURE, GLOBAL_DECISIONS, THREAD_REGISTRY, CURRENT_STATE, MASTER_ROADMAP, THREAD_HANDOVERS, GIT_STATE, CROSS_THREAD_DEPENDENCIES, OPEN_QUESTIONS, NEXT_ACTIONS), `THREAD_HANDOVER/<slug>.md` with 12 sections, `CLAUDE_DATA_BACKUP/`, `MIGRATION_VERIFICATION.md`, `manifest.json`. Derived files are filled; judgement files get TO FILL blocks with the exact questions. Never invent content.

**Commands:** `prompt coordinator|thread [--name] [--file] [--zip]`, `handover import <dir|zip|pasted.md> <bundle>`, `handover fill <bundle> [--agent claude|codex|gemini] [--dry-run]` (the user's own subscription, no API keys; never on real data unless they ask). MCP: `get_handover_prompt`, `request_handover`, plus the updated read/write/export tools.

**After merge (2026-12-20):** a real project of about 40 sessions exported as 14 project files and 40 thread handovers, with about 500 TO FILL sections and no secrets found. A running binary can be locked by an MCP server, so the build keeps the old one aside.

**First real import (2026-12-20):** the coordinator pushed its handover files to a branch of the project's repository. Imported through a temporary worktree: 8 project files filled, 4 appended, 10 cloud thread handovers created, its MIGRATION_NOTES.md shown in MIGRATION_VERIFICATION. Fixed on the way: MIGRATION_NOTES.md import and skipped-file reporting (#40), duplicate appends on re-import (#41). GUIDE has the reply for when an agent offers to commit (#39).

**Finding:** many thread handovers share one title, because Remote Control splits one conversation into several local sessions that start with the same message. Possible follow-up: merge or number such sessions.

### 8d. Multi-repo handover layout: done (PR 42, 2026-12-20)

- Split only when 2+ repos were worked in; one repo stays flat.
- Project-wide files stay at the top of PROJECT_HANDOVER/ (START_HERE, MASTER_CONTEXT, GLOBAL_DECISIONS, MASTER_ROADMAP, THREAD_REGISTRY with a repos column, THREAD_HANDOVERS, CROSS_THREAD_DEPENDENCIES, OPEN_QUESTIONS, NEXT_ACTIONS summary, new REFERENCES.md).
- `PROJECT_HANDOVER/REPOS/<repo>/` with the same 8 files each: REPO_CONTEXT, INSTRUCTIONS, MEMORY, ARCHITECTURE, DECISIONS, CURRENT_STATE, GIT_STATE, NEXT_ACTIONS. Name from git remote, else folder name; owner on collision; manifest maps path ↔ name.
- Usage labels: worked (edit/write/commit seen in transcripts) → REPOS/; reference (read only, repos, folders or single files) and deprecated → REFERENCES.md with path, purpose, threads, commit read, still exists. Group roles override detection; cloud agents state it in the prompt.
- THREAD_HANDOVER/ stays flat; each file gets a "Repos:" line; section 5 per repo.
- Prompt and import learn `PROJECT_HANDOVER/REPOS/<name>/<file>`.
- Decided: hybrid layout; Git line for reference repos; deprecated repos with past work get a REPOS/ folder and are marked deprecated in REFERENCES.md; built now, before the release.
- Built: top-level PROJECT_INSTRUCTIONS/PROJECT_MEMORY kept in split bundles for project-wide items only (claude.ai instructions, unmatched notes); CURRENT_STATE stays at the top as a project summary too. Detection from Claude Code tool targets only; Codex/Gemini sessions count only by their folder.
- Real data: three REPOS/ folders (one deprecated); outside them, a few read-only files and files written in a removed worktree. A coordinator's flat-layout PROJECT_ARCHITECTURE/GIT_STATE import at the top; per-repo files need the new prompt or handover fill.

### 9. Collaboration mode: parts 1–3 done (PRs 51–53, 2026-12-20)

A second option next to handover: models and agents collaborate through the exchange instead of only handing over.

- Per-agent identities and keys, so the exchange knows who wrote what and who can access which channel.
- A shared task board: post, claim, done, attach result files.
- Versioned files in the exchange, so agents never overwrite each other's work (today: new names, never overwrites).
- A local runner that watches the exchange and wakes CLI agents headless (`claude -p`, `codex exec`, `gemini -p`) when a message or task is addressed to them. Web apps still need the user to prompt them.
- Research Google's Agent2Agent (A2A) protocol and adopt it where it fits, so other tools can join.

Split into three PRs:

1. [x] **Task board, versioned files, addressed messages** (PR 51, 9497d76). `<channel>/tasks.jsonl` append-only log; A2A v1.0 states (submitted, working, input-required, completed, failed, canceled, rejected; auth-required unused). Rules in core: one claim wins, only the owner reports, the addressee rejects, the poster cancels; the user (CLI, admin actor) moves any open task and reopens closed ones, remote agents never. Result files pinned to their version. Files: `files/<name>` is v1, `files/<stem>@v<n><ext>` later versions (`@` can't appear in a cleaned name); `baseVersion` for optimistic concurrency. Messages get `to`. Cross-process lock file `exchange/.<channel>.lock` (beside the channel so the channel limit still holds), stale after 30 s. CLI `task`, `send --to`; MCP `list_tasks`, `post_task`, `claim_task`, `update_task`, `list_file_versions` (also remote).
2. [x] **Per-agent identities and channel access** (PR 52, b41c1bc). `~/.agent-handoff/identities.json` (0600): name, channels (or *), key hash, bound OAuth client ids; policy for unbound connectors (all, default, for compatibility; or none). Keys `ahk_` + 32 random bytes, shown once or written to a new 0600 file with --key-file. HTTP auth order: static token, identity key, OAuth (bound → identity; unbound → own name, "(unverified)" when it collides with an identity or "user"). Every exchange tool checks the channel; list_channels filters. `mcp clients` lists registered connectors. Local stdio server unchanged (all channels); the runner (part 3) will start agents as an identity.
3. [x] **Local runner** (PR 53, 863dea1). Identity `run` config {agent, cwd, write, remote}. Messages and tasks posted over `mcp serve --http` carry `remote: true`. `runner` previews; `--apply` runs one at a time (max 5 per round, 20 min timeout), `--watch` loops (interval ≥ 5 s, default 30). Tasks are claimed before running; stdout is redacted, then posted as a reply (and the message acked) or as `task-<id>-result.md` with completed/failed. Write args (claude acceptEdits, codex workspace-write, gemini auto_edit; no web) only when identity.write && from === "user" && !remote, so remote text can't be laundered through a local agent's task. Remote work wakes an identity only with --from-remote (default off: even read-only, a local agent can read files and reply with them), always read-only. AGENT_HANDOFF_AGENT makes the agent's stdio server act as the identity. Replies to another runnable identity carry no `to`, so two agents can't ping-pong.

A2A (checked 2026-12-20): v1.0 is current (A2A-Version header; absent means 0.3); Agent Card at a well-known path; JSON-RPC, gRPC and HTTP+JSON bindings. Adopted now: the task state vocabulary. The Agent Card and A2A endpoint came later, in team orchestration step 20 (PR 75), and outside A2A agents as members in step 21 (PR 76). Sources: https://aaif.io/blog/a2a-v1-0-a-builder-s-guide-part-1-discovery-tasks-and-clients, https://docs.cloud.google.com/gemini-enterprise-cx/cx-agent-studio/reference/rpc/lf.a2a.v1

Live tests with real agents (`scripts/live-agent.ts`: message, task, read-only, write, review, review through a hub, `handover fill`):

- [x] Claude Code 2.1.319 on Windows: 7 of 7 on the compiled build (2026-12-22).
- [ ] Codex CLI: postponed (2026-12-22), nothing run yet. 0.179.0 is installed on the test computer; needs a sign-in. When it is taken up, run one check first (`--agent codex --only task`): OpenAI's help center lists Codex in the ChatGPT Free plan, but its pricing page names only the desktop app for Free, so the CLI may refuse a free account.
- [ ] Gemini, with a personal Google account: postponed (2026-12-22, stopped at the sign-in). Since 2026-06-18 Gemini CLI no longer serves personal accounts, free or Google AI Pro/Ultra; it still takes Code Assist Standard/Enterprise licenses and paid API keys. Google's replacement is Antigravity CLI (`agy`), which the runner does not support yet. In order:
  1. Research `agy`: read-only and write modes for headless runs (`agy -p`; its `--dangerously-skip-permissions` is not an option), the prompt on standard input, whether Google's terms allow a runner to start it on a personal account, and the reported hang without a terminal (google-antigravity/antigravity-cli issue 318).
  2. Add it as an agent of the runner, `handover request` and `handover fill`, beside `gemini`, and to `scripts/live-agent.ts`.
  3. Sign in with the personal account and run the live test.
  4. Say in the GUIDE and MANUAL which Google accounts work with which CLI.

  Sources: https://github.com/google-gemini/gemini-cli, https://developers.googleblog.com/an-important-update-transitioning-gemini-cli-to-antigravity-cli/, https://antigravity.google/docs/cli/headless, https://developers.openai.com/codex/pricing

- [ ] A hub on a separate computer, over a real tunnel.

### 9b. Not yet tested live (listed 2026-12-22)

Collaboration mode and the team features ([TEAM_ORCHESTRATION.md](TEAM_ORCHESTRATION.md)) that have not worked with the real thing yet. "Live" means a real agent, vendor API, account, device, chat site or second computer. The list comes from the live test in step 9 and from the session that built the teams, which tested by hand with scratch data on one Windows computer, over localhost, with stand-ins (scripted agents, a fake vendor, a fake passkey, a local webhook listener). Nearly everything also has automated tests.

Tick an item once it has worked live, with the date and version. A release that comes first should name what is still open here.

**Agents and the runner**

- [ ] Codex and Gemini agents (step 9, postponed; neither is installed on the maintainer's computer now). Run `bun scripts/live-agent.ts --agent codex` and `--agent gemini`. Look first at the `tools` check: how each CLI is handed agent-handoff's tools for one run (`src/cli/commands/work-start.ts`) follows its documentation and has never met the real program. For Codex, that `-c mcp_servers.…` works with `codex exec` and that `default_tools_approval_mode` is honored there; for Gemini, that `GEMINI_CLI_SYSTEM_DEFAULTS_PATH` and `trust` work without a terminal, also in a folder it was never asked to trust.
- [x] `runner --watch` and `runner hub --watch` over several rounds, a run that hit its time limit, and a stop with Ctrl+C in a Windows console (2026-12-22, real Claude Code; `hub-watch` in `scripts/live-agent.ts`): the agent ended and its task went back to the hub without using an attempt.
- [x] Work from remote agents (2026-12-22, dev after PR 80, real Claude Code; posted over HTTP with an identity key): not taken by default; read-only with `--from-remote`, even with `--write` set; files written once the identity is trusted as `peer`; trust lowered after posting counts. `owner` not tried.
- [x] Two real agents working together in one channel (2026-12-22, dev after PR 81, real Claude Code; `team-review` and `team-plan` in `scripts/live-agent.ts`): a worker and a reviewer over two attempts, and a lead whose subtasks a worker did.
- [x] Progress, heartbeats and the "stuck" state (2026-12-22, dev after PR 81, real Claude Code): beats during a run of 40 seconds; "stuck" within 90 seconds of killing the runner. Agents the runner wakes report their steps since the runner gives them tools.

**Hub and live link**

- [ ] A hub on a separate computer, over a real tunnel (step 9), kept running with `hub serve` and the GUIDE's systemd unit.
- [ ] A hub on Linux or macOS. CI only runs the tests and the binary's smoke test on Linux.
- [ ] claude.ai, ChatGPT and the Gemini app as connectors: sign-in, approval, binding to an identity, messages, files and tasks. By hand: approval of local sign-in requests, in the CLI and the app.
- [x] Restoring a `hub backup` (2026-12-22, dev after PR 80): made while the hub ran, unzipped into an empty data folder with Windows' own unzip and by script. Rooms, task history, file versions, identities, team versions, people, policy and the audit log were the same; identity and operator keys still worked.
- [ ] The app with a remote hub (`hub operator-key`, `hub remote`) on another computer over https. By hand (2026-12-22, one computer): live updates arrive within about a second and stay open while quiet. Two bugs found and fixed: updates did not come back after the hub was down, and went on after the key was revoked.
- [ ] `hub serve` over days. By hand (2026-12-22, a few minutes): `--standup` posted once and not again after a restart; `--workers` with an outside agent, `runner --watch` with a stand-in agent, eight writers and backups on one data folder finished all 40 tasks with no lock errors. Not run: API workers in the mix. `--watch` loops stopped after one failed round; fixed.

**Teams**

- [ ] Setting up a real project: `team init`, `check`, `apply`, and hub policy. By hand: a made-up project.
- [x] A coordinator the runner wakes (2026-12-22, real Claude Code; `team-lead` in `scripts/live-agent.ts`): it reported progress, posted dependent subtasks and a follow-up to itself, and was woken again to put the results together. `tools` checks progress, path claims and files, also for a hub.
- [x] Model routing by tier (2026-12-22, dev after PR 81, real Claude Code): light and standard started haiku and sonnet; a model id that does not exist fell back to the next alias.
- [x] Dependencies, and a rejected review (2026-12-22, dev after PR 81, real Claude Code): a held task started once the first was done and used its result; a rejected result came back a tier higher and was approved; a run out of attempts went to the coordinator. Reviews run on a tier too now, checked in the same run (haiku for both). This found that a second attempt never saw the reviewer's notes; fixed.
- [x] Budgets (2026-12-22, dev after PR 81, real Claude Code): a member over its daily budget was not started and the lead was told; `team report` had the same tokens and cost as Claude Code's own results. Other vendors report no usage.
- [ ] Notices to a real webhook service. By hand: a local listener. Standups, the audit log and a path claim worked in the live team run (2026-12-22).

**Members other than CLI agents**

- [ ] API workers with real Anthropic, OpenAI and Gemini keys (billed per token).
- [ ] People: an invite, a passkey on a real device, chat, comments and tasks on the hub's `/team/` page, and `person end` or `remove` during a session. Automated, except the real device: a virtual passkey in Chrome and Edge (`test:browsers`).
- [ ] Web chats with `brief`: paste the brief into a real chat, bring the answer back.
- [ ] The browser extension, loaded into Chrome and used on chatgpt.com, claude.ai and gemini.google.com: pairing, Fill, Read, Send answer, unpairing. Automated: the built extension in Chrome and Edge, against a local hub and a stand-in for chatgpt.com. The selectors in its site adapters have never met the real pages, so expect fixes. Read the sites' terms again first (extension/README.md).
- [ ] A2A: an outside agent platform as a client, and an outside agent as a team member. The official JavaScript SDK works with the hub's endpoint (2026-12-22, one computer): version 0.3.5 (A2A 0.3) and version 1.3.0 (A2A 1.0), both with their default settings, including streams. As a team member, only a fake outside agent was tried, in both versions.

**The app**

- [x] The team screens in a real browser (the desktop app's built-in Chromium, on scratch data, during team steps 19 to 21): Teams, New team, team rooms, Team setup, the `/team/` page and the guided tour. The problems found were fixed.
- [x] The same screens in ordinary Chrome, Edge and Firefox (2026-12-22): `bun run test:browsers` drives the tour, every tab, New team, a team room, the `/team/` page and the extension on scratch data, also in CI. Firefox has no virtual passkeys, so there only the sign-in page is opened.

**Known rough edges**

- An outside A2A agent whose card names another origin than the address it was fetched from is refused, by design. That `localhost` and `127.0.0.1` counted as different is fixed.
- After a rebuild, the browser could keep showing the old app page. The page is now sent with `Cache-Control: no-cache`. The original report was not reproduced, so watch for it.

### 10. Later

- More agents: Cursor, Windsurf and VS Code chat history once their formats are researched.
- Generic "product file export" for other agents (2026-12-19): what to export must be specified per agent.
- Move Meshy's v1 routes (image-to-3d, remesh, retexture, rigging) to v2, and `convert_format_only` to the Convert API, before 2027-03-15.
- The 2026-07-28 stateless MCP protocol once the SDK supports it.

## Skipped or impossible, and why

| Item                                                  | Why                                                                                                                                                      |
| ----------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Scraping claude.ai with a browser                     | Fragile and against the product; the data export is the supported way out                                                                                |
| claude.ai/ChatGPT/Gemini import                       | None of them has an import API; `prepare` writes files to paste and upload                                                                               |
| Remote access to the computer for web apps            | Decided 2026-12-19: agents only exchange messages and files. No remote session reading, no `--allow-write`                                               |
| Cowork sessions that ran remotely                     | No local files and no export (claude.ai's included). Manual route: a handover file written in the session                                                |
| Claude Desktop IndexedDB cache                        | Partial cache of ~5 recently opened claude.ai conversations, internal versioned format, evicted by rule; contents are in the claude.ai export (step 8.3) |
| Exact Meshy copies between accounts                   | No transfer API; share links need the Community and a paid plan; Remix makes a new model (step 8.2)                                                      |
| Meshy Desktop files as a transfer                     | Its folders hold only small `store.sqlite` files, no models                                                                                              |
| Exact Gemini app history                              | Takeout is an activity log; conversations are rebuilt by heuristics (step 8.4)                                                                           |
| Copilot CLI                                           | Format undocumented, folder next to login tokens                                                                                                         |
| Claude Code `plans/`, `todos/`, `tasks/`              | Undocumented and not tied to a project folder                                                                                                            |
| ChatGPT project names, instructions, files, memory    | Not in ChatGPT's export                                                                                                                                  |
| Enterprise "MCP tunnels" / OpenAI "Secure MCP Tunnel" | Account-specific; Tailscale Funnel and Cloudflare cover personal use                                                                                     |

## Answered questions

**Can two Anthropic accounts share one project?** Only inside a Team or Enterprise organization, whose members get "can view" or "can edit" access. Two personal (Pro/Max) accounts cannot share a Project ([Using projects](https://support.claude.com/en/articles/9519177-using-projects-in-claude-ai)). Across accounts, export the knowledge as files and load it into the other account's Project.

**Can Claude talk to Meshy directly?** Yes, through Meshy's hosted MCP server `https://mcp.meshy.ai/mcp` (Streamable HTTP; OAuth or an `msy_` API key). Meshy is a server, not a client. Meshy Desktop exposes no local MCP server. The old local `@meshy-ai/meshy-mcp-server` is retired on 15 March 2027. Meshy also ships agent skills (`meshy-3d-agent`) for Claude Code, Cursor and Codex. `agent-handoff mcp add meshy --url https://mcp.meshy.ai/mcp --apply` connects every installed agent.

**How long are Claude Code transcripts kept?** 30 days by default (`cleanupPeriodDays` in `~/.claude/settings.json`). Sessions started or continued in Claude Desktop are kept unless `desktopSessionCleanupPeriodDays` is set. Auto memory is never swept.

**What does `mcp install` do?** Writes an `agent-handoff` entry into each agent's MCP config, so the agent starts `agent-handoff mcp serve` itself when it needs it. Nothing runs in the background. Only on an explicit command or a confirmed button.

**Is the binary a proper CLI?** Yes. Every operation is a CLI command; the app (`serve`) is optional.

### Where agents keep their data (checked Dec 2026)

`~` is the home folder; `<appData>` is `%APPDATA%` on Windows, `~/Library/Application Support` on macOS, `~/.config` on Linux.

| Agent                            | Sessions                                                                                     | MCP config (user scope)                         | Read by agent-handoff     |
| -------------------------------- | -------------------------------------------------------------------------------------------- | ----------------------------------------------- | ------------------------- |
| Claude Code (CLI, IDE, Code tab) | `~/.claude/projects/<encoded cwd>/<session>.jsonl`                                           | `~/.claude.json`; project `.mcp.json`           | Yes                       |
| Claude Desktop (Cowork)          | `<appData>/Claude(-3p)/local-agent-mode-sessions/`, MSIX `%LOCALAPPDATA%/Claude-Data/<pkg>/` | `<appData>/Claude/claude_desktop_config.json`   | Yes, when kept locally    |
| Claude Desktop (Chat)            | claude.ai (Anthropic's servers)                                                              | same                                            | Via claude.ai export      |
| ChatGPT                          | OpenAI's servers                                                                             | Developer mode connectors (web)                 | Via data export           |
| Gemini app                       | Google's servers                                                                             | Custom MCP apps (US personal accounts)          | Via Takeout (best effort) |
| claude.ai web                    | Anthropic's servers                                                                          | Connectors in claude.ai settings                | Via data export           |
| GitHub Copilot CLI               | `~/.copilot/session-state/` (undocumented)                                                   | `~/.copilot/mcp-config.json`                    | No (later)                |
| VS Code (Copilot Chat)           | Not researched                                                                               | `<appData>/Code/User/mcp.json` (`servers` key)  | No (later)                |
| OpenAI Codex CLI                 | `~/.codex/sessions/YYYY/MM/DD/rollout-*.jsonl`                                               | `~/.codex/config.toml` (`[mcp_servers.<name>]`) | Yes                       |
| Gemini CLI                       | `~/.gemini/tmp/<project id>/chats/session-*.jsonl`                                           | `~/.gemini/settings.json`                       | Yes                       |
| Cursor                           | Not researched                                                                               | `~/.cursor/mcp.json`                            | No (later)                |
| Windsurf                         | Not researched                                                                               | `~/.codeium/windsurf/mcp_config.json`           | No (later)                |
| Meshy                            | Not an agent                                                                                 | Not a client; hosted server                     | n/a                       |

### Format notes

- **Claude Code:** subagent transcripts in `<session>/subagents/` (carried with `--raw`), large tool output in `<session>/tool-results/`; `CLAUDE_CONFIG_DIR` moves the folder. Not covered: `plans/`, `tasks/`, `history.jsonl`. Desktop's `claude-code-sessions/` has only titles and settings.
- **Claude Desktop Cowork:** `local-agent-mode-sessions/**/local_<id>.json` plus `local_<id>/audit.jsonl` (read by the `claude-desktop` adapter). Chat lives on claude.ai.
- **ChatGPT export:** `conversations*.json` with a `mapping` tree; current branch via `current_node`; projects by `gizmo_id` `g-p-*`.
- **Gemini Takeout:** `My Activity/Gemini Apps/MyActivity.json|html` (localized names), heuristics in `src/core/gemini-web/takeout.ts`.
- **Codex:** lines `{ timestamp, type, payload }`; `session_meta` has id, `cwd`, branch; `response_item` messages with `input_text`/`output_text`. Skips the `developer` role and injected `<environment_context>` blocks. Older rollouts have no `cwd` in meta. `CODEX_HOME` not read yet.
- **Gemini CLI:** first line metadata; `id` lines are messages (later same id replaces); `$set` merges; `$rewindTo` truncates. Project id from `~/.gemini/projects.json` or `.project_root`; older versions used sha256 of the path.
- **Copilot CLI:** format undocumented and the folder sits next to login tokens, so not read.
- **claude.ai export:** format undocumented (built from the help center and three public parsers: pdlourenco/ClaudeProjectExport, tyashin/Claude-export-data-parser, dev.to "Reading Claude's conversations.json"). Most chats carry no project id. Uploaded files and artifact contents are not included. Large exports come as several zips.

## Rules

- Local repo first, then push. Feature branches off `dev`; while one PR waits for CI, the next branch is built locally and pushed only after rebasing on the merged `dev`.
- Squash into `dev` (title + ` (#N)`, blank body); merge commit into `main`.
- Sync the local repo with `git pull --rebase`.
- Never read agent folders that hold login files, or Meshy's local folders, without the owner's consent. Never use a real Meshy key or call the live Meshy API unless the owner asks.

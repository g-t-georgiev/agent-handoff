#!/usr/bin/env bun
// agent-handoff CLI. The headless way to run every operation; the UI and the
// end-to-end tests use the same commands.

import fs from 'node:fs/promises';
import path from 'node:path';
import { parseArgs } from 'node:util';
import { DATA_DIR_ENV, resolveEnvironment, type McpServerSpec } from '../core/index.ts';
import {
  agentsCommand,
  BIN_ENV,
  exportCommand,
  handoverReadCommand,
  handoverWriteCommand,
  handoverFillCommand,
  handoverFillPlan,
  handoverImportCommand,
  handoverRequestCommand,
  savePromptCommand,
  promptCommand,
  importCommand,
  linkCommand,
  linksCommand,
  mcpAddCommand,
  mcpInstallCommand,
  mcpListCommand,
  mcpRemoveCommand,
  mcpStatusCommand,
  mcpUninstallCommand,
  meshyBalanceCommand,
  meshyExportCommand,
  meshyImportCommand,
  meshyRunCommand,
  meshyTasksCommand,
  MESHY_KEY_ENV,
  NotFoundError,
  prepareCommand,
  projectsCommand,
  readExportParts,
  sessionCommand,
  unlinkCommand,
  groupAddCommand,
  groupDeleteCommand,
  groupRemoveCommand,
  groupsCommand,
  parseGroupFolder,
  UsageError,
} from './commands/index.ts';
import {
  formatAgents,
  formatExport,
  formatHandover,
  formatHandoverWrite,
  formatFillPlan,
  formatHandoverFill,
  formatHandoverImport,
  formatHandoverRequest,
  formatImport,
  formatGroup,
  formatGroups,
  formatLinks,
  formatMcpAdd,
  formatMcpList,
  formatMcpStatus,
  formatMeshyBalance,
  formatMeshyExport,
  formatMeshyImport,
  formatMeshyRun,
  formatMeshyTasks,
  formatPrepare,
  formatProjects,
  formatSession,
  formatInbox,
  formatTunnelChoices,
  formatTask,
  formatTaskTree,
  formatClaims,
  formatPerson,
  formatTasks,
  formatIdentity,
  formatMcpClients,
  formatSignIns,
  formatRunner,
  formatApiWorker,
  formatA2AMembers,
  formatRunnerConfig,
  formatHubPolicy,
  formatTeam,
  formatRoom,
} from './format.ts';
import { inboxCommand, sendCommand, shareCommand } from './commands/exchange.ts';
import { taskCommand } from './commands/tasks.ts';
import { identityCommand, mcpClientsCommand } from './commands/identities.ts';
import { runnerCommand } from './commands/runner.ts';
import { roomCommand } from './commands/room.ts';
import { tunnelChoices } from './commands/tunnel.ts';
import { StopSwitch, stopOnSignals } from './commands/stop.ts';
import { rounds } from './rounds.ts';

const VERSION = '0.4.0';
const DEFAULT_PORT = 4317;
const DEFAULT_MCP_HTTP_PORT = 8765;
/** Optional static bearer token for `mcp serve --http`; read here only, never stored. */
const MCP_TOKEN_ENV = 'AGENT_HANDOFF_MCP_TOKEN';

function staticTokenFromEnv(): string | undefined {
  const token = process.env[MCP_TOKEN_ENV]?.trim();
  if (token === undefined || token === '') return undefined;
  if (token.length < 32) throw new UsageError(`${MCP_TOKEN_ENV} must be at least 32 characters.`);
  return token;
}

const HELP = `agent-handoff ${VERSION}
Find AI agent sessions and export them as handover bundles.

Usage:
  agent-handoff <command> [options]

Commands:
  agents                 List known agents and whether they are installed
  projects               List sessions grouped by project
  session <id>           Show one session
  export                 Write handover bundles
      --project <key>      Project key to export (repeatable)
      --session <id>       Session id to export (repeatable)
      --out <dir>          Output directory (default: ./handoff-output)
      --no-redact          Keep likely secrets instead of redacting them
      --raw                Also carry Claude Code transcripts (JSONL), subagents and memory files
      --config             Also carry the project's CLAUDE.md, .claude/ and .mcp.json
      --user-config        Also carry ~/.claude's CLAUDE.md, rules, skills, agents and commands
      --account-memory     Also add the claude.ai account memory (from an imported export)
      --zip                Also write each bundle as <bundle>.zip
      --meshy              Also save your Meshy tasks and their files in meshy/ (needs ${MESHY_KEY_ENV};
                           --since <date>, --links-only to skip downloads)
  prepare <bundle>       Turn an exported bundle into another agent's starting point
      --for claude-ai      claude.ai Project: instructions to paste, knowledge to upload
      --for claude-desktop The same for the desktop app's Projects
      --for chatgpt        ChatGPT project (or custom GPT): instructions and up to 5 files
      --for gemini-web     Gemini Gem (or NotebookLM): instructions and up to 10 files
                           (these four: --out <new folder>, --zip for one file to move)
      --for claude-code    Copy into <folder>/.handover/ and import it from CLAUDE.md;
                           add --sessions (resume old sessions), --memory, --config, --user-config
      --for codex          Same with an AGENTS.md block (also read by Cursor and Copilot;
                           aliases: agents-md, cursor, copilot)
      --for gemini-cli     Same with a GEMINI.md block that imports the handover
                           (these three: --out <project folder>; a dry run unless --apply;
                           existing files are backed up or kept)
  import <zip>...        Import a data export: claude.ai (Settings > Privacy > Export data), ChatGPT
                         (Settings > Data controls > Export data) or a Google Takeout of Gemini Apps
  link [<key> <folder>]  Join a web project (claude.ai, ChatGPT, Gemini app) with a local folder's project
                         or a group (group:<name>); no arguments lists links
  unlink <key>           Undo a link
  group [list]           Project groups: one project made of several folders (repositories)
  group create <name> <folder>[=<role>]...
                         Create a group, or add folders to it; a role such as core, unreal or
                         reference (reference/deprecated folders are history only). Its sessions
                         and notes then list and export as one project: --project "group:<name>"
  group add <name> <folder> [--role <role>]
                         Add a folder, or change its role
  group remove <name> <folder>...
                         Take folders out of a group
  group delete <name>    Delete a group (folders and sessions are not touched)
  handover read <dir>    Show a bundle's START_HERE.md, its PROJECT_HANDOVER files and what is still TO FILL
  handover write <dir> --as <file>
                         Replace one handover file, such as GLOBAL_DECISIONS.md or
                         THREAD_HANDOVER/<name>.md (a filled-in version is backed up)
      --file <path>        Markdown to write; standard input when omitted
  handover fill <dir>    Run an agent on this computer to fill the TO FILL sections from the
                         transcripts (your own sign-in; can take a long time and uses your plan)
      --agent <name>       claude (default), codex or gemini
      --dry-run            Show the command and prompt, run nothing
  handover import <src> <dir>
                         Merge handover files another agent wrote: a repository with .handover/,
                         a folder or zip of PROJECT_HANDOVER/ and THREAD_HANDOVER/ files, a
                         text file with "=== FILE: <path> ===" blocks, or exchange:<channel>
  handover request coordinator|thread
                         Ask another agent for the handover files (a preview unless --apply)
      --via exchange --channel <name>
                           Post the prompt to an agent on the live link; it answers with
                           handover-reply.md, then: handover import exchange:<name> <bundle>
      --via agent --cwd <repo> --bundle <dir> [--agent claude|codex|gemini]
                           Run a CLI agent read-only in the repository and import its reply
  prompt coordinator     Print a prompt for any agent (Claude, ChatGPT, Gemini, Codex...) to paste
                         to a project's coordinator, so it writes the PROJECT_HANDOVER and
                         THREAD_HANDOVER files itself
  prompt thread          The same for one thread; --name <short-name> names its file
      --file <path>        Save the prompt to a file instead of printing it
      --zip                Also put it in a folder with a .zip next to it
  mcp list               Show the MCP servers each installed agent uses
  mcp add <name>         Add an MCP server to agents (a dry run unless --apply)
      --url <url>          Remote server URL (Streamable HTTP)
      --header <K: V>      HTTP header for the remote server (repeatable)
      --command <cmd>      Local (stdio) server command, instead of --url
      --arg <arg>          Argument for --command (repeatable)
      --agent <id>         Only this agent (repeatable; default: every installed MCP client)
      --apply              Write the changes; each changed file is backed up first
  mcp remove <name>      Remove an MCP server from agents (a dry run unless --apply)
      --agent <id>         Only this agent (repeatable; default: every installed MCP client)
      --apply              Write the changes; each changed file is backed up first
  mcp status             Show which agents can start agent-handoff's own MCP server
  mcp install            Connect agents to agent-handoff's own MCP server, repairing
                         entries that point at an old location (a dry run unless --apply)
      --agent <id>         Only this agent (repeatable)
      --apply              Write the changes
  mcp uninstall          Disconnect agents from agent-handoff (a dry run unless --apply)
      --agent <id>         Only this agent (repeatable)
      --apply              Write the changes
  mcp serve              Run agent-handoff as an MCP server on standard input/output
  mcp serve --http       Serve the exchange (messages and files only) over HTTP on 127.0.0.1, with
                         OAuth sign-in approved by a code shown here
      --port <n>           Port (default: ${DEFAULT_MCP_HTTP_PORT})
      --public-url <url>   The https address of a tunnel you run yourself
      --allow-redirect-host <host>  Trust another sign-in redirect host (repeatable)
                           AGENT_HANDOFF_MCP_TOKEN (32+ characters) is also accepted as a bearer token
  mcp pending            Sign-in requests waiting for approval, with the label each sign-in page shows
  mcp approve <label>    Approve that request; its sign-in page carries on (no terminal code needed)
  mcp deny <label>       Deny it
  mcp revoke             Sign out every connector of mcp serve --http
  mcp clients            Connectors that signed in to mcp serve --http, and the identity each is bound to
  tunnel                 Put the exchange online for claude.ai, ChatGPT and the Gemini app, and stop it
                         with Ctrl+C. Uses Tailscale Funnel (encrypted to this computer, stable address)
      --via cloudflared    Cloudflare quick tunnel instead (no account; new address each run)
      --port <n>           Local port (default: ${DEFAULT_MCP_HTTP_PORT})
  tunnel list            Which tunnel tools are installed, and how to install one
  hub serve              Run the exchange on an always-on host (systemd or similar): mcp serve --http
                         plus /health, live events at /events, log lines and a clean stop on SIGTERM
      --tailscale          Read the public address from Tailscale (after tailscale funnel --bg <port>)
      --public-url <url>   Or the https address in front of it
      --listen <address>   Address to listen on (default: 127.0.0.1)
      --port <n>           Port (default: ${DEFAULT_MCP_HTTP_PORT})
      --workers            Also run the API workers and A2A members (worker --apply, a2a --apply)
                           every --interval s (30)
      --standup <HH:MM>    Post every team's standup daily at this UTC time, and tell the operator
  hub backup [<file>]    A consistent copy of the data folder, as a zip readable by you alone
                         (stop the hub and unzip it into an empty data folder to restore)
  hub operator-key       Make a key for your app on another computer (shown once)
      --label <name>       Which computer it is for
  hub operator-key list | revoke <id>
  hub remote [<url>]     Work with the hub at <url> from this computer's app (Team setup → Hub);
                         the key comes from AGENT_HANDOFF_OPERATOR_KEY. With no address: show it
      --off                Back to the hub on this computer
  hub notify test        Send a test notice to each webhook in hub policy (notify)
  hub policy             Show the hub policy (hub.json): model aliases, allowed vendors, budget ceilings,
                         the trust new identities start with
  hub policy check <file>  Check a hub policy file before it replaces hub.json
  hub policy init        Write a starter hub.json (refuses to overwrite one)
  send <channel> <text>  Post a message to an exchange channel
      --reply-to <id>      As a reply to that message
      --to <agent>         Address it to one agent
  inbox [channel]        List channels, or a channel's messages and files
      --since <id>         Only newer messages
  share <file or bundle> --channel <name>
                         Publish a file (text redacted) or a handover bundle (as a zip) to the exchange.
                         Sharing a name again adds a version; nothing is overwritten
  room [channel]         The team rooms (one per channel), or one room: participants, board, latest messages
      --keep <n>           How many of the latest messages to include (default 300)
  room create <name>     A new, empty team room
  team init [file]       A starter .agent-handoff/team.json from this hub's identities and policy (a preview
                         unless --apply); --project <name>, --channel <a,b>, --force to replace a file
  team save <file>       Write a team.json read from standard input, after checking its shape
  team check <file>      Check a project team configuration (.agent-handoff/team.json) against this hub:
                         errors, what hub policy narrows, warnings
  team apply <file>      What applying it would change; with --apply, store it as the project's active
                         configuration (a new version). --repo <dir>: where its rules files are read;
                         --goal <text>: a first message for the lead coordinator once applied
  team show [project]    Applied configurations, or one checked against today's policy, with its history
      --channel <name>     Only the teams working in this channel
  team diff <project> <file>  What applying the file would change
  team brief <project> <member>  A member's brief (rules, rule files, role, limits, team), as its agent gets it
  team report <project> [--since <date>] [--by member|tier|model|day]
                              Tokens and cost of the runs in a project, and today's budgets
  team standup <project> [--since <date>] [--post]
                              Done, in progress, in review and blocked work; --post sends it to the team
  team audit [<project>] [--since <date>] [--action <a,b>] [--actor <name>] [--limit <n>]
                              Who assigned, ran, reviewed, refused and changed what, newest first
  task list <channel>    The channel's task board (states as in A2A: submitted, working,
                         input-required, completed, failed, canceled, rejected)
      --state <state>      Only tasks in that state
      --to <agent>         Only tasks meant for that agent
  task show <channel> <id>          One task with its history and result files
  task post <channel> <title>       Post a task
      --to <agent>         Meant for that agent (anyone may claim it otherwise)
      --text <text>        Details
      --tier <name>        Its tier (light, standard, heavy...): the runner starts the model the team
                           configuration names for it, and refuses members not allowed that tier
      --skill <skill>      Meant for nobody: offered to team members with this skill
      --criteria <text>    An acceptance criterion the reviewer checks (repeatable)
      --parent <id>        The task this one is part of
      --depends-on <ids>   Tasks that must be completed first (comma-separated); until then it is held
      --reviewer <agent>   Who approves it before it is done (default: the team's reviewer for the tier)
  task tree <channel> <id>          A task and its subtasks, with holds and reviews
  task review <channel> <id>        Approve a task in review, or reject it (back to its owner)
      --approve | --reject
      --note <text>        What to fix (needed with --reject)
  task claim <channel> <id>         Take a task yourself
  task done <channel> <id>          Mark a task completed
      --note <text>        A short note
      --result <file>      A file in the channel holding the result (repeatable)
  task update <channel> <id> --state <state>   Move a task: reopen (submitted), cancel, and so on
  task progress <channel> <id>      Report where a task stands, shown on the board
      --step <n> --steps <n> --percent <n> --note <text>
  task comment <channel> <id> --text <text>   Comment on a task; @name tells that participant
  brief                  Work waiting for web-chat members (kind "connector")
      --notify             Also tell the people who run those chats (hub notification targets)
  brief <project> <member>   The brief to paste into that member's chat: charter and task
      --task <id>          That task (the oldest one waiting by default); --channel <name> if needed
  extension pair <project> <member>   A one-time code that pairs the browser extension with a web chat
  extension unpair <project> <member> End that pairing now (or --id <id>)
  extension list         Pairings of the browser extension, with when each was last used
  person invite <project> <member>  A one-time link for a person on the team (kind "person")
      --hours <n>          How long the link works (72)
      --url <address>      The hub's address, if hub serve has not recorded it
  person list            People, their passkeys, sessions and invites
  person end <identity>  End their sessions now
  person remove <identity>   End their sessions and delete their passkeys
  identity list          Agent identities: who may use which exchange channels
  identity add <name>    Add an agent identity
      --channels <a,b>     Channels it may use (* for all)
      --key                Make it a key, for agents that send a header (shown once)
      --key-file <path>    Write the key to a new file instead of showing it
      --client <id>        Bind a signed-in connector to it (see mcp clients)
  identity channels <name> --channels <a,b>   Change the channels it may use
  identity key <name>    A new key (the old one stops working); --key-file as above
  identity bind|unbind <name> --client <id>   Bind or unbind a signed-in connector
  identity run <name> --run <claude|codex|gemini> --cwd <folder>
                         Make it a CLI agent the runner wakes (--run none stops that)
      --write              May edit files in the folder, for work you post yourself
      --from-remote        Also wake it for remote agents' work (read-only unless they are trusted)
  identity trust <name> <remote|peer|owner>
                         How far work it posts is trusted (default remote: it runs read-only). As
                         peer or owner, its work wakes agents like yours, with write access where
                         they have --write; for a team's coordinator. Over the live link it must
                         prove who it is. A bound connector needs --confirm to go above remote
  identity remove <name> Remove an identity
  runner                 Wake CLI agents for messages and tasks addressed to them (a preview unless --apply)
      --apply              Start the agents (they use your own plans)
      --watch              With --apply: keep going, checking every --interval seconds (default 30, at least 5)
      --channel <name>     Only this channel
      --max <n>            At most n agents per round (default 5)
      --timeout <minutes>  Stop an agent after this long (default 20)
      --hub <url>          Take one identity's work from a hub on another computer instead, with
                           its key in AGENT_HANDOFF_KEY; run settings come from runner config
  worker                 Run the hub's API workers (team members with "kind": "api") on work addressed
                         to them; keys from ANTHROPIC_API_KEY, OPENAI_API_KEY, GEMINI_API_KEY
                         (a preview unless --apply; shows each key only as set or missing)
      --apply              Call the vendors' APIs (billed per token)
      --watch              With --apply: keep going, checking every --interval seconds (default 30, at least 5)
      --channel <name>     Only this channel
      --max <n>            At most n pieces of work per round (default 5)
  a2a                    Send work to the team's outside agents (members with "kind": "a2a") over A2A,
                         and follow what was sent; tokens from each member's keyEnv
                         (a preview unless --apply; shows each token only as set or missing)
      --apply              Send the work and follow it
      --watch              With --apply: keep going, every --interval seconds (default 30, at least 5)
      --channel <name>     Only this channel
      --max <n>            At most n new pieces of work per round (default 5)
  runner hub             The same, with the hub address saved by runner config
  runner config          Show or set how this computer runs the agent for a hub (runner.json)
      --hub <url>          The hub's address
      --run <claude|codex|gemini> --cwd <folder> [--write] [--from-remote]
                           The agent, its folder, and what it may do (--run none clears it)
  identity policy --unbound <all|none>        Channels for connectors without an identity (default all)
  meshy balance          Meshy credits left (needs ${MESHY_KEY_ENV}; free)
  meshy tasks            Meshy tasks, newest first (needs ${MESHY_KEY_ENV}; free)
      --type <type>        text-to-3d, image-to-3d, remesh, retexture, rig ...
      --since <date>       Only tasks created since then
      --limit <n>          At most n tasks
  meshy export           Save tasks as a catalog with their files and texture maps before Meshy's
                         links expire (free)
      --out <dir>          New or empty folder (default: ./meshy-export)
      --type, --since, --limit   Only some tasks, as for meshy tasks
      --formats <list>     glb,fbx,usdz (default), any others, or all
      --links-only         Keep Meshy's links only (they expire 3 days after a task)
      --zip                Also write the catalog as <dir>.zip
  meshy run <spec.json>  Create Meshy models from a spec (see the meshy_brief MCP prompt). SPENDS CREDITS:
                           a preview with the credit estimate unless --apply --max-credits <n> --out <dir>;
                           waits for each task and saves the results like meshy export
  meshy create --from <spec.json>   The same
  meshy upload <model>   Bring a local model (.glb, .fbx, .obj, .stl, .gltf; up to 100 MB) into Meshy
      --as remesh          5 credits, keeps the model as it is (default)
      --as retexture       10 credits, new textures from --prompt <text>
      --as rigging         5 credits, a rigged character (.glb only)
                           (a preview unless --apply --max-credits <n> --out <dir>)
  meshy import <catalog> Bring a meshy export into the account whose key is in MESHY_TARGET_API_KEY
      --mode rehost        Keep each saved GLB's mesh as it is, 5 credits each (default)
      --mode recreate      Run each saved prompt again, 20 to 35 credits each, a new result
      --textures           With rehost: retexture from the saved texture maps (10 credits each)
                           Keeps import-map.json (old → new ids) in --out; run again to resume
                           (a preview unless --apply --max-credits <n> --out <dir>)
  serve                  Start the API and web UI on localhost
      --port <n>           Port (default: ${DEFAULT_PORT})

Global options:
  --json                 Print machine-readable JSON
  --home <dir>           Treat <dir> as the home directory (for tests and backups)
  --claude-dir <dir>     Claude Code config directory (default: ~/.claude)
  --data-dir <dir>       agent-handoff's own data: exchange, identities, sign-ins, imports
                         (default: env ${DATA_DIR_ENV}, else ~/.agent-handoff)
  --bin <command>        How agents should start agent-handoff, for mcp install and status
                         (default: this binary, or bun on this repo; env ${BIN_ENV})
  -h, --help             Show this help
  -v, --version          Show the version

Exit codes: 0 ok, 1 unexpected error, 2 bad usage, 3 not found.
`;

/** Turns `mcp add` flags into a server spec. */
function buildSpec(
  name: string | undefined,
  values: { url?: string; header?: string[]; command?: string; arg?: string[] },
): McpServerSpec {
  if (!name)
    throw new UsageError('mcp add needs a server name, for example: mcp add meshy --url https://mcp.meshy.ai/mcp');
  if (values.url && values.command) throw new UsageError('Use either --url or --command, not both.');
  if (values.url) {
    const headers: Record<string, string> = {};
    for (const raw of values.header ?? []) {
      const sep = raw.indexOf(':');
      if (sep < 1) throw new UsageError(`Headers look like "Name: value", got: ${raw}`);
      headers[raw.slice(0, sep).trim()] = raw.slice(sep + 1).trim();
    }
    return { name, transport: 'http', url: values.url, ...(values.header?.length ? { headers } : {}) };
  }
  if (values.command) return { name, transport: 'stdio', command: values.command, args: values.arg ?? [] };
  throw new UsageError('mcp add needs --url for a remote server or --command for a local one.');
}

async function readStdin(): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const chunk of process.stdin) chunks.push(Buffer.from(chunk as Uint8Array));
  return Buffer.concat(chunks).toString('utf8');
}

async function main(argv: string[]): Promise<number> {
  let parsed;
  try {
    parsed = parseArgs({
      args: argv,
      allowPositionals: true,
      allowNegative: true,
      options: {
        json: { type: 'boolean', default: false },
        home: { type: 'string' },
        'claude-dir': { type: 'string' },
        'data-dir': { type: 'string' },
        bin: { type: 'string' },
        type: { type: 'string' },
        for: { type: 'string' },
        since: { type: 'string' },
        keep: { type: 'string' },
        limit: { type: 'string' },
        project: { type: 'string', multiple: true },
        session: { type: 'string', multiple: true },
        out: { type: 'string' },
        redact: { type: 'boolean', default: true },
        raw: { type: 'boolean', default: false },
        config: { type: 'boolean', default: false },
        'user-config': { type: 'boolean', default: false },
        'account-memory': { type: 'boolean', default: false },
        zip: { type: 'boolean', default: false },
        meshy: { type: 'boolean', default: false },
        'links-only': { type: 'boolean', default: false },
        formats: { type: 'string' },
        'max-credits': { type: 'string' },
        as: { type: 'string' },
        role: { type: 'string' },
        name: { type: 'string' },
        'dry-run': { type: 'boolean', default: false },
        prompt: { type: 'string' },
        from: { type: 'string' },
        mode: { type: 'string' },
        textures: { type: 'boolean', default: false },
        sessions: { type: 'boolean', default: false },
        memory: { type: 'boolean', default: false },
        port: { type: 'string' },
        http: { type: 'boolean', default: false },
        'public-url': { type: 'string' },
        listen: { type: 'string' },
        hub: { type: 'string' },
        repo: { type: 'string' },
        goal: { type: 'string' },
        by: { type: 'string' },
        force: { type: 'boolean' },
        tier: { type: 'string' },
        skill: { type: 'string' },
        criteria: { type: 'string', multiple: true },
        parent: { type: 'string' },
        'depends-on': { type: 'string' },
        reviewer: { type: 'string' },
        approve: { type: 'boolean' },
        step: { type: 'string' },
        steps: { type: 'string' },
        percent: { type: 'string' },
        reject: { type: 'boolean' },
        tailscale: { type: 'boolean', default: false },
        via: { type: 'string' },
        channel: { type: 'string' },
        'reply-to': { type: 'string' },
        to: { type: 'string' },
        text: { type: 'string' },
        note: { type: 'string' },
        state: { type: 'string' },
        result: { type: 'string', multiple: true },
        channels: { type: 'string' },
        key: { type: 'boolean', default: false },
        'key-file': { type: 'string' },
        client: { type: 'string' },
        unbound: { type: 'string' },
        run: { type: 'string' },
        write: { type: 'boolean', default: false },
        'from-remote': { type: 'boolean', default: false },
        confirm: { type: 'boolean', default: false },
        watch: { type: 'boolean', default: false },
        workers: { type: 'boolean', default: false },
        release: { type: 'boolean', default: false },
        hours: { type: 'string' },
        task: { type: 'string' },
        id: { type: 'string' },
        label: { type: 'string' },
        off: { type: 'boolean' },
        notify: { type: 'boolean', default: false },
        standup: { type: 'string' },
        post: { type: 'boolean', default: false },
        action: { type: 'string' },
        actor: { type: 'string' },
        interval: { type: 'string' },
        max: { type: 'string' },
        timeout: { type: 'string' },
        cwd: { type: 'string' },
        bundle: { type: 'string' },
        'allow-redirect-host': { type: 'string', multiple: true },
        url: { type: 'string' },
        header: { type: 'string', multiple: true },
        command: { type: 'string' },
        arg: { type: 'string', multiple: true },
        agent: { type: 'string', multiple: true },
        file: { type: 'string' },
        apply: { type: 'boolean', default: false },
        help: { type: 'boolean', short: 'h', default: false },
        version: { type: 'boolean', short: 'v', default: false },
      },
    });
  } catch (error) {
    process.stderr.write(`${(error as Error).message}\n\n${HELP}`);
    return 2;
  }

  const { values, positionals } = parsed;
  const [command, ...rest] = positionals;
  if (values.version) {
    process.stdout.write(`${VERSION}\n`);
    return 0;
  }
  if (values.help || !command) {
    process.stdout.write(HELP);
    return values.help ? 0 : 2;
  }

  // Read by selfServerSpec(), so the CLI, the app and `mcp serve` all agree.
  if (values.bin) process.env[BIN_ENV] = values.bin;

  const env = resolveEnvironment({
    ...(values.home ? { homeDir: values.home } : {}),
    ...(values['claude-dir'] ? { claudeDir: values['claude-dir'] } : {}),
    ...(values['data-dir'] ? { dataDir: values['data-dir'] } : {}),
  });

  const print = <T>(data: T, human: (d: T) => string): void => {
    process.stdout.write(values.json ? `${JSON.stringify(data, null, 2)}\n` : `${human(data)}\n`);
  };

  try {
    switch (command) {
      case 'agents':
        print(await agentsCommand(env), formatAgents);
        return 0;
      case 'projects':
        print(await projectsCommand(env), formatProjects);
        return 0;
      case 'session':
        print(await sessionCommand(env, rest[0]), formatSession);
        return 0;
      case 'export':
        print(
          await exportCommand(env, {
            ...(values.project ? { projectKeys: values.project } : {}),
            ...(values.session ? { sessionIds: values.session } : {}),
            ...(values.out ? { outDir: values.out } : {}),
            redact: values.redact,
            raw: values.raw,
            config: values.config,
            userConfig: values['user-config'],
            accountMemory: values['account-memory'],
            zip: values.zip,
            meshy: values.meshy,
            meshyLinksOnly: values['links-only'],
            ...(values.since ? { meshySince: values.since } : {}),
          }),
          formatExport,
        );
        return 0;
      case 'prepare':
        print(
          await prepareCommand(env, {
            ...(rest[0] ? { bundle: rest[0] } : {}),
            ...(values.for ? { target: values.for } : {}),
            ...(values.out ? { out: values.out } : {}),
            apply: values.apply,
            sessions: values.sessions,
            memory: values.memory,
            config: values.config,
            userConfig: values['user-config'],
            zip: values.zip,
          }),
          formatPrepare,
        );
        return 0;
      case 'import':
        print(await importCommand(env, { parts: await readExportParts(rest) }), formatImport);
        return 0;
      case 'link': {
        if (rest.length === 0) {
          print(await linksCommand(env), formatLinks);
          return 0;
        }
        print(await linkCommand(env, { key: rest[0], folder: rest[1] }), (l) => `Linked ${l.key} to ${l.folder}`);
        return 0;
      }
      case 'group':
      case 'groups': {
        const [sub, name, ...folders] = rest;
        if (!sub || sub === 'list') {
          print(await groupsCommand(env), formatGroups);
          return 0;
        }
        if (sub === 'create' || sub === 'add') {
          const parsed = folders.map((f) => parseGroupFolder(f, values.role));
          print(await groupAddCommand(env, { name, folders: parsed }), formatGroup);
          return 0;
        }
        if (sub === 'remove') {
          print(await groupRemoveCommand(env, { name, folders: folders.map((f) => ({ path: f })) }), formatGroup);
          return 0;
        }
        if (sub === 'delete') {
          print(await groupDeleteCommand(env, name), (r) => `Deleted group ${r.name}. Its folders were not touched.`);
          return 0;
        }
        throw new UsageError(
          'Use "group list", "group create|add <name> <folder>[=<role>]...", "group remove <name> <folder>..." or "group delete <name>".',
        );
      }
      case 'unlink':
        print(await unlinkCommand(env, rest[0]), (r) => `Unlinked ${r.key}`);
        return 0;
      case 'handover': {
        const [sub, dir] = rest;
        if (sub === 'read') {
          print(await handoverReadCommand(dir), formatHandover);
          return 0;
        }
        if (sub === 'import') {
          print(await handoverImportCommand(rest[1], rest[2], env), formatHandoverImport);
          return 0;
        }
        if (sub === 'fill') {
          const plan = await handoverFillPlan(dir, values.agent?.[0] ?? 'claude');
          process.stderr.write(`${formatFillPlan(plan, values['dry-run'])}\n`);
          if (values['dry-run']) return 0;
          print(await handoverFillCommand(plan), formatHandoverFill);
          return 0;
        }
        if (sub === 'request') {
          print(
            await handoverRequestCommand(env, {
              ...(rest[1] ? { kind: rest[1] } : {}),
              ...(values.name ? { name: values.name } : {}),
              ...(values.via ? { via: values.via } : {}),
              ...(values.channel ? { channel: values.channel } : {}),
              ...(values.agent?.[0] ? { agent: values.agent[0] } : {}),
              ...(values.cwd ? { cwd: values.cwd } : {}),
              ...(values.bundle ? { bundle: values.bundle } : {}),
              apply: values.apply,
            }),
            formatHandoverRequest,
          );
          return 0;
        }
        if (sub !== 'write') {
          throw new UsageError(
            'Use "handover read|write|fill <dir>", "handover import <src> <dir>" or "handover request coordinator|thread".',
          );
        }
        const markdown = values.file ? await fs.readFile(values.file, 'utf8') : await readStdin();
        print(await handoverWriteCommand(dir, markdown, values.as), formatHandoverWrite);
        return 0;
      }
      case 'prompt': {
        const result = promptCommand(rest[0], values.name);
        if (values.file || values.zip) {
          print(
            await savePromptCommand(rest[0], {
              ...(values.name ? { name: values.name } : {}),
              ...(values.file ? { file: values.file } : {}),
              zip: values.zip,
            }),
            (r) => `Wrote the ${r.kind} prompt to ${r.file}${r.zip ? `\nZip: ${r.zip}` : ''}`,
          );
        } else {
          print(result, (r) => r.prompt);
        }
        return 0;
      }
      case 'mcp': {
        const [sub, name] = rest;
        if (sub === 'list') {
          print(await mcpListCommand(env), formatMcpList);
          return 0;
        }
        if (sub === 'clients') {
          print(await mcpClientsCommand(env), formatMcpClients);
          return 0;
        }
        if (sub === 'pending' || sub === 'approve' || sub === 'deny') {
          const { signInsCommand } = await import('./commands/sign-ins.ts');
          print(
            await signInsCommand(env, {
              action: sub === 'pending' ? 'list' : sub,
              ...(name ? { request: name } : {}),
              by: 'cli',
            }),
            formatSignIns,
          );
          return 0;
        }
        if (sub === 'revoke') {
          const { createHttpMcpHandler } = await import('../mcp/http.ts');
          const handler = createHttpMcpHandler({ env, version: VERSION, port: 0, onApprovalRequest: () => {} });
          await handler.oauth.revokeAll();
          print({ revoked: true }, () => 'Every connector signed out; each must sign in again.');
          return 0;
        }
        if (sub === 'serve' && values.http) {
          const port = values.port ? Number(values.port) : DEFAULT_MCP_HTTP_PORT;
          if (!Number.isInteger(port) || port < 1 || port > 65535) throw new UsageError(`Invalid port: ${values.port}`);
          const staticToken = staticTokenFromEnv();
          const { startHttpMcpServer } = await import('../mcp/serve-http.ts');
          let started: ReturnType<typeof startHttpMcpServer>;
          try {
            started = startHttpMcpServer({
              env,
              version: VERSION,
              port,
              ...(values['public-url'] ? { publicUrl: values['public-url'] } : {}),
              ...(staticToken ? { staticToken } : {}),
              ...(values['allow-redirect-host']?.length ? { allowRedirectHosts: values['allow-redirect-host'] } : {}),
              onApprovalRequest: (r) =>
                process.stderr.write(
                  `\nSign-in request ${r.label} from "${r.clientName}" (returns to ${r.redirectHost}).\n` +
                    `If you started it, type this code on the approval page: ${r.code}\n` +
                    `(or run agent-handoff mcp approve ${r.label}). If you did not, ignore it: nothing is granted without approval.\n\n`,
                ),
            });
          } catch (error) {
            throw new UsageError((error as Error).message);
          }
          process.stderr.write(
            [
              `agent-handoff exchange over HTTP on ${started.local}/mcp (127.0.0.1 only)`,
              `Connector URL: ${started.resource}`,
              values['public-url']
                ? 'Add that URL as a custom connector in claude.ai or ChatGPT.'
                : 'Reachable from this computer only. `agent-handoff tunnel` puts it online for claude.ai and ChatGPT.',
              `Requests are logged to ${path.join(env.dataDir, 'mcp-http', 'requests.log')}. Stop with Ctrl+C.`,
              '',
            ].join('\n'),
          );
          return await new Promise<number>(() => {});
        }
        if (sub === 'work') {
          // For agents a runner wakes: their tools for one piece of work.
          const [, channel, kind, id] = rest;
          if (!channel || (kind !== 'task' && kind !== 'message') || !/^[1-9]\d*$/.test(id ?? '')) {
            throw new UsageError(
              'Runners start this: mcp work <channel> <task|message> <id> --as <identity> | --hub <url>',
            );
          }
          const { serveWork } = await import('../mcp/work-server.ts');
          await serveWork(env, VERSION, {
            channel,
            kind,
            id: Number(id),
            write: values.write,
            ...(values.as ? { identity: values.as } : {}),
            ...(values.hub ? { hub: values.hub } : {}),
          });
          return await new Promise<number>(() => {});
        }
        if (sub === 'serve') {
          // Standard output carries the protocol, so nothing else may print to it.
          const { serveStdio } = await import('../mcp/stdio.ts');
          await serveStdio(env, VERSION);
          return await new Promise<number>(() => {});
        }
        if (sub === 'status') {
          print(await mcpStatusCommand(env), formatMcpStatus);
          return 0;
        }
        const target = { ...(values.agent ? { agents: values.agent } : {}), apply: values.apply };
        if (sub === 'install') {
          print(await mcpInstallCommand(env, target), formatMcpAdd);
          return 0;
        }
        if (sub === 'uninstall') {
          print(await mcpUninstallCommand(env, target), formatMcpAdd);
          return 0;
        }
        if (sub === 'remove') {
          print(await mcpRemoveCommand(env, { ...target, ...(name ? { name } : {}) }), formatMcpAdd);
          return 0;
        }
        if (sub !== 'add') {
          throw new UsageError(
            'Use "mcp list", "mcp add <name>", "mcp remove <name>", "mcp status", "mcp install", "mcp uninstall" or "mcp serve".',
          );
        }
        print(
          await mcpAddCommand(env, {
            spec: buildSpec(name, values),
            ...(values.agent ? { agents: values.agent } : {}),
            apply: values.apply,
          }),
          formatMcpAdd,
        );
        return 0;
      }
      case 'meshy': {
        const [sub] = rest;
        if (sub === 'balance') {
          print(await meshyBalanceCommand(), formatMeshyBalance);
          return 0;
        }
        const filters = {
          ...(values.type ? { type: values.type } : {}),
          ...(values.since ? { since: values.since } : {}),
          ...(values.limit ? { limit: Number(values.limit) } : {}),
        };
        if (sub === 'export') {
          print(
            await meshyExportCommand({
              ...filters,
              ...(values.out ? { out: values.out } : {}),
              ...(values.formats ? { formats: values.formats } : {}),
              linksOnly: values['links-only'],
              zip: values.zip,
            }),
            formatMeshyExport,
          );
          return 0;
        }
        if (sub === 'run' || sub === 'create' || sub === 'upload') {
          const target = sub === 'create' ? values.from : rest[1];
          if (values['max-credits'] !== undefined && !/^\d+$/.test(values['max-credits'])) {
            throw new UsageError('--max-credits must be a whole number.');
          }
          print(
            await meshyRunCommand(
              {
                ...(sub === 'upload' ? (target ? { model: target } : {}) : target ? { spec: target } : {}),
                ...(values.as ? { as: values.as } : {}),
                ...(values.prompt ? { prompt: values.prompt } : {}),
                apply: values.apply,
                ...(values['max-credits'] !== undefined ? { maxCredits: Number(values['max-credits']) } : {}),
                ...(values.out ? { out: values.out } : {}),
                linksOnly: values['links-only'],
              },
              undefined,
              undefined,
              (message) => process.stderr.write(`${message}\n`),
            ),
            formatMeshyRun,
          );
          return 0;
        }
        if (sub === 'import') {
          if (values['max-credits'] !== undefined && !/^\d+$/.test(values['max-credits'])) {
            throw new UsageError('--max-credits must be a whole number.');
          }
          print(
            await meshyImportCommand(
              {
                ...(rest[1] ? { catalog: rest[1] } : {}),
                ...(values.mode ? { mode: values.mode } : {}),
                textures: values.textures,
                apply: values.apply,
                ...(values['max-credits'] !== undefined ? { maxCredits: Number(values['max-credits']) } : {}),
                ...(values.out ? { out: values.out } : {}),
                linksOnly: values['links-only'],
              },
              undefined,
              undefined,
              (message) => process.stderr.write(`${message}\n`),
            ),
            formatMeshyImport,
          );
          return 0;
        }
        if (sub !== 'tasks') {
          throw new UsageError('Use "meshy balance", "tasks", "export", "run", "create", "upload" or "import".');
        }
        print(
          await meshyTasksCommand({
            ...(values.type ? { type: values.type } : {}),
            ...(values.since ? { since: values.since } : {}),
            ...(values.limit ? { limit: Number(values.limit) } : {}),
          }),
          formatMeshyTasks,
        );
        return 0;
      }
      case 'tunnel': {
        const port = values.port ? Number(values.port) : DEFAULT_MCP_HTTP_PORT;
        if (!Number.isInteger(port) || port < 1 || port > 65535) throw new UsageError(`Invalid port: ${values.port}`);
        const via = values.via ?? 'tailscale';
        if (via !== 'tailscale' && via !== 'cloudflared')
          throw new UsageError('--via must be tailscale or cloudflared.');
        if (rest[0] === 'list') {
          print(tunnelChoices(), formatTunnelChoices);
          return 0;
        }
        const { runTunnel } = await import('./tunnel-run.ts');
        const staticToken = staticTokenFromEnv();
        return await runTunnel({
          env,
          version: VERSION,
          port,
          tool: via,
          ...(staticToken ? { staticToken } : {}),
          ...(values['allow-redirect-host']?.length ? { allowRedirectHosts: values['allow-redirect-host'] } : {}),
        });
      }
      case 'hub': {
        if (rest[0] === 'policy') {
          const { hubPolicyCommand } = await import('./commands/hub-policy.ts');
          const result = await hubPolicyCommand(env, {
            ...(rest[1] ? { action: rest[1] } : {}),
            ...(rest[2] ? { file: rest[2] } : {}),
          });
          print(result, formatHubPolicy);
          return result.ok ? 0 : 1;
        }
        if (rest[0] === 'notify') {
          if (rest[1] !== 'test') throw new UsageError('Usage: agent-handoff hub notify test');
          const { notifyTestCommand } = await import('./commands/hub-policy.ts');
          const result = await notifyTestCommand(env);
          print(result, (r) =>
            r.deliveries.map((d) => `${d.ok ? 'Sent' : 'Not sent'} to ${d.target}: ${d.detail}`).join('\n'),
          );
          return result.deliveries.every((d) => d.ok) ? 0 : 1;
        }
        if (rest[0] === 'backup') {
          const { backupCommand } = await import('./commands/hub-ops.ts');
          const result = await backupCommand(env, rest[1] ? { file: rest[1] } : {});
          print(
            result,
            (r) =>
              `Backed up ${r.files} files (${Math.ceil(r.bytes / 1024)} KB) to ${r.file}.\nIt holds everything agents shared and the hub's key hashes: keep it as safe as the hub.`,
          );
          return 0;
        }
        if (rest[0] === 'operator-key') {
          const { operatorKeyCommand, OPERATOR_KEY_ENV } = await import('./commands/hub-ops.ts');
          const result = await operatorKeyCommand(env, {
            ...(rest[1] ? { action: rest[1] } : {}),
            ...(rest[2] ? { id: rest[2] } : {}),
            ...(values.label ? { label: values.label } : {}),
          });
          print(result, (r) => {
            if (r.action === 'new') {
              return [
                `Operator key ${r.id} (${r.label}), shown once:`,
                '',
                `  ${r.key}`,
                '',
                `On the other computer, set ${OPERATOR_KEY_ENV} to it before agent-handoff serve, and set the hub with hub remote <address>.`,
                `Revoke it with: agent-handoff hub operator-key revoke ${r.id}`,
              ].join('\n');
            }
            if (r.action === 'revoke') return r.revoked ? `Revoked operator key ${r.id}.` : `No operator key ${r.id}.`;
            return r.keys.length
              ? r.keys
                  .map(
                    (k) =>
                      `${k.id}  ${k.label}  made ${k.created.slice(0, 10)}${k.lastUsed ? `, last used ${k.lastUsed.slice(0, 16).replace('T', ' ')}` : ', never used'}`,
                  )
                  .join('\n')
              : 'No operator keys. Make one with: agent-handoff hub operator-key --label <computer>';
          });
          return result.action === 'revoke' && !result.revoked ? 1 : 0;
        }
        if (rest[0] === 'remote') {
          const { remoteHubCommand, OPERATOR_KEY_ENV } = await import('./commands/hub-ops.ts');
          const result = await remoteHubCommand(env, {
            ...(rest[1] ? { url: rest[1] } : {}),
            ...(values.off ? { off: true } : {}),
          });
          print(result, (r) =>
            r.mode === 'local'
              ? 'The app works with the hub on this computer.'
              : [
                  `The app works with the hub at ${r.url}.`,
                  `${OPERATOR_KEY_ENV}: ${r.key}.`,
                  `The hub: ${r.reach === 'ok' ? 'answers and takes the key' : r.reach === 'no key' ? 'not checked without a key' : r.reach}.`,
                ].join('\n'),
          );
          return result.mode === 'remote' && result.reach !== 'ok' ? 1 : 0;
        }
        if (rest[0] !== 'serve')
          throw new UsageError(
            'Usage: agent-handoff hub serve [--tailscale | --public-url <url>] [--workers] [--standup <HH:MM>] | hub backup [<file>] | hub operator-key [list | revoke <id>] | hub remote [<url> | --off] | hub policy | hub notify test',
          );
        {
          // Tell the people who run web chats when work waits for them (once a day per task).
          const { chatNotices, recoverRuns } = await import('./hub-standup.ts');
          void chatNotices(env, (line) => process.stderr.write(`${line}\n`));
          void recoverRuns(env, (line) => process.stderr.write(`${line}\n`));
        }
        if (values.standup) {
          // A standup for every team, posted daily at this UTC time.
          const at = /^([01]\d|2[0-3]):([0-5]\d)$/.exec(values.standup);
          if (!at) throw new UsageError('--standup is a UTC time such as 09:00.');
          const { standupsDue } = await import('./hub-standup.ts');
          void standupsDue(env, Number(at[1]), Number(at[2]), (line) => process.stderr.write(`${line}\n`));
        }
        const stop = new StopSwitch();
        if (values.workers) {
          // The hub's API workers, in the same process: a round every --interval seconds.
          const { apiWorkerCommand } = await import('./commands/api-worker.ts');
          const { a2aMembersCommand } = await import('./commands/a2a-members.ts');
          const every = Math.max(5, Number(values.interval ?? 30) || 30) * 1000;
          void (async () => {
            while (!stop.stopped) {
              try {
                const result = await apiWorkerCommand(env, { apply: true, stop });
                if (result.jobs.length) process.stderr.write(`${formatApiWorker(result)}\n`);
              } catch (error) {
                process.stderr.write(`API workers: ${(error as Error).message}\n`);
              }
              try {
                const result = await a2aMembersCommand(env, { apply: true });
                if (result.jobs.length || result.followed.some((f) => f.outcome)) {
                  process.stderr.write(`${formatA2AMembers(result)}\n`);
                }
              } catch (error) {
                process.stderr.write(`A2A members: ${(error as Error).message}\n`);
              }
              await new Promise((resolve) => setTimeout(resolve, every));
            }
          })();
        }
        const port = values.port ? Number(values.port) : DEFAULT_MCP_HTTP_PORT;
        if (!Number.isInteger(port) || port < 1 || port > 65535) throw new UsageError(`Invalid port: ${values.port}`);
        const { runHub } = await import('./hub-run.ts');
        const staticToken = staticTokenFromEnv();
        const code = await runHub({
          env,
          stop,
          version: VERSION,
          port,
          tailscale: values.tailscale,
          ...(values.listen ? { host: values.listen } : {}),
          ...(values['public-url'] ? { publicUrl: values['public-url'] } : {}),
          ...(staticToken ? { staticToken } : {}),
          ...(values['allow-redirect-host']?.length ? { allowRedirectHosts: values['allow-redirect-host'] } : {}),
        });
        // The hub's own rounds (notices, workers) end with it.
        process.exit(code);
      }
      case 'send': {
        const replyTo = values['reply-to'] ? Number(values['reply-to']) : undefined;
        if (replyTo !== undefined && !Number.isInteger(replyTo))
          throw new UsageError('--reply-to must be a message id.');
        print(
          await sendCommand(env, {
            ...(rest[0] ? { channel: rest[0] } : {}),
            ...(rest.length > 1 ? { text: rest.slice(1).join(' ') } : {}),
            ...(replyTo !== undefined ? { replyTo } : {}),
            ...(values.to ? { to: values.to } : {}),
          }),
          (m) => `Posted message ${m.id} to ${rest[0]}${m.to ? ` for ${m.to}` : ''}.`,
        );
        return 0;
      }
      case 'inbox': {
        const since = values.since ? Number(values.since) : undefined;
        if (since !== undefined && !Number.isInteger(since)) throw new UsageError('--since must be a message id.');
        print(
          await inboxCommand(env, {
            ...(rest[0] ? { channel: rest[0] } : {}),
            ...(since !== undefined ? { since } : {}),
          }),
          formatInbox,
        );
        return 0;
      }
      case 'share': {
        print(
          await shareCommand(env, {
            ...(rest[0] ? { path: rest[0] } : {}),
            ...(values.channel ? { channel: values.channel } : {}),
          }),
          (r) =>
            `Shared ${r.name} (${(r.bytes / 1024).toFixed(1)} KB${r.version > 1 ? `, version ${r.version}` : ''}) to ${r.channel}` +
            (r.redacted ? `, ${r.redacted} likely secret(s) redacted` : '') +
            (r.note ? `. ${r.note}` : '.'),
        );
        return 0;
      }
      case 'extension':
      case 'extensions': {
        const { extensionCommand } = await import('./commands/extension.ts');
        const { formatExtension } = await import('./format.ts');
        const result = await extensionCommand(env, {
          ...(rest[0] ? { action: rest[0] } : {}),
          ...(rest[1] ? { project: rest[1] } : {}),
          ...(rest[2] ? { member: rest[2] } : {}),
          ...(values.id ? { id: values.id } : {}),
        });
        print(result, formatExtension);
        return 0;
      }
      case 'person':
      case 'people': {
        const { personCommand } = await import('./commands/people.ts');
        const hours = values.hours === undefined ? undefined : Number(values.hours);
        const result = await personCommand(env, {
          ...(rest[0] ? { action: rest[0] } : {}),
          ...(rest[0] === 'invite' && rest[1] ? { project: rest[1] } : {}),
          ...(rest[0] === 'invite' && rest[2] ? { member: rest[2] } : {}),
          ...(rest[0] !== 'invite' && rest[1] ? { identity: rest[1] } : {}),
          ...(hours !== undefined ? { hours } : {}),
          ...(values.url ? { url: values.url } : {}),
        });
        print(result, formatPerson);
        return 0;
      }
      case 'identity':
      case 'identities': {
        const result = await identityCommand(env, {
          ...(rest[0] ? { action: rest[0] } : {}),
          ...(rest[1] ? { name: rest[1] } : {}),
          ...(values.channels !== undefined ? { channels: values.channels } : {}),
          ...(values.key ? { key: true } : {}),
          ...(values['key-file'] ? { keyFile: values['key-file'] } : {}),
          ...(values.client ? { client: values.client } : {}),
          ...(values.unbound ? { unbound: values.unbound } : {}),
          ...(values.run ? { run: values.run } : {}),
          ...(values.cwd ? { cwd: values.cwd } : {}),
          ...(values.write ? { write: true } : {}),
          ...(values['from-remote'] ? { fromRemote: true } : {}),
          ...(rest[0] === 'trust' && rest[2] ? { trust: rest[2] } : {}),
          ...(values.confirm ? { confirm: true } : {}),
        });
        print(result, formatIdentity);
        return 0;
      }
      case 'runner': {
        const number = (value: string | undefined, name: string) => {
          if (value === undefined) return undefined;
          const n = Number(value);
          if (!Number.isFinite(n) || n <= 0) throw new UsageError(`--${name} must be a positive number.`);
          return n;
        };
        const interval = number(values.interval, 'interval') ?? 30;
        if (values.watch && !values.apply) throw new UsageError('--watch needs --apply.');
        if (interval < 5) throw new UsageError('--interval is at least 5 seconds.');
        const max = number(values.max, 'max');
        const timeoutMinutes = number(values.timeout, 'timeout');
        if (rest[0] === 'config') {
          const { runnerConfigCommand } = await import('./commands/hub-runner.ts');
          print(
            await runnerConfigCommand(env, {
              ...(values.hub !== undefined ? { hub: values.hub } : {}),
              ...(values.run ? { run: values.run } : {}),
              ...(values.cwd ? { cwd: values.cwd } : {}),
              ...(values.write ? { write: true } : {}),
              ...(values['from-remote'] ? { fromRemote: true } : {}),
            }),
            formatRunnerConfig,
          );
          return 0;
        }
        if (values.hub !== undefined || rest[0] === 'hub') {
          const { hubRunnerCommand, KEY_ENV } = await import('./commands/hub-runner.ts');
          // The key is read here only, at run time; never stored, logged or printed.
          const key = process.env[KEY_ENV]?.trim() || undefined;
          const stop = new StopSwitch();
          if (values.apply) stopOnSignals(stop, (line) => process.stderr.write(`${line}\n`));
          const hubOnce = (waitSeconds?: number) =>
            hubRunnerCommand(env, {
              apply: values.apply,
              stop,
              ...(values.hub ? { hub: values.hub } : {}),
              ...(key ? { key } : {}),
              ...(max !== undefined ? { max } : {}),
              ...(timeoutMinutes !== undefined ? { timeoutMinutes } : {}),
              ...(waitSeconds ? { waitSeconds } : {}),
            });
          const show = (r: Awaited<ReturnType<typeof hubOnce>>) =>
            `Hub ${r.hub}, working as ${r.identity ?? '?'}\n${formatRunner(r)}`;
          if (!values.watch) {
            print(await hubOnce(), show);
            return 0;
          }
          process.stderr.write('Taking work from the hub as it arrives; Ctrl+C stops.\n');
          for (;;) {
            try {
              // The hub holds the request until work arrives (up to 50 s), so there is no fixed delay.
              const result = await hubOnce(50);
              if (result.jobs.length || values.json) print(result, show);
            } catch (error) {
              process.stderr.write(`${(error as Error).message}\nTrying again in ${interval} s.\n`);
              await new Promise((resolve) => setTimeout(resolve, interval * 1000));
            }
          }
        }
        const stop = new StopSwitch();
        if (values.apply) stopOnSignals(stop, (line) => process.stderr.write(`${line}\n`));
        const runOnce = () =>
          runnerCommand(env, {
            apply: values.apply,
            stop,
            ...(values.channel ? { channels: [values.channel] } : {}),
            ...(max !== undefined ? { max } : {}),
            ...(timeoutMinutes !== undefined ? { timeoutMinutes } : {}),
          });
        if (!values.watch) {
          print(await runOnce(), formatRunner);
          return 0;
        }
        process.stderr.write(`Watching the exchange every ${interval} s; Ctrl+C stops.\n`);
        return await rounds(
          async () => {
            const result = await runOnce();
            if (result.jobs.length || values.json) print(result, formatRunner);
          },
          { intervalMs: interval * 1000, log: (line) => process.stderr.write(`${line}\n`) },
        );
      }
      case 'brief': {
        const { briefCommand } = await import('./commands/brief.ts');
        const result = await briefCommand(env, {
          ...(rest[0] ? { project: rest[0] } : {}),
          ...(rest[1] ? { member: rest[1] } : {}),
          ...(values.task ? { task: values.task } : {}),
          ...(values.channel ? { channel: values.channel } : {}),
          ...(values.notify ? { notify: true } : {}),
        });
        if (values.json) print(result, () => '');
        else if (result.action === 'brief') {
          // The brief alone on stdout, ready to paste or pipe; the person's notes on stderr.
          process.stdout.write(result.text);
          for (const note of result.notes) process.stderr.write(`\n${note}`);
          process.stderr.write('\n');
        } else {
          const lines = result.waiting.map(
            (w) =>
              `${w.member} (${w.project}): #${w.task.id} ${w.task.title} in ${w.channel}${w.task.tier ? ` · ${w.task.tier}` : ''}${w.task.review !== undefined ? ` · review of #${w.task.review}` : ''}`,
          );
          process.stdout.write(
            `${lines.length ? lines.join('\n') : 'Nothing waits for a web chat.'}${result.told ? `\nTold someone about ${result.told.length} of them.` : ''}\n`,
          );
        }
        return 0;
      }
      case 'team':
      case 'teams': {
        const { teamCommand } = await import('./commands/team.ts');
        const action = rest[0];
        const channels = values.channel
          ?.split(',')
          .map((c) => c.trim())
          .filter(Boolean);
        const result = await teamCommand(env, {
          ...(action ? { action } : {}),
          ...(['check', 'apply', 'init', 'save'].includes(action ?? '') && rest[1] ? { file: rest[1] } : {}),
          ...(action === 'init' && values.project?.[0] ? { project: values.project[0] } : {}),
          ...(action === 'init' && channels?.length ? { channels } : {}),
          ...(action === 'save' ? { text: await readStdin() } : {}),
          ...(values.force ? { force: true } : {}),
          ...(values.goal ? { goal: values.goal } : {}),
          ...(action === 'show' && rest[1] ? { project: rest[1] } : {}),
          ...(action === 'brief'
            ? { ...(rest[1] ? { project: rest[1] } : {}), ...(rest[2] ? { member: rest[2] } : {}) }
            : {}),
          ...(action === 'diff'
            ? { ...(rest[1] ? { project: rest[1] } : {}), ...(rest[2] ? { file: rest[2] } : {}) }
            : {}),
          ...(values.apply ? { apply: true } : {}),
          ...(values.repo ? { repo: values.repo } : {}),
          ...(action === 'show' && values.channel ? { channel: values.channel } : {}),
          ...(action === 'report' || action === 'standup' || action === 'audit'
            ? {
                ...(rest[1] ? { project: rest[1] } : {}),
                ...(values.since ? { since: values.since } : {}),
                ...(values.by ? { by: values.by } : {}),
              }
            : {}),
          ...(action === 'standup' && values.post ? { post: true } : {}),
          ...(action === 'audit' && values.action
            ? {
                actions: values.action
                  .split(',')
                  .map((a) => a.trim())
                  .filter(Boolean),
              }
            : {}),
          ...(action === 'audit' && values.actor ? { actor: values.actor } : {}),
          ...(action === 'audit' && values.limit ? { limit: Number(values.limit) } : {}),
        });
        print(result, formatTeam);
        return 'ok' in result && result.ok === false ? 1 : 0;
      }
      case 'room':
      case 'rooms': {
        const keep = values.keep === undefined ? undefined : Number(values.keep);
        print(
          await roomCommand(env, {
            ...(rest[0] ? { action: rest[0] } : {}),
            ...(rest[1] ? { name: rest[1] } : {}),
            ...(keep !== undefined ? { keep } : {}),
          }),
          formatRoom,
        );
        return 0;
      }
      case 'task':
      case 'tasks': {
        const result = await taskCommand(env, {
          ...(rest[0] ? { action: rest[0] } : {}),
          ...(rest[1] ? { channel: rest[1] } : {}),
          args: rest.slice(2),
          ...(values.state ? { state: values.state } : {}),
          ...(values.to ? { to: values.to } : {}),
          ...(values.text !== undefined ? { text: values.text } : {}),
          ...(values.tier ? { tier: values.tier } : {}),
          ...(values.skill ? { skill: values.skill } : {}),
          ...(values.criteria?.length ? { criteria: values.criteria } : {}),
          ...(values.parent ? { parent: values.parent } : {}),
          ...(values['depends-on'] ? { dependsOn: values['depends-on'] } : {}),
          ...(values.reviewer ? { reviewer: values.reviewer } : {}),
          ...(values.approve ? { approve: true } : {}),
          ...(values.step !== undefined ? { step: values.step } : {}),
          ...(values.steps !== undefined ? { steps: values.steps } : {}),
          ...(values.percent !== undefined ? { percent: values.percent } : {}),
          ...(values.reject ? { reject: true } : {}),
          ...(values.note !== undefined ? { note: values.note } : {}),
          ...(values.result?.length ? { results: values.result } : {}),
          ...(values.release ? { release: true } : {}),
        });
        print(result, (r) =>
          'claims' in r
            ? formatClaims(r.claims, r.released)
            : 'root' in r
              ? formatTaskTree(r.tasks)
              : 'tasks' in r
                ? formatTasks(r.tasks)
                : formatTask(r.task),
        );
        return 0;
      }
      case 'a2a': {
        const { a2aMembersCommand } = await import('./commands/a2a-members.ts');
        if (values.watch && !values.apply) throw new UsageError('--watch needs --apply.');
        const interval = values.interval ? Number(values.interval) : 30;
        if (!(interval >= 5)) throw new UsageError('--interval is at least 5 seconds.');
        const channels = values.channel
          ?.split(',')
          .map((c) => c.trim())
          .filter(Boolean);
        const once = () =>
          a2aMembersCommand(env, {
            apply: values.apply,
            ...(channels?.length ? { channels } : {}),
            ...(values.max ? { max: Number(values.max) } : {}),
          });
        if (!values.watch) {
          print(await once(), formatA2AMembers);
          return 0;
        }
        process.stderr.write(`Following A2A members every ${interval} s; Ctrl+C stops.\n`);
        return await rounds(
          async () => {
            const result = await once();
            if (result.jobs.length || result.followed.some((f) => f.outcome) || values.json)
              print(result, formatA2AMembers);
          },
          { intervalMs: interval * 1000, log: (line) => process.stderr.write(`${line}\n`) },
        );
      }
      case 'worker':
      case 'workers': {
        const { apiWorkerCommand } = await import('./commands/api-worker.ts');
        if (values.watch && !values.apply) throw new UsageError('--watch needs --apply.');
        const interval = values.interval ? Number(values.interval) : 30;
        if (!(interval >= 5)) throw new UsageError('--interval is at least 5 seconds.');
        const channels = values.channel
          ?.split(',')
          .map((c) => c.trim())
          .filter(Boolean);
        const stop = new StopSwitch();
        if (values.apply) stopOnSignals(stop, (line) => process.stderr.write(`${line}\n`));
        const once = () =>
          apiWorkerCommand(env, {
            apply: values.apply,
            stop,
            ...(channels?.length ? { channels } : {}),
            ...(values.max ? { max: Number(values.max) } : {}),
          });
        if (!values.watch) {
          print(await once(), formatApiWorker);
          return 0;
        }
        process.stderr.write(`Running API workers every ${interval} s; Ctrl+C stops.\n`);
        return await rounds(
          async () => {
            const result = await once();
            if (result.jobs.length || values.json) print(result, formatApiWorker);
          },
          { intervalMs: interval * 1000, log: (line) => process.stderr.write(`${line}\n`) },
        );
      }
      case 'serve': {
        const port = values.port ? Number(values.port) : DEFAULT_PORT;
        if (!Number.isInteger(port) || port < 0 || port > 65535) throw new UsageError(`Invalid port: ${values.port}`);
        // Imported lazily: the server needs Bun, every other command runs anywhere.
        const { startServer } = await import('../server/serve.ts');
        const url = startServer(env, { port });
        process.stdout.write(values.json ? `${JSON.stringify({ url })}\n` : `agent-handoff listening on ${url}\n`);
        return await new Promise<number>(() => {});
      }
      default:
        throw new UsageError(`Unknown command: ${command}`);
    }
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    if (values.json) process.stdout.write(`${JSON.stringify({ error: message })}\n`);
    else process.stderr.write(`${message}\n`);
    if (error instanceof UsageError) return 2;
    if (error instanceof NotFoundError) return 3;
    return 1;
  }
}

process.exitCode = await main(process.argv.slice(2));

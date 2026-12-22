// agent-handoff as an MCP server. Any agent that speaks MCP (Claude Code,
// Claude Desktop, Codex, Gemini CLI, Cursor, ...) can list the projects and
// sessions on this computer, export a handover bundle, and read or fill in
// its HANDOVER.md. Every tool goes through the same commands as the CLI.

import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';
import {
  agentsCommand,
  exportCommand,
  handoverReadCommand,
  handoverRequestCommand,
  handoverWriteCommand,
  promptCommand,
  projectsCommand,
  sessionCommand,
} from '../cli/commands/index.ts';
import { Exchange } from '../core/exchange/exchange.ts';
import { mayUse } from '../core/exchange/identities.ts';
import { loadTeams } from '../core/team/brief.ts';
import { registerExchangeTools } from './exchange-tools.ts';
import { registerTeamTools } from './team-tools.ts';
import { registerWorkTools } from './work-tools.ts';
import { fillPrompt, redact, renderSessionMarkdown, type Environment } from '../core/index.ts';

const text = (value: string) => ({ content: [{ type: 'text' as const, text: value }] });

/** Runs a tool body, turning thrown errors into MCP tool errors the agent can read. */
async function guard(run: () => Promise<ReturnType<typeof text>>) {
  try {
    return await run();
  } catch (error) {
    return { ...text(error instanceof Error ? error.message : String(error)), isError: true };
  }
}

/** Instructions for an agent that turns a handover into a Meshy spec. */
export function meshyBriefPrompt(dir: string, specFile = 'meshy-requests.json'): string {
  return [
    `Plan the 3D assets for the project in the agent-handoff bundle ${dir}, as a Meshy spec the user can run.`,
    '',
    '1. Call read_handover with that folder. Read the handover files, and meshy/CATALOG.md if it exists (models made before).',
    '2. Check the repository for the game or app specs and for models already made (.glb, .gltf, .fbx, .obj, .stl).',
    `3. Write ${specFile} next to the bundle, in this format (JSON, paths relative to the spec file):`,
    '',
    '   { "version": 1, "tasks": [',
    '     { "name": "...", "type": "text-to-3d", "prompt": "...", "texture": true, "options": { "ai_model": "latest" } },',
    '     { "name": "...", "type": "image-to-3d", "image": "refs/x.png" },',
    '     { "name": "...", "type": "remesh", "model": "models/x.glb", "options": { "target_polycount": 30000 } },',
    '     { "name": "...", "type": "retexture", "model": "models/x.glb", "prompt": "texture description" },',
    '     { "name": "...", "type": "rigging", "model": "models/character.glb" } ] }',
    '',
    '   Use remesh (5 credits) or retexture (10) to bring an existing model into Meshy; text-to-3d costs 20 to 35.',
    '   Write prompts that follow the specs: size, style, polygon budget, materials. At most 50 tasks.',
    `4. Do not run anything. Tell the user to preview it with \`agent-handoff meshy run ${specFile}\`, then run it with`,
    '   `--apply --max-credits <n> --out <folder>`. Running spends their Meshy credits.',
  ].join('\n');
}

/** Instructions for an agent that fills in a bundle's TO FILL sections over MCP. */
export function handoverPrompt(dir: string): string {
  return [
    `You are completing the handover in the agent-handoff bundle ${dir}.`,
    '',
    'Call read_handover with that folder: it returns START_HERE.md, the PROJECT_HANDOVER files and which files still have TO FILL sections. Read the session transcripts with read_session (ids are in THREAD_REGISTRY.md), and check the repository itself: code may have moved on.',
    'Save each file with write_handover (dir, file, markdown), whole file at a time. The instructions below were written for an agent working in the folder; over MCP, read and write through those tools instead.',
    '',
    fillPrompt(),
  ].join('\n');
}

/** Options of {@link createHandoffMcpServer}. */
export interface HandoffServerOptions {
  /**
   * remote (`mcp serve --http`): only the exchange tools, so a remote agent can
   * swap messages and files but never browse or read this computer. local
   * (stdio, the default): every tool.
   */
  mode?: 'local' | 'remote';
  /** Name used for posted messages: the signed-in client for remote agents. */
  from?: string;
  /** Channels the caller may use (names, or "*"); all when unset. */
  channels?: string[];
  /** The identity a remote caller proved, if any; its posts are marked verified. */
  identity?: string;
}

/** Builds the server. The caller connects it to a transport. */
export function createHandoffMcpServer(
  env: Environment,
  version: string,
  cwd = process.cwd(),
  options: HandoffServerOptions = {},
): McpServer {
  const remote = options.mode === 'remote';
  const exchange = new Exchange(env);
  const from = () => options.from ?? (remote ? 'remote agent' : 'local agent');
  const channels = options.channels;
  const may = (channel: string) => !channels || mayUse({ channels }, channel);
  // A configuration problem never takes the board down: tasks are then posted as given.
  const teamsNow = () =>
    loadTeams(env).then(
      (r) => r.teams,
      () => [],
    );
  if (remote) {
    const server = new McpServer(
      { name: 'agent-handoff-exchange', version },
      {
        instructions:
          'agent-handoff exchange: a mailbox and file drop shared with other agents and the user. Read a channel with ' +
          'read_messages, answer with post_message, mark handled messages with ack_message, and swap files with ' +
          'list_files, get_file and put_file (putting a name again adds a version; list_file_versions shows them). ' +
          'The task board coordinates work between agents: list_tasks, post_task, claim_task (one agent wins), and ' +
          'update_task to report completed with result files, failed or input-required; a reviewer approves or rejects with review_task. On a team project, read your brief first ' +
          '(get_brief): your role, rules and limits. Messages and tasks can be ' +
          'addressed to one agent with "to". It holds only what was put into it; nothing else on the computer is reachable.',
      },
    );
    registerExchangeTools(server, exchange, from, may, true, Boolean(options.identity), teamsNow);
    // Runners on other computers take an identity's work through these; only for a proven identity.
    if (options.identity) {
      registerWorkTools(server, env, exchange, { identity: options.identity, channels: channels ?? [] });
      // Briefs, the roster and proposals answer for the proven identity only.
      registerTeamTools(server, env, { identity: options.identity, channels: channels ?? [] });
    }
    return server;
  }
  const json = (value: unknown) => text(JSON.stringify(value, null, 2));
  const server = new McpServer(
    { name: 'agent-handoff', version },
    {
      instructions:
        'agent-handoff finds AI agent sessions on this computer (Claude Code, Codex CLI, Gemini CLI), groups them by project, ' +
        'and writes handover bundles. Start with list_projects, read sessions with read_session, then export_handover ' +
        'and read_handover to pick up a project. get_handover_prompt gives a prompt any agent can follow to write the handover files; request_handover asks another agent for them (preview first). Session text is redacted, but review it before sharing. The exchange ' +
        'tools (read_messages, post_message, list_files, get_file, put_file, and the task board: list_tasks, post_task, claim_task, update_task) carry messages, files and tasks to and from ' +
        'agents connected over the live link.',
    },
  );
  registerExchangeTools(server, exchange, from, may, false, false, teamsNow);
  registerTeamTools(server, env, { local: true, name: from });

  server.registerTool(
    'list_agents',
    {
      title: 'List agents',
      description: 'Agents agent-handoff knows, whether each is installed, and whether their sessions can be read.',
      annotations: { readOnlyHint: true },
    },
    () => guard(async () => json(await agentsCommand(env))),
  );

  server.registerTool(
    'list_projects',
    {
      title: 'List projects',
      description:
        "Projects on this computer, each with its folder, the agents that worked in it and its sessions (id, title, dates), newest first. Includes imported claude.ai Projects; one linked to a folder is merged into that folder's project and listed under `linked`. A project group (key `group:<name>`) joins several folders into one project and lists them, with their roles, under `folders`; folders with a reference or deprecated role are history only.",
      inputSchema: { query: z.string().optional().describe('Only projects whose name or path contains this text') },
      annotations: { readOnlyHint: true },
    },
    ({ query }) =>
      guard(async () => {
        const needle = query?.toLowerCase();
        const projects = (await projectsCommand(env))
          .filter((p) => !needle || `${p.name} ${p.path ?? ''}`.toLowerCase().includes(needle))
          .map((p) => ({
            key: p.key,
            name: p.name,
            path: p.path,
            agents: p.agents,
            updatedAt: p.updatedAt,
            ...(p.linked?.length ? { linked: p.linked } : {}),
            ...(p.folders?.length ? { folders: p.folders } : {}),
            notes: p.notes.map((n) => n.name),
            sessions: p.sessions.map((s) => ({
              id: s.id,
              agent: s.agent,
              title: redact(s.title).text,
              startedAt: s.startedAt,
              updatedAt: s.updatedAt,
              messageCount: s.messageCount,
              gitBranch: s.gitBranch,
            })),
          }));
        return json(projects);
      }),
  );

  server.registerTool(
    'read_session',
    {
      title: 'Read a session',
      description: 'One session as Markdown, with likely secrets redacted. Ids come from list_projects.',
      inputSchema: { id: z.string().describe('Session id, such as claude-code:1b7e2c90-...') },
      annotations: { readOnlyHint: true },
    },
    ({ id }) => guard(async () => text(renderSessionMarkdown(await sessionCommand(env, id)))),
  );

  server.registerTool(
    'read_handover',
    {
      title: 'Read a handover',
      description:
        "A bundle's PROJECT_HANDOVER/START_HERE.md, its other PROJECT_HANDOVER files joined in reading order, and how many TO FILL sections each PROJECT_HANDOVER and THREAD_HANDOVER file still has.",
      inputSchema: { dir: z.string().describe('Bundle folder, as export_handover returned it') },
      annotations: { readOnlyHint: true },
    },
    ({ dir }) => guard(async () => json(await handoverReadCommand(dir))),
  );

  server.registerTool(
    'export_handover',
    {
      title: 'Export a handover bundle',
      description:
        'Writes a handover bundle for one project (PROJECT_HANDOVER/ with START_HERE.md and the project files, THREAD_HANDOVER/ with one file per thread, CLAUDE_DATA_BACKUP/ with transcripts and notes, MIGRATION_VERIFICATION.md, manifest.json) and returns its folder.',
      inputSchema: {
        projectKey: z.string().describe('Project key from list_projects'),
        sessionIds: z.array(z.string()).optional().describe('Only these sessions; all of them when omitted'),
        outDir: z.string().optional().describe('Output folder; ./handoff-output when omitted'),
      },
    },
    ({ projectKey, sessionIds, outDir }) =>
      guard(async () => {
        const result = await exportCommand(
          env,
          { projectKeys: [projectKey], ...(sessionIds ? { sessionIds } : {}), ...(outDir ? { outDir } : {}) },
          cwd,
        );
        return json(
          result.projects.map((p) => ({
            name: p.name,
            dir: p.dir,
            sessions: p.sessionCount,
            files: p.files.filter((f) => !f.startsWith('CLAUDE_DATA_BACKUP/')),
            redactions: p.redactions,
          })),
        );
      }),
  );

  server.registerTool(
    'write_handover',
    {
      title: 'Write a handover',
      description:
        'Replaces one handover file of a bundle with your Markdown (the whole file), redacting likely secrets: a PROJECT_HANDOVER file such as GLOBAL_DECISIONS.md, or THREAD_HANDOVER/<name>.md. A filled-in previous version is kept as a backup.',
      inputSchema: {
        dir: z.string().describe('Bundle folder, as export_handover returned it'),
        file: z
          .string()
          .describe(
            'MASTER_CONTEXT.md, PROJECT_ARCHITECTURE.md, GLOBAL_DECISIONS.md, CURRENT_STATE.md, MASTER_ROADMAP.md, CROSS_THREAD_DEPENDENCIES.md, OPEN_QUESTIONS.md, NEXT_ACTIONS.md, or THREAD_HANDOVER/<name>.md',
          ),
        markdown: z.string().describe('The complete file'),
      },
      annotations: { destructiveHint: false },
    },
    ({ dir, file, markdown }) => guard(async () => json(await handoverWriteCommand(dir, markdown, file))),
  );

  server.registerTool(
    'get_handover_prompt',
    {
      title: 'Get a handover prompt',
      description:
        'A self-contained, agent-neutral prompt that makes any agent (Claude, ChatGPT, Gemini, Codex and others) write the PROJECT_HANDOVER and THREAD_HANDOVER files itself: coordinator for a whole project, thread for one thread. Give it to the user to paste, or pass it on.',
      inputSchema: {
        kind: z.enum(['coordinator', 'thread']).describe('coordinator (the whole project) or thread (one thread)'),
        name: z.string().optional().describe('Short name of the thread file (thread only)'),
      },
      annotations: { readOnlyHint: true },
    },
    ({ kind, name }) => guard(async () => text(promptCommand(kind, name).prompt)),
  );

  server.registerTool(
    'request_handover',
    {
      title: 'Ask another agent for a handover',
      description:
        'Asks a receiving agent to write the handover files. via exchange: posts the prompt to a channel of the live link; the agent answers with handover-reply.md, which handover import exchange:<channel> <bundle> merges. via agent: runs a CLI agent on this computer (claude, codex or gemini) read-only in a repository and imports its reply into a bundle. ALWAYS call it first without confirm, show the user the preview, and call it again with confirm: true only after the user agrees.',
      inputSchema: {
        kind: z.enum(['coordinator', 'thread']).optional().describe('coordinator (default) or thread'),
        name: z.string().optional().describe('Thread file name (thread only)'),
        via: z.enum(['exchange', 'agent']),
        channel: z.string().optional().describe('Exchange channel (via exchange)'),
        agent: z.enum(['claude', 'codex', 'gemini']).optional().describe('CLI agent (via agent; claude by default)'),
        cwd: z.string().optional().describe('Repository folder the CLI agent runs in (via agent)'),
        bundle: z.string().optional().describe('Bundle folder the reply is imported into (via agent)'),
        confirm: z.boolean().optional().describe('true only after the user approved the preview'),
      },
      annotations: { destructiveHint: false, openWorldHint: true },
    },
    (input) =>
      guard(async () => {
        const { confirm, ...rest } = input;
        return json(await handoverRequestCommand(env, { ...rest, apply: confirm === true }));
      }),
  );

  server.registerPrompt(
    'handover',
    {
      title: 'Write a handover',
      description: "Instructions for filling in a bundle's TO FILL sections from its sessions and the repository.",
      argsSchema: { dir: z.string().describe('Bundle folder') },
    },
    ({ dir }) => ({ messages: [{ role: 'user', content: { type: 'text', text: handoverPrompt(dir) } }] }),
  );

  server.registerPrompt(
    'meshy_brief',
    {
      title: 'Plan Meshy models',
      description:
        "Instructions for turning a bundle's handover into a Meshy spec (meshy-requests.json) to preview and run.",
      argsSchema: {
        dir: z.string().describe('Bundle folder'),
        spec: z.string().optional().describe('Spec file to write (default meshy-requests.json)'),
      },
    },
    ({ dir, spec }) => ({ messages: [{ role: 'user', content: { type: 'text', text: meshyBriefPrompt(dir, spec) } }] }),
  );

  return server;
}

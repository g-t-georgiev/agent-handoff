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
  handoverWriteCommand,
  projectsCommand,
  sessionCommand,
} from '../cli/commands/index.ts';
import { Exchange } from '../core/exchange/exchange.ts';
import { registerExchangeTools } from './exchange-tools.ts';
import { HANDOVER_SECTIONS, redact, renderSessionMarkdown, type Environment } from '../core/index.ts';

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
    '1. Call read_handover with that folder. Read HANDOVER.md, and meshy/CATALOG.md if it exists (models made before).',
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

/** Instructions for an agent that fills in a bundle's HANDOVER.md. */
export function handoverPrompt(dir: string): string {
  return [
    `You are writing the handover for the agent-handoff bundle in ${dir}.`,
    '',
    '1. Call read_handover with that folder to read START_HERE.md and the current HANDOVER.md.',
    '2. Read the session files and notes it lists, newest first, and check the repository itself: code may have moved on.',
    '3. Write a complete HANDOVER.md with these sections, in this order:',
    ...HANDOVER_SECTIONS.map((s) => `   - ${s}`),
    '4. Say what you could not verify instead of guessing. Do not copy secrets, tokens or credentials.',
    '5. Save it with write_handover. The previous version is kept as a backup.',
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
  if (remote) {
    const server = new McpServer(
      { name: 'agent-handoff-exchange', version },
      {
        instructions:
          'agent-handoff exchange: a mailbox and file drop shared with other agents and the user. Read a channel with ' +
          'read_messages, answer with post_message, mark handled messages with ack_message, and swap files with ' +
          'list_files, get_file and put_file. It holds only what was put into it; nothing else on the computer is reachable.',
      },
    );
    registerExchangeTools(server, exchange, from);
    return server;
  }
  const json = (value: unknown) => text(JSON.stringify(value, null, 2));
  const server = new McpServer(
    { name: 'agent-handoff', version },
    {
      instructions:
        'agent-handoff finds AI agent sessions on this computer (Claude Code, Codex CLI, Gemini CLI), groups them by project, ' +
        'and writes handover bundles. Start with list_projects, read sessions with read_session, then export_handover ' +
        'and read_handover to pick up a project. Session text is redacted, but review it before sharing. The exchange ' +
        'tools (read_messages, post_message, list_files, get_file, put_file) carry messages and files to and from ' +
        'agents connected over the live link.',
    },
  );
  registerExchangeTools(server, exchange, from);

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
      description: "A bundle's START_HERE.md and HANDOVER.md, and whether HANDOVER.md is still the blank template.",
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
        'Writes a handover bundle (START_HERE.md, HANDOVER.md, sessions, notes, manifest.json) for one project and returns its folder.',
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
          result.projects.map((p) => ({ name: p.name, dir: p.dir, files: p.files, redactions: p.redactions })),
        );
      }),
  );

  server.registerTool(
    'write_handover',
    {
      title: 'Write a handover',
      description:
        "Replaces a bundle's HANDOVER.md with your Markdown, redacting likely secrets. A filled-in previous version is kept as a backup.",
      inputSchema: {
        dir: z.string().describe('Bundle folder, as export_handover returned it'),
        markdown: z.string().describe('The complete HANDOVER.md'),
      },
      annotations: { destructiveHint: false },
    },
    ({ dir, markdown }) => guard(async () => json(await handoverWriteCommand(dir, markdown))),
  );

  server.registerPrompt(
    'handover',
    {
      title: 'Write a handover',
      description: "Instructions for filling in a bundle's HANDOVER.md from its sessions and the repository.",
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

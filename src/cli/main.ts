#!/usr/bin/env bun
// agent-handoff CLI. The headless way to run every operation; the UI and the
// end-to-end tests use the same commands.

import { parseArgs } from 'node:util';
import { resolveEnvironment, type McpServerSpec } from '../core/index.ts';
import {
  agentsCommand,
  exportCommand,
  mcpAddCommand,
  mcpListCommand,
  NotFoundError,
  projectsCommand,
  sessionCommand,
  UsageError,
} from './commands/index.ts';
import { formatAgents, formatExport, formatMcpAdd, formatMcpList, formatProjects, formatSession } from './format.ts';

const VERSION = '0.1.0';
const DEFAULT_PORT = 4317;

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
  mcp list               Show the MCP servers each installed agent uses
  mcp add <name>         Add an MCP server to agents (a dry run unless --apply)
      --url <url>          Remote server URL (Streamable HTTP)
      --header <K: V>      HTTP header for the remote server (repeatable)
      --command <cmd>      Local (stdio) server command, instead of --url
      --arg <arg>          Argument for --command (repeatable)
      --agent <id>         Only this agent (repeatable; default: every installed MCP client)
      --apply              Write the changes; each changed file is backed up first
  serve                  Start the API and web UI on localhost
      --port <n>           Port (default: ${DEFAULT_PORT})

Global options:
  --json                 Print machine-readable JSON
  --home <dir>           Treat <dir> as the home directory (for tests and backups)
  --claude-dir <dir>     Claude Code config directory (default: ~/.claude)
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
        project: { type: 'string', multiple: true },
        session: { type: 'string', multiple: true },
        out: { type: 'string' },
        redact: { type: 'boolean', default: true },
        port: { type: 'string' },
        url: { type: 'string' },
        header: { type: 'string', multiple: true },
        command: { type: 'string' },
        arg: { type: 'string', multiple: true },
        agent: { type: 'string', multiple: true },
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

  const env = resolveEnvironment({
    ...(values.home ? { homeDir: values.home } : {}),
    ...(values['claude-dir'] ? { claudeDir: values['claude-dir'] } : {}),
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
          }),
          formatExport,
        );
        return 0;
      case 'mcp': {
        const [sub, name] = rest;
        if (sub === 'list') {
          print(await mcpListCommand(env), formatMcpList);
          return 0;
        }
        if (sub !== 'add') throw new UsageError('Use "mcp list" or "mcp add <name>".');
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

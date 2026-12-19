#!/usr/bin/env bun
// agent-handoff CLI. The headless way to run every operation; the UI and the
// end-to-end tests use the same commands.

import { parseArgs } from 'node:util';
import { resolveEnvironment } from '../core/index.ts';
import {
  agentsCommand,
  exportCommand,
  NotFoundError,
  projectsCommand,
  sessionCommand,
  UsageError,
} from './commands/index.ts';
import { formatAgents, formatExport, formatProjects, formatSession } from './format.ts';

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

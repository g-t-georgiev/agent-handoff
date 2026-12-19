// HTTP API over the CLI command layer. Uses only the Fetch API (Request and
// Response), so it runs under Bun in production and under Node in tests.
//
//   GET  /api/health
//   GET  /api/agents
//   GET  /api/projects
//   GET  /api/sessions/<id>
//   POST /api/export        body: ExportInput
//   GET  /api/mcp
//   POST /api/mcp/add       body: McpAddInput
//   POST /api/mcp/remove    body: McpRemoveInput
//   GET  /api/mcp/status    agent-handoff's own server, per agent
//   POST /api/mcp/install   body: McpInstallInput (adds or repairs agent-handoff's own MCP server)
//   POST /api/mcp/uninstall body: McpInstallInput (removes it)
//
// Writes happen only when the body says `apply: true`; the UI always asks first.

import {
  agentsCommand,
  exportCommand,
  mcpAddCommand,
  mcpInstallCommand,
  mcpListCommand,
  mcpRemoveCommand,
  mcpStatusCommand,
  mcpUninstallCommand,
  NotFoundError,
  projectsCommand,
  sessionCommand,
  UsageError,
  type ExportInput,
  type McpAddInput,
  type McpInstallInput,
  type McpRemoveInput,
} from '../cli/commands/index.ts';
import type { Environment } from '../core/index.ts';

const LOCAL_HOSTS = new Set(['localhost', '127.0.0.1', '[::1]']);

function json(data: unknown, status = 200): Response {
  return new Response(JSON.stringify(data), {
    status,
    headers: { 'content-type': 'application/json; charset=utf-8' },
  });
}

function errorResponse(error: unknown): Response {
  if (error instanceof UsageError) return json({ error: error.message }, 400);
  if (error instanceof NotFoundError) return json({ error: error.message }, 404);
  return json({ error: error instanceof Error ? error.message : String(error) }, 500);
}

/**
 * Session data is private, so only answer requests addressed to this machine.
 * Checking the Host header blocks DNS-rebinding pages from reading the API.
 */
function isLocalRequest(request: Request): boolean {
  const host = new URL(request.url).hostname;
  return LOCAL_HOSTS.has(host) || LOCAL_HOSTS.has(`[${host}]`);
}

async function readJson<T>(request: Request): Promise<T> {
  try {
    return (await request.json()) as T;
  } catch {
    throw new UsageError('The request body must be JSON.');
  }
}

/** Builds the API handler. Returns undefined for paths outside `/api`, so the caller can serve static files. */
export function createApiHandler(env: Environment): (request: Request) => Promise<Response | undefined> {
  return async (request) => {
    const url = new URL(request.url);
    if (!url.pathname.startsWith('/api/')) return undefined;
    if (!isLocalRequest(request)) return json({ error: 'Only local requests are allowed' }, 403);

    try {
      const route = url.pathname.slice('/api/'.length);
      if (request.method === 'GET' && route === 'health') return json({ ok: true });
      if (request.method === 'GET' && route === 'agents') return json(await agentsCommand(env));
      if (request.method === 'GET' && route === 'projects') return json(await projectsCommand(env));
      if (request.method === 'GET' && route.startsWith('sessions/')) {
        return json(await sessionCommand(env, decodeURIComponent(route.slice('sessions/'.length))));
      }
      if (request.method === 'POST' && route === 'export') {
        return json(await exportCommand(env, await readJson<ExportInput>(request)));
      }
      if (request.method === 'GET' && route === 'mcp') return json(await mcpListCommand(env));
      if (request.method === 'POST' && route === 'mcp/add') {
        return json(await mcpAddCommand(env, await readJson<McpAddInput>(request)));
      }
      if (request.method === 'POST' && route === 'mcp/remove') {
        return json(await mcpRemoveCommand(env, await readJson<McpRemoveInput>(request)));
      }
      if (request.method === 'GET' && route === 'mcp/status') return json(await mcpStatusCommand(env));
      if (request.method === 'POST' && route === 'mcp/install') {
        return json(await mcpInstallCommand(env, await readJson<McpInstallInput>(request)));
      }
      if (request.method === 'POST' && route === 'mcp/uninstall') {
        return json(await mcpUninstallCommand(env, await readJson<McpInstallInput>(request)));
      }
      return json({ error: `No route for ${request.method} ${url.pathname}` }, 404);
    } catch (error) {
      return errorResponse(error);
    }
  };
}

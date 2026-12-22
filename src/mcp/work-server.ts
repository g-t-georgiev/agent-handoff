// `mcp work <channel> <task|message> <id>`: the MCP server a runner gives the agent it
// wakes, for that one piece of work (cli/commands/work-session.ts holds its tools). The
// board is on this computer, or on a hub: then each call goes to the hub's use_work_tool,
// signed in with the identity's key from the environment, and the hub decides.

import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { connectHub, hubEndpoint, KEY_ENV, type HubClient } from '../cli/commands/hub-runner.ts';
import { UsageError } from '../cli/commands/errors.ts';
import { WORK_TOOLS, WorkSession, type WorkRef, type WorkTool } from '../cli/commands/work-session.ts';
import type { Environment } from '../core/index.ts';

/** Where a session's tools run. */
export interface WorkBackend {
  tools(): Promise<WorkTool[]>;
  call(tool: string, args: unknown): Promise<{ text: string; error?: true }>;
}

/** The hub's side of a session, over the live link. */
export function hubBackend(hub: HubClient, work: Pick<WorkRef, 'channel' | 'kind' | 'id' | 'write'>): WorkBackend {
  const ask = (args: Record<string, unknown>) => hub.call('use_work_tool', { ...work, ...args });
  return {
    tools: async () => ((await ask({})) as { tools: WorkTool[] }).tools,
    call: async (tool, args) => (await ask({ tool, args })) as { text: string; error?: true },
  };
}

export async function createWorkServer(backend: WorkBackend, version: string): Promise<McpServer> {
  const server = new McpServer({ name: 'agent-handoff-work', version });
  for (const tool of await backend.tools()) {
    // A newer hub may name tools this version does not know.
    const spec = WORK_TOOLS[tool];
    if (!spec) continue;
    server.registerTool(tool, { description: spec.description, inputSchema: spec.input }, async (args: unknown) => {
      const { text, error } = await backend.call(tool, args);
      return { content: [{ type: 'text' as const, text }], ...(error ? { isError: true } : {}) };
    });
  }
  return server;
}

/** Serves a session over standard input/output until the agent closes the connection. */
export async function serveWork(
  env: Environment,
  version: string,
  work: Omit<WorkRef, 'identity'> & { identity?: string; hub?: string },
): Promise<void> {
  let backend: WorkBackend;
  if (work.hub) {
    const key = process.env[KEY_ENV]?.trim();
    if (!key) throw new UsageError(`${KEY_ENV} is not set.`);
    backend = hubBackend(await connectHub(hubEndpoint(work.hub), key), {
      channel: work.channel,
      kind: work.kind,
      id: work.id,
      write: work.write,
    });
  } else {
    if (!work.identity) throw new UsageError('Give the identity: --as <name>.');
    backend = new WorkSession(env, { ...work, identity: work.identity });
  }
  const server = await createWorkServer(backend, version);
  const transport = new StdioServerTransport();
  transport.onclose = () => process.exit(0);
  await server.connect(transport);
}

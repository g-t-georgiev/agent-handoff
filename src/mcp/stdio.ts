import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import type { Environment } from '../core/index.ts';
import { createHandoffMcpServer } from './server.ts';

/** Serves agent-handoff over standard input/output until the agent closes the connection. */
export async function serveStdio(env: Environment, version: string): Promise<void> {
  const server = createHandoffMcpServer(env, version);
  const transport = new StdioServerTransport();
  transport.onclose = () => process.exit(0);
  await server.connect(transport);
}

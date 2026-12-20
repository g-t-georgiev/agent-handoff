import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { AGENT_ENV, Identities } from '../core/exchange/identities.ts';
import type { Environment } from '../core/index.ts';
import { createHandoffMcpServer } from './server.ts';

/** Serves agent-handoff over standard input/output until the agent closes the connection. */
export async function serveStdio(env: Environment, version: string, agent = process.env[AGENT_ENV]): Promise<void> {
  let options = {};
  if (agent) {
    // An unknown name gets no channels rather than every channel.
    const caller = await new Identities(env).byName(agent).catch(() => ({ name: `${agent} (unknown)`, channels: [] }));
    options = { from: caller.name, channels: caller.channels };
  }
  const server = createHandoffMcpServer(env, version, process.cwd(), options);
  const transport = new StdioServerTransport();
  transport.onclose = () => process.exit(0);
  await server.connect(transport);
}

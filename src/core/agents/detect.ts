import fs from 'node:fs/promises';
import { adapterFor } from '../adapters/index.ts';
import type { Environment } from '../env.ts';
import type { AgentInfo } from '../types.ts';
import { AGENTS } from './registry.ts';

async function exists(target: string): Promise<boolean> {
  try {
    await fs.access(target);
    return true;
  } catch {
    return false;
  }
}

/** Probes the machine for every known agent. */
export async function detectAgents(env: Environment): Promise<AgentInfo[]> {
  return Promise.all(
    AGENTS.map(async (agent) => {
      const probes = agent.probes(env);
      const found = await Promise.all(probes.map(async (p) => ((await exists(p.path)) ? p : undefined)));
      const foundProbes = found.filter((p) => p !== undefined);
      const unverified = probes.some((p) => !p.verified);
      return {
        id: agent.id,
        name: agent.name,
        kind: agent.kind,
        installed: foundProbes.length > 0,
        foundPaths: foundProbes.map((p) => p.path),
        mcpClient: agent.mcpClient,
        ...(agent.mcpServerUrl ? { mcpServerUrl: agent.mcpServerUrl } : {}),
        ...(agent.sessionStore ? { sessionStore: agent.sessionStore(env) } : {}),
        mcpConfigs: agent.mcpConfigs?.(env) ?? [],
        sessionsSupported: adapterFor(agent.id) !== undefined,
        ...(unverified ? { notes: 'Some install paths for this agent are not verified yet.' } : {}),
      };
    }),
  );
}

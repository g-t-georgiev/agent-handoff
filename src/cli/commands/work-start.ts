// How each CLI agent gets agent-handoff's tools for one run (src/mcp/work-server.ts),
// without touching its settings: Claude Code takes MCP servers on the command line, Codex
// takes configuration overrides, and Gemini CLI reads a system-defaults file named by an
// environment variable, written for the run and removed after it.
//
// Nobody is there to approve a tool call, so each CLI is told to allow this server's tools.
// That is safe because the server itself decides what the agent may do. A key is never put
// on a command line or in a file: only the name of its environment variable is.
//
// Claude Code 2.1.319 is checked live. The Codex and Gemini settings follow their
// documentation (Dec 2026) and have not met the real CLIs yet.

import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import type { RunAgent } from '../../core/exchange/identities.ts';
import type { Environment } from '../../core/index.ts';
import { KEY_ENV } from './hub-runner.ts';
import { selfServerSpec } from './index.ts';
import type { WorkRef } from './work-session.ts';

/** The name agents see the server under. No underscore: Gemini CLI splits tool names there. */
export const WORK_SERVER = 'handoff-work';

export interface WorkCommand {
  command: string;
  args: string[];
}

/** The command that serves a piece of work's tools. */
export function workCommand(env: Environment, work: WorkRef & { hub?: string }, self = selfServerSpec()): WorkCommand {
  if (self.transport !== 'stdio') throw new Error('agent-handoff starts its own server over stdio.');
  // The same command that starts `mcp serve`, up to its last word.
  return {
    command: self.command,
    args: [
      ...(self.args ?? []).slice(0, -1),
      'work',
      work.channel,
      work.kind,
      String(work.id),
      ...(work.write ? ['--write'] : []),
      ...(work.hub ? ['--hub', work.hub] : ['--as', work.identity, '--data-dir', env.dataDir]),
    ],
  };
}

/** A TOML string; single-quoted where possible, so it needs no escapes on a command line. */
const toml = (value: string) => (/['\r\n]/.test(value) ? JSON.stringify(value) : `'${value}'`);

export interface WithTools {
  args: string[];
  env: Record<string, string>;
  /** Removes what was written for the run. */
  done: () => Promise<void>;
}

/** What to add to an agent's arguments and environment so that it has the tools. */
export async function withWorkTools(
  agent: RunAgent,
  args: readonly string[],
  server: WorkCommand,
  options: { write: boolean; hub: boolean },
): Promise<WithTools> {
  const nothing = { env: {}, done: async () => {} };
  if (agent === 'claude') {
    const config = JSON.stringify({ mcpServers: { [WORK_SERVER]: { type: 'stdio', ...server } } });
    const out = [...args];
    const allow = `mcp__${WORK_SERVER}`;
    const at = out.indexOf('--allowedTools');
    if (at >= 0) out[at + 1] = `${out[at + 1]},${allow}`;
    else out.push('--allowedTools', allow);
    // A read-only agent has these tools and no other servers; one with write access keeps the user's own.
    if (!options.write) out.push('--strict-mcp-config');
    out.push('--mcp-config', config);
    return { ...nothing, args: out };
  }
  if (agent === 'codex') {
    const table = [
      `command=${toml(server.command)}`,
      `args=[${server.args.map(toml).join(',')}]`,
      ...(options.hub ? [`env_vars=['${KEY_ENV}']`] : []),
      `default_tools_approval_mode='approve'`,
    ].join(',');
    const flags = ['-c', `mcp_servers.${WORK_SERVER}={${table}}`];
    return { ...nothing, args: args[0] === 'exec' ? ['exec', ...flags, ...args.slice(1)] : [...flags, ...args] };
  }
  return { args: [...args], ...(await geminiDefaults(server, options.hub)) };
}

const GEMINI_DEFAULTS = 'GEMINI_CLI_SYSTEM_DEFAULTS_PATH';

/** Defaults are Gemini's lowest layer, so the user's and an administrator's settings still win. */
async function geminiDefaults(server: WorkCommand, hub: boolean): Promise<Omit<WithTools, 'args'>> {
  const folder = await fs.mkdtemp(path.join(os.tmpdir(), 'agent-handoff-run-'));
  const file = path.join(folder, 'settings.json');
  let before: { mcpServers?: object } = {};
  try {
    if (process.env[GEMINI_DEFAULTS]) before = JSON.parse(await fs.readFile(process.env[GEMINI_DEFAULTS], 'utf8'));
  } catch {
    // Unreadable defaults are left out, as Gemini does.
  }
  // Gemini keeps variables that look like keys from a server unless they are named here.
  const env = hub ? { env: { [KEY_ENV]: '$' + KEY_ENV } } : {};
  const mcpServers = { ...before.mcpServers, [WORK_SERVER]: { ...server, trust: true, ...env } };
  await fs.writeFile(file, JSON.stringify({ ...before, mcpServers }), { mode: 0o600 });
  return {
    env: { [GEMINI_DEFAULTS]: file },
    done: async () => {
      await fs.unlink(file).catch(() => {});
      await fs.rmdir(folder).catch(() => {});
    },
  };
}

// Reads and edits agents' MCP config files, so one command can give every
// installed agent the same MCP server (for example Meshy's hosted server).
//
// Safety rules: nothing is written unless the caller applies a plan; a file
// that cannot be parsed is never rewritten; every file that is changed is
// backed up next to itself first; existing entries are never replaced.

import fs from 'node:fs/promises';
import path from 'node:path';
import { detectAgents } from '../agents/detect.ts';
import type { Environment } from '../env.ts';
import type { McpConfigLocation } from '../types.ts';
import { codexTomlBlock, jsonEntryFor, type McpServerSpec } from './entries.ts';

/** MCP servers found in one agent's config file. */
export interface McpConfigState {
  agent: string;
  agentName: string;
  path: string;
  exists: boolean;
  servers: string[];
  /** Set when the file exists but could not be read. */
  error?: string;
}

/** What adding a server would do to one config file. */
export interface McpChange {
  agent: string;
  agentName: string;
  path: string;
  status: 'add' | 'create' | 'exists' | 'unsupported' | 'error';
  message: string;
  /** New file content, for `add` and `create`. */
  after?: string;
}

/** Result of {@link applyMcpPlan}. */
export interface McpApplyResult {
  written: Array<{ path: string; backup?: string }>;
  skipped: McpChange[];
}

const NAME_PATTERN = /^[A-Za-z0-9_-]{1,64}$/;

/** Checks a server spec. Returns a reason when it is invalid. */
export function validateSpec(spec: McpServerSpec): string | undefined {
  if (!NAME_PATTERN.test(spec.name)) return 'The server name may only use letters, digits, "-" and "_".';
  if (spec.transport === 'http') {
    let url: URL;
    try {
      url = new URL(spec.url);
    } catch {
      return `Not a valid URL: ${spec.url}`;
    }
    if (url.protocol !== 'https:' && url.hostname !== 'localhost' && url.hostname !== '127.0.0.1') {
      return 'Remote MCP servers must use https.';
    }
  } else if (!spec.command.trim()) {
    return 'A stdio server needs a command.';
  }
  return undefined;
}

async function readText(file: string): Promise<string | undefined> {
  try {
    return await fs.readFile(file, 'utf8');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
    throw error;
  }
}

/** The key that holds servers in a JSON config, by format. */
function jsonKey(location: McpConfigLocation): 'mcpServers' | 'servers' {
  return location.format === 'json-servers' ? 'servers' : 'mcpServers';
}

/** Server names in a Codex TOML file: every `[mcp_servers.<name>]` table. */
export function tomlServerNames(text: string): string[] {
  const names = new Set<string>();
  for (const match of text.matchAll(/^\s*\[mcp_servers\.(?:"([^"]+)"|([A-Za-z0-9_-]+))(?:\.[^\]]*)?\]\s*$/gm)) {
    names.add(match[1] ?? match[2]!);
  }
  return [...names];
}

function parseJsonObject(text: string): Record<string, unknown> {
  const value: unknown = JSON.parse(text);
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('The file is not a JSON object.');
  return value as Record<string, unknown>;
}

function serverNamesIn(location: McpConfigLocation, text: string): string[] {
  if (location.format === 'toml-mcp_servers') return tomlServerNames(text);
  const servers = parseJsonObject(text)[jsonKey(location)];
  return servers && typeof servers === 'object' ? Object.keys(servers) : [];
}

/** Lists the MCP servers each installed agent is configured with. */
export async function listMcp(env: Environment): Promise<McpConfigState[]> {
  const states: McpConfigState[] = [];
  for (const agent of await detectAgents(env)) {
    if (!agent.installed) continue;
    for (const location of agent.mcpConfigs) {
      const base = { agent: agent.id, agentName: agent.name, path: location.path };
      try {
        const text = await readText(location.path);
        states.push({ ...base, exists: text !== undefined, servers: text ? serverNamesIn(location, text) : [] });
      } catch (error) {
        states.push({ ...base, exists: true, servers: [], error: (error as Error).message });
      }
    }
  }
  return states;
}

/**
 * Works out how adding `spec` would change each chosen agent's config, without
 * writing anything. With no `agents`, every installed MCP client is chosen.
 */
export async function planMcpAdd(env: Environment, spec: McpServerSpec, agents?: string[]): Promise<McpChange[]> {
  const detected = await detectAgents(env);
  const chosen = agents?.length
    ? detected.filter((a) => agents.includes(a.id))
    : detected.filter((a) => a.installed && a.mcpClient);

  const changes: McpChange[] = [];
  for (const agent of chosen) {
    const base = { agent: agent.id, agentName: agent.name };
    if (!agent.mcpClient || agent.mcpConfigs.length === 0) {
      changes.push({ ...base, path: '', status: 'unsupported', message: `${agent.name} is not an MCP client.` });
      continue;
    }
    // The first user-scope file is the one each agent documents for personal servers.
    const location = agent.mcpConfigs[0]!;
    const change = { ...base, path: location.path };
    let text: string | undefined;
    try {
      text = await readText(location.path);
    } catch (error) {
      changes.push({ ...change, status: 'error', message: (error as Error).message });
      continue;
    }

    if (location.format === 'toml-mcp_servers') {
      const current = text ?? '';
      if (tomlServerNames(current).includes(spec.name)) {
        changes.push({ ...change, status: 'exists', message: `"${spec.name}" is already configured.` });
        continue;
      }
      const separator = current && !current.endsWith('\n\n') ? (current.endsWith('\n') ? '\n' : '\n\n') : '';
      changes.push({
        ...change,
        status: text === undefined ? 'create' : 'add',
        message: `Add [mcp_servers.${spec.name}].`,
        after: `${current}${separator}${codexTomlBlock(spec)}`,
      });
      continue;
    }

    const entry = jsonEntryFor(agent.id, spec);
    if (!entry) {
      changes.push({ ...change, status: 'unsupported', message: `No config writer for ${agent.name} yet.` });
      continue;
    }
    let config: Record<string, unknown>;
    try {
      config = text === undefined ? {} : parseJsonObject(text);
    } catch (error) {
      // JSON with comments (VS Code) or a broken file: leave it to the user.
      changes.push({
        ...change,
        status: 'error',
        message: `Could not parse the file, so it was left alone: ${(error as Error).message}`,
      });
      continue;
    }
    const key = jsonKey(location);
    const servers = (config[key] && typeof config[key] === 'object' ? config[key] : {}) as Record<string, unknown>;
    if (spec.name in servers) {
      changes.push({ ...change, status: 'exists', message: `"${spec.name}" is already configured.` });
      continue;
    }
    const next = { ...config, [key]: { ...servers, [spec.name]: entry } };
    // Claude Code rewrites ~/.claude.json while it runs and could overwrite the change.
    const note = agent.id === 'claude-code' ? ' Close running Claude Code sessions before applying.' : '';
    changes.push({
      ...change,
      status: text === undefined ? 'create' : 'add',
      message: `Add "${spec.name}" under "${key}".${note}`,
      after: `${JSON.stringify(next, null, 2)}\n`,
    });
  }
  return changes;
}

/** Writes the `add` and `create` changes of a plan, backing up each existing file first. */
export async function applyMcpPlan(changes: McpChange[], now = new Date()): Promise<McpApplyResult> {
  const stamp = now.toISOString().replace(/[:.]/g, '-');
  const result: McpApplyResult = { written: [], skipped: [] };
  for (const change of changes) {
    if ((change.status !== 'add' && change.status !== 'create') || change.after === undefined) {
      result.skipped.push(change);
      continue;
    }
    let backup: string | undefined;
    if (change.status === 'add') {
      backup = `${change.path}.agent-handoff-${stamp}.bak`;
      await fs.copyFile(change.path, backup);
    } else {
      await fs.mkdir(path.dirname(change.path), { recursive: true });
    }
    await fs.writeFile(change.path, change.after, 'utf8');
    result.written.push({ path: change.path, ...(backup ? { backup } : {}) });
  }
  return result;
}

export type { McpServerSpec } from './entries.ts';

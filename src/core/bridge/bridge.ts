// Reads and edits agents' MCP config files, so one command can give every
// installed agent the same MCP server (for example Meshy's hosted server).
//
// Safety rules: nothing is written unless the caller applies a plan; a file
// that cannot be parsed is never rewritten; every file that is changed is
// backed up next to itself first; an existing entry is only replaced when the
// caller asks for a repair, and only removed by an explicit remove plan.

import fs from 'node:fs/promises';
import path from 'node:path';
import { detectAgents } from '../agents/detect.ts';
import type { Environment } from '../env.ts';
import type { McpConfigLocation } from '../types.ts';
import { codexTomlBlock, jsonEntryFor, type McpServerSpec } from './entries.ts';
import { spliceTomlServer, tomlServerBlock, tomlServerLaunch, tomlServerNames } from './toml.ts';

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

/**
 * What a plan would do to one config file. `add`, `create`, `update` and
 * `remove` write the file; the other statuses leave it alone.
 */
export interface McpChange {
  agent: string;
  agentName: string;
  path: string;
  status: 'add' | 'create' | 'update' | 'remove' | 'exists' | 'missing' | 'unsupported' | 'error';
  message: string;
  /** The entry being written or removed, as it appears in the file, for previews. */
  snippet?: string;
  /** New file content, for the statuses that write. */
  after?: string;
}

/** Whether applying this change writes its file. */
export const changeWrites = (change: McpChange): boolean =>
  ['add', 'create', 'update', 'remove'].includes(change.status) && change.after !== undefined;

/** Whether one agent is set up to start a given MCP server. */
export interface McpConnection {
  agent: string;
  agentName: string;
  /** The config file that holds the entry, or the one an entry would be written to. */
  path: string;
  /**
   * `connected`: the entry starts the server as expected. `stale`: an entry with
   * that name exists but launches something else (for example the repo moved).
   * `not-connected`: no entry. `unsupported`: no config writer for this agent.
   * `error`: the file could not be read or parsed, and is left alone.
   */
  state: 'connected' | 'stale' | 'not-connected' | 'unsupported' | 'error';
  message: string;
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

/** Options of {@link planMcpAdd}. */
export interface McpAddOptions {
  /** Replace an entry with the same name when it launches something else (status `update`). */
  repair?: boolean;
}

type LaunchShape = { command?: string; args: string[]; url?: string };

/** What an entry starts, in a form that compares equal across agents' spellings. */
function launchOfJson(entry: unknown): LaunchShape {
  const e = (entry && typeof entry === 'object' ? entry : {}) as Record<string, unknown>;
  const str = (v: unknown) => (typeof v === 'string' ? v : undefined);
  const command = str(e.command);
  const url = str(e.url) ?? str(e.serverUrl) ?? str(e.httpUrl);
  const args = Array.isArray(e.args) ? e.args.map(String) : [];
  return { ...(command !== undefined ? { command } : {}), args, ...(url !== undefined ? { url } : {}) };
}

function launchOfSpec(spec: McpServerSpec): LaunchShape {
  return spec.transport === 'http' ? { args: [], url: spec.url } : { command: spec.command, args: spec.args ?? [] };
}

const sameLaunch = (a: LaunchShape, b: LaunchShape) => JSON.stringify(a) === JSON.stringify(b);

/** A config file of one agent, read and parsed, or the reason it could not be. */
type ReadConfig =
  | { kind: 'toml'; text: string | undefined }
  | { kind: 'json'; text: string | undefined; config: Record<string, unknown>; key: 'mcpServers' | 'servers' }
  | { kind: 'error'; message: string };

async function readConfig(location: McpConfigLocation): Promise<ReadConfig> {
  let text: string | undefined;
  try {
    text = await readText(location.path);
  } catch (error) {
    return { kind: 'error', message: (error as Error).message };
  }
  if (location.format === 'toml-mcp_servers') return { kind: 'toml', text };
  try {
    return {
      kind: 'json',
      text,
      config: text === undefined || !text.trim() ? {} : parseJsonObject(text),
      key: jsonKey(location),
    };
  } catch (error) {
    // JSON with comments (VS Code) or a broken file: leave it to the user. An empty file is an empty config.
    return { kind: 'error', message: `Could not parse the file, so it was left alone: ${(error as Error).message}` };
  }
}

function jsonServers(read: Extract<ReadConfig, { kind: 'json' }>): Record<string, unknown> {
  const servers = read.config[read.key];
  return (servers && typeof servers === 'object' && !Array.isArray(servers) ? servers : {}) as Record<string, unknown>;
}

const jsonSnippet = (name: string, entry: unknown) => JSON.stringify({ [name]: entry }, null, 2);

/** The installed agents a plan or status covers: the ones named, or every installed MCP client. */
async function chooseAgents(env: Environment, agents?: string[]) {
  const detected = await detectAgents(env);
  return agents?.length
    ? detected.filter((a) => agents.includes(a.id))
    : detected.filter((a) => a.installed && a.mcpClient);
}

// Claude Code rewrites ~/.claude.json while it runs and could overwrite a change.
const claudeNote = (agent: string) => (agent === 'claude-code' ? ' Close running Claude Code sessions first.' : '');

/**
 * Works out how adding `spec` would change each chosen agent's config, without
 * writing anything. With no `agents`, every installed MCP client is chosen.
 */
export async function planMcpAdd(
  env: Environment,
  spec: McpServerSpec,
  agents?: string[],
  options: McpAddOptions = {},
): Promise<McpChange[]> {
  const changes: McpChange[] = [];
  for (const agent of await chooseAgents(env, agents)) {
    const base = { agent: agent.id, agentName: agent.name };
    if (!agent.mcpClient || agent.mcpConfigs.length === 0) {
      changes.push({ ...base, path: '', status: 'unsupported', message: `${agent.name} is not an MCP client.` });
      continue;
    }
    // The first user-scope file is the one each agent documents for personal servers.
    const location = agent.mcpConfigs[0]!;
    const change = { ...base, path: location.path };
    const read = await readConfig(location);
    if (read.kind === 'error') {
      changes.push({ ...change, status: 'error', message: read.message });
      continue;
    }

    if (read.kind === 'toml') {
      const current = read.text ?? '';
      const block = codexTomlBlock(spec);
      const existing = tomlServerLaunch(current, spec.name);
      if (existing || tomlServerNames(current).includes(spec.name)) {
        if (existing && sameLaunch(existing, launchOfSpec(spec))) {
          changes.push({ ...change, status: 'exists', message: `"${spec.name}" is already configured.` });
        } else if (options.repair) {
          changes.push({
            ...change,
            status: 'update',
            message: `Replace [mcp_servers.${spec.name}], which starts something else.`,
            snippet: block,
            after: spliceTomlServer(current, spec.name, block)!,
          });
        } else {
          changes.push({ ...change, status: 'exists', message: `"${spec.name}" is already configured differently.` });
        }
        continue;
      }
      const separator = current && !current.endsWith('\n\n') ? (current.endsWith('\n') ? '\n' : '\n\n') : '';
      changes.push({
        ...change,
        status: read.text === undefined ? 'create' : 'add',
        message: `Add [mcp_servers.${spec.name}].`,
        snippet: block,
        after: `${current}${separator}${block}`,
      });
      continue;
    }

    const entry = jsonEntryFor(agent.id, spec);
    if (!entry) {
      changes.push({ ...change, status: 'unsupported', message: `No config writer for ${agent.name} yet.` });
      continue;
    }
    const servers = jsonServers(read);
    const next = (value: Record<string, unknown>) =>
      `${JSON.stringify({ ...read.config, [read.key]: value }, null, 2)}\n`;
    if (spec.name in servers) {
      if (sameLaunch(launchOfJson(servers[spec.name]), launchOfJson(entry))) {
        changes.push({ ...change, status: 'exists', message: `"${spec.name}" is already configured.` });
      } else if (options.repair) {
        changes.push({
          ...change,
          status: 'update',
          message: `Replace "${spec.name}" under "${read.key}", which starts something else.${claudeNote(agent.id)}`,
          snippet: jsonSnippet(spec.name, entry),
          // Spreading keeps the entry where it was among the other servers.
          after: next({ ...servers, [spec.name]: entry }),
        });
      } else {
        changes.push({ ...change, status: 'exists', message: `"${spec.name}" is already configured differently.` });
      }
      continue;
    }
    changes.push({
      ...change,
      status: read.text === undefined ? 'create' : 'add',
      message: `Add "${spec.name}" under "${read.key}".${claudeNote(agent.id)}`,
      snippet: jsonSnippet(spec.name, entry),
      after: next({ ...servers, [spec.name]: entry }),
    });
  }
  return changes;
}

/**
 * Works out how removing the server `name` would change each chosen agent's
 * config files, without writing anything. Only that entry is taken out; with
 * TOML every other byte of the file is kept.
 */
export async function planMcpRemove(env: Environment, name: string, agents?: string[]): Promise<McpChange[]> {
  const changes: McpChange[] = [];
  for (const agent of await chooseAgents(env, agents)) {
    const base = { agent: agent.id, agentName: agent.name };
    if (!agent.mcpClient || agent.mcpConfigs.length === 0) {
      changes.push({ ...base, path: '', status: 'unsupported', message: `${agent.name} is not an MCP client.` });
      continue;
    }
    const found: McpChange[] = [];
    for (const location of agent.mcpConfigs) {
      const change = { ...base, path: location.path };
      const read = await readConfig(location);
      if (read.kind === 'error') {
        found.push({ ...change, status: 'error', message: read.message });
      } else if (read.kind === 'toml') {
        const text = read.text ?? '';
        const after = spliceTomlServer(text, name);
        if (after !== undefined) {
          found.push({
            ...change,
            status: 'remove',
            message: `Remove [mcp_servers.${name}].`,
            snippet: tomlServerBlock(text, name),
            after,
          });
        }
      } else {
        const servers = jsonServers(read);
        if (name in servers) {
          const { [name]: removed, ...rest } = servers;
          found.push({
            ...change,
            status: 'remove',
            message: `Remove "${name}" from "${read.key}".${claudeNote(agent.id)}`,
            snippet: jsonSnippet(name, removed),
            after: `${JSON.stringify({ ...read.config, [read.key]: rest }, null, 2)}\n`,
          });
        }
      }
    }
    changes.push(
      ...(found.length
        ? found
        : [
            {
              ...base,
              path: agent.mcpConfigs[0]!.path,
              status: 'missing' as const,
              message: `"${name}" is not configured.`,
            },
          ]),
    );
  }
  return changes;
}

/**
 * Whether each installed MCP client (or each agent named) is set up to start
 * `spec`. Reads config files only; never writes.
 */
export async function mcpConnections(
  env: Environment,
  spec: McpServerSpec,
  agents?: string[],
): Promise<McpConnection[]> {
  const result: McpConnection[] = [];
  for (const agent of await chooseAgents(env, agents)) {
    const base = { agent: agent.id, agentName: agent.name };
    const first = agent.mcpConfigs[0];
    if (!agent.mcpClient || !first) {
      result.push({ ...base, path: '', state: 'unsupported', message: `${agent.name} is not an MCP client.` });
      continue;
    }
    const writable = first.format === 'toml-mcp_servers' || jsonEntryFor(agent.id, spec) !== undefined;
    let connection: McpConnection | undefined;
    for (const location of agent.mcpConfigs) {
      const read = await readConfig(location);
      const at = { ...base, path: location.path };
      if (read.kind === 'error') {
        connection ??= { ...at, state: 'error', message: read.message };
        continue;
      }
      let launch: LaunchShape | undefined;
      if (read.kind === 'toml') {
        const text = read.text ?? '';
        launch =
          tomlServerLaunch(text, spec.name) ?? (tomlServerNames(text).includes(spec.name) ? { args: [] } : undefined);
      } else {
        const servers = jsonServers(read);
        launch = spec.name in servers ? launchOfJson(servers[spec.name]) : undefined;
      }
      if (!launch) continue;
      const expected =
        read.kind === 'json' && jsonEntryFor(agent.id, spec)
          ? launchOfJson(jsonEntryFor(agent.id, spec))
          : launchOfSpec(spec);
      connection = sameLaunch(launch, expected)
        ? { ...at, state: 'connected', message: `"${spec.name}" is configured.` }
        : { ...at, state: 'stale', message: `"${spec.name}" is configured but starts something else.` };
      break;
    }
    result.push(
      connection ??
        (writable
          ? { ...base, path: first.path, state: 'not-connected', message: `"${spec.name}" is not configured.` }
          : { ...base, path: first.path, state: 'unsupported', message: `No config writer for ${agent.name} yet.` }),
    );
  }
  return result;
}

/** Writes the changes of a plan that write (see {@link changeWrites}), backing up each existing file first. */
export async function applyMcpPlan(changes: McpChange[], now = new Date()): Promise<McpApplyResult> {
  const stamp = now.toISOString().replace(/[:.]/g, '-');
  const result: McpApplyResult = { written: [], skipped: [] };
  for (const change of changes) {
    if (!changeWrites(change)) {
      result.skipped.push(change);
      continue;
    }
    let backup: string | undefined;
    if (change.status === 'create') {
      await fs.mkdir(path.dirname(change.path), { recursive: true });
    } else {
      backup = `${change.path}.agent-handoff-${stamp}.bak`;
      await fs.copyFile(change.path, backup);
    }
    await fs.writeFile(change.path, change.after!, 'utf8');
    result.written.push({ path: change.path, ...(backup ? { backup } : {}) });
  }
  return result;
}

export type { McpServerSpec } from './entries.ts';
export { tomlServerNames } from './toml.ts';

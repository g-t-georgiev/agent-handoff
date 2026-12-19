// The headless command layer. Each command takes parsed input and returns
// plain data; it never prints. The CLI formats the data for a terminal and
// the server returns it as JSON, so the UI, the tests and scripts all go
// through exactly the same code.

import path from 'node:path';
import {
  applyMcpPlan,
  detectAgents,
  listMcp,
  mcpConnections,
  planMcpAdd,
  planMcpRemove,
  validateSpec,
  type McpApplyResult,
  type McpChange,
  type McpConfigState,
  type McpConnection,
  type McpServerSpec,
  exportBundle,
  listProjects,
  readHandover,
  readSession,
  writeHandover,
  NotABundleError,
  type AgentInfo,
  type HandoverContent,
  type HandoverWriteResult,
  type Environment,
  type ExportResult,
  type ProjectGroup,
  type SessionDetail,
} from '../../core/index.ts';

/** Thrown for bad input. The CLI exits with code 2 and the server answers 400. */
export class UsageError extends Error {}

/** Thrown when a requested item does not exist. The CLI exits with code 3 and the server answers 404. */
export class NotFoundError extends Error {}

/** `agents`: which agents are installed. */
export function agentsCommand(env: Environment): Promise<AgentInfo[]> {
  return detectAgents(env);
}

/** `projects`: sessions grouped by project. */
export function projectsCommand(env: Environment): Promise<ProjectGroup[]> {
  return listProjects(env);
}

/** `session <id>`: one session with its messages. */
export async function sessionCommand(env: Environment, id: string | undefined): Promise<SessionDetail> {
  if (!id) throw new UsageError('A session id is required, for example claude-code:1234abcd-...');
  const session = await readSession(env, id);
  if (!session) throw new NotFoundError(`No session with id ${id}`);
  return session;
}

/** Input of the `export` command. */
export interface ExportInput {
  projectKeys?: string[];
  sessionIds?: string[];
  outDir?: string;
  redact?: boolean;
}

/** `export`: write handover bundles. Sessions given without a project export their own projects. */
export async function exportCommand(env: Environment, input: ExportInput, cwd = process.cwd()): Promise<ExportResult> {
  const projectKeys = new Set(input.projectKeys ?? []);
  if (input.sessionIds?.length) {
    const projects = await listProjects(env);
    for (const id of input.sessionIds) {
      const owner = projects.find((p) => p.sessions.some((s) => s.id === id));
      if (!owner) throw new NotFoundError(`No session with id ${id}`);
      projectKeys.add(owner.key);
    }
  }
  if (projectKeys.size === 0) throw new UsageError('Choose at least one project (--project) or session (--session).');
  const outDir = path.resolve(cwd, input.outDir ?? 'handoff-output');
  const result = await exportBundle(env, {
    projectKeys: [...projectKeys],
    ...(input.sessionIds?.length ? { sessionIds: input.sessionIds } : {}),
    outDir,
    redact: input.redact !== false,
  });
  if (result.missing.length) throw new NotFoundError(`Unknown project: ${result.missing.join(', ')}`);
  return result;
}

/** `mcp list`: the MCP servers each installed agent is configured with. */
export function mcpListCommand(env: Environment): Promise<McpConfigState[]> {
  return listMcp(env);
}

/** Input of the `mcp add` command. */
export interface McpAddInput {
  spec?: McpServerSpec;
  /** Agent ids. Every installed MCP client when omitted. */
  agents?: string[];
  /** Write the changes. Without it the command only reports what it would do. */
  apply?: boolean;
}

/** Result of the `mcp add`, `mcp install`, `mcp remove` and `mcp uninstall` commands. */
export interface McpAddResult {
  applied: boolean;
  changes: McpChange[];
  result?: McpApplyResult;
}

/** `mcp add`: add one MCP server to chosen agents. A dry run unless `apply` is set. */
export async function mcpAddCommand(env: Environment, input: McpAddInput): Promise<McpAddResult> {
  if (!input.spec) throw new UsageError('A server is required: a name and either --url or --command.');
  const problem = validateSpec(input.spec);
  if (problem) throw new UsageError(problem);
  return runPlan(await planMcpAdd(env, input.spec, input.agents), input.apply);
}

/** `handover read <dir>`: a bundle's START_HERE.md and HANDOVER.md. */
export async function handoverReadCommand(dir: string | undefined): Promise<HandoverContent> {
  if (!dir) throw new UsageError('A bundle folder is required, for example handoff-output/racing-game');
  try {
    return await readHandover(dir);
  } catch (error) {
    throw error instanceof NotABundleError ? new NotFoundError(error.message) : error;
  }
}

/** `handover write <dir>`: replace a bundle's HANDOVER.md (the old one is backed up unless it was the template). */
export async function handoverWriteCommand(
  dir: string | undefined,
  markdown: string | undefined,
): Promise<HandoverWriteResult> {
  if (!dir) throw new UsageError('A bundle folder is required.');
  if (!markdown?.trim()) throw new UsageError('The handover text is empty.');
  try {
    return await writeHandover(dir, markdown);
  } catch (error) {
    throw error instanceof NotABundleError ? new NotFoundError(error.message) : error;
  }
}

/** Server name agents see for agent-handoff's own MCP server. */
export const SELF_SERVER_NAME = 'agent-handoff';

/**
 * How an agent starts agent-handoff's MCP server: the running Bun binary on
 * this CLI's entry file, as absolute paths so the agent needs nothing on its PATH.
 */
export function selfServerSpec(entry = path.resolve(import.meta.dirname, '..', 'main.ts')): McpServerSpec {
  const bun = process.versions.bun ? process.execPath : 'bun';
  return { name: SELF_SERVER_NAME, transport: 'stdio', command: bun, args: [entry, 'mcp', 'serve'] };
}

/** Input of the `mcp install` and `mcp uninstall` commands. */
export interface McpInstallInput {
  /** Agent ids. Every installed MCP client when omitted. */
  agents?: string[];
  /** Write the changes. Without it the command only reports what it would do. */
  apply?: boolean;
}

async function runPlan(changes: McpChange[], apply: boolean | undefined): Promise<McpAddResult> {
  if (changes.length === 0) throw new NotFoundError('No matching MCP client agents were found on this computer.');
  if (!apply) return { applied: false, changes };
  return { applied: true, changes, result: await applyMcpPlan(changes) };
}

/**
 * `mcp install`: add agent-handoff's own MCP server to agents, and repair
 * entries that start it from an old location (status `update`). A dry run
 * unless `apply` is set.
 */
export async function mcpInstallCommand(
  env: Environment,
  input: McpInstallInput,
  spec = selfServerSpec(),
): Promise<McpAddResult> {
  return runPlan(await planMcpAdd(env, spec, input.agents, { repair: true }), input.apply);
}

/** `mcp status`: whether each installed MCP client is set up to start agent-handoff's server. */
export function mcpStatusCommand(env: Environment, spec = selfServerSpec()): Promise<McpConnection[]> {
  return mcpConnections(env, spec);
}

/** Input of the `mcp remove` command. */
export interface McpRemoveInput extends McpInstallInput {
  name?: string;
}

/** `mcp remove <name>`: take one MCP server out of agents' configs. A dry run unless `apply` is set. */
export async function mcpRemoveCommand(env: Environment, input: McpRemoveInput): Promise<McpAddResult> {
  if (!input.name) throw new UsageError('mcp remove needs a server name, for example: mcp remove meshy');
  const problem = validateSpec({ name: input.name, transport: 'stdio', command: 'x' });
  if (problem) throw new UsageError(problem);
  return runPlan(await planMcpRemove(env, input.name, input.agents), input.apply);
}

/** `mcp uninstall`: remove agent-handoff's own MCP server from agents. A dry run unless `apply` is set. */
export function mcpUninstallCommand(env: Environment, input: McpInstallInput): Promise<McpAddResult> {
  return mcpRemoveCommand(env, { ...input, name: SELF_SERVER_NAME });
}

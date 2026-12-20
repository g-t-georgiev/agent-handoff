// The headless command layer. Each command takes parsed input and returns
// plain data; it never prints. The CLI formats the data for a terminal and
// the server returns it as JSON, so the UI, the tests and scripts all go
// through exactly the same code.

import { spawn } from 'node:child_process';
import fs from 'node:fs/promises';
import path from 'node:path';
import {
  bundleDir,
  coordinatorPrompt,
  fillPrompt,
  importHandoverFiles,
  readIncoming,
  refreshBundle,
  THREAD_DIR,
  threadPrompt,
  writableFile,
  type HandoverImportResult,
  importClaudeExport,
  prepareForClaudeCode,
  prepareInstructionsFile,
  prepareUploadFolder,
  PrepareConflictError,
  zipFolder,
  type InstructionsPrepared,
  type UploadTarget,
  type ClaudeAiPrepared,
  type ClaudeCodePrepared,
  InvalidExportError,
  addToGroup,
  deleteGroup,
  GROUP_PREFIX,
  readGroups,
  removeFromGroup,
  type GroupFolder,
  type ProjectGroupDefinition,
  readLinks,
  removeLink,
  setLink,
  type ExportPart,
  type ImportResult,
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
  findProject,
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

import type { MeshyClient } from '../../core/meshy/client.ts';
import { exportMeshyCatalog } from '../../core/meshy/export.ts';
import { NotFoundError, UsageError } from './errors.ts';
import { meshyFromEnv, taskFilters } from './meshy.ts';

export { NotFoundError, UsageError } from './errors.ts';
export * from './meshy.ts';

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
  /** Also carry Claude Code transcripts (JSONL), subagent transcripts and memory files. */
  raw?: boolean;
  /** Also carry the project's Claude Code configuration (CLAUDE.md, .claude/, .mcp.json). */
  config?: boolean;
  /** Also carry ~/.claude configuration (CLAUDE.md, rules, skills, agents, commands). */
  userConfig?: boolean;
  /** Also add the claude.ai account memory from an imported export. */
  accountMemory?: boolean;
  /** Also write each bundle as `<bundle>.zip`. */
  zip?: boolean;
  /** Also save the Meshy account's tasks (and files) into each bundle's `meshy/` folder. Needs MESHY_API_KEY. */
  meshy?: boolean;
  /** With `meshy`: keep links only. */
  meshyLinksOnly?: boolean;
  /** With `meshy`: only tasks created since this date. */
  meshySince?: string;
}

/** `export`: write handover bundles. Sessions given without a project export their own projects. */
export async function exportCommand(
  env: Environment,
  input: ExportInput,
  cwd = process.cwd(),
  meshyClient: () => MeshyClient = meshyFromEnv,
): Promise<ExportResult> {
  // Check Meshy settings before writing anything.
  const meshy = input.meshy
    ? { client: meshyClient(), filters: taskFilters(input.meshySince ? { since: input.meshySince } : {}) }
    : undefined;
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
    includeRaw: input.raw === true,
    includeProjectConfig: input.config === true,
    includeUserConfig: input.userConfig === true,
    includeAccountMemory: input.accountMemory === true,
  });
  if (result.missing.length) throw new NotFoundError(`Unknown project: ${result.missing.join(', ')}`);
  if (meshy) {
    for (const project of result.projects) {
      const dir = path.join(project.dir, 'meshy');
      await fs.rm(dir, { recursive: true, force: true });
      const saved = await exportMeshyCatalog(meshy.client, {
        ...meshy.filters,
        outDir: dir,
        linksOnly: input.meshyLinksOnly === true,
      });
      await addToBundle(project.dir, 'meshy/catalog.json', saved.tasks);
      project.files.push('meshy/CATALOG.md', 'meshy/catalog.json');
      project.meshy = { tasks: saved.tasks, downloaded: saved.downloaded, problems: saved.problems.length };
    }
  }
  if (input.zip) for (const project of result.projects) project.zip = await zipFolder(project.dir);
  return result;
}

/** Records a Meshy catalog in a bundle's manifest and START_HERE.md. */
async function addToBundle(dir: string, catalog: string, tasks: number): Promise<void> {
  const manifestFile = path.join(dir, 'manifest.json');
  const manifest = JSON.parse(await fs.readFile(manifestFile, 'utf8')) as Record<string, unknown>;
  manifest.meshy = { catalog, tasks };
  await fs.writeFile(manifestFile, `${JSON.stringify(manifest, null, 2)}\n`, 'utf8');
  // START_HERE.md lists the Meshy assets from the manifest.
  await refreshBundle(dir);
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

/** `handover read <dir>`: a bundle's START_HERE.md and PROJECT_HANDOVER files. */
export async function handoverReadCommand(dir: string | undefined): Promise<HandoverContent> {
  if (!dir) throw new UsageError('A bundle folder is required, for example handoff-output/racing-game');
  try {
    return await readHandover(dir);
  } catch (error) {
    throw error instanceof NotABundleError ? new NotFoundError(error.message) : error;
  }
}

/**
 * `handover write <dir> --as <file>`: replace one handover file of a bundle,
 * such as GLOBAL_DECISIONS.md or THREAD_HANDOVER/<name>.md (a filled-in version
 * is backed up first).
 */
export async function handoverWriteCommand(
  dir: string | undefined,
  markdown: string | undefined,
  file?: string,
): Promise<HandoverWriteResult> {
  if (!dir) throw new UsageError('A bundle folder is required.');
  if (!file) {
    throw new UsageError(
      'Name the file to write with --as, for example --as GLOBAL_DECISIONS.md or --as THREAD_HANDOVER/<name>.md.',
    );
  }
  if (!writableFile(file)) throw new UsageError(`${file} is not a handover file an agent writes.`);
  if (!markdown?.trim()) throw new UsageError('The handover text is empty.');
  try {
    return await writeHandover(dir, file, markdown);
  } catch (error) {
    throw error instanceof NotABundleError ? new NotFoundError(error.message) : error;
  }
}

/** `handover import <files> <bundle>`: merge handover files another agent wrote. */
export async function handoverImportCommand(
  source: string | undefined,
  bundle: string | undefined,
): Promise<HandoverImportResult> {
  if (!source || !bundle) {
    throw new UsageError(
      'Use "handover import <folder|zip|pasted .md> <bundle>": a repository with .handover/, a zip of the files, or text with "=== FILE: ... ===" blocks.',
    );
  }
  let dir: string;
  try {
    dir = await bundleDir(bundle);
  } catch (error) {
    throw error instanceof NotABundleError ? new NotFoundError(error.message) : error;
  }
  const incoming = await readIncoming(path.resolve(source)).catch((error: Error) => {
    throw new NotFoundError(error.message);
  });
  if (!incoming.length) {
    throw new NotFoundError(
      `No handover files found in ${source}. Expected PROJECT_HANDOVER/*.md or THREAD_HANDOVER/*.md, or "=== FILE: ... ===" blocks.`,
    );
  }
  return importHandoverFiles(dir, incoming, path.basename(path.resolve(source)));
}

/** Which agent `handover fill` runs, and how. */
export type FillAgent = 'claude' | 'codex' | 'gemini';

/** File `handover fill` leaves in the bundle for the agent to read; removed afterwards. */
export const FILL_INSTRUCTIONS = 'FILL_INSTRUCTIONS.md';

/** What `handover fill` will run (or, with --dry-run, would run). */
export interface HandoverFillPlan {
  dir: string;
  agent: FillAgent;
  command: string;
  args: string[];
  /** Run through the shell: npm installs (codex, gemini) are .cmd shims on Windows. */
  shell: boolean;
  prompt: string;
  sessions: number;
  threads: number;
  toFill: number;
  /** Size of the transcripts the agent reads, in bytes. */
  transcriptBytes: number;
}

const FILL_ARGS: Record<FillAgent, { command: string; args: (instruction: string) => string[] }> = {
  // Edits are accepted inside the working folder (the bundle) only; no shell, no web.
  claude: {
    command: 'claude',
    args: (instruction) => [
      '-p',
      instruction,
      '--permission-mode',
      'acceptEdits',
      '--allowedTools',
      'Read,Glob,Grep,Edit,Write',
      '--disallowedTools',
      'Bash,WebFetch,WebSearch',
    ],
  },
  codex: {
    command: 'codex',
    args: (instruction) => ['exec', '--sandbox', 'workspace-write', '--skip-git-repo-check', instruction],
  },
  gemini: { command: 'gemini', args: (instruction) => ['--approval-mode', 'auto_edit', '-p', instruction] },
};

/** Plans `handover fill <bundle>`: the agent, its command line and the prompt. Runs nothing. */
export async function handoverFillPlan(bundle: string | undefined, agent = 'claude'): Promise<HandoverFillPlan> {
  if (!bundle) throw new UsageError('A bundle folder is required: handover fill <bundle>');
  if (!(agent in FILL_ARGS)) throw new UsageError('--agent is claude, codex or gemini.');
  let dir: string;
  try {
    dir = await bundleDir(bundle);
  } catch (error) {
    throw error instanceof NotABundleError ? new NotFoundError(error.message) : error;
  }
  const content = await readHandover(dir);
  const manifest = JSON.parse(await fs.readFile(path.join(dir, 'manifest.json'), 'utf8')) as {
    sessions?: Array<{ file?: string; thread?: string }>;
  };
  let transcriptBytes = 0;
  for (const s of manifest.sessions ?? []) {
    if (s.file) transcriptBytes += (await fs.stat(path.join(dir, s.file)).catch(() => undefined))?.size ?? 0;
  }
  const spec = FILL_ARGS[agent as FillAgent];
  const instruction = `Follow the instructions in ${FILL_INSTRUCTIONS} in this folder.`;
  return {
    dir,
    agent: agent as FillAgent,
    command: spec.command,
    args: spec.args(instruction),
    shell: process.platform === 'win32' && agent !== 'claude',
    prompt: fillPrompt(),
    sessions: manifest.sessions?.length ?? 0,
    threads: content.files.filter((f) => f.file.startsWith(`${THREAD_DIR}/`)).length,
    toFill: content.toFill,
    transcriptBytes,
  };
}

/** Result of `handover fill`. */
export interface HandoverFillResult {
  plan: HandoverFillPlan;
  exitCode: number;
  toFillBefore: number;
  toFillAfter: number;
}

/**
 * `handover fill <bundle>`: runs the chosen agent's CLI headless in the bundle
 * folder, with the user's own sign-in, to fill the TO FILL sections. It can take
 * a long time and uses the user's plan; it only ever runs when asked to.
 */
export async function handoverFillCommand(plan: HandoverFillPlan): Promise<HandoverFillResult> {
  const instructions = path.join(plan.dir, FILL_INSTRUCTIONS);
  await fs.writeFile(instructions, `${plan.prompt}\n`, 'utf8');
  let exitCode: number;
  try {
    exitCode = await new Promise<number>((resolve, reject) => {
      const child = spawn(plan.command, plan.args, {
        cwd: plan.dir,
        stdio: ['ignore', 'inherit', 'inherit'],
        shell: plan.shell,
        windowsHide: true,
      });
      child.on('error', (error) =>
        reject(new NotFoundError(`Could not start ${plan.command}: ${error.message}. Is it installed and signed in?`)),
      );
      child.on('exit', (code) => resolve(code ?? 1));
    });
  } finally {
    await fs.rm(instructions, { force: true });
  }
  const { toFill } = await refreshBundle(plan.dir);
  return { plan, exitCode, toFillBefore: plan.toFill, toFillAfter: toFill };
}

/** `prompt coordinator|thread`: a paste-ready prompt that carries the handover format. */
export function promptCommand(kind: string | undefined, name?: string): { kind: string; prompt: string } {
  if (kind === 'coordinator') return { kind, prompt: coordinatorPrompt() };
  if (kind === 'thread') return { kind, prompt: threadPrompt(name ? slugifyName(name) : undefined) };
  if (kind === 'fill') return { kind, prompt: fillPrompt() };
  throw new UsageError('Use "prompt coordinator", "prompt thread [--name <short-name>]" or "prompt fill".');
}

const slugifyName = (name: string) =>
  name
    .toLowerCase()
    .replace(/[^a-z0-9._-]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 80) || 'thread';

/** Server name agents see for agent-handoff's own MCP server. */
export const SELF_SERVER_NAME = 'agent-handoff';

/** Environment variable naming the command agents should use to start agent-handoff (`--bin` sets it). */
export const BIN_ENV = 'AGENT_HANDOFF_BIN';

/** Whether this code runs inside a standalone binary built with `bun build --compile`. */
export function isStandaloneBinary(url = import.meta.url): boolean {
  // Bun serves a compiled binary's modules from a virtual root: /$bunfs/root (POSIX) or B:/~BUN/root (Windows).
  return /\/\$bunfs\/|\/~BUN\//.test(decodeURIComponent(url));
}

/** Inputs of {@link selfServerSpec}, for tests. Each defaults to the running process. */
export interface SelfSpecOptions {
  /** This CLI's entry file, used when running from the repo. */
  entry?: string;
  /** Override from `--bin` or `AGENT_HANDOFF_BIN`, such as `agent-handoff` when it is on PATH. */
  bin?: string;
  standalone?: boolean;
  execPath?: string;
  /** Whether Bun runs this process. */
  bun?: boolean;
}

/**
 * How an agent starts agent-handoff's MCP server, in order of preference:
 * the `--bin` / `AGENT_HANDOFF_BIN` override; the standalone binary that is
 * running now; or the running Bun on this CLI's entry file. Paths are absolute
 * so the agent needs nothing on its PATH, unless the override says otherwise.
 */
export function selfServerSpec(options: SelfSpecOptions = {}): McpServerSpec {
  const bin = options.bin ?? process.env[BIN_ENV];
  const args = ['mcp', 'serve'];
  if (bin?.trim()) return { name: SELF_SERVER_NAME, transport: 'stdio', command: bin.trim(), args };
  const execPath = options.execPath ?? process.execPath;
  if (options.standalone ?? isStandaloneBinary()) {
    return { name: SELF_SERVER_NAME, transport: 'stdio', command: execPath, args };
  }
  const entry = options.entry ?? path.resolve(import.meta.dirname, '..', 'main.ts');
  const command = (options.bun ?? Boolean(process.versions.bun)) ? execPath : 'bun';
  return { name: SELF_SERVER_NAME, transport: 'stdio', command, args: [entry, ...args] };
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

/** Input of the `import` command: the zips of one claude.ai data export. */
export interface ImportInput {
  parts: ExportPart[];
}

/**
 * `import <zip>...`: copy a claude.ai data export (Settings → Privacy → Export data)
 * into ~/.agent-handoff/claude-ai/<export date>/, after checking it is a safe,
 * well-formed export. Its conversations and Projects then show up like any agent's.
 */
export async function importCommand(env: Environment, input: ImportInput): Promise<ImportResult> {
  try {
    return await importClaudeExport(env, input.parts ?? []);
  } catch (error) {
    throw error instanceof InvalidExportError ? new UsageError(error.message) : error;
  }
}

/** Reads export zips from disk for {@link importCommand}. */
export async function readExportParts(files: string[]): Promise<ExportPart[]> {
  if (files.length === 0)
    throw new UsageError('Give the export zip, for example: import ~/Downloads/data-2026-12-19.zip');
  return Promise.all(
    files.map(async (file) => {
      try {
        return { name: path.basename(file), data: new Uint8Array(await fs.readFile(file)) };
      } catch {
        throw new NotFoundError(`Cannot read ${file}`);
      }
    }),
  );
}

/** One link between a project without a folder and a local folder. */
export interface LinkInfo {
  key: string;
  folder: string;
}

/** `link` with no arguments: every stored link. */
export async function linksCommand(env: Environment): Promise<LinkInfo[]> {
  return Object.entries(await readLinks(env)).map(([key, folder]) => ({ key, folder }));
}

/** Input of the `link` command. */
export interface LinkInput {
  key?: string;
  folder?: string;
}

/**
 * `link <key> <folder>`: merge a web project (a claude.ai Project, a ChatGPT project,
 * the Gemini app's chats, or a web app's chats with no project) into the project of a
 * local folder, so one handover holds the web chats, the project's instructions and
 * documents, and the folder's agent sessions.
 */
export async function linkCommand(env: Environment, input: LinkInput, cwd = process.cwd()): Promise<LinkInfo> {
  const key = input.key;
  if (!key || !WEB_PROJECT_PREFIXES.some((p) => key.startsWith(p))) {
    throw new UsageError(
      'Give a web project key (from `projects`): claude-ai:<uuid>, chatgpt:<id> or gemini-web:app, for example: link claude-ai:<uuid> <folder>',
    );
  }
  if (!input.folder) throw new UsageError('Give the folder (or group:<name>) to link the project to.');
  if (input.folder.startsWith(GROUP_PREFIX)) {
    const name = input.folder.slice(GROUP_PREFIX.length);
    if (!(await readGroups(env)).some((g) => g.name === name)) throw new NotFoundError(`No group named ${name}.`);
    if (!findProject(await listProjects(env), key)) {
      throw new NotFoundError(`No web project with key ${key}. Import an export first, then see \`projects\`.`);
    }
    return { key, folder: await setLink(env, key, input.folder, true) };
  }
  const folder = path.resolve(cwd, input.folder);
  const stat = await fs.stat(folder).catch(() => undefined);
  if (!stat?.isDirectory()) throw new NotFoundError(`Not a folder: ${folder}`);
  const known = await listProjects(env);
  if (!findProject(known, key)) {
    throw new NotFoundError(`No web project with key ${input.key}. Import an export first, then see \`projects\`.`);
  }
  return { key, folder: await setLink(env, key, folder) };
}

/** Input of the `group` commands. */
export interface GroupInput {
  name?: string;
  /** Folders, each with an optional role (`core`, `unreal`, `reference`...). */
  folders?: GroupFolder[];
}

/**
 * Reads `<folder>` or `<folder>=<role>` (as typed on the command line). The role
 * is what follows the last `=`, unless that looks like part of a path (a
 * backslash, a drive colon, or a leading `/` or `.`). A role may hold `/`, as in
 * `reference/deprecated`.
 */
export function parseGroupFolder(text: string, role?: string): GroupFolder {
  const eq = text.lastIndexOf('=');
  const after = text.slice(eq + 1);
  if (eq > 0 && after && !/[\\:]/.test(after) && !/^[/.]/.test(after)) {
    return { path: text.slice(0, eq), role: text.slice(eq + 1) };
  }
  return role ? { path: text, role } : { path: text };
}

/** `group` with no arguments: every project group, with its folders. */
export async function groupsCommand(env: Environment): Promise<ProjectGroupDefinition[]> {
  return readGroups(env);
}

/**
 * `group add <name> <folder>...`: create a project group, or add folders to it. The
 * sessions and notes of every folder then show up, and export, as one project
 * (`group:<name>`).
 */
export async function groupAddCommand(
  env: Environment,
  input: GroupInput,
  cwd = process.cwd(),
): Promise<ProjectGroupDefinition> {
  const name = input.name?.trim();
  if (!name) throw new UsageError('Give the group a name, for example: group create "My game" <folder>...');
  if (/[\\/]/.test(name)) throw new UsageError('A group name cannot contain slashes.');
  if (!input.folders?.length) throw new UsageError('Give at least one folder.');
  for (const folder of input.folders) {
    const resolved = path.resolve(cwd, folder.path);
    const stat = await fs.stat(resolved).catch(() => undefined);
    if (!stat?.isDirectory()) throw new NotFoundError(`Not a folder: ${resolved}`);
  }
  return addToGroup(env, name, input.folders, cwd);
}

/** `group remove <name> <folder>...`: take folders out of a group. */
export async function groupRemoveCommand(
  env: Environment,
  input: GroupInput,
  cwd = process.cwd(),
): Promise<ProjectGroupDefinition> {
  if (!input.name) throw new UsageError('Give the group name.');
  if (!input.folders?.length) throw new UsageError('Give the folders to remove.');
  const group = await removeFromGroup(
    env,
    input.name,
    input.folders.map((f) => f.path),
    cwd,
  );
  if (!group) throw new NotFoundError(`No group named ${input.name}.`);
  return group;
}

/** `group delete <name>`: delete a group. Its folders and their sessions are not touched. */
export async function groupDeleteCommand(
  env: Environment,
  name: string | undefined,
): Promise<{ name: string; deleted: boolean }> {
  if (!name) throw new UsageError('Give the group name.');
  if (!(await deleteGroup(env, name))) throw new NotFoundError(`No group named ${name}.`);
  return { name, deleted: true };
}

/** Key prefixes of projects that come from a web app's export and can be linked to a folder. */
export const WEB_PROJECT_PREFIXES = ['claude-ai:', 'chatgpt:', 'gemini-web:'];

/** `unlink <key>`: undo a link. The project shows up on its own again. */
export async function unlinkCommand(
  env: Environment,
  key: string | undefined,
): Promise<{ key: string; removed: boolean }> {
  if (!key) throw new UsageError('Give the linked project key, for example: unlink claude-ai:<uuid>');
  const removed = await removeLink(env, key);
  if (!removed) throw new NotFoundError(`${key} is not linked.`);
  return { key, removed };
}

/** Input of the `prepare` command. */
export interface PrepareInput {
  /** A bundle folder written by `export`. */
  bundle?: string;
  /** `claude-ai` or `claude-code`; anything else is a usage error. */
  target?: string;
  /** claude.ai: a new or empty folder to write to (default: `<bundle>-claude-ai`). Claude Code: the project folder. */
  out?: string;
  /** Claude Code only: make the changes. Without it the command only reports them. */
  apply?: boolean;
  /** Claude Code only: place the bundle's transcripts so `claude --resume` lists them. */
  sessions?: boolean;
  /** Claude Code only: place the bundle's auto memory files. */
  memory?: boolean;
  /** Claude Code only: copy the bundle's project configuration into the folder. */
  config?: boolean;
  /** Claude Code only: copy the bundle's user configuration into ~/.claude. */
  userConfig?: boolean;
  /** Folders to upload only: also write `<folder>.zip`. */
  zip?: boolean;
}

/** Targets of `prepare`, with the aliases that mean the same output. */
export const PREPARE_TARGETS = {
  'claude-ai': 'upload',
  'claude-desktop': 'upload',
  chatgpt: 'upload',
  'gemini-web': 'upload',
  'claude-code': 'claude-code',
  codex: 'instructions',
  'agents-md': 'instructions',
  cursor: 'instructions',
  copilot: 'instructions',
  'gemini-cli': 'instructions',
} as const;

/** Result of `prepare`, by kind of target. */
export type PrepareResult =
  | ({ kind: 'upload'; target: UploadTarget; zip?: string } & ClaudeAiPrepared)
  | ({ kind: 'claude-code'; target: 'claude-code' } & ClaudeCodePrepared)
  | ({ kind: 'instructions'; target: string } & InstructionsPrepared);

/**
 * `prepare <bundle> --for <target>`: turn a handover bundle into what another
 * agent needs, since none of them can import one: a folder to upload (claude.ai,
 * the Claude desktop app, ChatGPT, Gemini Gems) or files in a project folder
 * (Claude Code; AGENTS.md for Codex, Cursor and Copilot; GEMINI.md for Gemini CLI).
 */
export async function prepareCommand(
  env: Environment,
  input: PrepareInput,
  cwd = process.cwd(),
): Promise<PrepareResult> {
  if (!input.bundle)
    throw new UsageError('Give the bundle folder, for example: prepare handoff-output/racing-game --for claude-ai');
  const target = input.target ?? '';
  const kind = (PREPARE_TARGETS as Record<string, string>)[target];
  if (!kind) throw new UsageError(`Use --for with one of: ${Object.keys(PREPARE_TARGETS).join(', ')}.`);
  if (input.zip && kind !== 'upload') {
    throw new UsageError('--zip applies to folders you upload (claude-ai, claude-desktop, chatgpt, gemini-web).');
  }
  const bundle = path.resolve(cwd, input.bundle);
  try {
    if (kind === 'upload') {
      const app = target as UploadTarget;
      const out = path.resolve(cwd, input.out ?? `${bundle}-${app}`);
      const result = await prepareUploadFolder(bundle, out, app);
      return { kind, target: app, ...result, ...(input.zip ? { zip: await zipFolder(result.outDir) } : {}) };
    }
    if (!input.out) throw new UsageError(`Give the project folder: prepare <bundle> --for ${target} --out <folder>`);
    const folder = path.resolve(cwd, input.out);
    if (kind === 'claude-code') {
      return {
        kind,
        target: 'claude-code',
        ...(await prepareForClaudeCode(bundle, folder, {
          apply: input.apply === true,
          claudeDir: env.claudeDir,
          sessions: input.sessions === true,
          memory: input.memory === true,
          config: input.config === true,
          userConfig: input.userConfig === true,
        })),
      };
    }
    const file = target === 'gemini-cli' ? 'gemini-cli' : 'codex';
    return {
      kind: 'instructions',
      target,
      ...(await prepareInstructionsFile(bundle, folder, file, { apply: input.apply === true })),
    };
  } catch (error) {
    if (error instanceof NotABundleError) throw new NotFoundError(error.message);
    if (error instanceof PrepareConflictError) throw new UsageError(error.message);
    throw error;
  }
}

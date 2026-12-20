// Thin client for the local API. Every call maps to a CLI command, so the UI
// can never do something the CLI cannot.

import type {
  ExportInput,
  LinkInfo,
  McpAddInput,
  McpAddResult,
  McpInstallInput,
  McpRemoveInput,
  MeshyExportInput,
  MeshyTasksInput,
  PrepareInput,
  PrepareResult,
} from '../cli/commands/index.ts';
import type {
  AgentInfo,
  ExportResult,
  ImportResult,
  McpChange,
  McpConfigState,
  McpConnection,
  MeshyExportResult,
  MeshyTaskSummary,
  GroupFolder,
  ProjectGroup,
  ProjectGroupDefinition,
  SessionDetail,
} from '../core/index.ts';

const post = <T>(path: string, body: unknown) =>
  request<T>(path, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });

async function request<T>(path: string, init?: RequestInit): Promise<T> {
  const res = await fetch(path, init);
  const body = (await res.json()) as T | { error: string };
  if (!res.ok) throw new Error((body as { error: string }).error ?? res.statusText);
  return body as T;
}

/** Same as `agent-handoff agents --json`. */
export const getAgents = () => request<AgentInfo[]>('/api/agents');

/** Same as `agent-handoff projects --json`. */
export const getProjects = () => request<ProjectGroup[]>('/api/projects');

/** Same as `agent-handoff session <id> --json`. */
export const getSession = (id: string) => request<SessionDetail>(`/api/sessions/${encodeURIComponent(id)}`);

/** Same as `agent-handoff export ... --json`. */
export const runExport = (input: ExportInput) =>
  request<ExportResult>('/api/export', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(input),
  });

/** Same as `agent-handoff mcp list --json`. */
export const getMcp = () => request<McpConfigState[]>('/api/mcp');

/** Same as `agent-handoff mcp add ... --json` (with `--apply` when `input.apply` is set). */
export const addMcp = (input: McpAddInput) =>
  request<McpAddResult>('/api/mcp/add', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(input),
  });

/** Same as `agent-handoff mcp install --json` (with `--apply` when `input.apply` is set). */
export const installSelfMcp = (input: McpInstallInput) =>
  request<McpAddResult>('/api/mcp/install', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(input),
  });

/** Same as `agent-handoff import <zip>...`: uploads export zips (claude.ai, ChatGPT, Google Takeout) to the local server. */
export const importExport = (files: File[]) => {
  const form = new FormData();
  for (const file of files) form.append('file', file, file.name);
  return request<ImportResult>('/api/import', { method: 'POST', body: form });
};

/** Same as `agent-handoff prepare <bundle> --for ...`. */
export const prepareBundle = (input: PrepareInput) => post<PrepareResult>('/api/prepare', input);

/** Same as `agent-handoff link <key> <folder>`. */
export const linkProject = (key: string, folder: string) => post<LinkInfo>('/api/link', { key, folder });

/** Same as `agent-handoff prompt coordinator|thread`. */
export const getPrompt = (kind: 'coordinator' | 'thread', name?: string) =>
  request<{ kind: string; prompt: string }>(
    `/api/prompt?kind=${kind}${name ? `&name=${encodeURIComponent(name)}` : ''}`,
  );

/** Same as `agent-handoff group list`. */
export const getGroups = () => request<ProjectGroupDefinition[]>('/api/groups');

/** Same as `agent-handoff group add <name> <folder>[=<role>]...`. */
export const addToGroup = (name: string, folders: GroupFolder[]) =>
  post<ProjectGroupDefinition>('/api/group/add', { name, folders });

/** Same as `agent-handoff group remove <name> <folder>...`. */
export const removeFromGroup = (name: string, folders: string[]) =>
  post<ProjectGroupDefinition>('/api/group/remove', { name, folders: folders.map((path) => ({ path })) });

/** Same as `agent-handoff group delete <name>`. */
export const deleteGroup = (name: string) => post<{ name: string; deleted: boolean }>('/api/group/delete', { name });

/** Same as `agent-handoff unlink <key>`. */
export const unlinkProject = (key: string) => post<{ key: string; removed: boolean }>('/api/unlink', { key });

/** Same as `agent-handoff mcp remove <name> --json` (with `--apply` when `input.apply` is set). */
export const removeMcp = (input: McpRemoveInput) => post<McpAddResult>('/api/mcp/remove', input);

/** Same as `agent-handoff mcp status --json`. */
export const getMcpStatus = () => request<McpConnection[]>('/api/mcp/status');

/** Same as `agent-handoff mcp uninstall --json` (with `--apply` when `input.apply` is set). */
export const uninstallSelfMcp = (input: McpInstallInput) => post<McpAddResult>('/api/mcp/uninstall', input);

export type {
  AgentInfo,
  ExportResult,
  ImportResult,
  McpAddResult,
  McpChange,
  McpConfigState,
  McpConnection,
  MeshyExportResult,
  MeshyTaskSummary,
  ProjectGroup,
  ProjectGroupDefinition,
  SessionDetail,
};

/** Same as `agent-handoff meshy balance`. */
export const getMeshyBalance = () => request<{ balance?: number }>('/api/meshy/balance');

/** Same as `agent-handoff meshy tasks`. */
export const getMeshyTasks = (input: MeshyTasksInput = {}) => {
  const q = new URLSearchParams();
  if (input.type) q.set('type', input.type);
  if (input.since) q.set('since', input.since);
  if (input.limit) q.set('limit', String(input.limit));
  return request<MeshyTaskSummary[]>(`/api/meshy/tasks?${q}`);
};

/** Same as `agent-handoff meshy export`. */
export const runMeshyExport = (input: MeshyExportInput) =>
  post<MeshyExportResult & { zip?: string }>('/api/meshy/export', input);

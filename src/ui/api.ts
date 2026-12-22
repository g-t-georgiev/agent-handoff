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
import type { ExchangeMessage } from '../core/exchange/exchange.ts';
import type { IdentityView } from '../core/exchange/identities.ts';
import type { Participant, RoomSummary, TeamRoom } from '../core/exchange/room.ts';
import type { ExchangeTask, TaskState } from '../core/exchange/tasks.ts';
import type { IdentityInput, IdentityResult } from '../cli/commands/identities.ts';
import type { RunnerResult } from '../cli/commands/runner.ts';
import type { SignInsResult } from '../cli/commands/sign-ins.ts';
import type { HubRunnerResult, RunnerConfigInput, WorkerConfig } from '../cli/commands/hub-runner.ts';
import type { HubPolicyResult } from '../cli/commands/hub-policy.ts';
import type {
  TeamAuditResult,
  TeamStandupResult,
  TeamReportResult,
  AppliedView,
  TeamInput,
  TeamResult,
  TeamShowResult,
} from '../cli/commands/team.ts';
export type { AppliedView };
export type {
  TeamApplyResult,
  TeamCheckResult,
  TeamInitResult,
  TeamAuditResult,
  TeamReportResult,
  TeamSaveResult,
  TeamStandupResult,
} from '../cli/commands/team.ts';
import type { TaskInput, TaskResult } from '../cli/commands/tasks.ts';
import type { ApiWorkerResult } from '../cli/commands/api-worker.ts';
export type { ApiWorkerResult };
import type { NotifyTestResult } from '../cli/commands/hub-policy.ts';
export type { NotifyTestResult };
import type { TunnelChoice } from '../cli/commands/tunnel.ts';
import type { PersonResult } from '../cli/commands/people.ts';
import type { BriefResult } from '../cli/commands/brief.ts';
import type { ExtensionResult } from '../cli/commands/extension.ts';
import type { A2AMembersResult } from '../cli/commands/a2a-members.ts';
import type { OperatorKeyResult, RemoteHubResult } from '../cli/commands/hub-ops.ts';
import { apiPath, type PersonInfo } from './mode.ts';

const post = <T>(path: string, body: unknown) =>
  request<T>(path, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });

async function request<T>(path: string, init?: RequestInit): Promise<T> {
  const res = await fetch(apiPath(path), { credentials: 'same-origin', ...init });
  const body = (await res.json()) as T | { error: string };
  if (!res.ok) throw new Error((body as { error: string }).error ?? res.statusText);
  return body as T;
}

/** Same as `agent-handoff brief <project> <member> --task <id>`: what to paste into a web chat. */
export const getWorkBrief = (project: string, member: string, task?: number, channel?: string) => {
  const q = new URLSearchParams({ ...(task ? { task: String(task) } : {}), ...(channel ? { channel } : {}) });
  return request<Extract<BriefResult, { action: 'brief' }>>(
    `/api/teams/${encodeURIComponent(project)}/work-brief/${encodeURIComponent(member)}?${q.toString()}`,
  );
};

/** Same as `agent-handoff extension list`. */
export const getExtensions = () => request<Extract<ExtensionResult, { action: 'list' }>>('/api/extensions');

/** Same as `agent-handoff extension pair|unpair`: the code is shown once. */
export const pairExtension = (project: string, member: string) =>
  post<Extract<ExtensionResult, { action: 'pair' }>>('/api/extensions', { action: 'pair', project, member });
export const unpairExtension = (id: string) =>
  post<Extract<ExtensionResult, { action: 'unpair' }>>('/api/extensions', { action: 'unpair', id });

/** Same as `agent-handoff person list`. */
export const getPeople = () => request<Extract<PersonResult, { action: 'list' }>>('/api/people');

/** Same as `agent-handoff person invite <project> <member>`: the link is shown once. */
export const invitePerson = (project: string, member: string) =>
  post<Extract<PersonResult, { action: 'invite' }>>('/api/people', { action: 'invite', project, member });

/** Same as `agent-handoff person end|remove <identity>`. */
export const endPerson = (identity: string, remove = false) =>
  post<Extract<PersonResult, { action: 'end' | 'remove' }>>('/api/people', {
    action: remove ? 'remove' : 'end',
    identity,
  });

// ---- the team app for people (mcp/people-http.ts), only in people mode ----

export const people = {
  me: () => request<PersonInfo>('/team/api/me'),
  invite: (token: string) => post<{ project: string; member: string; identity: string }>('/team/api/invite', { token }),
  registerOptions: (token: string) => post<PublicKeyOptionsJson>('/team/api/register/options', { token }),
  register: (token: string, credential: unknown) =>
    post<{ identity: string }>('/team/api/register', { token, credential }),
  signInOptions: () => post<PublicKeyOptionsJson>('/team/api/sign-in/options', {}),
  signIn: (credential: unknown) => post<{ identity: string }>('/team/api/sign-in', { credential }),
  signOut: () => post<{ ok: true }>('/team/api/sign-out', {}),
};

/** WebAuthn options as the hub sends them: binary fields in base64url. */
export type PublicKeyOptionsJson = Record<string, unknown> & { challenge: string };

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

/** Same as `agent-handoff room --json`. */
export const getRooms = () => request<{ rooms: RoomSummary[] }>('/api/rooms');

/** Same as `agent-handoff room <channel> --json`. */
export const getRoom = (channel: string) =>
  request<{ room: TeamRoom }>(`/api/rooms/${encodeURIComponent(channel)}`).then((r) => r.room);

/** Same as `agent-handoff room create <name>`. */
export const createRoom = (name: string) => post<{ room: TeamRoom; created: boolean }>('/api/rooms', { name });

/** Same as `agent-handoff send <channel> <text> [--to] [--reply-to]`. */
export const sendMessage = (input: { channel: string; text: string; to?: string; replyTo?: number }) =>
  post<ExchangeMessage>('/api/send', input);

/** Same as `agent-handoff task <action> <channel> ...`. */
export const runTask = (input: TaskInput) => post<TaskResult>('/api/task', input);

/** Same as `agent-handoff identity list --json`. */
export const getIdentities = () => request<IdentityResult>('/api/identities');

/** Same as `agent-handoff identity <action> ...`. A new key comes back once, in `key`. */
export const runIdentity = (input: Omit<IdentityInput, 'keyFile'>) => post<IdentityResult>('/api/identity', input);

/** Same as `agent-handoff runner --json` (a preview; the app never starts agents). */
export const getRunnerPreview = () => request<RunnerResult>('/api/runner');

/** Same as `agent-handoff mcp pending --json`. */
export const getSignIns = () => request<SignInsResult>('/api/sign-ins');

/** Same as `agent-handoff mcp approve|deny <label>`. */
export const decideSignIn = (action: 'approve' | 'deny', requestId: string) =>
  post<SignInsResult>('/api/sign-ins', { action, request: requestId });

/** Same as `agent-handoff team show --channel <channel> --json`: the configurations of the teams in a room. */
export const getTeamsIn = (channel: string) =>
  request<TeamShowResult>(`/api/teams?channel=${encodeURIComponent(channel)}`).then((r) => r.applied ?? []);

/** Same as `agent-handoff team brief <project> <member>`: the brief its agent gets. */
export const getBrief = (project: string, member: string) =>
  request<{ text: string }>(`/api/teams/${encodeURIComponent(project)}/brief/${encodeURIComponent(member)}`).then(
    (r) => r.text,
  );

/** Same as `agent-handoff team report <project> --by <by> --json`: usage and today's budgets. */
export const getTeamReport = (project: string, by: TeamReportResult['by'] = 'member') =>
  request<TeamReportResult>(`/api/teams/${encodeURIComponent(project)}/report?by=${by}`);

/** Same as `agent-handoff team standup <project>`; post: also `--post`. */
export const getStandup = (project: string, postIt = false) =>
  postIt
    ? post<TeamStandupResult>(`/api/teams/${encodeURIComponent(project)}/standup`, {})
    : request<TeamStandupResult>(`/api/teams/${encodeURIComponent(project)}/standup`);

/** Same as `agent-handoff team audit <project> --action <a> --limit <n>`. */
export const getAudit = (project?: string, action?: string, limit = 100) => {
  const q = new URLSearchParams({
    limit: String(limit),
    ...(project ? { project } : {}),
    ...(action ? { action } : {}),
  });
  return request<TeamAuditResult>(`/api/audit?${q.toString()}`);
};

/** Same as `agent-handoff hub notify test`. */
export const testNotify = () => post<NotifyTestResult>('/api/hub-notify-test', {});

/** Same as `agent-handoff worker --json` (a preview): API members and whether each vendor's key is set. */
export const getWorkers = () => request<ApiWorkerResult>('/api/workers');

/** Same as `agent-handoff a2a`: outside agents, their tokens as set or missing, work and open tasks. */
export const getA2AMembers = () => request<A2AMembersResult>('/api/a2a-members');
/** Same as `agent-handoff a2a --apply`, one round. */
export const runA2AMembers = () => post<A2AMembersResult>('/api/a2a-members', { apply: true });

/** Same as `agent-handoff team check|init|save|apply`. */
export const runTeam = <T extends TeamResult>(input: TeamInput) => post<T>('/api/teams', input);

/** Same as `agent-handoff hub policy --json`. */
export const getHubPolicy = () => request<HubPolicyResult>('/api/hub-policy');

/** Same as `agent-handoff hub policy init`. */
export const initHubPolicy = () => post<HubPolicyResult>('/api/hub-policy', { action: 'init' });

/** Same as `agent-handoff runner config --json`, plus whether the app has a key for the hub. */
export const getRunnerConfig = () =>
  request<{ config: WorkerConfig; file: string; keySet: boolean }>('/api/runner-config');

/** Same as `agent-handoff runner config --hub ... --run ...`. */
export const saveRunnerConfig = (input: RunnerConfigInput) =>
  post<{ config: WorkerConfig; file: string }>('/api/runner-config', input);

/** Same as `agent-handoff runner hub --json` (a preview; the app never starts agents). */
export const getHubPreview = () => request<HubRunnerResult>('/api/runner/hub');

/** Same as `agent-handoff tunnel list --json`. */
export const getTunnels = () => request<Array<TunnelChoice & { installed: boolean }>>('/api/tunnels');

export type { PendingView } from '../mcp/pending.ts';
export type { ExchangeMessage, ExchangeTask, IdentityView, Participant, RoomSummary, TaskState, TeamRoom };
export type { RoutingEntry } from '../core/team/route.ts';
export type { Run } from '../core/exchange/pulse.ts';

/** Same as `agent-handoff hub remote`: which hub the app works with; never the key. */
export const getRemoteHub = () => request<RemoteHubResult>('/api/hub-remote');
/** Same as `agent-handoff hub remote <url>` or `hub remote --off`. */
export const setRemoteHub = (input: { url: string } | { off: true }) => post<RemoteHubResult>('/api/hub-remote', input);
/** Same as `agent-handoff hub operator-key list`, for the hub on this computer. */
export const getOperatorKeys = () => request<Extract<OperatorKeyResult, { action: 'list' }>>('/api/operator-keys');
/** Same as `agent-handoff hub operator-key --label <name>`: the key is shown once. */
export const makeOperatorKey = (label: string) =>
  post<Extract<OperatorKeyResult, { action: 'new' }>>('/api/operator-keys', { action: 'new', label });
export const revokeOperatorKey = (id: string) =>
  post<Extract<OperatorKeyResult, { action: 'revoke' }>>('/api/operator-keys', { action: 'revoke', id });
/** Where `hub backup` downloads from (the remote hub's, when one is set). */
export const backupUrl = () => apiPath('/api/hub-backup');

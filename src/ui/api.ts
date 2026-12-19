// Thin client for the local API. Every call maps to a CLI command, so the UI
// can never do something the CLI cannot.

import type { ExportInput } from '../cli/commands/index.ts';
import type { AgentInfo, ExportResult, ProjectGroup, SessionDetail } from '../core/index.ts';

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

export type { AgentInfo, ExportResult, ProjectGroup, SessionDetail };

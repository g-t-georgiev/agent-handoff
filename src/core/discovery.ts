import { ADAPTERS, adapterFor } from './adapters/index.ts';
import type { Environment } from './env.ts';
import type { ProjectGroup, SessionDetail, SessionSummary } from './types.ts';

/** Last path segment, used as a readable project name. */
export function projectNameFrom(projectPath: string | undefined, fallback: string): string {
  if (!projectPath) return fallback;
  return projectPath.split(/[\\/]/).filter(Boolean).at(-1) ?? fallback;
}

const newestFirst = (a?: string, b?: string): number => (b ?? '').localeCompare(a ?? '');

/** Lists sessions from every available adapter, newest first. */
export async function listSessions(env: Environment): Promise<SessionSummary[]> {
  const all: SessionSummary[] = [];
  for (const adapter of ADAPTERS) {
    if (await adapter.available(env)) all.push(...(await adapter.listSessions(env)));
  }
  return all.sort((a, b) => newestFirst(a.updatedAt, b.updatedAt));
}

/** Groups every session by project, with each project's notes. Most recently active project first. */
export async function listProjects(env: Environment): Promise<ProjectGroup[]> {
  const groups = new Map<string, ProjectGroup>();
  const ensure = (key: string, projectPath?: string): ProjectGroup => {
    let group = groups.get(key);
    if (!group) {
      group = { key, name: projectNameFrom(projectPath, key), path: projectPath, agents: [], sessions: [], notes: [] };
      groups.set(key, group);
    }
    return group;
  };

  for (const session of await listSessions(env)) {
    const group = ensure(session.projectKey, session.projectPath);
    group.sessions.push(session);
    if (!group.agents.includes(session.agent)) group.agents.push(session.agent);
    if (newestFirst(group.updatedAt, session.updatedAt) > 0) group.updatedAt = session.updatedAt;
  }

  for (const adapter of ADAPTERS) {
    if (!adapter.listNotes || !(await adapter.available(env))) continue;
    for (const [key, notes] of await adapter.listNotes(env)) {
      const group = ensure(key);
      group.notes.push(...notes);
      if (!group.agents.includes(adapter.agent)) group.agents.push(adapter.agent);
    }
  }

  return [...groups.values()].sort((a, b) => newestFirst(a.updatedAt, b.updatedAt));
}

/** Reads one session by its full id (`<agent>:<native id>`). */
export async function readSession(env: Environment, id: string): Promise<SessionDetail | undefined> {
  const sep = id.indexOf(':');
  if (sep < 1) return undefined;
  const adapter = adapterFor(id.slice(0, sep));
  return adapter?.readSession(env, id.slice(sep + 1));
}

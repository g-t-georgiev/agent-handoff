import { ADAPTERS, adapterFor } from './adapters/index.ts';
import type { Environment } from './env.ts';
import { folderKey, readLinks } from './links.ts';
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

/** A Claude Code worktree inside a repository: `<repo>/.claude/worktrees/<name>`. */
const WORKTREE = /[\\/]\.claude[\\/]worktrees[\\/][^\\/]+[\\/]?$/;

/** The folder a path belongs to: a Claude Code worktree belongs to its repository. */
export const projectFolderOf = (folder: string) => folder.replace(WORKTREE, '');

/**
 * How keys are compared. Windows paths ignore case (Claude Code writes `C:\Users`,
 * Gemini CLI `c:\users`), and a worktree's sessions join its repository's project.
 */
export function groupKeyOf(key: string): string {
  const folder = projectFolderOf(key);
  return /^[A-Za-z]:\//.test(folder) ? folder.toLowerCase() : folder;
}

const upperCount = (text: string) => text.replace(/[^A-Z]/g, '').length;

/** Groups every session by project, with each project's notes. Most recently active project first. */
export async function listProjects(env: Environment): Promise<ProjectGroup[]> {
  const groups = new Map<string, ProjectGroup>();
  const ensure = (rawKey: string, rawPath?: string): ProjectGroup => {
    const id = groupKeyOf(rawKey);
    let group = groups.get(id);
    if (!group) {
      // The first key seen names the group, without a worktree suffix.
      const key = projectFolderOf(rawKey);
      const projectPath = rawPath === undefined ? undefined : projectFolderOf(rawPath);
      group = { key, name: projectNameFrom(projectPath, key), path: projectPath, agents: [], sessions: [], notes: [] };
      groups.set(id, group);
    } else if (rawPath !== undefined && upperCount(projectFolderOf(rawPath)) > upperCount(group.path ?? '')) {
      // Prefer the path as Windows spells it (Claude Code) over a lower-cased one (Gemini CLI).
      const projectPath = projectFolderOf(rawPath);
      const renamed = group.name === projectNameFrom(group.path, group.key);
      group.key = projectFolderOf(rawKey);
      group.path = projectPath;
      if (renamed) group.name = projectNameFrom(projectPath, group.key);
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

  for (const adapter of ADAPTERS) {
    if (!adapter.listProjectInfo || !(await adapter.available(env))) continue;
    for (const [key, info] of await adapter.listProjectInfo(env)) {
      const group = groups.get(groupKeyOf(key));
      if (!group) {
        // Only name projects that have sessions or notes; an empty Project adds nothing to hand over.
        continue;
      }
      group.name = info.name;
      if (!group.agents.includes(adapter.agent)) group.agents.push(adapter.agent);
      if (newestFirst(group.updatedAt, info.updatedAt) > 0) group.updatedAt = info.updatedAt;
    }
  }

  // A linked project (a claude.ai Project) joins its folder's group, so one bundle holds both.
  for (const [key, folder] of Object.entries(await readLinks(env))) {
    const source = groups.get(groupKeyOf(key));
    if (!source) continue;
    const target = ensure(folderKey(folder), folder);
    if (target === source) continue;
    target.path ??= folder;
    target.sessions.push(...source.sessions);
    target.sessions.sort((a, b) => newestFirst(a.updatedAt, b.updatedAt));
    target.notes.push(...source.notes);
    for (const agent of source.agents) if (!target.agents.includes(agent)) target.agents.push(agent);
    if (newestFirst(target.updatedAt, source.updatedAt) > 0) target.updatedAt = source.updatedAt;
    (target.linked ??= []).push({ key, name: source.name });
    groups.delete(groupKeyOf(key));
  }

  return [...groups.values()].sort((a, b) => newestFirst(a.updatedAt, b.updatedAt));
}

/** Finds a project by its key, or by the key of a project linked into it. */
export function findProject(projects: ProjectGroup[], key: string): ProjectGroup | undefined {
  const id = groupKeyOf(key);
  return projects.find((p) => groupKeyOf(p.key) === id) ?? projects.find((p) => p.linked?.some((l) => l.key === key));
}

/** Reads one session by its full id (`<agent>:<native id>`). */
export async function readSession(env: Environment, id: string): Promise<SessionDetail | undefined> {
  const sep = id.indexOf(':');
  if (sep < 1) return undefined;
  const adapter = adapterFor(id.slice(0, sep));
  return adapter?.readSession(env, id.slice(sep + 1));
}

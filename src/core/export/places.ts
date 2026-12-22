// Which folders, repositories and files a project's sessions worked in or only
// read, so a bundle can give each worked repository its own folder
// (PROJECT_HANDOVER/REPOS/<name>/) and list the rest in REFERENCES.md.
//
//   worked      something was edited, written or committed there
//   reference   only read
//   deprecated  history only (a group role such as reference/deprecated)
//
// A group folder's role always wins over what the transcripts show.

import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import type { Environment } from '../env.ts';
import { isHistoryRole } from '../groups.ts';
import type { ProjectGroup, SessionDetail } from '../types.ts';

export type Usage = 'worked' | 'reference' | 'deprecated';

/** Tools that change files. Everything else that names a path only reads it. */
const WRITE_TOOLS = new Set(['Edit', 'Write', 'MultiEdit', 'NotebookEdit', 'apply_patch', 'write_file', 'replace']);

/** A folder of the project (group folder or the project's own folder). */
export interface ProjectPlace {
  /** Folder name in REPOS/: the Git repository name, else the folder name. */
  name: string;
  path: string;
  role?: string;
  usage: Usage;
  /** Local sessions that ran there. */
  sessions: number;
  /** Whether it gets a folder under REPOS/ (in a bundle that is split). */
  repoFolder: boolean;
}

/** A repository, folder or file outside the project's folders that sessions touched. */
export interface OutsidePlace {
  path: string;
  kind: 'repository' | 'folder' | 'file';
  /** Read only, or also written (written outside the project's folders). */
  wrote: boolean;
  /** Whether it is still on this computer. */
  exists: boolean;
  /** Session ids that touched it. */
  sessions: string[];
}

/** What a session touched, for its thread handover and the registry. */
export interface SessionPlaces {
  places: Array<{ name: string; usage: Usage | 'written outside the project' }>;
}

const norm = (p: string) => path.resolve(p).replace(/\\/g, '/').replace(/\/+$/, '').toLowerCase();
const inside = (child: string, parent: string) => {
  const c = norm(child);
  const p = norm(parent);
  return c === p || c.startsWith(`${p}/`);
};

/** Repository name from a remote URL (`.../owner/name.git`), with its owner. */
export function repoNameFromRemote(remote?: string): { owner?: string; name: string } | undefined {
  if (!remote) return undefined;
  const match = /[/:]([^/:]+)\/([^/]+?)(?:\.git)?\/?$/.exec(remote.trim());
  return match ? { owner: match[1]!, name: match[2]! } : undefined;
}

const safeName = (raw: string) =>
  raw
    .replace(/[^A-Za-z0-9._-]+/g, '-')
    .replace(/^[-.]+|-+$/g, '')
    .slice(0, 80) || 'repo';

/** Names for REPOS/ folders: the repository name, the owner added when two clash, then a number. */
export function repoFolderNames(items: Array<{ path: string; remote?: string }>): string[] {
  const base = items.map((i) => {
    const repo = repoNameFromRemote(i.remote);
    return { name: safeName(repo?.name ?? path.basename(i.path)), owner: repo?.owner };
  });
  const names: string[] = [];
  base.forEach((b, i) => {
    const clash = base.some((o, j) => j !== i && o.name.toLowerCase() === b.name.toLowerCase());
    let name = clash && b.owner ? safeName(`${b.owner}-${b.name}`) : b.name;
    for (let n = 2; names.some((x) => x.toLowerCase() === name.toLowerCase()); n++) name = `${b.name}-${n}`;
    names.push(name);
  });
  return names;
}

async function findGitRoot(start: string, cache: Map<string, string | null>): Promise<string | undefined> {
  let dir = start;
  const seen: string[] = [];
  for (;;) {
    const known = cache.get(dir);
    if (known !== undefined) {
      for (const s of seen) cache.set(s, known);
      return known ?? undefined;
    }
    seen.push(dir);
    if (await fs.stat(path.join(dir, '.git')).catch(() => undefined)) {
      for (const s of seen) cache.set(s, dir);
      return dir;
    }
    const parent = path.dirname(dir);
    if (parent === dir) {
      for (const s of seen) cache.set(s, null);
      return undefined;
    }
    dir = parent;
  }
}

/** Folders never reported as places: the agents' own data, temp files and agent-handoff's data. */
function ignoredRoots(env: Environment): string[] {
  return [
    env.claudeDir,
    path.join(env.homeDir, '.codex'),
    path.join(env.homeDir, '.gemini'),
    path.join(env.homeDir, '.agent-handoff'),
    env.dataDir,
    os.tmpdir(),
  ];
}

/** Works out the project's places and what each session touched. */
export async function collectPlaces(
  env: Environment,
  project: ProjectGroup,
  sessions: SessionDetail[],
  remotes: Map<string, string | undefined>,
): Promise<{ project: ProjectPlace[]; outside: OutsidePlace[]; bySession: Map<string, SessionPlaces> }> {
  const folders = project.folders?.length
    ? project.folders.map((f) => ({ path: f.path, role: f.role, sessions: f.sessions }))
    : project.path
      ? [{ path: project.path, role: undefined as string | undefined, sessions: sessions.length }]
      : [];
  const names = repoFolderNames(folders.map((f) => ({ path: f.path, remote: remotes.get(f.path) })));
  const projectPlaces: ProjectPlace[] = folders.map((f, i) => {
    const usage: Usage = isHistoryRole(f.role) ? 'deprecated' : 'worked';
    return {
      name: names[i]!,
      path: f.path,
      ...(f.role ? { role: f.role } : {}),
      usage,
      sessions: f.sessions,
      // History folders get a folder of their own only when work happened there.
      repoFolder: usage === 'worked' || f.sessions > 0,
    };
  });

  // A root that holds one of the project's own folders (a project kept under the temp folder) is not ignored.
  const ignored = ignoredRoots(env).filter((root) => !projectPlaces.some((p) => inside(p.path, root)));
  const gitCache = new Map<string, string | null>();
  const outside = new Map<string, OutsidePlace>();
  const bySession = new Map<string, SessionPlaces>();

  for (const session of sessions) {
    const touched = new Map<string, Usage | 'written outside the project'>();
    const own = projectPlaces.find((p) => session.projectPath && inside(session.projectPath, p.path));
    if (own) touched.set(own.name, own.usage);
    for (const message of session.messages) {
      for (const target of message.toolTargets ?? []) {
        const base = session.projectPath ?? project.path;
        const abs = path.isAbsolute(target.path) ? target.path : base ? path.join(base, target.path) : undefined;
        if (!abs || ignored.some((root) => inside(abs, root))) continue;
        const wrote = WRITE_TOOLS.has(target.tool);
        const placeOf = projectPlaces.find((p) => inside(abs, p.path));
        if (placeOf) {
          if (!touched.has(placeOf.name)) touched.set(placeOf.name, placeOf.usage);
          continue;
        }
        const stat = await fs.stat(abs).catch(() => undefined);
        const start = stat?.isDirectory() ? abs : path.dirname(abs);
        const root = await findGitRoot(start, gitCache);
        const key = root ?? abs;
        const kind: OutsidePlace['kind'] = root ? 'repository' : stat?.isDirectory() ? 'folder' : 'file';
        const entry = outside.get(norm(key)) ?? {
          path: key,
          kind,
          wrote: false,
          exists: Boolean(root || stat),
          sessions: [],
        };
        entry.wrote ||= wrote;
        if (!entry.sessions.includes(session.id)) entry.sessions.push(session.id);
        outside.set(norm(key), entry);
        const label = path.basename(key);
        const prior = touched.get(label);
        touched.set(
          label,
          wrote || prior === 'written outside the project' ? 'written outside the project' : 'reference',
        );
      }
    }
    bySession.set(session.id, { places: [...touched].map(([name, usage]) => ({ name, usage })) });
  }
  return {
    project: projectPlaces,
    outside: [...outside.values()].sort((a, b) => a.path.localeCompare(b.path)),
    bySession,
  };
}

/** Whether a bundle splits PROJECT_HANDOVER into REPOS/<name>/ folders: two or more repositories were worked in. */
export const isSplit = (places: ProjectPlace[]) => places.filter((p) => p.repoFolder).length >= 2;

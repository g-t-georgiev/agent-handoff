// Project groups: one project made of several folders, such as a game whose core
// logic, engine project and old prototype live in separate repositories. Sessions
// and notes of every folder land in one handover. Stored in
// `~/.agent-handoff/groups.json` as
// `{ "groups": { "<name>": { "folders": [{ "path": "...", "role": "core" }] } } }`.

import fs from 'node:fs/promises';
import path from 'node:path';
import type { Environment } from './env.ts';
import { replaceFile } from './state-file.ts';

/** One folder of a group, with an optional role such as `core`, `unreal` or `reference`. */
export interface GroupFolder {
  path: string;
  role?: string;
}

export interface ProjectGroupDefinition {
  name: string;
  folders: GroupFolder[];
}

/** Prefix of a group's project key: `group:<name>`. */
export const GROUP_PREFIX = 'group:';
export const groupKey = (name: string) => `${GROUP_PREFIX}${name}`;

/** Roles that mark a folder as history only: read it for background, don't change it. */
const HISTORY_ROLES = /^(reference|deprecated|archive|archived|legacy|old)\b/i;
export const isHistoryRole = (role?: string) => Boolean(role && HISTORY_ROLES.test(role));

/** File that holds the groups. */
export const groupsFile = (env: Environment) => path.join(env.dataDir, 'groups.json');

function cleanFolder(value: unknown): GroupFolder | undefined {
  if (!value || typeof value !== 'object') return undefined;
  const { path: folder, role } = value as { path?: unknown; role?: unknown };
  if (typeof folder !== 'string' || !folder) return undefined;
  return typeof role === 'string' && role ? { path: folder, role } : { path: folder };
}

/** Reads every group, in name order. A missing or broken file means no groups. */
export async function readGroups(env: Environment): Promise<ProjectGroupDefinition[]> {
  let value: unknown;
  try {
    value = JSON.parse(await fs.readFile(groupsFile(env), 'utf8'));
  } catch {
    return [];
  }
  const groups = (value as { groups?: unknown })?.groups;
  if (!groups || typeof groups !== 'object') return [];
  return Object.entries(groups as Record<string, unknown>)
    .map(([name, group]) => {
      const folders = (group as { folders?: unknown })?.folders;
      return {
        name,
        folders: Array.isArray(folders)
          ? folders.map(cleanFolder).filter((f): f is GroupFolder => f !== undefined)
          : [],
      };
    })
    .sort((a, b) => a.name.localeCompare(b.name));
}

async function writeGroups(env: Environment, groups: ProjectGroupDefinition[]): Promise<void> {
  await fs.mkdir(env.dataDir, { recursive: true });
  const body = Object.fromEntries(
    [...groups].sort((a, b) => a.name.localeCompare(b.name)).map((g) => [g.name, { folders: g.folders }]),
  );
  const file = groupsFile(env);
  const tmp = `${file}.tmp`;
  await fs.writeFile(tmp, `${JSON.stringify({ groups: body }, null, 2)}\n`, 'utf8');
  await replaceFile(tmp, file);
}

const sameFolder = (a: string, b: string) =>
  path.resolve(a).replace(/\\/g, '/').toLowerCase() === path.resolve(b).replace(/\\/g, '/').toLowerCase();

/**
 * Creates the group, or adds folders to it. A folder already in the group gets
 * its new role. Folders are stored as absolute paths, in the order given.
 */
export async function addToGroup(
  env: Environment,
  name: string,
  folders: GroupFolder[],
  cwd = process.cwd(),
): Promise<ProjectGroupDefinition> {
  const groups = await readGroups(env);
  let group = groups.find((g) => g.name === name);
  if (!group) {
    group = { name, folders: [] };
    groups.push(group);
  }
  for (const folder of folders) {
    const resolved = path.resolve(cwd, folder.path);
    const existing = group.folders.find((f) => sameFolder(f.path, resolved));
    if (existing) {
      if (folder.role) existing.role = folder.role;
    } else {
      group.folders.push(folder.role ? { path: resolved, role: folder.role } : { path: resolved });
    }
  }
  await writeGroups(env, groups);
  return group;
}

/** Takes folders out of a group. Returns the group, or undefined if there is no such group. */
export async function removeFromGroup(
  env: Environment,
  name: string,
  folders: string[],
  cwd = process.cwd(),
): Promise<ProjectGroupDefinition | undefined> {
  const groups = await readGroups(env);
  const group = groups.find((g) => g.name === name);
  if (!group) return undefined;
  group.folders = group.folders.filter((f) => !folders.some((folder) => sameFolder(f.path, path.resolve(cwd, folder))));
  await writeGroups(env, groups);
  return group;
}

/** Deletes a group (its folders and sessions are untouched). Returns whether there was one. */
export async function deleteGroup(env: Environment, name: string): Promise<boolean> {
  const groups = await readGroups(env);
  const rest = groups.filter((g) => g.name !== name);
  if (rest.length === groups.length) return false;
  await writeGroups(env, rest);
  return true;
}

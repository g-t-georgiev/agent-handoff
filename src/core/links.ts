// Links between a project that has no folder (a claude.ai Project) and the local
// folder where the same work happens, so one handover holds both. Stored in
// `~/.agent-handoff/links.json` as `{ "links": { "<project key>": "<folder>" } }`.

import fs from 'node:fs/promises';
import path from 'node:path';
import { normalizeProjectPath } from './adapters/files.ts';
import type { Environment } from './env.ts';

/** File that holds the links. */
export const linksFile = (env: Environment) => path.join(env.dataDir, 'links.json');

/** Reads every link: project key → folder. A missing or broken file means no links. */
export async function readLinks(env: Environment): Promise<Record<string, string>> {
  try {
    const value: unknown = JSON.parse(await fs.readFile(linksFile(env), 'utf8'));
    const links = (value as { links?: unknown })?.links;
    if (!links || typeof links !== 'object') return {};
    return Object.fromEntries(Object.entries(links).filter(([, v]) => typeof v === 'string')) as Record<string, string>;
  } catch {
    return {};
  }
}

async function writeLinks(env: Environment, links: Record<string, string>): Promise<void> {
  await fs.mkdir(env.dataDir, { recursive: true });
  const sorted = Object.fromEntries(Object.entries(links).sort(([a], [b]) => a.localeCompare(b)));
  await fs.writeFile(linksFile(env), `${JSON.stringify({ links: sorted }, null, 2)}\n`, 'utf8');
}

/** Links `key` to `folder`, or with `asIs` to a target such as `group:<name>` (replacing an earlier link of that key). Returns the stored target. */
export async function setLink(env: Environment, key: string, folder: string, asIs = false): Promise<string> {
  const links = await readLinks(env);
  links[key] = asIs ? folder : path.resolve(folder);
  await writeLinks(env, links);
  return links[key];
}

/** Removes the link of `key`. Returns whether there was one. */
export async function removeLink(env: Environment, key: string): Promise<boolean> {
  const links = await readLinks(env);
  if (!(key in links)) return false;
  delete links[key];
  await writeLinks(env, links);
  return true;
}

/** The project key sessions in `folder` are grouped under, the same one Claude Code, Codex and Gemini use. */
export const folderKey = (folder: string) => normalizeProjectPath(folder);

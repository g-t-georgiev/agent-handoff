// Reads a bundle that `exportBundle` wrote, and writes its handover files.
// Both refuse folders that are not agent-handoff bundles, so an agent calling
// them over MCP cannot use them to read or write arbitrary files.

import fs from 'node:fs/promises';
import path from 'node:path';
import { redact } from '../redact.ts';
import { refreshBundle, repoFolders, toFillCounts } from './bundle-index.ts';
import { knownName } from './handover-import.ts';
import { countToFill, PROJECT_DIR, PROJECT_FILES, REPO_DIR, REPO_FILES } from './layout.ts';

/** The parts of a bundle an agent reads to pick up a project. */
export interface HandoverContent {
  dir: string;
  /** PROJECT_HANDOVER/START_HERE.md. */
  startHere: string;
  /** Every file of PROJECT_HANDOVER/ after START_HERE, in reading order, joined into one Markdown text. */
  handover: string;
  /** Files of PROJECT_HANDOVER/ and THREAD_HANDOVER/ with how many TO FILL sections each still has. */
  files: Array<{ file: string; toFill: number }>;
  /** TO FILL sections left in the whole bundle. */
  toFill: number;
  /** Whether any TO FILL section is left. */
  isTemplate: boolean;
}

/** Thrown when a folder is not an agent-handoff bundle. */
export class NotABundleError extends Error {}

async function isBundle(dir: string): Promise<boolean> {
  try {
    const manifest = JSON.parse(await fs.readFile(path.join(dir, 'manifest.json'), 'utf8')) as {
      generator?: string;
    };
    return manifest.generator === 'agent-handoff';
  } catch {
    return false;
  }
}

/**
 * Resolves a bundle folder. `export` writes one bundle per project inside its
 * --out folder, so that folder is accepted too when it holds exactly one.
 */
export async function bundleDir(dir: string): Promise<string> {
  const resolved = path.resolve(dir);
  if (await isBundle(resolved)) return resolved;
  const entries = await fs.readdir(resolved, { withFileTypes: true }).catch(() => []);
  const inside: string[] = [];
  for (const entry of entries) {
    if (entry.isDirectory() && (await isBundle(path.join(resolved, entry.name)))) {
      inside.push(path.join(resolved, entry.name));
    }
  }
  if (inside.length === 1 && inside[0]) return inside[0];
  if (inside.length > 1) {
    throw new NotABundleError(
      `${resolved} holds ${inside.length} bundles, one per project. Give one of them:\n${inside.map((d) => `  ${d}`).join('\n')}`,
    );
  }
  throw new NotABundleError(`${resolved} is not an agent-handoff bundle (no manifest.json from agent-handoff)`);
}

/** Reads the PROJECT_HANDOVER files of a bundle. */
export async function readHandover(dir: string): Promise<HandoverContent> {
  const root = await bundleDir(dir);
  const read = (rel: string) => fs.readFile(path.join(root, ...rel.split('/')), 'utf8').catch(() => '');
  const startHere = await read(`${PROJECT_DIR}/START_HERE.md`);
  const parts: string[] = [];
  for (const spec of PROJECT_FILES) {
    if (spec.name === 'START_HERE.md') continue;
    const text = await read(`${PROJECT_DIR}/${spec.name}`);
    if (text.trim()) parts.push(text.trim());
  }
  // A project that spans several repositories: each REPOS/<repo>/ folder after the project files.
  for (const repo of await repoFolders(root)) {
    for (const spec of REPO_FILES) {
      const text = await read(`${PROJECT_DIR}/${REPO_DIR}/${repo}/${spec.name}`);
      if (text.trim()) parts.push(text.trim());
    }
  }
  const counts = await toFillCounts(root);
  const files = Object.entries(counts).map(([file, toFill]) => ({ file, toFill }));
  const toFill = files.reduce((n, f) => n + f.toFill, 0);
  return { dir: root, startHere, handover: parts.join('\n\n---\n\n'), files, toFill, isTemplate: toFill > 0 };
}

/** Result of {@link writeHandover}. */
export interface HandoverWriteResult {
  file: string;
  /** Where the earlier version was kept, unless it still had TO FILL sections. */
  backup?: string;
  redactions: Record<string, number>;
  /** TO FILL sections left in the bundle. */
  toFill: number;
}

/** Files an agent may write: PROJECT_HANDOVER/<known name>, PROJECT_HANDOVER/REPOS/<repo>/<known name> or THREAD_HANDOVER/<slug>.md. */
export function writableFile(name: string): string | undefined {
  const clean = name.replace(/\\/g, '/').replace(/^\.?\/+/, '');
  if (!clean.includes('/')) {
    // A bare name: a PROJECT_HANDOVER file.
    return knownName(`${PROJECT_DIR}/${clean}`);
  }
  return knownName(clean);
}

/**
 * Writes one handover file of a bundle (PROJECT_HANDOVER/<name> or
 * THREAD_HANDOVER/<slug>.md), redacting likely secrets. A version without TO
 * FILL sections is kept as `<name>.<time>.bak` first, so nothing an agent wrote
 * is lost. Then the bundle's index and verification are brought up to date.
 */
export async function writeHandover(
  dir: string,
  fileName: string,
  markdown: string,
  now = new Date(),
): Promise<HandoverWriteResult> {
  const root = await bundleDir(dir);
  const rel = writableFile(fileName);
  if (!rel) {
    throw new NotABundleError(
      `${fileName} is not a handover file. Use one of: ${PROJECT_FILES.filter((f) => f.kind !== 'generated')
        .map((f) => f.name)
        .join(', ')}, PROJECT_HANDOVER/${REPO_DIR}/<repo>/<${REPO_FILES.filter((f) => f.kind !== 'generated')
        .map((f) => f.name)
        .join('|')}>, or THREAD_HANDOVER/<name>.md.`,
    );
  }
  const file = path.join(root, ...rel.split('/'));
  const previous = await fs.readFile(file, 'utf8').catch(() => undefined);
  let backup: string | undefined;
  if (previous !== undefined && countToFill(previous) === 0) {
    backup = `${file}.${now.toISOString().replace(/[:.]/g, '-')}.bak`;
    await fs.writeFile(backup, previous, 'utf8');
  }
  const { text, counts } = redact(markdown);
  await fs.mkdir(path.dirname(file), { recursive: true });
  await fs.writeFile(file, text.endsWith('\n') ? text : `${text}\n`, 'utf8');
  const { toFill } = await refreshBundle(root, now);
  return { file, ...(backup ? { backup } : {}), redactions: counts, toFill };
}

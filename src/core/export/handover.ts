// Reads and fills in the HANDOVER.md of a bundle that `exportBundle` wrote.
// Both refuse folders that are not agent-handoff bundles, so an agent calling
// them over MCP cannot use them to read or write arbitrary files.

import fs from 'node:fs/promises';
import path from 'node:path';
import { redact } from '../redact.ts';

/** The parts of a bundle an agent reads to pick up a project. */
export interface HandoverContent {
  dir: string;
  startHere: string;
  handover: string;
  /** Whether HANDOVER.md still holds the blank template. */
  isTemplate: boolean;
}

/** Thrown when a folder is not an agent-handoff bundle. */
export class NotABundleError extends Error {}

const TEMPLATE_MARKER = '> Fill this in by asking an agent';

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
async function bundleDir(dir: string): Promise<string> {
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

/** Reads START_HERE.md and HANDOVER.md from a bundle. */
export async function readHandover(dir: string): Promise<HandoverContent> {
  const root = await bundleDir(dir);
  const read = (name: string) => fs.readFile(path.join(root, name), 'utf8').catch(() => '');
  const [startHere, handover] = await Promise.all([read('START_HERE.md'), read('HANDOVER.md')]);
  return { dir: root, startHere, handover, isTemplate: handover.includes(TEMPLATE_MARKER) };
}

/** Result of {@link writeHandover}. */
export interface HandoverWriteResult {
  file: string;
  /** Where the earlier HANDOVER.md was kept, unless it was the blank template. */
  backup?: string;
  redactions: Record<string, number>;
}

/**
 * Replaces a bundle's HANDOVER.md, redacting likely secrets. A filled-in
 * handover is kept as `HANDOVER.<time>.md` first, so nothing an agent wrote is lost.
 */
export async function writeHandover(dir: string, markdown: string, now = new Date()): Promise<HandoverWriteResult> {
  const root = await bundleDir(dir);
  const file = path.join(root, 'HANDOVER.md');
  const previous = await fs.readFile(file, 'utf8').catch(() => undefined);
  let backup: string | undefined;
  if (previous !== undefined && !previous.includes(TEMPLATE_MARKER)) {
    backup = path.join(root, `HANDOVER.${now.toISOString().replace(/[:.]/g, '-')}.md`);
    await fs.writeFile(backup, previous, 'utf8');
  }
  const { text, counts } = redact(markdown);
  await fs.writeFile(file, text.endsWith('\n') ? text : `${text}\n`, 'utf8');
  return { file, ...(backup ? { backup } : {}), redactions: counts };
}

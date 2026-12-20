// Brings handover files another agent wrote into a bundle: from a repository's
// .handover/ folder, a folder or zip of them, or one pasted text file with
// `=== FILE: <path> ===` blocks. Only the known file names are taken; anything
// else is refused and reported. MIGRATION_NOTES.md (the agent's notes on what
// it could not retrieve) is kept beside MIGRATION_VERIFICATION.md, which shows
// it. Text is redacted on the way in.

import fs from 'node:fs/promises';
import path from 'node:path';
import { unzipSync } from 'fflate';
import { redact } from '../redact.ts';
import { refreshBundle } from './bundle-index.ts';
import { countToFill, NOTES_FILE, PROJECT_DIR, PROJECT_FILES, REPO_DIR, REPO_FILES, THREAD_DIR } from './layout.ts';

/** One file found in the input. */
export interface IncomingFile {
  /** `PROJECT_HANDOVER/<name>.md`, `THREAD_HANDOVER/<slug>.md` or `MIGRATION_NOTES.md`. */
  rel: string;
  text: string;
}

/** What happened to each file. */
export interface HandoverImportResult {
  bundle: string;
  /** replaced: filled a TO FILL file; appended: added under an "Imported from" heading; created: a new file. */
  taken: Array<{ file: string; action: 'replaced' | 'appended' | 'created' }>;
  skipped: Array<{ file: string; reason: string }>;
  toFill: number;
}

const MAX_FILE = 2 * 1024 * 1024;
const MAX_FILES = 500;
const THREAD_NAME = /^[A-Za-z0-9][A-Za-z0-9._-]{0,150}\.md$/;
const REPO_NAME = /^[A-Za-z0-9][A-Za-z0-9._-]{0,79}$/;
const REPO_NAMES = new Set(REPO_FILES.map((f) => f.name));
/** START_HERE.md and THREAD_HANDOVERS.md are the tool's own indexes; they are rewritten, never imported. */
const PROJECT_NAMES = new Set(
  PROJECT_FILES.map((f) => f.name).filter((n) => n !== 'START_HERE.md' && n !== 'THREAD_HANDOVERS.md'),
);

/** `PROJECT_HANDOVER/X.md`, `THREAD_HANDOVER/x.md` or `MIGRATION_NOTES.md` from any path that ends with one, else undefined. */
export function knownName(raw: string): string | undefined {
  const parts = raw.replace(/\\/g, '/').split('/').filter(Boolean);
  if (parts.at(-1) === NOTES_FILE) return NOTES_FILE;
  // PROJECT_HANDOVER/REPOS/<repo>/<file>
  const [top, repos, repo, file] = parts.slice(-4);
  if (top === PROJECT_DIR && repos === REPO_DIR && repo && REPO_NAME.test(repo) && REPO_NAMES.has(file ?? '')) {
    return `${PROJECT_DIR}/${REPO_DIR}/${repo}/${file}`;
  }
  const [dir, name] = parts.slice(-2);
  if (!dir || !name) return undefined;
  if (dir === PROJECT_DIR && PROJECT_NAMES.has(name)) return `${PROJECT_DIR}/${name}`;
  if (dir === THREAD_DIR && THREAD_NAME.test(name)) return `${THREAD_DIR}/${name}`;
  return undefined;
}

/** Splits pasted text into files: `=== FILE: <path> ===` ... `=== END FILE ===`. */
export function parsePasted(text: string): Array<{ path: string; text: string }> {
  const out: Array<{ path: string; text: string }> = [];
  const pattern = /^=== FILE: (.+?) ===\r?\n([\s\S]*?)^=== END FILE ===/gm;
  for (const match of text.matchAll(pattern)) out.push({ path: match[1]!.trim(), text: match[2]! });
  return out;
}

/** Files agent-handoff writes itself; never taken from another agent. */
const OWN_FILES = new Set(['MIGRATION_VERIFICATION.md', 'manifest.json', 'FILL_INSTRUCTIONS.md']);

const isDir = async (p: string) => (await fs.stat(p).catch(() => undefined))?.isDirectory() ?? false;

async function readDir(dir: string): Promise<Array<{ path: string; text: string }>> {
  const roots = [dir, path.join(dir, '.handover')];
  const out: Array<{ path: string; text: string }> = [];
  for (const root of roots) {
    // The top level of a handover folder: MIGRATION_NOTES.md is taken; any other
    // file is listed (with no text) so the import reports it as skipped.
    const handoverRoot =
      path.basename(root) === '.handover' ||
      (await isDir(path.join(root, PROJECT_DIR))) ||
      (await isDir(path.join(root, THREAD_DIR)));
    if (handoverRoot) {
      for (const entry of (await fs.readdir(root, { withFileTypes: true }).catch(() => [])).sort((a, b) =>
        a.name.localeCompare(b.name),
      )) {
        if (!entry.isFile() || OWN_FILES.has(entry.name)) continue;
        const file = path.join(root, entry.name);
        const size = (await fs.stat(file)).size;
        out.push({
          path: entry.name,
          text: entry.name === NOTES_FILE && size <= MAX_FILE ? await fs.readFile(file, 'utf8') : '',
        });
      }
    }
    const repoSubs = (await fs.readdir(path.join(root, PROJECT_DIR, REPO_DIR), { withFileTypes: true }).catch(() => []))
      .filter((e) => e.isDirectory() && REPO_NAME.test(e.name))
      .map((e) => `${PROJECT_DIR}/${REPO_DIR}/${e.name}`)
      .sort();
    for (const sub of [PROJECT_DIR, ...repoSubs, THREAD_DIR]) {
      const folder = path.join(root, ...sub.split('/'));
      for (const name of (await fs.readdir(folder).catch(() => [] as string[])).sort()) {
        const file = path.join(folder, name);
        const stat = await fs.stat(file).catch(() => undefined);
        if (!stat?.isFile() || stat.size > MAX_FILE) continue;
        out.push({ path: `${sub}/${name}`, text: await fs.readFile(file, 'utf8') });
      }
    }
  }
  return out;
}

function readZip(data: Uint8Array): Array<{ path: string; text: string }> {
  let count = 0;
  const files = unzipSync(data, {
    filter: (info) => info.originalSize <= MAX_FILE && ++count <= MAX_FILES && knownName(info.name) !== undefined,
  });
  return Object.entries(files).map(([name, bytes]) => ({ path: name, text: new TextDecoder().decode(bytes) }));
}

/** Reads every candidate file from a folder, a zip or a pasted text file. */
export async function readIncoming(source: string): Promise<Array<{ path: string; text: string }>> {
  const stat = await fs.stat(source).catch(() => undefined);
  if (!stat) throw new Error(`Not found: ${source}`);
  if (stat.isDirectory()) return readDir(source);
  if (stat.size > 64 * 1024 * 1024) throw new Error(`${source} is too large.`);
  const data = await fs.readFile(source);
  if (data[0] === 0x50 && data[1] === 0x4b) return readZip(new Uint8Array(data));
  const text = data.toString('utf8');
  const pasted = parsePasted(text);
  if (pasted.length) return pasted;
  // A single file named like one of ours.
  return knownName(source) ? [{ path: source, text }] : [];
}

const demote = (text: string) => text.replace(/^(#{1,5}) /gm, '$1# ');

/** Merges incoming files into a bundle and refreshes its index. */
export async function importHandoverFiles(
  bundle: string,
  incoming: Array<{ path: string; text: string }>,
  sourceLabel: string,
  now = new Date(),
): Promise<HandoverImportResult> {
  const taken: HandoverImportResult['taken'] = [];
  const skipped: HandoverImportResult['skipped'] = [];
  const records: Array<{ file: string; source: string; action: string; at: string }> = [];
  const at = now.toISOString();

  for (const item of incoming.slice(0, MAX_FILES)) {
    const rel = knownName(item.path);
    if (!rel) {
      skipped.push({ file: item.path, reason: 'not a known handover file name' });
      continue;
    }
    if (!item.text.trim()) {
      skipped.push({ file: rel, reason: 'empty' });
      continue;
    }
    if (countToFill(item.text) > 0) {
      skipped.push({ file: rel, reason: 'still has TO FILL sections' });
      continue;
    }
    const text = redact(item.text.length > MAX_FILE ? item.text.slice(0, MAX_FILE) : item.text).text.trim();
    const target = path.join(bundle, ...rel.split('/'));
    const current = await fs.readFile(target, 'utf8').catch(() => undefined);
    let action: 'replaced' | 'appended' | 'created';
    let next: string;
    if (rel === NOTES_FILE) {
      // One section per source, so notes from several agents sit side by side.
      if (current?.includes(demote(demote(text)))) {
        skipped.push({ file: rel, reason: 'already in the bundle' });
        continue;
      }
      action = current === undefined ? 'created' : 'appended';
      next = `${current ? `${current.replace(/\s*$/, '')}\n\n` : ''}## From ${sourceLabel} (${at.slice(0, 10)})\n\n${demote(demote(text))}\n`;
    } else if (current === undefined) {
      action = 'created';
      next = `${text}\n\n_Imported from ${sourceLabel} on ${at.slice(0, 10)}._\n`;
    } else if (countToFill(current) > 0) {
      action = 'replaced';
      next = `${text}\n\n_Imported from ${sourceLabel} on ${at.slice(0, 10)}; it replaced the TO FILL template._\n`;
    } else {
      // Appended text is stored with its headings two levels down (one, before 2026-12-20).
      if ([text, demote(text), demote(demote(text))].some((t) => current.includes(t))) {
        skipped.push({ file: rel, reason: 'already in the bundle' });
        continue;
      }
      action = 'appended';
      next = `${current.replace(/\s*$/, '')}\n\n## Imported from ${sourceLabel} (${at.slice(0, 10)})\n\n${demote(demote(text))}\n`;
    }
    await fs.mkdir(path.dirname(target), { recursive: true });
    await fs.writeFile(target, next, 'utf8');
    taken.push({ file: rel, action });
    records.push({ file: rel, source: sourceLabel, action, at });
  }

  if (records.length) {
    const manifestFile = path.join(bundle, 'manifest.json');
    const manifest = JSON.parse(await fs.readFile(manifestFile, 'utf8')) as { imports?: unknown[] };
    manifest.imports = [...(manifest.imports ?? []), ...records];
    await fs.writeFile(manifestFile, `${JSON.stringify(manifest, null, 2)}\n`, 'utf8');
  }
  const { toFill } = await refreshBundle(bundle, now);
  return { bundle, taken, skipped, toFill };
}

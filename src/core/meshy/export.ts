// Saves a Meshy account's tasks as a catalog other agents (and another Meshy
// account) can use, before Meshy's links expire (3 days after an API task
// finishes):
//
//   catalog.json   machine-readable: each task's summary, its input (prompt,
//                  model and settings; data URIs left out), the files saved and
//                  the original links with their expiry
//   CATALOG.md     the same for people and chat agents
//   models/<task id>/model.<format>, thumbnail.<ext>   downloaded files
//
// The API key is never written. Only https downloads are made (http only to a
// local mock in tests), each capped in size.

import fs from 'node:fs/promises';
import path from 'node:path';
import {
  summarizeTask,
  type MeshyClient,
  type MeshyTask,
  type MeshyTaskSummary,
  type ListTasksOptions,
} from './client.ts';

/** Formats downloaded unless asked otherwise: what game engines and viewers open. */
export const DEFAULT_FORMATS = ['glb', 'fbx', 'usdz'];
/** Largest file downloaded. Meshy accepts models up to 100 MB as input; outputs are similar. */
const MAX_DOWNLOAD_BYTES = 300 * 1024 * 1024;
export const CATALOG_KIND = 'meshy-catalog';

/** One task in a catalog. */
export interface CatalogTask extends MeshyTaskSummary {
  /** The task's input, with data URIs replaced. Enough to run it again. */
  input: Record<string, unknown>;
  /** Saved files by format (`thumbnail` for the preview image), relative to the catalog folder. */
  files: Record<string, string>;
  /** Meshy's own links by format; they stop working at `expiresAt`. */
  links: Record<string, string>;
  /** Saved texture maps by kind (base_color, metallic, normal, roughness, ...), relative to the catalog folder. */
  textures?: Record<string, string>;
  /** Why files were not saved, when they were not. */
  notes: string[];
}

/** The catalog file. */
export interface MeshyCatalog {
  generator: 'agent-handoff';
  kind: typeof CATALOG_KIND;
  version: 1;
  exportedAt: string;
  linksOnly: boolean;
  tasks: CatalogTask[];
}

/** Options of {@link exportMeshyCatalog}. */
export interface MeshyExportOptions extends ListTasksOptions {
  outDir: string;
  /** Keep Meshy's links only, download nothing. */
  linksOnly?: boolean;
  /** Formats to download; `all` for every format a task has. */
  formats?: string[] | 'all';
  fetch?: typeof fetch;
  now?: Date;
  /** Keep the tasks of a catalog already in `outDir` (a resumed import adds to it). */
  merge?: boolean;
}

/** Result of {@link exportMeshyCatalog}. */
export interface MeshyExportResult {
  outDir: string;
  catalog: string;
  tasks: number;
  downloaded: number;
  bytes: number;
  /** Tasks whose files could not be saved, with the reason. */
  problems: Array<{ id: string; reason: string }>;
}

/** Thrown when the output folder already holds something. */
export class MeshyExportConflictError extends Error {}

function cleanInput(value: unknown): unknown {
  if (typeof value === 'string') return value.startsWith('data:') ? '[data URI left out]' : value;
  if (Array.isArray(value)) return value.map(cleanInput);
  if (value && typeof value === 'object') {
    return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, cleanInput(v)]));
  }
  return value;
}

function downloadable(url: string): boolean {
  try {
    const parsed = new URL(url);
    const local = ['localhost', '127.0.0.1', '[::1]'].includes(parsed.hostname);
    return parsed.protocol === 'https:' || (local && parsed.protocol === 'http:');
  } catch {
    return false;
  }
}

async function download(doFetch: typeof fetch, url: string, file: string): Promise<number> {
  if (!downloadable(url)) throw new Error('not an https link');
  // No Authorization header: Meshy's asset links are signed, and the key must not leave for another host.
  const response = await doFetch(url);
  if (!response.ok) throw new Error(`HTTP ${response.status}`);
  const length = Number(response.headers.get('content-length') ?? 0);
  if (length > MAX_DOWNLOAD_BYTES) throw new Error('file over 300 MB');
  const data = new Uint8Array(await response.arrayBuffer());
  if (data.byteLength > MAX_DOWNLOAD_BYTES) throw new Error('file over 300 MB');
  await fs.mkdir(path.dirname(file), { recursive: true });
  await fs.writeFile(file, data);
  return data.byteLength;
}

const extensionOf = (url: string, fallback: string) => {
  const ext = path.extname(new URL(url).pathname).slice(1).toLowerCase();
  return /^[a-z0-9]{1,5}$/.test(ext) ? ext : fallback;
};

function renderCatalog(catalog: MeshyCatalog): string {
  const lines = [
    '# Meshy catalog',
    '',
    `Exported ${catalog.exportedAt} by agent-handoff: ${catalog.tasks.length} task(s).`,
    catalog.linksOnly
      ? 'Links only: the files were not downloaded, and Meshy links stop working at the expiry shown.'
      : 'Files are in `models/<task id>/`. catalog.json holds every task’s full input, enough to run it again.',
    '',
  ];
  for (const task of catalog.tasks) {
    lines.push(`## ${task.prompt ? task.prompt.slice(0, 80) : task.id}`, '');
    lines.push(`- **Task:** \`${task.id}\` (${task.type ?? 'unknown type'}, ${task.status ?? 'unknown status'})`);
    if (task.model) lines.push(`- **Model:** ${task.model}`);
    if (task.createdAt) lines.push(`- **Created:** ${task.createdAt}`);
    if (task.credits !== undefined) lines.push(`- **Credits:** ${task.credits}`);
    const files = Object.entries(task.files);
    if (files.length) lines.push(`- **Files:** ${files.map(([f, p]) => `[${f}](${p})`).join(', ')}`);
    else if (Object.keys(task.links).length) {
      lines.push(
        `- **Links** (until ${task.expiresAt ?? 'unknown'}): ${Object.keys(task.links).join(', ')} in catalog.json`,
      );
    }
    for (const note of task.notes) lines.push(`- _${note}_`);
    if (task.error) lines.push(`- **Error:** ${task.error}`);
    lines.push('');
  }
  return lines.join('\n');
}

/** Lists the account's tasks (filtered) and writes a catalog, downloading files unless `linksOnly`. */
export async function exportMeshyCatalog(client: MeshyClient, options: MeshyExportOptions): Promise<MeshyExportResult> {
  const out = path.resolve(options.outDir);
  const entries = await fs.readdir(out).catch(() => []);
  if (entries.length) throw new MeshyExportConflictError(`${out} is not empty. Choose a new folder.`);
  const tasks: MeshyTask[] = await client.listTasks({
    ...(options.type ? { type: options.type } : {}),
    ...(options.since ? { since: options.since } : {}),
    ...(options.limit ? { limit: options.limit } : {}),
  });
  return saveMeshyTasks(tasks, options);
}

/** Texture map links of a task: `output.texture_urls` (v2) or top-level `texture_urls` (v1). */
function textureSets(task: MeshyTask): Array<Record<string, string>> {
  const raw = task.output?.texture_urls ?? (task as MeshyTask & { texture_urls?: unknown }).texture_urls;
  if (!Array.isArray(raw)) return [];
  return raw
    .slice(0, 4)
    .map((set) =>
      Object.fromEntries(
        Object.entries((set ?? {}) as Record<string, unknown>).filter(
          (e): e is [string, string] => typeof e[1] === 'string' && downloadable(e[1]),
        ),
      ),
    );
}

/** Writes a catalog of the given tasks into `options.outDir`, downloading their files unless `linksOnly`. */
export async function saveMeshyTasks(
  tasks: MeshyTask[],
  options: Omit<MeshyExportOptions, keyof ListTasksOptions>,
): Promise<MeshyExportResult> {
  const out = path.resolve(options.outDir);
  const now = options.now ?? new Date();
  const doFetch = options.fetch ?? fetch;
  const wanted = options.formats ?? DEFAULT_FORMATS;
  const result: MeshyExportResult = {
    outDir: out,
    catalog: path.join(out, 'catalog.json'),
    tasks: 0,
    downloaded: 0,
    bytes: 0,
    problems: [],
  };
  const catalog: MeshyCatalog = {
    generator: 'agent-handoff',
    kind: CATALOG_KIND,
    version: 1,
    exportedAt: now.toISOString(),
    linksOnly: options.linksOnly === true,
    tasks: [],
  };
  for (const task of tasks) {
    if (!/^[A-Za-z0-9_-]{1,128}$/.test(task.id)) continue;
    const links: Record<string, string> = { ...task.output?.model_urls };
    if (task.output?.thumbnail_url) links.thumbnail = task.output.thumbnail_url;
    const entry: CatalogTask = {
      ...summarizeTask(task),
      input: (cleanInput(task.input ?? {}) as Record<string, unknown>) ?? {},
      files: {},
      links,
      notes: [],
    };
    catalog.tasks.push(entry);
    if (options.linksOnly) continue;
    if (task.status !== 'SUCCEEDED') {
      entry.notes.push('No files: the task did not succeed.');
      continue;
    }
    if (typeof task.expires_at === 'number' && task.expires_at < now.getTime()) {
      entry.notes.push('No files: Meshy’s links had already expired.');
      result.problems.push({ id: task.id, reason: 'links expired' });
      continue;
    }
    const formats = Object.keys(task.output?.model_urls ?? {}).filter((f) => wanted === 'all' || wanted.includes(f));
    const jobs: Array<[string, string]> = formats.map((f) => [f, task.output!.model_urls![f]!]);
    if (task.output?.thumbnail_url) jobs.push(['thumbnail', task.output.thumbnail_url]);
    // Texture maps, so a model can be retextured from its own textures in another account.
    const sets = textureSets(task);
    sets.forEach((set, n) => {
      for (const [kind, url] of Object.entries(set)) {
        if (/^[a-z_]{1,30}$/.test(kind)) jobs.push([`texture:${kind}${n ? `-${n + 1}` : ''}`, url]);
      }
    });
    for (const [format, url] of jobs) {
      if (format.startsWith('texture:')) {
        const kind = format.slice('texture:'.length);
        const rel = `models/${task.id}/textures/${kind}.${extensionOf(url, 'png')}`;
        try {
          result.bytes += await download(doFetch, url, path.join(out, ...rel.split('/')));
          entry.textures = { ...entry.textures, [kind]: rel };
          result.downloaded++;
        } catch (error) {
          entry.notes.push(`Texture ${kind} not saved: ${(error as Error).message}.`);
        }
        continue;
      }
      if (!/^[a-z0-9_]{1,20}$/.test(format)) continue;
      const rel = `models/${task.id}/${format === 'thumbnail' ? `thumbnail.${extensionOf(url, 'png')}` : `model.${format}`}`;
      try {
        result.bytes += await download(doFetch, url, path.join(out, ...rel.split('/')));
        entry.files[format] = rel;
        result.downloaded++;
      } catch (error) {
        const reason = `${format}: ${(error as Error).message}`;
        entry.notes.push(`Not saved: ${reason}.`);
        result.problems.push({ id: task.id, reason });
      }
    }
  }
  if (options.merge) {
    const previous = await readMeshyCatalog(out);
    const ids = new Set(catalog.tasks.map((t) => t.id));
    catalog.tasks = [...(previous?.tasks.filter((t) => !ids.has(t.id)) ?? []), ...catalog.tasks];
  }
  result.tasks = catalog.tasks.length;
  await fs.mkdir(out, { recursive: true });
  await fs.writeFile(result.catalog, `${JSON.stringify(catalog, null, 2)}\n`, 'utf8');
  await fs.writeFile(path.join(out, 'CATALOG.md'), renderCatalog(catalog), 'utf8');
  return result;
}

/** Reads a catalog written by {@link exportMeshyCatalog}; undefined when the folder holds none. */
export async function readMeshyCatalog(dir: string): Promise<MeshyCatalog | undefined> {
  try {
    const parsed = JSON.parse(await fs.readFile(path.join(path.resolve(dir), 'catalog.json'), 'utf8')) as MeshyCatalog;
    return parsed.generator === 'agent-handoff' && parsed.kind === CATALOG_KIND ? parsed : undefined;
  } catch {
    return undefined;
  }
}

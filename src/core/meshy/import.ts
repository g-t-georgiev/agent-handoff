// Meshy → Meshy: turns a catalog from `meshy export` into a spec for another
// account. Meshy has no transfer between accounts (checked Dec 2026: no API
// endpoint, share links need the Community and a paid plan, Remix generates a
// new model), so a model either
//   - re-hosts: the saved GLB is sent to remesh with convert_format_only, which
//     keeps the mesh as it is and only re-processes it into the new account
//     (5 credits). With `textures`, retexture is used instead: the saved GLB
//     plus its own saved base color map as the style image, keeping the
//     original UVs (10 credits), for models whose textures must match closely.
//   - recreates: the saved prompt and settings run again (text-to-3d 20 to 35
//     credits), a new result that looks alike but is not the same model.
// Names, prompts and settings travel in the import map; history, likes and
// credits cannot move.

import fs from 'node:fs/promises';
import path from 'node:path';
import type { CatalogTask, MeshyCatalog } from './export.ts';
import type { MeshySpec, RunTask, SpecTask } from './run.ts';

export type ImportMode = 'rehost' | 'recreate';

/** A catalog task that cannot be brought over, and why. */
export interface ImportSkip {
  id: string;
  reason: string;
}

export interface ImportOptions {
  /** rehost only: retexture from the saved base color map instead of a plain re-host. */
  textures?: boolean;
  now?: number;
}

const str = (value: unknown) => (typeof value === 'string' && value ? value : undefined);
const nameOf = (task: CatalogTask) => str(task.input.name) ?? task.prompt?.slice(0, 60) ?? task.id;

function modelOf(task: CatalogTask, now: number): string | undefined {
  if (task.files.glb) return task.files.glb;
  const link = task.links.glb;
  const live = !task.expiresAt || Date.parse(task.expiresAt) > now;
  return link && live ? link : undefined;
}

function rehost(task: CatalogTask, options: ImportOptions, now: number): SpecTask | string {
  const model = modelOf(task, now);
  if (!model) return 'no GLB saved and no live link: export it again with its files';
  const name = nameOf(task);
  if (options.textures) {
    const base = task.textures?.base_color ?? Object.values(task.textures ?? {})[0];
    if (!base)
      return 'no texture map saved to retexture from: export it again with its files, or import without --textures';
    return {
      name,
      type: 'retexture',
      model,
      styleImage: base,
      options: {
        enable_original_uv: true,
        ...(task.textures?.metallic || task.textures?.roughness ? { enable_pbr: true } : {}),
      },
    };
  }
  const formats = task.formats.filter((f) => ['glb', 'fbx', 'obj', 'usdz', 'stl'].includes(f));
  return {
    name,
    type: 'remesh',
    model,
    options: { convert_format_only: true, target_formats: formats.length ? formats : ['glb'] },
  };
}

function recreate(task: CatalogTask, now: number): SpecTask | string {
  const input = task.input;
  const name = nameOf(task);
  const model = str(input.ai_model);
  if (task.type === 'text-to-3d') {
    const prompt = str(input.prompt);
    if (!prompt) return 'no prompt saved';
    const keep = [
      'ai_model',
      'topology',
      'target_polycount',
      'should_remesh',
      'symmetry_mode',
      'art_style',
      'pose_mode',
    ];
    const options = Object.fromEntries(keep.filter((k) => input[k] !== undefined).map((k) => [k, input[k]]));
    return {
      name,
      type: 'text-to-3d',
      prompt,
      ...(Object.keys(options).length ? { options } : {}),
      ...(str(input.texture_prompt) ? { refine: { texture_prompt: str(input.texture_prompt) } } : {}),
    };
  }
  if (task.type === 'image-to-3d') {
    const image = str(input.image_url);
    if (!image?.startsWith('https://')) return 'the source image is not a public link';
    return { name, type: 'image-to-3d', image, ...(model ? { options: { ai_model: model } } : {}) };
  }
  if (task.type === 'retexture') {
    const prompt = str(input.text_style_prompt);
    const base = rehost(task, {}, now);
    if (typeof base === 'string') return base;
    return prompt ? { name, type: 'retexture', model: base.model!, prompt } : base;
  }
  // Remesh, rigging and anything else start from a model: re-host it.
  return rehost(task, {}, now);
}

/** Builds the spec that brings a catalog's successful tasks into another account. */
export function catalogToSpec(
  catalog: MeshyCatalog,
  mode: ImportMode,
  options: ImportOptions = {},
): { spec: MeshySpec; sources: string[]; skipped: ImportSkip[] } {
  const now = options.now ?? Date.now();
  const tasks: SpecTask[] = [];
  const sources: string[] = [];
  const skipped: ImportSkip[] = [];
  for (const task of catalog.tasks) {
    if (task.status && task.status !== 'SUCCEEDED') {
      skipped.push({ id: task.id, reason: `the task ${task.status.toLowerCase()}` });
      continue;
    }
    const made = mode === 'rehost' ? rehost(task, options, now) : recreate(task, now);
    if (typeof made === 'string') skipped.push({ id: task.id, reason: made });
    else {
      tasks.push(made);
      sources.push(task.id);
    }
  }
  return { spec: { version: 1, tasks }, sources, skipped };
}

/** One source task in the import map. */
export interface ImportMapEntry {
  name: string;
  type: string;
  mode: ImportMode;
  /** Meshy's ids for it in the target account, in order. */
  newTaskIds: string[];
  status: string;
  prompt?: string;
  settings?: Record<string, unknown>;
  error?: string;
  updatedAt: string;
}

/** `import-map.json`: old ids to new ones, written after every task so an import can resume. */
export interface ImportMap {
  generator: 'agent-handoff';
  kind: 'meshy-import-map';
  version: 1;
  source: string;
  entries: Record<string, ImportMapEntry>;
}

export const IMPORT_MAP = 'import-map.json';

export async function readImportMap(outDir: string, source: string): Promise<ImportMap> {
  try {
    const parsed = JSON.parse(await fs.readFile(path.join(outDir, IMPORT_MAP), 'utf8')) as ImportMap;
    if (parsed.kind === 'meshy-import-map' && parsed.entries) return parsed;
  } catch {
    // A new import.
  }
  return { generator: 'agent-handoff', kind: 'meshy-import-map', version: 1, source, entries: {} };
}

export async function writeImportMap(outDir: string, map: ImportMap): Promise<void> {
  await fs.mkdir(outDir, { recursive: true });
  const file = path.join(outDir, IMPORT_MAP);
  await fs.writeFile(`${file}.tmp`, `${JSON.stringify(map, null, 2)}\n`, 'utf8');
  await fs.rename(`${file}.tmp`, file);
}

/** Records a run's progress for one source task. */
export function recordRun(
  map: ImportMap,
  sourceId: string,
  task: CatalogTask | undefined,
  spec: SpecTask,
  mode: ImportMode,
  run: RunTask,
): void {
  map.entries[sourceId] = {
    name: run.name,
    type: spec.type,
    mode,
    newTaskIds: [...run.taskIds],
    status: run.status,
    ...(task?.prompt ? { prompt: task.prompt } : {}),
    ...(task ? { settings: task.input } : {}),
    ...(run.error ? { error: run.error } : {}),
    updatedAt: new Date().toISOString(),
  };
}

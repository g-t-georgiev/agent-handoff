// Runs Meshy tasks from a spec file: Claude → Meshy (models an agent asked for,
// or a GLB Claude made) and Meshy → Meshy (a catalog re-made in another
// account). Credits are spent only with `apply`, only within `maxCredits`, and
// only when the balance covers the estimate.
//
// Spec (`meshy-requests.json`), paths relative to the spec file:
//
//   { "version": 1, "tasks": [
//     { "name": "drift car", "type": "text-to-3d", "prompt": "...", "texture": true,
//       "options": { "ai_model": "latest", "target_formats": ["glb"] },
//       "refine": { "enable_pbr": true, "texture_prompt": "..." } },
//     { "type": "image-to-3d", "image": "refs/car.png" | "https://...", "options": {...} },
//     { "type": "remesh",    "model": "models/car.glb" | "https://..." | { "taskId": "..." }, "options": { "target_polycount": 30000 } },
//     { "type": "retexture", "model": "models/car.glb", "prompt": "matte red paint", "options": {...} },
//     { "type": "rigging",   "model": "models/driver.glb", "options": { "height_meters": 1.8 } } ] }
//
// Endpoints, inputs and prices from docs.meshy.ai (API pages and pricing), read
// 2026-12-20. Estimates follow that price list; Meshy's own `consumed_credits`
// is reported after each task.

import fs from 'node:fs/promises';
import path from 'node:path';
import { MeshyError, type MeshyClient, type MeshyTask } from './client.ts';
import { saveMeshyTasks, type MeshyExportResult } from './export.ts';

export const SPEC_TYPES = ['text-to-3d', 'image-to-3d', 'remesh', 'retexture', 'rigging'] as const;
export type SpecType = (typeof SPEC_TYPES)[number];

const ROUTES: Record<SpecType, string> = {
  'text-to-3d': '/openapi/v2/text-to-3d',
  'image-to-3d': '/openapi/v1/image-to-3d',
  remesh: '/openapi/v1/remesh',
  retexture: '/openapi/v1/retexture',
  rigging: '/openapi/v1/rigging',
};

/** A model given to remesh, retexture or rigging: a local file, a URL or an existing task. */
export type ModelRef = string | { taskId: string };

/** One task in a spec. */
export interface SpecTask {
  name?: string;
  type: SpecType;
  prompt?: string;
  /** text-to-3d: add textures (a refine step after the preview). Default true. */
  texture?: boolean;
  image?: string;
  model?: ModelRef;
  /** retexture: an image to copy the look from (a local PNG/JPEG/WebP, a URL or a data URI). */
  styleImage?: string;
  /** Extra API fields, passed as they are. */
  options?: Record<string, unknown>;
  /** text-to-3d: extra fields for the refine step. */
  refine?: Record<string, unknown>;
}

/** A spec file. */
export interface MeshySpec {
  version: 1;
  tasks: SpecTask[];
}

/** Thrown for a spec that cannot run. */
export class MeshySpecError extends Error {}

/** Largest model sent inline (Meshy's data URI limit). */
const MAX_MODEL_BYTES = 100 * 1024 * 1024;
const MAX_IMAGE_BYTES = 20 * 1024 * 1024;
const MODEL_EXTENSIONS = ['.glb', '.gltf', '.obj', '.fbx', '.stl'];
const IMAGE_TYPES: Record<string, string> = {
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
};

const LITE_MODELS = ['meshy-6-lite', 'meshy-t2', 'meshy-t2.5'];

/** Credits Meshy's price list gives for one task. */
export function estimateCredits(task: SpecTask): number {
  const options = task.options ?? {};
  const refine = task.refine ?? {};
  switch (task.type) {
    case 'remesh':
    case 'rigging':
      return 5;
    case 'retexture':
      return options.texture_resolution === '8k' ? 15 : 10;
    case 'text-to-3d':
    case 'image-to-3d': {
      const model = typeof options.ai_model === 'string' ? options.ai_model : 'latest';
      const textured = task.type === 'text-to-3d' ? task.texture !== false : options.should_texture !== false;
      const eightK = (refine.texture_resolution ?? options.texture_resolution) === '8k';
      const [mesh, tex, tex8] = LITE_MODELS.includes(model)
        ? [5, 15, 20]
        : model === 'meshy-t3-preview'
          ? [10, 20, 25]
          : [20, 30, 35];
      let credits = !textured ? mesh : eightK ? tex8 : tex;
      if (task.type === 'image-to-3d' && ['2k', '4k'].includes(String(options.geometry_resolution))) credits += 5;
      if (task.type === 'image-to-3d' && options.add_low_poly === true) credits += 10;
      return credits;
    }
  }
}

/** Reads and checks a spec file. */
export async function readSpec(file: string): Promise<MeshySpec> {
  let parsed: unknown;
  try {
    parsed = JSON.parse(await fs.readFile(file, 'utf8'));
  } catch (error) {
    throw new MeshySpecError(`Cannot read ${file}: ${(error as Error).message}`);
  }
  const tasks = (parsed as { tasks?: unknown })?.tasks;
  if (!Array.isArray(tasks) || tasks.length === 0) throw new MeshySpecError('The spec has no "tasks".');
  if (tasks.length > 50) throw new MeshySpecError('At most 50 tasks per spec.');
  tasks.forEach((t: SpecTask, i) => {
    const where = `Task ${i + 1}${t?.name ? ` (${t.name})` : ''}`;
    if (!SPEC_TYPES.includes(t?.type))
      throw new MeshySpecError(`${where}: "type" must be one of ${SPEC_TYPES.join(', ')}.`);
    if (t.type === 'text-to-3d' && !t.prompt?.trim()) throw new MeshySpecError(`${where}: needs a "prompt".`);
    if (t.type === 'image-to-3d' && !t.image) throw new MeshySpecError(`${where}: needs an "image".`);
    if (['remesh', 'retexture', 'rigging'].includes(t.type) && !t.model)
      throw new MeshySpecError(`${where}: needs a "model".`);
    if (
      t.type === 'retexture' &&
      !t.prompt &&
      !t.styleImage &&
      !t.options?.image_style_url &&
      !t.options?.multiview_image_urls
    ) {
      throw new MeshySpecError(`${where}: needs a "prompt" (or options.image_style_url).`);
    }
    if (t.options !== undefined && (typeof t.options !== 'object' || Array.isArray(t.options))) {
      throw new MeshySpecError(`${where}: "options" must be an object.`);
    }
  });
  return { version: 1, tasks: tasks as SpecTask[] };
}

const isUrl = (value: string) => /^https?:\/\//i.test(value) || value.startsWith('data:');

async function inline(file: string, max: number, mime: string): Promise<string> {
  const stat = await fs.stat(file).catch(() => undefined);
  if (!stat?.isFile()) throw new MeshySpecError(`No such file: ${file}`);
  if (stat.size > max)
    throw new MeshySpecError(`${file} is over ${max / 1024 / 1024} MB, Meshy's limit for an uploaded file.`);
  return `data:${mime};base64,${(await fs.readFile(file)).toString('base64')}`;
}

/** An image as Meshy takes it: a URL as it is, a local file as a data URI. */
async function imageUrl(image: string, baseDir: string): Promise<string> {
  if (isUrl(image)) return image;
  const file = path.resolve(baseDir, image);
  const mime = IMAGE_TYPES[path.extname(file).toLowerCase()];
  if (!mime) throw new MeshySpecError(`Meshy takes PNG, JPEG or WebP images: ${image}`);
  return inline(file, MAX_IMAGE_BYTES, mime);
}

/** The model fields of a remesh, retexture or rigging body. */
async function modelFields(task: SpecTask, baseDir: string): Promise<Record<string, unknown>> {
  const model = task.model!;
  if (typeof model === 'object') {
    if (!/^[A-Za-z0-9_-]{1,128}$/.test(model.taskId)) throw new MeshySpecError(`Not a Meshy task id: ${model.taskId}`);
    return { input_task_id: model.taskId };
  }
  if (isUrl(model)) return { model_url: model };
  const file = path.resolve(baseDir, model);
  const ext = path.extname(file).toLowerCase();
  if (task.type === 'rigging' && ext !== '.glb') throw new MeshySpecError(`Rigging takes a .glb model: ${model}`);
  if (!MODEL_EXTENSIONS.includes(ext))
    throw new MeshySpecError(`Meshy takes ${MODEL_EXTENSIONS.join(', ')} models: ${model}`);
  return { model_url: await inline(file, MAX_MODEL_BYTES, 'application/octet-stream') };
}

/** Builds the first request body of a task. Local files become data URIs. */
export async function requestBody(task: SpecTask, baseDir: string): Promise<Record<string, unknown>> {
  const options = task.options ?? {};
  switch (task.type) {
    case 'text-to-3d':
      return { ...options, mode: 'preview', prompt: task.prompt };
    case 'image-to-3d':
      return { ...options, image_url: await imageUrl(task.image!, baseDir) };
    case 'retexture':
      return {
        ...options,
        ...(task.prompt ? { text_style_prompt: task.prompt } : {}),
        ...(task.styleImage ? { image_style_url: await imageUrl(task.styleImage, baseDir) } : {}),
        ...(await modelFields(task, baseDir)),
      };
    case 'remesh':
    case 'rigging':
      return { ...options, ...(await modelFields(task, baseDir)) };
  }
}

/** One planned task. */
export interface PlannedTask {
  name: string;
  type: SpecType;
  credits: number;
  input: string;
}

/** One finished (or failed) task. */
export interface RunTask extends PlannedTask {
  /** Meshy's task ids, in order (text-to-3d: preview, then refine). */
  taskIds: string[];
  status: string;
  creditsUsed?: number;
  error?: string;
}

/** Result of {@link runMeshySpec}. */
export interface MeshyRunResult {
  applied: boolean;
  tasks: PlannedTask[] | RunTask[];
  estimatedCredits: number;
  balance?: number;
  maxCredits?: number;
  /** The results' catalog and files, when applied. */
  saved?: MeshyExportResult;
}

/** Options of {@link runMeshySpec}. */
export interface MeshyRunOptions {
  /** Folder the spec's relative paths are resolved against. */
  baseDir: string;
  /** Create the tasks. Without it, only the plan and estimate are returned. */
  apply?: boolean;
  /** Required with `apply`: the most credits this run may spend. */
  maxCredits?: number;
  /** Where results are saved (catalog and files). Required with `apply`. */
  outDir?: string;
  linksOnly?: boolean;
  /** Seconds between status checks (default 5) and the longest wait per task (default 30 minutes). */
  pollSeconds?: number;
  timeoutSeconds?: number;
  sleep?: (ms: number) => Promise<void>;
  fetch?: typeof fetch;
  onProgress?: (message: string) => void;
  /** Called when a task is created and when it ends, so a caller can record it (resumable imports). */
  onTask?: (index: number, run: RunTask) => void | Promise<void>;
  /** Save results into an existing catalog in `outDir` instead of replacing it. */
  mergeResults?: boolean;
}

/** The route a task's status is read from. */
export const statusRoute = (type: SpecType) => (type === 'text-to-3d' ? '/openapi/v2/tasks' : ROUTES[type]);

const describeInput = (task: SpecTask) =>
  task.prompt
    ? task.prompt.slice(0, 80)
    : typeof task.model === 'object'
      ? `task ${task.model.taskId}`
      : (task.model ?? task.image ?? '');

/** Makes Meshy's answers alike: v1 tasks keep `model_urls` at the top, rigging keeps its files in `result`. */
export function normalizeTask(task: MeshyTask & Record<string, unknown>, type: string): MeshyTask {
  if (task.output?.model_urls) return { ...task, type: task.type ?? type };
  const urls: Record<string, string> = {};
  const top = task.model_urls;
  if (top && typeof top === 'object') {
    for (const [k, v] of Object.entries(top)) if (typeof v === 'string' && v) urls[k] = v;
  }
  const result = task.result;
  if (result && typeof result === 'object') {
    for (const [k, v] of Object.entries(result as Record<string, unknown>)) {
      const match = /_(glb|fbx|usdz|obj)_url$/.exec(k);
      if (match && typeof v === 'string' && !urls[match[1]!]) urls[match[1]!] = v;
    }
  }
  const thumbnail = typeof task.thumbnail_url === 'string' ? task.thumbnail_url : undefined;
  const textures = Array.isArray(task.texture_urls) ? (task.texture_urls as Array<Record<string, string>>) : undefined;
  return {
    ...task,
    type: task.type ?? type,
    output: {
      model_urls: urls,
      ...(thumbnail ? { thumbnail_url: thumbnail } : {}),
      ...(textures ? { texture_urls: textures } : {}),
    },
  };
}

export async function waitFor(
  client: MeshyClient,
  route: string,
  id: string,
  options: MeshyRunOptions,
): Promise<MeshyTask & Record<string, unknown>> {
  const sleep = options.sleep ?? ((ms: number) => new Promise((r) => setTimeout(r, ms)));
  const poll = (options.pollSeconds ?? 5) * 1000;
  const deadline = Date.now() + (options.timeoutSeconds ?? 1800) * 1000;
  for (let check = 0; ; check++) {
    const task = (await client.getTask(id, route)) as MeshyTask & Record<string, unknown>;
    if (['SUCCEEDED', 'FAILED', 'CANCELED'].includes(String(task.status))) return task;
    if (Date.now() > deadline)
      throw new MeshyError(`Task ${id} did not finish in time; check it later with "meshy tasks".`);
    options.onProgress?.(`${id}: ${task.status ?? 'waiting'} ${task.progress ?? 0}%`);
    // Quick first checks (1 s, 2 s, 4 s), then every `pollSeconds`.
    await sleep(Math.min(poll, 1000 * 2 ** check));
  }
}

/**
 * Plans a spec and, with `apply`, runs it: checks the cap and the balance,
 * creates each task, waits for it and saves the results as a catalog.
 */
export async function runMeshySpec(
  client: MeshyClient,
  spec: MeshySpec,
  options: MeshyRunOptions,
): Promise<MeshyRunResult> {
  // Build every body first, so a missing file stops the run before any credit is spent.
  const bodies = await Promise.all(spec.tasks.map((t) => requestBody(t, options.baseDir)));
  const planned: PlannedTask[] = spec.tasks.map((t, i) => ({
    name: t.name ?? `task ${i + 1}`,
    type: t.type,
    credits: estimateCredits(t),
    input: describeInput(t),
  }));
  const estimatedCredits = planned.reduce((n, t) => n + t.credits, 0);
  if (!options.apply) return { applied: false, tasks: planned, estimatedCredits };

  if (options.maxCredits === undefined || !Number.isFinite(options.maxCredits) || options.maxCredits < 0) {
    throw new MeshySpecError('Running spends credits: give --max-credits, the most this run may spend.');
  }
  if (estimatedCredits > options.maxCredits) {
    throw new MeshySpecError(
      `This run needs about ${estimatedCredits} credits, over --max-credits ${options.maxCredits}.`,
    );
  }
  if (!options.outDir) throw new MeshySpecError('Give --out, the folder for the results.');
  const balance = await client.balance();
  if (balance !== undefined && balance < estimatedCredits) {
    throw new MeshySpecError(`This run needs about ${estimatedCredits} credits; the account has ${balance}.`);
  }

  const finished: MeshyTask[] = [];
  const results: RunTask[] = [];
  let spent = 0;
  for (const [i, task] of spec.tasks.entries()) {
    const plan = planned[i]!;
    const run: RunTask = { ...plan, taskIds: [], status: 'NOT STARTED' };
    results.push(run);
    if (spent + plan.credits > options.maxCredits) {
      run.error = 'Skipped: the credit cap would be passed.';
      continue;
    }
    const route = ROUTES[task.type];
    try {
      const id = await client.createTask(route, bodies[i]!);
      run.taskIds.push(id);
      run.status = 'CREATED';
      await options.onTask?.(i, run);
      options.onProgress?.(`${plan.name}: created ${id}`);
      let done = await waitFor(client, task.type === 'text-to-3d' ? '/openapi/v2/tasks' : route, id, options);
      if (task.type === 'text-to-3d' && done.status === 'SUCCEEDED' && task.texture !== false) {
        const refineId = await client.createTask(route, { ...task.refine, mode: 'refine', preview_task_id: id });
        run.taskIds.push(refineId);
        await options.onTask?.(i, run);
        options.onProgress?.(`${plan.name}: texturing ${refineId}`);
        done = await waitFor(client, '/openapi/v2/tasks', refineId, options);
      }
      run.status = String(done.status ?? 'UNKNOWN');
      if (typeof done.consumed_credits === 'number') run.creditsUsed = done.consumed_credits;
      if (done.task_error?.message) run.error = done.task_error.message;
      finished.push(normalizeTask(done, task.type));
    } catch (error) {
      // A task that was created but not waited out may still finish: keep it resumable.
      run.status = run.taskIds.length && /did not finish in time/.test((error as Error).message) ? 'PENDING' : 'FAILED';
      run.error = (error as Error).message;
    }
    await options.onTask?.(i, run);
    spent += run.creditsUsed ?? plan.credits;
  }
  const saved = await saveMeshyTasks(finished, {
    outDir: options.outDir,
    ...(options.linksOnly ? { linksOnly: true } : {}),
    formats: 'all',
    ...(options.fetch ? { fetch: options.fetch } : {}),
    ...(options.mergeResults ? { merge: true } : {}),
  });
  return {
    applied: true,
    tasks: results,
    estimatedCredits,
    ...(balance !== undefined ? { balance } : {}),
    maxCredits: options.maxCredits,
    saved,
  };
}

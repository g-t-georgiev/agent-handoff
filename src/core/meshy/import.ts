// Meshy → Meshy: turns a catalog from `meshy export` into a spec for another
// account. Meshy has no transfer, so a model either
//   - re-hosts: the saved GLB goes through remesh (5 credits), the same shape
//     re-processed into the new account, or
//   - recreates: the saved prompt and settings run again (text-to-3d 20 to 35
//     credits), a new result that looks alike but is not the same model.
// History, likes, credits and exact copies cannot move.

import type { CatalogTask, MeshyCatalog } from './export.ts';
import type { MeshySpec, SpecTask } from './run.ts';

export type ImportMode = 'rehost' | 'recreate';

/** A catalog task that cannot be brought over, and why. */
export interface ImportSkip {
  id: string;
  reason: string;
}

const str = (value: unknown) => (typeof value === 'string' && value ? value : undefined);

function rehost(task: CatalogTask, now: number): SpecTask | string {
  const name = task.prompt?.slice(0, 40) ?? task.id;
  if (task.files.glb) return { name, type: 'remesh', model: task.files.glb };
  const link = task.links.glb;
  const live = !task.expiresAt || Date.parse(task.expiresAt) > now;
  if (link && live) return { name, type: 'remesh', model: link };
  return 'no GLB saved and no live link: export it again with its files';
}

function recreate(task: CatalogTask, now: number): SpecTask | string {
  const input = task.input;
  const name = task.prompt?.slice(0, 40) ?? task.id;
  const model = str(input.ai_model);
  if (task.type === 'text-to-3d') {
    const prompt = str(input.prompt);
    if (!prompt) return 'no prompt saved';
    return {
      name,
      type: 'text-to-3d',
      prompt,
      ...(model ? { options: { ai_model: model } } : {}),
      ...(str(input.texture_prompt) ? { refine: { texture_prompt: str(input.texture_prompt) } } : {}),
    };
  }
  if (task.type === 'image-to-3d') {
    const image = str(input.image_url);
    if (!image || !image.startsWith('https://')) return 'the source image is not a public link';
    return { name, type: 'image-to-3d', image, ...(model ? { options: { ai_model: model } } : {}) };
  }
  if (task.type === 'retexture') {
    const prompt = str(input.text_style_prompt);
    const base = rehost(task, now);
    if (typeof base === 'string') return base;
    return prompt ? { ...base, type: 'retexture', prompt } : base;
  }
  // Remesh, rigging and anything else start from a model: re-host it.
  return rehost(task, now);
}

/** Builds the spec that brings a catalog's successful tasks into another account. */
export function catalogToSpec(
  catalog: MeshyCatalog,
  mode: ImportMode,
  now = Date.now(),
): { spec: MeshySpec; skipped: ImportSkip[] } {
  const tasks: SpecTask[] = [];
  const skipped: ImportSkip[] = [];
  for (const task of catalog.tasks) {
    if (task.status && task.status !== 'SUCCEEDED') {
      skipped.push({ id: task.id, reason: `the task ${task.status.toLowerCase()}` });
      continue;
    }
    const made = mode === 'rehost' ? rehost(task, now) : recreate(task, now);
    if (typeof made === 'string') skipped.push({ id: task.id, reason: made });
    else tasks.push(made);
  }
  return { spec: { version: 1, tasks }, skipped };
}

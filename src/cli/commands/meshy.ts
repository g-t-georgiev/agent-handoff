// Meshy commands. The API key comes from MESHY_API_KEY at run time only:
// agent-handoff never stores it, prints it or writes it to a bundle or config.

import {
  createMeshyClient,
  MeshyError,
  summarizeTask,
  type MeshyClient,
  type MeshyTaskSummary,
} from '../../core/meshy/client.ts';
import {
  exportMeshyCatalog,
  MeshyExportConflictError,
  readMeshyCatalog,
  type MeshyExportResult,
} from '../../core/meshy/export.ts';
import { catalogToSpec, type ImportMode, type ImportSkip } from '../../core/meshy/import.ts';
import path from 'node:path';
import { MeshySpecError, readSpec, runMeshySpec, type MeshyRunResult, type MeshySpec } from '../../core/meshy/run.ts';
import { zipFolder } from '../../core/export/zip.ts';
import { UsageError } from './errors.ts';

/** Environment variable holding the Meshy API key. */
export const MESHY_KEY_ENV = 'MESHY_API_KEY';
/** Environment variable holding the key of the account `meshy import` brings models into. */
export const MESHY_TARGET_KEY_ENV = 'MESHY_TARGET_API_KEY';
/** Environment variable overriding Meshy's API root, for a local mock in tests. */
export const MESHY_BASE_ENV = 'MESHY_API_BASE';

/** Builds a client from the environment. Bad configuration is a usage error. */
export function meshyFromEnv(
  env: Record<string, string | undefined> = process.env,
  keyVariable = MESHY_KEY_ENV,
): MeshyClient {
  if (!env[keyVariable]?.trim())
    throw new UsageError(`Set ${keyVariable} to a Meshy API key (meshy.ai/developers/keys).`);
  try {
    return createMeshyClient({
      apiKey: env[keyVariable] ?? '',
      ...(env[MESHY_BASE_ENV] ? { baseUrl: env[MESHY_BASE_ENV] } : {}),
    });
  } catch (error) {
    throw error instanceof MeshyError ? new UsageError(error.message) : error;
  }
}

/** `meshy balance`: credits left on the account. Free. */
export async function meshyBalanceCommand(client = meshyFromEnv()): Promise<{ balance?: number }> {
  const balance = await client.balance();
  return balance === undefined ? {} : { balance };
}

/** Input of the `meshy tasks` command. */
export interface MeshyTasksInput {
  type?: string;
  /** ISO date or time: only tasks created since then. */
  since?: string;
  limit?: number;
}

/** Checks the shared task filters and turns them into client options. */
export function taskFilters(input: MeshyTasksInput): { type?: string; since?: Date; limit?: number } {
  let since: Date | undefined;
  if (input.since) {
    since = new Date(input.since);
    if (Number.isNaN(since.getTime())) throw new UsageError(`Not a date: ${input.since}`);
  }
  if (input.limit !== undefined && (!Number.isInteger(input.limit) || input.limit < 1)) {
    throw new UsageError('--limit must be a positive whole number.');
  }
  if (input.type && !/^[a-z0-9-]{1,40}$/.test(input.type)) throw new UsageError(`Not a Meshy task type: ${input.type}`);
  return {
    ...(input.type ? { type: input.type } : {}),
    ...(since ? { since } : {}),
    ...(input.limit ? { limit: input.limit } : {}),
  };
}

/** `meshy tasks`: the account's Meshy tasks, newest first. Free. */
export async function meshyTasksCommand(
  input: MeshyTasksInput = {},
  client = meshyFromEnv(),
): Promise<MeshyTaskSummary[]> {
  return (await client.listTasks(taskFilters(input))).map(summarizeTask);
}

/** Input of the `meshy export` command. */
export interface MeshyExportInput extends MeshyTasksInput {
  /** Output folder (default ./meshy-export); must be new or empty. */
  out?: string;
  /** Keep Meshy's links only; download nothing. */
  linksOnly?: boolean;
  /** Comma-separated formats to download, or `all`. Default: glb, fbx, usdz (and thumbnails). */
  formats?: string;
  /** Also write the catalog folder as `<folder>.zip`. */
  zip?: boolean;
}

/** Parses `--formats`. */
export function parseFormats(raw: string | undefined): string[] | 'all' | undefined {
  if (!raw) return undefined;
  if (raw.trim() === 'all') return 'all';
  const formats = raw
    .split(',')
    .map((f) => f.trim().toLowerCase())
    .filter(Boolean);
  if (!formats.length || formats.some((f) => !/^[a-z0-9]{1,8}$/.test(f)))
    throw new UsageError(`Not a list of formats: ${raw}`);
  return formats;
}

/** `meshy export`: save the account's tasks as a catalog, with their files unless --links-only. Free. */
export async function meshyExportCommand(
  input: MeshyExportInput = {},
  client = meshyFromEnv(),
  cwd = process.cwd(),
): Promise<MeshyExportResult & { zip?: string }> {
  const formats = parseFormats(input.formats);
  try {
    const result = await exportMeshyCatalog(client, {
      ...taskFilters(input),
      outDir: path.resolve(cwd, input.out ?? 'meshy-export'),
      linksOnly: input.linksOnly === true,
      ...(formats ? { formats } : {}),
    });
    return input.zip ? { ...result, zip: await zipFolder(result.outDir) } : result;
  } catch (error) {
    throw error instanceof MeshyExportConflictError ? new UsageError(error.message) : error;
  }
}

/** Input of `meshy run` and `meshy upload`. */
export interface MeshyRunInput {
  /** `meshy run`: the spec file. */
  spec?: string;
  /** `meshy upload`: a local model to bring into Meshy. */
  model?: string;
  /** `meshy upload`: remesh (default, 5 credits), retexture (10, needs prompt) or rigging (5, GLB only). */
  as?: string;
  /** `meshy upload --as retexture`: the texture description. */
  prompt?: string;
  apply?: boolean;
  maxCredits?: number;
  out?: string;
  linksOnly?: boolean;
}

/**
 * `meshy run <spec>` and `meshy upload <model>`: plan Meshy tasks and, with
 * --apply and --max-credits, run them and save the results. Spends credits.
 */
export async function meshyRunCommand(
  input: MeshyRunInput,
  client = meshyFromEnv(),
  cwd = process.cwd(),
  onProgress?: (message: string) => void,
): Promise<MeshyRunResult> {
  let spec: MeshySpec;
  let baseDir = cwd;
  try {
    if (input.spec) {
      const file = path.resolve(cwd, input.spec);
      spec = await readSpec(file);
      baseDir = path.dirname(file);
    } else if (input.model) {
      const as = input.as ?? 'remesh';
      if (!['remesh', 'retexture', 'rigging'].includes(as))
        throw new UsageError('--as must be remesh, retexture or rigging.');
      if (as === 'retexture' && !input.prompt)
        throw new UsageError('--as retexture needs --prompt, the texture description.');
      spec = {
        version: 1,
        tasks: [
          {
            name: path.basename(input.model),
            type: as as 'remesh' | 'retexture' | 'rigging',
            model: input.model,
            ...(input.prompt ? { prompt: input.prompt } : {}),
          },
        ],
      };
    } else {
      throw new UsageError('Give a spec file (meshy run <spec.json>) or a model (meshy upload <file.glb>).');
    }
    if (input.maxCredits !== undefined && (!Number.isInteger(input.maxCredits) || input.maxCredits < 0)) {
      throw new UsageError('--max-credits must be a whole number.');
    }
    return await runMeshySpec(client, spec, {
      baseDir,
      apply: input.apply === true,
      ...(input.maxCredits !== undefined ? { maxCredits: input.maxCredits } : {}),
      ...(input.out ? { outDir: path.resolve(cwd, input.out) } : {}),
      linksOnly: input.linksOnly === true,
      ...(onProgress ? { onProgress } : {}),
    });
  } catch (error) {
    if (error instanceof MeshySpecError) throw new UsageError(error.message);
    throw error;
  }
}

/** Input of `meshy import`. */
export interface MeshyImportInput {
  /** A catalog folder written by `meshy export` (or a bundle's meshy/). */
  catalog?: string;
  /** rehost (default): remesh each saved GLB, 5 credits. recreate: run each prompt again, 20 to 35 credits. */
  mode?: string;
  apply?: boolean;
  maxCredits?: number;
  out?: string;
  linksOnly?: boolean;
}

/**
 * `meshy import <catalog>`: bring an exported catalog's models into the account
 * whose key is in MESHY_TARGET_API_KEY. A preview unless --apply --max-credits.
 */
export async function meshyImportCommand(
  input: MeshyImportInput,
  client = meshyFromEnv(process.env, MESHY_TARGET_KEY_ENV),
  cwd = process.cwd(),
  onProgress?: (message: string) => void,
): Promise<MeshyRunResult & { mode: ImportMode; skipped: ImportSkip[] }> {
  if (!input.catalog) throw new UsageError('Give the catalog folder, for example: meshy import meshy-export');
  const mode = (input.mode ?? 'rehost') as ImportMode;
  if (mode !== 'rehost' && mode !== 'recreate') throw new UsageError('--mode must be rehost or recreate.');
  const dir = path.resolve(cwd, input.catalog);
  const catalog = await readMeshyCatalog(dir);
  if (!catalog) throw new UsageError(`${dir} holds no Meshy catalog (catalog.json from meshy export).`);
  const { spec, skipped } = catalogToSpec(catalog, mode);
  if (spec.tasks.length === 0) {
    return { applied: false, tasks: [], estimatedCredits: 0, mode, skipped };
  }
  try {
    const result = await runMeshySpec(client, spec, {
      baseDir: dir,
      apply: input.apply === true,
      ...(input.maxCredits !== undefined ? { maxCredits: input.maxCredits } : {}),
      ...(input.out ? { outDir: path.resolve(cwd, input.out) } : {}),
      linksOnly: input.linksOnly === true,
      ...(onProgress ? { onProgress } : {}),
    });
    return { ...result, mode, skipped };
  } catch (error) {
    if (error instanceof MeshySpecError) throw new UsageError(error.message);
    throw error;
  }
}

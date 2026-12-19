// Meshy commands. The API key comes from MESHY_API_KEY at run time only:
// agent-handoff never stores it, prints it or writes it to a bundle or config.

import {
  createMeshyClient,
  MeshyError,
  summarizeTask,
  type MeshyClient,
  type MeshyTaskSummary,
} from '../../core/meshy/client.ts';
import { exportMeshyCatalog, MeshyExportConflictError, type MeshyExportResult } from '../../core/meshy/export.ts';
import path from 'node:path';
import { UsageError } from './errors.ts';

/** Environment variable holding the Meshy API key. */
export const MESHY_KEY_ENV = 'MESHY_API_KEY';
/** Environment variable overriding Meshy's API root, for a local mock in tests. */
export const MESHY_BASE_ENV = 'MESHY_API_BASE';

/** Builds a client from the environment. Bad configuration is a usage error. */
export function meshyFromEnv(env: Record<string, string | undefined> = process.env): MeshyClient {
  try {
    return createMeshyClient({
      apiKey: env[MESHY_KEY_ENV] ?? '',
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
): Promise<MeshyExportResult> {
  const formats = parseFormats(input.formats);
  try {
    return await exportMeshyCatalog(client, {
      ...taskFilters(input),
      outDir: path.resolve(cwd, input.out ?? 'meshy-export'),
      linksOnly: input.linksOnly === true,
      ...(formats ? { formats } : {}),
    });
  } catch (error) {
    throw error instanceof MeshyExportConflictError ? new UsageError(error.message) : error;
  }
}

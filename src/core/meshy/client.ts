// A small client for Meshy's REST API (https://docs.meshy.ai, read 2026-12-20).
// Read-only calls only: balance and tasks, which cost no credits.
//
//   Authorization: Bearer msy_...        (a Pro plan or higher; Free accounts get 402)
//   GET /openapi/v2/balance               { balance }
//   GET /openapi/v2/tasks?type=&page_num=&page_size=&sort_by=   { data: Task[], has_more }
//   GET /openapi/v2/tasks/{id}
//
// Rate limit: 20 requests/s on paid plans; 429 carries Retry-After. Task times
// are Unix milliseconds. The key is only ever sent in the Authorization header:
// it is never logged, stored or put in an error message.

/** Meshy's API root. `MESHY_API_BASE` overrides it (tests use a local mock). */
export const MESHY_API_BASE = 'https://api.meshy.ai';

/** Statuses a Meshy task can have. */
export type MeshyStatus = 'PENDING' | 'IN_PROGRESS' | 'SUCCEEDED' | 'FAILED' | 'CANCELED';

/** A Meshy task as the API returns it. Every field may be missing; the client never assumes. */
export interface MeshyTask {
  id: string;
  type?: string;
  /** One of {@link MeshyStatus}; kept a string so a new status from Meshy does not break reading. */
  status?: string;
  progress?: number;
  created_at?: number;
  started_at?: number;
  finished_at?: number;
  expires_at?: number | null;
  consumed_credits?: number | null;
  preceding_tasks?: unknown;
  task_error?: { type?: string; code?: string; message?: string } | null;
  input?: Record<string, unknown> | null;
  output?: {
    model_urls?: Record<string, string>;
    thumbnail_url?: string;
    texture_urls?: Array<Record<string, string>>;
    face_count?: number;
    [key: string]: unknown;
  } | null;
}

/** Thrown for a refused or failed Meshy call, with a message fit to show the user. */
export class MeshyError extends Error {
  constructor(
    message: string,
    readonly status?: number,
    readonly code?: string,
  ) {
    super(message);
  }
}

/** Options of {@link createMeshyClient}. */
export interface MeshyClientOptions {
  apiKey: string;
  baseUrl?: string;
  fetch?: typeof fetch;
  /** Waits between retries; replaced in tests. */
  sleep?: (ms: number) => Promise<void>;
  /** Retries after a 429. */
  maxRetries?: number;
}

/** Options of {@link MeshyClient.listTasks}. */
export interface ListTasksOptions {
  /** A task type such as `text-to-3d`, `image-to-3d`, `remesh`, `rig`. */
  type?: string;
  /** Only tasks created at or after this time. */
  since?: Date;
  /** Stop after this many tasks. */
  limit?: number;
}

/**
 * Routes that create a task (POST) and read one (GET `<route>/<id>`), per
 * docs.meshy.ai, Dec 2026. Image to 3D, remesh, retexture and rigging are v1
 * routes, which Meshy says stop on 2027-03-15; move them to v2 before then.
 */
export const CREATE_ROUTES: readonly string[] = [
  '/openapi/v2/text-to-3d',
  '/openapi/v1/image-to-3d',
  '/openapi/v1/remesh',
  '/openapi/v1/retexture',
  '/openapi/v1/rigging',
];

/** Meshy API calls. Only `createTask` spends credits. */
export interface MeshyClient {
  balance(): Promise<number | undefined>;
  /** Reads a task, through `route` (one of {@link CREATE_ROUTES}) or the unified `/openapi/v2/tasks`. */
  getTask(id: string, route?: string): Promise<MeshyTask>;
  listTasks(options?: ListTasksOptions): Promise<MeshyTask[]>;
  /** POSTs to one of {@link CREATE_ROUTES} and returns the new task's id. Spends credits. */
  createTask(route: string, body: Record<string, unknown>): Promise<string>;
}

const PAGE_SIZE = 100;
/** The API accepts page numbers up to 255. */
const MAX_PAGE = 255;

const KNOWN_ERRORS: Record<number, string> = {
  401: 'Meshy refused the API key. Check MESHY_API_KEY (keys start with msy_).',
  402: 'The Meshy API needs a Pro plan or higher on this account.',
  403: 'Meshy refused the request. The key may be limited to other IP addresses or lack a permission.',
};

/** Checks the API root: https only, except a local mock. */
export function checkBaseUrl(raw: string): string {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw new MeshyError(`Not a valid Meshy API URL: ${raw}`);
  }
  const local = ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname);
  if (url.protocol !== 'https:' && !(local && url.protocol === 'http:')) {
    throw new MeshyError('The Meshy API URL must use https.');
  }
  return url.origin;
}

/** Creates a client. Nothing is sent until a method is called. */
export function createMeshyClient(options: MeshyClientOptions): MeshyClient {
  if (!options.apiKey?.trim()) {
    throw new MeshyError('Set MESHY_API_KEY to your Meshy API key (meshy.ai/developers/keys).');
  }
  const base = checkBaseUrl(options.baseUrl ?? MESHY_API_BASE);
  const doFetch = options.fetch ?? fetch;
  const sleep = options.sleep ?? ((ms: number) => new Promise((r) => setTimeout(r, ms)));
  const maxRetries = options.maxRetries ?? 3;

  async function get<T>(pathAndQuery: string, body?: unknown): Promise<T> {
    for (let attempt = 0; ; attempt++) {
      let response: Response;
      try {
        response = await doFetch(`${base}${pathAndQuery}`, {
          headers: {
            authorization: `Bearer ${options.apiKey.trim()}`,
            accept: 'application/json',
            ...(body === undefined ? {} : { 'content-type': 'application/json' }),
          },
          // A 429 means the request was refused, so retrying a create cannot make two tasks.
          ...(body === undefined ? {} : { method: 'POST', body: JSON.stringify(body) }),
        });
      } catch (error) {
        throw new MeshyError(`Could not reach Meshy: ${(error as Error).message}`);
      }
      if (response.status === 429 && attempt < maxRetries) {
        const seconds = Number(response.headers.get('retry-after'));
        await sleep((Number.isFinite(seconds) && seconds > 0 ? Math.min(seconds, 60) : 5) * 1000);
        continue;
      }
      let answer: unknown;
      try {
        answer = await response.json();
      } catch {
        answer = undefined;
      }
      if (!response.ok) {
        const code = (answer as { code?: string } | undefined)?.code;
        const detail = (answer as { message?: string } | undefined)?.message;
        const message =
          KNOWN_ERRORS[response.status] ??
          (response.status === 429
            ? 'Meshy is rate limiting these requests. Try again in a minute.'
            : `Meshy answered ${response.status}${detail ? `: ${detail}` : ''}`);
        throw new MeshyError(message, response.status, code);
      }
      return answer as T;
    }
  }

  return {
    async balance() {
      const body = await get<{ balance?: unknown }>('/openapi/v2/balance');
      return typeof body?.balance === 'number' ? body.balance : undefined;
    },

    async getTask(id, route) {
      if (!/^[A-Za-z0-9_-]{1,128}$/.test(id)) throw new MeshyError(`Not a Meshy task id: ${id}`);
      if (route !== undefined && route !== '/openapi/v2/tasks' && !CREATE_ROUTES.includes(route))
        throw new MeshyError(`Not a Meshy task route: ${route}`);
      const task = await get<MeshyTask>(`${route ?? '/openapi/v2/tasks'}/${id}`);
      return { ...task, id: typeof task?.id === 'string' ? task.id : id };
    },

    async createTask(route, body) {
      if (!CREATE_ROUTES.includes(route)) throw new MeshyError(`Not a Meshy task route: ${route}`);
      const answer = await get<{ result?: unknown; id?: unknown }>(route, body);
      const id = typeof answer?.result === 'string' ? answer.result : answer?.id;
      if (typeof id !== 'string' || !/^[A-Za-z0-9_-]{1,128}$/.test(id)) {
        throw new MeshyError('Meshy accepted the request but returned no task id.');
      }
      return id;
    },

    async listTasks({ type, since, limit } = {}) {
      const tasks: MeshyTask[] = [];
      const sinceMs = since?.getTime();
      for (let page = 1; page <= MAX_PAGE; page++) {
        const query = new URLSearchParams({
          page_num: String(page),
          page_size: String(PAGE_SIZE),
          sort_by: '-created_at',
        });
        if (type) query.set('type', type);
        const body = await get<{ data?: MeshyTask[]; has_more?: boolean } | MeshyTask[]>(`/openapi/v2/tasks?${query}`);
        // Older endpoints answered with a bare array.
        const data = Array.isArray(body) ? body : (body?.data ?? []);
        for (const task of data) {
          if (!task || typeof task.id !== 'string') continue;
          // Newest first, so the first task older than `since` ends the listing.
          if (sinceMs !== undefined && typeof task.created_at === 'number' && task.created_at < sinceMs) return tasks;
          tasks.push(task);
          if (limit !== undefined && tasks.length >= limit) return tasks;
        }
        const more = Array.isArray(body) ? data.length === PAGE_SIZE : Boolean(body?.has_more);
        if (!more || data.length === 0) break;
      }
      return tasks;
    },
  };
}

/** A task reduced to what people and agents need, with ISO times. */
export interface MeshyTaskSummary {
  id: string;
  type?: string;
  status?: string;
  /** The text prompt, when the task had one. */
  prompt?: string;
  model?: string;
  createdAt?: string;
  finishedAt?: string;
  /** When the download links stop working; absent when they do not expire. */
  expiresAt?: string;
  credits?: number;
  formats: string[];
  thumbnailUrl?: string;
  error?: string;
}

const iso = (ms: unknown) => (typeof ms === 'number' && Number.isFinite(ms) ? new Date(ms).toISOString() : undefined);
const str = (value: unknown) => (typeof value === 'string' && value ? value : undefined);

/** Summarises a task for listings. */
export function summarizeTask(task: MeshyTask): MeshyTaskSummary {
  const input = task.input ?? {};
  const prompt = str(input.prompt) ?? str(input.texture_prompt);
  const model = str(input.ai_model) ?? str(input.texture_model);
  return {
    id: task.id,
    ...(task.type ? { type: task.type } : {}),
    ...(task.status ? { status: task.status } : {}),
    ...(prompt ? { prompt } : {}),
    ...(model ? { model } : {}),
    ...(iso(task.created_at) ? { createdAt: iso(task.created_at) } : {}),
    ...(iso(task.finished_at) ? { finishedAt: iso(task.finished_at) } : {}),
    ...(iso(task.expires_at) ? { expiresAt: iso(task.expires_at) } : {}),
    ...(typeof task.consumed_credits === 'number' ? { credits: task.consumed_credits } : {}),
    formats: Object.keys(task.output?.model_urls ?? {}).sort(),
    ...(str(task.output?.thumbnail_url) ? { thumbnailUrl: str(task.output?.thumbnail_url) } : {}),
    ...(task.task_error?.message ? { error: task.task_error.message } : {}),
  };
}

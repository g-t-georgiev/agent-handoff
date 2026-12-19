// A local stand-in for Meshy's REST API, so tests never call the real one or spend credits.

import http from 'node:http';
import type { AddressInfo } from 'node:net';
import type { MeshyTask } from '../src/core/meshy/client.ts';

/** The only key the mock accepts. */
export const MOCK_KEY = 'msy_mock_key';

const day = 24 * 60 * 60 * 1000;
const t0 = Date.UTC(2026, 11, 18, 12);

/** `count` synthetic tasks, newest first, one hour apart. */
export function mockTasks(count: number, assets = 'https://assets.example'): MeshyTask[] {
  return Array.from({ length: count }, (_, i) => ({
    id: `task-${String(i).padStart(3, '0')}`,
    type: i % 2 ? 'image-to-3d' : 'text-to-3d',
    status: 'SUCCEEDED',
    progress: 100,
    created_at: t0 - i * 60 * 60 * 1000,
    finished_at: t0 - i * 60 * 60 * 1000 + 60_000,
    expires_at: t0 + 3 * day,
    consumed_credits: 30,
    input:
      i % 2
        ? { image_url: 'https://example.com/car.png', ai_model: 'meshy-7.5' }
        : { prompt: `race car ${i}`, ai_model: 'latest' },
    output: {
      model_urls: {
        glb: `${assets}/task-${i}.glb`,
        fbx: `${assets}/task-${i}.fbx`,
        obj: `${assets}/task-${i}.obj`,
      },
      thumbnail_url: `${assets}/task-${i}.png`,
      texture_urls: [{ base_color: `${assets}/task-${i}-base_color.png`, normal: `${assets}/task-${i}-normal.png` }],
    },
  }));
}

/** Options of {@link startMeshyMock}. */
export interface MockOptions {
  tasks?: MeshyTask[];
  balance?: number;
  /** Answer 429 to this many requests first. */
  rateLimitFirst?: number;
}

/** Starts the mock on a free localhost port. Records each request's path and auth header. */
export async function startMeshyMock(options: MockOptions = {}) {
  // Built once the port is known, so the default tasks link to this server's /assets/.
  let tasks: MeshyTask[] = options.tasks ?? [];
  let limited = options.rateLimitFirst ?? 0;
  const requests: Array<{ path: string; auth?: string; body?: Record<string, unknown> }> = [];
  /** Tasks created through POST: each answers IN_PROGRESS once, then SUCCEEDED. */
  const created = new Map<string, { route: string; body: Record<string, unknown>; polls: number }>();
  let port = 0;
  const server = http.createServer(async (req, res) => {
    let body: Record<string, unknown> | undefined;
    if (req.method === 'POST') {
      const chunks: Buffer[] = [];
      for await (const chunk of req) chunks.push(chunk as Buffer);
      body = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}') as Record<string, unknown>;
    }
    const url = new URL(req.url ?? '/', 'http://localhost');
    if (url.pathname.startsWith('/assets/')) {
      // Asset links are signed URLs on Meshy's CDN: no key is sent, and none is needed.
      requests.push({ path: url.pathname, ...(req.headers.authorization ? { auth: req.headers.authorization } : {}) });
      res.writeHead(200, { 'content-type': 'application/octet-stream' });
      res.end(`fake ${url.pathname.slice(8)}`);
      return;
    }
    requests.push({
      path: `${url.pathname}${url.search}`,
      ...(req.headers.authorization ? { auth: req.headers.authorization } : {}),
      ...(body ? { body } : {}),
    });
    const send = (status: number, body: unknown, headers: Record<string, string> = {}) => {
      res.writeHead(status, { 'content-type': 'application/json', ...headers });
      res.end(JSON.stringify(body));
    };
    if (req.headers.authorization !== `Bearer ${MOCK_KEY}`) return send(401, { message: 'Invalid API key' });
    if (limited > 0) {
      limited--;
      return send(429, { code: 'rate_limit_exceeded' }, { 'retry-after': '1' });
    }
    if (url.pathname === '/openapi/v2/balance') return send(200, { balance: options.balance ?? 1234 });
    const createRoute = /^\/openapi\/(v2\/text-to-3d|v1\/(image-to-3d|remesh|retexture|rigging))$/.exec(url.pathname);
    if (req.method === 'POST' && createRoute) {
      const id = `new-${created.size + 1}`;
      created.set(id, { route: createRoute[1]!, body: body ?? {}, polls: 0 });
      return send(202, { result: id });
    }
    const readCreated = /^\/openapi\/(?:v2\/tasks|v1\/(?:image-to-3d|remesh|retexture|rigging))\/(new-\d+)$/.exec(
      url.pathname,
    );
    if (readCreated && created.has(readCreated[1]!)) {
      const id = readCreated[1]!;
      const task = created.get(id)!;
      task.polls++;
      if (task.polls === 1) return send(200, { id, status: 'IN_PROGRESS', progress: 40 });
      const assets = `http://127.0.0.1:${port}/assets`;
      const type = task.route.split('/').at(-1);
      const finished = {
        id,
        type,
        status: 'SUCCEEDED',
        progress: 100,
        consumed_credits: type === 'retexture' ? 10 : 5,
      };
      if (type === 'rigging')
        return send(200, { ...finished, result: { rigged_character_glb_url: `${assets}/${id}-rigged.glb` } });
      if (task.route.startsWith('v1/')) {
        return send(200, {
          ...finished,
          model_urls: { glb: `${assets}/${id}.glb` },
          thumbnail_url: `${assets}/${id}.png`,
        });
      }
      return send(200, {
        ...finished,
        consumed_credits: task.body.mode === 'refine' ? 10 : 20,
        output: { model_urls: { glb: `${assets}/${id}.glb` } },
      });
    }
    if (url.pathname === '/openapi/v2/tasks') {
      const type = url.searchParams.get('type');
      const page = Math.max(1, Number(url.searchParams.get('page_num') ?? 1));
      const size = Math.min(100, Number(url.searchParams.get('page_size') ?? 10));
      const matching = tasks.filter((t) => !type || t.type === type);
      const data = matching.slice((page - 1) * size, page * size);
      return send(200, { data, has_more: page * size < matching.length });
    }
    const one = /^\/openapi\/v2\/tasks\/([^/]+)$/.exec(url.pathname);
    if (one) {
      const task = tasks.find((t) => t.id === one[1]);
      return task ? send(200, task) : send(404, { message: 'Task not found' });
    }
    send(404, { message: 'No such route' });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  port = (server.address() as AddressInfo).port;
  if (!options.tasks) {
    tasks = mockTasks(3, `http://127.0.0.1:${port}/assets`).map((t) => ({ ...t, expires_at: Date.now() + 3 * day }));
  }
  return {
    url: `http://127.0.0.1:${port}`,
    requests,
    created,
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  };
}

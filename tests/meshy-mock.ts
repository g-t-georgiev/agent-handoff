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
  const requests: Array<{ path: string; auth?: string }> = [];
  const server = http.createServer((req, res) => {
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
  const { port } = server.address() as AddressInfo;
  if (!options.tasks) {
    tasks = mockTasks(3, `http://127.0.0.1:${port}/assets`).map((t) => ({ ...t, expires_at: Date.now() + 3 * day }));
  }
  return {
    url: `http://127.0.0.1:${port}`,
    requests,
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  };
}

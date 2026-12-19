import path from 'node:path';
import { describe, expect, it } from 'vite-plus/test';
import { resolveEnvironment } from '../core/env.ts';
import { createApiHandler } from './handler.ts';

const api = createApiHandler(resolveEnvironment({ homeDir: path.resolve('tests/fixtures/home') }));
const get = (p: string, host = 'localhost:4317') => api(new Request(`http://${host}${p}`));

describe('API handler', () => {
  it('lists projects grouped by folder', async () => {
    const res = await get('/api/projects');
    expect(res?.status).toBe(200);
    const projects = (await res!.json()) as Array<{ name: string; sessions: unknown[] }>;
    expect(projects.map((p) => [p.name, p.sessions.length])).toEqual([
      ['racing-game', 4],
      ['telemetry', 3],
    ]);
  });

  it('answers 404 for an unknown session and 400 for a bad export', async () => {
    expect((await get('/api/sessions/claude-code:missing'))?.status).toBe(404);
    const res = await api(new Request('http://localhost/api/export', { method: 'POST', body: '{}' }));
    expect(res?.status).toBe(400);
  });

  it('rejects requests addressed to another host', async () => {
    expect((await get('/api/projects', 'evil.example'))?.status).toBe(403);
  });

  it('leaves non-API paths to the caller', async () => {
    expect(await get('/index.html')).toBeUndefined();
  });
});

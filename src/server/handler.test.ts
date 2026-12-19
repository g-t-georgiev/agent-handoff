import fs from 'node:fs/promises';
import os from 'node:os';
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

describe('MCP connection routes', () => {
  it('reports status, previews and applies an uninstall, and removes by name', async () => {
    const home = await fs.mkdtemp(path.join(os.tmpdir(), 'agent-handoff-api-'));
    try {
      const file = path.join(home, '.cursor', 'mcp.json');
      await fs.mkdir(path.dirname(file));
      await fs.writeFile(
        file,
        JSON.stringify({ mcpServers: { 'agent-handoff': { command: 'bun' }, meshy: { url: 'https://m' } } }),
      );
      const local = createApiHandler(resolveEnvironment({ homeDir: home, platform: 'linux' }));
      const post = (route: string, body: unknown) =>
        local(new Request(`http://localhost/api/${route}`, { method: 'POST', body: JSON.stringify(body) }));

      const status = await local(new Request('http://localhost/api/mcp/status'));
      expect(await status!.json()).toMatchObject([{ agent: 'cursor', state: 'stale' }]);

      const dry = await post('mcp/uninstall', { agents: ['cursor'] });
      expect(await dry!.json()).toMatchObject({ applied: false, changes: [{ status: 'remove' }] });
      expect(JSON.parse(await fs.readFile(file, 'utf8')).mcpServers['agent-handoff']).toBeDefined();

      expect((await post('mcp/uninstall', { apply: true }))!.status).toBe(200);
      expect((await post('mcp/remove', { name: 'meshy', apply: true }))!.status).toBe(200);
      expect(JSON.parse(await fs.readFile(file, 'utf8'))).toEqual({ mcpServers: {} });
      expect((await post('mcp/remove', { name: 'bad name' }))!.status).toBe(400);
    } finally {
      await fs.rm(home, { recursive: true, force: true });
    }
  });
});

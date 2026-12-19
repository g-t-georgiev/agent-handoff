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

describe('cross-site requests', () => {
  it('refuses requests a web page on another site could send', async () => {
    const post = (headers: Record<string, string>) =>
      api(new Request('http://127.0.0.1:4317/api/mcp/install', { method: 'POST', body: '{"apply":true}', headers }));
    expect((await post({ origin: 'https://evil.example' }))?.status).toBe(403);
    expect((await post({ 'sec-fetch-site': 'cross-site' }))?.status).toBe(403);
    expect((await post({ origin: 'null' }))?.status).toBe(403);
    expect((await get('/api/projects', 'localhost:5173'))?.status).toBe(200);
    const fromApp = await api(
      new Request('http://127.0.0.1:4317/api/projects', { headers: { origin: 'http://localhost:5173' } }),
    );
    expect(fromApp?.status).toBe(200);
  });
});

describe('claude.ai import and links', () => {
  it('imports an uploaded export, then links and unlinks a project', async () => {
    const { PROJECT_UUID, sampleZip, writeClaudeCodeSession } = await import('../../tests/claude-ai-export.ts');
    const home = await fs.mkdtemp(path.join(os.tmpdir(), 'agent-handoff-api-import-'));
    try {
      const local = createApiHandler(resolveEnvironment({ homeDir: home, platform: 'linux' }));
      const form = new FormData();
      form.append('file', new File([new Uint8Array(sampleZip())], 'data.zip', { type: 'application/zip' }));
      const imported = await local(new Request('http://localhost/api/import', { method: 'POST', body: form }));
      expect(imported?.status).toBe(200);
      expect(await imported!.json()).toMatchObject({ conversations: 2, projects: 1 });

      const empty = await local(new Request('http://localhost/api/import', { method: 'POST', body: new FormData() }));
      expect(empty?.status).toBe(400);

      const folder = path.join(home, 'game');
      await fs.mkdir(folder);
      await writeClaudeCodeSession(home, folder);
      const key = `claude-ai:${PROJECT_UUID}`;
      const post = (route: string, body: unknown) =>
        local(new Request(`http://localhost/api/${route}`, { method: 'POST', body: JSON.stringify(body) }));
      expect((await post('link', { key, folder }))?.status).toBe(200);
      expect((await post('link', { key: 'claude-ai:missing', folder }))?.status).toBe(404);
      const projects = (await (await local(new Request('http://localhost/api/projects')))!.json()) as Array<{
        linked?: unknown[];
      }>;
      expect(projects.filter((p) => p.linked)).toHaveLength(1);
      expect((await post('unlink', { key }))?.status).toBe(200);
      expect((await post('unlink', { key }))?.status).toBe(404);
    } finally {
      await fs.rm(home, { recursive: true, force: true });
    }
  });
});

describe('Meshy routes', () => {
  it('answers 400 without a key, and maps a refused key to 502', async () => {
    const saved = { key: process.env.MESHY_API_KEY, base: process.env.MESHY_API_BASE };
    const { MOCK_KEY, startMeshyMock } = await import('../../tests/meshy-mock.ts');
    const mock = await startMeshyMock();
    try {
      delete process.env.MESHY_API_KEY;
      process.env.MESHY_API_BASE = mock.url;
      expect((await get('/api/meshy/balance'))?.status).toBe(400);
      process.env.MESHY_API_KEY = 'msy_bad';
      expect((await get('/api/meshy/balance'))?.status).toBe(502);
      process.env.MESHY_API_KEY = MOCK_KEY;
      const res = await get('/api/meshy/tasks?limit=2');
      expect(res?.status).toBe(200);
      expect(await res!.json()).toHaveLength(2);
    } finally {
      await mock.close();
      for (const [name, value] of [
        ['MESHY_API_KEY', saved.key],
        ['MESHY_API_BASE', saved.base],
      ] as const) {
        if (value === undefined) delete process.env[name];
        else process.env[name] = value;
      }
    }
  });
});

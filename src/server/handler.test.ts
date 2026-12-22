import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vite-plus/test';
import { resolveEnvironment } from '../core/env.ts';
import { pendingSignIns } from '../cli/commands/sign-ins.ts';
import { parseTeam } from '../core/team/check.ts';
import { TeamStore } from '../core/team/store.ts';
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
      await fs.rm(home, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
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
      await fs.rm(home, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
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

describe('sign-in routes', () => {
  it('lists and decides live-link sign-in requests through the same command as the CLI', async () => {
    const home = await fs.mkdtemp(path.join(os.tmpdir(), 'agent-handoff-sign-ins-'));
    try {
      const env = resolveEnvironment({ homeDir: home, platform: 'linux' });
      const local = createApiHandler(env);
      const call = async (method: string, body?: unknown) => {
        const res = await local(
          new Request('http://localhost/api/sign-ins', {
            method,
            ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
          }),
        );
        return { status: res!.status, body: (await res!.json()) as Record<string, any> };
      };
      expect((await call('GET')).body).toEqual({ pending: [] });
      const { record } = (await pendingSignIns(env).open({
        client: {
          client_id: 'ah-x',
          client_name: 'ChatGPT',
          redirect_uris: ['https://chatgpt.com/cb'],
          token_endpoint_auth_method: 'none',
          created_at: 0,
        },
        redirect_uri: 'https://chatgpt.com/cb',
        code_challenge: 'x'.repeat(43),
        scope: 'mcp',
        resource: 'http://127.0.0.1:8765/mcp',
      }))!;
      expect((await call('GET')).body.pending).toEqual([
        expect.objectContaining({ label: record.label, clientName: 'ChatGPT', redirectHost: 'chatgpt.com' }),
      ]);
      expect((await call('POST', { action: 'open', request: record.label })).status).toBe(400);
      const decided = await call('POST', { action: 'approve', request: record.id });
      expect(decided.body.decided).toMatchObject({ decision: 'approved', decidedBy: 'app' });
      expect((await call('POST', { action: 'deny', request: record.id })).status).toBe(400);
      expect((await call('POST', { action: 'deny', request: 'ZZZZ' })).status).toBe(404);
    } finally {
      await fs.rm(home, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    }
  });
});

describe('team routes', () => {
  it('lists applied configurations, those of a channel, and one project', async () => {
    const home = await fs.mkdtemp(path.join(os.tmpdir(), 'agent-handoff-team-route-'));
    try {
      const env = resolveEnvironment({ homeDir: home, platform: 'linux' });
      const local = createApiHandler(env);
      const get = async (route: string) => {
        const res = await local(new Request(`http://localhost/api/${route}`));
        return { status: res!.status, body: (await res!.json()) as Record<string, any> };
      };
      expect((await get('teams')).body).toEqual({ action: 'show', teams: [] });
      await new TeamStore(env).apply(
        parseTeam({ version: 1, project: 'game', channels: ['game'], members: { A: { identity: 'A' } } }).config!,
        { hash: 'h' },
      );
      expect((await get('teams?channel=game')).body.applied).toEqual([
        expect.objectContaining({ project: 'game', version: 1 }),
      ]);
      expect((await get('teams?channel=other')).body.applied).toEqual([]);
      expect((await get('teams?channel=Bad%20Name')).status).toBe(400);
      expect((await get('teams/game')).body.team).toMatchObject({ project: 'game', files: [] });
      expect((await get('teams/none')).status).toBe(400);
      expect((await get('teams/game/brief/A')).body.text).toMatch(/^# Brief: A on game/);
      expect((await get('teams/game/brief/Nobody')).status).toBe(400);
      const post = async (body: unknown) => {
        const res = await local(
          new Request('http://localhost/api/teams', { method: 'POST', body: JSON.stringify(body) }),
        );
        return { status: res!.status, body: (await res!.json()) as Record<string, any> };
      };
      expect((await post({ action: 'show' })).status).toBe(400);
      const text = JSON.stringify({
        version: 1,
        project: 'game',
        channels: ['game'],
        members: { A: { identity: 'A' } },
      });
      expect((await post({ action: 'check', text })).body).toMatchObject({ ok: true, current: 1, changes: [] });
      expect((await post({ action: 'save', file: path.join(home, 'x.json'), text })).status).toBe(400);
      const file = path.join(home, 'repo', '.agent-handoff', 'team.json');
      expect((await post({ action: 'save', file, text })).body).toMatchObject({ written: true, replaced: false });
    } finally {
      await fs.rm(home, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    }
  });
});

describe('hub policy routes', () => {
  it('shows the policy and writes only a starter', async () => {
    const home = await fs.mkdtemp(path.join(os.tmpdir(), 'agent-handoff-hub-policy-route-'));
    try {
      const local = createApiHandler(resolveEnvironment({ homeDir: home, platform: 'linux' }));
      const call = async (method: string, body?: unknown) => {
        const res = await local(
          new Request('http://localhost/api/hub-policy', {
            method,
            ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
          }),
        );
        return { status: res!.status, body: (await res!.json()) as Record<string, any> };
      };
      expect((await call('GET')).body).toMatchObject({ exists: false, ok: true });
      expect((await call('POST', { action: 'check', file: '/etc/passwd' })).status).toBe(400);
      expect((await call('POST', { action: 'init' })).body).toMatchObject({ action: 'init', ok: true });
      expect((await call('POST', { action: 'init' })).status).toBe(400);
      expect((await call('GET')).body.policy.models['claude-large']).toMatchObject({ vendor: 'claude' });
    } finally {
      await fs.rm(home, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    }
  });
});

describe('runner config routes', () => {
  it("saves this computer's runner settings for a hub, and says whether a key is set without showing it", async () => {
    const home = await fs.mkdtemp(path.join(os.tmpdir(), 'agent-handoff-runner-config-'));
    try {
      const local = createApiHandler(resolveEnvironment({ homeDir: home, platform: 'linux' }));
      const call = async (method: string, route: string, body?: unknown) => {
        const res = await local(
          new Request(`http://localhost/api/${route}`, {
            method,
            ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
          }),
        );
        return { status: res!.status, body: (await res!.json()) as Record<string, any> };
      };
      expect((await call('GET', 'runner-config')).body).toMatchObject({ config: {}, changed: false });
      expect((await call('POST', 'runner-config', { hub: 'ftp://nope' })).status).toBe(400);
      const saved = await call('POST', 'runner-config', {
        hub: 'https://hub.example.ts.net',
        run: 'claude',
        cwd: home,
      });
      expect(saved.body.config).toEqual({
        hub: 'https://hub.example.ts.net',
        run: { agent: 'claude', cwd: home, write: false, remote: false },
      });
      const shown = await call('GET', 'runner-config');
      expect(typeof shown.body.keySet).toBe('boolean');
      expect(JSON.stringify(shown.body)).not.toContain('ahk_');
    } finally {
      await fs.rm(home, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    }
  });
});

describe('events route', () => {
  it('streams exchange events to local pages only', async () => {
    const home = await fs.mkdtemp(path.join(os.tmpdir(), 'agent-handoff-events-'));
    try {
      const local = createApiHandler(resolveEnvironment({ homeDir: home, platform: 'linux' }));
      const blocked = await local(
        new Request('http://localhost/api/events', { headers: { origin: 'https://attacker.example' } }),
      );
      expect(blocked!.status).toBe(403);
      const abort = new AbortController();
      const res = await local(new Request('http://localhost/api/events', { signal: abort.signal }));
      expect(res!.headers.get('content-type')).toContain('text/event-stream');
      const { value } = await res!.body!.getReader().read();
      expect(new TextDecoder().decode(value)).toContain('event: ready');
      abort.abort();
    } finally {
      await fs.rm(home, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    }
  });
});

describe('team room routes', () => {
  it('creates a room, chats, runs the board and manages identities through the same commands as the CLI', async () => {
    const home = await fs.mkdtemp(path.join(os.tmpdir(), 'agent-handoff-rooms-'));
    try {
      const local = createApiHandler(resolveEnvironment({ homeDir: home, platform: 'linux' }));
      const call = async (method: string, route: string, body?: unknown) => {
        const res = await local(
          new Request(`http://localhost/api/${route}`, {
            method,
            ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
          }),
        );
        return { status: res!.status, body: (await res!.json()) as Record<string, any> };
      };

      expect((await call('GET', 'rooms')).body).toEqual({ rooms: [] });
      const created = await call('POST', 'rooms', { name: 'racing-game' });
      expect(created.body).toMatchObject({ created: true, room: { channel: 'racing-game', messages: [] } });
      expect((await call('POST', 'rooms', { name: 'racing-game' })).status).toBe(400);
      expect((await call('POST', 'rooms', { name: 'Bad Name!' })).status).toBe(400);
      expect((await call('GET', 'rooms/nowhere')).status).toBe(404);

      const added = await call('POST', 'identity', {
        action: 'add',
        name: 'Codex',
        channels: 'racing-game',
        key: true,
        keyFile: path.join(home, 'should-not-exist.key'),
      });
      expect(added.body.key).toMatch(/^ahk_/);
      expect(added.body.keyFile).toBeUndefined();
      await expect(fs.stat(path.join(home, 'should-not-exist.key'))).rejects.toThrow();
      expect((await call('GET', 'identities')).body.identities).toMatchObject([{ name: 'Codex', hasKey: true }]);

      expect((await call('POST', 'send', { channel: 'racing-game', text: 'Hello team', to: 'Codex' })).status).toBe(
        200,
      );
      const posted = await call('POST', 'task', {
        action: 'post',
        channel: 'racing-game',
        args: ['Fix the lap timer'],
        to: 'Codex',
      });
      expect(posted.body.task).toMatchObject({ id: 1, state: 'submitted', to: 'Codex' });
      expect(
        (await call('POST', 'task', { action: 'update', channel: 'racing-game', args: ['1'], state: 'nonsense' }))
          .status,
      ).toBe(400);

      const room = (await call('GET', 'rooms/racing-game')).body.room;
      expect(room.board.backlog).toMatchObject([{ id: 1, title: 'Fix the lap timer' }]);
      expect(room.messages).toMatchObject([{ from: 'user', to: 'Codex', text: 'Hello team' }]);
      expect(room.participants.map((p: { name: string }) => p.name)).toEqual(['user', 'Codex']);
      expect(room.participants[1]).toMatchObject({ kind: 'key', status: 'waiting', openTasks: 1, unread: 1 });

      expect((await call('POST', 'task', { action: 'done', channel: 'racing-game', args: ['1'] })).status).toBe(200);
      expect((await call('GET', 'rooms')).body.rooms).toMatchObject([
        { channel: 'racing-game', openTasks: 0, working: 0, messages: 1 },
      ]);

      const runner = await call('GET', 'runner');
      expect(runner.body).toMatchObject({ applied: false, jobs: [] });
      expect(Array.isArray((await call('GET', 'tunnels')).body)).toBe(true);
    } finally {
      await fs.rm(home, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    }
  });
});

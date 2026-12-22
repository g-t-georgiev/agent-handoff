import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vite-plus/test';
import { resolveEnvironment, type Environment } from '../core/env.ts';
import { readAudit } from '../core/exchange/audit.ts';
import { Exchange } from '../core/exchange/exchange.ts';
import { Identities } from '../core/exchange/identities.ts';
import { TaskBoard } from '../core/exchange/tasks.ts';
import { OperatorKeys } from '../core/team/operator.ts';
import { createHttpMcpHandler } from './http.ts';

const PORT = 8766;
const LOCAL = `http://127.0.0.1:${PORT}`;

let home: string;
let env: Environment;
let key: string;

beforeEach(async () => {
  home = await fs.mkdtemp(path.join(os.tmpdir(), 'agent-handoff-a2a-'));
  env = resolveEnvironment({ homeDir: home, platform: 'linux' });
  const ex = new Exchange(env);
  await ex.ensureChannel('kart');
  await ex.ensureChannel('secret');
  key = (await new Identities(env).add('Platform', { channels: ['kart'], key: true })).key!;
});
afterEach(async () => {
  await fs.rm(home, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
});

const hub = () =>
  createHttpMcpHandler({
    operatorCheckMs: 20,
    env,
    version: 'test',
    port: PORT,
    onApprovalRequest: () => {},
  });

async function rpc(method: string, params: unknown, token: string | null = key) {
  const res = await hub().handle(
    new Request(`${LOCAL}/a2a`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', ...(token ? { authorization: `Bearer ${token}` } : {}) },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
    }),
  );
  return { status: res.status, body: res.status === 200 ? ((await res.json()) as Record<string, any>) : undefined };
}

const send = (text: string, extra: Record<string, unknown> = {}) =>
  rpc('message/send', {
    message: { kind: 'message', role: 'user', messageId: 'm1', parts: [{ kind: 'text', text }], ...extra },
  });

describe('the A2A endpoint', () => {
  it('publishes an agent card that names no projects', async () => {
    const res = await hub().handle(new Request(`${LOCAL}/.well-known/agent-card.json`));
    expect(res.status).toBe(200);
    const card = (await res.json()) as Record<string, any>;
    expect(card.url).toBe(`${LOCAL}/a2a`);
    expect(card.capabilities.streaming).toBe(false);
    expect(JSON.stringify(card)).not.toContain('kart');
  });

  it('turns a message into a task on the channel, as remote work, and reports it in A2A terms', async () => {
    expect((await rpc('tasks/get', { id: 'kart/1' }, null)).status).toBe(401);

    const sent = await send('Write the menu copy\nThree short lines.', {
      contextId: 'kart',
      metadata: { criteria: ['Three lines'] },
    });
    const task = sent.body!.result;
    expect(task).toMatchObject({ kind: 'task', id: 'kart/1', contextId: 'kart', status: { state: 'submitted' } });
    const posted = await new TaskBoard(new Exchange(env)).get('kart', 1);
    expect(posted).toMatchObject({
      title: 'Write the menu copy',
      text: 'Three short lines.',
      from: 'Platform',
      remote: true,
      verified: true,
      criteria: ['Three lines'],
    });

    // A worker does it; the result comes back as an artifact.
    const ex = new Exchange(env);
    const board = new TaskBoard(ex);
    await ex.put('kart', 'menu.md', new TextEncoder().encode('Race. Drift. Win.'));
    await board.claim('kart', { name: 'Codex' }, 1);
    await board.update('kart', { name: 'Codex' }, 1, { state: 'completed', note: 'done', files: ['menu.md'] });
    const got = (await rpc('tasks/get', { id: 'kart/1', historyLength: 1 })).body!.result;
    expect(got.status.state).toBe('completed');
    expect(got.status.message.parts[0].text).toBe('done');
    expect(got.artifacts[0]).toMatchObject({ name: 'menu.md', parts: [{ kind: 'text', text: 'Race. Drift. Win.' }] });
    expect(got.history).toHaveLength(1);
  });

  it('adds a later message to the task thread, and lets the poster cancel', async () => {
    await send('Plan the season', { contextId: 'kart' });
    const followed = await send('Keep it to four races.', { taskId: 'kart/1' });
    expect(followed.body!.result.id).toBe('kart/1');
    const task = await new TaskBoard(new Exchange(env)).get('kart', 1);
    expect(JSON.stringify(task)).toContain('Keep it to four races.');

    const canceled = await rpc('tasks/cancel', { id: 'kart/1' });
    expect(canceled.body!.result.status.state).toBe('canceled');
    expect((await rpc('tasks/cancel', { id: 'kart/1' })).body!.error.code).toBe(-32002);
  });

  it("keeps to the caller's channels and says what it does not offer", async () => {
    expect((await send('Peek', { contextId: 'secret' })).body!.error.code).toBe(-32001);
    expect((await rpc('tasks/get', { id: 'secret/1' })).body!.error.code).toBe(-32001);
    expect((await rpc('tasks/get', { id: 'not-an-id' })).body!.error.code).toBe(-32001);
    expect((await rpc('message/stream', {})).body!.error.code).toBe(-32004);
    expect((await rpc('tasks/pushNotificationConfig/set', {})).body!.error.code).toBe(-32003);
    expect((await rpc('nope', {})).body!.error.code).toBe(-32601);
    const file = await rpc('message/send', {
      message: { role: 'user', contextId: 'kart', parts: [{ kind: 'file', file: { uri: 'https://x' } }] },
    });
    expect(file.body!.error.code).toBe(-32005);
    // With one channel, the contextId may be left out.
    expect((await send('No context')).body!.result.contextId).toBe('kart');
  });
});

describe('the operator API', () => {
  const op = (route: string, init: { token?: string; origin?: string; method?: string; body?: unknown } = {}) =>
    hub().handle(
      new Request(`${LOCAL}/op/api/${route}`, {
        method: init.method ?? 'GET',
        headers: {
          ...(init.token ? { authorization: `Bearer ${init.token}` } : {}),
          ...(init.origin ? { origin: init.origin } : {}),
          ...(init.body ? { 'content-type': 'application/json' } : {}),
        },
        ...(init.body ? { body: JSON.stringify(init.body) } : {}),
      }),
    );

  it('runs the team routes for a valid operator key only, and records what it changes', async () => {
    const made = await new OperatorKeys(env).create('laptop');
    expect((await op('rooms')).status).toBe(401);
    expect((await op('rooms', { token: 'aho_wrong' })).status).toBe(401);
    expect((await op('rooms', { token: key })).status).toBe(401);
    expect((await op('rooms', { token: made.key, origin: `http://127.0.0.1:${PORT}` })).status).toBe(403);

    const health = await op('health', { token: made.key });
    expect(await health.json()).toMatchObject({ ok: true, key: 'laptop' });
    const rooms = await op('rooms', { token: made.key });
    expect(rooms.status).toBe(200);
    // This computer's own screens are not offered.
    expect((await op('agents', { token: made.key })).status).toBe(404);
    expect((await op('hub-remote', { token: made.key })).status).toBe(404);

    const posted = await op('send', { token: made.key, method: 'POST', body: { channel: 'kart', text: 'hello' } });
    expect(posted.status).toBe(200);
    const trail = await readAudit(env.dataDir, { actions: ['operator.call'] });
    expect(trail[0]).toMatchObject({ actor: `operator key ${made.id} (laptop)`, text: 'POST /api/send' });

    await new OperatorKeys(env).revoke(made.id);
    expect((await op('rooms', { token: made.key })).status).toBe(401);
  });

  it('ends an open event stream when its key is revoked, and leaves the others', async () => {
    const keys = new OperatorKeys(env);
    const gone = await keys.create('old laptop');
    const kept = await keys.create('laptop');
    const stream = async (token: string) => {
      const response = await op('events', { token });
      expect(response.headers.get('content-type')).toContain('text/event-stream');
      const reader = response.body!.getReader();
      expect(new TextDecoder().decode((await reader.read()).value)).toContain('event: ready');
      return reader;
    };
    const [a, b] = [await stream(gone.key), await stream(kept.key)];
    await keys.revoke(gone.id);
    expect((await a.read()).done).toBe(true);
    const still = await Promise.race([b.read(), new Promise((resolve) => setTimeout(() => resolve('open'), 100))]);
    expect(still).toBe('open');
    await b.cancel();
  });
});

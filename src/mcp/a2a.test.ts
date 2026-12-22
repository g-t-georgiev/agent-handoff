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

const post = (method: string, params: unknown, token: string | null = key, version?: string) =>
  hub().handle(
    new Request(`${LOCAL}/a2a`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        ...(token ? { authorization: `Bearer ${token}` } : {}),
        ...(version ? { 'A2A-Version': version } : {}),
      },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
    }),
  );
async function rpc(method: string, params: unknown, token: string | null = key, version?: string) {
  const res = await post(method, params, token, version);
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
    expect(card.supportedInterfaces.map((i: any) => [i.url, i.protocolBinding, i.protocolVersion])).toEqual([
      [`${LOCAL}/a2a`, 'JSONRPC', '1.0'],
      [`${LOCAL}/a2a`, 'JSONRPC', '0.3'],
    ]);
    expect(card.capabilities).toMatchObject({ streaming: true, pushNotifications: false });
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

describe('A2A 1.0', () => {
  const v1 = async (method: string, params: unknown, token = key) =>
    (await rpc(method, params, token, '1.0')).body as Record<string, any>;
  const message = (text: string, extra: Record<string, unknown> = {}) => ({
    messageId: 'm1',
    role: 'ROLE_USER',
    contextId: 'kart',
    parts: [{ text }],
    ...extra,
  });
  const now = { returnImmediately: true };
  const board = () => new TaskBoard(new Exchange(env));
  /** The next events of a stream, without its signs of life. */
  const reader = (res: Response) => {
    expect(res.headers.get('content-type')).toContain('text/event-stream');
    const from = res.body!.pipeThrough(new TextDecoderStream()).getReader();
    let text = '';
    return {
      next: async (): Promise<any> => {
        for (;;) {
          const end = text.indexOf('\n\n');
          if (end >= 0) {
            const event = text.slice(0, end);
            text = text.slice(end + 2);
            if (event.startsWith('data: ')) return JSON.parse(event.slice(6)).result;
            continue;
          }
          const { done, value } = await from.read();
          if (done) return undefined;
          text += value;
        }
      },
      cancel: () => from.cancel(),
    };
  };

  it('takes a message with data and a file, and returns the task in 1.0 terms', async () => {
    const sent = await v1('SendMessage', {
      message: message('Balance the karts\nUse the sheet.', {
        parts: [
          { text: 'Balance the karts\nUse the sheet.' },
          { data: { laps: 3 } },
          { raw: Buffer.from('a,b\n').toString('base64'), filename: 'Kart stats.csv', mediaType: 'text/csv' },
        ],
      }),
      configuration: now,
    });
    expect(sent.result.task).toMatchObject({
      id: 'kart/1',
      contextId: 'kart',
      status: { state: 'TASK_STATE_SUBMITTED' },
      history: [{ role: 'ROLE_USER' }],
    });
    expect(JSON.stringify(sent.result)).not.toContain('"kind"');
    const task = await board().get('kart', 1);
    expect(task).toMatchObject({ title: 'Balance the karts', from: 'Platform', remote: true });
    expect(task.text).toMatch(/"laps": 3[^]*Files on the channel: Kart-stats.csv \(version 1\)/);
    expect((await v1('GetTask', { id: 'kart/1', historyLength: 0 })).result).toMatchObject({
      id: 'kart/1',
      history: [],
    });
    expect((await v1('CancelTask', { id: 'kart/1' })).result.status.state).toBe('TASK_STATE_CANCELED');
  });

  it('waits for the result, and its poster can answer a question', async () => {
    const worker = { name: 'Codex' };
    const asked = v1('SendMessage', { message: message('Name the cup') });
    await expect
      .poll(
        async () =>
          (
            await board()
              .list('kart')
              .catch(() => [])
          ).length,
      )
      .toBe(1);
    await board().claim('kart', worker, 1);
    await board().update('kart', worker, 1, { state: 'input-required', note: 'Which year?' });
    expect((await asked).result.task.status).toMatchObject({
      state: 'TASK_STATE_INPUT_REQUIRED',
      message: { role: 'ROLE_AGENT', parts: [{ text: 'Which year?' }] },
    });
    // Another agent's message stays a comment; the poster's is the answer.
    const other = (await new Identities(env).add('Other', { channels: ['kart'], key: true })).key!;
    const reply = { message: message('2027', { taskId: 'kart/1' }), configuration: now };
    expect((await v1('SendMessage', reply, other)).result.task.status.state).toBe('TASK_STATE_INPUT_REQUIRED');
    expect((await v1('SendMessage', reply)).result.task.status.state).toBe('TASK_STATE_SUBMITTED');
    expect(await board().get('kart', 1)).toMatchObject({ to: 'Codex', comments: [{}, { text: '2027', remote: true }] });
  });

  it('streams a task until it is done', async () => {
    const worker = { name: 'Codex' };
    const events = reader(await post('SendStreamingMessage', { message: message('Paint the kart') }, key, '1.0'));
    expect((await events.next()).task).toMatchObject({ id: 'kart/1', status: { state: 'TASK_STATE_SUBMITTED' } });
    await board().claim('kart', worker, 1);
    expect(await events.next()).toMatchObject({
      statusUpdate: { taskId: 'kart/1', contextId: 'kart', status: { state: 'TASK_STATE_WORKING' } },
    });
    await board().progress('kart', worker, 1, { step: 1, steps: 2, note: 'Primer' });
    expect((await events.next()).statusUpdate.status.message.parts[0].text).toBe('Step 1 of 2: Primer');
    await new Exchange(env).put('kart', 'paint.md', new TextEncoder().encode('Red'));
    await board().update('kart', worker, 1, { state: 'completed', note: 'Painted', files: ['paint.md'] });
    expect((await events.next()).artifactUpdate.artifact).toMatchObject({ name: 'paint.md', parts: [{ text: 'Red' }] });
    expect((await events.next()).statusUpdate.status.state).toBe('TASK_STATE_COMPLETED');
    expect(await events.next()).toBeUndefined();
    expect((await v1('SubscribeToTask', { id: 'kart/1' })).error.code).toBe(-32004);
    expect((await v1('SendMessage', { message: message('More', { taskId: 'kart/1' }) })).error.code).toBe(-32004);
  }, 15_000);

  it('streams to 0.3 clients in their terms, and ends when access is taken away', async () => {
    await send('Wash the kart', { contextId: 'kart' });
    const events = reader(await post('tasks/resubscribe', { id: 'kart/1' }));
    expect(await events.next()).toMatchObject({ kind: 'task', id: 'kart/1' });
    await board().claim('kart', { name: 'Codex' }, 1);
    expect(await events.next()).toMatchObject({ kind: 'status-update', status: { state: 'working' }, final: false });
    await new Identities(env).setChannels('Platform', ['secret']);
    expect(await events.next()).toBeUndefined();
  }, 15_000);

  it("lists the tasks on the caller's channels, newest first and page by page", async () => {
    for (const title of ['One', 'Two', 'Three']) await board().post('kart', { name: 'user', admin: true }, { title });
    await board().post('secret', { name: 'user', admin: true }, { title: 'Hidden' });
    await board().claim('kart', { name: 'Codex' }, 1);
    const first = (await v1('ListTasks', { pageSize: 2 })).result;
    expect(first).toMatchObject({ pageSize: 2, totalSize: 3 });
    const second = (await v1('ListTasks', { pageSize: 2, pageToken: first.nextPageToken })).result;
    expect(second.nextPageToken).toBe('');
    const ids = [...first.tasks, ...second.tasks].map((t: any) => t.id);
    expect(ids[0]).toBe('kart/1');
    expect(ids.toSorted((a, b) => a.localeCompare(b))).toEqual(['kart/1', 'kart/2', 'kart/3']);
    const working = (await v1('ListTasks', { status: 'TASK_STATE_WORKING', contextId: 'kart' })).result;
    expect(working.tasks.map((t: any) => t.id)).toEqual(['kart/1']);
    expect((await v1('ListTasks', { contextId: 'secret' })).result.tasks).toEqual([]);
    expect((await v1('ListTasks', { pageSize: 101 })).error.code).toBe(-32602);
    expect((await v1('ListTasks', { pageToken: 'x' })).error.code).toBe(-32602);
  });

  it('answers wrong versions and unknown tasks as 1.0 says', async () => {
    expect((await rpc('GetTask', { id: 'kart/1' }, key, '2.0')).body!.error).toMatchObject({
      code: -32009,
      data: [{ reason: 'VERSION_NOT_SUPPORTED', domain: 'a2a-protocol.org' }],
    });
    expect((await v1('GetTask', { id: 'kart/9' })).error).toMatchObject({
      code: -32001,
      data: [{ '@type': 'type.googleapis.com/google.rpc.ErrorInfo', reason: 'TASK_NOT_FOUND' }],
    });
    expect((await rpc('GetTask', { id: 'kart/1' })).body!.error.message).toContain('A2A-Version: 1.0');
    expect((await v1('tasks/get', { id: 'kart/1' })).error.code).toBe(-32601);
    expect((await v1('CreateTaskPushNotificationConfig', {})).error.code).toBe(-32003);
    const link = message('See this', { parts: [{ url: 'https://x.example/a.pdf' }] });
    expect((await v1('SendMessage', { message: link })).error.code).toBe(-32005);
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

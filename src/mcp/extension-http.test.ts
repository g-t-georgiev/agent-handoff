import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vite-plus/test';
import { extensionCommand } from '../cli/commands/extension.ts';
import { readAudit } from '../core/exchange/audit.ts';
import { resolveEnvironment, type Environment } from '../core/env.ts';
import { Exchange } from '../core/exchange/exchange.ts';
import { Identities } from '../core/exchange/identities.ts';
import { TaskBoard } from '../core/exchange/tasks.ts';
import { parseTeam } from '../core/team/check.ts';
import { ExtensionStore } from '../core/team/extension.ts';
import { TeamStore } from '../core/team/store.ts';
import { createExtensionRoutes } from './extension-http.ts';

let home: string;
let env: Environment;
let clock: number;

const team = {
  version: 1,
  project: 'kart',
  channels: ['kart'],
  tiers: { heavy: { claude: 'opus' } },
  members: {
    Lead: { identity: 'Planner', role: 'coordinator' },
    Master: { identity: 'claude-ai', kind: 'connector', vendor: 'claude' },
    Chat: { identity: 'chatgpt', kind: 'connector' },
  },
};

beforeEach(async () => {
  home = await fs.mkdtemp(path.join(os.tmpdir(), 'agent-handoff-extension-'));
  env = resolveEnvironment({ homeDir: home, platform: 'linux' });
  clock = Date.parse('2026-12-22T10:00:00Z');
  await fs.mkdir(env.dataDir, { recursive: true });
  await fs.writeFile(
    path.join(env.dataDir, 'hub.json'),
    JSON.stringify({ version: 1, models: { opus: { vendor: 'claude', id: 'claude-opus-5-5' } } }),
  );
  const ids = new Identities(env);
  for (const name of ['Planner', 'claude-ai', 'chatgpt']) await ids.add(name, { channels: ['*'] });
  await new TeamStore(env).apply(parseTeam(team).config!, { hash: 'h' });
});
afterEach(async () => {
  await fs.rm(home, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
});

const routes = () => createExtensionRoutes({ env, limit: () => undefined, now: () => clock });
const EXT = 'chrome-extension://abcdefghijklmnop';

async function call(path: string, init: { method?: string; body?: unknown; token?: string; origin?: string } = {}) {
  const headers: Record<string, string> = { origin: init.origin ?? EXT };
  if (init.token) headers.authorization = `Bearer ${init.token}`;
  const handled = await routes()(
    new Request(`http://hub.test/ext/api/${path}`, {
      method: init.method ?? 'GET',
      headers,
      ...(init.body !== undefined ? { body: JSON.stringify(init.body) } : {}),
    }),
    new URL(`http://hub.test/ext/api/${path}`),
  );
  return { status: handled!.response.status, body: (await handled!.response.json()) as Record<string, unknown> };
}

const post = (input: Parameters<TaskBoard['post']>[2]) =>
  new TaskBoard(new Exchange(env)).post('kart', { name: 'Planner' }, { project: 'kart', ...input });

describe('extension pairing', () => {
  it('pairs only web-chat members, with a code that works once and expires', async () => {
    const store = new ExtensionStore(env, { now: () => clock });
    await expect(store.pair('kart', 'Lead')).rejects.toThrow('the extension is for web chats');
    const { code } = await store.pair('kart', 'Master');
    expect(code).toMatch(/^[A-Z2-9]{4}-[A-Z2-9]{4}$/);
    const paired = await store.redeem(code.toLowerCase().replace('-', ' '));
    expect(paired).toMatchObject({ project: 'kart', member: 'Master', identity: 'claude-ai' });
    expect(paired.token).toMatch(/^ahx_/);
    await expect(store.redeem(code)).rejects.toThrow('used, expired or unknown');
    expect(await store.verify(paired.token)).toMatchObject({ member: 'Master' });

    const late = await store.pair('kart', 'Chat');
    clock += 11 * 60_000;
    await expect(store.redeem(late.code)).rejects.toThrow('used, expired or unknown');
    clock += 30 * 86_400_000;
    expect(await store.verify(paired.token)).toBeUndefined();

    const raw = await fs.readFile(path.join(env.dataDir, 'extensions.json'), 'utf8');
    expect(raw).not.toContain(paired.token);
    expect(raw).not.toContain(code);
  });

  it('lists and unpairs through the command, and audits both', async () => {
    const made = await extensionCommand(env, { action: 'pair', project: 'kart', member: 'master' });
    if (made.action !== 'pair') throw new Error('no pair');
    expect(made.member).toBe('Master');
    const listed = await extensionCommand(env, { action: 'list' });
    if (listed.action !== 'list') throw new Error('no list');
    expect(listed.pairings).toEqual([expect.objectContaining({ member: 'Master', state: 'waiting for the code' })]);
    expect(await extensionCommand(env, { action: 'unpair', project: 'kart', member: 'Master' })).toEqual({
      action: 'unpair',
      removed: 1,
    });
    expect(
      (await readAudit(env.dataDir, { actions: ['extension.pair', 'extension.unpair'] })).map((e) => e.action),
    ).toEqual(['extension.unpair', 'extension.pair']);
  });
});

describe('extension routes', () => {
  it('lists waiting work, gives a brief and returns an answer as a redacted result file', async () => {
    const { code } = await new ExtensionStore(env, { now: () => clock }).pair('kart', 'Master');
    const paired = await call('pair', { method: 'POST', body: { code } });
    expect(paired.status).toBe(200);
    const token = paired.body.token as string;

    await post({ title: 'Write the season plan', to: 'claude-ai', tier: 'heavy', reviewer: 'chatgpt' });
    await post({ title: 'Not for Master', to: 'chatgpt' });
    const work = await call('work', { token });
    expect(work.body.waiting).toEqual([
      expect.objectContaining({
        channel: 'kart',
        task: expect.objectContaining({ id: 1, tier: 'heavy' }),
        models: [{ vendor: 'claude', alias: 'opus', model: 'claude-opus-5-5' }],
      }),
    ]);
    const brief = await call('brief?task=1', { token });
    expect(brief.body.text).toContain('# Your task: #1 Write the season plan');
    expect((await call('brief?task=2', { token })).status).toBe(400);

    const answer = 'The plan: six races.\nKey: sk-ant-api03-abcdefghijklmnopqrstuvwxyz0123456789';
    const result = await call('result', { method: 'POST', token, body: { task: 1, text: answer } });
    expect(result.status).toBe(200);
    expect(result.body.file).toBe('task-1-answer.md (version 1)');
    const board = new TaskBoard(new Exchange(env));
    const task = await board.get('kart', 1);
    // A reviewed task: the answer waits for Chat's review, as any other result would.
    expect(task).toMatchObject({
      state: 'working',
      owner: 'claude-ai',
      files: [{ name: 'task-1-answer.md', version: 1 }],
    });
    const file = (await new Exchange(env).get('kart', 'task-1-answer.md')).text ?? '';
    expect(file).toContain('six races');
    expect(file).not.toContain('abcdefghijklmnopqrstuvwxyz0123456789');
    expect((await call('work', { token })).body.waiting).toEqual([]);
  });

  it('takes a review verdict for a review task', async () => {
    await post({ title: 'Season plan', to: 'claude-ai', tier: 'heavy', reviewer: 'chatgpt' });
    const board = new TaskBoard(new Exchange(env));
    await board.claim('kart', { name: 'claude-ai' }, 1);
    await board.update('kart', { name: 'claude-ai' }, 1, { state: 'completed' });
    const { code } = await new ExtensionStore(env, { now: () => clock }).pair('kart', 'Chat');
    const token = (await call('pair', { method: 'POST', body: { code } })).body.token as string;
    const waiting = (await call('work', { token })).body.waiting as Array<{ task: { id: number; review?: number } }>;
    expect(waiting).toEqual([expect.objectContaining({ task: expect.objectContaining({ review: 1 }) })]);
    const id = waiting[0]!.task.id;
    expect((await call('result', { method: 'POST', token, body: { task: id, text: 'Fine' } })).body.error).toContain(
      'give the verdict',
    );
    const done = await call('result', {
      method: 'POST',
      token,
      body: { task: id, text: 'Looks right.', verdict: 'approve' },
    });
    expect(done.status).toBe(200);
    expect((await board.get('kart', 1)).state).toBe('completed');
  });

  it('refuses web pages, unknown tokens and ended pairings', async () => {
    const { code } = await new ExtensionStore(env, { now: () => clock }).pair('kart', 'Master');
    expect((await call('pair', { method: 'POST', body: { code }, origin: 'https://evil.example' })).status).toBe(403);
    const token = (await call('pair', { method: 'POST', body: { code } })).body.token as string;
    expect((await call('work', { token: 'ahx_nope' })).status).toBe(401);
    expect((await call('work')).status).toBe(401);
    expect((await call('unpair', { method: 'POST', token, body: {} })).body).toEqual({ removed: 1 });
    expect((await call('work', { token })).status).toBe(401);
  });
});

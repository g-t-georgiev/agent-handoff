import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vite-plus/test';
import { audit, readAudit, setNotifyOptions } from '../exchange/audit.ts';
import { resolveEnvironment, type Environment } from '../env.ts';
import { Exchange } from '../exchange/exchange.ts';
import { TaskBoard } from '../exchange/tasks.ts';
import { hubPolicySchema } from './schema.ts';
import { noticeBody, notifyOperator } from './notify.ts';

let home: string;
let env: Environment;
let sent: Array<{ url: string; type: string; body: string }>;

const fakeFetch =
  (status = 200) =>
  async (url: string, init: RequestInit) => {
    sent.push({ url, type: (init.headers as Record<string, string>)['content-type']!, body: init.body as string });
    return new Response('', { status });
  };

const policy = (notify: unknown[]) =>
  fs.writeFile(path.join(env.dataDir, 'hub.json'), JSON.stringify({ version: 1, notify }));

beforeEach(async () => {
  home = await fs.mkdtemp(path.join(os.tmpdir(), 'agent-handoff-notify-'));
  env = resolveEnvironment({ homeDir: home, platform: 'linux' });
  await fs.mkdir(env.dataDir, { recursive: true });
  sent = [];
  setNotifyOptions({ fetch: fakeFetch(), environment: { SLACK_HOOK: 'https://hooks.slack.example/T0/B0/secret' } });
});
afterEach(async () => {
  setNotifyOptions({});
  await fs.rm(home, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
});

describe('notifications', () => {
  it('checks targets: one address, https, a variable name', () => {
    const ok = hubPolicySchema.safeParse({ version: 1, notify: [{ urlEnv: 'SLACK_HOOK', format: 'slack' }] });
    expect(ok.success).toBe(true);
    for (const bad of [
      { url: 'http://example.com/hook' },
      { url: 'https://a.example', urlEnv: 'X' },
      {},
      { urlEnv: 'lower-case' },
    ]) {
      expect(hubPolicySchema.safeParse({ version: 1, notify: [bad] }).success).toBe(false);
    }
    expect(hubPolicySchema.safeParse({ version: 1, notify: [{ url: 'http://localhost:9000/x' }] }).success).toBe(true);
  });

  it('writes each format with an id and title, never contents', () => {
    const notice = {
      event: 'input-required' as const,
      text: 'task #7 "Grip" needs input',
      project: 'kart',
      channel: 'kart',
      task: { id: 7, title: 'Grip' },
    };
    expect(noticeBody('slack', notice)).toEqual({
      body: '{"text":"agent-handoff · kart: task #7 \\"Grip\\" needs input"}',
      type: 'application/json',
    });
    expect(JSON.parse(noticeBody('discord', notice).body)).toEqual({
      content: 'agent-handoff · kart: task #7 "Grip" needs input',
    });
    expect(noticeBody('ntfy', notice)).toEqual({
      body: 'agent-handoff · kart: task #7 "Grip" needs input',
      type: 'text/plain',
    });
    expect(JSON.parse(noticeBody('json', notice).body)).toEqual({
      text: 'agent-handoff · kart: task #7 "Grip" needs input',
      event: 'input-required',
      project: 'kart',
      channel: 'kart',
      task: { id: 7, title: 'Grip' },
    });
  });

  it('sends once a day per key to the targets that take the event, and reports failures without the address', async () => {
    await policy([
      { urlEnv: 'SLACK_HOOK', format: 'slack' },
      { name: 'phone', url: 'https://ntfy.example/kart', format: 'ntfy', events: ['standup'] },
      { urlEnv: 'MISSING_HOOK' },
    ]);
    const notice = { event: 'budget' as const, text: 'work stopped for budget', key: 'budget kart' };
    const options = { fetch: fakeFetch(), environment: { SLACK_HOOK: 'https://hooks.slack.example/T0/B0/secret' } };
    const first = await notifyOperator(env.dataDir, notice, options);
    expect(first).toEqual([
      { target: 'hooks.slack.example', ok: true, detail: '200' },
      { target: 'MISSING_HOOK', ok: false, detail: 'MISSING_HOOK is not set' },
    ]);
    expect(sent.map((s) => s.url)).toEqual(['https://hooks.slack.example/T0/B0/secret']);
    expect(await notifyOperator(env.dataDir, notice, options)).toEqual([]);
    expect(
      await notifyOperator(env.dataDir, notice, { ...options, now: new Date(Date.now() + 86_400_000) }),
    ).toHaveLength(2);

    const down = async () => {
      throw new Error('connect ECONNREFUSED https://ntfy.example/kart');
    };
    const failed = await notifyOperator(
      env.dataDir,
      { event: 'standup', text: 'standup: 1 done' },
      { fetch: down, force: true },
    );
    expect(failed.find((d) => d.target === 'phone')).toEqual({
      target: 'phone',
      ok: false,
      detail: 'could not be reached',
    });
    expect(JSON.stringify(failed)).not.toContain('secret');
  });

  it('audits board changes, and tells the operator when a task needs input', async () => {
    await policy([{ urlEnv: 'SLACK_HOOK', format: 'slack', events: ['input-required'] }]);
    const ex = new Exchange(env);
    const board = new TaskBoard(ex);
    await board.post('kart', { name: 'user' }, { title: 'Grip model', to: 'Codex', text: 'secret plans' });
    await board.claim('kart', { name: 'Codex' }, 1);
    await board.update('kart', { name: 'Codex' }, 1, { state: 'input-required', note: 'Which tyre?' });
    const entries = await readAudit(env.dataDir);
    expect(entries.map((e) => [e.action, e.actor, e.text])).toEqual([
      ['notify', 'agent-handoff', 'input-required: hooks.slack.example ok (200)'],
      ['task.state', 'Codex', '#1 input-required'],
      ['task.state', 'Codex', '#1 working'],
      ['task.post', 'user', 'posted #1 "Grip model" for Codex'],
    ]);
    expect(sent).toHaveLength(1);
    expect(sent[0]!.body).toContain('task #1 \\"Grip model\\" needs input');
    expect(sent[0]!.body).not.toContain('secret plans');
    expect(sent[0]!.body).not.toContain('Which tyre');

    expect((await readAudit(env.dataDir, { actions: ['task.post'] })).length).toBe(1);
    expect((await readAudit(env.dataDir, { actor: 'codex' })).length).toBe(2);
    expect((await readAudit(env.dataDir, { channels: ['other'] })).length).toBe(0);
    expect((await readAudit(env.dataDir, { limit: 1 }))[0]!.action).toBe('notify');
    await audit(env.dataDir, { actor: 'user', action: 'config.apply', project: 'kart', text: 'x'.repeat(500) });
    expect((await readAudit(env.dataDir, { project: 'kart', channels: [] }))[0]!.text).toHaveLength(300);
  });
});

describe('hub notify test', () => {
  it('sends one notice to each target, whatever events it takes', async () => {
    await policy([
      { name: 'all', url: 'https://a.example/hook' },
      { name: 'phone', url: 'https://ntfy.example/kart', format: 'ntfy', events: ['sign-in'] },
    ]);
    const { notifyTestCommand } = await import('../../cli/commands/hub-policy.ts');
    const result = await notifyTestCommand(env, { fetch: fakeFetch() });
    expect(result.deliveries.map((d) => [d.target, d.ok])).toEqual([
      ['all', true],
      ['phone', true],
    ]);
    expect(sent.map((s) => s.url)).toEqual(['https://a.example/hook', 'https://ntfy.example/kart']);
  });
});

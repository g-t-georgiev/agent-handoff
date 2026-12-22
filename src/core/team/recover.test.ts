import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vite-plus/test';
import { runCapture } from '../../cli/commands/handover-request.ts';
import { hubRunnerCommand, connectHub, workerConfigFile } from '../../cli/commands/hub-runner.ts';
import { runnerCommand } from '../../cli/commands/runner.ts';
import { StopSwitch } from '../../cli/commands/stop.ts';
import { createHttpMcpHandler } from '../../mcp/http.ts';
import { Exchange } from '../exchange/exchange.ts';
import { Identities } from '../exchange/identities.ts';
import { PulseStore } from '../exchange/pulse.ts';
import { TaskBoard } from '../exchange/tasks.ts';
import { reportWork } from '../exchange/work.ts';
import { resolveEnvironment, type Environment } from '../index.ts';
import { LOST_AFTER_MS, recoverLost } from './recover.ts';

let home: string;
let env: Environment;
let ex: Exchange;
let board: TaskBoard;
let pulse: PulseStore;
const user = { name: 'user', admin: true };
const later = () => Date.now() + LOST_AFTER_MS + 1000;

beforeEach(async () => {
  home = await fs.mkdtemp(path.join(os.tmpdir(), 'agent-handoff-recover-'));
  env = resolveEnvironment({ homeDir: home, platform: 'linux' });
  ex = new Exchange(env);
  board = new TaskBoard(ex);
  pulse = new PulseStore(ex);
  const ids = new Identities(env);
  await ids.add('Codex', { channels: ['game'] });
  await ids.setRun('Codex', { agent: 'claude', cwd: home, write: false, remote: false });
});
afterEach(async () => {
  await fs.rm(home, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
});

/** A claimed task whose runner then goes silent. */
const start = async (id: number, extra = {}) => {
  await board.claim('game', { name: 'Codex' }, id);
  await pulse.start('game', { identity: 'Codex', agent: 'claude', kind: 'task', id, ...extra });
};

describe('work whose runner went away', () => {
  it('goes back on the board, and to a decision after too many tries', async () => {
    const { id } = await board.post('game', user, { title: 'Build', to: 'Codex' });
    await start(id);
    expect(await recoverLost(ex, [])).toEqual([]);
    // Two programs look at the same moment: one gives it back.
    const both = await Promise.all([recoverLost(ex, [], later()), recoverLost(ex, [], later())]);
    expect(both.flat()).toEqual([{ channel: 'game', kind: 'task', id, identity: 'Codex' }]);
    const back = await board.get('game', id);
    expect([back.state, back.to, back.owner]).toEqual(['submitted', 'Codex', undefined]);
    expect(back.history.at(-1)!.note).toMatch(/half done/);
    for (let i = 0; i < 2; i++) {
      await start(id);
      await recoverLost(ex, [], later());
    }
    expect(await board.get('game', id)).toMatchObject({ state: 'input-required', attempts: 3 });
  });

  it('still takes the result when the agent finished after all, unless somebody has the task', async () => {
    const job = { identity: 'Codex', agent: 'claude', channel: 'game', kind: 'task' as const, from: 'user' };
    const first = await board.post('game', user, { title: 'Slept', to: 'Codex' });
    await start(first.id);
    await recoverLost(ex, [], later());
    await reportWork(ex, { ...job, id: first.id }, 0, 'Done after all.', true);
    const done = await board.get('game', first.id);
    expect([done.state, done.attempts]).toEqual(['completed', undefined]);

    const second = await board.post('game', user, { title: 'Taken over' });
    await start(second.id);
    await recoverLost(ex, [], later());
    await board.claim('game', { name: 'Gemini' }, second.id);
    await expect(reportWork(ex, { ...job, id: second.id }, 0, 'Late.', true)).rejects.toThrow(/only Gemini/);
  });

  it('leaves finished, answered and outside work alone', async () => {
    const ended = await board.post('game', user, { title: 'Ended', to: 'Codex' });
    await start(ended.id);
    await pulse.end('game', 'task', ended.id, 0);
    const outside = await board.post('game', user, { title: 'Outside agent', to: 'Codex' });
    await start(outside.id, { outside: true });
    expect(await recoverLost(ex, [], later())).toEqual([]);
  });

  it('wakes the agent for a message once more, then tells the sender', async () => {
    const { id } = await ex.post('game', 'user', 'Hello?', { to: 'Codex' });
    for (let i = 0; i < 2; i++) {
      expect(await ex.claim('game', id, 'Codex')).toBe(true);
      expect(await ex.claim('game', id, 'Codex')).toBe(false);
      await pulse.start('game', { identity: 'Codex', agent: 'claude', kind: 'message', id });
      await recoverLost(ex, [], later());
    }
    const all = await ex.read('game');
    expect(all[0]!.ackedBy).toEqual(['Codex']);
    expect(all.slice(1)).toEqual([
      expect.objectContaining({ to: 'user', text: expect.stringMatching(/stopped twice/) }),
    ]);
  });

  it('lets the user put work back without using an attempt', async () => {
    const { id } = await board.post('game', user, { title: 'Again', to: 'Codex' });
    await start(id);
    await board.update('game', user, id, { state: 'submitted' });
    await start(id);
    expect((await board.get('game', id)).attempts).toBeUndefined();
  });
});

describe('stopping a runner', () => {
  /** An agent that works until it is stopped. */
  const endless =
    (stop: StopSwitch): typeof runCapture =>
    async (_command, _args, _cwd, _shell, _input, options) => {
      setTimeout(() => stop.stop(), 20);
      await new Promise((resolve) => options!.signal!.addEventListener('abort', resolve));
      return { exitCode: 1, stdout: 'half an ans' };
    };

  it('gives the work back, free of charge, and starts nothing more', async () => {
    const task = await board.post('game', user, { title: 'Long', to: 'Codex' });
    await ex.post('game', 'user', 'Hi', { to: 'Codex' });
    const stop = new StopSwitch();
    const { jobs } = await runnerCommand(env, { apply: true, stop }, endless(stop));
    expect(jobs).toHaveLength(1);
    expect(jobs[0]!.outcome!.posted).toMatch(/^stopped; the message waits for Codex again/);
    const next = new StopSwitch();
    await ex.ack('game', 1, 'Codex');
    await runnerCommand(env, { apply: true, stop: next }, endless(next));
    await next.idle();
    const back = await board.get('game', task.id);
    expect([back.state, back.attempts]).toEqual(['submitted', undefined]);
    expect((await pulse.read('game')).runs[`task ${task.id}`]!.ended).toBeDefined();
    await board.claim('game', { name: 'Codex' }, task.id);
    expect((await board.get('game', task.id)).attempts).toBeUndefined();
  });

  it('tells a hub too', async () => {
    const key = (await new Identities(env).newKey('Codex')).key;
    const worker = resolveEnvironment({ homeDir: path.join(home, 'other'), platform: 'linux' });
    await fs.mkdir(worker.dataDir, { recursive: true });
    const run = { agent: 'claude', cwd: home, write: false, remote: false };
    await fs.writeFile(workerConfigFile(worker), JSON.stringify({ hub: 'http://127.0.0.1:8765/mcp', run }));
    const handler = createHttpMcpHandler({ env, version: 'test', port: 8765, onApprovalRequest: () => {} });
    const connect = (url: string, k: string) => connectHub(url, k, (u, init) => handler.handle(new Request(u, init)));
    for (const kind of ['message', 'task'] as const) {
      const id =
        kind === 'task'
          ? (await board.post('game', user, { title: 'Long', to: 'Codex' })).id
          : (await ex.post('game', 'user', 'Hi', { to: 'Codex' })).id;
      const stop = new StopSwitch();
      const { jobs } = await hubRunnerCommand(worker, { apply: true, key, stop }, endless(stop), connect);
      expect(jobs[0]).toMatchObject({ kind, id, outcome: { posted: expect.stringMatching(/waits for Codex again/) } });
      if (kind === 'task') expect((await board.get('game', id)).state).toBe('submitted');
      else {
        expect((await ex.read('game'))[0]!.ackedBy).toBeUndefined();
        await ex.ack('game', id, 'Codex');
      }
    }
  });

  it('ends the agent process', async () => {
    const stop = new StopSwitch();
    const began = Date.now();
    setTimeout(() => stop.stop(), 300);
    const script = path.join(home, 'wait.mjs');
    await fs.writeFile(script, 'setInterval(() => {}, 1000);');
    const run = await runCapture(process.execPath, [script], home, false, '', { signal: stop.signal });
    expect(run.exitCode).not.toBe(0);
    expect(Date.now() - began).toBeLessThan(10_000);
  });
});

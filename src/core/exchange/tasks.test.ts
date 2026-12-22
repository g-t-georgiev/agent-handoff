import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vite-plus/test';
import { resolveEnvironment } from '../env.ts';
import { Exchange } from './exchange.ts';
import { TaskBoard } from './tasks.ts';

let home: string;
let ex: Exchange;
let board: TaskBoard;
const user = { name: 'user', admin: true };
const claude = { name: 'Claude' };
const codex = { name: 'Codex' };

beforeEach(async () => {
  home = await fs.mkdtemp(path.join(os.tmpdir(), 'agent-handoff-tasks-'));
  ex = new Exchange(resolveEnvironment({ homeDir: home, platform: 'linux' }));
  board = new TaskBoard(ex);
});
afterEach(async () => {
  await fs.rm(home, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
});

describe('task board', () => {
  it('runs a task from submitted to completed with pinned result files', async () => {
    const task = await board.post('game', user, { title: 'Model the drift car', text: 'Low poly', to: 'Claude' });
    expect(task).toMatchObject({ id: 1, state: 'submitted', from: 'user', to: 'Claude' });
    await expect(board.claim('game', codex, 1)).rejects.toThrow(/meant for Claude/);
    expect((await board.claim('game', claude, 1)).state).toBe('working');
    await ex.put('game', 'car.glb', new Uint8Array([1]));
    const done = await board.update('game', claude, 1, { state: 'completed', note: 'done', files: ['car.glb'] });
    expect(done).toMatchObject({ state: 'completed', owner: 'Claude', files: [{ name: 'car.glb', version: 1 }] });
    // A later version of the file does not change what the task points at.
    await ex.put('game', 'car.glb', new Uint8Array([2]));
    expect((await board.get('game', 1)).files).toEqual([{ name: 'car.glb', version: 1 }]);
    expect(done.history.map((e) => e.state)).toEqual(['submitted', 'working', 'completed']);
    await expect(board.update('game', claude, 1, { state: 'failed' })).rejects.toThrow(/closed/);
  });

  it('keeps the tier a task was posted with, in lowercase, and refuses malformed tiers', async () => {
    const task = await board.post('game', user, { title: 'Plan the netcode', tier: ' Heavy ' });
    expect(task.tier).toBe('heavy');
    expect((await board.post('game', user, { title: 'No tier' })).tier).toBeUndefined();
    await expect(board.post('game', user, { title: 'Bad', tier: 'very heavy!' })).rejects.toThrow(/A tier is a name/);
  });

  it('takes progress from the agent working on a task, and starts it over on a new attempt', async () => {
    await board.post('game', user, { title: 'HUD', to: 'Claude' });
    await expect(board.progress('game', claude, 1, { step: 1 })).rejects.toThrow(/claim it first/);
    await board.claim('game', claude, 1);
    await expect(board.progress('game', codex, 1, { step: 1 })).rejects.toThrow(/Only the agent working/);
    await expect(board.progress('game', claude, 1, {})).rejects.toThrow(/Report a step/);
    await expect(board.progress('game', claude, 1, { step: 5, steps: 3 })).rejects.toThrow(
      /step is a whole number from 0 to 3/,
    );
    await board.progress('game', claude, 1, { steps: 3, note: 'Plan: layout,\n speed, polish' });
    const now = await board.progress('game', claude, 1, { step: 1, steps: 3, note: 'Layout done' });
    expect(now.progress?.map((p) => p.note)).toEqual(['Plan: layout, speed, polish', 'Layout done']);
    expect(now.progress?.at(-1)).toMatchObject({ step: 1, steps: 3, by: 'Claude' });
    await board.update('game', user, 1, { state: 'submitted' });
    expect((await board.get('game', 1)).progress).toBeUndefined();
  });

  it('lets exactly one of several agents win a claim', async () => {
    await board.post('game', user, { title: 'Anyone' });
    const agents = ['A', 'B', 'C', 'D'].map((name) => ({ name }));
    const results = await Promise.allSettled(agents.map((a) => board.claim('game', a, 1)));
    expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
    expect(results.filter((r) => r.status === 'rejected')).toHaveLength(3);
  });

  it('enforces who may move a task', async () => {
    await board.post('game', claude, { title: 'Review the track', to: 'Codex' });
    await expect(board.update('game', codex, 1, { state: 'completed' })).rejects.toThrow(/claim it first/);
    await expect(board.update('game', claude, 1, { state: 'rejected' })).rejects.toThrow(/meant for/);
    await expect(board.update('game', codex, 1, { state: 'canceled' })).rejects.toThrow(/only Claude/);
    await expect(board.update('game', codex, 1, { state: 'submitted' })).rejects.toThrow(/only the user/);
    await board.claim('game', codex, 1);
    await expect(board.update('game', claude, 1, { state: 'completed' })).rejects.toThrow(/only Codex/);
    expect((await board.update('game', codex, 1, { state: 'input-required', note: 'Which track?' })).state).toBe(
      'input-required',
    );
    await expect(board.claim('game', claude, 1)).rejects.toThrow(/Codex has it/);
    await board.claim('game', codex, 1);
    await expect(board.update('game', codex, 1, { state: 'completed', files: ['missing.md'] })).rejects.toThrow(
      /put it there first/,
    );
    await board.update('game', codex, 1, { state: 'failed', note: 'no track' });
    // The user reopens it; then anyone it is meant for may claim again.
    expect((await board.update('game', user, 1, { state: 'submitted' })).owner).toBeUndefined();
    expect((await board.claim('game', codex, 1)).owner).toBe('Codex');
    expect((await board.update('game', claude, 1, { state: 'canceled' })).state).toBe('canceled');
  });

  it('lets the addressed agent reject, filters, and redacts text going out', async () => {
    await board.post('game', user, { title: 'Use key ghp_abcdefghijklmnopqrstuvwxyz0123456789', to: 'Codex' });
    await board.post('game', user, { title: 'Second' });
    await board.update('game', codex, 1, { state: 'rejected', note: 'not mine' });
    expect((await board.list('game', { open: true })).map((t) => t.id)).toEqual([2]);
    expect((await board.list('game', { to: 'codex' })).map((t) => t.id)).toEqual([1]);
    expect((await board.list('game', { state: 'rejected' }))[0]?.title).toContain('[REDACTED:');
    const raw = await fs.readFile(path.join(home, '.agent-handoff', 'exchange', 'game', 'tasks.jsonl'), 'utf8');
    expect(raw.trim().split('\n')).toHaveLength(3);
    await expect(board.post('game', user, { title: ' ' })).rejects.toThrow(/title/);
    await expect(board.get('game', 9)).rejects.toThrow(/No task 9/);
  });
});

import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vite-plus/test';
import { resolveEnvironment, type Environment } from '../env.ts';
import { Exchange } from './exchange.ts';
import { ACTIVITY_KEPT, isStuck, OFFLINE_AFTER_MS, PulseStore, STUCK_AFTER_MS } from './pulse.ts';
import { buildRoom } from './room.ts';
import { TaskBoard } from './tasks.ts';

let home: string;
let env: Environment;
let ex: Exchange;
let board: TaskBoard;
let pulse: PulseStore;

beforeEach(async () => {
  home = await fs.mkdtemp(path.join(os.tmpdir(), 'agent-handoff-pulse-'));
  env = resolveEnvironment({ homeDir: home, platform: 'linux' });
  ex = new Exchange(env);
  board = new TaskBoard(ex);
  pulse = new PulseStore(ex);
});
afterEach(async () => {
  await fs.rm(home, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
});

describe('pulse', () => {
  it('keeps a run with its heartbeats and short, redacted activity lines', async () => {
    await pulse.start('game', { identity: 'Claude', agent: 'claude', kind: 'task', id: 1 });
    await pulse.beat('game', 'task', 1, [
      'editing src/ui/App.tsx',
      `running curl -H "x-api-key: sk-ant-api03-${'a'.repeat(40)}"`,
      'x'.repeat(400),
    ]);
    const run = (await pulse.read('game')).runs['task 1']!;
    expect(run.activity.map((a) => a.text)[0]).toBe('editing src/ui/App.tsx');
    expect(run.activity[1]!.text).not.toContain('sk-ant-api03');
    expect(run.activity[2]!.text.length).toBeLessThanOrEqual(160);
    for (let i = 0; i < 30; i++) await pulse.beat('game', 'task', 1, [`step ${i}`]);
    expect((await pulse.read('game')).runs['task 1']!.activity).toHaveLength(ACTIVITY_KEPT);

    await pulse.end('game', 'task', 1, 0);
    const ended = (await pulse.read('game')).runs['task 1']!;
    expect(ended).toMatchObject({ exitCode: 0 });
    // Beats after the end are ignored.
    await pulse.beat('game', 'task', 1, ['late']);
    expect((await pulse.read('game')).runs['task 1']!.activity.at(-1)!.text).toBe('step 29');
    expect(isStuck(ended, Date.parse(ended.beat) + STUCK_AFTER_MS * 10)).toBe(false);
    expect(isStuck({ ...ended, ended: undefined } as never, Date.parse(ended.beat) + STUCK_AFTER_MS + 1)).toBe(true);
  });

  it('records check-ins at most once a minute', async () => {
    await pulse.seen('game', 'Codex');
    const first = (await pulse.read('game')).seen.codex!;
    await pulse.seen('game', 'Codex');
    expect((await pulse.read('game')).seen.codex).toBe(first);
  });

  it('shows participants as working, reviewing, stuck or offline', async () => {
    await new TaskBoard(ex).post('game', { name: 'user' }, { title: 'HUD', to: 'Claude' });
    await board.claim('game', { name: 'Claude' }, 1);
    await pulse.start('game', { identity: 'Claude', agent: 'claude', kind: 'task', id: 1 });
    await pulse.seen('game', 'Codex');
    const state = await pulse.read('game');
    const at = (now: number) =>
      buildRoom({
        channel: 'game',
        messages: [{ id: 1, time: new Date(0).toISOString(), from: 'Codex', text: 'Here' } as never],
        tasks: [],
        files: [],
        identities: [],
        pulse: state,
        now,
      }).participants;
    const status = (now: number, name: string) => at(now).find((p) => p.name === name)?.status;
    const started = Date.parse(state.runs['task 1']!.beat);
    expect(status(started + 1000, 'Claude')).toBe('working');
    expect(status(started + STUCK_AFTER_MS + 1000, 'Claude')).toBe('stuck');
    expect(status(started + 1000, 'Codex')).toBe('idle');
    expect(status(started + OFFLINE_AFTER_MS + 1000, 'Codex')).toBe('offline');
  });
});

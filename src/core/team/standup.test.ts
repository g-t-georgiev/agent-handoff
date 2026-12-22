import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vite-plus/test';
import { postDue } from '../../cli/hub-standup.ts';
import { readAudit, setNotifyOptions } from '../exchange/audit.ts';
import { resolveEnvironment, type Environment } from '../env.ts';
import { Exchange } from '../exchange/exchange.ts';
import { Identities } from '../exchange/identities.ts';
import { PulseStore } from '../exchange/pulse.ts';
import { TaskBoard } from '../exchange/tasks.ts';
import { loadTeams } from './brief.ts';
import { parseTeam } from './check.ts';
import { buildStandup, postStandup } from './standup.ts';
import { TeamStore } from './store.ts';
import { recordUsage, usageEntry } from './usage.ts';

let home: string;
let env: Environment;
let ex: Exchange;
let board: TaskBoard;
let sent: string[];

beforeEach(async () => {
  home = await fs.mkdtemp(path.join(os.tmpdir(), 'agent-handoff-standup-'));
  env = resolveEnvironment({ homeDir: home, platform: 'linux' });
  ex = new Exchange(env);
  board = new TaskBoard(ex);
  sent = [];
  await fs.mkdir(env.dataDir, { recursive: true });
  await fs.writeFile(
    path.join(env.dataDir, 'hub.json'),
    JSON.stringify({ version: 1, notify: [{ url: 'https://ntfy.example/kart', format: 'ntfy', events: ['standup'] }] }),
  );
  setNotifyOptions({
    fetch: async (_url, init) => {
      sent.push(init.body as string);
      return new Response('', { status: 200 });
    },
  });
  const ids = new Identities(env);
  for (const name of ['Planner', 'Claude', 'Codex']) await ids.add(name, { channels: ['*'] });
  await new TeamStore(env).apply(
    parseTeam({
      version: 1,
      project: 'kart',
      channels: ['kart'],
      budget: { daily: { tokens: 10_000 } },
      members: {
        Lead: { identity: 'Planner', role: 'coordinator' },
        Builder: { identity: 'Claude', write: true },
        Helper: { identity: 'Codex', write: true },
      },
      lead: 'Lead',
    }).config!,
    { hash: 'h' },
  );
});
afterEach(async () => {
  setNotifyOptions({});
  await fs.rm(home, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
});

describe('standups', () => {
  it('sorts the board into done, in progress, in review and blocked, with budget', async () => {
    const user = { name: 'user' };
    await board.post('kart', user, { title: 'Lap timer', to: 'Claude' }); // 1: done
    await board.claim('kart', { name: 'Claude' }, 1);
    await board.update('kart', { name: 'Claude' }, 1, { state: 'completed' });
    await board.post('kart', user, { title: 'HUD', to: 'Codex' }); // 2: in progress
    await board.claim('kart', { name: 'Codex' }, 2);
    await board.progress('kart', { name: 'Codex' }, 2, { step: 1, steps: 3, note: 'Layout' });
    await board.post('kart', user, { title: 'Drift', to: 'Claude' }); // 3: needs input
    await board.claim('kart', { name: 'Claude' }, 3);
    await board.update('kart', { name: 'Claude' }, 3, { state: 'input-required', note: 'Which car?' });
    await board.post('kart', user, { title: 'Menus', to: 'Codex', dependsOn: [3] }); // 4: waits
    await board.post('kart', user, { title: 'Netcode', to: 'Claude', reviewer: 'Codex' }); // 5: in review
    await board.claim('kart', { name: 'Claude' }, 5);
    await board.update('kart', { name: 'Claude' }, 5, { state: 'completed' });
    await board.post('kart', user, { title: 'Audio', to: 'Codex' }); // 7: stuck run
    await board.claim('kart', { name: 'Codex' }, 7);
    await new PulseStore(ex).start('kart', { identity: 'Codex', agent: 'claude', kind: 'task', id: 7 });
    await recordUsage(
      ex,
      'kart',
      usageEntry({ kind: 'task', id: 1, identity: 'Claude', agent: 'claude', durationMs: 1 }, { input: 4000 }),
    );

    const team = (await loadTeams(env)).teams[0]!;
    const standup = await buildStandup(ex, team, { now: new Date(Date.now() + 5 * 60_000) });
    expect(standup.done.map((i) => i.id)).toEqual([1]);
    expect(standup.inProgress).toEqual([expect.objectContaining({ id: 2, who: 'Codex', note: 'step 1 of 3: Layout' })]);
    expect(standup.inReview).toEqual([expect.objectContaining({ id: 5, note: 'review #6 by Codex' })]);
    expect(standup.blocked.map((i) => [i.id, i.note])).toEqual([
      [3, 'needs input: Which car?'],
      [4, 'waits for #3'],
      [7, expect.stringMatching(/^no heartbeat since \d\d:\d\d UTC$/)],
    ]);
    expect(standup.usage).toEqual({ used: 4000, limit: 10_000 });
    expect(standup.text).toContain('Blocked (3)');
    expect(standup.text).toContain('Budget: 4000 of 10k tokens used today');

    const id = await postStandup(ex, team, standup);
    const message = (await ex.read('kart')).find((m) => m.id === id)!;
    expect(message).toMatchObject({ from: 'agent-handoff', to: 'Planner' });
    expect(message.text).toContain('Standup for kart');
    expect(sent).toEqual(['agent-handoff · kart: standup: 1 done, 1 in progress, 1 in review, 3 blocked']);
  });

  it('posts each team once a day at the hub time', async () => {
    const before = new Date();
    before.setUTCHours(8, 59, 0, 0);
    expect(await postDue(env, 9, 0, before)).toEqual([]);
    const after = new Date(before.getTime() + 2 * 60_000);
    expect(await postDue(env, 9, 0, after)).toEqual(['kart']);
    expect(await postDue(env, 9, 0, new Date(after.getTime() + 60_000))).toEqual([]);
    expect((await readAudit(env.dataDir, { actions: ['standup'] })).length).toBe(1);
  });
});

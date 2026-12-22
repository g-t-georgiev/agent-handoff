import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vite-plus/test';
import { resolveEnvironment, type Environment } from '../env.ts';
import { Exchange } from '../exchange/exchange.ts';
import { Identities } from '../exchange/identities.ts';
import { buildRoom } from '../exchange/room.ts';
import { TaskBoard } from '../exchange/tasks.ts';
import { loadTeams } from './brief.ts';
import { parseTeam } from './check.ts';
import { policyFile, TeamStore } from './store.ts';
import {
  addUsage,
  budgetChecker,
  budgetState,
  cleanUsage,
  coordinatorOf,
  noticeOnce,
  overBudget,
  readUsage,
  recordUsage,
  reportBy,
  usageEntry,
} from './usage.ts';

let home: string;
let env: Environment;
let ex: Exchange;

const run = (identity: string, tokens: number, extra: Record<string, unknown> = {}) =>
  usageEntry(
    { kind: 'task', id: 1, identity, agent: 'claude', project: 'game', durationMs: 1000, ...extra },
    { input: tokens, output: 0 },
  );

beforeEach(async () => {
  home = await fs.mkdtemp(path.join(os.tmpdir(), 'agent-handoff-usage-'));
  env = resolveEnvironment({ homeDir: home, platform: 'linux' });
  ex = new Exchange(env);
  await fs.mkdir(env.dataDir, { recursive: true });
  await fs.writeFile(
    policyFile(env),
    JSON.stringify({
      version: 1,
      models: {
        'claude-medium': { vendor: 'claude', id: 'claude-sonnet-5-5', price: { input: 3, output: 15, cacheRead: 0.3 } },
      },
    }),
  );
  const ids = new Identities(env);
  for (const name of ['Planner', 'Claude', 'Codex']) await ids.add(name, { channels: ['*'] });
  await new TeamStore(env).apply(
    parseTeam({
      version: 1,
      project: 'game',
      channels: ['game'],
      tiers: { standard: { claude: 'claude-medium' } },
      budget: { daily: { tokens: 10_000 }, perTask: { standard: 3000 } },
      members: {
        Lead: { identity: 'Planner', role: 'coordinator' },
        Builder: { identity: 'Claude', budget: { daily: { tokens: 4000 } } },
        Helper: { identity: 'Codex' },
      },
    }).config!,
    { hash: 'h' },
  );
});
afterEach(async () => {
  await fs.rm(home, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
});

describe('usage', () => {
  it('counts input, output and cache writes, and estimates cost from the price table', async () => {
    expect(cleanUsage({ input: -1, output: 2.6, cost: Number.NaN })).toEqual({ output: 3 });
    expect(cleanUsage({})).toBeUndefined();
    expect(addUsage({ input: 1, cost: 0.5 }, { input: 2, output: 3 })).toEqual({ input: 3, output: 3, cost: 0.5 });
    const { policy } = await loadTeams(env);
    const estimated = usageEntry(
      { kind: 'task', id: 1, identity: 'Claude', agent: 'claude', alias: 'claude-medium', durationMs: 5 },
      { input: 1_000_000, output: 100_000, cacheRead: 2_000_000, cacheWrite: 1000 },
      policy,
    );
    // Cache reads are recorded but not counted against budgets.
    expect(estimated).toMatchObject({ tokens: 1_101_000, estimated: true });
    expect(estimated.cost).toBeCloseTo(3 + 1.5 + 0.6 + 0.003);
    const reported = usageEntry(
      { kind: 'task', id: 1, identity: 'Claude', agent: 'claude', durationMs: 5 },
      {
        input: 10,
        cost: 0.01,
      },
    );
    expect(reported).toMatchObject({ cost: 0.01, tokens: 10 });
    expect(reported.estimated).toBeUndefined();
    const nothing = usageEntry({ kind: 'task', id: 1, identity: 'Claude', agent: 'codex', durationMs: 5 }, undefined);
    expect(nothing).toMatchObject({ tokens: 0, unknown: true });
  });

  it("refuses work over the project's, the member's or the task's budget", async () => {
    const team = (await loadTeams(env)).teams[0]!;
    const task = await new TaskBoard(ex).post(
      'game',
      { name: 'user' },
      { title: 'HUD', to: 'Claude', tier: 'standard' },
    );
    const check = async () =>
      overBudget(await budgetState(ex, team), team, { identity: 'Claude', channel: 'game', task });
    expect(await check()).toBeUndefined();

    await recordUsage(ex, 'game', run('Claude', 3000));
    expect(await check()).toMatch(/task #1 used its standard budget \(3,000 of 3,000 tokens\)/);
    // Another task of Builder's is still fine, until its daily budget runs out.
    const other = { identity: 'Claude', channel: 'game' };
    expect(overBudget(await budgetState(ex, team), team, other)).toBeUndefined();
    await recordUsage(ex, 'game', run('Claude', 1000, { id: 2 }));
    expect(overBudget(await budgetState(ex, team), team, other)).toMatch(/Builder used its daily budget/);
    // Yesterday does not count.
    const yesterday = { ...run('Codex', 50_000), time: new Date(Date.now() - 86_400_000).toISOString() };
    await recordUsage(ex, 'game', yesterday);
    expect(overBudget(await budgetState(ex, team), team, { identity: 'Codex', channel: 'game' })).toBeUndefined();
    await recordUsage(ex, 'game', run('Codex', 6000, { id: 3 }));
    expect(overBudget(await budgetState(ex, team), team, { identity: 'Codex', channel: 'game' })).toMatch(
      /game used its daily budget \(10,000 of 10,000 tokens\)/,
    );
    // Outside the team there are no budgets.
    expect(await budgetChecker(ex, [team])({ identity: 'Codex', channel: 'elsewhere' })).toBeUndefined();
    expect(await budgetChecker(ex, [team])({ identity: 'Stranger', channel: 'game' })).toBeUndefined();
  });

  it('tells the coordinator once a day, and reports by member, tier, model or day', async () => {
    const team = (await loadTeams(env)).teams[0]!;
    expect(coordinatorOf(team)).toBe('Planner');
    expect(await noticeOnce(ex, 'game', 'task 1', 'Planner', 'Task #1 was not started.')).toBe(true);
    expect(await noticeOnce(ex, 'game', 'task 1', 'Planner', 'Task #1 was not started.')).toBe(false);
    expect(await noticeOnce(ex, 'game', 'task 1', 'Planner', 'again', new Date(Date.now() + 86_400_000))).toBe(true);
    const messages = await ex.read('game');
    expect(messages.map((m) => [m.from, m.to, m.text])).toEqual([
      ['agent-handoff', 'Planner', 'Task #1 was not started.'],
      ['agent-handoff', 'Planner', 'again'],
    ]);
    const room = buildRoom({ channel: 'game', messages, tasks: [], files: [], identities: [] });
    expect(room.participants.map((p) => [p.name, p.unread])).toEqual([
      ['user', 0],
      ['Planner', 2],
    ]);

    await recordUsage(ex, 'game', run('Claude', 100, { member: 'Builder', tier: 'standard', model: 'm1' }));
    await recordUsage(ex, 'game', run('Claude', 50, { member: 'Builder', tier: 'light', model: 'm2' }));
    await recordUsage(
      ex,
      'game',
      usageEntry({ kind: 'task', id: 4, identity: 'Codex', agent: 'codex', durationMs: 1 }, undefined),
    );
    await fs.appendFile(path.join(ex.channelDir('game'), 'usage.jsonl'), 'not json\n');
    const entries = await readUsage(ex, 'game');
    expect(entries).toHaveLength(3);
    expect(reportBy(entries, 'member').map((r) => [r.key, r.runs, r.tokens, r.unknown])).toEqual([
      ['Builder', 2, 150, 0],
      ['Codex', 1, 0, 1],
    ]);
    expect(reportBy(entries, 'tier').map((r) => r.key)).toEqual(['standard', 'light', '(no tier)']);
    expect(reportBy(entries, 'model').map((r) => r.key)).toEqual(['m1', 'm2', '(default model)']);
    expect(reportBy(entries, 'day')).toHaveLength(1);
  });
});

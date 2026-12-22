import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vite-plus/test';
import { resolveEnvironment, type Environment } from '../env.ts';
import { Exchange } from '../exchange/exchange.ts';
import { Identities } from '../exchange/identities.ts';
import { loadTeams } from './brief.ts';
import { parseTeam } from './check.ts';
import { TaskBoard } from '../exchange/tasks.ts';
import { logRouting, modelUnavailable, readRouting, routeWork, tierOf, withModel } from './route.ts';
import { prepareTask } from './tasks.ts';
import { policyFile, TeamStore } from './store.ts';

let home: string;
let env: Environment;

beforeEach(async () => {
  home = await fs.mkdtemp(path.join(os.tmpdir(), 'agent-handoff-route-'));
  env = resolveEnvironment({ homeDir: home, platform: 'linux' });
  await fs.mkdir(env.dataDir, { recursive: true });
  await fs.writeFile(
    policyFile(env),
    JSON.stringify({
      version: 1,
      models: {
        'claude-small': { vendor: 'claude', id: 'claude-haiku-5-5' },
        'claude-medium': { vendor: 'claude', id: 'claude-sonnet-5-5' },
        'claude-large': { vendor: 'claude', id: 'claude-opus-5-5', fallback: 'claude-medium' },
        'gpt-large': { vendor: 'openai', id: 'gpt-5.5', effort: 'high' },
      },
    }),
  );
  const ids = new Identities(env);
  for (const name of ['Claude', 'Codex', 'Gemini']) await ids.add(name, { channels: ['*'] });
  await new TeamStore(env).apply(
    parseTeam({
      version: 1,
      project: 'game',
      channels: ['game'],
      tiers: {
        light: { claude: 'claude-small' },
        heavy: { claude: 'claude-large', openai: 'gpt-large' },
      },
      members: {
        Builder: { identity: 'Claude', tiers: ['light', 'heavy'] },
        Helper: { identity: 'Codex', tiers: ['heavy'] },
        Docs: { identity: 'Gemini' },
      },
      review: { heavy: { by: 'Builder', tier: 'light' }, light: 'Helper' },
    }).config!,
    { hash: 'h' },
  );
});
afterEach(async () => {
  await fs.rm(home, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
});

describe('model routing', () => {
  it('turns a tier into the model and fallbacks the project and hub policy name for the vendor', async () => {
    const teams = await loadTeams(env);
    expect(routeWork(teams, { identity: 'Claude', agent: 'claude', channel: 'game', tier: 'heavy' })).toEqual({
      route: {
        project: 'game',
        member: 'Builder',
        tier: 'heavy',
        choice: { alias: 'claude-large', model: 'claude-opus-5-5' },
        fallbacks: [{ alias: 'claude-medium', model: 'claude-sonnet-5-5' }],
      },
    });
    const codex = routeWork(teams, { identity: 'Codex', agent: 'codex', channel: 'game', tier: 'heavy' });
    expect('route' in codex && codex.route.choice).toEqual({ alias: 'gpt-large', model: 'gpt-5.5', effort: 'high' });
  });

  it('refuses a tier the member may not run, a tier the project lacks, or one without the vendor', async () => {
    const teams = await loadTeams(env);
    const refused = (identity: string, agent: 'claude' | 'codex' | 'gemini', tier: string) => {
      const decided = routeWork(teams, { identity, agent, channel: 'game', tier });
      return 'refused' in decided ? decided.refused : undefined;
    };
    expect(refused('Codex', 'codex', 'light')).toMatch(/Helper may not run light tasks in game/);
    expect(refused('Claude', 'claude', 'huge')).toMatch(/game has no tier huge \(its tiers: light, heavy\)/);
    expect(refused('Gemini', 'gemini', 'heavy')).toMatch(/heavy tier of game has no google model for Docs/);
  });

  it('runs a review on the tier set for it, and never refuses one', async () => {
    const teams = await loadTeams(env);
    const board = new TaskBoard(new Exchange(env));
    const reviewed = async (to: string, tier: string) => {
      const task = await board.post(
        'game',
        { name: 'user' },
        prepareTask(teams.teams, 'game', { title: 'x', to, tier }),
      );
      await board.claim('game', { name: to }, task.id);
      const { inReview } = await board.update('game', { name: to }, task.id, { state: 'completed' });
      return board.get('game', inReview!);
    };
    const route = (identity: string, agent: 'claude' | 'codex' | 'gemini', task: Parameters<typeof tierOf>[0]) => {
      const decided = routeWork(teams, { identity, agent, channel: 'game', ...tierOf(task) });
      expect(decided).toHaveProperty('route');
      return 'route' in decided ? decided.route : undefined;
    };
    // Set for the tier: a heavy result, checked on light.
    const heavy = await reviewed('Codex', 'heavy');
    expect([heavy.to, heavy.tier]).toEqual(['Claude', 'heavy']);
    expect(route('Claude', 'claude', heavy)).toMatchObject({ tier: 'light', choice: { alias: 'claude-small' } });
    // The task's own tier, or the nearest the reviewer has a model for.
    const light = await reviewed('Claude', 'light');
    expect(light.to).toBe('Codex');
    expect(route('Codex', 'codex', light)).toMatchObject({
      tier: 'heavy',
      choice: { alias: 'gpt-large' },
      note: expect.stringMatching(/no light model/),
    });
    expect(route('Claude', 'claude', light)?.choice?.alias).toBe('claude-small');
    const none = route('Gemini', 'gemini', light);
    expect([none?.choice, none?.note]).toEqual([undefined, expect.stringMatching(/default model/)]);
  });

  it('leaves the CLI default when there is no tier, or no team for the agent', async () => {
    const teams = await loadTeams(env);
    const untiered = routeWork(teams, { identity: 'Claude', agent: 'claude', channel: 'game' });
    expect('route' in untiered && untiered.route).toMatchObject({ member: 'Builder', fallbacks: [] });
    expect('route' in untiered && untiered.route.choice).toBeUndefined();
    const elsewhere = routeWork(teams, { identity: 'Claude', agent: 'claude', channel: 'other', tier: 'heavy' });
    expect('route' in elsewhere && elsewhere.route.note).toMatch(/no team in other/);
  });

  it('starts each CLI on the model, and knows when a model is missing', () => {
    const big = { alias: 'x', model: 'm-1', effort: 'high' as const };
    expect(withModel('claude', ['-p'], big)).toEqual(['--model', 'm-1', '-p']);
    expect(withModel('gemini', ['-p', 'go'], big)).toEqual(['-m', 'm-1', '-p', 'go']);
    expect(withModel('codex', ['exec', '--sandbox', 'read-only', '-'], big)).toEqual([
      'exec',
      '-m',
      'm-1',
      '-c',
      'model_reasoning_effort="high"',
      '--sandbox',
      'read-only',
      '-',
    ]);
    expect(withModel('claude', ['-p'], undefined)).toEqual(['-p']);
    expect(modelUnavailable('Error: model claude-opus-5-5 is not available on your plan')).toBe(true);
    expect(modelUnavailable('API Error: 404 {"error":{"message":"model: gpt-5.5 not found"}}')).toBe(true);
    expect(modelUnavailable('The tests failed: 3 not found')).toBe(false);
  });

  it('keeps a routing log per channel', async () => {
    const exchange = new Exchange(env);
    await logRouting(exchange, 'game', {
      kind: 'task',
      id: 1,
      identity: 'Claude',
      agent: 'claude',
      tier: 'heavy',
      alias: 'claude-medium',
      model: 'claude-sonnet-5-5',
      fellBackFrom: 'claude-large',
      attempts: 2,
      exitCode: 0,
      outcome: 'done',
    });
    const [entry] = await readRouting(exchange, 'game');
    expect(entry).toMatchObject({ tier: 'heavy', alias: 'claude-medium', fellBackFrom: 'claude-large', attempts: 2 });
    expect(await readRouting(exchange, 'empty')).toEqual([]);
  });
});

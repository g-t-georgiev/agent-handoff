import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vite-plus/test';
import { resolveEnvironment, type Environment } from '../env.ts';
import { Exchange } from '../exchange/exchange.ts';
import { Identities } from '../exchange/identities.ts';
import { BOARD_ACTOR, TaskBoard } from '../exchange/tasks.ts';
import { reportWork, workFor } from '../exchange/work.ts';
import { loadTeams, type LoadedTeam } from './brief.ts';
import { parseTeam } from './check.ts';
import { policyFile, TeamStore } from './store.ts';
import { offeredTo, prepareTask, retryFor } from './tasks.ts';

let home: string;
let env: Environment;
let ex: Exchange;
let board: TaskBoard;
let teams: LoadedTeam[];
const user = { name: 'user', admin: true };

beforeEach(async () => {
  home = await fs.mkdtemp(path.join(os.tmpdir(), 'agent-handoff-team-tasks-'));
  env = resolveEnvironment({ homeDir: home, platform: 'linux' });
  await fs.mkdir(env.dataDir, { recursive: true });
  await fs.writeFile(
    policyFile(env),
    JSON.stringify({
      version: 1,
      models: {
        small: { vendor: 'claude', id: 'claude-haiku-5-5' },
        medium: { vendor: 'claude', id: 'claude-sonnet-5-5' },
        large: { vendor: 'claude', id: 'claude-opus-5-5' },
      },
    }),
  );
  const ids = new Identities(env);
  for (const name of ['Planner', 'Claude', 'Codex', 'Gemini']) await ids.add(name, { channels: ['*'] });
  await new TeamStore(env).apply(
    parseTeam({
      version: 1,
      project: 'game',
      channels: ['game'],
      tiers: { light: { claude: 'small' }, standard: { claude: 'medium' }, heavy: { claude: 'large' } },
      members: {
        Lead: { identity: 'Planner', kind: 'connector', role: 'coordinator' },
        Builder: { identity: 'Claude', skills: ['ui', 'physics'], tiers: ['light', 'standard'] },
        Helper: { identity: 'Codex', skills: ['ui'] },
        Reviewer: { identity: 'Gemini', skills: ['review'] },
      },
      review: { light: null, standard: 'Reviewer', heavy: 'Reviewer' },
      escalation: { retryUp: 1, maxAttempts: 2 },
    }).config!,
    { hash: 'h' },
  );
  ex = new Exchange(env);
  board = new TaskBoard(ex);
  teams = (await loadTeams(env)).teams;
});
afterEach(async () => {
  await fs.rm(home, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
});

describe('the task model of a team', () => {
  it('fills in the project and reviewer, and refuses what the configuration does not allow', () => {
    expect(prepareTask(teams, 'game', { title: 'HUD', to: 'Builder', tier: 'standard' })).toEqual({
      title: 'HUD',
      to: 'Claude',
      tier: 'standard',
      project: 'game',
      reviewer: 'Gemini',
    });
    expect(prepareTask(teams, 'game', { title: 'Typo', tier: 'light' })).not.toHaveProperty('reviewer');
    expect(() => prepareTask(teams, 'game', { title: 'X', to: 'Claude', tier: 'heavy' })).toThrow(
      /Builder may not run heavy tasks/,
    );
    expect(() => prepareTask(teams, 'game', { title: 'X', tier: 'huge' })).toThrow(/no tier huge/);
    expect(() => prepareTask(teams, 'game', { title: 'X', skill: 'audio' })).toThrow(
      /No member of game has the skill audio/,
    );
    expect(() => prepareTask(teams, 'game', { title: 'X', reviewer: 'Nobody' })).toThrow(/not a member/);
    expect(prepareTask(teams, 'other', { title: 'X', tier: 'whatever' })).toEqual({ title: 'X', tier: 'whatever' });
  });

  it('runs a plan: dependent subtasks are held and released in order, and a reviewer gates the result', async () => {
    const plan = await board.post('game', { name: 'Planner' }, { title: 'Build the HUD' });
    const post = (title: string, dependsOn: number[] = []) =>
      board.post(
        'game',
        { name: 'Planner' },
        prepareTask(teams, 'game', {
          title,
          to: 'Claude',
          tier: 'standard',
          parent: plan.id,
          dependsOn,
          criteria: ['The speed shows in km/h'],
        }),
      );
    const layout = await post('Lay out the HUD');
    const speed = await post('Show the speed', [layout.id]);
    const polish = await post('Polish', [layout.id, speed.id]);
    expect(speed.held).toEqual([layout.id]);
    expect(polish.held).toEqual([layout.id, speed.id]);
    await expect(board.claim('game', { name: 'Claude' }, speed.id)).rejects.toThrow(/waits for #2/);
    const offered = async () => (await workFor(ex, { name: 'Claude', channels: ['*'] }, new Map())).map((i) => i.id);
    expect(await offered()).toEqual([layout.id]);

    // Done, but reviewed: it stays working, in review, and the reviewer gets a review subtask.
    await board.claim('game', { name: 'Claude' }, layout.id);
    const inReview = await board.update('game', { name: 'Claude' }, layout.id, {
      state: 'completed',
      note: 'Laid out',
    });
    expect(inReview).toMatchObject({ state: 'working', inReview: 5 });
    const review = await board.get('game', 5);
    expect(review).toMatchObject({ from: BOARD_ACTOR, to: 'Gemini', reviewOf: layout.id, parent: layout.id });
    expect(review.text).toContain('- [ ] The speed shows in km/h');
    expect((await board.get('game', speed.id)).held).toEqual([layout.id]);
    await board.claim('game', { name: 'Gemini' }, 5);
    await expect(board.update('game', { name: 'Gemini' }, 5, { state: 'completed' })).rejects.toThrow(
      /give the verdict/,
    );
    await expect(board.review('game', { name: 'Codex' }, layout.id, { approve: true })).rejects.toThrow(/Only Gemini/);

    const approved = await board.review('game', { name: 'Gemini' }, 5, { approve: true, note: 'Looks right' });
    expect(approved.state).toBe('completed');
    expect((await board.get('game', 5)).state).toBe('completed');
    // Released: the next step is offered, the last still waits.
    expect(await offered()).toEqual([speed.id]);
    expect((await board.get('game', polish.id)).held).toEqual([speed.id]);
  });

  it('offers a task meant for nobody to members with its skill, and only one wins it', async () => {
    const task = await board.post(
      'game',
      { name: 'Planner' },
      prepareTask(teams, 'game', { title: 'Menu', skill: 'ui' }),
    );
    expect(offeredTo(teams, 'game', 'Claude', task)).toBe(true);
    expect(offeredTo(teams, 'game', 'Codex', task)).toBe(true);
    expect(offeredTo(teams, 'game', 'Gemini', task)).toBe(false);
    const claims = await Promise.allSettled(['Claude', 'Codex'].map((name) => board.claim('game', { name }, task.id)));
    expect(claims.filter((c) => c.status === 'fulfilled')).toHaveLength(1);
    const physics = await board.post(
      'game',
      { name: 'Planner' },
      { title: 'Physics', skill: 'physics', tier: 'heavy', project: 'game' },
    );
    // Builder has the skill but may not run heavy work.
    expect(offeredTo(teams, 'game', 'Claude', physics)).toBe(false);
  });

  it('sends a rejected attempt back a tier higher, and to a coordinator after maxAttempts', async () => {
    const task = await board.post(
      'game',
      { name: 'Planner' },
      prepareTask(teams, 'game', { title: 'Speedometer', to: 'Claude', tier: 'light', reviewer: 'Reviewer' }),
    );
    const attempt = async () => {
      await board.claim('game', { name: 'Claude' }, task.id);
      const done = await board.update('game', { name: 'Claude' }, task.id, { state: 'completed' });
      const now = await board.get('game', task.id);
      return board.review('game', { name: 'Gemini' }, done.inReview!, {
        approve: false,
        note: 'Wrong units',
        retry: retryFor(teams, 'game', now)!,
      });
    };
    await expect(board.review('game', user, task.id, { approve: false })).rejects.toThrow(/not in review/);
    const first = await attempt();
    expect(first).toMatchObject({ state: 'submitted', to: 'Claude', tier: 'standard' });
    expect(first.history.at(-1)!.note).toMatch(
      /Rejected by Gemini: Wrong units\. Back to Claude for attempt 2 on tier standard/,
    );
    const second = await attempt();
    expect(second).toMatchObject({ state: 'input-required', attempts: 2 });
    expect(second.history.at(-1)!.note).toMatch(/2 of 2 attempts used; a coordinator decides/);
  });

  it('retries a run that failed on a team task, and gives a review verdict from what the reviewer printed', async () => {
    const task = await board.post(
      'game',
      { name: 'Planner' },
      prepareTask(teams, 'game', { title: 'Lap timer', to: 'Claude', tier: 'standard' }),
    );
    const job = {
      identity: 'Claude',
      agent: 'claude',
      channel: 'game',
      kind: 'task' as const,
      id: task.id,
      from: 'Planner',
    };
    const retry = (t: Parameters<typeof retryFor>[2], after: 'failed' | 'rejected') =>
      retryFor(teams, 'game', t, after);
    await board.claim('game', { name: 'Claude' }, task.id);
    const failed = await reportWork(ex, job, 1, 'Crashed', true, retry);
    expect(failed.posted).toMatch(/task failed; back to Claude for attempt 2/);
    // Builder may not run heavy work, so it stays on standard.
    expect((await board.get('game', task.id)).tier).toBe('standard');

    await board.claim('game', { name: 'Claude' }, task.id);
    expect((await reportWork(ex, job, 0, 'Timer done', true, retry)).posted).toMatch(/in review \(task #2\)/);
    const reviewJob = { ...job, identity: 'Gemini', agent: 'gemini', id: 2 };
    await board.claim('game', { name: 'Gemini' }, 2);
    expect((await reportWork(ex, reviewJob, 0, 'Looks fine to me.', true, retry)).posted).toBe(
      'review gave no verdict',
    );
    expect((await board.get('game', 2)).state).toBe('failed');
    expect((await board.get('game', task.id)).inReview).toBe(2);

    // The operator can still decide it by hand.
    const approved = await board.review('game', user, task.id, { approve: true });
    expect(approved.state).toBe('completed');
  });

  it('turns VERDICT: REJECT into a rejection with the reasons', async () => {
    const task = await board.post(
      'game',
      { name: 'Planner' },
      prepareTask(teams, 'game', { title: 'Lap timer', to: 'Claude', tier: 'standard' }),
    );
    await board.claim('game', { name: 'Claude' }, task.id);
    await board.update('game', { name: 'Claude' }, task.id, { state: 'completed' });
    await board.claim('game', { name: 'Gemini' }, 2);
    const job = {
      identity: 'Gemini',
      agent: 'gemini',
      channel: 'game',
      kind: 'task' as const,
      id: 2,
      from: BOARD_ACTOR,
    };
    const out = await reportWork(ex, job, 0, 'Criterion 1 fails: shows mph.\nVERDICT: REJECT', true, (t, after) =>
      retryFor(teams, 'game', t, after),
    );
    expect(out.posted).toBe('rejected task #1; back to Claude');
    const back = await board.get('game', task.id);
    expect(back).toMatchObject({ state: 'submitted', to: 'Claude' });
    expect(back.history.at(-1)!.note).toContain('Criterion 1 fails: shows mph.');
    expect(back.history.at(-1)!.note).not.toContain('VERDICT');
  });
});

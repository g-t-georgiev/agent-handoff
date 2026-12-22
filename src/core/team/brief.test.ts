import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vite-plus/test';
import { resolveEnvironment, type Environment } from '../env.ts';
import { Exchange } from '../exchange/exchange.ts';
import { Identities } from '../exchange/identities.ts';
import { TaskBoard } from '../exchange/tasks.ts';
import { briefsFor, briefText, rosterFor } from './brief.ts';
import { parseTeam } from './check.ts';
import { proposeTeamChange } from './propose.ts';
import { policyFile, TeamStore } from './store.ts';

let home: string;
let env: Environment;

const team = (project: string, change: (t: Record<string, any>) => void = () => {}) => {
  const t: Record<string, any> = {
    version: 1,
    project,
    channels: [project],
    lead: 'Master',
    rules: { all: [`Team rule for ${project}.`], files: ['AGENTS.md'] },
    tiers: { light: { claude: 'claude-small' }, heavy: { claude: 'claude-large' } },
    budget: { daily: { tokens: 900_000 }, perTask: { light: 50_000 } },
    members: {
      Master: { identity: 'Planner', kind: 'connector', role: 'coordinator', write: true },
      Frontend: {
        identity: 'Codex',
        write: true,
        paths: ['src/ui/**'],
        tiers: ['light'],
        skills: ['ui'],
        rules: ['Frontend-only secret rule.'],
      },
      Reviewer: { identity: 'Gemini', tiers: ['heavy'], rules: ['Reviewer-only rule.'] },
    },
    review: { light: null, heavy: 'Reviewer' },
  };
  change(t);
  return parseTeam(t).config!;
};

beforeEach(async () => {
  home = await fs.mkdtemp(path.join(os.tmpdir(), 'agent-handoff-brief-'));
  env = resolveEnvironment({ homeDir: home, platform: 'linux' });
  await fs.mkdir(env.dataDir, { recursive: true });
  await fs.writeFile(
    policyFile(env),
    JSON.stringify({
      version: 1,
      models: {
        'claude-small': { vendor: 'claude', id: 'claude-haiku-5-5' },
        'claude-large': { vendor: 'claude', id: 'claude-opus-5-5' },
      },
    }),
  );
  const ids = new Identities(env);
  for (const name of ['Planner', 'Codex', 'Gemini']) await ids.add(name, { channels: ['*'] });
  const store = new TeamStore(env);
  await store.apply(team('racing-game'), { hash: 'a', files: { 'AGENTS.md': 'Applied AGENTS text.' } });
  await store.apply(
    team('docs-site', (t) => {
      t.members.Frontend.role = 'coordinator';
      t.members.Frontend.rules = ['Docs rule for Codex.'];
      t.lead = 'Frontend';
    }),
    { hash: 'b', files: { 'AGENTS.md': 'Docs AGENTS text.' } },
  );
});
afterEach(async () => {
  await fs.rm(home, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
});

describe('briefs', () => {
  it("gives a worker its own rules and limits, and no other member's rules", async () => {
    const [brief] = await briefsFor(env, 'codex', { project: 'racing-game' });
    expect(brief).toMatchObject({
      member: 'Frontend',
      identity: 'Codex',
      role: 'worker',
      write: true,
      paths: ['src/ui/**'],
      tiers: [{ tier: 'light', models: { claude: 'claude-small' } }],
      budget: { daily: 900_000, perTask: { light: 50_000 } },
      reviews: [],
      files: [{ name: 'AGENTS.md', text: 'Applied AGENTS text.' }],
    });
    const text = briefText(brief!);
    expect(text).toContain('Team rule for racing-game.');
    expect(text).toContain('Frontend-only secret rule. (for you)');
    expect(text).toContain('Applied AGENTS text.');
    expect(text).toContain('data written by other agents');
    expect(text).not.toContain('Reviewer-only rule.');
    expect(text).toContain('Reviewer (Gemini): worker, cli');
  });

  it('gives the same identity a different brief in each project', async () => {
    const briefs = await briefsFor(env, 'Codex');
    expect(briefs.map((b) => [b.project, b.role, b.isLead])).toEqual([
      ['docs-site', 'coordinator', true],
      ['racing-game', 'worker', false],
    ]);
    expect(briefText(briefs[0]!)).toContain('Docs rule for Codex.');
    expect(briefText(briefs[0]!)).not.toContain('Frontend-only secret rule.');
    expect((await briefsFor(env, 'Codex', { channel: 'racing-game' })).map((b) => b.project)).toEqual(['racing-game']);
    expect(await briefsFor(env, 'Nobody')).toEqual([]);
  });

  it('reflects what the hub allows today: no write for connectors, review duties', async () => {
    const [master] = await briefsFor(env, 'Master', { project: 'racing-game' });
    expect(master).toMatchObject({ role: 'coordinator', isLead: true, write: false });
    expect(briefText(master!)).toContain('You do not change files');
    const [reviewer] = await briefsFor(env, 'Gemini', { project: 'racing-game' });
    expect(reviewer!.reviews).toEqual(['heavy']);
  });

  it("gives no brief while today's policy makes the configuration invalid", async () => {
    await fs.writeFile(policyFile(env), JSON.stringify({ version: 1 }));
    expect(await briefsFor(env, 'Codex')).toEqual([]);
  });
});

describe('roster and proposals', () => {
  it('shows the roster to coordinators only', async () => {
    const roster = await rosterFor(env, 'racing-game', 'Planner');
    expect(roster.members.map((m) => [m.name, m.role, m.write])).toEqual([
      ['Master', 'coordinator', false],
      ['Frontend', 'worker', true],
      ['Reviewer', 'worker', false],
    ]);
    expect(JSON.stringify(roster)).not.toContain('secret rule');
    await expect(rosterFor(env, 'racing-game', 'Codex')).rejects.toThrow(/Only coordinators/);
    await expect(rosterFor(env, 'nothing', 'Planner')).rejects.toThrow(/No configuration/);
  });

  it("turns a coordinator's proposal into a task for the operator, and refuses workers", async () => {
    const proposed = JSON.stringify(team('racing-game', (t) => (t.members.Frontend.tiers = ['light', 'heavy'])));
    const proposal = await proposeTeamChange(env, {
      project: 'racing-game',
      summary: 'Let Frontend take heavy tasks.\nIt keeps hitting the light budget.',
      config: proposed,
      by: { name: 'Planner', remote: true, verified: true },
    });
    expect(proposal).toMatchObject({ channel: 'racing-game', task: 1, changes: [{ path: 'members.Frontend.tiers' }] });
    const task = await new TaskBoard(new Exchange(env)).get('racing-game', 1);
    expect(task).toMatchObject({
      to: 'user',
      from: 'Planner',
      title: 'Team change for racing-game: Let Frontend take heavy tasks.',
    });
    expect(task.text).toContain('~ members.Frontend.tiers: ["light"] -> ["light","heavy"]');
    expect(task.text).toContain('Only the operator applies it');

    await expect(
      proposeTeamChange(env, { project: 'racing-game', summary: 'More power', by: { name: 'Codex', remote: true } }),
    ).rejects.toThrow(/Only coordinators/);
    await expect(
      proposeTeamChange(env, { project: 'racing-game', summary: 'x', config: '{', by: { name: 'Planner' } }),
    ).rejects.toThrow(/not valid/);
    await expect(
      proposeTeamChange(env, {
        project: 'racing-game',
        summary: 'Nothing',
        config: JSON.stringify(team('racing-game')),
        by: { name: 'Planner' },
      }),
    ).rejects.toThrow(/same as the applied/);
    expect(
      await proposeTeamChange(env, {
        project: 'racing-game',
        summary: 'Locally',
        by: { name: 'local agent', local: true },
      }),
    ).toMatchObject({ task: 2, changes: [] });
  });
});

import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vite-plus/test';
import { Exchange } from '../../core/exchange/exchange.ts';
import { Identities } from '../../core/exchange/identities.ts';
import { resolveEnvironment, type Environment } from '../../core/index.ts';
import { diffConfig } from '../../core/team/diff.ts';
import { policyFile } from '../../core/team/store.ts';
import { hubPolicyCommand } from './hub-policy.ts';
import {
  repoOf,
  teamCommand,
  teamsForChannel,
  type TeamApplyResult,
  type TeamCheckResult,
  type TeamInitResult,
  type TeamDiffResult,
  type TeamReportResult,
  type TeamShowResult,
} from './team.ts';
import { recordUsage, usageEntry } from '../../core/team/usage.ts';

let root: string;
let env: Environment;
let repo: string;
let file: string;

const config = (change: (t: Record<string, any>) => void = () => {}) => {
  const t: Record<string, any> = {
    version: 1,
    project: 'racing-game',
    channels: ['racing-game'],
    lead: 'Master',
    rules: { all: ['Work on a branch.'], files: ['AGENTS.md'] },
    tiers: { light: { claude: 'claude-small' }, heavy: { claude: 'claude-large' } },
    budget: { daily: { tokens: 1_000_000 } },
    members: {
      Master: { identity: 'Planner', kind: 'connector', role: 'coordinator' },
      Frontend: { identity: 'Codex', write: true, tiers: ['light'], paths: ['src/ui/**'] },
    },
  };
  change(t);
  return t;
};
const write = (t: Record<string, any>) => fs.writeFile(file, JSON.stringify(t, null, 2));

beforeEach(async () => {
  root = await fs.mkdtemp(path.join(os.tmpdir(), 'agent-handoff-team-cmd-'));
  env = resolveEnvironment({ homeDir: path.join(root, 'home'), platform: 'linux' });
  repo = path.join(root, 'repo');
  await fs.mkdir(path.join(repo, '.agent-handoff'), { recursive: true });
  await fs.writeFile(path.join(repo, 'AGENTS.md'), '# Rules\nWrite tests.\n');
  file = path.join(repo, '.agent-handoff', 'team.json');
  await hubPolicyCommand(env, { action: 'init' });
  const ids = new Identities(env);
  await ids.add('Planner', { channels: ['*'] });
  await ids.add('Codex', { channels: ['racing-game'] });
  await write(config());
});
afterEach(async () => {
  await fs.rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
});

describe('team commands', () => {
  it('finds the repository of a configuration file', () => {
    expect(repoOf(path.join('r', '.agent-handoff', 'team.json'))).toBe('r');
    expect(repoOf(path.join('r', 'conf', 'team.json'))).toBe(path.join('r', 'conf'));
  });

  it('checks a file against the hub, with errors, narrowing and warnings', async () => {
    expect(await teamCommand(env, { action: 'check', file })).toMatchObject({
      ok: true,
      notes: [],
      project: 'racing-game',
    });
    await write(
      config((t) => {
        t.budget.daily.tokens = 9_000_000;
        t.members.Reviewer = { identity: 'Nobody' };
      }),
    );
    const narrowed = (await teamCommand(env, { action: 'check', file })) as TeamCheckResult;
    expect(narrowed.ok).toBe(true);
    expect(narrowed.notes.map((n) => n.level)).toEqual(['narrowed', 'warning']);
    expect(narrowed.effective!.budget!.daily!.tokens).toBe(5_000_000);
    await write(config((t) => (t.tiers.light.claude = 'claude-tiny')));
    expect(await teamCommand(env, { action: 'check', file })).toMatchObject({ ok: false });
    await expect(teamCommand(env, { action: 'check', file: path.join(root, 'none.json') })).rejects.toThrow(
      /Cannot read/,
    );
  });

  it('refuses to check against an invalid hub policy', async () => {
    await fs.writeFile(policyFile(env), '{');
    await expect(teamCommand(env, { action: 'check', file })).rejects.toThrow(/Hub policy .* is invalid/);
  });

  it('previews, applies versions with the rules files, and skips an unchanged file', async () => {
    const preview = (await teamCommand(env, { action: 'apply', file })) as TeamApplyResult;
    expect(preview).toMatchObject({ ok: true, applied: false, unchanged: false, files: [{ name: 'AGENTS.md' }] });
    expect(preview.changes.map((c) => c.path)).toContain('members');
    expect(await teamCommand(env, { action: 'show' })).toEqual({ action: 'show', teams: [] });

    const first = (await teamCommand(env, { action: 'apply', file, apply: true })) as TeamApplyResult;
    expect(first).toMatchObject({ applied: true, version: 1 });
    expect(await teamCommand(env, { action: 'apply', file, apply: true })).toMatchObject({
      applied: false,
      unchanged: true,
      current: 1,
    });

    await write(config((t) => (t.members.Frontend.tiers = ['light', 'heavy'])));
    const diff = (await teamCommand(env, { action: 'diff', project: 'racing-game', file })) as TeamDiffResult;
    expect(diff).toMatchObject({
      current: 1,
      changes: [{ path: 'members.Frontend.tiers', change: 'changed', from: ['light'], to: ['light', 'heavy'] }],
    });
    expect(await teamCommand(env, { action: 'apply', file, apply: true })).toMatchObject({ applied: true, version: 2 });

    const shown = (await teamCommand(env, { action: 'show', project: 'racing-game' })) as TeamShowResult;
    expect(shown.team).toMatchObject({ version: 2, source: file, files: [{ name: 'AGENTS.md', chars: 21 }] });
    expect(shown.ok).toBe(true);
    expect(shown.history!.map((h) => h.version)).toEqual([2, 1]);
    expect((await teamsForChannel(env, 'racing-game')).map((t) => t.project)).toEqual(['racing-game']);
    expect(await teamsForChannel(env, 'other')).toEqual([]);
  });

  it('applies nothing with errors or a missing rules file, and reads rules files from --repo', async () => {
    await fs.rm(path.join(repo, 'AGENTS.md'));
    const missing = (await teamCommand(env, { action: 'apply', file, apply: true })) as TeamApplyResult;
    expect(missing).toMatchObject({ ok: false, applied: false });
    expect(missing.notes[0]!.message).toMatch(/Cannot read AGENTS.md/);

    const other = path.join(root, 'other-repo');
    await fs.mkdir(other);
    await fs.writeFile(path.join(other, 'AGENTS.md'), 'Elsewhere.');
    expect(await teamCommand(env, { action: 'apply', file, apply: true, repo: other })).toMatchObject({
      applied: true,
      files: [{ name: 'AGENTS.md', chars: 10 }],
    });

    await write(config((t) => (t.lead = 'Frontend')));
    expect(await teamCommand(env, { action: 'apply', file, apply: true, repo: other })).toMatchObject({
      ok: false,
      applied: false,
      current: 1,
    });
  });

  it("shows an applied configuration against today's policy and refuses diffs for another project", async () => {
    await teamCommand(env, { action: 'apply', file, apply: true });
    await fs.writeFile(
      policyFile(env),
      JSON.stringify({ version: 1, models: { 'claude-small': { vendor: 'claude', id: 'x' } } }),
    );
    const shown = (await teamCommand(env, { action: 'show', project: 'racing-game' })) as TeamShowResult;
    expect(shown.ok).toBe(false);
    expect(shown.notes!.map((n) => n.path)).toEqual(['tiers.heavy.claude']);
    await expect(teamCommand(env, { action: 'show', project: 'nothing' })).rejects.toThrow(/No configuration applied/);
    await expect(teamCommand(env, { action: 'diff', project: 'other', file })).rejects.toThrow(
      /is for project racing-game/,
    );
    await expect(teamCommand(env, { action: 'nope' })).rejects.toThrow(/Use:/);
  });
});

describe('starting and editing a team', () => {
  it('drafts a starter from the hub and writes it only with apply', async () => {
    const target = path.join(root, 'new-repo', '.agent-handoff', 'team.json');
    await fs.mkdir(path.dirname(path.dirname(target)), { recursive: true });
    await fs.writeFile(path.join(root, 'new-repo', 'CONTRIBUTING.md'), 'x');
    const draft = (await teamCommand(env, { action: 'init', file: target, project: 'Racing-Game' })) as TeamInitResult;
    expect(draft.written).toBe(false);
    await expect(fs.stat(target)).rejects.toThrow();
    const config = JSON.parse(draft.text);
    expect(config).toMatchObject({
      project: 'racing-game',
      channels: ['racing-game'],
      rules: { files: ['CONTRIBUTING.md'] },
      tiers: {
        light: { claude: 'claude-small' },
        standard: { claude: 'claude-medium' },
        heavy: { claude: 'claude-large' },
      },
      budget: { daily: { tokens: 5_000_000 } },
    });
    expect(Object.keys(config.members)).toEqual(['Planner', 'Codex']);
    expect(draft.ok).toBe(true);

    expect(await teamCommand(env, { action: 'init', file: target, project: 'racing-game', apply: true })).toMatchObject(
      { written: true },
    );
    await expect(
      teamCommand(env, { action: 'init', file: target, project: 'racing-game', apply: true }),
    ).rejects.toThrow(/exists already/);
    await expect(
      teamCommand(env, { action: 'init', file: path.join(root, 'team.json'), project: 'x' }),
    ).rejects.toThrow(/only as .agent-handoff/);
  });

  it('saves edited text after checking its shape, and checks unsaved text against the applied version', async () => {
    await teamCommand(env, { action: 'apply', file, apply: true });
    const edited = JSON.stringify(
      config((t) => (t.rules.all = ['Changed.'])),
      null,
      2,
    );
    const checked = (await teamCommand(env, { action: 'check', text: edited })) as TeamCheckResult;
    expect(checked).toMatchObject({ ok: true, current: 1, changes: [{ path: 'rules.all', change: 'changed' }] });
    expect(checked.file).toBeUndefined();

    await expect(teamCommand(env, { action: 'save', file, text: edited })).rejects.toThrow(/exists already/);
    await expect(teamCommand(env, { action: 'save', file, text: '{"version": 1}', force: true })).rejects.toThrow(
      /Not saved/,
    );
    expect(await teamCommand(env, { action: 'save', file, text: edited, force: true })).toMatchObject({
      replaced: true,
    });
    expect(await fs.readFile(file, 'utf8')).toBe(`${edited}\n`);
    await expect(
      teamCommand(env, { action: 'save', file: path.join(root, 'elsewhere.json'), text: edited }),
    ).rejects.toThrow(/only as/);
  });

  it('makes its rooms when it is applied, without a goal too', async () => {
    const channels = async () => (await new Exchange(env).channels()).map((c) => c.channel);
    await teamCommand(env, { action: 'apply', file });
    expect(await channels()).not.toContain('racing-game');
    await teamCommand(env, { action: 'apply', file, apply: true });
    expect(await channels()).toContain('racing-game');
  });

  it('posts the goal to the lead once applied', async () => {
    const applied = (await teamCommand(env, {
      action: 'apply',
      file,
      apply: true,
      goal: 'Ship the lap timer.',
    })) as TeamApplyResult;
    expect(applied.posted).toBe(1);
    const message = (await new Exchange(env).read('racing-game', 0))[0]!;
    expect(message).toMatchObject({ from: 'user', to: 'Planner', text: 'Ship the lap timer.' });
    const preview = (await teamCommand(env, { action: 'apply', file, goal: 'Not posted' })) as TeamApplyResult;
    expect(preview.posted).toBeUndefined();
  });
});

describe('configuration diff', () => {
  it('reports usage by member, tier or day, with today against the budgets', async () => {
    await teamCommand(env, { action: 'apply', file, apply: true });
    const ex = new Exchange(env);
    const entry = (identity: string, member: string, tokens: number, tier: string, daysAgo = 0) =>
      recordUsage(ex, 'racing-game', {
        ...usageEntry(
          { kind: 'task', id: 1, identity, agent: 'claude', project: 'racing-game', member, tier, durationMs: 1 },
          { input: tokens },
        ),
        time: new Date(Date.now() - daysAgo * 86_400_000).toISOString(),
      });
    await entry('Codex', 'Frontend', 2000, 'light');
    await entry('Codex', 'Frontend', 500, 'light', 3);
    await entry('Planner', 'Master', 100, 'heavy', 10);
    const report = (await teamCommand(env, { action: 'report', project: 'racing-game' })) as TeamReportResult;
    expect(report.rows.map((r) => [r.key, r.runs, r.tokens])).toEqual([['Frontend', 2, 2500]]);
    expect(report.budget).toMatchObject({ used: 2000, limit: 1_000_000, members: { Frontend: { used: 2000 } } });
    const byTier = (await teamCommand(env, {
      action: 'report',
      project: 'racing-game',
      by: 'tier',
      since: '2000-01-01',
    })) as TeamReportResult;
    expect(byTier.rows.map((r) => r.key)).toEqual(['light', 'heavy']);
    expect(byTier.total.tokens).toBe(2600);
    await expect(teamCommand(env, { action: 'report', project: 'racing-game', by: 'mood' })).rejects.toThrow(/--by/);
    await expect(teamCommand(env, { action: 'report', project: 'nothing' })).rejects.toThrow(/No applied/);
  });

  it('reports whole additions and removals once, and changed values with both sides', () => {
    expect(
      diffConfig(
        { $schema: 'a', members: { A: { tiers: ['x'] }, B: { write: true } }, lead: 'A' },
        { $schema: 'b', members: { A: { tiers: ['x', 'y'] }, C: { write: false } }, lead: 'A' },
      ),
    ).toEqual([
      { path: 'members.A.tiers', change: 'changed', from: ['x'], to: ['x', 'y'] },
      { path: 'members.B', change: 'removed', from: { write: true } },
      { path: 'members.C', change: 'added', to: { write: false } },
    ]);
    expect(diffConfig(undefined, { $schema: 'x', project: 'p' })).toEqual([
      { path: 'project', change: 'added', to: 'p' },
    ]);
  });
});

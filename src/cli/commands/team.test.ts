import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vite-plus/test';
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
  type TeamDiffResult,
  type TeamShowResult,
} from './team.ts';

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
  await fs.rm(root, { recursive: true, force: true });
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

describe('configuration diff', () => {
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

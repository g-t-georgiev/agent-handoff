import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vite-plus/test';
import { resolveEnvironment, type Environment } from '../env.ts';
import type { IdentityView } from '../exchange/identities.ts';
import { checkTeam, checkTeamText, DEFAULT_POLICY, parsePolicy, parseTeam, type TeamCheck } from './check.ts';
import { hubPolicySchema, jsonSchemas, type HubPolicy, type TeamConfig } from './schema.ts';
import { hashText, loadPolicy, policyFile, readPolicy, TeamStore } from './store.ts';

const policy: HubPolicy = hubPolicySchema.parse({
  version: 1,
  models: {
    'claude-small': { vendor: 'claude', id: 'claude-haiku-5-5' },
    'claude-large': { vendor: 'claude', id: 'claude-opus-5-5', fallback: 'claude-small' },
    'openai-small': { vendor: 'openai', id: 'some-openai-model' },
  },
  ceilings: { daily: { tokens: 1_000_000 }, perTask: 500_000 },
});

const raw = {
  version: 1,
  project: 'racing-game',
  channels: ['racing-game'],
  lead: 'Master',
  rules: { all: ['Work on a branch.'], files: ['AGENTS.md'] },
  tiers: {
    light: { claude: 'claude-small', openai: 'openai-small' },
    heavy: { claude: 'claude-large' },
  },
  budget: { daily: { tokens: 800_000 }, perTask: { light: 50_000, heavy: 400_000 } },
  members: {
    Master: { identity: 'claude-ai-project', kind: 'connector', role: 'coordinator' },
    Frontend: { identity: 'codex-pc-a', paths: ['src/ui/**'], write: true, tiers: ['light'] },
    Reviewer: { identity: 'claude-reviewer', tiers: ['heavy'] },
  },
  review: { light: null, heavy: 'Reviewer' },
};

const team = (change: (t: Record<string, any>) => void = () => {}): TeamConfig => {
  const copy = structuredClone(raw) as Record<string, any>;
  change(copy);
  const parsed = parseTeam(copy);
  if (!parsed.config) throw new Error(JSON.stringify(parsed.notes));
  return parsed.config;
};
const levels = (check: TeamCheck) => check.notes.map((n) => `${n.level} ${n.path}`);
const identity = (name: string, channels: string[]): IdentityView => ({
  name,
  channels,
  hasKey: true,
  clients: [],
  created: '2026-12-01T00:00:00.000Z',
  trust: 'remote',
});

describe('team configuration schema', () => {
  it('accepts the example and fills in defaults', () => {
    const config = team();
    expect(config.members.Frontend).toMatchObject({ kind: 'cli', role: 'worker', skills: [], rules: [], write: true });
    expect(config.members.Reviewer!.write).toBe(false);
  });

  it('refuses unknown keys, bad names, paths outside the repository and other versions', () => {
    const paths = (value: unknown) => parseTeam(value).notes.map((n) => n.path);
    expect(paths({ ...raw, colour: 'red' })).toEqual(['(file)']);
    expect(paths({ ...raw, members: { Frontend: { identity: 'x', writes: true } } })).toEqual(['members.Frontend']);
    expect(paths({ ...raw, version: 2 })).toEqual(['version']);
    expect(paths({ ...raw, project: 'Racing Game' })).toEqual(['project']);
    expect(paths({ ...raw, rules: { files: ['../secrets.txt'] } })).toEqual(['rules.files.0']);
    expect(paths({ ...raw, rules: { files: ['C:/Windows/win.ini'] } })).toEqual(['rules.files.0']);
    expect(paths({ ...raw, members: {} })).toEqual(['members']);
    expect(paths({ ...raw, leadWait: 'soon' })).toEqual(['leadWait']);
    expect(paths({ ...raw, tiers: { light: { mistral: 'x' } } })[0]).toMatch(/^tiers\.light/);
  });

  it('keeps the published JSON Schemas in step with the code', async () => {
    const dir = path.join(import.meta.dirname, '..', '..', '..', 'schema');
    const { team: teamSchema, hub } = jsonSchemas();
    expect(JSON.parse(await fs.readFile(path.join(dir, 'team.schema.json'), 'utf8'))).toEqual(teamSchema);
    expect(JSON.parse(await fs.readFile(path.join(dir, 'hub.schema.json'), 'utf8'))).toEqual(hub);
  });
});

describe('hub policy', () => {
  it('checks fallbacks and allow lists', () => {
    const notes = (value: unknown) => parsePolicy(value).notes.map((n) => `${n.path}: ${n.message}`);
    expect(parsePolicy({ version: 1 }).policy).toEqual(DEFAULT_POLICY);
    expect(DEFAULT_POLICY.defaultTrust).toBe('remote');
    expect(notes({ version: 1, models: { a: { vendor: 'claude', id: 'x', fallback: 'b' } } })).toEqual([
      'models.a.fallback: No model alias b.',
    ]);
    expect(
      notes({
        version: 1,
        models: { a: { vendor: 'claude', id: 'x', fallback: 'b' }, b: { vendor: 'openai', id: 'y' } },
      }),
    ).toEqual(['models.a.fallback: b is a openai model; a fallback stays with claude.']);
    expect(
      notes({
        version: 1,
        models: { a: { vendor: 'claude', id: 'x', fallback: 'b' }, b: { vendor: 'claude', id: 'y', fallback: 'a' } },
      }),
    ).toHaveLength(2);
    expect(notes({ version: 1, allow: { aliases: ['nope'] } })).toEqual(['allow.aliases: No model alias nope.']);
    expect(notes({ version: 1, defaultTrust: 'owner' })[0]).toMatch(/^defaultTrust/);
  });
});

describe('checking a team against a hub', () => {
  it('passes a configuration within the policy, unchanged', () => {
    const check = checkTeam(team(), policy);
    expect(check).toMatchObject({ ok: true, notes: [] });
    expect(check.effective).toEqual(team());
  });

  it('narrows to the hub ceilings and the project budget, and says so', () => {
    const config = team((t) => {
      t.budget = { daily: { tokens: 5_000_000 }, perTask: { heavy: 900_000 } };
      t.members.Frontend.budget = { daily: { tokens: 2_000_000 } };
    });
    const check = checkTeam(config, policy);
    expect(check.ok).toBe(true);
    expect(levels(check)).toEqual([
      'narrowed budget.daily.tokens',
      'narrowed budget.perTask.heavy',
      'narrowed members.Frontend.budget.daily.tokens',
    ]);
    expect(check.effective!.budget).toEqual({ daily: { tokens: 1_000_000 }, perTask: { heavy: 500_000 } });
    expect(check.effective!.members.Frontend!.budget).toEqual({ daily: { tokens: 1_000_000 } });
    // The file as given is left alone.
    expect(config.budget!.daily!.tokens).toBe(5_000_000);
  });

  it('removes aliases and vendors the hub does not allow', () => {
    const strict = { ...policy, allow: { vendors: ['claude' as const] } };
    const check = checkTeam(team(), strict);
    expect(levels(check)).toEqual(['narrowed tiers.light.openai']);
    expect(check.effective!.tiers.light).toEqual({ claude: 'claude-small' });

    const onlySmall = { ...policy, allow: { aliases: ['claude-small'] } };
    expect(levels(checkTeam(team(), onlySmall))).toEqual([
      'narrowed tiers.light.openai',
      'narrowed tiers.heavy.claude',
      'warning tiers.heavy',
    ]);
  });

  it('turns off write for members that cannot change files', () => {
    const check = checkTeam(
      team((t) => (t.members.Master.write = true)),
      policy,
    );
    expect(levels(check)).toEqual(['narrowed members.Master.write']);
    expect(check.effective!.members.Master!.write).toBe(false);
  });

  it('reports errors that stop it from being applied', () => {
    const check = checkTeam(
      team((t) => {
        t.tiers.heavy = { claude: 'claude-huge', openai: 'claude-small' };
        t.members.Frontend.tiers = ['medium'];
        t.members.Reviewer.identity = 'CODEX-PC-A';
        t.lead = 'Frontend';
        t.review = { heavy: 'Nobody', medium: null, light: { by: 'Reviewer', tier: 'huge' } };
        t.budget.perTask = { medium: 10 };
      }),
      policy,
    );
    expect(check.ok).toBe(false);
    expect(check.effective).toBeUndefined();
    expect(levels(check)).toEqual([
      'error tiers.heavy.claude',
      'error tiers.heavy.openai',
      'error budget.perTask.medium',
      'error members.Frontend.tiers',
      'error members.Reviewer.identity',
      'error lead',
      'error review.heavy',
      'error review.medium',
      'error review.light.tier',
    ]);
  });

  it('warns about identities the hub does not have or that cannot reach the channels', () => {
    const check = checkTeam(team(), policy, [identity('claude-ai-project', ['*']), identity('Codex-PC-A', ['other'])]);
    expect(check.ok).toBe(true);
    expect(check.notes.map((n) => `${n.path}: ${n.message}`)).toEqual([
      'members.Frontend.identity: Codex-PC-A cannot reach racing-game; give it the channels on the hub.',
      'members.Reviewer.identity: No identity claude-reviewer on this hub yet; the member cannot work until it exists.',
    ]);
  });

  it('refuses tiers on a hub without models, and reads text with a byte order mark', () => {
    const check = checkTeamText(`\uFEFF${JSON.stringify(raw)}`, DEFAULT_POLICY);
    expect(check.ok).toBe(false);
    expect(check.notes[0]!.message).toMatch(/no model alias claude-small/);
    expect(checkTeamText('{ nope', policy).notes[0]!.message).toMatch(/Not valid JSON/);
  });
});

describe('hub policy file and applied configurations', () => {
  let home: string;
  let env: Environment;
  beforeEach(async () => {
    home = await fs.mkdtemp(path.join(os.tmpdir(), 'agent-handoff-team-'));
    env = resolveEnvironment({ homeDir: home, platform: 'linux' });
  });
  afterEach(async () => {
    await fs.rm(home, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  });

  it('uses the defaults without hub.json and refuses an invalid one', async () => {
    expect(await readPolicy(env)).toMatchObject({ exists: false, policy: DEFAULT_POLICY });
    await fs.mkdir(env.dataDir, { recursive: true });
    await fs.writeFile(policyFile(env), JSON.stringify({ version: 1, ceilings: { daily: { tokens: -1 } } }));
    expect((await readPolicy(env)).policy).toBeUndefined();
    await expect(loadPolicy(env)).rejects.toThrow(/invalid \(ceilings\.daily\.tokens/);
    await fs.writeFile(policyFile(env), '{');
    await expect(loadPolicy(env)).rejects.toThrow(/Not valid JSON/);
  });

  it('stores applied versions with their hash and the redacted rules files', async () => {
    const store = new TeamStore(env);
    expect(await store.get('racing-game')).toBeUndefined();
    const text = JSON.stringify(raw);
    const first = await store.apply(team(), {
      hash: hashText(text),
      source: 'team.json',
      files: { 'AGENTS.md': 'Be careful. token=ghp_abcdefghijklmnopqrstuvwxyz0123456789AB', 'OTHER.md': 'not listed' },
    });
    expect(first).toMatchObject({ project: 'racing-game', version: 1, hash: hashText(text), source: 'team.json' });
    expect(Object.keys(first.files)).toEqual(['AGENTS.md']);
    expect(first.files['AGENTS.md']).not.toContain('ghp_abcdefghijklmnopqrstuvwxyz');

    const second = await store.apply(
      team((t) => (t.rules.all = ['Changed.'])),
      { hash: 'b'.repeat(64) },
    );
    expect(second.version).toBe(2);
    expect((await store.get('racing-game'))!.config.rules.all).toEqual(['Changed.']);
    expect((await store.get('racing-game', 1))!.config.rules.all).toEqual(['Work on a branch.']);
    expect((await store.history('racing-game')).map((h) => h.version)).toEqual([2, 1]);
    expect(await store.list()).toEqual([
      expect.objectContaining({ project: 'racing-game', version: 2, channels: ['racing-game'], members: 3 }),
    ]);
    await expect(store.get('../etc')).rejects.toThrow(/Not a project name/);
  });
});

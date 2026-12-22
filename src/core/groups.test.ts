import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vite-plus/test';
import { parseGroupFolder } from '../cli/commands/index.ts';
import { findProject, listProjects } from './discovery.ts';
import { resolveEnvironment, type Environment } from './env.ts';
import { exportBundle } from './export/bundle.ts';
import { addToGroup, deleteGroup, groupsFile, readGroups, removeFromGroup } from './groups.ts';
import { setLink } from './links.ts';

// Fake sessions in a temp home: a game split over a core repo, an engine repo
// with no sessions yet, and an old prototype kept for reference.
let home: string;
let env: Environment;
let core: string;
let engine: string;
let old: string;

async function claudeSession(folder: string, id: string, text: string, time: string) {
  const dir = path.join(home, '.claude', 'projects', path.basename(folder));
  await fs.mkdir(dir, { recursive: true });
  const line = { type: 'user', cwd: folder, timestamp: time, message: { role: 'user', content: text } };
  await fs.writeFile(path.join(dir, `${id}.jsonl`), `${JSON.stringify(line)}\n`);
}

beforeEach(async () => {
  home = await fs.mkdtemp(path.join(os.tmpdir(), 'ah-groups-'));
  env = resolveEnvironment({ homeDir: home, platform: 'linux' });
  core = path.join(home, 'repos', 'game-core');
  engine = path.join(home, 'repos', 'game-engine');
  old = path.join(home, 'repos', 'game-prototype');
  for (const dir of [core, engine, old]) await fs.mkdir(dir, { recursive: true });
  await claudeSession(core, '11111111-1111-4111-8111-111111111111', 'Tune the physics', '2026-12-10T10:00:00Z');
  await claudeSession(core, '22222222-2222-4222-8222-222222222222', 'Renderer work', '2026-12-12T10:00:00Z');
  await claudeSession(old, '33333333-3333-4333-8333-333333333333', 'First prototype', '2026-10-01T10:00:00Z');
});

afterEach(async () => {
  await fs.rm(home, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
});

describe('groups file', () => {
  it('adds, re-roles, removes and deletes folders', async () => {
    await addToGroup(env, 'Game', [{ path: core, role: 'core' }, { path: engine }]);
    await addToGroup(env, 'Game', [
      { path: engine, role: 'unreal' },
      { path: old, role: 'reference' },
    ]);
    expect(await readGroups(env)).toEqual([
      {
        name: 'Game',
        folders: [
          { path: core, role: 'core' },
          { path: engine, role: 'unreal' },
          { path: old, role: 'reference' },
        ],
      },
    ]);
    expect((await removeFromGroup(env, 'Game', [engine]))?.folders.map((f) => f.path)).toEqual([core, old]);
    expect(await removeFromGroup(env, 'Nope', [engine])).toBeUndefined();
    expect(await deleteGroup(env, 'Game')).toBe(true);
    expect(await deleteGroup(env, 'Game')).toBe(false);
    expect(await readGroups(env)).toEqual([]);
  });

  it('treats a broken file as no groups', async () => {
    await fs.mkdir(env.dataDir, { recursive: true });
    await fs.writeFile(groupsFile(env), '{ not json');
    expect(await readGroups(env)).toEqual([]);
  });

  it('reads folder=role from the command line', () => {
    expect(parseGroupFolder('repos/core=core')).toEqual({ path: 'repos/core', role: 'core' });
    expect(parseGroupFolder('repos/old', 'reference/deprecated')).toEqual({
      path: 'repos/old',
      role: 'reference/deprecated',
    });
    expect(parseGroupFolder('C:\\a=b\\c')).toEqual({ path: 'C:\\a=b\\c' });
    expect(parseGroupFolder('C:\\code\\old=reference/deprecated')).toEqual({
      path: 'C:\\code\\old',
      role: 'reference/deprecated',
    });
  });
});

describe('a project group', () => {
  it('lists and exports the sessions of every folder as one project', async () => {
    await addToGroup(env, 'Game', [
      { path: core, role: 'core' },
      { path: engine, role: 'unreal' },
      { path: old, role: 'reference/deprecated' },
    ]);
    const projects = await listProjects(env);
    expect(projects).toHaveLength(1);
    const group = projects[0]!;
    expect(group).toMatchObject({ key: 'group:Game', name: 'Game', path: core });
    expect(group.sessions).toHaveLength(3);
    expect(group.folders?.map((f) => [path.basename(f.path), f.role, f.sessions])).toEqual([
      ['game-core', 'core', 2],
      ['game-prototype', 'reference/deprecated', 1],
      ['game-engine', 'unreal', 0],
    ]);
    // A member folder's own key finds the group.
    expect(findProject(projects, core)?.key).toBe('group:Game');

    const outDir = path.join(home, 'out');
    const result = await exportBundle(env, { projectKeys: ['group:Game'], outDir });
    expect(result.projects[0]?.sessionCount).toBe(3);
    const dir = result.projects[0]!.dir;
    const start = await fs.readFile(path.join(dir, 'PROJECT_HANDOVER', 'START_HERE.md'), 'utf8');
    expect(start).toContain('## Folders');
    expect(start).toMatch(/game-core.*\| core \| 2 \|/);
    expect(start).toMatch(/game-engine.*\| unreal \| 0 \| none \|/);
    expect(start).toContain('are history only');
    const registry = await fs.readFile(path.join(dir, 'PROJECT_HANDOVER', 'THREAD_REGISTRY.md'), 'utf8');
    expect(registry).toContain('| game-prototype (reference/deprecated) |');
    // Several repositories worked in: one REPOS/ folder each, the same files in every one.
    const repos = await fs.readdir(path.join(dir, 'PROJECT_HANDOVER', 'REPOS'));
    expect(repos.sort()).toEqual(['game-core', 'game-engine', 'game-prototype']);
    for (const repo of repos) {
      expect((await fs.readdir(path.join(dir, 'PROJECT_HANDOVER', 'REPOS', repo))).sort()).toEqual([
        'ARCHITECTURE.md',
        'CURRENT_STATE.md',
        'DECISIONS.md',
        'GIT_STATE.md',
        'INSTRUCTIONS.md',
        'MEMORY.md',
        'NEXT_ACTIONS.md',
        'REPO_CONTEXT.md',
      ]);
    }
    const git = await fs.readFile(path.join(dir, 'PROJECT_HANDOVER', 'REPOS', 'game-engine', 'GIT_STATE.md'), 'utf8');
    expect(git).toContain('## game-engine (unreal)');
    await expect(fs.access(path.join(dir, 'PROJECT_HANDOVER', 'GIT_STATE.md'))).rejects.toThrow();
    await expect(fs.access(path.join(dir, 'PROJECT_HANDOVER', 'PROJECT_ARCHITECTURE.md'))).rejects.toThrow();
    const context = await fs.readFile(
      path.join(dir, 'PROJECT_HANDOVER', 'REPOS', 'game-prototype', 'REPO_CONTEXT.md'),
      'utf8',
    );
    expect(context).toContain('**Use:** deprecated (role: reference/deprecated)');
    expect(context).toContain('History only');
    const references = await fs.readFile(path.join(dir, 'PROJECT_HANDOVER', 'REFERENCES.md'), 'utf8');
    expect(references).toMatch(/## History only \(deprecated\)\n\n- \*\*game-prototype\*\* \(reference\/deprecated\)/);
    expect(start).toContain('## Repositories');
    expect(start).toContain('[REPOS/game-prototype/](REPOS/game-prototype/REPO_CONTEXT.md)');
    const manifest = JSON.parse(await fs.readFile(path.join(dir, 'manifest.json'), 'utf8'));
    expect(manifest.project.folders).toHaveLength(3);
    expect(manifest.split).toBe(true);
  });

  it('takes a web project linked to the group or to one of its folders', async () => {
    await addToGroup(env, 'Game', [{ path: core }, { path: old }]);
    // A link to a folder that is not a project key is ignored; a link whose
    // source exists merges. Here the old prototype is "linked" like a web project.
    await setLink(env, old, 'group:Game', true);
    const projects = await listProjects(env);
    expect(projects).toHaveLength(1);
    expect(projects[0]?.sessions).toHaveLength(3);
  });
});

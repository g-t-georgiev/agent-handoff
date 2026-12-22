import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vite-plus/test';
import { readSession } from '../discovery.ts';
import { resolveEnvironment, type Environment } from '../env.ts';
import type { ProjectGroup, SessionDetail } from '../types.ts';
import { collectPlaces, isSplit, repoFolderNames, repoNameFromRemote } from './places.ts';
import { renderReferences } from './layout.ts';

let home: string;
let env: Environment;

beforeEach(async () => {
  home = await fs.mkdtemp(path.join(os.tmpdir(), 'ah-places-'));
  env = resolveEnvironment({ homeDir: home, platform: 'linux' });
});

afterEach(async () => {
  await fs.rm(home, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
});

const session = (id: string, cwd: string, targets: Array<{ tool: string; path: string }>): SessionDetail => ({
  id,
  agent: 'claude-code',
  nativeId: id,
  projectKey: cwd,
  projectPath: cwd,
  title: id,
  messageCount: 2,
  sourceFile: '',
  messages: [{ role: 'assistant', text: '', toolTargets: targets }],
});

describe('places', () => {
  it('names repository folders from remotes, with the owner when two clash', () => {
    expect(repoNameFromRemote('git@github.com:me/meridian-drive.git')).toEqual({ owner: 'me', name: 'meridian-drive' });
    expect(repoNameFromRemote('https://github.com/me/game')).toEqual({ owner: 'me', name: 'game' });
    expect(
      repoFolderNames([
        { path: '/x/core', remote: 'https://github.com/a/game.git' },
        { path: '/y/core', remote: 'https://github.com/b/game.git' },
        { path: '/z/unreal' },
        { path: '/w/unreal' },
      ]),
    ).toEqual(['a-game', 'b-game', 'unreal', 'unreal-2']);
  });

  it('tells folders worked in from repositories and files only read, and ignores agent data', async () => {
    const core = path.join(home, 'core');
    const engine = path.join(home, 'engine');
    const old = path.join(home, 'old');
    const lib = path.join(home, 'lib');
    for (const dir of [core, engine, old, path.join(lib, '.git'), path.join(lib, 'src')]) {
      await fs.mkdir(dir, { recursive: true });
    }
    await fs.writeFile(path.join(home, 'spec.pdf'), 'x');
    const project: ProjectGroup = {
      key: 'group:Game',
      name: 'Game',
      path: core,
      agents: ['claude-code'],
      sessions: [],
      notes: [],
      folders: [
        { path: core, role: 'core', sessions: 1 },
        { path: engine, role: 'unreal', sessions: 0 },
        { path: old, role: 'reference/deprecated', sessions: 0 },
      ],
    };
    const result = await collectPlaces(
      env,
      project,
      [
        session('s1', core, [
          { tool: 'Edit', path: path.join(core, 'src', 'car.ts') },
          { tool: 'Read', path: path.join(lib, 'src', 'physics.ts') },
          { tool: 'Grep', path: path.join(lib, 'src') },
          { tool: 'Read', path: path.join(home, 'spec.pdf') },
          { tool: 'Write', path: path.join(home, 'notes.md') },
          { tool: 'Read', path: path.join(env.claudeDir, 'projects', 'x', 'memory', 'MEMORY.md') },
          { tool: 'Read', path: path.join(old, 'README.md') },
          { tool: 'Glob', path: 'src' },
        ]),
      ],
      new Map([[core, 'https://github.com/me/meridian-drive.git']]),
    );
    expect(result.project.map((p) => [p.name, p.usage, p.repoFolder])).toEqual([
      ['meridian-drive', 'worked', true],
      ['engine', 'worked', true],
      ['old', 'deprecated', false],
    ]);
    expect(isSplit(result.project)).toBe(true);
    expect(result.outside.map((o) => [path.basename(o.path), o.kind, o.wrote])).toEqual([
      ['lib', 'repository', false],
      ['notes.md', 'file', true],
      ['spec.pdf', 'file', false],
    ]);
    expect(result.bySession.get('s1')?.places).toEqual([
      { name: 'meridian-drive', usage: 'worked' },
      { name: 'lib', usage: 'reference' },
      { name: 'spec.pdf', usage: 'reference' },
      { name: 'notes.md', usage: 'written outside the project' },
      { name: 'old', usage: 'deprecated' },
    ]);

    const references = renderReferences(project, result.project, result.outside, new Map(), '2026-12-20');
    expect(references).toContain('- **old** (reference/deprecated)');
    expect(references).toContain('## Read only');
    expect(references).toContain('## Written outside the project’s folders');
  });

  it('keeps a single folder flat', async () => {
    const project: ProjectGroup = { key: '/p', name: 'p', path: '/p', agents: [], sessions: [], notes: [] };
    const result = await collectPlaces(env, project, [], new Map());
    expect(isSplit(result.project)).toBe(false);
  });

  it('reads the file a Claude Code tool worked on', async () => {
    const dir = path.join(env.claudeDir, 'projects', 'p');
    await fs.mkdir(dir, { recursive: true });
    const id = '33333333-3333-4333-8333-333333333333';
    const lines = [
      { type: 'user', cwd: '/p', timestamp: '2026-12-20T00:00:00Z', message: { role: 'user', content: 'Fix it' } },
      {
        type: 'assistant',
        cwd: '/p',
        timestamp: '2026-12-20T00:00:01Z',
        message: {
          role: 'assistant',
          content: [{ type: 'tool_use', name: 'Edit', input: { file_path: '/p/a.ts', old_string: 'x' } }],
        },
      },
    ];
    await fs.writeFile(path.join(dir, `${id}.jsonl`), `${lines.map((l) => JSON.stringify(l)).join('\n')}\n`);
    const detail = await readSession(env, `claude-code:${id}`);
    expect(detail?.messages[1]?.toolTargets).toEqual([{ tool: 'Edit', path: '/p/a.ts' }]);
  });
});

import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vite-plus/test';
import { readAudit } from '../exchange/audit.ts';
import { resolveEnvironment, type Environment } from '../env.ts';
import { Exchange } from '../exchange/exchange.ts';
import { Identities } from '../exchange/identities.ts';
import { TaskBoard } from '../exchange/tasks.ts';
import { activeClaims, claimPaths, cleanPath, inside, overlaps, releasePaths } from './areas.ts';
import { loadTeams } from './brief.ts';
import { parseTeam } from './check.ts';
import { TeamStore } from './store.ts';

let home: string;
let env: Environment;
let ex: Exchange;
let board: TaskBoard;

beforeEach(async () => {
  home = await fs.mkdtemp(path.join(os.tmpdir(), 'agent-handoff-areas-'));
  env = resolveEnvironment({ homeDir: home, platform: 'linux' });
  ex = new Exchange(env);
  board = new TaskBoard(ex);
  const ids = new Identities(env);
  for (const name of ['Claude', 'Codex', 'Gemini']) await ids.add(name, { channels: ['*'] });
  await new TeamStore(env).apply(
    parseTeam({
      version: 1,
      project: 'kart',
      channels: ['kart', 'kart-ui'],
      members: {
        Frontend: { identity: 'Codex', write: true, paths: ['src/ui/**', 'docs'] },
        Backend: { identity: 'Claude', write: true },
        Reviewer: { identity: 'Gemini' },
      },
    }).config!,
    { hash: 'h' },
  );
});
afterEach(async () => {
  await fs.rm(home, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
});

const working = async (channel: string, who: string, title = 'Work') => {
  const task = await board.post(channel, { name: 'user' }, { title, to: who });
  await board.claim(channel, { name: who }, task.id);
  return task.id;
};

describe('area claims', () => {
  it('judges overlap on what comes before the first glob, erring towards refusing', () => {
    expect(cleanPath('./src\\ui\\App.tsx/')).toBe('src/ui/App.tsx');
    expect(() => cleanPath('../etc')).toThrow(/inside the repository/);
    expect(() => cleanPath('/etc/passwd')).toThrow(/inside the repository/);
    expect(overlaps('src/ui/**', 'src/ui/App.tsx')).toBe(true);
    expect(overlaps('src/ui', 'src/ui/App.tsx')).toBe(true);
    expect(overlaps('src/*.ts', 'src/ui/App.tsx')).toBe(true);
    expect(overlaps('src/ui/**', 'src/core/**')).toBe(false);
    expect(overlaps('src/ui', 'src/uikit')).toBe(false);
    expect(overlaps('docs/a.md', 'docs/b.md')).toBe(false);
    expect(inside('src/ui/Hud.tsx', 'src/ui/**')).toBe(true);
    expect(inside('docs/guide.md', 'docs')).toBe(true);
    expect(inside('src/core/x.ts', 'src/ui/**')).toBe(false);
  });

  it('refuses overlapping claims across the team, keeps members inside their paths, and lets go when work ends', async () => {
    const { teams } = await loadTeams(env);
    const ui = await working('kart', 'Codex', 'HUD');
    const claim = await claimPaths(ex, teams, {
      channel: 'kart',
      identity: 'Codex',
      task: ui,
      paths: ['src/ui/hud/**'],
    });
    expect(claim).toMatchObject({ identity: 'Codex', task: ui, paths: ['src/ui/hud/**'], project: 'kart' });
    // Claiming again for the same task adds to it.
    await claimPaths(ex, teams, { channel: 'kart', identity: 'Codex', task: ui, paths: ['docs/hud.md'] });
    expect((await activeClaims(ex, ['kart']))[0]!.paths).toEqual(['src/ui/hud/**', 'docs/hud.md']);

    await expect(
      claimPaths(ex, teams, { channel: 'kart', identity: 'Codex', task: ui, paths: ['src/core/net.ts'] }),
    ).rejects.toThrow(/Frontend may change only src\/ui\/\*\*, docs; not src\/core\/net.ts/);
    const review = await working('kart', 'Gemini', 'Review');
    await expect(
      claimPaths(ex, teams, { channel: 'kart', identity: 'Gemini', task: review, paths: ['docs'] }),
    ).rejects.toThrow(/does not change files/);
    const open = await board.post('kart', { name: 'user' }, { title: 'Later', to: 'Claude' });
    await expect(
      claimPaths(ex, teams, { channel: 'kart', identity: 'Claude', task: open.id, paths: ['x'] }),
    ).rejects.toThrow(/task you are working on/);

    // Another channel of the same team counts.
    const net = await working('kart-ui', 'Claude', 'Speed readout');
    await expect(
      claimPaths(ex, teams, { channel: 'kart-ui', identity: 'Claude', task: net, paths: ['src/ui/hud/Speed.tsx'] }),
    ).rejects.toThrow(/src\/ui\/hud\/Speed.tsx overlaps src\/ui\/hud\/\*\*, claimed by Codex for task #1 in kart/);
    await claimPaths(ex, teams, { channel: 'kart-ui', identity: 'Claude', task: net, paths: ['src/core/**'] });

    // Done: the claim is gone, and the paths are free.
    await board.update('kart', { name: 'Codex' }, ui, { state: 'completed' });
    expect(await activeClaims(ex, ['kart'])).toEqual([]);
    await claimPaths(ex, teams, { channel: 'kart-ui', identity: 'Claude', task: net, paths: ['src/ui/hud/Speed.tsx'] });

    // Released by its agent, or the user; not by someone else.
    expect(await releasePaths(ex, { channel: 'kart-ui', identity: 'Codex', task: net })).toEqual({ released: [] });
    expect(await releasePaths(ex, { channel: 'kart-ui', identity: 'user', task: net, admin: true })).toEqual({
      released: ['src/core/**', 'src/ui/hud/Speed.tsx'],
    });
    const trail = await readAudit(env.dataDir, { actions: ['paths.claim', 'paths.release'] });
    expect(trail.map((e) => e.text)).toContain('released src/core/**, src/ui/hud/Speed.tsx of #1');
  });
});

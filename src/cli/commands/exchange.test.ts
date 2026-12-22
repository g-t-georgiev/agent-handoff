import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { unzipSync } from 'fflate';
import { afterEach, beforeEach, describe, expect, it } from 'vite-plus/test';
import { Exchange } from '../../core/exchange/exchange.ts';
import { resolveEnvironment, type Environment } from '../../core/index.ts';
import { cloudflaredUrl, findExecutable, installHint, tailscaleUrl } from './tunnel.ts';
import { inboxCommand, sendCommand, shareCommand } from './exchange.ts';
import { taskCommand } from './tasks.ts';
import { TaskBoard } from '../../core/exchange/tasks.ts';
import { UsageError } from './errors.ts';

let home: string;
let env: Environment;
beforeEach(async () => {
  home = await fs.mkdtemp(path.join(os.tmpdir(), 'agent-handoff-share-'));
  env = resolveEnvironment({ homeDir: home, platform: 'linux' });
});
afterEach(async () => {
  await fs.rm(home, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
});

describe('send, inbox and share', () => {
  it('posts as the user and lists channels and messages', async () => {
    await sendCommand(env, { channel: 'game', text: 'Please model the car' });
    expect((await inboxCommand(env, {})).channels).toEqual([{ channel: 'game', messages: 1, files: 0 }]);
    expect((await inboxCommand(env, { channel: 'game' })).messages?.[0]).toMatchObject({
      from: 'user',
      text: 'Please model the car',
    });
  });

  it('addresses messages and runs the task board as the user', async () => {
    expect((await sendCommand(env, { channel: 'game', text: 'Review', to: 'Codex' })).to).toBe('Codex');
    const posted = await taskCommand(env, {
      action: 'post',
      channel: 'game',
      args: ['Model', 'the', 'car'],
      to: 'Claude',
    });
    expect(posted).toMatchObject({ task: { id: 1, title: 'Model the car', to: 'Claude', from: 'user' } });
    expect((await inboxCommand(env, { channel: 'game' })).tasks?.map((t) => t.id)).toEqual([1]);
    // The user may take any task, even one meant for another agent.
    await taskCommand(env, { action: 'claim', channel: 'game', args: ['1'] });
    await new Exchange(env).put('game', 'car.md', new TextEncoder().encode('done'));
    const done = await taskCommand(env, { action: 'done', channel: 'game', args: ['1'], results: ['car.md'] });
    expect(done).toMatchObject({ task: { state: 'completed', files: [{ name: 'car.md', version: 1 }] } });
    expect((await inboxCommand(env, { channel: 'game' })).tasks).toEqual([]);
    const reopened = await taskCommand(env, { action: 'update', channel: 'game', args: ['1'], state: 'submitted' });
    expect(reopened).toMatchObject({ task: { state: 'submitted' } });
    expect(await taskCommand(env, { action: 'list', channel: 'game', state: 'submitted' })).toMatchObject({
      tasks: [{ id: 1 }],
    });
    await expect(taskCommand(env, { action: 'update', channel: 'game', args: ['1'], state: 'nope' })).rejects.toThrow(
      UsageError,
    );
    await expect(taskCommand(env, { action: 'show', channel: 'game', args: [] })).rejects.toThrow(/task id/);
  });

  it('posts a plan with criteria and dependencies, shows its tree, and reviews as the user', async () => {
    const plan = await taskCommand(env, { action: 'post', channel: 'game', args: ['Build', 'the', 'HUD'] });
    expect(plan).toMatchObject({ task: { id: 1 } });
    await taskCommand(env, {
      action: 'post',
      channel: 'game',
      args: ['Layout'],
      parent: '1',
      to: 'Codex',
      reviewer: 'Gemini',
      criteria: ['Fits 720p'],
    });
    const speed = await taskCommand(env, {
      action: 'post',
      channel: 'game',
      args: ['Speed'],
      parent: '#1',
      dependsOn: '2',
      to: 'Codex',
    });
    expect(speed).toMatchObject({ task: { parent: 1, dependsOn: [2], held: [2] } });
    const tree = await taskCommand(env, { action: 'tree', channel: 'game', args: ['1'] });
    expect('tasks' in tree && tree.tasks.map((t) => t.id)).toEqual([1, 2, 3]);
    await expect(taskCommand(env, { action: 'post', channel: 'game', args: ['X'], dependsOn: '9' })).rejects.toThrow(
      /No task 9/,
    );

    const board = new TaskBoard(new Exchange(env));
    await board.claim('game', { name: 'Codex' }, 2);
    await board.update('game', { name: 'Codex' }, 2, { state: 'completed' });
    await expect(taskCommand(env, { action: 'review', channel: 'game', args: ['2'] })).rejects.toThrow(
      /--approve or --reject/,
    );
    await expect(taskCommand(env, { action: 'review', channel: 'game', args: ['2'], reject: true })).rejects.toThrow(
      /needs a note/,
    );
    const back = await taskCommand(env, {
      action: 'review',
      channel: 'game',
      args: ['2'],
      reject: true,
      note: 'Too wide',
    });
    expect(back).toMatchObject({ task: { state: 'submitted', to: 'Codex' } });
  });

  it('shares text redacted, a bundle as a zip, and refuses other folders', async () => {
    const notes = path.join(home, 'specs.md');
    await fs.writeFile(notes, 'Key: sk-ant-api03-abcdefghijklmnopqrstuvwxyz0123456789\n');
    const shared = await shareCommand(env, { path: notes, channel: 'game' });
    expect(shared.redacted).toBe(1);
    const stored = await fs.readFile(path.join(new Exchange(env).root, 'game', 'files', 'specs.md'), 'utf8');
    expect(stored).not.toContain('abcdefghijklmnopqrstuvwxyz');

    const bundle = path.join(home, 'racing-game');
    await fs.mkdir(bundle);
    await fs.writeFile(path.join(bundle, 'manifest.json'), JSON.stringify({ generator: 'agent-handoff' }));
    await fs.writeFile(path.join(bundle, 'HANDOVER.md'), '# Handover');
    const zipped = await shareCommand(env, { path: bundle, channel: 'game' });
    expect(zipped.name).toBe('racing-game.zip');
    const zip = await fs.readFile(path.join(new Exchange(env).root, 'game', 'files', 'racing-game.zip'));
    expect(Object.keys(unzipSync(zip))).toContain('racing-game/HANDOVER.md');
    await expect(fs.stat(`${bundle}.zip`)).rejects.toThrow();

    await expect(shareCommand(env, { path: home, channel: 'game' })).rejects.toThrow(/Only handover bundles/);
  });
});

describe('tunnel helpers', () => {
  it('reads the Tailscale address and says what is wrong', () => {
    expect(tailscaleUrl(JSON.stringify({ BackendState: 'Running', Self: { DNSName: 'pc.tail1234.ts.net.' } }))).toBe(
      'https://pc.tail1234.ts.net',
    );
    expect(() => tailscaleUrl(JSON.stringify({ BackendState: 'NeedsLogin' }))).toThrow(/sign in/);
    expect(() => tailscaleUrl('not json')).toThrow();
  });

  it('finds the quick tunnel address in cloudflared output', () => {
    const out = '2026-12-20 INF |  https://quiet-river-sun.trycloudflare.com                    |';
    expect(cloudflaredUrl(out)).toBe('https://quiet-river-sun.trycloudflare.com');
    expect(cloudflaredUrl('starting')).toBeUndefined();
  });

  it('gives install commands and finds executables on PATH only', async () => {
    expect(installHint('tailscale', 'win32')).toBe('winget install --id Tailscale.Tailscale');
    const name = process.platform === 'win32' ? 'tailscale.exe' : 'tailscale';
    const pathEnv = { PATH: home, PATHEXT: '.EXE' };
    expect(findExecutable('nothing-here', pathEnv)).toBeUndefined();
    await fs.writeFile(path.join(home, name), '');
    expect(findExecutable('tailscale', pathEnv)?.toLowerCase()).toBe(path.join(home, name).toLowerCase());
  });
});

import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vite-plus/test';
import { resolveEnvironment, type Environment } from '../env.ts';
import { EXCHANGE_LIMITS, Exchange, checkChannel, safeFileName } from './exchange.ts';

let home: string;
let env: Environment;
let ex: Exchange;
beforeEach(async () => {
  home = await fs.mkdtemp(path.join(os.tmpdir(), 'agent-handoff-exchange-'));
  env = resolveEnvironment({ homeDir: home, platform: 'linux' });
  ex = new Exchange(env);
});
afterEach(async () => {
  await fs.rm(home, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
});

describe('exchange', () => {
  it('checks channel and file names', () => {
    expect(checkChannel('Racing-Game')).toBe('racing-game');
    for (const bad of ['', '../x', 'a/b', '-x', 'x'.repeat(41), 'ü']) expect(() => checkChannel(bad)).toThrow();
    expect(safeFileName('../../etc/notes.md')).toBe('notes.md');
    expect(safeFileName('C:\\Users\\me\\car model.GLB')).toBe('car-model.GLB');
    expect(safeFileName('.hidden.md')).toBe('hidden.md');
    for (const bad of ['run.exe', 'script.ps1', '.md', 'noext', 'a.html']) expect(() => safeFileName(bad)).toThrow();
  });

  it('posts, reads after an id, replies and acks, with ids in order under concurrency', async () => {
    await Promise.all(['one', 'two', 'three'].map((t) => ex.post('game', 'user', t)));
    const all = await ex.read('game');
    expect(all.map((m) => m.id)).toEqual([1, 2, 3]);
    await ex.post('game', 'Claude', 'done', { replyTo: 2 });
    await ex.ack('game', 1, 'ChatGPT');
    const later = await ex.read('game', 2);
    expect(later.map((m) => [m.id, m.from, m.replyTo])).toEqual([
      [3, 'user', undefined],
      [4, 'Claude', 2],
    ]);
    expect((await ex.read('game'))[0]?.ackedBy).toEqual(['ChatGPT']);
    await expect(ex.ack('game', 99, 'x')).rejects.toThrow(/No message 99/);
    await expect(ex.post('game', 'x', 'y'.repeat(EXCHANGE_LIMITS.messageChars + 1))).rejects.toThrow(/limited/);
  });

  it('addresses messages to one agent and checks the name', async () => {
    const message = await ex.post('game', 'user', 'model the car', { to: 'Codex CLI' });
    expect(message.to).toBe('Codex CLI');
    expect((await ex.read('game'))[0]?.to).toBe('Codex CLI');
    await expect(ex.post('game', 'user', 'x', { to: '../evil' })).rejects.toThrow(/agent name/);
  });

  it('keeps versions of a file and refuses a put based on an old version', async () => {
    const one = await ex.put('game', 'plan.md', new TextEncoder().encode('v1'));
    const two = await ex.put('game', 'plan.md', new TextEncoder().encode('v2'), 1);
    expect([one.version, two.version]).toEqual([1, 2]);
    await expect(ex.put('game', 'plan.md', new TextEncoder().encode('stale'), 1)).rejects.toThrow(/version 2, not 1/);
    await expect(ex.put('game', 'new.md', new TextEncoder().encode('x'), 1)).rejects.toThrow(/does not exist/);
    expect((await ex.get('game', 'plan.md')).text).toBe('v2');
    expect((await ex.get('game', 'plan.md', 1)).text).toBe('v1');
    await expect(ex.get('game', 'plan.md', 9)).rejects.toThrow(/version 9/);
    expect((await ex.versions('game', 'plan.md')).map((f) => f.version)).toEqual([1, 2]);
    expect(await ex.files('game')).toEqual([expect.objectContaining({ name: 'plan.md', version: 2, versions: 2 })]);
    expect((await ex.channels())[0]).toMatchObject({ channel: 'game', files: 1 });
  });

  it('serialises puts from separate writers through the lock file', async () => {
    // Two Exchange objects on the same folder behave like two processes for the lock file.
    const other = new Exchange(env);
    await Promise.all(
      Array.from({ length: 6 }, (_, i) =>
        (i % 2 ? ex : other).put('game', 'log.md', new TextEncoder().encode(String(i))),
      ),
    );
    expect((await ex.versions('game', 'log.md')).map((f) => f.version)).toEqual([1, 2, 3, 4, 5, 6]);
    const root = path.join(home, '.agent-handoff', 'exchange');
    expect((await fs.readdir(root)).filter((n) => n.endsWith('.lock'))).toEqual([]);
  });

  it('takes over a lock left by a process that died', async () => {
    const root = path.join(home, '.agent-handoff', 'exchange');
    await fs.mkdir(root, { recursive: true });
    const lock = path.join(root, '.game.lock');
    await fs.writeFile(lock, '');
    const old = new Date(Date.now() - 60_000);
    await fs.utimes(lock, old, old);
    expect((await ex.post('game', 'user', 'hello')).id).toBe(1);
  });

  it('keeps files inside the channel, never overwrites, and redacts text going out', async () => {
    const first = await ex.put(
      'game',
      'notes.md',
      new TextEncoder().encode('token ghp_abcdefghijklmnopqrstuvwxyz0123456789'),
    );
    const second = await ex.put('game', 'notes.md', new TextEncoder().encode('again'));
    expect([first.name, second.name, second.version]).toEqual(['notes.md', 'notes.md', 2]);
    const got = await ex.get('game', 'notes.md', 1);
    expect(got.text).toContain('[REDACTED:');
    const model = await ex.put('game', 'car.glb', new Uint8Array([1, 2, 3]));
    expect((await ex.get('game', model.name)).data).toEqual(new Uint8Array([1, 2, 3]));
    await expect(ex.get('game', '../notes.md')).rejects.toThrow();
    const root = path.join(home, '.agent-handoff', 'exchange');
    expect((await fs.readdir(path.join(root, 'game', 'files'))).sort()).toEqual(['car.glb', 'notes.md', 'notes@v2.md']);
    await expect(ex.put('game', 'big.zip', new Uint8Array(EXCHANGE_LIMITS.fileBytes + 1))).rejects.toThrow(/limited/);
  });

  it('refuses to write through a link in the exchange folder', async () => {
    const outside = path.join(home, 'outside');
    await fs.mkdir(outside);
    const root = path.join(home, '.agent-handoff', 'exchange', 'linked');
    await fs.mkdir(root, { recursive: true });
    try {
      await fs.symlink(outside, path.join(root, 'files'), 'junction');
    } catch {
      return; // Links need extra rights on some Windows setups.
    }
    await expect(ex.put('linked', 'a.md', new TextEncoder().encode('x'))).rejects.toThrow(/link/);
    expect(await fs.readdir(outside)).toEqual([]);
  });
});

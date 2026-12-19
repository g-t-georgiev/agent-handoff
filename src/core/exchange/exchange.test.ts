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
  await fs.rm(home, { recursive: true, force: true });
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
    await ex.post('game', 'Claude', 'done', 2);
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

  it('keeps files inside the channel, never overwrites, and redacts text going out', async () => {
    const first = await ex.put(
      'game',
      'notes.md',
      new TextEncoder().encode('token ghp_abcdefghijklmnopqrstuvwxyz0123456789'),
    );
    const second = await ex.put('game', 'notes.md', new TextEncoder().encode('again'));
    expect([first.name, second.name]).toEqual(['notes.md', 'notes-2.md']);
    const got = await ex.get('game', 'notes.md');
    expect(got.text).toContain('[REDACTED:');
    const model = await ex.put('game', 'car.glb', new Uint8Array([1, 2, 3]));
    expect((await ex.get('game', model.name)).data).toEqual(new Uint8Array([1, 2, 3]));
    await expect(ex.get('game', '../notes.md')).rejects.toThrow();
    const root = path.join(home, '.agent-handoff', 'exchange');
    expect((await fs.readdir(path.join(root, 'game', 'files'))).sort()).toEqual(['car.glb', 'notes-2.md', 'notes.md']);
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

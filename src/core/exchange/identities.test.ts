import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vite-plus/test';
import { resolveEnvironment } from '../env.ts';
import { Identities, mayUse } from './identities.ts';

let home: string;
let ids: Identities;
beforeEach(async () => {
  home = await fs.mkdtemp(path.join(os.tmpdir(), 'agent-handoff-ids-'));
  ids = new Identities(resolveEnvironment({ homeDir: home, platform: 'linux' }));
});
afterEach(async () => {
  await fs.rm(home, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
});

describe('agent identities', () => {
  it('makes a key once, keeps only its hash, and finds the identity by it', async () => {
    const { identity, key } = await ids.add('Codex', { channels: ['Game', 'game', 'docs'], key: true });
    expect(identity).toMatchObject({ name: 'Codex', channels: ['game', 'docs'], hasKey: true });
    expect(key).toMatch(/^ahk_[A-Za-z0-9_-]{43}$/);
    const stored = await fs.readFile(ids.file, 'utf8');
    expect(stored).not.toContain(key!);
    expect(await ids.byKey(key!)).toEqual({ name: 'Codex', identity: 'Codex', channels: ['game', 'docs'] });
    expect(await ids.byKey('ahk_wrong')).toBeUndefined();
    const rotated = await ids.newKey('codex');
    expect(await ids.byKey(key!)).toBeUndefined();
    expect((await ids.byKey(rotated.key))?.name).toBe('Codex');
    expect(JSON.stringify(await ids.list())).not.toContain('keyHash');
  });

  it('refuses bad, duplicate and reserved names, and empty channel lists', async () => {
    await ids.add('Claude', { channels: ['*'] });
    await expect(ids.add('claude', { channels: ['*'] })).rejects.toThrow(/exists/);
    await expect(ids.add('user', { channels: ['*'] })).rejects.toThrow(/is you/);
    await expect(ids.add('../x', { channels: ['*'] })).rejects.toThrow(/agent name/);
    await expect(ids.add('Gemini', { channels: [] })).rejects.toThrow(/channels/);
    await expect(ids.add('Gemini', { channels: ['bad/channel'] })).rejects.toThrow(/channel name/);
    expect((await ids.add('All', { channels: ['game', '*'] })).identity.channels).toEqual(['*']);
  });

  it('binds connectors to one identity and marks unbound name clashes unverified', async () => {
    await ids.add('Claude', { channels: ['game'], clients: ['c1'] });
    await ids.add('Gemini', { channels: ['docs'] });
    await expect(ids.bind('Gemini', 'c1')).rejects.toThrow(/bound to Claude/);
    expect(await ids.byClient('c1', 'Claude')).toEqual({ name: 'Claude', identity: 'Claude', channels: ['game'] });
    expect(await ids.byClient('c2', 'Claude')).toEqual({ name: 'Claude (unverified)', channels: ['*'] });
    expect((await ids.byClient('c3', 'User')).name).toBe('User (unverified)');
    expect(await ids.byClient('c4', 'ChatGPT')).toEqual({ name: 'ChatGPT', channels: ['*'] });
    await ids.setUnbound('none');
    expect((await ids.byClient('c4', 'ChatGPT')).channels).toEqual([]);
    await ids.bind('Claude', 'c1', true);
    await ids.bind('Gemini', 'c1');
    expect((await ids.byClient('c1', 'Claude')).name).toBe('Gemini');
    await ids.remove('Gemini');
    expect((await ids.byClient('c1', 'Claude')).identity).toBeUndefined();
    await expect(ids.setUnbound('some')).rejects.toThrow(/all or none/);
  });

  it('checks channel access', () => {
    expect(mayUse({ channels: ['*'] }, 'any')).toBe(true);
    expect(mayUse({ channels: ['game'] }, 'Game')).toBe(true);
    expect(mayUse({ channels: ['game'] }, 'docs')).toBe(false);
    expect(mayUse({ channels: [] }, 'game')).toBe(false);
  });
});

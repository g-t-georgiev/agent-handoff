import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vite-plus/test';
import { resolveEnvironment, type Environment } from '../../core/index.ts';
import { identityCommand, mcpClientsCommand } from './identities.ts';
import { UsageError } from './errors.ts';

let home: string;
let env: Environment;
beforeEach(async () => {
  home = await fs.mkdtemp(path.join(os.tmpdir(), 'agent-handoff-identity-'));
  env = resolveEnvironment({ homeDir: home, platform: 'linux' });
});
afterEach(async () => {
  await fs.rm(home, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
});

describe('identity command', () => {
  it('adds identities, shows a key once or writes it to a new file, and changes channels', async () => {
    const shown = await identityCommand(env, { action: 'add', name: 'Codex', channels: 'game, docs', key: true });
    expect(shown.key).toMatch(/^ahk_/);
    const keyFile = path.join(home, 'gemini.key');
    const saved = await identityCommand(env, { action: 'add', name: 'Gemini', channels: '*', key: true, keyFile });
    expect(saved.key).toBeUndefined();
    expect((await fs.readFile(keyFile, 'utf8')).trim()).toMatch(/^ahk_/);
    await expect(identityCommand(env, { action: 'key', name: 'Gemini', keyFile })).rejects.toThrow(/exists/);
    expect(
      (await identityCommand(env, { action: 'channels', name: 'codex', channels: 'game' })).identity?.channels,
    ).toEqual(['game']);
    const listed = await identityCommand(env, {});
    expect(listed.identities?.map((i) => i.name)).toEqual(['Codex', 'Gemini']);
    expect(listed.unbound).toBe('all');
    expect(JSON.stringify(listed)).not.toContain('ahk_');
    await expect(identityCommand(env, { action: 'add', name: 'X', keyFile })).rejects.toThrow(/needs --key/);
    await expect(identityCommand(env, { action: 'bind', name: 'Codex' })).rejects.toThrow(UsageError);
    await expect(identityCommand(env, { action: 'remove', name: 'nobody' })).rejects.toThrow(UsageError);
    expect((await identityCommand(env, { action: 'policy', unbound: 'none' })).unbound).toBe('none');
    expect(await mcpClientsCommand(env)).toEqual([]);
  });

  it('sets trust, defaulting to remote, and asks to confirm trusting a connector', async () => {
    await identityCommand(env, { action: 'add', name: 'Codex', channels: '*', key: true });
    await identityCommand(env, { action: 'add', name: 'Claude', channels: '*', client: 'ah-client' });
    const listed = await identityCommand(env, {});
    expect(listed.identities?.map((i) => i.trust)).toEqual(['remote', 'remote']);
    expect((await identityCommand(env, { action: 'trust', name: 'codex', trust: 'peer' })).identity?.trust).toBe(
      'peer',
    );
    await expect(identityCommand(env, { action: 'trust', name: 'Claude', trust: 'peer' })).rejects.toThrow(/--confirm/);
    expect(
      (await identityCommand(env, { action: 'trust', name: 'Claude', trust: 'owner', confirm: true })).identity?.trust,
    ).toBe('owner');
    // Lowering never needs confirmation, and remote is stored as no trust at all.
    expect((await identityCommand(env, { action: 'trust', name: 'Claude', trust: 'remote' })).identity?.trust).toBe(
      'remote',
    );
    expect(await fs.readFile(path.join(env.dataDir, 'identities.json'), 'utf8')).not.toContain('"trust": "remote"');
    await expect(identityCommand(env, { action: 'trust', name: 'Codex', trust: 'admin' })).rejects.toThrow(UsageError);
    await expect(identityCommand(env, { action: 'trust', name: 'Codex' })).rejects.toThrow(/remote, peer or owner/);
  });
});

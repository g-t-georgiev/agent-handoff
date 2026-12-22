import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vite-plus/test';
import { resolveEnvironment, type Environment } from '../../core/index.ts';
import { policyFile } from '../../core/team/store.ts';
import { hubPolicyCommand, STARTER_POLICY } from './hub-policy.ts';
import { identityCommand } from './identities.ts';

let home: string;
let env: Environment;
beforeEach(async () => {
  home = await fs.mkdtemp(path.join(os.tmpdir(), 'agent-handoff-hub-policy-'));
  env = resolveEnvironment({ homeDir: home, platform: 'linux' });
});
afterEach(async () => {
  await fs.rm(home, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
});

describe('hub policy command', () => {
  it('shows the defaults, writes a starter once, and shows it', async () => {
    expect(await hubPolicyCommand(env)).toMatchObject({ action: 'show', exists: false, ok: true });
    const init = await hubPolicyCommand(env, { action: 'init' });
    expect(init).toMatchObject({ exists: true, ok: true, file: policyFile(env) });
    await expect(hubPolicyCommand(env, { action: 'init' })).rejects.toThrow(/exists already/);
    const shown = await hubPolicyCommand(env);
    expect(shown.policy).toEqual(STARTER_POLICY);
    expect(shown.notes).toEqual([]);
  });

  it('checks a file without installing it', async () => {
    const file = path.join(home, 'candidate.json');
    await fs.writeFile(
      file,
      JSON.stringify({ version: 1, models: { a: { vendor: 'claude', id: 'x', fallback: 'zzz' } } }),
    );
    const checked = await hubPolicyCommand(env, { action: 'check', file });
    expect(checked).toMatchObject({ ok: false, notes: [{ level: 'error', path: 'models.a.fallback' }] });
    expect((await hubPolicyCommand(env)).exists).toBe(false);
    await expect(hubPolicyCommand(env, { action: 'check' })).rejects.toThrow(/Usage/);
    await expect(hubPolicyCommand(env, { action: 'nope' })).rejects.toThrow(/Usage/);
  });

  it('starts new identities with the policy default trust, and remote when the policy is broken', async () => {
    const add = async (name: string) =>
      ((await identityCommand(env, { action: 'add', name, channels: 'game' })) as { identity: { trust: string } })
        .identity.trust;
    expect(await add('First')).toBe('remote');
    await fs.mkdir(env.dataDir, { recursive: true });
    await fs.writeFile(policyFile(env), JSON.stringify({ version: 1, defaultTrust: 'peer' }));
    expect(await add('Second')).toBe('peer');
    await fs.writeFile(policyFile(env), '{ broken');
    expect(await add('Third')).toBe('remote');
  });
});

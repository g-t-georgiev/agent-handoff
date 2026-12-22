import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vite-plus/test';
import { resolveEnvironment, type Environment } from './env.ts';
import { Identities, identitiesFile } from './exchange/identities.ts';
import { readState, whileBusy } from './state-file.ts';
import { OperatorKeys } from './team/operator.ts';

let home: string;
let env: Environment;
beforeEach(async () => {
  home = await fs.mkdtemp(path.join(os.tmpdir(), 'agent-handoff-state-'));
  env = resolveEnvironment({ homeDir: home });
  await fs.mkdir(env.dataDir, { recursive: true });
});
afterEach(async () => {
  await fs.rm(home, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
});

describe('state files', () => {
  it('tries again while a file is busy, and only then', async () => {
    let left = 2;
    const fail = (code: string) => Object.assign(new Error(code), { code });
    expect(
      await whileBusy(async () => {
        if (left-- > 0) throw fail('EPERM');
        return 'done';
      }),
    ).toBe('done');
    let calls = 0;
    await expect(
      whileBusy(async () => {
        calls++;
        throw fail('ENOSPC');
      }),
    ).rejects.toThrow('ENOSPC');
    expect(calls).toBe(1);
    expect(await readState(path.join(home, 'none.json'))).toBeUndefined();
  });

  it('never takes a damaged identities file for an empty one', async () => {
    const ids = new Identities(env);
    await ids.setUnbound('none');
    await fs.writeFile(identitiesFile(env), '{"unbound":"no');
    await expect(ids.list()).rejects.toThrow('damaged');
    await expect(ids.add('Claude', { channels: ['game'] })).rejects.toThrow('damaged');
    expect(await fs.readFile(identitiesFile(env), 'utf8')).toBe('{"unbound":"no');
  });

  it('finds a key while others are made and revoked', async () => {
    const keys = new OperatorKeys(env);
    const kept = await keys.create('kept');
    let busy = true;
    let missed = 0;
    const readers = [1, 2, 3].map(async () => {
      while (busy) {
        if (!(await keys.has(kept.id))) missed++;
        await new Promise((resolve) => setTimeout(resolve, 5));
      }
    });
    for (let i = 0; i < 20; i++) await keys.revoke((await keys.create(`key ${i}`)).id);
    busy = false;
    await Promise.all(readers);
    expect(missed).toBe(0);
  });
});

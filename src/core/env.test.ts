import os from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vite-plus/test';
import { DATA_DIR_ENV, resolveEnvironment } from './env.ts';

// resolveEnvironment only computes paths; nothing here reads or writes a home directory.
describe('data directory', () => {
  it('defaults to .agent-handoff in the home directory', () => {
    const env = resolveEnvironment({ env: {}, platform: 'linux' });
    expect(env.dataDir).toBe(path.join(os.homedir(), '.agent-handoff'));
  });

  it('reads AGENT_HANDOFF_DATA_DIR, resolving a relative path from the current directory', () => {
    const absolute = path.resolve('/srv/agent-handoff');
    expect(resolveEnvironment({ env: { [DATA_DIR_ENV]: absolute }, platform: 'linux' }).dataDir).toBe(absolute);
    expect(resolveEnvironment({ env: { [DATA_DIR_ENV]: 'hub-data' }, platform: 'linux' }).dataDir).toBe(
      path.resolve('hub-data'),
    );
  });

  it('ignores an empty variable', () => {
    const env = resolveEnvironment({ env: { [DATA_DIR_ENV]: '  ' }, platform: 'linux' });
    expect(env.dataDir).toBe(path.join(os.homedir(), '.agent-handoff'));
  });

  it('lets the dataDir option win over the variable', () => {
    const option = path.resolve('/data/from-option');
    const env = resolveEnvironment({
      env: { [DATA_DIR_ENV]: path.resolve('/data/from-env') },
      dataDir: option,
      platform: 'linux',
    });
    expect(env.dataDir).toBe(option);
  });

  it('ignores the variable when the home is overridden, so a fixture home stays self-contained', () => {
    const home = path.resolve('tests/fixtures/home');
    const env = resolveEnvironment({
      homeDir: home,
      env: { [DATA_DIR_ENV]: path.resolve('/data/from-env') },
      platform: 'linux',
    });
    expect(env.dataDir).toBe(path.join(home, '.agent-handoff'));
    expect(resolveEnvironment({ homeDir: home, dataDir: 'hub-data', platform: 'linux' }).dataDir).toBe(
      path.resolve('hub-data'),
    );
  });
});

import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vite-plus/test';
import { resolveEnvironment } from '../../core/env.ts';
import { isStandaloneBinary, mcpStatusCommand, selfServerSpec } from './index.ts';

describe('isStandaloneBinary', () => {
  it("recognises Bun's virtual root on POSIX and Windows", () => {
    expect(isStandaloneBinary('file:///$bunfs/root/agent-handoff')).toBe(true);
    expect(isStandaloneBinary('file:///B:/%7EBUN/root/agent-handoff.exe')).toBe(true);
    expect(isStandaloneBinary('file:///C:/repo/src/cli/commands/index.ts')).toBe(false);
  });
});

describe('selfServerSpec', () => {
  const base = { entry: '/repo/src/cli/main.ts', execPath: '/usr/bin/bun', bun: true, bin: '' };

  it('runs the repo with Bun when not compiled', () => {
    expect(selfServerSpec({ ...base, standalone: false })).toMatchObject({
      command: '/usr/bin/bun',
      args: ['/repo/src/cli/main.ts', 'mcp', 'serve'],
    });
  });

  it('points at the binary itself when compiled', () => {
    expect(selfServerSpec({ ...base, standalone: true, execPath: '/opt/agent-handoff' })).toMatchObject({
      command: '/opt/agent-handoff',
      args: ['mcp', 'serve'],
    });
  });

  it('prefers an explicit override, such as a binary on PATH', () => {
    expect(selfServerSpec({ ...base, standalone: true, bin: 'agent-handoff' })).toMatchObject({
      command: 'agent-handoff',
      args: ['mcp', 'serve'],
    });
  });
});

describe('mcpStatusCommand', () => {
  it('compares entries against the current launch form', async () => {
    const home = await fs.mkdtemp(path.join(os.tmpdir(), 'agent-handoff-self-'));
    try {
      await fs.mkdir(path.join(home, '.cursor'));
      const fromRepo = { command: '/usr/bin/bun', args: ['/repo/src/cli/main.ts', 'mcp', 'serve'] };
      await fs.writeFile(
        path.join(home, '.cursor', 'mcp.json'),
        JSON.stringify({ mcpServers: { 'agent-handoff': fromRepo } }),
      );
      const env = resolveEnvironment({ homeDir: home, platform: 'linux' });
      const binary = selfServerSpec({ standalone: true, execPath: '/opt/agent-handoff', bin: '' });
      const repo = selfServerSpec({
        standalone: false,
        bun: true,
        execPath: '/usr/bin/bun',
        entry: '/repo/src/cli/main.ts',
        bin: '',
      });
      expect(await mcpStatusCommand(env, repo)).toMatchObject([{ state: 'connected' }]);
      expect(await mcpStatusCommand(env, binary)).toMatchObject([{ state: 'stale' }]);
    } finally {
      await fs.rm(home, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    }
  });
});

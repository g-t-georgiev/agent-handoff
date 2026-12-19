// Drives the real CLI binary, the same way the UI server and scripts use it.
import { spawnSync } from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vite-plus/test';

const HOME = path.resolve('tests/fixtures/home');
const MAIN = path.resolve('src/cli/main.ts');

function cli(...args: string[]) {
  const run = spawnSync('bun', [MAIN, '--home', HOME, ...args], { encoding: 'utf8' });
  return { code: run.status, stdout: run.stdout, stderr: run.stderr };
}

describe('agent-handoff CLI', () => {
  it('prints help', () => {
    const { code, stdout } = cli('--help');
    expect(code).toBe(0);
    expect(stdout).toContain('Usage:');
  });

  it('lists projects as JSON', () => {
    const { code, stdout } = cli('projects', '--json');
    expect(code).toBe(0);
    const projects = JSON.parse(stdout) as Array<{ key: string }>;
    expect(projects.map((p) => p.key)).toEqual(['c:/Users/dev/racing-game', '/home/dev/tools/telemetry']);
  });

  it('detects Claude Code in the fixture home', () => {
    const agents = JSON.parse(cli('agents', '--json').stdout) as Array<{ id: string; installed: boolean }>;
    expect(agents.find((a) => a.id === 'claude-code')?.installed).toBe(true);
    expect(agents.find((a) => a.id === 'cursor')?.installed).toBe(false);
  });

  it('exports a single session', async () => {
    const out = await fs.mkdtemp(path.join(os.tmpdir(), 'agent-handoff-e2e-'));
    try {
      const { code, stdout } = cli(
        'export',
        '--session',
        'claude-code:3d9a4eb2-2c3f-4b50-9c73-4bab8d3e2f03',
        '--out',
        out,
        '--json',
      );
      expect(code).toBe(0);
      const result = JSON.parse(stdout) as { projects: Array<{ name: string; sessionCount: number }> };
      expect(result.projects).toMatchObject([{ name: 'telemetry', sessionCount: 1 }]);
      await expect(fs.access(path.join(out, 'telemetry', 'START_HERE.md'))).resolves.toBeUndefined();
    } finally {
      await fs.rm(out, { recursive: true, force: true });
    }
  });

  it('adds an MCP server as a dry run, then for real', async () => {
    const home = await fs.mkdtemp(path.join(os.tmpdir(), 'agent-handoff-mcp-'));
    try {
      await fs.mkdir(path.join(home, '.cursor'));
      const run = (...args: string[]) =>
        spawnSync('bun', [MAIN, '--home', home, 'mcp', ...args, '--json'], { encoding: 'utf8' });
      const dry = JSON.parse(run('add', 'meshy', '--url', 'https://mcp.meshy.ai/mcp').stdout);
      expect(dry).toMatchObject({ applied: false, changes: [{ agent: 'cursor', status: 'create' }] });
      await expect(fs.access(path.join(home, '.cursor', 'mcp.json'))).rejects.toThrow();

      run('add', 'meshy', '--url', 'https://mcp.meshy.ai/mcp', '--apply');
      const list = JSON.parse(run('list').stdout);
      expect(list).toMatchObject([{ agent: 'cursor', servers: ['meshy'] }]);
    } finally {
      await fs.rm(home, { recursive: true, force: true });
    }
  });

  it('uses exit codes for bad usage and unknown ids', () => {
    expect(cli('frobnicate').code).toBe(2);
    expect(cli('export').code).toBe(2);
    expect(cli('session', 'claude-code:nope', '--json')).toMatchObject({ code: 3 });
  });
});

// Drives the real CLI binary, the same way the UI server and scripts use it.
import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { describe, expect, it } from 'vite-plus/test';
import { PROJECT_UUID, sampleZip, writeClaudeCodeSession } from './claude-ai-export.ts';
import { MOCK_KEY, startMeshyMock } from './meshy-mock.ts';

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
      await expect(
        fs.access(path.join(out, 'telemetry', 'PROJECT_HANDOVER', 'START_HERE.md')),
      ).resolves.toBeUndefined();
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

  it('installs its own MCP server as a dry run', async () => {
    const home = await fs.mkdtemp(path.join(os.tmpdir(), 'agent-handoff-install-'));
    try {
      await fs.mkdir(path.join(home, '.cursor'));
      const run = spawnSync('bun', [MAIN, '--home', home, 'mcp', 'install', '--json'], { encoding: 'utf8' });
      expect(run.status).toBe(0);
      const plan = JSON.parse(run.stdout) as { applied: boolean; changes: Array<{ agent: string; after?: string }> };
      expect(plan).toMatchObject({ applied: false, changes: [{ agent: 'cursor' }] });
      const entry = JSON.parse(plan.changes[0]!.after!).mcpServers['agent-handoff'];
      expect(entry.args).toEqual([MAIN, 'mcp', 'serve']);
    } finally {
      await fs.rm(home, { recursive: true, force: true });
    }
  });

  it('connects and disconnects itself, reporting status in between', async () => {
    const home = await fs.mkdtemp(path.join(os.tmpdir(), 'agent-handoff-connect-'));
    try {
      await fs.mkdir(path.join(home, '.codex'));
      const run = (...args: string[]) => {
        const result = spawnSync('bun', [MAIN, '--home', home, 'mcp', ...args, '--json'], { encoding: 'utf8' });
        expect(result.status).toBe(0);
        return JSON.parse(result.stdout);
      };
      expect(run('status')).toMatchObject([{ agent: 'codex', state: 'not-connected' }]);
      run('install', '--apply');
      expect(run('status')).toMatchObject([{ agent: 'codex', state: 'connected' }]);
      expect(run('install')).toMatchObject({ changes: [{ status: 'exists' }] });
      run('uninstall', '--apply');
      expect(run('status')).toMatchObject([{ agent: 'codex', state: 'not-connected' }]);
      expect(await fs.readFile(path.join(home, '.codex', 'config.toml'), 'utf8')).toBe('');
    } finally {
      await fs.rm(home, { recursive: true, force: true });
    }
  });

  it('imports a claude.ai export, links it to a folder and exports one bundle', async () => {
    const home = await fs.mkdtemp(path.join(os.tmpdir(), 'agent-handoff-claude-ai-e2e-'));
    try {
      const zip = path.join(home, 'data.zip');
      await fs.writeFile(zip, sampleZip());
      const folder = path.join(home, 'racing-game');
      await fs.mkdir(folder);
      await writeClaudeCodeSession(home, folder);
      const run = (...args: string[]) => {
        const result = spawnSync('bun', [MAIN, '--home', home, ...args, '--json'], { encoding: 'utf8' });
        expect(result.status, result.stderr).toBe(0);
        return JSON.parse(result.stdout);
      };
      expect(run('import', zip)).toMatchObject({ conversations: 2, projects: 1 });
      const key = `claude-ai:${PROJECT_UUID}`;
      run('link', key, folder);
      expect(run('link')).toEqual([{ key, folder }]);
      const out = path.join(home, 'out');
      const result = run('export', '--project', key, '--out', out);
      expect(result.projects).toMatchObject([{ name: 'racing-game', sessionCount: 2 }]);
      const files = result.projects[0].files as string[];
      expect(files).toContain('CLAUDE_DATA_BACKUP/notes/claude-ai-instructions.md');
      run('unlink', key);
      expect(run('link')).toEqual([]);
    } finally {
      await fs.rm(home, { recursive: true, force: true });
    }
  });

  it('lists Meshy tasks and the balance from a mock API', async () => {
    const mock = await startMeshyMock();
    try {
      // Async: spawnSync would block the event loop that serves the in-process mock.
      const run = (key: string, ...args: string[]) =>
        new Promise<{ status: number | null; stdout: string }>((resolve) => {
          const child = spawn('bun', [MAIN, ...args, '--json'], {
            env: { ...process.env, MESHY_API_KEY: key, MESHY_API_BASE: mock.url },
          });
          let stdout = '';
          child.stdout.on('data', (chunk: Buffer) => (stdout += chunk.toString()));
          child.on('close', (status) => resolve({ status, stdout }));
        });
      const tasks = await run(MOCK_KEY, 'meshy', 'tasks', '--type', 'text-to-3d');
      expect(tasks.status).toBe(0);
      expect(JSON.parse(tasks.stdout)).toMatchObject([{ id: 'task-000', prompt: 'race car 0' }, { id: 'task-002' }]);
      expect(JSON.parse((await run(MOCK_KEY, 'meshy', 'balance')).stdout)).toEqual({ balance: 1234 });
      const refused = await run('msy_bad', 'meshy', 'balance');
      expect(refused.status).toBe(1);
      expect(refused.stdout).not.toContain('msy_bad');
      expect((await run('', 'meshy', 'balance')).status).toBe(2);
      const out = await fs.mkdtemp(path.join(os.tmpdir(), 'agent-handoff-meshy-e2e-'));
      try {
        const saved = await run(MOCK_KEY, 'meshy', 'export', '--out', path.join(out, 'catalog'), '--formats', 'glb');
        expect(saved.status).toBe(0);
        expect(JSON.parse(saved.stdout)).toMatchObject({ tasks: 3, downloaded: 12 });
        const bundle = await run(
          MOCK_KEY,
          '--home',
          HOME,
          'export',
          '--project',
          '/home/dev/tools/telemetry',
          '--out',
          path.join(out, 'b'),
          '--meshy',
          '--links-only',
        );
        expect(bundle.status).toBe(0);
        const dir = JSON.parse(bundle.stdout).projects[0].dir as string;
        expect(JSON.parse(await fs.readFile(path.join(dir, 'manifest.json'), 'utf8')).meshy).toEqual({
          catalog: 'meshy/catalog.json',
          tasks: 3,
        });
        expect(await fs.readFile(path.join(dir, 'PROJECT_HANDOVER', 'START_HERE.md'), 'utf8')).toContain(
          'Meshy assets',
        );
        const model = path.join(out, 'car.glb');
        await fs.writeFile(model, 'glTF');
        const preview = await run(MOCK_KEY, 'meshy', 'upload', model);
        expect(JSON.parse(preview.stdout)).toMatchObject({ applied: false, estimatedCredits: 5 });
        expect((await run(MOCK_KEY, 'meshy', 'upload', model, '--apply', '--out', path.join(out, 'up'))).status).toBe(
          2,
        );
        const uploaded = await run(
          MOCK_KEY,
          'meshy',
          'upload',
          model,
          '--apply',
          '--max-credits',
          '5',
          '--out',
          path.join(out, 'up'),
        );
        expect(uploaded.status).toBe(0);
        expect(JSON.parse(uploaded.stdout)).toMatchObject({ applied: true, tasks: [{ status: 'SUCCEEDED' }] });
      } finally {
        await fs.rm(out, { recursive: true, force: true });
      }
    } finally {
      await mock.close();
    }
  });

  it('prepares a bundle for claude.ai and for Claude Code', async () => {
    const home = await fs.mkdtemp(path.join(os.tmpdir(), 'agent-handoff-prepare-e2e-'));
    try {
      const out = path.join(home, 'out');
      const run = (...args: string[]) =>
        spawnSync('bun', [MAIN, '--home', HOME, ...args, '--json'], { encoding: 'utf8' });
      const exported = JSON.parse(run('export', '--project', '/home/dev/tools/telemetry', '--out', out).stdout);
      const bundle = exported.projects[0].dir as string;
      const forWeb = JSON.parse(run('prepare', bundle, '--for', 'claude-ai').stdout);
      expect(forWeb).toMatchObject({ target: 'claude-ai', handoverIsTemplate: true });
      expect(forWeb.outDir).toBe(`${bundle}-claude-ai`);
      const project = path.join(home, 'project');
      await fs.mkdir(project);
      const dry = JSON.parse(run('prepare', bundle, '--for', 'claude-code', '--out', project).stdout);
      expect(dry).toMatchObject({ applied: false });
      await expect(fs.access(path.join(project, 'CLAUDE.md'))).rejects.toThrow();
      expect(run('prepare', bundle, '--for', 'claude-code', '--out', project, '--apply').status).toBe(0);
      expect(await fs.readFile(path.join(project, 'CLAUDE.md'), 'utf8')).toContain(
        '@.handover/PROJECT_HANDOVER/MASTER_CONTEXT.md',
      );
      expect(run('prepare', bundle, '--for', 'gemini').status).toBe(2);
      const gpt = JSON.parse(run('prepare', bundle, '--for', 'chatgpt', '--zip').stdout);
      expect(gpt).toMatchObject({ kind: 'upload', target: 'chatgpt', zip: `${bundle}-chatgpt.zip` });
      expect(run('prepare', bundle, '--for', 'codex', '--out', project, '--zip').status).toBe(2);
      expect(run('prepare', bundle, '--for', 'cursor', '--out', project, '--apply').status).toBe(0);
      expect(await fs.readFile(path.join(project, 'AGENTS.md'), 'utf8')).toContain(
        '.handover/PROJECT_HANDOVER/START_HERE.md',
      );
    } finally {
      await fs.rm(home, { recursive: true, force: true });
    }
  });

  it('serves MCP over standard input/output', async () => {
    const transport = new StdioClientTransport({ command: 'bun', args: [MAIN, '--home', HOME, 'mcp', 'serve'] });
    const client = new Client({ name: 'e2e', version: '0' });
    await client.connect(transport);
    try {
      const result = (await client.callTool({ name: 'list_projects', arguments: {} })) as {
        content: Array<{ text: string }>;
      };
      const projects = JSON.parse(result.content[0]!.text) as Array<{ name: string }>;
      expect(projects.map((p) => p.name)).toEqual(['racing-game', 'telemetry']);
    } finally {
      await client.close();
    }
  });

  it('keeps its own data in the folder --data-dir names', async () => {
    const data = await fs.mkdtemp(path.join(os.tmpdir(), 'agent-handoff-data-'));
    try {
      const created = cli('--data-dir', data, 'room', 'create', 'hub-room', '--json');
      expect(created.code).toBe(0);
      expect((await fs.stat(path.join(data, 'exchange', 'hub-room'))).isDirectory()).toBe(true);
      const rooms = JSON.parse(cli('--data-dir', data, 'room', '--json').stdout) as {
        rooms: Array<{ channel: string }>;
      };
      expect(rooms.rooms.map((r) => r.channel)).toEqual(['hub-room']);
      await expect(fs.stat(path.join(HOME, '.agent-handoff', 'exchange', 'hub-room'))).rejects.toThrow();
    } finally {
      await fs.rm(data, { recursive: true, force: true });
    }
  });

  it('uses exit codes for bad usage and unknown ids', () => {
    expect(cli('frobnicate').code).toBe(2);
    expect(cli('export').code).toBe(2);
    expect(cli('session', 'claude-code:nope', '--json')).toMatchObject({ code: 3 });
  });
});

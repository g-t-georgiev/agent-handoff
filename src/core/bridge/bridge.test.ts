import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vite-plus/test';
import { resolveEnvironment, type Environment } from '../env.ts';
import {
  applyMcpPlan,
  listMcp,
  mcpConnections,
  planMcpAdd,
  planMcpRemove,
  tomlServerNames,
  validateSpec,
} from './bridge.ts';
import type { McpServerSpec } from './entries.ts';

const meshy: McpServerSpec = { name: 'meshy', transport: 'http', url: 'https://mcp.meshy.ai/mcp' };
let home: string;
let env: Environment;

async function write(rel: string, content: string) {
  const file = path.join(home, rel);
  await fs.mkdir(path.dirname(file), { recursive: true });
  await fs.writeFile(file, content);
}
const read = (rel: string) => fs.readFile(path.join(home, rel), 'utf8');

beforeEach(async () => {
  home = await fs.mkdtemp(path.join(os.tmpdir(), 'agent-handoff-bridge-'));
  env = resolveEnvironment({ homeDir: home, platform: 'linux' });
});

afterEach(async () => {
  await fs.rm(home, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
});

describe('validateSpec', () => {
  it('rejects bad names and plain-http remote URLs', () => {
    expect(validateSpec({ ...meshy, name: 'my server' })).toMatch(/name/);
    expect(validateSpec({ ...meshy, url: 'http://example.com/mcp' })).toMatch(/https/);
    expect(validateSpec({ ...meshy, url: 'http://localhost:3000/mcp' })).toBeUndefined();
    expect(validateSpec(meshy)).toBeUndefined();
  });
});

describe('tomlServerNames', () => {
  it('finds plain, quoted and nested tables once each', () => {
    const toml = '[mcp_servers.a]\nurl = "x"\n[mcp_servers.a.env]\nK = "v"\n[mcp_servers."b-c"]\n[other]\n';
    expect(tomlServerNames(toml)).toEqual(['a', 'b-c']);
  });
});

describe('planMcpAdd and applyMcpPlan', () => {
  it('writes each agent in its own format and keeps other settings', async () => {
    await write(
      '.claude.json',
      JSON.stringify({ theme: 'dark', mcpServers: { other: { type: 'stdio', command: 'x' } } }),
    );
    await write('.cursor/mcp.json', '{}');
    await write('.gemini/settings.json', JSON.stringify({ ui: { theme: 'x' } }));
    await write('.codex/config.toml', 'model = "o4"\n');
    await fs.mkdir(path.join(home, '.claude'));

    const plan = await planMcpAdd(env, meshy);
    expect(plan.map((c) => [c.agent, c.status])).toEqual([
      ['claude-code', 'add'],
      ['cursor', 'add'],
      ['codex', 'add'],
      ['gemini-cli', 'add'],
    ]);
    const result = await applyMcpPlan(plan, new Date('2026-12-19T00:00:00Z'));
    expect(result.written).toHaveLength(4);
    expect(result.written[0]?.backup).toMatch(/\.claude\.json\.agent-handoff-2026-12-19T00-00-00-000Z\.bak$/);

    expect(JSON.parse(await read('.claude.json'))).toEqual({
      theme: 'dark',
      mcpServers: { other: { type: 'stdio', command: 'x' }, meshy: { type: 'http', url: meshy.url } },
    });
    expect(JSON.parse(await read('.cursor/mcp.json'))).toEqual({ mcpServers: { meshy: { url: meshy.url } } });
    expect(JSON.parse(await read('.gemini/settings.json')).mcpServers).toEqual({ meshy: { httpUrl: meshy.url } });
    expect(await read('.codex/config.toml')).toBe(
      'model = "o4"\n\n[mcp_servers.meshy]\nurl = "https://mcp.meshy.ai/mcp"\n',
    );
  });

  it('never replaces an existing entry and lists what is configured', async () => {
    await write('.cursor/mcp.json', JSON.stringify({ mcpServers: { meshy: { url: 'https://old' } } }));
    const plan = await planMcpAdd(env, meshy, ['cursor']);
    expect(plan[0]).toMatchObject({ status: 'exists' });
    expect((await applyMcpPlan(plan)).written).toEqual([]);
    expect(await listMcp(env)).toMatchObject([{ agent: 'cursor', exists: true, servers: ['meshy'] }]);
  });

  it('leaves files it cannot parse alone', async () => {
    await write('.cursor/mcp.json', '{ // comment\n}');
    const [change] = await planMcpAdd(env, meshy, ['cursor']);
    expect(change).toMatchObject({ status: 'error' });
    expect(change?.after).toBeUndefined();
  });

  it('creates a config file that does not exist yet', async () => {
    await fs.mkdir(path.join(home, '.codeium', 'windsurf'), { recursive: true });
    const plan = await planMcpAdd(env, { ...meshy, headers: { Authorization: 'Bearer k' } });
    expect(plan).toMatchObject([{ agent: 'windsurf', status: 'create' }]);
    await applyMcpPlan(plan);
    expect(JSON.parse(await read('.codeium/windsurf/mcp_config.json'))).toEqual({
      mcpServers: { meshy: { serverUrl: meshy.url, headers: { Authorization: 'Bearer k' } } },
    });
  });

  it('reports Meshy as not an MCP client when chosen explicitly', async () => {
    const [change] = await planMcpAdd(env, meshy, ['meshy']);
    expect(change).toMatchObject({ status: 'unsupported' });
  });
});

const self = (entry = '/repo/src/cli/main.ts'): McpServerSpec => ({
  name: 'agent-handoff',
  transport: 'stdio',
  command: '/usr/bin/bun',
  args: [entry, 'mcp', 'serve'],
});

describe('an empty config file', () => {
  it('is treated as an empty config, not a broken one', async () => {
    await write('.cursor/mcp.json', '');
    const plan = await planMcpAdd(env, meshy, ['cursor']);
    expect(plan.map((c) => [c.agent, c.status])).toEqual([['cursor', 'add']]);
  });
});

describe('mcpConnections', () => {
  it('tells connected, stale, missing and unreadable configs apart', async () => {
    await write(
      '.claude.json',
      JSON.stringify({
        mcpServers: {
          'agent-handoff': { type: 'stdio', command: '/usr/bin/bun', args: ['/repo/src/cli/main.ts', 'mcp', 'serve'] },
        },
      }),
    );
    await write(
      '.cursor/mcp.json',
      JSON.stringify({ mcpServers: { 'agent-handoff': { command: 'bun', args: ['/old/main.ts', 'mcp', 'serve'] } } }),
    );
    await write('.codex/config.toml', 'model = "o4"\n');
    await write('.gemini/settings.json', '{ broken');
    await fs.mkdir(path.join(home, '.claude'));

    const states = await mcpConnections(env, self());
    expect(states.map((s) => [s.agent, s.state])).toEqual([
      ['claude-code', 'connected'],
      ['cursor', 'stale'],
      ['codex', 'not-connected'],
      ['gemini-cli', 'error'],
    ]);
    // Reading status never writes.
    expect(await read('.gemini/settings.json')).toBe('{ broken');
  });

  it('reads Codex TOML entries, including single-quoted paths', async () => {
    await write(
      '.codex/config.toml',
      '[mcp_servers.agent-handoff]\ncommand = \'/usr/bin/bun\'\nargs = [\n  "/repo/src/cli/main.ts",\n  \'mcp\', "serve",\n]\n',
    );
    expect(await mcpConnections(env, self())).toMatchObject([{ agent: 'codex', state: 'connected' }]);
    expect(await mcpConnections(env, self('/moved/main.ts'))).toMatchObject([{ agent: 'codex', state: 'stale' }]);
  });
});

describe('planMcpAdd with repair', () => {
  it('replaces a stale JSON entry in place and leaves current ones alone', async () => {
    await write(
      '.cursor/mcp.json',
      JSON.stringify({
        mcpServers: {
          a: { url: 'https://a' },
          'agent-handoff': { command: 'bun', args: ['/old'] },
          z: { url: 'https://z' },
        },
      }),
    );
    expect(await planMcpAdd(env, self(), undefined)).toMatchObject([{ status: 'exists' }]);
    const plan = await planMcpAdd(env, self(), undefined, { repair: true });
    expect(plan).toMatchObject([{ agent: 'cursor', status: 'update' }]);
    await applyMcpPlan(plan);
    const servers = JSON.parse(await read('.cursor/mcp.json')).mcpServers;
    expect(Object.keys(servers)).toEqual(['a', 'agent-handoff', 'z']);
    expect(servers['agent-handoff']).toEqual({
      command: '/usr/bin/bun',
      args: ['/repo/src/cli/main.ts', 'mcp', 'serve'],
    });
    expect(await planMcpAdd(env, self(), undefined, { repair: true })).toMatchObject([{ status: 'exists' }]);
  });

  it('replaces a stale TOML table where it was', async () => {
    const before =
      'model = "o4"\n\n[mcp_servers.agent-handoff]\ncommand = "bun"\nargs = ["/old"]\n\n[mcp_servers.agent-handoff.env]\nX = "1"\n\n# Meshy\n[mcp_servers.meshy]\nurl = "https://mcp.meshy.ai/mcp"\n';
    await write('.codex/config.toml', before);
    const plan = await planMcpAdd(env, self(), undefined, { repair: true });
    expect(plan).toMatchObject([{ agent: 'codex', status: 'update' }]);
    await applyMcpPlan(plan);
    expect(await read('.codex/config.toml')).toBe(
      'model = "o4"\n\n[mcp_servers.agent-handoff]\ncommand = "/usr/bin/bun"\nargs = ["/repo/src/cli/main.ts", "mcp", "serve"]\n\n# Meshy\n[mcp_servers.meshy]\nurl = "https://mcp.meshy.ai/mcp"\n',
    );
  });
});

describe('planMcpRemove', () => {
  it('removes only the named JSON entry, after a backup', async () => {
    await write(
      '.claude.json',
      JSON.stringify({
        theme: 'dark',
        mcpServers: { meshy: { type: 'http', url: 'https://m' }, keep: { type: 'stdio', command: 'x' } },
      }),
    );
    await fs.mkdir(path.join(home, '.claude'));
    const plan = await planMcpRemove(env, 'meshy');
    expect(plan).toMatchObject([{ agent: 'claude-code', status: 'remove' }]);
    expect(plan[0]?.snippet).toContain('https://m');
    const result = await applyMcpPlan(plan, new Date('2026-12-19T00:00:00Z'));
    expect(result.written[0]?.backup).toMatch(/\.bak$/);
    expect(JSON.parse(await read('.claude.json'))).toEqual({
      theme: 'dark',
      mcpServers: { keep: { type: 'stdio', command: 'x' } },
    });
    expect(JSON.parse(await fs.readFile(result.written[0]!.backup!, 'utf8')).mcpServers.meshy).toBeDefined();
  });

  it('removes a TOML table and its sub-tables, keeping every other byte', async () => {
    await write(
      '.codex/config.toml',
      '# my settings\r\nmodel = "o4"\r\n\r\n[mcp_servers.meshy]\r\nurl = "https://m"\r\n\r\n[mcp_servers.meshy.http_headers]\r\nA = "b"\r\n\r\n[mcp_servers.keep]\r\ncommand = "x"\r\n',
    );
    await applyMcpPlan(await planMcpRemove(env, 'meshy'));
    expect(await read('.codex/config.toml')).toBe(
      '# my settings\r\nmodel = "o4"\r\n\r\n[mcp_servers.keep]\r\ncommand = "x"\r\n',
    );
    await applyMcpPlan(await planMcpRemove(env, 'keep'));
    expect(await read('.codex/config.toml')).toBe('# my settings\r\nmodel = "o4"\r\n');
  });

  it('reports missing entries and leaves unparseable files alone', async () => {
    await write('.cursor/mcp.json', '{}');
    await write('.gemini/settings.json', '{ // c\n}');
    const plan = await planMcpRemove(env, 'meshy');
    expect(plan.map((c) => [c.agent, c.status])).toEqual([
      ['cursor', 'missing'],
      ['gemini-cli', 'error'],
    ]);
    expect((await applyMcpPlan(plan)).written).toEqual([]);
  });
});

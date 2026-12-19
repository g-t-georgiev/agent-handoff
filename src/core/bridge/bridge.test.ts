import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vite-plus/test';
import { resolveEnvironment, type Environment } from '../env.ts';
import { applyMcpPlan, listMcp, planMcpAdd, tomlServerNames, validateSpec } from './bridge.ts';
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
  await fs.rm(home, { recursive: true, force: true });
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

import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vite-plus/test';
import { resolveEnvironment } from '../env.ts';
import { detectAgents } from './detect.ts';

let home: string;

beforeEach(async () => {
  home = await fs.mkdtemp(path.join(os.tmpdir(), 'agent-handoff-home-'));
});

afterEach(async () => {
  await fs.rm(home, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
});

describe('detectAgents', () => {
  it('finds Meshy Desktop from its Windows app data folder and reports its hosted MCP server', async () => {
    await fs.mkdir(path.join(home, 'AppData', 'Roaming', 'Meshy Desktop'), { recursive: true });
    const env = resolveEnvironment({ homeDir: home, platform: 'win32' });
    const meshy = (await detectAgents(env)).find((a) => a.id === 'meshy');
    expect(meshy).toMatchObject({
      installed: true,
      mcpClient: false,
      mcpServerUrl: 'https://mcp.meshy.ai/mcp',
      foundPaths: [path.join(home, 'AppData', 'Roaming', 'Meshy Desktop')],
    });
  });

  it('uses the Windows Claude Desktop data folder for its MCP config', async () => {
    const pkg = path.join(home, 'AppData', 'Local', 'Claude-Data', 'claude_abc123');
    await fs.mkdir(pkg, { recursive: true });
    await fs.mkdir(path.join(home, 'AppData', 'Roaming', 'Claude'), { recursive: true });
    const env = resolveEnvironment({ homeDir: home, platform: 'win32' });
    const desktop = (await detectAgents(env)).find((a) => a.id === 'claude-desktop');
    expect(desktop?.installed).toBe(true);
    expect(desktop?.mcpConfigs.map((c) => c.path)).toEqual([path.join(pkg, 'claude_desktop_config.json')]);
  });

  it('reports MCP config locations even for agents that are not installed', async () => {
    const env = resolveEnvironment({ homeDir: home, platform: 'linux' });
    const codex = (await detectAgents(env)).find((a) => a.id === 'codex');
    expect(codex?.installed).toBe(false);
    expect(codex?.mcpConfigs).toEqual([
      { path: path.join(home, '.codex', 'config.toml'), format: 'toml-mcp_servers', scope: 'user', verified: true },
    ]);
  });
});

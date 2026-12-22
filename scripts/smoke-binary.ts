// Smoke test for a compiled binary: `bun scripts/smoke-binary.ts <path to binary>`.
// Checks --version, that `mcp install` points agents at the binary itself, that
// `mcp serve` answers a tool list over stdio, and that `serve` serves the embedded UI.
// Uses a temporary home, never the real one.

import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';

const binary = path.resolve(process.argv[2] ?? '');
await fs.access(binary);
const home = await fs.mkdtemp(path.join(os.tmpdir(), 'agent-handoff-smoke-'));

try {
  const version = Bun.spawnSync([binary, '--version']);
  assert.equal(version.exitCode, 0, version.stderr.toString());
  console.log(`version: ${version.stdout.toString().trim()}`);

  await fs.mkdir(path.join(home, '.cursor'));
  const install = Bun.spawnSync([binary, '--home', home, 'mcp', 'install', '--json']);
  assert.equal(install.exitCode, 0, install.stderr.toString());
  const plan = JSON.parse(install.stdout.toString()) as { changes: Array<{ after: string }> };
  const entry = JSON.parse(plan.changes[0]!.after).mcpServers['agent-handoff'];
  assert.deepEqual(entry, { command: binary, args: ['mcp', 'serve'] });
  console.log('mcp install: points at the binary');

  const client = new Client({ name: 'smoke', version: '0' });
  await client.connect(new StdioClientTransport({ command: binary, args: ['--home', home, 'mcp', 'serve'] }));
  const { tools } = await client.listTools();
  await client.close();
  assert.ok(
    tools.some((t) => t.name === 'list_projects'),
    'list_projects tool is missing',
  );
  console.log(`mcp serve: ${tools.length} tools`);

  const server = Bun.spawn([binary, '--home', home, 'serve', '--port', '0', '--json'], { stdout: 'pipe' });
  try {
    const reader = server.stdout.getReader();
    const { value } = await reader.read();
    const { url } = JSON.parse(new TextDecoder().decode(value)) as { url: string };
    const index = await fetch(url);
    const page = await index.text();
    assert.match(page, /<div id="root">/, 'the embedded UI was not served');
    assert.equal(index.headers.get('cache-control'), 'no-cache', 'browsers would keep an old app after an update');
    const asset = await fetch(new URL(/src="([^"]+)"/.exec(page)![1]!, url));
    assert.match(asset.headers.get('cache-control') ?? '', /immutable/);
    const gone = await fetch(new URL('/assets/index-00000000.js', url));
    assert.equal(gone.headers.get('cache-control'), 'no-cache');
    const status = await fetch(new URL('/api/mcp/status', url));
    assert.equal(status.status, 200);
    console.log(`serve: UI and API answer at ${url}`);
  } finally {
    server.kill();
  }
} finally {
  await fs.rm(home, { recursive: true, force: true });
}

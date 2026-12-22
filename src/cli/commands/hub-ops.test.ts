import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { unzipSync, strFromU8 } from 'fflate';
import { afterEach, beforeEach, describe, expect, it } from 'vite-plus/test';
import { resolveEnvironment, type Environment } from '../../core/env.ts';
import { readAudit } from '../../core/exchange/audit.ts';
import { Exchange } from '../../core/exchange/exchange.ts';
import { createHttpMcpHandler } from '../../mcp/http.ts';
import { createApiHandler } from '../../server/handler.ts';
import { backupCommand, OPERATOR_KEY_ENV, operatorKeyCommand, remoteHubCommand } from './hub-ops.ts';

let root: string;
let hubEnv: Environment;
let appEnv: Environment;
const saved = process.env[OPERATOR_KEY_ENV];

beforeEach(async () => {
  root = await fs.mkdtemp(path.join(os.tmpdir(), 'agent-handoff-hub-ops-'));
  hubEnv = resolveEnvironment({ homeDir: path.join(root, 'hub'), platform: 'linux' });
  appEnv = resolveEnvironment({ homeDir: path.join(root, 'app'), platform: 'linux' });
  delete process.env[OPERATOR_KEY_ENV];
});
afterEach(async () => {
  if (saved === undefined) delete process.env[OPERATOR_KEY_ENV];
  else process.env[OPERATOR_KEY_ENV] = saved;
  await fs.rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
});

describe('hub backup', () => {
  it('copies the data folder into a zip, without lock files, and never into itself', async () => {
    const ex = new Exchange(hubEnv);
    await ex.post('kart', 'Planner', 'hello');
    await fs.writeFile(path.join(hubEnv.dataDir, 'hub.json'), '{"version":1}');
    await fs.writeFile(path.join(hubEnv.dataDir, '.stray.lock'), '');

    const result = await backupCommand(hubEnv, { file: 'backup.zip', cwd: root });
    expect(result.file).toBe(path.join(root, 'backup.zip'));
    const files = unzipSync(new Uint8Array(await fs.readFile(result.file)));
    expect(strFromU8(files['hub.json']!)).toBe('{"version":1}');
    expect(Object.keys(files).some((n) => n.startsWith('exchange/kart/'))).toBe(true);
    expect(Object.keys(files).some((n) => n.endsWith('.lock'))).toBe(false);
    expect(result.files).toBe(Object.keys(files).length);
    expect((await readAudit(hubEnv.dataDir, { actions: ['backup'] })).length).toBe(1);

    await expect(backupCommand(hubEnv, { file: path.join(hubEnv.dataDir, 'b.zip') })).rejects.toThrow(
      /outside the data folder/,
    );
  });
});

describe('operator keys and a remote hub', () => {
  it('shows a key once, keeps only its hash, and revokes it', async () => {
    const made = await operatorKeyCommand(hubEnv, { label: 'laptop' });
    if (made.action !== 'new') throw new Error('expected a key');
    expect(made.key).toMatch(/^aho_/);
    const stored = await fs.readFile(path.join(hubEnv.dataDir, 'operator.json'), 'utf8');
    expect(stored).not.toContain(made.key);
    const list = await operatorKeyCommand(hubEnv, { action: 'list' });
    expect(list).toMatchObject({ action: 'list', keys: [{ id: made.id, label: 'laptop' }] });
    expect(JSON.stringify(list)).not.toContain('aho_');
    expect(await operatorKeyCommand(hubEnv, { action: 'revoke', id: made.id })).toMatchObject({ revoked: true });
  });

  it("sends the app's team screens to the remote hub with the key, and keeps this computer's own", async () => {
    await new Exchange(hubEnv).ensureChannel('kart');
    const made = await operatorKeyCommand(hubEnv, { label: 'laptop' });
    if (made.action !== 'new') throw new Error('expected a key');
    const hub = createHttpMcpHandler({ env: hubEnv, version: 'test', port: 8767, onApprovalRequest: () => {} });
    const seen: string[] = [];
    // The app reaches the hub over HTTP; here straight into its handler.
    const toHub = (async (input: string | URL | Request, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
      seen.push(url);
      return hub.handle(new Request(url.replace('https://hub.example', 'http://127.0.0.1:8767'), init));
    }) as typeof fetch;
    const app = createApiHandler(appEnv, { fetch: toHub });
    const get = async (route: string) => (await app(new Request(`http://127.0.0.1/api/${route}`)))!;

    await expect(remoteHubCommand(appEnv, { url: 'http://hub.example' })).rejects.toThrow(/https/);
    expect(await remoteHubCommand(appEnv, { url: 'https://hub.example/' }, toHub)).toMatchObject({
      mode: 'remote',
      url: 'https://hub.example',
      key: 'missing',
      reach: 'no key',
    });
    // No key: the app says what to do, and never calls the hub.
    const refused = await get('rooms');
    expect(refused.status).toBe(400);
    expect(((await refused.json()) as { error: string }).error).toContain(OPERATOR_KEY_ENV);

    process.env[OPERATOR_KEY_ENV] = made.key;
    expect((await remoteHubCommand(appEnv, {}, toHub)).reach).toBe('ok');
    const { rooms } = (await (await get('rooms')).json()) as { rooms: Array<{ channel: string }> };
    expect(rooms.map((r) => r.channel)).toContain('kart');
    expect(seen.at(-1)).toBe('https://hub.example/op/api/rooms');
    // Sessions stay on this computer.
    const before = seen.length;
    expect((await get('projects')).status).toBe(200);
    expect(seen.length).toBe(before);
    // The key is never in what the app answers.
    expect(JSON.stringify(await (await get('hub-remote')).json())).not.toContain(made.key);

    process.env[OPERATOR_KEY_ENV] = 'aho_wrong';
    expect((await get('rooms')).status).toBe(502);

    expect(await remoteHubCommand(appEnv, { off: true })).toMatchObject({ mode: 'local' });
  });
});

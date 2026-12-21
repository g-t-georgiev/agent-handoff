import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vite-plus/test';
import { Exchange } from '../../core/exchange/exchange.ts';
import { Identities } from '../../core/exchange/identities.ts';
import { TaskBoard } from '../../core/exchange/tasks.ts';
import { resolveEnvironment, type Environment } from '../../core/index.ts';
import { createHttpMcpHandler } from '../../mcp/http.ts';
import { parseTeam } from '../../core/team/check.ts';
import { TeamStore } from '../../core/team/store.ts';
import type { RunOptions } from './handover-request.ts';
import { connectHub, hubEndpoint, hubRunnerCommand, readWorkerConfig, runnerConfigCommand } from './hub-runner.ts';

const HUB = 'http://127.0.0.1:8765';

let root: string;
let hubEnv: Environment;
let workerEnv: Environment;
let repo: string;
let ex: Exchange;
let board: TaskBoard;
let ids: Identities;
let handler: ReturnType<typeof createHttpMcpHandler>;
let key: string;
let calls: Array<{ command: string; args: string[]; cwd: string; input: string; options: RunOptions }>;

const fakeRun =
  (stdout = 'All done.', exitCode = 0) =>
  async (command: string, args: string[], cwd: string, _shell: boolean, input: string, options: RunOptions = {}) => {
    calls.push({ command, args, cwd, input, options });
    return { exitCode, stdout };
  };
/** Reaches the in-process hub instead of the network. */
const connect = (endpoint: string, k: string) =>
  connectHub(endpoint, k, (url, init) => handler.handle(new Request(url, init)));

beforeEach(async () => {
  root = await fs.mkdtemp(path.join(os.tmpdir(), 'agent-handoff-hub-runner-'));
  // Two computers: the hub's data folder and the worker's own.
  hubEnv = resolveEnvironment({ homeDir: path.join(root, 'hub'), platform: 'linux' });
  workerEnv = resolveEnvironment({ homeDir: path.join(root, 'worker'), platform: 'linux' });
  repo = path.join(root, 'repo');
  await fs.mkdir(repo, { recursive: true });
  ex = new Exchange(hubEnv);
  board = new TaskBoard(ex);
  ids = new Identities(hubEnv);
  key = (await ids.add('Codex', { channels: ['game'], key: true })).key!;
  handler = createHttpMcpHandler({ env: hubEnv, version: 'test', port: 8765, onApprovalRequest: () => {} });
  calls = [];
});
afterEach(async () => {
  await fs.rm(root, { recursive: true, force: true });
});

describe('runner for a remote hub', () => {
  it('keeps run settings on the worker and checks the hub address', async () => {
    const saved = await runnerConfigCommand(workerEnv, {
      hub: 'https://hub.example.ts.net/',
      run: 'codex',
      cwd: repo,
      write: true,
    });
    expect(saved.changed).toBe(true);
    expect(await readWorkerConfig(workerEnv)).toEqual({
      hub: 'https://hub.example.ts.net',
      run: { agent: 'codex', cwd: repo, write: true, remote: false },
    });
    // The hub never gets the folder: it is only in the worker's own data folder.
    expect(await fs.readFile(path.join(workerEnv.dataDir, 'runner.json'), 'utf8')).toContain('repo');
    expect(hubEndpoint('https://hub.example.ts.net')).toBe('https://hub.example.ts.net/mcp');
    expect(hubEndpoint('http://127.0.0.1:8765/mcp')).toBe('http://127.0.0.1:8765/mcp');
    expect(() => hubEndpoint('http://hub.example.com')).toThrow(/https/);
    await expect(runnerConfigCommand(workerEnv, { run: 'codex', cwd: path.join(root, 'nope') })).rejects.toThrow(
      /No folder/,
    );
  });

  it('refuses to run without a hub, run settings or a key', async () => {
    await expect(hubRunnerCommand(workerEnv, { key }, fakeRun(), connect)).rejects.toThrow(/hub address/);
    await expect(hubRunnerCommand(workerEnv, { hub: HUB, key }, fakeRun(), connect)).rejects.toThrow(/runner config/);
    await runnerConfigCommand(workerEnv, { run: 'codex', cwd: repo });
    await expect(hubRunnerCommand(workerEnv, { hub: HUB }, fakeRun(), connect)).rejects.toThrow(/AGENT_HANDOFF_KEY/);
    await expect(hubRunnerCommand(workerEnv, { hub: HUB, key: 'ahk_wrong' }, fakeRun(), connect)).rejects.toThrow(
      /refused the key/,
    );
  });

  it("takes the identity's work from the hub, runs it here and posts the results back", async () => {
    await runnerConfigCommand(workerEnv, { hub: HUB, run: 'codex', cwd: repo, write: true });
    await ex.post('game', 'user', 'Why does the lap timer drift?', { to: 'Codex' });
    await board.post(
      'game',
      { name: 'user', admin: true },
      { title: 'Fix the lap timer', text: 'See issue 12', to: 'Codex' },
    );
    await ex.post('game', 'user', 'For someone else', { to: 'Claude' });

    const preview = await hubRunnerCommand(workerEnv, { key }, fakeRun(), connect);
    expect(preview).toMatchObject({ applied: false, identity: 'Codex', hub: `${HUB}/mcp` });
    expect(preview.jobs).toEqual([
      expect.objectContaining({ kind: 'message', id: 1, write: true, cwd: repo }),
      expect.objectContaining({ kind: 'task', id: 1, write: true }),
    ]);
    expect(calls).toEqual([]);

    const applied = await hubRunnerCommand(workerEnv, { key, apply: true }, fakeRun('Fixed it.'), connect);
    expect(applied.jobs.map((j) => j.outcome?.posted)).toEqual(['message 3', 'task completed']);
    expect(calls).toHaveLength(2);
    expect(calls[0]!.cwd).toBe(repo);
    expect(calls[0]!.input).toContain('Why does the lap timer drift?');
    expect(calls[1]!.input).toContain('Task #1 from user: Fix the lap timer');
    expect(calls[1]!.input).toContain('See issue 12');

    const reply = (await ex.read('game', 2))[0]!;
    expect(reply).toMatchObject({ from: 'Codex', replyTo: 1, to: 'user', text: 'Fixed it.' });
    expect((await ex.read('game', 0, 1))[0]!.ackedBy).toEqual(['Codex']);
    expect(await board.get('game', 1)).toMatchObject({
      state: 'completed',
      owner: 'Codex',
      files: [{ name: 'task-1-result.md' }],
    });

    expect((await hubRunnerCommand(workerEnv, { key, apply: true }, fakeRun(), connect)).jobs).toEqual([]);
  });

  it('runs trusted work with write access, untrusted work read-only or not at all', async () => {
    await runnerConfigCommand(workerEnv, { hub: HUB, run: 'codex', cwd: repo, write: true });
    await ids.add('Gemini', { channels: ['game'] });
    await ids.setTrust('Gemini', 'peer');
    await ex.post('game', 'Gemini', 'Trusted and proven', { to: 'Codex', remote: true, verified: true });
    await ex.post('game', 'ChatGPT', 'From a web chat', { to: 'Codex', remote: true });
    const first = await hubRunnerCommand(workerEnv, { key }, fakeRun(), connect);
    expect(first.jobs).toEqual([expect.objectContaining({ id: 1, trust: 'peer', write: true })]);
    expect(first.skipped).toEqual([expect.objectContaining({ id: 2, why: expect.stringContaining('remote agent') })]);

    await runnerConfigCommand(workerEnv, { run: 'codex', cwd: repo, write: true, fromRemote: true });
    await ids.setTrust('Gemini', 'remote');
    const second = await hubRunnerCommand(workerEnv, { key }, fakeRun(), connect);
    expect(second.jobs.map((j) => [j.id, j.write])).toEqual([
      [1, false],
      [2, false],
    ]);
  });

  it('lets only one taker claim work, and only the claimer post its result', async () => {
    await ex.post('game', 'user', 'Answer me', { to: 'Codex' });
    await board.post('game', { name: 'user', admin: true }, { title: 'A task', to: 'Codex' });
    const a = await connect(`${HUB}/mcp`, key);
    const b = await connect(`${HUB}/mcp`, key);
    const claims = await Promise.all([
      a.call('claim_work', { channel: 'game', kind: 'message', id: 1 }),
      b.call('claim_work', { channel: 'game', kind: 'message', id: 1 }),
    ]);
    expect(claims.filter((c) => (c as { claimed: boolean }).claimed)).toHaveLength(1);
    await expect(a.call('post_result', { channel: 'game', kind: 'task', id: 1, output: 'x' })).rejects.toThrow(
      /claim it first/,
    );
    await expect(a.call('claim_work', { channel: 'docs', kind: 'task', id: 1 })).rejects.toThrow(/No access/);
    await a.close();
    await b.close();

    // Connectors and tokens without an identity get no work tools.
    const token = 't'.repeat(40);
    const tokenHub = createHttpMcpHandler({
      env: hubEnv,
      version: 'test',
      port: 8765,
      staticToken: token,
      onApprovalRequest: () => {},
    });
    const anonymous = await connectHub(`${HUB}/mcp`, token, (url, init) => tokenHub.handle(new Request(url, init)));
    await expect(anonymous.call('list_my_work', {})).rejects.toThrow(/no list_my_work tool/);
    await anonymous.close();
  });

  it('waits for work and returns as soon as some arrives', async () => {
    const hub = await connect(`${HUB}/mcp`, key);
    const started = Date.now();
    setTimeout(() => void ex.post('game', 'user', 'Arrived', { to: 'Codex' }), 300);
    const listed = (await hub.call('wait_for_work', { seconds: 10 })) as { items: Array<{ summary: string }> };
    expect(listed.items.map((i) => i.summary)).toEqual(['Arrived']);
    expect(Date.now() - started).toBeLessThan(8000);
    await hub.close();
  });

  it("gives a proven identity its brief and the roster tools, and puts the brief in the worker's prompt", async () => {
    await new TeamStore(hubEnv).apply(
      parseTeam({
        version: 1,
        project: 'game',
        channels: ['game'],
        rules: { all: ['Always write a test first.'], files: [] },
        members: {
          Lead: { identity: 'Planner', kind: 'connector', role: 'coordinator' },
          Worker: { identity: 'Codex', rules: ['Worker rule.'] },
        },
      }).config!,
      { hash: 'h' },
    );
    await ids.add('Planner', { channels: ['game'] });
    await runnerConfigCommand(workerEnv, { hub: HUB, run: 'codex', cwd: repo });
    const hub = await connect(`${HUB}/mcp`, key);
    const brief = (await hub.call('get_brief', { format: 'text' })) as string;
    expect(brief).toContain('# Brief: Worker on game');
    expect(brief).toContain('Worker rule. (for you)');
    // Over the live link the tool answers for the caller only; there is no member to pick.
    await expect(hub.call('get_team', { project: 'game' })).rejects.toThrow(/Only coordinators/);
    await expect(hub.call('propose_team_change', { project: 'game', summary: 'More' })).rejects.toThrow(
      /Only coordinators/,
    );
    await hub.close();

    await ex.post('game', 'user', 'Why does the lap timer drift?', { to: 'Codex' });
    await hubRunnerCommand(workerEnv, { key, apply: true }, fakeRun(), connect);
    expect(calls[0]!.input.startsWith('# Brief: Worker on game')).toBe(true);
    expect(calls[0]!.input).toContain('Why does the lap timer drift?');
  });
});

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
import { readRouting } from '../../core/team/route.ts';
import { PulseStore } from '../../core/exchange/pulse.ts';
import { readUsage } from '../../core/team/usage.ts';
import { policyFile, TeamStore } from '../../core/team/store.ts';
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
  await fs.rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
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

  it('starts the model the hub routes to, and the hub logs which one ran', async () => {
    await fs.mkdir(hubEnv.dataDir, { recursive: true });
    await fs.writeFile(
      policyFile(hubEnv),
      JSON.stringify({
        version: 1,
        models: {
          'claude-medium': { vendor: 'claude', id: 'claude-sonnet-5-5' },
          'claude-large': { vendor: 'claude', id: 'claude-opus-5-5', fallback: 'claude-medium' },
          'gpt-small': { vendor: 'openai', id: 'gpt-5.5-mini' },
          'gpt-large': { vendor: 'openai', id: 'gpt-5.5', effort: 'high' },
        },
      }),
    );
    await new TeamStore(hubEnv).apply(
      parseTeam({
        version: 1,
        project: 'game',
        channels: ['game'],
        tiers: { light: { openai: 'gpt-small' }, heavy: { claude: 'claude-large', openai: 'gpt-large' } },
        members: { Worker: { identity: 'Codex', tiers: ['heavy'] } },
      }).config!,
      { hash: 'h' },
    );
    await runnerConfigCommand(workerEnv, { hub: HUB, run: 'codex', cwd: repo });
    await board.post('game', { name: 'user' }, { title: 'Plan the netcode', to: 'Codex', tier: 'heavy' });
    await board.post('game', { name: 'user' }, { title: 'Fix a typo', to: 'Codex', tier: 'light' });
    const result = await hubRunnerCommand(workerEnv, { key, apply: true }, fakeRun(), connect);
    expect(calls).toHaveLength(1);
    // The tools for the work come first; the key itself is on no command line.
    expect(calls[0]!.args.slice(0, 2)).toEqual(['exec', '-c']);
    expect(calls[0]!.args[2]).toMatch(/^mcp_servers\.handoff-work=.*'work','game','task','1','--hub'.*env_vars=/);
    expect(calls[0]!.args.join(' ')).not.toContain(key);
    expect(calls[0]!.args.slice(3, 7)).toEqual(['-m', 'gpt-5.5', '-c', 'model_reasoning_effort="high"']);
    expect(result.skipped[0]!.why).toMatch(/not routed: Worker may not run light tasks/);
    // The worker holds no team configuration: the routing log is on the hub, with the model from hub policy.
    expect(await readRouting(ex, 'game')).toMatchObject([
      { kind: 'task', id: 1, identity: 'Codex', tier: 'heavy', alias: 'gpt-large', model: 'gpt-5.5', attempts: 1 },
    ]);
  });

  it('starts the run on the hub at claim, takes heartbeats only from its runner, and ends it with the result', async () => {
    await ids.add('Gemini', { channels: ['game'], key: true });
    await runnerConfigCommand(workerEnv, { hub: HUB, run: 'codex', cwd: repo });
    await board.post('game', { name: 'user' }, { title: 'Check the netcode', to: 'Codex' });
    const hub = await connect(`${HUB}/mcp`, key);
    await expect(hub.call('heartbeat_work', { channel: 'game', kind: 'task', id: 1 })).rejects.toThrow(
      /claim it first/,
    );
    await hub.call('claim_work', { channel: 'game', kind: 'task', id: 1, agent: 'codex' });
    await hub.call('heartbeat_work', { channel: 'game', kind: 'task', id: 1, activity: ['reading net.ts'] });
    const pulse = new PulseStore(ex);
    expect((await pulse.read('game')).runs['task 1']).toMatchObject({ identity: 'Codex', agent: 'codex' });
    expect((await pulse.read('game')).runs['task 1']!.activity[0]!.text).toBe('reading net.ts');
    await hub.call('post_result', {
      channel: 'game',
      kind: 'task',
      id: 1,
      output: 'Fine',
      exitCode: 0,
      agent: 'codex',
    });
    expect((await pulse.read('game')).runs['task 1']).toMatchObject({ exitCode: 0 });
    expect((await pulse.read('game')).seen.codex).toBeDefined();
    await hub.close();
  });

  it('sends the files under review with the claim, so the worker needs no access to the hub', async () => {
    await runnerConfigCommand(workerEnv, { hub: HUB, run: 'codex', cwd: repo });
    await board.post('game', { name: 'user', admin: true }, { title: 'Write it', to: 'Worker', reviewer: 'Codex' });
    await board.claim('game', { name: 'Worker' }, 1);
    await ex.put('game', 'lap.md', new TextEncoder().encode('lap timer notes'));
    await board.update('game', { name: 'Worker' }, 1, { state: 'completed', files: ['lap.md'] });
    await hubRunnerCommand(workerEnv, { key, apply: true }, fakeRun('Good.\nVERDICT: APPROVE'), connect);
    expect(calls[0]!.input).toContain('=== lap.md, version 1 ===\nlap timer notes');
    expect((await board.get('game', 1)).state).toBe('completed');
  });

  it('sends why a task came back with the claim', async () => {
    await runnerConfigCommand(workerEnv, { hub: HUB, run: 'codex', cwd: repo });
    await board.post('game', { name: 'user', admin: true }, { title: 'Name the car', to: 'Codex', reviewer: 'Dana' });
    await hubRunnerCommand(workerEnv, { key, apply: true }, fakeRun('Red Fox'), connect);
    await board.review('game', { name: 'Dana' }, 2, { approve: false, note: 'Add a number.' });
    await hubRunnerCommand(workerEnv, { key, apply: true }, fakeRun('Red Fox 7'), connect);
    expect(calls[1]!.input).toContain('Add a number.');
    expect(calls[1]!.input).toContain('=== task-1-result.md, version 1 ===\nRed Fox');
  });

  it("records the worker's usage, and refuses a claim over budget", async () => {
    await new TeamStore(hubEnv).apply(
      parseTeam({
        version: 1,
        project: 'game',
        channels: ['game'],
        members: { Helper: { identity: 'Codex', budget: { daily: { tokens: 500 } } } },
      }).config!,
      { hash: 'h2' },
    );
    await board.post('game', { name: 'user' }, { title: 'One', to: 'Codex' });
    await board.post('game', { name: 'user' }, { title: 'Two', to: 'Codex' });
    const hub = await connect(`${HUB}/mcp`, key);
    await hub.call('claim_work', { channel: 'game', kind: 'task', id: 1, agent: 'codex' });
    await hub.call('post_result', {
      channel: 'game',
      kind: 'task',
      id: 1,
      output: 'Done',
      exitCode: 0,
      agent: 'codex',
      usage: { input: 400, output: 200, durationMs: 1200 },
    });
    expect(await readUsage(ex, 'game')).toEqual([
      expect.objectContaining({ identity: 'Codex', member: 'Helper', tokens: 600, durationMs: 1200, source: 'worker' }),
    ]);
    const listed = (await hub.call('list_my_work', { agent: 'codex' })) as {
      items: Array<{ id: number; route: unknown }>;
    };
    expect(listed.items.find((i) => i.id === 2)!.route).toEqual({
      refused: expect.stringMatching(/^over budget: Helper/),
    });
    expect(await hub.call('claim_work', { channel: 'game', kind: 'task', id: 2, agent: 'codex' })).toMatchObject({
      claimed: false,
      why: expect.stringMatching(/^over budget/),
    });
    await hub.close();
  });
});

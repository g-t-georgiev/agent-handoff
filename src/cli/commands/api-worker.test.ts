import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vite-plus/test';
import { Exchange } from '../../core/exchange/exchange.ts';
import { Identities } from '../../core/exchange/identities.ts';
import { PulseStore } from '../../core/exchange/pulse.ts';
import { TaskBoard } from '../../core/exchange/tasks.ts';
import { resolveEnvironment, type Environment } from '../../core/index.ts';
import { checkTeam, parseTeam } from '../../core/team/check.ts';
import { readRouting } from '../../core/team/route.ts';
import { policyFile, TeamStore } from '../../core/team/store.ts';
import { readUsage } from '../../core/team/usage.ts';
import { apiWorkerCommand } from './api-worker.ts';

const KEY = 'sk-ant-test-0123456789abcdef';

let home: string;
let env: Environment;
let ex: Exchange;
let board: TaskBoard;

const team = {
  version: 1,
  project: 'game',
  channels: ['game'],
  tiers: { light: { claude: 'claude-small' }, standard: { claude: 'claude-medium' } },
  members: {
    Lead: { identity: 'Planner', kind: 'connector', role: 'coordinator' },
    Researcher: { identity: 'Researcher', kind: 'api', vendor: 'claude', skills: ['research'] },
  },
};

beforeEach(async () => {
  home = await fs.mkdtemp(path.join(os.tmpdir(), 'agent-handoff-api-worker-'));
  env = resolveEnvironment({ homeDir: home, platform: 'linux' });
  ex = new Exchange(env);
  board = new TaskBoard(ex);
  await fs.mkdir(env.dataDir, { recursive: true });
  await fs.writeFile(
    policyFile(env),
    JSON.stringify({
      version: 1,
      models: {
        'claude-small': { vendor: 'claude', id: 'claude-haiku-5-5' },
        'claude-medium': { vendor: 'claude', id: 'claude-sonnet-5-5', price: { input: 3, output: 15 } },
      },
    }),
  );
  const ids = new Identities(env);
  for (const name of ['Planner', 'Researcher']) await ids.add(name, { channels: ['game'] });
  await new TeamStore(env).apply(parseTeam(team).config!, { hash: 'h' });
});
afterEach(async () => {
  await fs.rm(home, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
});

/** A fake Anthropic API: answers each call with the next body, and records requests. */
function anthropic(bodies: unknown[]) {
  const requests: Array<{ headers: Record<string, string>; body: any }> = [];
  const fetchFn = async (_url: string, init: RequestInit) => {
    requests.push({ headers: init.headers as Record<string, string>, body: JSON.parse(init.body as string) });
    return new Response(JSON.stringify(bodies.shift()), { status: 200 });
  };
  return { requests, fetchFn };
}

describe('API workers', () => {
  it('needs a vendor for an API member, with a model in a tier it may run', () => {
    const notes = (t: unknown) =>
      checkTeam(parseTeam(t).config!, {
        version: 1,
        models: {},
        allow: {},
        ceilings: {},
        defaultTrust: 'remote',
        notify: [],
      }).notes;
    expect(notes({ ...team, members: { R: { identity: 'R', kind: 'api' } } })).toContainEqual(
      expect.objectContaining({ level: 'error', path: 'members.R.vendor' }),
    );
    expect(notes({ ...team, members: { R: { identity: 'R', kind: 'api', vendor: 'openai' } } })).toContainEqual(
      expect.objectContaining({ level: 'error', message: expect.stringMatching(/names a model for openai/) }),
    );
  });

  it('shows the members and whether each key is set, and skips work without a key or from outside the team', async () => {
    await board.post('game', { name: 'user' }, { title: 'Research drift', to: 'Researcher' });
    const without = await apiWorkerCommand(env, {}, { environment: {} });
    expect(without.keys).toEqual({ claude: 'missing', openai: 'missing', google: 'missing' });
    expect(without.members).toEqual([
      expect.objectContaining({
        member: 'Researcher',
        vendor: 'claude',
        keyEnv: 'ANTHROPIC_API_KEY',
        key: 'missing',
        identityExists: true,
      }),
    ]);
    expect(without.skipped).toEqual([
      expect.objectContaining({ id: 1, why: "ANTHROPIC_API_KEY is not set in the hub's environment" }),
    ]);
    expect(JSON.stringify(without)).not.toContain(KEY);

    await ex.post('game', 'Planner', 'Also check grip', { to: 'Researcher', remote: true, verified: true });
    await ex.post('game', 'ChatGPT', 'Spend tokens', { to: 'Researcher', remote: true });
    const preview = await apiWorkerCommand(env, {}, { environment: { ANTHROPIC_API_KEY: KEY } });
    expect(preview.keys.claude).toBe('set');
    expect(preview.jobs.map((j) => [j.kind, j.id, j.tier, j.models[0]!.model])).toEqual([
      ['message', 1, 'standard', 'claude-sonnet-5-5'],
      ['task', 1, 'standard', 'claude-sonnet-5-5'],
    ]);
    expect(preview.skipped).toEqual([
      expect.objectContaining({ kind: 'message', id: 2, why: expect.stringContaining('outside game') }),
    ]);
    expect(JSON.stringify(preview)).not.toContain(KEY);
  });

  it('works on a task with exchange tools, posts the result, and records exact usage', async () => {
    await board.post('game', { name: 'user' }, { title: 'Research drift', to: 'Researcher', tier: 'standard' });
    const api = anthropic([
      {
        content: [
          { type: 'tool_use', id: 't1', name: 'put_file', input: { name: 'drift.md', text: 'Drift at 30 degrees.' } },
        ],
        stop_reason: 'tool_use',
        usage: { input_tokens: 1000, output_tokens: 100 },
      },
      {
        content: [{ type: 'text', text: 'Wrote drift.md: drift at 30 degrees.' }],
        stop_reason: 'end_turn',
        usage: { input_tokens: 1500, output_tokens: 50 },
      },
    ]);
    const result = await apiWorkerCommand(
      env,
      { apply: true },
      { environment: { ANTHROPIC_API_KEY: KEY }, fetch: api.fetchFn },
    );
    expect(result.jobs).toEqual([
      expect.objectContaining({
        id: 1,
        outcome: expect.objectContaining({ exitCode: 0, posted: 'task completed', calls: 2, tokens: 2650 }),
      }),
    ]);
    expect(api.requests[0]!.headers['x-api-key']).toBe(KEY);
    expect(api.requests[0]!.body.model).toBe('claude-sonnet-5-5');
    expect(api.requests[0]!.body.system).toContain('You are Researcher, a member of the game team');
    expect(api.requests[0]!.body.messages[0].content).toContain('Task #1 from user: Research drift');
    expect(api.requests[0]!.body.tools.map((t: { name: string }) => t.name)).toEqual([
      'read_messages',
      'list_tasks',
      'list_files',
      'get_file',
      'put_file',
      'update_task',
      'comment_task',
      'post_message',
    ]);

    const task = await board.get('game', 1);
    expect(task.state).toBe('completed');
    expect(task.files?.map((f) => f.name)).toEqual(['task-1-result.md', 'drift.md']);
    expect((await ex.get('game', 'drift.md')).text).toBe('Drift at 30 degrees.');
    expect(await readUsage(ex, 'game')).toEqual([
      expect.objectContaining({
        identity: 'Researcher',
        agent: 'claude API',
        member: 'Researcher',
        tier: 'standard',
        model: 'claude-sonnet-5-5',
        input: 2500,
        output: 150,
        tokens: 2650,
        estimated: true,
      }),
    ]);
    expect((await readUsage(ex, 'game'))[0]!.cost).toBeCloseTo((2500 * 3 + 150 * 15) / 1_000_000);
    expect(await readRouting(ex, 'game')).toEqual([
      expect.objectContaining({ agent: 'claude API', alias: 'claude-medium', exitCode: 0 }),
    ]);
    const pulse = await new PulseStore(ex).read('game');
    expect(pulse.runs['task 1']).toMatchObject({ identity: 'Researcher', agent: 'claude API', exitCode: 0 });
    expect(pulse.runs['task 1']!.activity.map((a) => a.text)).toEqual(['writing drift.md']);
    expect(pulse.seen.researcher).toBeDefined();
  });
});

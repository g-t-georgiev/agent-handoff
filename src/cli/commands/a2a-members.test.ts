import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vite-plus/test';
import { resolveEnvironment, type Environment } from '../../core/env.ts';
import { Exchange } from '../../core/exchange/exchange.ts';
import { Identities } from '../../core/exchange/identities.ts';
import { TaskBoard } from '../../core/exchange/tasks.ts';
import { checkTeam, parseTeam } from '../../core/team/check.ts';
import { TeamStore } from '../../core/team/store.ts';
import { a2aMembersCommand } from './a2a-members.ts';
import { resolveAgent } from '../../core/team/a2a-client.ts';

let home: string;
let env: Environment;

const team = {
  version: 1,
  project: 'kart',
  channels: ['kart'],
  tiers: { standard: { claude: 'sonnet' } },
  members: {
    Lead: { identity: 'Planner', role: 'coordinator' },
    Partner: { identity: 'partner', kind: 'a2a', agent: 'https://partner.example', keyEnv: 'PARTNER_TOKEN' },
  },
};

beforeEach(async () => {
  home = await fs.mkdtemp(path.join(os.tmpdir(), 'agent-handoff-a2a-members-'));
  env = resolveEnvironment({ homeDir: home, platform: 'linux' });
  await fs.mkdir(env.dataDir, { recursive: true });
  await fs.writeFile(
    path.join(env.dataDir, 'hub.json'),
    JSON.stringify({ version: 1, models: { sonnet: { vendor: 'claude', id: 'claude-sonnet-5-5' } } }),
  );
  const ids = new Identities(env);
  for (const name of ['Planner', 'partner']) await ids.add(name, { channels: ['kart'] });
  const parsed = parseTeam(team);
  expect(parsed.notes.filter((n) => n.level === 'error')).toEqual([]);
  await new TeamStore(env).apply(parsed.config!, { hash: 'h' });
});
afterEach(async () => {
  await fs.rm(home, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
});

/** An outside A2A agent: its card, and tasks whose next states the test sets. */
function fakeAgent(options: { cardUrl?: string } = {}) {
  const calls: Array<{ method: string; params: any; auth: string | null }> = [];
  const next: string[] = [];
  let note = '';
  let artifacts: unknown[] = [];
  const tasks = new Map<string, { state: string }>();
  const task = (id: string) => ({
    kind: 'task',
    id,
    contextId: 'ctx-1',
    status: {
      state: tasks.get(id)!.state,
      ...(note
        ? { message: { kind: 'message', role: 'agent', messageId: 'n', parts: [{ kind: 'text', text: note }] } }
        : {}),
    },
    ...(tasks.get(id)!.state === 'completed' ? { artifacts } : {}),
  });
  const fetch = async (url: string, init: RequestInit) => {
    if (url === 'https://partner.example/.well-known/agent-card.json') {
      return Response.json({ name: 'Partner Bot', url: options.cardUrl ?? 'https://partner.example/rpc' });
    }
    if (url !== 'https://partner.example/rpc') return new Response('no', { status: 404 });
    const body = JSON.parse(init.body as string) as { id: string; method: string; params: any };
    calls.push({ method: body.method, params: body.params, auth: new Headers(init.headers).get('authorization') });
    const reply = (result: unknown) => Response.json({ jsonrpc: '2.0', id: body.id, result });
    if (body.method === 'message/send') {
      const taskId = body.params.message.taskId as string | undefined;
      if (body.params.message.metadata?.fromHub?.message) {
        return reply({
          kind: 'message',
          role: 'agent',
          messageId: 'r',
          contextId: 'ctx-1',
          parts: [{ kind: 'text', text: 'Four races, one per season.' }],
        });
      }
      const id = taskId ?? `t${tasks.size + 1}`;
      tasks.set(id, { state: next.shift() ?? 'working' });
      return reply(task(id));
    }
    if (body.method === 'tasks/get') {
      const t = tasks.get(body.params.id)!;
      t.state = next.shift() ?? t.state;
      return reply(task(body.params.id));
    }
    if (body.method === 'tasks/cancel') {
      tasks.get(body.params.id)!.state = 'canceled';
      return reply(task(body.params.id));
    }
    return Response.json({ jsonrpc: '2.0', id: body.id, error: { code: -32601, message: 'no' } });
  };
  return {
    fetch,
    calls,
    step: (state: string, text = '') => {
      next.push(state);
      note = text;
    },
    artifacts: (a: unknown[]) => {
      artifacts = a;
    },
  };
}

const environment = { PARTNER_TOKEN: 'partner-secret-token' };
const board = () => new TaskBoard(new Exchange(env));
const run = (agent: ReturnType<typeof fakeAgent>, env_ = environment) =>
  a2aMembersCommand(env, { apply: true }, { environment: env_, fetch: agent.fetch });

describe('outside agents over A2A', () => {
  it('speaks A2A 1.0 with an agent that offers it, and takes an answer given on the board', async () => {
    const calls: Array<{ version: string | null; method: string; params: any }> = [];
    const states = ['TASK_STATE_INPUT_REQUIRED', 'TASK_STATE_WORKING', 'TASK_STATE_COMPLETED'];
    const fetch = async (url: string, init: RequestInit) => {
      if (url.endsWith('/.well-known/agent-card.json')) {
        const at = (protocolBinding: string, protocolVersion: string) => ({
          url: 'https://partner.example/v1',
          protocolBinding,
          protocolVersion,
          tenant: 'studio',
        });
        return Response.json({ name: 'New Bot', supportedInterfaces: [at('GRPC', '1.0'), at('JSONRPC', '1.0')] });
      }
      const body = JSON.parse(init.body as string);
      calls.push({ version: new Headers(init.headers).get('A2A-Version'), method: body.method, params: body.params });
      const state = states.shift()!;
      const task = {
        id: 'r1',
        contextId: 'c1',
        status: { state, message: { messageId: 'n', role: 'ROLE_AGENT', parts: [{ text: `now ${state}` }] } },
        ...(state === 'TASK_STATE_COMPLETED'
          ? {
              artifacts: [
                { artifactId: 'a', parts: [{ text: 'Four races.' }] },
                { artifactId: 'b', parts: [{ raw: 'YSxiCg==', filename: 'races.csv', mediaType: 'text/csv' }] },
              ],
            }
          : {}),
      };
      return Response.json({ jsonrpc: '2.0', id: body.id, result: body.method === 'SendMessage' ? { task } : task });
    };
    const go = () => a2aMembersCommand(env, { apply: true }, { environment, fetch });
    await board().post('kart', { name: 'user', admin: true }, { title: 'Plan the season', to: 'partner' });
    await go();
    expect(calls[0]).toMatchObject({
      version: '1.0',
      method: 'SendMessage',
      params: {
        tenant: 'studio',
        message: { role: 'ROLE_USER', parts: [{ text: expect.stringContaining('Plan the season') }] },
        configuration: { returnImmediately: true },
      },
    });
    expect((await board().get('kart', 1)).state).toBe('input-required');
    // Answer in the app: back on the board with a note. The outside task goes on, it is not started again.
    await board().update('kart', { name: 'user', admin: true }, 1, { state: 'submitted', note: 'Four of them.' });
    await go();
    expect(calls[1]).toMatchObject({
      method: 'SendMessage',
      params: { message: { taskId: 'r1', contextId: 'c1', parts: [{ text: 'user: Four of them.' }] } },
    });
    await go();
    expect(calls[2]).toMatchObject({ method: 'GetTask', params: { id: 'r1', tenant: 'studio' } });
    expect(calls).toHaveLength(3);
    const done = await board().get('kart', 1);
    expect([done.state, done.files.map((f) => f.name)]).toEqual([
      'completed',
      ['task-1-result.md', 'task-1-races.csv'],
    ]);
  });

  it('needs its token before any work goes out, and says so without the value', async () => {
    await board().post('kart', { name: 'user', admin: true }, { title: 'Plan the season', to: 'partner' });
    const preview = await a2aMembersCommand(env, {}, { environment: {} });
    expect(preview.members[0]).toMatchObject({ member: 'Partner', key: 'missing', keyEnv: 'PARTNER_TOKEN' });
    expect(preview.skipped[0]!.why).toContain('PARTNER_TOKEN is not set');
    const ready = await a2aMembersCommand(env, {}, { environment });
    expect(ready.jobs).toHaveLength(1);
    expect(JSON.stringify(ready)).not.toContain('partner-secret-token');
  });

  it('sends a task, passes on progress and a question, returns the answer, and lands the result in review', async () => {
    await board().post(
      'kart',
      { name: 'user', admin: true },
      {
        title: 'Plan the season',
        text: 'Use the key sk-ant-api03-abcdefghijklmnopqrstuvwxyz0123456789 nowhere.',
        to: 'partner',
        criteria: ['Four races'],
        reviewer: 'Planner',
      },
    );
    const agent = fakeAgent();

    agent.step('working');
    let round = await run(agent);
    expect(round.jobs[0]!.outcome).toContain('working');
    const sent = agent.calls[0]!;
    expect(sent.method).toBe('message/send');
    expect(sent.auth).toBe('Bearer partner-secret-token');
    // The hub's own labels stay under fromHub, so an agent never reads them as its own fields.
    expect(sent.params.message.metadata).toEqual({ fromHub: { project: 'kart', channel: 'kart', task: 1 } });
    const brief = sent.params.message.parts[0].text as string;
    expect(brief).toContain('Plan the season');
    expect(brief).toContain('Four races');
    expect(brief).toContain('reached over A2A');
    expect(brief).not.toContain('sk-ant-api03');
    expect((await board().get('kart', 1)).state).toBe('working');

    agent.step('working', 'Drafting the calendar');
    await run(agent);
    expect((await board().get('kart', 1)).progress?.at(-1)?.note).toBe('Drafting the calendar');

    agent.step('input-required', 'Which tracks are ready?');
    round = await run(agent);
    expect(round.followed[0]!.outcome).toBe('asks for input');
    let card = await board().get('kart', 1);
    expect(card.state).toBe('input-required');
    expect(card.history.at(-1)!.note).toBe('Partner Bot asks: Which tracks are ready?');

    // Nobody answered yet: nothing goes out.
    const before = agent.calls.length;
    await run(agent);
    expect(agent.calls.length).toBe(before);

    await board().comment('kart', { name: 'user', admin: true }, 1, 'Desert and Harbour.');
    agent.step('working');
    round = await run(agent);
    const answer = agent.calls.at(-1)!;
    expect(answer.params.message).toMatchObject({ taskId: 't1', contextId: 'ctx-1' });
    expect(answer.params.message.parts[0].text).toContain('Desert and Harbour.');
    expect((await board().get('kart', 1)).state).toBe('working');

    agent.artifacts([
      { artifactId: 'a', name: 'season.md', parts: [{ kind: 'text', text: '1. Desert\n2. Harbour' }] },
      {
        artifactId: 'b',
        name: 'logo.png',
        parts: [{ kind: 'file', file: { name: 'logo.png', bytes: Buffer.from('png').toString('base64') } }],
      },
    ]);
    agent.step('completed', '');
    round = await run(agent);
    expect(round.followed[0]!.outcome).toContain('in review');
    card = await board().get('kart', 1);
    expect(card.inReview).toBeDefined();
    expect(card.files.map((f) => f.name)).toEqual(['task-1-result.md', 'task-1-logo.png']);
    const result = await new Exchange(env).get('kart', 'task-1-result.md');
    expect(result.text).toContain('## season.md');
    expect(result.text).toContain('1. Desert');

    // Finished: nothing more to follow.
    const after = await a2aMembersCommand(env, {}, { environment });
    expect(after.followed).toEqual([]);
  });

  it('answers a chat message under the member name, in its conversation', async () => {
    const message = await new Exchange(env).post('kart', 'Planner', 'How many races?', { to: 'partner' });
    const agent = fakeAgent();
    const round = await run(agent);
    expect(round.jobs[0]).toMatchObject({ kind: 'message', id: message.id });
    expect(agent.calls[0]!.params.message.parts[0].text).toContain('Planner in channel kart');
    const messages = await new Exchange(env).read('kart');
    const reply = messages.at(-1)!;
    expect(reply).toMatchObject({ from: 'partner', text: 'Four races, one per season.', replyTo: message.id });
    expect(messages[0]!.ackedBy).toContain('partner');
  });

  it("cancels the agent's task when the card is canceled", async () => {
    await board().post('kart', { name: 'user', admin: true }, { title: 'Plan the season', to: 'partner' });
    const agent = fakeAgent();
    agent.step('working');
    await run(agent);
    await board().update('kart', { name: 'user', admin: true }, 1, { state: 'canceled' });
    const round = await run(agent);
    expect(agent.calls.at(-1)!.method).toBe('tasks/cancel');
    expect(round.followed[0]!.outcome).toContain('canceled');
  });

  it('never calls an address the card points to on another origin', async () => {
    await board().post('kart', { name: 'user', admin: true }, { title: 'Plan the season', to: 'partner' });
    const agent = fakeAgent({ cardUrl: 'http://169.254.169.254/rpc' });
    const round = await run(agent);
    expect(round.skipped[0]!.why).toContain("only calls the card's own origin");
    expect(agent.calls).toEqual([]);
    expect((await board().get('kart', 1)).state).toBe('submitted');
  });
});

describe('resolveAgent on this computer', () => {
  const resolve = (agent: string, url: string) =>
    resolveAgent(agent, (async () => Response.json({ url, name: 'Local' })) as unknown as typeof fetch);

  it('takes another name of this computer, but keeps calling the one the card was read from', async () => {
    expect((await resolve('http://localhost:4402', 'http://127.0.0.1:4402/a2a')).endpoint).toBe(
      'http://localhost:4402/a2a',
    );
    expect((await resolve('http://127.0.0.1:4402', 'http://[::1]:4402/a2a')).endpoint).toBe(
      'http://127.0.0.1:4402/a2a',
    );
  });

  it('refuses another port or scheme here, and any other host', async () => {
    for (const url of ['http://127.0.0.1:4403/a2a', 'https://127.0.0.1:4402/a2a', 'http://192.168.1.5:4402/a2a']) {
      await expect(resolve('http://localhost:4402', url)).rejects.toThrow(/only calls the card's own origin/);
    }
    await expect(resolve('https://agent.example.com', 'https://127.0.0.1/a2a')).rejects.toThrow(/own origin/);
  });
});

describe('A2A members in a team configuration', () => {
  const errors = (members: Record<string, unknown>) => {
    const parsed = parseTeam({ ...team, members: { Lead: team.members.Lead, ...members } });
    const notes = parsed.config
      ? checkTeam(parsed.config, {
          version: 1,
          models: { sonnet: { vendor: 'claude', id: 'claude-sonnet-5-5' } },
          allow: {},
          ceilings: {},
          defaultTrust: 'remote',
          notify: [],
        }).notes
      : parsed.notes;
    return notes.filter((n) => n.level === 'error').map((n) => n.message);
  };

  it('needs an agent address over https, and a keyEnv that names a variable', () => {
    expect(errors({ P: { identity: 'p', kind: 'a2a' } }).join()).toContain('needs the address of its agent card');
    expect(errors({ P: { identity: 'p', kind: 'a2a', agent: 'http://partner.example' } }).join()).toContain(
      'https only',
    );
    expect(errors({ P: { identity: 'p', kind: 'a2a', agent: 'http://localhost:4402' } })).toEqual([]);
    expect(errors({ P: { identity: 'p', kind: 'a2a', agent: 'https://x.example', keyEnv: 'lower' } }).join()).toContain(
      'environment variable name',
    );
  });
});

import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vite-plus/test';
import { resolveEnvironment, type Environment } from '../env.ts';
import { Exchange } from '../exchange/exchange.ts';
import { TaskBoard } from '../exchange/tasks.ts';
import { toolSpecs, WorkSession, workTools } from '../../cli/commands/work-session.ts';
import { runWorker, type WorkerRun } from './loop.ts';
import { VendorError, type ModelReply, type ModelRequest } from './vendors.ts';

let home: string;
let env: Environment;
let ex: Exchange;
let board: TaskBoard;

beforeEach(async () => {
  home = await fs.mkdtemp(path.join(os.tmpdir(), 'agent-handoff-loop-'));
  env = resolveEnvironment({ homeDir: home, platform: 'linux' });
  ex = new Exchange(env);
  board = new TaskBoard(ex);
});
afterEach(async () => {
  await fs.rm(home, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
});

const reply = (r: Partial<ModelReply>): ModelReply => ({
  text: '',
  calls: [],
  usage: { input: 100, output: 10 },
  stop: r.calls?.length ? 'tools' : 'done',
  ...r,
});

/** A scripted model: answers each call with the next reply, and records the requests. */
function scripted(replies: Array<ModelReply | Error>) {
  const requests: ModelRequest[] = [];
  const call = async (request: ModelRequest) => {
    requests.push(structuredClone(request));
    const next = replies.shift();
    if (!next) throw new Error('no more replies');
    if (next instanceof Error) throw next;
    return next;
  };
  return { requests, call };
}

const base = (
  call: WorkerRun['call'],
  extra: Partial<WorkerRun> = {},
  kind: 'task' | 'message' = 'message',
): WorkerRun => ({
  tools: toolSpecs(workTools({ kind, trusted: true, write: false, coordinator: false })),
  tool: async (name, input) => {
    const session = new WorkSession(env, { identity: 'Researcher', channel: 'game', kind, id: 1, write: false });
    const { text, error } = await session.call(name, input);
    return error ? `Error: ${text}` : text;
  },
  vendor: 'claude',
  models: [{ alias: 'claude-medium', model: 'claude-sonnet-5-5' }],
  system: 'sys',
  prompt: 'Research drift physics',
  call,
  ...extra,
});

describe('API worker loop', () => {
  it('uses only exchange tools, as its identity, and answers with what it printed last', async () => {
    await ex.put('game', 'notes.md', new TextEncoder().encode('Drift: 30 degrees'));
    await ex.post('game', 'user', 'Keep it short', { to: 'Researcher' });
    const task = await board.post('game', { name: 'user' }, { title: 'Drift', to: 'Researcher' });
    await board.claim('game', { name: 'Researcher' }, task.id);
    const model = scripted([
      reply({
        calls: [
          { id: 'a', name: 'update_task', input: { progress: { steps: 2, note: 'Read, then write' } } },
          { id: 'b', name: 'get_file', input: { name: 'notes.md' } },
          { id: 'c', name: 'read_messages', input: { limit: 5 } },
        ],
      }),
      reply({
        calls: [
          {
            id: 'd',
            name: 'put_file',
            input: { name: 'drift.md', text: 'Use 30 degrees. key sk-ant-api03-' + 'x'.repeat(40) },
          },
          { id: 'e', name: 'run_shell', input: {} },
          { id: 'f', name: 'get_file', input: { name: 'nope.md' } },
        ],
      }),
      reply({ text: 'Wrote drift.md.', usage: { input: 300, output: 20, cacheRead: 50 } }),
    ]);
    const activity: string[] = [];
    const result = await runWorker(base(model.call, { onActivity: (l) => activity.push(l) }, 'task'));
    expect(result).toMatchObject({ exitCode: 0, output: 'Wrote drift.md.', calls: 3, attempts: 1 });
    expect(result.usage).toEqual({ input: 500, output: 40, cacheRead: 50 });
    expect(activity).toEqual([
      'reporting progress',
      'reading notes.md',
      'reading the channel',
      'writing drift.md',
      'using run_shell',
      'reading nope.md',
    ]);
    // The tool results went back to the model.
    const results = model.requests[1]!.turns.at(-1) as { results: Array<{ output: string }> };
    expect(results.results[1]!.output).toBe('notes.md, version 1:\nDrift: 30 degrees');
    expect(results.results[2]!.output).toContain('Keep it short');
    const second = model.requests[2]!.turns.at(-1) as { results: Array<{ output: string }> };
    expect(second.results[1]!.output).toBe('Error: There is no tool run_shell for this work.');
    expect(second.results[2]!.output).toMatch(/^Error: /);
    // Written as a new file, redacted; progress on the task.
    const file = await ex.get('game', 'drift.md');
    expect(file.text).toContain('Use 30 degrees');
    expect(file.text).not.toContain('sk-ant-api03');
    expect((await board.get('game', task.id)).progress?.[0]).toMatchObject({ steps: 2, by: 'Researcher' });
  });

  it('falls back to the next model only on its first call, and stops at the limit', async () => {
    const missing = new VendorError('model not found', 404, true);
    const fell = scripted([missing, reply({ text: 'Done on medium.' })]);
    const models = [
      { alias: 'claude-large', model: 'claude-opus-5-5' },
      { alias: 'claude-medium', model: 'claude-sonnet-5-5' },
    ];
    expect(await runWorker(base(fell.call, { models }))).toMatchObject({
      exitCode: 0,
      ran: { alias: 'claude-medium' },
      attempts: 2,
    });
    expect(fell.requests.map((r) => r.model)).toEqual(['claude-opus-5-5', 'claude-sonnet-5-5']);

    const refused = scripted([new VendorError('answered 401: invalid x-api-key', 401)]);
    expect(await runWorker(base(refused.call, { models }))).toMatchObject({
      exitCode: -1,
      output: 'answered 401: invalid x-api-key',
    });

    const loops = scripted(
      Array.from({ length: 5 }, () => reply({ calls: [{ id: 'x', name: 'list_files', input: {} }] })),
    );
    expect(await runWorker(base(loops.call, { maxCalls: 3 }))).toMatchObject({
      exitCode: 1,
      output: 'Stopped after 3 model calls without an answer.',
      calls: 3,
      usage: { input: 300, output: 30 },
    });

    const cut = scripted([reply({ text: 'Half', stop: 'limit' })]);
    expect((await runWorker(base(cut.call))).output).toBe('Half\n\n[stopped at the output limit]');
    // A message is not a task: no progress.
    await ex.post('game', 'user', 'A question', { to: 'Researcher' });
    const msg = scripted([
      reply({ calls: [{ id: 'p', name: 'update_task', input: { progress: { step: 1 } } }] }),
      reply({ text: 'ok' }),
    ]);
    await runWorker(base(msg.call));
    expect((msg.requests[1]!.turns.at(-1) as { results: Array<{ output: string }> }).results[0]!.output).toMatch(
      /no tool update_task/,
    );
  });
});

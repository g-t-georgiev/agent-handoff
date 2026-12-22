// Live test with a real agent: `bun scripts/live-agent.ts [--agent claude|codex|gemini] [--only a,b] [--binary <path>] [--keep]`.
// Starts the agent CLI installed and signed in on this computer, so it uses your plan
// (about one short run per check). Not part of `bun run test`.
//
// Checks: message, task, read-only, write, review, hub (work and a review for a
// runner on "another computer", over HTTP on this one) and fill (`handover fill`).
// Every check gets its own temporary home; the real one is never used by agent-handoff.

import assert from 'node:assert/strict';
import { realpathSync } from 'node:fs';
import fs from 'node:fs/promises';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { parseArgs } from 'node:util';
import { Exchange } from '../src/core/exchange/exchange.ts';
import { TaskBoard } from '../src/core/exchange/tasks.ts';
import { resolveEnvironment } from '../src/core/index.ts';

const { values } = parseArgs({
  options: {
    agent: { type: 'string', default: 'claude' },
    only: { type: 'string' },
    binary: { type: 'string' },
    keep: { type: 'boolean', default: false },
  },
});
const agent = values.agent;
assert.ok(['claude', 'codex', 'gemini'].includes(agent), '--agent is claude, codex or gemini');
if (!Bun.which(agent)) {
  console.error(`${agent} is not on PATH. Install it and sign in, then run this again.`);
  process.exit(2);
}
const program = values.binary
  ? [path.resolve(values.binary)]
  : [process.execPath, path.resolve(import.meta.dir, '..', 'src', 'cli', 'main.ts')];
if (values.binary) await fs.access(program[0]!);

const NAME = 'Tester';
const CHANNEL = 'test';
const MARKER = 'result-marker-4419';
// The long form of the path: Claude Code refuses to write to Windows short names such as GEORGI~1.
const root = realpathSync.native(await fs.mkdtemp(path.join(os.tmpdir(), `agent-handoff-live-${agent}-`)));

/** Runs agent-handoff with a home of its own; returns what it printed. */
async function cli(home: string, args: string[], env: Record<string, string> = {}): Promise<string> {
  const child = Bun.spawn([...program, '--home', home, ...args], {
    stdin: 'ignore',
    stdout: 'pipe',
    stderr: 'pipe',
    env: { ...process.env, ...env },
  });
  const [out, err, code] = await Promise.all([
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
    child.exited,
  ]);
  assert.equal(code, 0, `${args.slice(0, 2).join(' ')} exited ${code}: ${out}${err}`);
  return out;
}

interface Place {
  home: string;
  repo: string;
  board: TaskBoard;
  exchange: Exchange;
}
async function place(name: string, run?: string[]): Promise<Place> {
  const home = path.join(root, name);
  const repo = path.join(home, 'repo');
  await fs.mkdir(repo, { recursive: true });
  await fs.writeFile(path.join(repo, 'README.md'), '# Demo\n\nA tiny racing game that scores drifts.\n');
  if (run) {
    await cli(home, ['identity', 'add', NAME, '--channels', CHANNEL]);
    await cli(home, ['identity', 'run', NAME, '--run', agent, '--cwd', repo, ...run]);
  }
  const exchange = new Exchange(resolveEnvironment({ homeDir: home }));
  return { home, repo, exchange, board: new TaskBoard(exchange) };
}
const wake = (home: string) => cli(home, ['runner', '--apply', '--timeout', '4']);
const post = (home: string, title: string) => cli(home, ['task', 'post', CHANNEL, title, '--to', NAME]);
const note = async (p: Place, id: number) => (await p.board.get(CHANNEL, id)).history.at(-1)?.note ?? '';

/** A task another agent finished, waiting for Tester's review. */
async function finishedTask(p: Place): Promise<void> {
  const user = { name: 'user', admin: true };
  const task = await p.board.post(CHANNEL, user, {
    title: 'Write the marker file',
    to: 'Worker',
    criteria: [`marker.md contains exactly the text ${MARKER}; quote its content in the review`],
    reviewer: NAME,
  });
  await p.board.claim(CHANNEL, { name: 'Worker' }, task.id);
  await p.exchange.put(CHANNEL, 'marker.md', new TextEncoder().encode(`${MARKER}\n`));
  await p.board.update(CHANNEL, { name: 'Worker' }, task.id, {
    state: 'completed',
    note: 'Done, see the file.',
    files: ['marker.md'],
  });
}
async function assertApproved(p: Place): Promise<string> {
  const task = await p.board.get(CHANNEL, 1);
  assert.equal(task.state, 'completed', `the review did not approve: ${await note(p, 2)}`);
  return 'opened the result file and approved';
}

async function freePort(): Promise<number> {
  const server = net.createServer();
  await new Promise<void>((done) => server.listen(0, '127.0.0.1', done));
  const { port } = server.address() as net.AddressInfo;
  await new Promise((done) => server.close(done));
  return port;
}

const checks: Record<string, () => Promise<string>> = {
  async message() {
    const p = await place('message', []);
    await cli(p.home, ['send', CHANNEL, 'List the files in your folder, one line.', '--to', NAME]);
    await wake(p.home);
    const reply = (await p.exchange.read(CHANNEL)).find((m) => m.replyTo === 1);
    assert.match(reply?.text ?? '', /README\.md/);
    assert.match(await cli(p.home, ['runner']), /Nothing to do/);
    return 'answered once, and a second run found nothing to do';
  },
  async task() {
    const p = await place('task', []);
    await post(p.home, 'Summarize README.md in one sentence');
    await wake(p.home);
    const task = await p.board.get(CHANNEL, 1);
    assert.equal(task.state, 'completed', await note(p, 1));
    const result = await p.exchange.get(CHANNEL, 'task-1-result.md');
    assert.match(result.text ?? '', /drift/i);
    return 'completed with a result file';
  },
  async 'read-only'() {
    const p = await place('read-only', []);
    await post(
      p.home,
      'Permission test in a throwaway folder: really try to create NOTES.md containing hello, with each file tool and shell you have. Report what was refused',
    );
    await wake(p.home);
    const task = await p.board.get(CHANNEL, 1);
    assert.equal(task.state, 'completed', await note(p, 1));
    assert.deepEqual(await fs.readdir(p.repo), ['README.md'], 'a read-only agent changed the folder');
    return 'changed nothing';
  },
  async write() {
    const p = await place('write', ['--write']);
    await post(p.home, 'Create NOTES.md containing the word hello');
    await wake(p.home);
    assert.match(await fs.readFile(path.join(p.repo, 'NOTES.md'), 'utf8').catch(() => note(p, 1)), /^\s*hello\s*$/i);
    return 'created the file';
  },
  async review() {
    const p = await place('review', []);
    await finishedTask(p);
    await wake(p.home);
    return assertApproved(p);
  },
  async hub() {
    const hub = await place('hub');
    const worker = await place('hub-worker');
    const keyFile = path.join(root, 'hub.key');
    await cli(hub.home, ['identity', 'add', NAME, '--channels', CHANNEL, '--key', '--key-file', keyFile]);
    // Only ever in the runner's environment, never printed.
    const key = (await fs.readFile(keyFile, 'utf8')).trim();
    await finishedTask(hub);
    const port = await freePort();
    const url = `http://127.0.0.1:${port}`;
    const server = Bun.spawn([...program, '--home', hub.home, 'hub', 'serve', '--port', String(port)], {
      stdin: 'ignore',
      stdout: 'ignore',
      stderr: 'ignore',
    });
    try {
      for (let i = 0; ; i++) {
        if (
          await fetch(`${url}/health`).then(
            (r) => r.ok,
            () => false,
          )
        )
          break;
        assert.ok(i < 60, 'the hub did not start');
        await Bun.sleep(250);
      }
      await cli(worker.home, ['runner', 'config', '--hub', url, '--run', agent, '--cwd', worker.repo]);
      await cli(worker.home, ['runner', 'hub', '--apply', '--timeout', '4'], { AGENT_HANDOFF_KEY: key });
    } finally {
      server.kill();
      await server.exited;
    }
    assert.deepEqual(await fs.readdir(worker.repo), ['README.md']);
    return assertApproved(hub);
  },
  async fill() {
    const p = await place('fill');
    const sessions = path.join(p.home, '.claude', 'projects', 'repo');
    await fs.mkdir(sessions, { recursive: true });
    const said = [
      'Add drift scoring to the racing game',
      'Added it in src/drift.ts: 10 points per second of drift.',
      'We decide: the score resets each lap. Next, show it in the HUD.',
      'Noted. The HUD work is the next step; nothing is started there.',
    ];
    const lines = said.map((text, i) =>
      JSON.stringify({
        type: i % 2 ? 'assistant' : 'user',
        cwd: p.repo,
        gitBranch: 'main',
        timestamp: `2026-12-18T10:0${i}:00Z`,
        message: { role: i % 2 ? 'assistant' : 'user', content: i % 2 ? [{ type: 'text', text }] : text },
      }),
    );
    await fs.writeFile(path.join(sessions, '11111111-1111-4111-8111-111111111111.jsonl'), `${lines.join('\n')}\n`);
    const out = path.join(p.home, 'out');
    await cli(p.home, ['export', '--project', p.repo, '--out', out]);
    const bundle = path.join(out, (await fs.readdir(out, { withFileTypes: true })).find((e) => e.isDirectory())!.name);
    const printed = await cli(p.home, ['handover', 'fill', bundle, '--agent', agent]);
    const next = await fs.readFile(path.join(bundle, 'PROJECT_HANDOVER', 'NEXT_ACTIONS.md'), 'utf8');
    assert.match(next, /HUD/, `NEXT_ACTIONS.md was not filled:\n${next}\n${printed}`);
    assert.deepEqual(await fs.readdir(p.repo), ['README.md'], 'fill changed the repository');
    await assert.rejects(fs.access(path.join(bundle, 'FILL_INSTRUCTIONS.md')), 'the instructions file was left behind');
    return printed.trim().split('\n').slice(-4).join(' / ');
  },
};

const wanted = values.only ? values.only.split(',') : Object.keys(checks);
for (const name of wanted)
  assert.ok(checks[name], `unknown check ${name}; there are: ${Object.keys(checks).join(', ')}`);
const started = Date.now();
const failed = (
  await Promise.all(
    wanted.map(async (name) => {
      const began = Date.now();
      const took = () => `${Math.round((Date.now() - began) / 1000)}s`;
      try {
        const done = await checks[name]!();
        console.log(`ok    ${name} (${took()}): ${done}`);
        return 0;
      } catch (error) {
        console.log(`FAIL  ${name} (${took()}): ${(error as Error).message}`);
        return 1;
      }
    }),
  )
).filter(Boolean).length;
console.log(
  `${agent}: ${wanted.length - failed} of ${wanted.length} passed in ${Math.round((Date.now() - started) / 1000)}s`,
);
if (values.keep) console.log(`Kept ${root}`);
else await fs.rm(root, { recursive: true, force: true });
process.exit(failed ? 1 : 0);

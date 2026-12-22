// Live test with a real agent: `bun scripts/live-agent.ts [--agent claude|codex|gemini] [--only a,b] [--binary <path>] [--keep]`.
// Starts the agent CLI installed and signed in on this computer, so it uses your plan
// (about one short run per check). Not part of `bun run test`.
//
// Checks: message, task, read-only, write, review, hub (work and a review for a
// runner on "another computer", over HTTP on this one) and fill (`handover fill`).
// Also hub-watch (`runner hub --watch` over several rounds, and Ctrl+C), tools (agent-handoff's own tools, in a run that may write and in one for a hub).
// With Claude also: team-plan (a coordinator in a session of its own plans a goal, the runner
// works it off), team-lead (the same with a coordinator the runner wakes), team-trust (a trusted
// coordinator has files changed and answers a question), team-review (a rejected result comes back better, a tier higher) and
// team-limits (a model fallback, a budget, a time limit).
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
const post = (home: string, title: string, text?: string) =>
  cli(home, ['task', 'post', CHANNEL, title, '--to', NAME, ...(text ? ['--text', text] : [])]);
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

/**
 * Starts agent-handoff the way a person does in a terminal, so that Ctrl+C can be pressed there.
 * On Windows that takes a console of its own; elsewhere Ctrl+C is the SIGINT signal.
 */
async function terminal(home: string, args: string[], env: Record<string, string> = {}) {
  const all = [...program, '--home', home, ...args];
  if (process.platform !== 'win32') {
    const child = Bun.spawn(all, {
      stdin: 'ignore',
      stdout: 'ignore',
      stderr: 'ignore',
      env: { ...process.env, ...env },
    });
    return { ctrlC: async () => child.kill('SIGINT'), ended: () => child.exitCode !== null, kill: () => child.kill() };
  }
  const powershell = (script: string) =>
    Bun.spawnSync(['powershell', '-NoProfile', '-Command', script], {
      env: { ...process.env, ...env },
    }).stdout.toString();
  const KERNEL = `$k = Add-Type -PassThru -Name K -Namespace N -MemberDefinition '${[
    'bool FreeConsole()',
    'bool AttachConsole(uint p)',
    'bool SetConsoleCtrlHandler(IntPtr h, bool a)',
    'bool GenerateConsoleCtrlEvent(uint e, uint g)',
  ]
    .map((f) => `[DllImport("kernel32.dll")] public static extern ${f};`)
    .join(' ')}'`;
  const quote = (text: string) => `'${text.replaceAll("'", "''")}'`;
  const pid = Number(
    powershell(
      // A program started by one that ignores Ctrl+C would ignore it too.
      `${KERNEL}; [void]$k::SetConsoleCtrlHandler([IntPtr]::Zero, $false); (Start-Process -PassThru -WindowStyle Hidden -FilePath ${quote(all[0]!)} -ArgumentList ${all
        .slice(1)
        .map((a) => quote(a.includes(' ') ? `"${a}"` : a))
        .join(',')}).Id`,
    ),
  );
  assert.ok(pid > 0, 'the program did not start');
  const ended = () => {
    try {
      process.kill(pid, 0);
      return false;
    } catch {
      return true;
    }
  };
  return {
    ctrlC: async () => {
      powershell(
        [
          KERNEL,
          `[void]$k::FreeConsole(); [void]$k::AttachConsole(${pid}); [void]$k::SetConsoleCtrlHandler([IntPtr]::Zero, $true); [void]$k::GenerateConsoleCtrlEvent(0, 0); Start-Sleep -Milliseconds 500`,
        ].join('\n'),
      );
    },
    ended,
    kill: () => {
      if (!ended()) process.kill(pid);
    },
  };
}
async function until(what: string, done: () => Promise<boolean> | boolean, seconds: number): Promise<void> {
  const end = Date.now() + seconds * 1000;
  while (!(await done())) {
    assert.ok(Date.now() < end, `${what}: not within ${seconds} s`);
    await Bun.sleep(300);
  }
}

/** A hub, and a runner's settings on "another computer"; `serve` runs the hub meanwhile. */
async function twoComputers(name: string) {
  const hub = await place(name);
  const worker = await place(`${name}-worker`);
  const keyFile = path.join(root, `${name}.key`);
  await cli(hub.home, ['identity', 'add', NAME, '--channels', CHANNEL, '--key', '--key-file', keyFile]);
  // Only ever in the runner's environment, never printed.
  const key = { AGENT_HANDOFF_KEY: (await fs.readFile(keyFile, 'utf8')).trim() };
  const serve = async (during: (key: Record<string, string>) => Promise<unknown>) => {
    const port = await freePort();
    const url = `http://127.0.0.1:${port}`;
    const server = Bun.spawn([...program, '--home', hub.home, 'hub', 'serve', '--port', String(port)], {
      stdin: 'ignore',
      stdout: 'ignore',
      stderr: 'ignore',
    });
    const up = () =>
      fetch(`${url}/health`).then(
        (r) => r.ok,
        () => false,
      );
    try {
      for (let i = 0; !(await up()); i++) {
        assert.ok(i < 60, 'the hub did not start');
        await Bun.sleep(250);
      }
      await cli(worker.home, ['runner', 'config', '--hub', url, '--run', agent, '--cwd', worker.repo]);
      await during(key);
    } finally {
      server.kill();
      await server.exited;
    }
  };
  return { hub, worker, serve };
}

/** A team in channel "test", its members woken by the runner unless `run` is false. */
async function team(
  name: string,
  members: Record<string, { run?: false; [setting: string]: unknown }>,
  config: Record<string, unknown> = {},
  models: Record<string, unknown> = {},
): Promise<Place> {
  const p = await place(name);
  const data = path.join(p.home, '.agent-handoff');
  await fs.mkdir(data, { recursive: true });
  const claude = (id: string) => ({ vendor: 'claude', id });
  const policy = { version: 1, models: { small: claude('haiku'), medium: claude('sonnet'), ...models } };
  await fs.writeFile(path.join(data, 'hub.json'), JSON.stringify(policy));
  const team: Record<string, unknown> = {};
  for (const [member, { run, ...settings }] of Object.entries(members)) {
    await cli(p.home, ['identity', 'add', member, '--channels', CHANNEL]);
    if (run !== false) await cli(p.home, ['identity', 'run', member, '--run', agent, '--cwd', p.repo]);
    team[member] = { identity: member, ...settings };
  }
  const file = path.join(p.home, 'team.json');
  await fs.writeFile(
    file,
    JSON.stringify({
      version: 1,
      project: 'demo',
      channels: [CHANNEL],
      tiers: { light: { claude: 'small' }, standard: { claude: 'medium' } },
      members: team,
      ...config,
    }),
  );
  await cli(p.home, ['team', 'apply', file, '--apply']);
  return p;
}

/** Leaves `runner --watch` running until `done`, or until `seconds` pass. */
async function watch(p: Place, done: () => Promise<boolean>, seconds: number): Promise<void> {
  const runner = Bun.spawn(
    [...program, '--home', p.home, 'runner', '--apply', '--watch', '--interval', '5', '--timeout', '3'],
    { stdin: 'ignore', stdout: 'ignore', stderr: 'ignore' },
  );
  try {
    const until = Date.now() + seconds * 1000;
    while (!(await done())) {
      assert.equal(runner.exitCode, null, 'the runner stopped by itself');
      if (Date.now() > until) {
        const board = (await p.board.list(CHANNEL)).map((t) => `#${t.id} ${t.state} (${t.owner ?? t.to})`);
        throw new Error(`not done after ${seconds} s: ${board.join(', ')}`);
      }
      await Bun.sleep(1000);
    }
  } finally {
    runner.kill();
    await runner.exited;
  }
}
const read = async (p: Place, file: string) => (await p.exchange.get(CHANNEL, file)).text ?? '';

const teamChecks: Record<string, () => Promise<string>> = {
  async 'team-plan'() {
    const p = await team(
      'team-plan',
      { Lead: { role: 'coordinator', write: true, run: false }, Builder: {} },
      { lead: 'Lead' },
    );
    await cli(p.home, ['task', 'post', CHANNEL, 'Plan the garage screen', '--to', 'Lead']);
    // The lead is a session a person would start, with agent-handoff connected.
    const mcp = {
      mcpServers: {
        'agent-handoff': { command: program[0], args: [...program.slice(1), '--home', p.home, 'mcp', 'serve'] },
      },
    };
    const lead = Bun.spawn(
      [
        agent,
        '-p',
        '--model',
        'sonnet',
        '--strict-mcp-config',
        '--mcp-config',
        JSON.stringify(mcp),
        '--tools',
        '',
        '--allowedTools',
        'mcp__agent-handoff',
      ],
      {
        cwd: p.repo,
        env: { ...process.env, AGENT_HANDOFF_AGENT: 'Lead' },
        stdin: new TextEncoder().encode(
          [
            `You are Lead on the agent-handoff team in channel ${CHANNEL}. Read your brief and the team, then work on task 1 with the agent-handoff tools only:`,
            '- claim it, report a plan of 3 steps, and claim the path src/garage/** for it;',
            '- post two subtasks of it for Builder, both on tier light: "Name one kart" (one invented name, nothing else), and "Write a slogan for the kart", which depends on the first and must contain the exact name the first one chose. Do not name the kart yourself;',
            '- propose one team change: the rule "Keep texts short" for everyone;',
            '- report the last step and complete task 1. Do not wait for Builder.',
          ].join('\n'),
        ),
        stdout: 'pipe',
        stderr: 'pipe',
      },
    );
    const said = await new Response(lead.stdout).text();
    assert.equal(await lead.exited, 0, said);
    const planned = await p.board.list(CHANNEL);
    assert.equal(planned[0]!.state, 'completed', said);
    const [first, second] = planned.filter((t) => t.to === 'Builder');
    assert.ok(first && second, `the lead posted no two subtasks: ${said}`);
    assert.deepEqual([first.parent, second.parent, second.dependsOn, first.tier], [1, 1, [first.id], 'light']);
    assert.deepEqual(second.held, [first.id]);
    const proposed = planned.find((t) => t.to === 'user');
    assert.ok(proposed, `no proposal for the user: ${said}`);
    const trail = await cli(p.home, ['team', 'audit', 'demo', '--json']);
    assert.match(trail, /src\/garage/, 'the path claim is not in the audit trail');

    await watch(p, async () => (await p.board.get(CHANNEL, second.id)).state === 'completed', 100);
    const kart = (await read(p, `task-${first.id}-result.md`)).replace(/[*_"`.]/g, '').trim();
    const slogan = await read(p, `task-${second.id}-result.md`);
    assert.ok(slogan.toLowerCase().includes(kart.toLowerCase()), `the slogan does not name "${kart}": ${slogan}`);
    assert.match(await cli(p.home, ['team', 'standup', 'demo']), /slogan/i);
    return `planned, proposed a change; the held task ran second and used its result (${kart})`;
  },
  async 'team-lead'() {
    const p = await team('team-lead', { Lead: { role: 'coordinator' }, Builder: {} }, { lead: 'Lead' });
    const goal = [
      'Hand out two subtasks to Builder, both on tier light: "Name one kart" (one invented name, nothing else), and "Write a slogan for the kart" (one sentence with the exact name), which depends on the first. Do not name the kart yourself.',
      'Then post a task to yourself, "Announce the kart", that depends on the slogan: write one announcement with the name and the slogan.',
      'Report your progress in 2 steps as you go.',
    ].join('\n');
    await cli(p.home, ['task', 'post', CHANNEL, 'Announce a new kart', '--to', 'Lead', '--text', goal]);
    const all = () => p.board.list(CHANNEL);
    await watch(p, async () => (await all()).filter((t) => t.state === 'completed').length >= 4, 170);
    const tasks = await all();
    const [first, second] = tasks.filter((t) => t.to === 'Builder');
    const last = tasks.find((t) => t.to === 'Lead' && t.id !== 1);
    assert.ok(first && second && last, 'the lead posted no three tasks');
    assert.ok((tasks[0]!.progress?.length ?? 0) > 0, 'the lead reported no progress');
    assert.deepEqual([first.parent, second.dependsOn], [1, [first.id]]);
    // It may name the first task too; that changes nothing.
    assert.ok(last.dependsOn?.includes(second.id), 'the announcement does not wait for the slogan');
    const kart = (await read(p, `task-${first.id}-result.md`)).replace(/[*_"`.]/g, '').trim();
    const said = await read(p, `task-${last.id}-result.md`);
    assert.ok(said.toLowerCase().includes(kart.toLowerCase()), `the announcement does not name "${kart}": ${said}`);
    return `the woken lead planned, was woken again with the results, and announced ${kart}`;
  },
  async 'team-trust'() {
    const p = await team(
      'team-trust',
      { Lead: { role: 'coordinator', rules: ['The team colour is teal.'] }, Builder: { write: true } },
      { lead: 'Lead' },
    );
    await cli(p.home, ['identity', 'run', 'Builder', '--run', agent, '--cwd', p.repo, '--write']);
    await cli(p.home, ['identity', 'trust', 'Lead', 'peer']);
    const goal =
      'Post exactly one task for Builder on tier light, with exactly this title and no more: "Write the name of the team colour into COLOR.txt. You do not know it and must not guess: ask for it with update_task first". Do not tell Builder the colour in it. If asked for it later, answer.';
    await cli(p.home, ['task', 'post', CHANNEL, 'Get the colour written down', '--to', 'Lead', '--text', goal]);
    const second = async () => (await p.board.list(CHANNEL)).find((t) => t.to === 'Builder');
    await watch(p, async () => (await second())?.state === 'completed', 170);
    const states = (await second())!.history.map((e) => e.state);
    assert.ok(states.includes('input-required'), `Builder did not ask: ${states.join(', ')}`);
    assert.match(await fs.readFile(path.join(p.repo, 'COLOR.txt'), 'utf8'), /teal/i);
    return 'the trusted lead had a file written, and was woken to answer a question';
  },
  async 'team-review'() {
    const line = 'Checked for Monday';
    const p = await team(
      'team-review',
      {
        Builder: {},
        QA: { rules: [`Reject a text whose last line is not exactly "${line}", and say that this line is missing.`] },
      },
      { review: { light: 'QA', standard: { by: 'QA', tier: 'light' } }, escalation: { retryUp: 1, maxAttempts: 3 } },
    );
    const what = 'Write one sentence that invites players to a kart race';
    await cli(p.home, ['task', 'post', CHANNEL, what, '--to', 'Builder', '--tier', 'light']);
    await watch(p, async () => ['completed', 'input-required'].includes((await p.board.get(CHANNEL, 1)).state), 150);
    const task = await p.board.get(CHANNEL, 1);
    const notes = task.history.map((e) => `${e.state}: ${e.note ?? ''}`).join('\n');
    assert.equal(task.state, 'completed', notes);
    assert.match(notes, /Rejected by QA/);
    assert.deepEqual([task.attempts, task.tier], [2, 'standard'], notes);
    assert.ok((await read(p, 'task-1-result.md')).includes(line), 'the second attempt ignored the note');
    const routing = await fs.readFile(path.join(p.exchange.channelDir(CHANNEL), 'routing.jsonl'), 'utf8');
    const reviews = routing
      .trim()
      .split('\n')
      .map((line) => JSON.parse(line) as { identity: string; model?: string })
      .filter((run) => run.identity === 'QA');
    assert.deepEqual(
      reviews.map((run) => run.model),
      ['haiku', 'haiku'],
      'the reviews did not run on the tier set for them',
    );
    return 'rejected with a note, done again a tier higher, approved; both reviews on the light tier';
  },
  async 'team-limits'() {
    const p = await team(
      'team-limits',
      { Lead: { role: 'coordinator', run: false }, Builder: { budget: { daily: { tokens: 1 } } }, Slow: {} },
      { lead: 'Lead', escalation: { retryUp: 0, maxAttempts: 1 } },
      { small: { vendor: 'claude', id: 'claude-no-such-model-9', fallback: 'medium' } },
    );
    const say = ['--tier', 'light', '--text', 'Print the word and nothing else.'];
    for (const word of ['apple', 'pear']) {
      await cli(p.home, ['task', 'post', CHANNEL, `Say ${word}`, '--to', 'Builder', ...say]);
    }
    const printed = await cli(p.home, ['runner', '--apply', '--timeout', '3']);
    const [one, two] = [await p.board.get(CHANNEL, 1), await p.board.get(CHANNEL, 2)];
    assert.equal(one.state, 'completed', `${await note(p, 1)}\n${printed}`);
    const routing = await fs.readFile(path.join(p.exchange.channelDir(CHANNEL), 'routing.jsonl'), 'utf8');
    assert.match(routing, /"fellBackFrom":"small"/, routing);
    assert.equal(two.state, 'submitted', 'a member over its budget was woken');
    assert.match(printed, /over budget/);
    const told = (await p.exchange.read(CHANNEL)).find((m) => m.to === 'Lead');
    assert.match(told?.text ?? '', /not started/, 'the lead was not told');

    // Three seconds: too short for any answer.
    await cli(p.home, ['task', 'post', CHANNEL, 'Write a story of 500 words', '--to', 'Slow', '--tier', 'standard']);
    await cli(p.home, ['runner', '--apply', '--timeout', '0.05']);
    const slow = await p.board.get(CHANNEL, 3);
    assert.equal(slow.state, 'input-required', await note(p, 3));
    return 'fell back to a model that exists, stopped at the budget and at the time limit';
  },
};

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
    const { hub, worker, serve } = await twoComputers('hub');
    await finishedTask(hub);
    await serve(async (key) => {
      await cli(worker.home, ['runner', 'hub', '--apply', '--timeout', '4'], key);
    });
    assert.deepEqual(await fs.readdir(worker.repo), ['README.md']);
    return assertApproved(hub);
  },
  async tools() {
    const ask = (more: string) =>
      `Use your handoff-work tools: report a plan of 2 steps with update_task, ${more} save a file proof.md with the text ${MARKER} with put_file, then report step 2. Answer with one word`;
    const local = async () => {
      const p = await place('tools-write', ['--write']);
      await post(p.home, 'Test your tools', ask('claim the path src/kart.ts, write "kart" into src/kart.ts,'));
      await wake(p.home);
      assert.match(await fs.readFile(path.join(p.repo, 'src', 'kart.ts'), 'utf8'), /kart/);
      return p;
    };
    const remote = async () => {
      const { hub, worker, serve } = await twoComputers('tools-hub');
      await post(hub.home, 'Test your tools', ask(''));
      await serve((key) => cli(worker.home, ['runner', 'hub', '--apply', '--timeout', '4'], key));
      return hub;
    };
    for (const p of await Promise.all([local(), remote()])) {
      const task = await p.board.get(CHANNEL, 1);
      assert.equal(task.state, 'completed', await note(p, 1));
      assert.ok((task.progress?.length ?? 0) >= 2, `progress: ${JSON.stringify(task.progress)}`);
      assert.ok(
        task.files.some((f) => f.name === 'proof.md'),
        'the file is not attached to the result',
      );
      assert.ok((await read(p, 'proof.md')).includes(MARKER));
    }
    return 'progress, a path claim and files, in a run that writes and in a read-only one for a hub';
  },
  async 'hub-watch'() {
    const { hub, worker, serve } = await twoComputers('hub-watch');
    const state = async (id: number) => (await hub.board.get(CHANNEL, id)).state;
    await serve(async (key) => {
      const runner = await terminal(worker.home, ['runner', 'hub', '--apply', '--watch', '--timeout', '3'], key);
      try {
        // Two rounds: the second task is posted only after the first is done.
        for (const id of [1, 2]) {
          await post(hub.home, 'Say one word');
          await until(`task ${id}`, async () => (await state(id)) === 'completed', 60);
        }
        await post(hub.home, 'Write a story of 3000 words about a kart race');
        await until('the third task', async () => (await state(3)) === 'working', 30);
        await Bun.sleep(3000);
        await runner.ctrlC();
        await until('the end after Ctrl+C', () => runner.ended(), 20);
      } finally {
        runner.kill();
      }
    });
    const task = await hub.board.get(CHANNEL, 3);
    assert.deepEqual([task.state, task.attempts], ['submitted', undefined], JSON.stringify(task.history));
    assert.match(task.history.at(-1)?.note ?? '', /runner was stopped/);
    return 'two rounds for a hub, then Ctrl+C gave the third task back without using an attempt';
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

// The team checks use Claude's model names.
if (agent === 'claude') Object.assign(checks, teamChecks);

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
else
  await fs
    .rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 300 })
    .catch(() => console.log(`Left ${root}`));
process.exit(failed ? 1 : 0);

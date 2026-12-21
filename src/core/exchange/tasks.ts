// The task board of an exchange channel: agents post tasks, claim them, report
// progress and attach result files. Kept as an append-only log next to the
// messages:
//
//   <channel>/tasks.jsonl   { kind: 'task', ... } when posted, then
//                           { kind: 'update', ... } for every change of state
//
// States follow Google's Agent2Agent (A2A) protocol v1.0 task lifecycle, so a
// task here maps one to one onto an A2A task: submitted → working → completed,
// failed or canceled; rejected when the addressed agent declines; and
// input-required when the agent waits for an answer. A2A's auth-required has
// no use here (the exchange signs agents in before they reach it).
// Checked against a2a-protocol.org v1.0, Dec 2026.
//
// Who may do what is checked here, not in the callers, so the CLI, the local
// MCP server and remote agents all get the same rules. The user at this
// computer (an admin actor) may move any open task and reopen closed ones.

import fs from 'node:fs/promises';
import path from 'node:path';
import { redact } from '../redact.ts';
import { checkAgentName, EXCHANGE_LIMITS, Exchange, ExchangeError } from './exchange.ts';

/** Task states, as in A2A. */
export const TASK_STATES = [
  'submitted',
  'working',
  'input-required',
  'completed',
  'failed',
  'canceled',
  'rejected',
] as const;
export type TaskState = (typeof TASK_STATES)[number];

/** States a task does not leave, unless the user reopens it. */
export const FINAL_STATES: readonly TaskState[] = ['completed', 'failed', 'canceled', 'rejected'];

export const TASK_LIMITS = {
  tasksPerChannel: 1000,
  titleChars: 200,
  textChars: EXCHANGE_LIMITS.messageChars,
  noteChars: 4000,
  filesPerUpdate: 20,
};

/** Who is acting. `admin` is the user at this computer (the CLI), never a remote agent. */
/** A tier name, as team configurations name them. */
const TIER = /^[a-z][a-z0-9-]{0,39}$/;

export interface Actor {
  name: string;
  admin?: boolean;
  /** A remote agent over the live link; recorded on the tasks it posts. */
  remote?: boolean;
  /** The remote agent proved an identity; recorded on the tasks it posts. */
  verified?: boolean;
}

/** A file attached to a task, pinned to the version it had when attached. */
export interface TaskFile {
  name: string;
  version: number;
}

export interface TaskEvent {
  state: TaskState;
  by: string;
  time: string;
  note?: string;
  files?: TaskFile[];
}

export interface ExchangeTask {
  id: number;
  title: string;
  text?: string;
  /** Who posted it. */
  from: string;
  /** The agent it is meant for; anyone may claim it when unset. */
  to?: string;
  /** Posted by a remote agent over the live link. */
  remote?: true;
  /** Its remote poster proved an identity. */
  verified?: true;
  /** The tier its poster chose (light, standard, heavy...): which model the runner starts, per the team configuration. */
  tier?: string;
  state: TaskState;
  /** The agent that claimed it. */
  owner?: string;
  time: string;
  updated: string;
  /** Result files from every update, in order. */
  files: TaskFile[];
  history: TaskEvent[];
}

interface TaskLine {
  kind: 'task';
  id: number;
  time: string;
  from: string;
  title: string;
  text?: string;
  to?: string;
  remote?: true;
  verified?: true;
  tier?: string;
}
interface UpdateLine {
  kind: 'update';
  id: number;
  time: string;
  by: string;
  state: TaskState;
  note?: string;
  files?: TaskFile[];
}

const same = (a: string | undefined, b: string | undefined) =>
  a !== undefined && b !== undefined && a.toLowerCase() === b.toLowerCase();

/** Checks a state name given by a caller. */
export function checkTaskState(state: string): TaskState {
  if (!(TASK_STATES as readonly string[]).includes(state)) {
    throw new ExchangeError(`A task state is one of: ${TASK_STATES.join(', ')}.`);
  }
  return state as TaskState;
}

/** The task board of the exchange's channels. */
export class TaskBoard {
  constructor(private readonly exchange: Exchange) {}

  private file(channel: string) {
    return path.join(this.exchange.channelDir(channel), 'tasks.jsonl');
  }

  private async lines(channel: string): Promise<Array<TaskLine | UpdateLine>> {
    const text = await fs.readFile(this.file(channel), 'utf8').catch(() => '');
    const out: Array<TaskLine | UpdateLine> = [];
    for (const line of text.split('\n')) {
      if (!line.trim()) continue;
      try {
        out.push(JSON.parse(line) as TaskLine | UpdateLine);
      } catch {
        // Skip a damaged line rather than lose the board.
      }
    }
    return out;
  }

  /** Replays the log into tasks, unredacted. */
  private async build(channel: string): Promise<ExchangeTask[]> {
    const tasks = new Map<number, ExchangeTask>();
    for (const line of await this.lines(channel)) {
      if (line.kind === 'task') {
        tasks.set(line.id, {
          id: line.id,
          title: line.title,
          ...(line.text !== undefined ? { text: line.text } : {}),
          from: line.from,
          ...(line.to !== undefined ? { to: line.to } : {}),
          ...(line.remote ? { remote: true as const } : {}),
          ...(line.verified ? { verified: true as const } : {}),
          ...(line.tier ? { tier: line.tier } : {}),
          state: 'submitted',
          time: line.time,
          updated: line.time,
          files: [],
          history: [{ state: 'submitted', by: line.from, time: line.time }],
        });
        continue;
      }
      const task = tasks.get(line.id);
      if (!task || !TASK_STATES.includes(line.state)) continue;
      task.state = line.state;
      task.updated = line.time;
      if (line.state === 'working') task.owner = line.by;
      if (line.state === 'submitted') delete task.owner;
      if (line.files) task.files.push(...line.files);
      task.history.push({
        state: line.state,
        by: line.by,
        time: line.time,
        ...(line.note !== undefined ? { note: line.note } : {}),
        ...(line.files ? { files: line.files } : {}),
      });
    }
    return [...tasks.values()];
  }

  private static clean(task: ExchangeTask): ExchangeTask {
    return {
      ...task,
      title: redact(task.title).text,
      ...(task.text !== undefined ? { text: redact(task.text).text } : {}),
      history: task.history.map((e) => (e.note !== undefined ? { ...e, note: redact(e.note).text } : e)),
    };
  }

  /** Tasks in a channel, oldest first, redacted. Filter by state or by the agent they are meant for. */
  async list(
    channel: string,
    filter: { state?: TaskState; to?: string; open?: boolean } = {},
  ): Promise<ExchangeTask[]> {
    return (await this.build(channel))
      .filter((t) => !filter.state || t.state === filter.state)
      .filter((t) => !filter.open || !FINAL_STATES.includes(t.state))
      .filter((t) => !filter.to || same(t.to, filter.to))
      .map((t) => TaskBoard.clean(t));
  }

  /** One task, redacted. */
  async get(channel: string, id: number): Promise<ExchangeTask> {
    const task = (await this.build(channel)).find((t) => t.id === id);
    if (!task) throw new ExchangeError(`No task ${id} in ${channel}.`);
    return TaskBoard.clean(task);
  }

  /** Posts a task. */
  post(
    channel: string,
    actor: Actor,
    input: { title: string; text?: string; to?: string; tier?: string },
  ): Promise<ExchangeTask> {
    return this.exchange.withLock(channel, async () => {
      const title = input.title.trim();
      if (!title) throw new ExchangeError('A task needs a title.');
      if (title.length > TASK_LIMITS.titleChars)
        throw new ExchangeError(`Task titles are limited to ${TASK_LIMITS.titleChars} characters.`);
      if (input.text !== undefined && input.text.length > TASK_LIMITS.textChars) {
        throw new ExchangeError(`Task text is limited to ${TASK_LIMITS.textChars} characters; put more in a file.`);
      }
      const to = input.to === undefined ? undefined : checkAgentName(input.to);
      const tier = input.tier?.trim().toLowerCase() || undefined;
      if (tier !== undefined && !TIER.test(tier)) {
        throw new ExchangeError(
          'A tier is a name such as light, standard or heavy: lowercase letters, digits and dashes.',
        );
      }
      const lines = await this.lines(channel);
      const ids = lines.filter((l) => l.kind === 'task').map((l) => l.id);
      if (ids.length >= TASK_LIMITS.tasksPerChannel) throw new ExchangeError('This channel holds too many tasks.');
      const line: TaskLine = {
        kind: 'task',
        id: Math.max(0, ...ids) + 1,
        time: new Date().toISOString(),
        from: actor.name.slice(0, 100),
        title,
        ...(input.text?.trim() ? { text: input.text } : {}),
        ...(to !== undefined ? { to } : {}),
        ...(actor.remote ? { remote: true as const } : {}),
        ...(actor.remote && actor.verified ? { verified: true as const } : {}),
        ...(tier !== undefined ? { tier } : {}),
      };
      await this.append(channel, line);
      return this.get(channel, line.id);
    });
  }

  /** Claims a task: it becomes working, owned by the actor. Only one agent can win a claim. */
  claim(channel: string, actor: Actor, id: number, note?: string): Promise<ExchangeTask> {
    return this.update(channel, actor, id, { state: 'working', ...(note !== undefined ? { note } : {}) });
  }

  /**
   * Moves a task to a new state, optionally with a note and result files
   * (names of files in the channel; their latest version is pinned).
   */
  update(
    channel: string,
    actor: Actor,
    id: number,
    input: { state: TaskState; note?: string; files?: string[] },
  ): Promise<ExchangeTask> {
    return this.exchange.withLock(channel, async () => {
      const task = (await this.build(channel)).find((t) => t.id === id);
      if (!task) throw new ExchangeError(`No task ${id} in ${channel}.`);
      const state = checkTaskState(input.state);
      this.allowed(task, actor, state);
      if (input.note !== undefined && input.note.length > TASK_LIMITS.noteChars) {
        throw new ExchangeError(`Notes are limited to ${TASK_LIMITS.noteChars} characters; put more in a file.`);
      }
      const names = [...new Set(input.files ?? [])];
      if (names.length > TASK_LIMITS.filesPerUpdate) {
        throw new ExchangeError(`Attach at most ${TASK_LIMITS.filesPerUpdate} files at a time.`);
      }
      const available = new Map((await this.exchange.files(channel)).map((f) => [f.name, f.version]));
      const files = names.map((name) => {
        const version = available.get(name);
        if (version === undefined) throw new ExchangeError(`No file ${name} in ${channel}: put it there first.`);
        return { name, version };
      });
      await this.append(channel, {
        kind: 'update',
        id,
        time: new Date().toISOString(),
        by: actor.name.slice(0, 100),
        state,
        ...(input.note?.trim() ? { note: input.note } : {}),
        ...(files.length ? { files } : {}),
      });
      return this.get(channel, id);
    });
  }

  /** Throws unless the actor may move the task to `state`. */
  private allowed(task: ExchangeTask, actor: Actor, state: TaskState): void {
    const final = FINAL_STATES.includes(task.state);
    const refuse = (why: string) => {
      throw new ExchangeError(`Task ${task.id} is ${task.state}: ${why}`);
    };
    if (actor.admin) {
      if (state === 'submitted') return; // reopen, from any state
      if (final) refuse('reopen it first (state submitted).');
      return;
    }
    if (final) refuse('it is closed.');
    switch (state) {
      case 'submitted':
        return refuse('only the user can reopen a task.');
      case 'working': {
        if (task.state === 'working') {
          return refuse(same(task.owner, actor.name) ? 'you already have it.' : `${task.owner} has it.`);
        }
        if (task.state === 'input-required' && task.owner && !same(task.owner, actor.name)) {
          return refuse(`${task.owner} has it.`);
        }
        if (task.to && !same(task.to, actor.name)) return refuse(`it is meant for ${task.to}.`);
        return;
      }
      case 'input-required':
      case 'completed':
      case 'failed':
        if (task.state !== 'working' && task.state !== 'input-required') return refuse('claim it first.');
        if (!same(task.owner, actor.name)) return refuse(`only ${task.owner ?? 'its owner'} can do that.`);
        return;
      case 'rejected':
        if (task.state !== 'submitted') return refuse('only a task nobody has claimed can be rejected.');
        if (!same(task.to, actor.name)) return refuse('only the agent it is meant for can reject it.');
        return;
      case 'canceled':
        if (!same(task.from, actor.name)) return refuse(`only ${task.from}, who posted it, or the user can cancel it.`);
        return;
    }
  }

  private async append(channel: string, line: TaskLine | UpdateLine): Promise<void> {
    const dir = await this.exchange.ensureChannel(channel);
    const file = path.join(dir, 'tasks.jsonl');
    const info = await fs.lstat(file).catch(() => undefined);
    if (info?.isSymbolicLink()) throw new ExchangeError('The exchange folder contains a link; refusing to follow it.');
    await fs.appendFile(file, `${JSON.stringify(line)}\n`, { mode: 0o600 });
  }
}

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
//
// The task model of team projects (docs/TEAM_ORCHESTRATION.md, phase 3), all
// optional, so old lines stay valid:
//   - criteria: short checkable statements the reviewer checks;
//   - parent and dependsOn: a plan; a task is held (not claimable) until every
//     task it depends on is completed;
//   - reviewer: when its owner reports completed, the task stays working "in
//     review" and a review subtask goes to the reviewer. Approval completes it;
//     rejection sends it back to the owner (or to a coordinator after too many
//     attempts) with the reviewer's notes. The A2A states stay the same.
//   - attempts: how many times it was taken from submitted.
//   - progress: steps its owner reports while working ({ kind: 'progress' }
//     lines), the latest of which shows on the board.
// Which tier, reviewer and retries a team gives a task is decided in
// core/team/tasks.ts; the board only keeps what it is given.

import fs from 'node:fs/promises';
import path from 'node:path';
import { redact } from '../redact.ts';
import { audit, type AuditAction } from './audit.ts';
import { taskOf } from '../team/notify.ts';

const shortTitle = (title: string) => (title.length > 60 ? `${title.slice(0, 60)}...` : title);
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

/** Who posts review subtasks and moves tasks for the board itself. */
export const BOARD_ACTOR = 'agent-handoff';
export type TaskState = (typeof TASK_STATES)[number];

/** States a task does not leave, unless the user reopens it. */
export const FINAL_STATES: readonly TaskState[] = ['completed', 'failed', 'canceled', 'rejected'];

export const TASK_LIMITS = {
  tasksPerChannel: 1000,
  titleChars: 200,
  textChars: EXCHANGE_LIMITS.messageChars,
  noteChars: 4000,
  filesPerUpdate: 20,
  criteria: 20,
  criterionChars: 300,
  dependsOn: 20,
  /** Comments kept on a task (older ones stay in the log). */
  comments: 200,
};

/** A progress report: the step it is on, of how many, a percentage and a one-line note. */
export interface TaskProgress {
  step?: number;
  steps?: number;
  percent?: number;
  note?: string;
  by: string;
  time: string;
}

/** Progress reports kept on a task (older ones stay in the log). */
export const PROGRESS_KEPT = 50;

/** What happens to an attempt that failed or was rejected (core/team/tasks.ts decides). */
export type Retry = { tier?: string } | { inputRequired: string };

/** A tier, skill or project name, as team configurations name them. */
const TIER = /^[a-z][a-z0-9-]{0,39}$/;

/** What a task may be posted with. */
export interface TaskInput {
  title: string;
  text?: string;
  to?: string;
  tier?: string;
  project?: string;
  skill?: string;
  criteria?: string[];
  parent?: number;
  dependsOn?: number[];
  reviewer?: string;
}

/** Who is acting. `admin` is the user at this computer (the CLI), never a remote agent. */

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
  /** The team project whose configuration applies. */
  project?: string;
  /** The skill a member needs to be offered it, when it is meant for nobody in particular. */
  skill?: string;
  /** Acceptance criteria, checked by the reviewer. */
  criteria?: string[];
  /** The task this one is part of. */
  parent?: number;
  /** Tasks that must be completed before this one can be taken. */
  dependsOn?: number[];
  /** Of dependsOn, those not completed yet: while any is left the task is held. */
  held?: number[];
  /** The agent that must approve its result. */
  reviewer?: string;
  /** Set while a task given back from this agent's cut-off run waits. */
  cutOff?: string;
  /** Set on a review subtask: the task it reviews. */
  reviewOf?: number;
  /** The open review subtask, while the task is in review. */
  inReview?: number;
  /** How many times it was taken from submitted, when more than once. */
  attempts?: number;
  /** Progress reports of the current attempt, oldest first. */
  progress?: TaskProgress[];
  state: TaskState;
  /** The agent that claimed it. */
  owner?: string;
  time: string;
  updated: string;
  /** Result files from every update, in order. */
  files: TaskFile[];
  history: TaskEvent[];
  /** Comments from people and agents, oldest first; the agent on the task reads them with it. */
  comments?: TaskComment[];
}

/** A comment on a task: it does not change the task's state. */
export interface TaskComment {
  by: string;
  time: string;
  text: string;
  remote?: true;
}

interface CommentLine {
  kind: 'comment';
  id: number;
  time: string;
  by: string;
  text: string;
  remote?: true;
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
  project?: string;
  skill?: string;
  criteria?: string[];
  parent?: number;
  dependsOn?: number[];
  reviewer?: string;
  reviewOf?: number;
}
type BoardLine = TaskLine | UpdateLine | ProgressLine | CommentLine;

interface ProgressLine {
  kind: 'progress';
  id: number;
  time: string;
  by: string;
  step?: number;
  steps?: number;
  percent?: number;
  note?: string;
}

interface UpdateLine {
  kind: 'update';
  id: number;
  time: string;
  by: string;
  state: TaskState;
  note?: string;
  files?: TaskFile[];
  /** Sent back to this agent (a rejected or failed attempt). */
  to?: string;
  /** The tier for the next attempt. */
  tier?: string;
  /** A review subtask was opened. */
  review?: number;
  /** A review ended. */
  verdict?: 'approved' | 'rejected';
  /** The attempt this ends, or takes up again, is not counted. */
  free?: true;
  /** Given back because this agent's run was cut off; its result still counts if nobody takes the task first. */
  cut?: string;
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

  private async lines(channel: string): Promise<BoardLine[]> {
    const text = await fs.readFile(this.file(channel), 'utf8').catch(() => '');
    const out: BoardLine[] = [];
    for (const line of text.split('\n')) {
      if (!line.trim()) continue;
      try {
        out.push(JSON.parse(line) as BoardLine);
      } catch {
        // Skip a damaged line rather than lose the board.
      }
    }
    return out;
  }

  /** Replays the log into tasks, unredacted. */
  private async build(channel: string): Promise<ExchangeTask[]> {
    const tasks = new Map<number, ExchangeTask>();
    const taken = new Map<number, number>();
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
          ...(line.project ? { project: line.project } : {}),
          ...(line.skill ? { skill: line.skill } : {}),
          ...(line.criteria?.length ? { criteria: line.criteria } : {}),
          ...(line.parent !== undefined ? { parent: line.parent } : {}),
          ...(line.dependsOn?.length ? { dependsOn: line.dependsOn } : {}),
          ...(line.reviewer ? { reviewer: line.reviewer } : {}),
          ...(line.reviewOf !== undefined ? { reviewOf: line.reviewOf } : {}),
          state: 'submitted',
          time: line.time,
          updated: line.time,
          files: [],
          history: [{ state: 'submitted', by: line.from, time: line.time }],
        });
        continue;
      }
      const task = tasks.get(line.id);
      if (line.kind === 'comment') {
        if (!task) continue;
        const { kind: _k, id: _i, ...comment } = line;
        task.comments = [...(task.comments ?? []), comment].slice(-TASK_LIMITS.comments);
        continue;
      }
      if (line.kind === 'progress') {
        if (!task) continue;
        const { kind: _k, id: _i, ...report } = line;
        task.progress = [...(task.progress ?? []), report].slice(-PROGRESS_KEPT);
        continue;
      }
      if (!task || !TASK_STATES.includes(line.state)) continue;
      // A new attempt starts with no progress.
      if (line.state === 'submitted') delete task.progress;
      const count = taken.get(task.id) ?? 0;
      if (line.state === 'working' && task.state === 'submitted' && !line.free) taken.set(task.id, count + 1);
      if (line.state === 'submitted' && line.free) taken.set(task.id, Math.max(0, count - 1));
      delete task.cutOff;
      if (line.cut) task.cutOff = line.cut;
      if (line.to !== undefined) task.to = line.to;
      if (line.tier !== undefined) task.tier = line.tier;
      if (line.review !== undefined) task.inReview = line.review;
      if (line.verdict !== undefined || line.state !== 'working') delete task.inReview;
      task.state = line.state;
      task.updated = line.time;
      // The board's own lines (a review opened) never take a task over.
      if (line.state === 'working' && line.by !== BOARD_ACTOR) task.owner = line.by;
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
    for (const task of tasks.values()) {
      const times = taken.get(task.id) ?? 0;
      if (times > 1) task.attempts = times;
      const held = task.dependsOn?.filter((id) => tasks.get(id)?.state !== 'completed');
      if (held?.length) task.held = held;
    }
    return [...tasks.values()];
  }

  private static clean(task: ExchangeTask): ExchangeTask {
    return {
      ...task,
      title: redact(task.title).text,
      ...(task.text !== undefined ? { text: redact(task.text).text } : {}),
      ...(task.criteria ? { criteria: task.criteria.map((c) => redact(c).text) } : {}),
      history: task.history.map((e) => (e.note !== undefined ? { ...e, note: redact(e.note).text } : e)),
      ...(task.progress
        ? { progress: task.progress.map((p) => (p.note !== undefined ? { ...p, note: redact(p.note).text } : p)) }
        : {}),
      ...(task.comments ? { comments: task.comments.map((c) => ({ ...c, text: redact(c.text).text })) } : {}),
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
  async post(channel: string, actor: Actor, input: TaskInput): Promise<ExchangeTask> {
    const task = await this.exchange.withLock(channel, async () => {
      const line = await this.taskLine(channel, actor, input);
      await this.append(channel, line);
      return this.get(channel, line.id);
    });
    await this.record(
      channel,
      actor,
      task,
      'task.post',
      `posted #${task.id} "${shortTitle(task.title)}"${task.to ? ` for ${task.to}` : ''}`,
    );
    return task;
  }

  /** Writes a change to the audit trail; a task that now needs input also tells the operator. */
  private async record(channel: string, actor: Actor, task: ExchangeTask, action: AuditAction, text: string) {
    const needsInput = task.state === 'input-required' && action !== 'task.post';
    await audit(
      this.exchange.dataDir,
      {
        actor: actor.name.slice(0, 100),
        action,
        channel,
        kind: 'task',
        id: task.id,
        ...(task.project ? { project: task.project } : {}),
        text,
      },
      needsInput
        ? {
            event: 'input-required',
            task: taskOf(task),
            text: `task #${task.id} "${shortTitle(task.title)}" needs input (channel ${channel})`,
          }
        : undefined,
    );
  }

  /** Checks a task and gives it the next id (call inside the channel lock). */
  private async taskLine(channel: string, actor: Actor, input: TaskInput & { reviewOf?: number }): Promise<TaskLine> {
    const title = input.title.trim();
    if (!title) throw new ExchangeError('A task needs a title.');
    if (title.length > TASK_LIMITS.titleChars)
      throw new ExchangeError(`Task titles are limited to ${TASK_LIMITS.titleChars} characters.`);
    if (input.text !== undefined && input.text.length > TASK_LIMITS.textChars) {
      throw new ExchangeError(`Task text is limited to ${TASK_LIMITS.textChars} characters; put more in a file.`);
    }
    const to = input.to === undefined ? undefined : checkAgentName(input.to);
    const reviewer = input.reviewer === undefined ? undefined : checkAgentName(input.reviewer);
    if (to && reviewer && same(to, reviewer))
      throw new ExchangeError('A task cannot be reviewed by the agent it is meant for.');
    const named = (value: string | undefined, what: string, example: string) => {
      const v = value?.trim().toLowerCase() || undefined;
      if (v !== undefined && !TIER.test(v)) {
        throw new ExchangeError(`A ${what} is a name such as ${example}: lowercase letters, digits and dashes.`);
      }
      return v;
    };
    const tier = named(input.tier, 'tier', 'light, standard or heavy');
    const skill = named(input.skill, 'skill', 'ui or review');
    const project = named(input.project, 'project', 'racing-game');
    const criteria = (input.criteria ?? []).map((c) => c.trim()).filter(Boolean);
    if (criteria.length > TASK_LIMITS.criteria) throw new ExchangeError(`At most ${TASK_LIMITS.criteria} criteria.`);
    if (criteria.some((c) => c.length > TASK_LIMITS.criterionChars)) {
      throw new ExchangeError(`Each criterion is at most ${TASK_LIMITS.criterionChars} characters.`);
    }
    const tasks = await this.build(channel);
    if (tasks.length >= TASK_LIMITS.tasksPerChannel) throw new ExchangeError('This channel holds too many tasks.');
    const exists = (id: number, what: string) => {
      if (!Number.isInteger(id) || !tasks.some((t) => t.id === id)) {
        throw new ExchangeError(`No task ${id} in ${channel} to use as ${what}.`);
      }
      return id;
    };
    const parent = input.parent === undefined ? undefined : exists(input.parent, 'the parent');
    // Only existing tasks can be named, so dependencies never form a cycle.
    const dependsOn = [...new Set(input.dependsOn ?? [])].map((id) => exists(id, 'a dependency'));
    if (dependsOn.length > TASK_LIMITS.dependsOn)
      throw new ExchangeError(`At most ${TASK_LIMITS.dependsOn} dependencies.`);
    return {
      kind: 'task',
      id: Math.max(0, ...tasks.map((t) => t.id)) + 1,
      time: new Date().toISOString(),
      from: actor.name.slice(0, 100),
      title,
      ...(input.text?.trim() ? { text: input.text } : {}),
      ...(to !== undefined ? { to } : {}),
      ...(actor.remote ? { remote: true as const } : {}),
      ...(actor.remote && actor.verified ? { verified: true as const } : {}),
      ...(tier !== undefined ? { tier } : {}),
      ...(project !== undefined ? { project } : {}),
      ...(skill !== undefined ? { skill } : {}),
      ...(criteria.length ? { criteria } : {}),
      ...(parent !== undefined ? { parent } : {}),
      ...(dependsOn.length ? { dependsOn } : {}),
      ...(reviewer !== undefined ? { reviewer } : {}),
      ...(input.reviewOf !== undefined ? { reviewOf: input.reviewOf } : {}),
    };
  }

  /** Claims a task: it becomes working, owned by the actor. Only one agent can win a claim. */
  claim(channel: string, actor: Actor, id: number, note?: string): Promise<ExchangeTask> {
    return this.update(channel, actor, id, { state: 'working', ...(note !== undefined ? { note } : {}) });
  }

  /**
   * Moves a task to a new state, optionally with a note and result files
   * (names of files in the channel; their latest version is pinned).
   */
  async update(
    channel: string,
    actor: Actor,
    id: number,
    input: { state: TaskState; note?: string; files?: string[]; retry?: Retry },
  ): Promise<ExchangeTask> {
    const task = await this.updateNow(channel, actor, id, input);
    const what =
      task.inReview !== undefined && input.state === 'completed'
        ? `done, in review (#${task.inReview})`
        : task.state !== input.state
          ? `${input.state}, then ${task.state}${task.state === 'submitted' && task.to ? ` for ${task.to}` : ''}`
          : task.state;
    await this.record(channel, actor, task, 'task.state', `#${task.id} ${what}`);
    return task;
  }

  private updateNow(
    channel: string,
    actor: Actor,
    id: number,
    input: { state: TaskState; note?: string; files?: string[]; retry?: Retry },
  ): Promise<ExchangeTask> {
    return this.exchange.withLock(channel, async () => {
      const task = (await this.build(channel)).find((t) => t.id === id);
      if (!task) throw new ExchangeError(`No task ${id} in ${channel}.`);
      const state = checkTaskState(input.state);
      this.allowed(task, actor, state);
      if (task.reviewOf !== undefined && state === 'completed' && !actor.admin) {
        throw new ExchangeError(
          `Task ${id} is a review: give the verdict with review (approve, or reject with a note).`,
        );
      }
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
      const by = actor.name.slice(0, 100);
      const now = () => new Date().toISOString();
      const note = input.note?.trim() ? input.note : undefined;
      // Done, but it has a reviewer: it stays working, in review, and the reviewer gets a review subtask.
      if (state === 'completed' && task.reviewer && task.reviewOf === undefined && !actor.admin) {
        await this.append(channel, {
          kind: 'update',
          id,
          time: now(),
          by,
          state: 'working',
          note: `Done, for review${note ? `: ${note}` : '.'}`,
          ...(files.length ? { files } : {}),
        });
        const review = await this.taskLine(
          channel,
          { name: BOARD_ACTOR },
          {
            title: `Review #${id}: ${task.title}`.slice(0, TASK_LIMITS.titleChars),
            text: reviewText(task, [...task.files, ...files], note),
            to: task.reviewer,
            parent: id,
            reviewOf: id,
            // The model routing starts from the task's tier (core/team/route.ts).
            ...(task.tier ? { tier: task.tier } : {}),
            ...(task.project ? { project: task.project } : {}),
            ...(task.criteria ? { criteria: task.criteria } : {}),
          },
        );
        await this.append(channel, review);
        await this.append(channel, {
          kind: 'update',
          id,
          time: now(),
          by: BOARD_ACTOR,
          state: 'working',
          note: `In review by ${task.reviewer} (task #${review.id}).`,
          review: review.id,
        });
        return this.get(channel, id);
      }
      // A failed run that may be tried again: back to its owner, perhaps on a higher tier, or to a coordinator.
      if (state === 'failed' && input.retry) {
        await this.append(channel, {
          kind: 'update',
          id,
          time: now(),
          by,
          state,
          ...(note ? { note } : {}),
          ...(files.length ? { files } : {}),
        });
        await this.append(channel, retryLine(task, input.retry, now(), 'The attempt failed'));
        return this.get(channel, id);
      }
      await this.append(channel, {
        kind: 'update',
        id,
        time: now(),
        by,
        state,
        ...(note ? { note } : {}),
        ...(files.length ? { files } : {}),
        // The user puts work back that is under way: not a failed attempt.
        ...(state === 'submitted' && task.state === 'working' ? { free: true as const } : {}),
      });
      return this.get(channel, id);
    });
  }

  /**
   * Puts a task back whose run ended without a result; undefined when `owner` no longer works
   * on it. For runners: a run that was stopped on purpose does not count as an attempt, one
   * that was cut off does, and `ask` leaves the next step to a coordinator.
   */
  async giveBack(
    channel: string,
    id: number,
    owner: string,
    input: { note: string; cut?: boolean; ask?: boolean },
  ): Promise<ExchangeTask | undefined> {
    const task = await this.exchange.withLock(channel, async () => {
      const found = (await this.build(channel)).find((t) => t.id === id);
      if (!found || found.state !== 'working' || found.inReview !== undefined || !same(found.owner, owner))
        return undefined;
      await this.append(channel, {
        kind: 'update',
        id,
        time: new Date().toISOString(),
        by: BOARD_ACTOR,
        state: input.ask ? 'input-required' : 'submitted',
        note: input.note.slice(0, TASK_LIMITS.noteChars),
        ...(input.ask ? {} : input.cut ? { cut: owner.slice(0, 100) } : { free: true as const }),
      });
      return this.get(channel, id);
    });
    if (task) {
      const what = input.ask ? 'needs a decision' : 'given back';
      await this.record(channel, { name: BOARD_ACTOR }, task, 'task.state', `#${id} ${what}: ${owner}'s run ended`);
    }
    return task;
  }

  /** An agent whose run was cut off came back with its result: it has the task again, if nobody took it. */
  resume(channel: string, id: number, identity: string): Promise<void> {
    return this.exchange.withLock(channel, async () => {
      const found = (await this.build(channel)).find((t) => t.id === id);
      if (found?.state !== 'submitted' || !same(found.cutOff, identity)) return;
      await this.append(channel, {
        kind: 'update',
        id,
        time: new Date().toISOString(),
        by: identity.slice(0, 100),
        state: 'working',
        note: 'Back with the result of the run that was cut off.',
        free: true,
      });
    });
  }

  /**
   * Answers a task that waits for input: it goes back to work with the answer, perhaps for
   * another agent or on another tier. For coordinators; the caller checks who may do this.
   */
  async answer(
    channel: string,
    actor: Actor,
    id: number,
    input: { note: string; to?: string; tier?: string },
  ): Promise<ExchangeTask> {
    const text = input.note.trim();
    if (!text) throw new ExchangeError('Give the answer.');
    if (text.length > TASK_LIMITS.noteChars)
      throw new ExchangeError(`Notes are limited to ${TASK_LIMITS.noteChars} characters.`);
    const task = await this.exchange.withLock(channel, async () => {
      const found = (await this.build(channel)).find((t) => t.id === id);
      if (!found) throw new ExchangeError(`No task ${id} in ${channel}.`);
      if (found.state !== 'input-required')
        throw new ExchangeError(`Task ${id} is ${found.state}: it needs no answer.`);
      if (input.to && same(input.to, found.reviewer))
        throw new ExchangeError(`${input.to} reviews task ${id}, so it cannot do it.`);
      await this.append(channel, {
        kind: 'update',
        id,
        time: new Date().toISOString(),
        by: actor.name.slice(0, 100),
        state: 'submitted',
        note: text,
        ...(input.to ? { to: checkAgentName(input.to) } : {}),
        ...(input.tier ? { tier: input.tier } : {}),
      });
      return this.get(channel, id);
    });
    await this.record(channel, actor, task, 'task.state', `#${id} answered, back to ${task.to ?? 'the board'}`);
    return task;
  }

  /**
   * The reviewer's verdict on a task in review (give the task or its review subtask).
   * Approval completes the task; rejection needs a note and sends it back per `retry`.
   */
  async review(
    channel: string,
    actor: Actor,
    id: number,
    input: { approve: boolean; note?: string; retry?: Retry },
  ): Promise<ExchangeTask> {
    const task = await this.reviewNow(channel, actor, id, input);
    await this.record(
      channel,
      actor,
      task,
      'task.review',
      `#${task.id} ${input.approve ? 'approved' : `rejected, then ${task.state}${task.state === 'submitted' && task.to ? ` for ${task.to}` : ''}`}`,
    );
    return task;
  }

  private reviewNow(
    channel: string,
    actor: Actor,
    id: number,
    input: { approve: boolean; note?: string; retry?: Retry },
  ): Promise<ExchangeTask> {
    return this.exchange.withLock(channel, async () => {
      const tasks = await this.build(channel);
      const given = tasks.find((t) => t.id === id);
      if (!given) throw new ExchangeError(`No task ${id} in ${channel}.`);
      const task = given.reviewOf !== undefined ? tasks.find((t) => t.id === given.reviewOf) : given;
      const review = task?.inReview !== undefined ? tasks.find((t) => t.id === task.inReview) : undefined;
      if (!task || !review || task.state !== 'working') throw new ExchangeError(`Task ${id} is not in review.`);
      if (!actor.admin && !same(review.to, actor.name)) {
        throw new ExchangeError(`Only ${review.to}, the reviewer, or the user can review task ${task.id}.`);
      }
      const note = input.note?.trim();
      if (!input.approve && !note) throw new ExchangeError('Say what is wrong: a rejection needs a note.');
      if (note && note.length > TASK_LIMITS.noteChars) {
        throw new ExchangeError(`Notes are limited to ${TASK_LIMITS.noteChars} characters; put more in a file.`);
      }
      const by = actor.name.slice(0, 100);
      const time = new Date().toISOString();
      await this.append(channel, {
        kind: 'update',
        id: review.id,
        time,
        by,
        state: 'completed',
        note: `${input.approve ? 'Approved' : 'Rejected'}${note ? `: ${note}` : '.'}`,
      });
      if (input.approve) {
        await this.append(channel, {
          kind: 'update',
          id: task.id,
          time,
          by,
          state: 'completed',
          note: `Approved by ${by}${note ? `: ${note}` : '.'}`,
          verdict: 'approved',
        });
      } else {
        await this.append(channel, {
          ...retryLine(task, input.retry ?? {}, time, `Rejected by ${by}: ${note}`),
          verdict: 'rejected',
        });
      }
      return this.get(channel, task.id);
    });
  }

  /**
   * Reports progress on a task its owner is working on: the step it is on, of how many,
   * a percentage, a one-line note. The user at this computer may report on any open task.
   */
  progress(
    channel: string,
    actor: Actor,
    id: number,
    input: { step?: number; steps?: number; percent?: number; note?: string },
  ): Promise<ExchangeTask> {
    return this.exchange.withLock(channel, async () => {
      const task = (await this.build(channel)).find((t) => t.id === id);
      if (!task) throw new ExchangeError(`No task ${id} in ${channel}.`);
      if (FINAL_STATES.includes(task.state)) throw new ExchangeError(`Task ${id} is ${task.state}: it is closed.`);
      if (!actor.admin && (task.state !== 'working' || !same(task.owner, actor.name))) {
        throw new ExchangeError(`Only the agent working on task ${id} reports its progress; claim it first.`);
      }
      const whole = (v: number | undefined, what: string, max: number) => {
        if (v !== undefined && !(Number.isInteger(v) && v >= 0 && v <= max)) {
          throw new ExchangeError(`${what} is a whole number from 0 to ${max}.`);
        }
        return v;
      };
      const steps = whole(input.steps, 'steps', 100);
      const step = whole(input.step, 'step', steps ?? 100);
      const percent = whole(input.percent, 'percent', 100);
      const note = input.note?.replace(/\s+/g, ' ').trim() || undefined;
      if (note && note.length > 300) throw new ExchangeError('A progress note is one line, at most 300 characters.');
      if (step === undefined && steps === undefined && percent === undefined && !note) {
        throw new ExchangeError('Report a step, the number of steps, a percentage or a note.');
      }
      await this.append(channel, {
        kind: 'progress',
        id,
        time: new Date().toISOString(),
        by: actor.name.slice(0, 100),
        ...(step !== undefined ? { step } : {}),
        ...(steps !== undefined ? { steps } : {}),
        ...(percent !== undefined ? { percent } : {}),
        ...(note ? { note } : {}),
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
        if (task.held?.length)
          return refuse(`it waits for ${task.held.map((h) => `#${h}`).join(', ')} to be completed.`);
        if (same(task.reviewer, actor.name)) return refuse('its reviewer cannot take it.');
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

  /**
   * Comments on a task, in any state: anyone who may use the channel. It goes into the
   * task's thread, which the agent on it reads with the task; the state is unchanged.
   */
  async comment(channel: string, actor: Actor, id: number, text: string): Promise<ExchangeTask> {
    const body = text.trim();
    if (!body) throw new ExchangeError('The comment is empty.');
    if (body.length > TASK_LIMITS.noteChars) {
      throw new ExchangeError(`A comment is at most ${TASK_LIMITS.noteChars} characters; put longer text in a file.`);
    }
    const task = await this.exchange.withLock(channel, async () => {
      const found = (await this.build(channel)).find((t) => t.id === id);
      if (!found) throw new ExchangeError(`No task ${id} in ${channel}.`);
      await this.append(channel, {
        kind: 'comment',
        id,
        time: new Date().toISOString(),
        by: actor.name.slice(0, 100),
        text: body,
        ...(actor.remote ? { remote: true as const } : {}),
      });
      return this.get(channel, id);
    });
    await this.record(channel, actor, task, 'task.comment', `commented on #${id} "${shortTitle(task.title)}"`);
    return task;
  }

  private async append(channel: string, line: BoardLine): Promise<void> {
    const dir = await this.exchange.ensureChannel(channel);
    const file = path.join(dir, 'tasks.jsonl');
    const info = await fs.lstat(file).catch(() => undefined);
    if (info?.isSymbolicLink()) throw new ExchangeError('The exchange folder contains a link; refusing to follow it.');
    await fs.appendFile(file, `${JSON.stringify(line)}\n`, { mode: 0o600 });
  }
}

/** The update that sends a failed or rejected attempt back to its owner, or to a coordinator. */
function retryLine(task: ExchangeTask, retry: Retry, time: string, why: string): UpdateLine {
  const attempt = task.attempts ?? 1;
  if ('inputRequired' in retry) {
    return {
      kind: 'update',
      id: task.id,
      time,
      by: BOARD_ACTOR,
      state: 'input-required',
      note: `${why}. ${retry.inputRequired}`.slice(0, TASK_LIMITS.noteChars),
    };
  }
  const owner = task.owner ?? task.to;
  return {
    kind: 'update',
    id: task.id,
    time,
    by: BOARD_ACTOR,
    state: 'submitted',
    note: `${why}. Back to ${owner ?? 'anyone'} for attempt ${attempt + 1}${retry.tier && retry.tier !== task.tier ? ` on tier ${retry.tier}` : ''}.`.slice(
      0,
      TASK_LIMITS.noteChars,
    ),
    ...(owner ? { to: owner } : {}),
    ...(retry.tier ? { tier: retry.tier } : {}),
  };
}

/** What a reviewer gets: the criteria to check, the result files and the owner's note. */
function reviewText(task: ExchangeTask, files: TaskFile[], note: string | undefined): string {
  const latest = new Map(files.map((f) => [f.name, f.version]));
  return [
    `Review task #${task.id}, done by ${task.owner ?? 'its owner'}.`,
    '',
    task.criteria?.length
      ? ['Check each acceptance criterion:', ...task.criteria.map((c) => `- [ ] ${c}`)].join('\n')
      : 'It has no written acceptance criteria: check that it does what its title and text ask.',
    '',
    latest.size
      ? `Result files: ${[...latest].map(([name, version]) => `${name} (version ${version})`).join(', ')}.`
      : 'It has no result files.',
    ...(note ? ['', `Its owner's note: ${note}`] : []),
    '',
    'Approve it, or reject it with a note that says what to fix.',
  ].join('\n');
}

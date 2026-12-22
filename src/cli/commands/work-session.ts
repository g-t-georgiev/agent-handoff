// The tools an agent has while it works on one piece of work that agent-handoff gave it:
// CLI agents woken by a runner here or for a hub (over MCP, src/mcp/work-server.ts), and
// API workers (core/workers/loop.ts). They reach the channel the work is in, as the
// identity doing it, and stop working when the work ends.
//
// What it may do is decided here on every call, from the board, the trust in whoever
// asked for the work and the team's configuration, never from what the agent says:
//
//   every agent        read the channel, put text files there, report progress, ask for
//                      input and comment on its own task
//   for trusted work   post in the team chat (addressed to nobody) and comment on other tasks
//   may change files   claim and release repository paths
//   coordinators       of the team, for trusted work: post, answer and cancel tasks, see the
//                      roster, usage and standup, and propose team changes
//
// An agent that may change files, or whose tasks direct others, is never shown text of
// agents nobody vouched for (`guarded`): that text could direct it, and through it others.

import { z } from 'zod';
import { claimPaths, releasePaths } from '../../core/team/areas.ts';
import { loadTeams, memberOf, rosterFor, type LoadedTeam } from '../../core/team/brief.ts';
import { proposeTeamChange } from '../../core/team/propose.ts';
import { answerable, prepareTask, teamIn } from '../../core/team/tasks.ts';
import { Exchange, ExchangeError, isTextFile } from '../../core/exchange/exchange.ts';
import { Identities } from '../../core/exchange/identities.ts';
import { PulseStore } from '../../core/exchange/pulse.ts';
import { TaskBoard, type ExchangeTask } from '../../core/exchange/tasks.ts';
import { allMessages, passesOnStrangers, trustOfMessage, trustOfWork } from '../../core/exchange/work.ts';
import { vouching, type Vouch } from '../../core/exchange/work-context.ts';
import { redact, type Environment } from '../../core/index.ts';
import type { ToolSpec } from '../../core/workers/vendors.ts';
import { REPORT_BY, teamCommand } from './team.ts';

/** The piece of work a session is for. */
export interface WorkRef {
  identity: string;
  channel: string;
  kind: 'message' | 'task';
  id: number;
  /** The agent may change files where it runs. */
  write: boolean;
  /** It works on another computer: what it posts is remote work of a proven identity. */
  remote?: boolean;
}

export const WORK_LIMITS = {
  /** Tasks one run may post. */
  posts: 20,
  /** How deep tasks posted for tasks may go, so coordinators never hand work around forever. */
  depth: 4,
  /** Characters of one answer. */
  answerChars: 60_000,
};

const taskId = z.number().int().positive();
const note = z.string().max(4000);
const name = z.string().min(1).max(100);

/** Each tool: what it does and what it takes. Which of them a session has: {@link workTools}. */
export const WORK_TOOLS = {
  read_messages: {
    description: "The channel's latest messages, oldest first.",
    input: { limit: z.number().int().min(1).max(100).optional().describe('How many (20)') },
  },
  list_tasks: {
    description: "The channel's tasks: state, who they are for, who works on them, notes and files.",
    input: { open: z.boolean().optional().describe('Only tasks that are not closed') },
  },
  list_files: { description: "The channel's files with their latest version.", input: {} },
  get_file: {
    description: "A text file's content.",
    input: { name, version: z.number().int().positive().optional().describe('Latest when left out') },
  },
  put_file: {
    description:
      'Saves a text file in the channel; an existing name gets a new version. Files you put while working on a task are attached to its result.',
    input: { name: name.describe('With its extension, such as notes.md'), text: z.string().max(1_000_000) },
  },
  update_task: {
    description:
      'Reports on your task. When you start, give the number of steps in your plan (progress.steps), then each step as you finish it (progress.step and a one-line progress.note). If you cannot go on without an answer, set state to input-required with your question in note, then end your work: you are started again with the answer. Do not report completion: what you print at the end is the result.',
    input: {
      progress: z
        .object({
          step: z.number().int().min(0).max(100).optional(),
          steps: z.number().int().min(0).max(100).optional(),
          percent: z.number().int().min(0).max(100).optional(),
          note: z.string().max(300).optional(),
        })
        .optional(),
      state: z.literal('input-required').optional(),
      note: note.optional(),
    },
  },
  comment_task: {
    description: 'Adds a comment to a task; whoever works on it reads it. Your own task when id is left out.',
    input: { id: taskId.optional(), text: note.min(1) },
  },
  post_message: {
    description: 'Posts a short message in the team chat, for everyone. It wakes nobody.',
    input: { text: note.min(1) },
  },
  claim_paths: {
    description:
      "Before you change files, claims their repository paths (globs such as src/ui/** allowed). Refused when they overlap another agent's claim or lie outside your paths.",
    input: { paths: z.array(z.string().max(200)).min(1).max(20) },
  },
  release_paths: { description: 'Lets go of the paths you claimed.', input: {} },
  post_task: {
    description:
      'Posts a task for a team member. It starts after you end, so do not wait for it. To continue yourself once others are done, post a task to yourself with dependsOn: you are started again with their results.',
    input: {
      title: z.string().min(1).max(200),
      text: z.string().max(60_000).optional().describe('Details; the member sees only this and the title'),
      to: name.optional().describe('The member; or leave it out and give skill'),
      skill: name.optional().describe('Offers it to members with this skill'),
      tier: name.optional().describe('The lowest tier that can do it; it decides the model'),
      criteria: z.array(z.string().max(300)).max(20).optional().describe('What the result is checked against'),
      dependsOn: z.array(taskId).max(20).optional().describe('Tasks whose results it needs'),
      reviewer: name.optional().describe("Who reviews it; the team's reviewer for the tier when left out"),
    },
  },
  answer_task: {
    description:
      'Sends a task that needs input back to work with your answer or decision; you may give it to another member or tier.',
    input: { id: taskId, answer: note.min(1), to: name.optional(), tier: name.optional() },
  },
  cancel_task: { description: 'Cancels a task you posted.', input: { id: taskId, note: note.optional() } },
  get_team: { description: 'The roster: members, skills, tiers, paths and who may change files.', input: {} },
  get_usage: {
    description: "The team's tokens and cost, and where it stands against today's budgets.",
    input: { since: z.string().max(40).optional(), by: z.enum(REPORT_BY).optional() },
  },
  get_standup: {
    description: 'What was done, what is in progress, in review and blocked.',
    input: { since: z.string().max(40).optional() },
  },
  propose_team_change: {
    description: "Asks the operator to change the team's configuration. Only the operator applies it.",
    input: {
      summary: note.min(1),
      config: z.string().max(200_000).optional().describe('The whole proposed team.json'),
    },
  },
} satisfies Record<string, { description: string; input: z.ZodRawShape }>;

export type WorkTool = keyof typeof WORK_TOOLS;

/** Tools as a vendor's API takes them. */
export function toolSpecs(tools: WorkTool[]): ToolSpec[] {
  return tools.map((tool) => {
    const { properties, required } = z.toJSONSchema(z.object(WORK_TOOLS[tool].input), { io: 'input' });
    return {
      name: tool,
      description: WORK_TOOLS[tool].description,
      parameters: { type: 'object', properties: properties ?? {}, ...(required?.length ? { required } : {}) },
    };
  });
}

/** What decides an agent's tools. */
export interface WorkAccess {
  kind: 'message' | 'task';
  /** The user asked for the work, or somebody trusted to direct agents. */
  trusted: boolean;
  write: boolean;
  coordinator: boolean;
}

/** The tools an agent has for a piece of work. */
export function workTools(access: WorkAccess): WorkTool[] {
  const task = access.kind === 'task';
  return [
    'read_messages',
    'list_tasks',
    'list_files',
    'get_file',
    'put_file',
    ...(task ? (['update_task'] as const) : []),
    ...(task || access.trusted ? (['comment_task'] as const) : []),
    ...(access.trusted ? (['post_message'] as const) : []),
    ...(task && access.write ? (['claim_paths', 'release_paths'] as const) : []),
    ...(access.trusted && access.coordinator
      ? ([
          'post_task',
          'answer_task',
          'cancel_task',
          'get_team',
          'get_usage',
          'get_standup',
          'propose_team_change',
        ] as const)
      : []),
  ];
}

const same = (a: string | undefined, b: string | undefined) =>
  a !== undefined && b !== undefined && a.toLowerCase() === b.toLowerCase();
const LEFT_OUT = '(left out: its author is not trusted to direct you)';

interface State {
  tools: WorkTool[];
  /** Text of authors nobody vouched for is left out. */
  guarded: boolean;
  trusted: boolean;
  /** Who asked for the work is somebody whose words may be passed on. */
  vouched: boolean;
  task?: ExchangeTask;
  team?: LoadedTeam;
  vouch: Vouch;
}

/** One agent's tools for one piece of work. */
export class WorkSession {
  private readonly exchange: Exchange;
  private readonly board: TaskBoard;

  constructor(
    private readonly env: Environment,
    private readonly ref: WorkRef,
  ) {
    this.exchange = new Exchange(env);
    this.board = new TaskBoard(this.exchange);
  }

  private get actor() {
    const { identity, remote } = this.ref;
    return { name: identity, ...(remote ? { remote: true, verified: true } : {}) };
  }

  /** Reads what the session may do now; throws when the work is no longer this identity's. */
  private async state(): Promise<State> {
    const { channel, identity, id, kind, write } = this.ref;
    const loaded = await loadTeams(this.env).catch(() => undefined);
    let from: { from: string; remote: boolean; verified: boolean };
    let task: ExchangeTask | undefined;
    let trusted: boolean;
    let stranger = false;
    const trust = await new Identities(this.env).trustByName();
    if (kind === 'task') {
      task = await this.board.get(channel, id);
      if (!same(task.owner, identity) || (task.state !== 'working' && task.state !== 'input-required')) {
        throw new ExchangeError(`${identity} is not working on task ${id} any more.`);
      }
      from = { from: task.from, remote: Boolean(task.remote), verified: Boolean(task.verified) };
      trusted = trustOfWork(from, trust) !== undefined;
    } else {
      const messages = new Map((await allMessages(this.exchange, channel)).map((m) => [m.id, m]));
      const message = messages.get(id);
      if (!message || !same(message.to, identity)) {
        throw new ExchangeError(`Message ${id} is not addressed to ${identity}.`);
      }
      from = { from: message.from, remote: Boolean(message.remote), verified: Boolean(message.verified) };
      trusted = trustOfMessage(message, messages, await this.board.list(channel), trust) !== undefined;
      stranger = passesOnStrangers(message, messages, trust);
    }
    const team = teamIn(loaded?.teams ?? [], channel, task?.project);
    const member = team && memberOf(team.effective, identity);
    const coordinator = member !== undefined && team!.effective.members[member]!.role === 'coordinator';
    const tools = workTools({ kind, trusted, write, coordinator });
    const vouch = await vouching(this.env);
    return {
      tools,
      guarded: write || tools.includes('post_task'),
      trusted,
      vouch,
      vouched: vouch.item(from) && !stranger,
      ...(task ? { task } : {}),
      ...(team ? { team } : {}),
    };
  }

  /** The tools it has now. */
  async tools(): Promise<WorkTool[]> {
    return (await this.state()).tools;
  }

  /** Runs one tool. Refusals and errors come back as `error`, for the agent to read. */
  async call(tool: string, args: unknown = {}): Promise<{ text: string; error?: true }> {
    try {
      const state = await this.state();
      if (!(state.tools as string[]).includes(tool))
        return { text: `There is no tool ${tool} for this work.`, error: true };
      const parsed = z.object(WORK_TOOLS[tool as WorkTool].input).safeParse(args ?? {});
      if (!parsed.success) {
        const issue = parsed.error.issues[0]!;
        return { text: `${issue.path.join('.') || tool}: ${issue.message}`, error: true };
      }
      const value = await this.run(state, tool as WorkTool, parsed.data as never);
      const text = typeof value === 'string' ? value : JSON.stringify(value, null, 1);
      const max = WORK_LIMITS.answerChars;
      return { text: text.length > max ? `${text.slice(0, max)}\n[cut at ${max} characters]` : text };
    } catch (error) {
      return { text: (error as Error).message, error: true };
    }
  }

  private async run(state: State, tool: WorkTool, input: Record<string, never>): Promise<unknown> {
    const { exchange, board, actor } = this;
    const { channel, identity, id, kind } = this.ref;
    const args = input as Record<string, unknown>;
    const project = () => state.team!.applied.project;
    switch (tool) {
      case 'read_messages': {
        const all = await allMessages(exchange, channel);
        const byId = new Map(all.map((m) => [m.id, m]));
        // A reply may carry over what an untrusted message asked for.
        const vouched = (m: (typeof all)[number] | undefined): boolean =>
          !m || (state.vouch.item(m) && (m.replyTo === undefined || vouched(byId.get(m.replyTo))));
        return all.slice(-((args.limit as number) ?? 20)).map((m) => ({
          id: m.id,
          from: m.from,
          ...(m.to ? { to: m.to } : {}),
          time: m.time,
          text: state.guarded && !vouched(m) ? LEFT_OUT : m.text,
        }));
      }
      case 'list_tasks': {
        const tasks = await board.list(channel, { open: Boolean(args.open) });
        return tasks.map((t) => this.shownTask(state, t));
      }
      case 'list_files':
        return (await exchange.files(channel)).map(({ name: file, version, bytes, by }) => ({
          name: file,
          version,
          bytes,
          ...(by ? { by } : {}),
        }));
      case 'get_file': {
        const got = await exchange.get(channel, args.name as string, args.version as number | undefined);
        if (got.text === undefined) return `${got.file.name} is not a text file.`;
        if (state.guarded && !(await this.vouchedFile(state, got.file))) {
          throw new ExchangeError(
            `${got.file.name}, version ${got.file.version}: left out, as nobody trusted put it there.`,
          );
        }
        return `${got.file.name}, version ${got.file.version}:\n${got.text}`;
      }
      case 'put_file': {
        if (!isTextFile(args.name as string))
          throw new ExchangeError('Only text files: .md, .txt, .json, .csv or .yaml.');
        const data = new TextEncoder().encode(redact(args.text as string).text);
        // What it makes of an untrusted request may carry that request over: kept as remote text.
        const by = state.vouched ? actor : { name: identity, remote: true };
        const file = await exchange.put(channel, args.name as string, data, undefined, by);
        return `Saved ${file.name}, version ${file.version}.`;
      }
      case 'update_task': {
        const progress = args.progress as Parameters<TaskBoard['progress']>[3] | undefined;
        if (!progress && !args.state) throw new ExchangeError('Give progress, or state input-required with a note.');
        if (progress) await board.progress(channel, actor, id, progress);
        if (!args.state) return 'Noted.';
        if (!(args.note as string | undefined)?.trim()) throw new ExchangeError('Put your question in note.');
        await board.update(channel, actor, id, { state: 'input-required', note: args.note as string });
        return 'Your question is on the task. End your work now; you are started again with the answer.';
      }
      case 'comment_task': {
        const on = (args.id as number | undefined) ?? (kind === 'task' ? id : undefined);
        if (on === undefined) throw new ExchangeError('Give the id of the task.');
        if (!state.trusted && on !== id)
          throw new ExchangeError('For this work you may comment on your own task only.');
        await board.comment(channel, actor, on, args.text as string);
        return `Commented on task ${on}.`;
      }
      case 'post_message': {
        const posted = await exchange.post(
          channel,
          identity,
          args.text as string,
          actor.remote ? { remote: true, verified: true } : {},
        );
        return `Posted message ${posted.id}.`;
      }
      case 'claim_paths':
        return claimPaths(exchange, state.team ? [state.team] : [], {
          channel,
          identity,
          task: id,
          paths: args.paths as string[],
        });
      case 'release_paths':
        return releasePaths(exchange, { channel, identity, task: id });
      case 'post_task':
        return this.postTask(state, args);
      case 'answer_task': {
        const task = await this.teamTask(state, args.id as number);
        const next = prepareTask([state.team!], channel, {
          title: task.title,
          project: project(),
          ...((args.to ?? task.owner ?? task.to) ? { to: (args.to ?? task.owner ?? task.to) as string } : {}),
          ...((args.tier ?? task.tier) ? { tier: (args.tier ?? task.tier) as string } : {}),
        });
        if (!answerable(state.team!, task)) {
          throw new ExchangeError(
            `Task ${task.id} was tried ${task.attempts} times: the operator decides what happens now.`,
          );
        }
        await board.answer(channel, actor, task.id, {
          note: args.answer as string,
          ...(next.to ? { to: next.to } : {}),
          ...(next.tier ? { tier: next.tier } : {}),
        });
        return `Task ${task.id} goes back to ${next.to ?? 'the board'} with your answer.`;
      }
      case 'cancel_task': {
        await board.update(channel, actor, args.id as number, {
          state: 'canceled',
          ...(args.note ? { note: args.note as string } : {}),
        });
        return `Canceled task ${args.id as number}.`;
      }
      case 'get_team':
        return rosterFor(this.env, project(), identity);
      case 'get_usage':
      case 'get_standup': {
        const result = await teamCommand(this.env, {
          action: tool === 'get_usage' ? 'report' : 'standup',
          project: project(),
          ...(args.since ? { since: args.since as string } : {}),
          ...(args.by ? { by: args.by as (typeof REPORT_BY)[number] } : {}),
        });
        return 'standup' in result ? result.standup : result;
      }
      case 'propose_team_change': {
        const proposed = await proposeTeamChange(this.env, {
          project: project(),
          summary: args.summary as string,
          ...(args.config ? { config: args.config as string } : {}),
          by: actor,
        });
        return `The operator has your proposal as task ${proposed.task}.`;
      }
    }
  }

  /** Posts a subtask, within the limits that keep agents from handing work around forever. */
  private async postTask(state: State, args: Record<string, unknown>) {
    const { channel, identity, id, kind } = this.ref;
    const tasks = await this.board.list(channel);
    const parent = kind === 'task' ? id : undefined;
    let depth = 1;
    for (let t = tasks.find((x) => x.id === parent); t; t = tasks.find((x) => x.id === t!.parent)) depth++;
    if (depth > WORK_LIMITS.depth) {
      throw new ExchangeError(
        `Tasks are already ${WORK_LIMITS.depth} deep here: do this one yourself, or ask the operator.`,
      );
    }
    const started =
      state.task?.history.findLast((e) => e.state === 'working' && same(e.by, identity))?.time ??
      (await new PulseStore(this.exchange).read(channel)).runs[`message ${id}`]?.started ??
      new Date(Date.now() - 3_600_000).toISOString();
    if (tasks.filter((t) => same(t.from, identity) && t.time >= started).length >= WORK_LIMITS.posts) {
      throw new ExchangeError(`You posted ${WORK_LIMITS.posts} tasks already; that is the most for one run.`);
    }
    const prepared = prepareTask([state.team!], channel, {
      ...(args as { title: string }),
      project: state.team!.applied.project,
      ...(parent !== undefined ? { parent } : {}),
    });
    if (!prepared.to && !prepared.skill) throw new ExchangeError('Say who does it: a member (to) or a skill.');
    if (same(prepared.to, identity) && !prepared.dependsOn?.length) {
      throw new ExchangeError('Do it now instead. A task for yourself needs dependsOn: the tasks to wait for.');
    }
    const task = await this.board.post(channel, this.actor, prepared);
    return {
      posted: task.id,
      ...(task.to ? { to: task.to } : {}),
      ...(task.tier ? { tier: task.tier } : {}),
      ...(task.reviewer ? { reviewer: task.reviewer } : {}),
      ...(task.held ? { waitsFor: task.held } : {}),
    };
  }

  /** A task of this team that waits for an answer from somebody else. */
  private async teamTask(state: State, id: number): Promise<ExchangeTask> {
    const task = await this.board.get(this.ref.channel, id);
    if (task.project !== state.team!.applied.project) throw new ExchangeError(`Task ${id} is not one of your team's.`);
    if (!state.vouch.item(task)) throw new ExchangeError(`Task ${id} came from ${task.from}: the operator answers it.`);
    if (same(task.owner, this.ref.identity)) throw new ExchangeError('You cannot answer your own question.');
    return task;
  }

  /** A task for a list: without text nobody vouched for, when that could direct the agent. */
  private shownTask(state: State, t: ExchangeTask) {
    const hide = state.guarded && !state.vouch.item(t);
    const last = t.history.at(-1);
    const comments = (t.comments ?? []).filter((c) => !state.guarded || (!hide && state.vouch.comment(c)));
    return {
      id: t.id,
      title: hide ? LEFT_OUT : t.title,
      state: t.state,
      from: t.from,
      ...(t.to ? { to: t.to } : {}),
      ...(t.owner ? { owner: t.owner } : {}),
      ...(t.tier ? { tier: t.tier } : {}),
      ...(t.parent !== undefined ? { parent: t.parent } : {}),
      ...(t.dependsOn ? { dependsOn: t.dependsOn } : {}),
      ...(t.inReview !== undefined ? { inReview: true } : {}),
      ...(t.attempts ? { attempts: t.attempts } : {}),
      ...(t.text && !hide ? { text: t.text.slice(0, 2000) } : {}),
      ...(last?.note && !hide && (!state.guarded || state.vouch.agent(last.by)) ? { note: last.note } : {}),
      ...(t.files.length ? { files: t.files } : {}),
      ...(comments.length ? { comments: comments.slice(-5).map((c) => ({ by: c.by, text: c.text })) } : {}),
    };
  }

  /** Whether somebody trusted put this version there, or attached it to a trusted task as its result. */
  private async vouchedFile(
    state: State,
    file: { name: string; version: number; by?: string; remote?: true; verified?: true },
  ) {
    const tasks = await this.board.list(this.ref.channel);
    const attached = tasks.filter((t) => t.files.some((f) => f.name === file.name && f.version === file.version));
    if (attached.some((t) => !state.vouch.item(t))) return false;
    if (file.by) return state.vouch.item({ from: file.by, ...file });
    return attached.some((t) =>
      t.history.some(
        (e) => state.vouch.agent(e.by) && e.files?.some((f) => f.name === file.name && f.version === file.version),
      ),
    );
  }
}

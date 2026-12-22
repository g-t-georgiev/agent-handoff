// `task`: the user's side of a channel's task board (core/exchange/tasks.ts).
// The user acts as an admin: they may move any open task and reopen closed ones,
// and complete a task without its review.
//
// On a team's channel, post fills in the project and the reviewer and checks the
// tier, skill and reviewer against the configuration (core/team/tasks.ts).

import { Exchange, ExchangeError } from '../../core/exchange/exchange.ts';
import { checkTaskState, TaskBoard, type Actor, type ExchangeTask, type TaskState } from '../../core/exchange/tasks.ts';
import type { Environment } from '../../core/index.ts';
import { loadTeams } from '../../core/team/brief.ts';
import { TeamError } from '../../core/team/check.ts';
import { prepareTask, retryFor } from '../../core/team/tasks.ts';
import { activeClaims, releasePaths, type AreaClaim } from '../../core/team/areas.ts';
import { commentOnTask } from './people.ts';
import { UsageError } from './errors.ts';

/** The user at this computer, as the task board sees them. */
export const USER_ACTOR = { name: 'user', admin: true } as const;

const TASK_USAGE = [
  'Use:',
  '  agent-handoff task list <channel> [--state <state>] [--to <agent>]',
  '  agent-handoff task show <channel> <id>',
  '  agent-handoff task post <channel> "<title>" [--to <agent>] [--text "<details>"] [--tier <tier>] [--skill <skill>]',
  '        [--criteria "<statement>"]... [--parent <id>] [--depends-on <id,id>] [--reviewer <agent>]',
  '  agent-handoff task tree <channel> <id>',
  '  agent-handoff task review <channel> <id> --approve [--note "<text>"] | --reject --note "<what to fix>"',
  '  agent-handoff task claim <channel> <id>',
  '  agent-handoff task comment <channel> <id> --text "<comment>"   @name in it tells that participant',
  '  agent-handoff task done <channel> <id> [--note "<text>"] [--result <file in the channel>]...',
  '  agent-handoff task update <channel> <id> --state <state> [--note "<text>"] [--result <file>]...',
  '  agent-handoff task progress <channel> <id> [--step <n>] [--steps <n>] [--percent <n>] [--note "<text>"]',
  "  agent-handoff task paths <channel> [<id> --release]   Paths agents claimed for their tasks; --release frees a task's",
].join('\n');

export interface TaskInput {
  action?: string;
  channel?: string;
  /** Task id, or the title words for post. */
  args?: string[];
  state?: string;
  to?: string;
  text?: string;
  /** post: the tier, which picks the model per the team configuration. */
  tier?: string;
  skill?: string;
  criteria?: string[];
  parent?: number | string;
  /** Ids, as numbers or one comma-separated string. */
  dependsOn?: Array<number | string> | string;
  reviewer?: string;
  /** review: the verdict. */
  approve?: boolean;
  reject?: boolean;
  /** progress */
  step?: number | string;
  steps?: number | string;
  percent?: number | string;
  note?: string;
  results?: string[];
  /** paths: let go of a task's claim. */
  release?: boolean;
}

export type TaskResult =
  | { action: 'paths'; channel: string; claims: AreaClaim[]; released?: string[] }
  | { action: 'list'; channel: string; tasks: ExchangeTask[] }
  | { action: 'tree'; channel: string; root: ExchangeTask; tasks: ExchangeTask[] }
  | { action: string; task: ExchangeTask };

/** A task and everything under it (by parent), root first, each before its subtasks. */
export function treeOf(tasks: ExchangeTask[], root: number): ExchangeTask[] {
  const out: ExchangeTask[] = [];
  const visit = (id: number, depth: number) => {
    const task = tasks.find((t) => t.id === id);
    if (!task || out.includes(task) || depth > 20) return;
    out.push(task);
    for (const child of tasks.filter((t) => t.parent === id)) visit(child.id, depth + 1);
  };
  visit(root, 0);
  return out;
}

const ids = (value: TaskInput['dependsOn']): number[] =>
  (Array.isArray(value) ? value : value === undefined ? [] : [value])
    .flatMap((v) => String(v).split(','))
    .map((v) => v.trim().replace(/^#/, ''))
    .filter(Boolean)
    .map((v) => taskId(v));

const taskId = (value: string | undefined): number => {
  const id = Number(value);
  if (!value || !Number.isInteger(id) || id < 1) throw new UsageError(`Give a task id.\n${TASK_USAGE}`);
  return id;
};

/**
 * `task list|show|post|claim|done|update|comment`. As the user by default; the hub passes a
 * person (people.ts), whom the board holds to the same rules as a remote agent.
 */
export async function taskCommand(env: Environment, input: TaskInput, actor: Actor = USER_ACTOR): Promise<TaskResult> {
  const { action, channel } = input;
  if (!action || !channel) throw new UsageError(TASK_USAGE);
  const board = new TaskBoard(new Exchange(env));
  const args = input.args ?? [];
  try {
    switch (action) {
      case 'list': {
        const state = input.state === undefined ? undefined : checkTaskState(input.state);
        const tasks = await board.list(channel, {
          ...(state ? { state } : {}),
          ...(input.to ? { to: input.to } : {}),
        });
        return { action, channel, tasks };
      }
      case 'show':
        return { action, task: await board.get(channel, taskId(args[0])) };
      case 'post': {
        const title = args.join(' ');
        if (!title.trim()) throw new UsageError(`Give the task a title.\n${TASK_USAGE}`);
        const teams = (await loadTeams(env)).teams;
        const prepared = prepareTask(teams, channel, {
          title,
          ...(input.text !== undefined ? { text: input.text } : {}),
          ...(input.to !== undefined ? { to: input.to } : {}),
          ...(input.tier !== undefined ? { tier: input.tier } : {}),
          ...(input.skill !== undefined ? { skill: input.skill } : {}),
          ...(input.criteria?.length ? { criteria: input.criteria } : {}),
          ...(input.parent !== undefined ? { parent: taskId(String(input.parent).replace(/^#/, '')) } : {}),
          ...(input.dependsOn !== undefined ? { dependsOn: ids(input.dependsOn) } : {}),
          ...(input.reviewer !== undefined ? { reviewer: input.reviewer } : {}),
        });
        return { action, task: await board.post(channel, actor, prepared) };
      }
      case 'tree': {
        const id = taskId(args[0]);
        const all = await board.list(channel);
        const tasks = treeOf(all, id);
        if (!tasks.length) throw new UsageError(`No task ${id} in ${channel}.`);
        return { action, channel, root: tasks[0]!, tasks };
      }
      case 'review': {
        if (Boolean(input.approve) === Boolean(input.reject)) {
          throw new UsageError(`Give --approve or --reject.\n${TASK_USAGE}`);
        }
        const id = taskId(args[0]);
        const given = await board.get(channel, id);
        const parent = given.reviewOf !== undefined ? await board.get(channel, given.reviewOf) : given;
        const teams = input.reject ? (await loadTeams(env).catch(() => undefined))?.teams : undefined;
        return {
          action,
          task: await board.review(channel, actor, id, {
            approve: Boolean(input.approve),
            ...(input.note !== undefined ? { note: input.note } : {}),
            ...(input.reject ? { retry: retryFor(teams ?? [], channel, parent) ?? {} } : {}),
          }),
        };
      }
      case 'progress': {
        const num = (v: number | string | undefined, what: string) => {
          if (v === undefined) return undefined;
          const n = Number(v);
          if (!Number.isInteger(n)) throw new UsageError(`--${what} is a whole number.`);
          return n;
        };
        const step = num(input.step, 'step');
        const steps = num(input.steps, 'steps');
        const percent = num(input.percent, 'percent');
        return {
          action,
          task: await board.progress(channel, actor, taskId(args[0]), {
            ...(step !== undefined ? { step } : {}),
            ...(steps !== undefined ? { steps } : {}),
            ...(percent !== undefined ? { percent } : {}),
            ...(input.note !== undefined ? { note: input.note } : {}),
          }),
        };
      }
      case 'claim':
        return { action, task: await board.claim(channel, actor, taskId(args[0]), input.note) };
      case 'comment': {
        if (!input.text?.trim()) throw new UsageError(`Give the comment with --text.\n${TASK_USAGE}`);
        return { action, task: await commentOnTask(env, channel, actor, taskId(args[0]), input.text) };
      }
      case 'paths': {
        const exchange = new Exchange(env);
        if (args[0] !== undefined) {
          if (!input.release) throw new UsageError('task paths <channel> <id> needs --release.');
          const { released } = await releasePaths(exchange, {
            channel,
            identity: actor.name,
            task: taskId(args[0]),
            admin: true,
          });
          return { action, channel, claims: await activeClaims(exchange, [channel]), released };
        }
        return { action, channel, claims: await activeClaims(exchange, [channel]) };
      }
      case 'done':
      case 'update': {
        let state: TaskState = 'completed';
        if (action === 'update') {
          if (!input.state) throw new UsageError(`Give --state.\n${TASK_USAGE}`);
          state = checkTaskState(input.state);
        }
        return {
          action,
          task: await board.update(channel, actor, taskId(args[0]), {
            state,
            ...(input.note !== undefined ? { note: input.note } : {}),
            ...(input.results?.length ? { files: input.results } : {}),
          }),
        };
      }
      default:
        throw new UsageError(TASK_USAGE);
    }
  } catch (error) {
    throw error instanceof ExchangeError || error instanceof TeamError ? new UsageError(error.message) : error;
  }
}

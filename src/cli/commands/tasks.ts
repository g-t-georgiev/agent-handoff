// `task`: the user's side of a channel's task board (core/exchange/tasks.ts).
// The user acts as an admin: they may move any open task and reopen closed ones.

import { Exchange, ExchangeError } from '../../core/exchange/exchange.ts';
import { checkTaskState, TaskBoard, type ExchangeTask, type TaskState } from '../../core/exchange/tasks.ts';
import type { Environment } from '../../core/index.ts';
import { UsageError } from './errors.ts';

/** The user at this computer, as the task board sees them. */
export const USER_ACTOR = { name: 'user', admin: true } as const;

const TASK_USAGE = [
  'Use:',
  '  agent-handoff task list <channel> [--state <state>] [--to <agent>]',
  '  agent-handoff task show <channel> <id>',
  '  agent-handoff task post <channel> "<title>" [--to <agent>] [--text "<details>"]',
  '  agent-handoff task claim <channel> <id>',
  '  agent-handoff task done <channel> <id> [--note "<text>"] [--result <file in the channel>]...',
  '  agent-handoff task update <channel> <id> --state <state> [--note "<text>"] [--result <file>]...',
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
  note?: string;
  results?: string[];
}

export type TaskResult =
  | { action: 'list'; channel: string; tasks: ExchangeTask[] }
  | { action: string; task: ExchangeTask };

const taskId = (value: string | undefined): number => {
  const id = Number(value);
  if (!value || !Number.isInteger(id) || id < 1) throw new UsageError(`Give a task id.\n${TASK_USAGE}`);
  return id;
};

/** `task list|show|post|claim|done|update`. */
export async function taskCommand(env: Environment, input: TaskInput): Promise<TaskResult> {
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
        return {
          action,
          task: await board.post(channel, USER_ACTOR, {
            title,
            ...(input.text !== undefined ? { text: input.text } : {}),
            ...(input.to !== undefined ? { to: input.to } : {}),
            ...(input.tier !== undefined ? { tier: input.tier } : {}),
          }),
        };
      }
      case 'claim':
        return { action, task: await board.claim(channel, USER_ACTOR, taskId(args[0]), input.note) };
      case 'done':
      case 'update': {
        let state: TaskState = 'completed';
        if (action === 'update') {
          if (!input.state) throw new UsageError(`Give --state.\n${TASK_USAGE}`);
          state = checkTaskState(input.state);
        }
        return {
          action,
          task: await board.update(channel, USER_ACTOR, taskId(args[0]), {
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
    throw error instanceof ExchangeError ? new UsageError(error.message) : error;
  }
}

// What came before a piece of work, for the agent about to do it: why its last attempt
// came back and what that attempt produced, what the tasks it builds on produced, and the
// comments on it. Runners and API workers put it in the prompt, because the agent they
// wake may have no way to read the channel. Text here is data written by others.
//
// Text of agents nobody vouched for is marked `untrusted`: a prompt for an agent that may
// change files leaves it out, as such agents may not direct it (cli/commands/runner.ts).

import type { Environment } from '../env.ts';
import type { Exchange } from './exchange.ts';
import { directsWork, Identities, USER_NAME } from './identities.ts';
import { TaskBoard, type ExchangeTask } from './tasks.ts';
import { filesToReview, latestFiles, type ReviewFile, readFiles, REVIEW_LIMITS } from './work.ts';

export interface TaskContext {
  /** Notes since the last attempt ended: the reviewer's or the runner's reasons, or an answer to its question. */
  notes?: Array<{ by: string; text: string }>;
  /** What the earlier attempt left. */
  earlier?: ReviewFile[];
  /** The finished tasks it builds on. */
  builtOn?: Array<{ id: number; title: string; by: string; note?: string; files: ReviewFile[]; untrusted?: true }>;
  comments?: Array<{ by: string; text: string; untrusted?: true }>;
  /** For a review: the files to check. */
  review?: ReviewFile[];
}

/** The latest comments that go along. */
const MAX_COMMENTS = 20;

/** The notes left on a task since its last attempt ended; none on a first attempt. */
export function notesForNextAttempt(task: Pick<ExchangeTask, 'history'>): Array<{ by: string; text: string }> {
  const last = task.history.findLastIndex((e) => e.state === 'working');
  if (last < 0) return [];
  return task.history.slice(last + 1).flatMap((e) => (e.note ? [{ by: e.by, text: e.note }] : []));
}

/** The context of a task as it is before it is claimed; undefined when there is none. */
export async function taskContext(
  env: Environment,
  exchange: Exchange,
  channel: string,
  task: ExchangeTask | undefined,
): Promise<TaskContext | undefined> {
  if (!task) return undefined;
  if (task.reviewOf !== undefined) {
    const review = await filesToReview(exchange, channel, task);
    return review ? { review } : undefined;
  }
  const ids = new Identities(env);
  const trust = await ids.trustByName();
  const here = new Set((await ids.runnable()).map((i) => i.name.toLowerCase()));
  // The user, agents this computer runs, and identities trusted as peer or owner.
  const trusted = (name: string) => {
    const who = name.toLowerCase();
    return who === USER_NAME.toLowerCase() || here.has(who) || directsWork(trust.get(who));
  };
  const room = { left: REVIEW_LIMITS.totalChars };
  const out: TaskContext = {};

  const notes = notesForNextAttempt(task);
  if (notes.length) out.notes = notes;
  if (notes.length && task.files.length) out.earlier = await readFiles(exchange, channel, latestFiles(task), room);

  const board = new TaskBoard(exchange);
  for (const id of task.dependsOn ?? []) {
    const before = await board.get(channel, id).catch(() => undefined);
    if (!before) continue;
    const by = before.owner ?? before.from;
    const files = await readFiles(exchange, channel, latestFiles(before), room);
    const note = files.length ? undefined : before.history.findLast((e) => e.note)?.note;
    (out.builtOn ??= []).push({
      id,
      title: before.title,
      by,
      ...(note ? { note } : {}),
      files,
      ...(trusted(by) ? {} : { untrusted: true as const }),
    });
  }

  const comments = (task.comments ?? []).slice(-MAX_COMMENTS);
  if (comments.length) {
    out.comments = comments.map((c) => ({
      by: c.by,
      text: c.text,
      ...(c.remote && !directsWork(trust.get(c.by.toLowerCase())) ? { untrusted: true as const } : {}),
    }));
  }
  return Object.keys(out).length ? out : undefined;
}

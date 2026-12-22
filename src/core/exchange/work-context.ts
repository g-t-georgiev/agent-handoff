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

/** Whose words may direct an agent that changes files or gives others work. */
export interface Vouch {
  /** The user, an agent this computer runs, or an identity trusted as peer or owner. */
  agent(name: string): boolean;
  /** A message, task or file: written on this computer, or by a proven, trusted identity. */
  item(item: { from: string; remote?: boolean; verified?: boolean }): boolean;
  comment(comment: { by: string; remote?: boolean }): boolean;
}

export async function vouching(env: Environment): Promise<Vouch> {
  const ids = new Identities(env);
  const trust = await ids.trustByName();
  const here = new Set((await ids.runnable()).map((i) => i.name.toLowerCase()));
  const directs = (name: string) => directsWork(trust.get(name.toLowerCase()));
  return {
    agent: (name) => same(name, USER_NAME) || here.has(name.toLowerCase()) || directs(name),
    item: (i) => !i.remote || (Boolean(i.verified) && directs(i.from)),
    comment: (c) => !c.remote || directs(c.by),
  };
}

const same = (a: string, b: string) => a.toLowerCase() === b.toLowerCase();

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
  const vouch = await vouching(env);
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
      // What a trusted agent made of an untrusted request may carry that request over.
      ...(vouch.agent(by) && vouch.item(before) ? {} : { untrusted: true as const }),
    });
  }

  const comments = (task.comments ?? []).slice(-MAX_COMMENTS);
  if (comments.length) {
    out.comments = comments.map((c) => ({
      by: c.by,
      text: c.text,
      ...(vouch.comment(c) ? {} : { untrusted: true as const }),
    }));
  }
  return Object.keys(out).length ? out : undefined;
}

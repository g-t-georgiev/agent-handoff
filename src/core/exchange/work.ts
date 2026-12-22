// Work addressed to an identity, and how a result goes back: shared by the
// local runner (cli/commands/runner.ts) and the hub's work tools for runners
// on other computers (mcp/work-tools.ts), so both follow the same rules.
//
// Work is a message with `to` set to the identity that it has not
// acknowledged, or a task meant for it that nobody has claimed. Each item
// says how far it is trusted:
//
//   owner/peer  the user at the hub's computer posted it, or an identity
//               trusted as owner or peer did: on this computer, or over the
//               live link after proving who it is (checked now, not when it
//               was posted)
//   none        everything else. It runs read-only; when it is remote, only
//               for agents that take remote work.
//
// A reply counts only as far as what it answers: an agent's answer to a
// stranger may pass on what the stranger asked for.

import { redact } from '../redact.ts';
import { EXCHANGE_LIMITS, Exchange, type ExchangeMessage } from './exchange.ts';
import { directsWork, mayUse, USER_NAME, type Trust } from './identities.ts';
import { BOARD_ACTOR, TASK_LIMITS, TaskBoard, type ExchangeTask, type Retry } from './tasks.ts';

const same = (a: string | undefined, b: string) => a !== undefined && a.toLowerCase() === b.toLowerCase();

/** One piece of work for an identity. */
export interface WorkItem {
  channel: string;
  kind: 'message' | 'task';
  /** Message or task id. */
  id: number;
  from: string;
  /** Posted over the live link. */
  remote: boolean;
  /** Its remote sender proved an identity. */
  verified: boolean;
  /** Set when the work may direct agents like the user's own (and write, where they may). */
  trust?: Trust;
  /** The message text, or the task title (redacted). */
  summary: string;
  message?: ExchangeMessage;
  task?: ExchangeTask;
}

/** Every message of a channel; read() returns at most a page at a time. */
export async function allMessages(exchange: Exchange, channel: string): Promise<ExchangeMessage[]> {
  const out: ExchangeMessage[] = [];
  for (;;) {
    const page = await exchange.read(channel, out.at(-1)?.id ?? 0);
    if (!page.length) return out;
    out.push(...page);
  }
}

/**
 * How far a piece of work is trusted: the user at this computer is the owner; anyone
 * else needs a trust of peer or owner now, and over the live link also proof.
 */
export function trustOfWork(
  item: { from: string; remote: boolean; verified: boolean },
  trust: Map<string, Trust>,
): Trust | undefined {
  if (!item.remote && same(item.from, USER_NAME)) return 'owner';
  if (item.remote && !item.verified) return undefined;
  const level = trust.get(item.from.toLowerCase());
  return directsWork(level) ? level : undefined;
}

/** Whether a message, or one it answers, came from a remote agent nobody vouched for. */
export function passesOnStrangers(
  message: ExchangeMessage,
  messages: Map<number, ExchangeMessage>,
  trust: Map<string, Trust>,
): boolean {
  for (
    let m: ExchangeMessage | undefined = message;
    m;
    m = m.replyTo === undefined ? undefined : messages.get(m.replyTo)
  ) {
    if (m.remote && !trustOfWork({ from: m.from, remote: true, verified: Boolean(m.verified) }, trust)) return true;
  }
  return false;
}

/**
 * How far a message is trusted. The board's own notice about a task counts as far as
 * the task does, so a coordinator can act on it.
 */
export function trustOfMessage(
  message: ExchangeMessage,
  messages: Map<number, ExchangeMessage>,
  tasks: ExchangeTask[],
  trust: Map<string, Trust>,
): Trust | undefined {
  const of = (i: { from: string; remote?: boolean; verified?: boolean }) =>
    trustOfWork({ from: i.from, remote: Boolean(i.remote), verified: Boolean(i.verified) }, trust);
  if (message.task !== undefined && message.from === BOARD_ACTOR && !message.remote) {
    const task = tasks.find((t) => t.id === message.task);
    return task && of(task);
  }
  const level = of(message);
  // The user's own words are the user's, whatever they answer.
  if (level && !(same(message.from, USER_NAME) && !message.remote) && passesOnStrangers(message, messages, trust)) {
    return undefined;
  }
  return level;
}

/** The work addressed to an identity in the channels it may use (optionally only some). */
export async function workFor(
  exchange: Exchange,
  identity: { name: string; channels: string[] },
  trust: Map<string, Trust>,
  only?: string[],
  /** Tasks meant for nobody that this identity is offered too (a team's skills: core/team/tasks.ts). */
  offer?: (channel: string, task: ExchangeTask) => boolean,
): Promise<WorkItem[]> {
  const board = new TaskBoard(exchange);
  const wanted = only?.map((c) => c.trim().toLowerCase());
  const channels = (await exchange.channels())
    .map((c) => c.channel)
    .filter((c) => mayUse(identity, c) && (!wanted || wanted.includes(c)));
  const items: WorkItem[] = [];
  for (const channel of channels) {
    const messages = await allMessages(exchange, channel);
    const byId = new Map(messages.map((m) => [m.id, m]));
    const tasks = await board.list(channel);
    for (const m of messages) {
      if (!same(m.to, identity.name) || same(m.from, identity.name)) continue;
      if (m.ackedBy?.some((by) => same(by, identity.name))) continue;
      const base = { from: m.from, remote: Boolean(m.remote), verified: Boolean(m.verified) };
      const level = trustOfMessage(m, byId, tasks, trust);
      items.push({
        channel,
        kind: 'message',
        id: m.id,
        ...base,
        ...(level ? { trust: level } : {}),
        summary: m.text,
        message: m,
      });
    }
    const open = tasks.filter((t) => t.state === 'submitted');
    const mine = open.filter((t) => (same(t.to, identity.name) || (!t.to && offer?.(channel, t))) && !t.held?.length);
    for (const t of mine) {
      const base = { from: t.from, remote: Boolean(t.remote), verified: Boolean(t.verified) };
      const level = trustOfWork(base, trust);
      items.push({
        channel,
        kind: 'task',
        id: t.id,
        ...base,
        ...(level ? { trust: level } : {}),
        summary: t.title,
        task: t,
      });
    }
  }
  return items;
}

/** A result file a reviewer checks, as its prompt shows it. */
export interface ReviewFile {
  name: string;
  version: number;
  /** Its text (redacted); missing when it can't be shown. */
  text?: string;
  /** Why it is not shown, or not in full. */
  note?: string;
}

/** How much of the files under review goes into a prompt. */
export const REVIEW_LIMITS = { fileChars: 100_000, totalChars: 300_000 };

/** The files on a task, each in its latest attached version. */
export const latestFiles = (task: Pick<ExchangeTask, 'files'>): Map<string, number> =>
  new Map(task.files.map((f) => [f.name, f.version]));

/** Reads files of a channel for a prompt, taking what they use from `room.left` characters. */
export async function readFiles(
  exchange: Exchange,
  channel: string,
  files: Map<string, number>,
  room: { left: number },
): Promise<ReviewFile[]> {
  const out: ReviewFile[] = [];
  for (const [name, version] of files) {
    const got = await exchange.get(channel, name, version).catch((error: Error) => error);
    if (got instanceof Error) out.push({ name, version, note: 'could not be read' });
    else if (got.text === undefined) out.push({ name, version, note: 'not a text file' });
    else {
      const text = got.text.slice(0, Math.min(REVIEW_LIMITS.fileChars, room.left));
      room.left -= text.length;
      out.push({
        name,
        version,
        text,
        ...(text.length < got.text.length
          ? { note: `only the first ${text.length} of ${got.text.length} characters` }
          : {}),
      });
    }
  }
  return out;
}

/**
 * The files a review task is about, in the versions its owner attached. A runner puts
 * them in the prompt, because the agent it wakes may have no way to open them:
 * read-only agents have few tools, and a hub's files are on another computer.
 * Undefined when the task is not a review.
 */
export async function filesToReview(
  exchange: Exchange,
  channel: string,
  task: Pick<ExchangeTask, 'reviewOf'> | undefined,
): Promise<ReviewFile[] | undefined> {
  if (task?.reviewOf === undefined) return undefined;
  const reviewed = await new TaskBoard(exchange).get(channel, task.reviewOf);
  return readFiles(exchange, channel, latestFiles(reviewed), { left: REVIEW_LIMITS.totalChars });
}

/** Gives work back whose agent was stopped on purpose, so that it starts again later. */
export async function returnWork(
  exchange: Exchange,
  job: { identity: string; channel: string; kind: 'message' | 'task'; id: number },
): Promise<WorkOutcome> {
  if (job.kind === 'message') await exchange.unclaim(job.channel, job.id, job.identity);
  else {
    await new TaskBoard(exchange).giveBack(job.channel, job.id, job.identity, {
      note: 'The runner was stopped while the agent worked on this. Work it began may be half done: look at what is there first.',
    });
  }
  return { exitCode: -1, posted: `stopped; the ${job.kind} waits for ${job.identity} again` };
}

/** What went back to the exchange for a piece of work. */
export interface WorkOutcome {
  exitCode: number;
  posted: string;
  file?: string;
}

/**
 * Posts what an agent printed back to the exchange: a reply (and acknowledges
 * the message), or the task's result. Output is redacted again here. `address`
 * sends the reply to the sender; replies to another runner-woken agent go
 * without it, so two agents never answer each other forever.
 */
export async function reportWork(
  exchange: Exchange,
  job: {
    identity: string;
    agent: string;
    channel: string;
    kind: 'message' | 'task';
    id: number;
    from: string;
    /** The agent ran on another computer: what it says is remote text of a proven identity. */
    remote?: boolean;
  },
  exitCode: number,
  printed: string,
  address: boolean,
  /** What happens to a failed or rejected attempt (core/team/tasks.ts); without it a failure is final. */
  retry?: (task: ExchangeTask, after: 'failed' | 'rejected') => Retry | undefined,
): Promise<WorkOutcome> {
  const board = new TaskBoard(exchange);
  const output = redact(printed.trim()).text;
  const failed = exitCode !== 0;
  if (job.kind === 'task') await board.resume(job.channel, job.id, job.identity);
  const task = job.kind === 'task' ? await board.get(job.channel, job.id) : undefined;
  if (task?.reviewOf !== undefined && !failed) return reportReview(exchange, job, task, output, retry);
  const author = { name: job.identity, ...(job.remote ? { remote: true, verified: true } : {}) };
  const name =
    job.kind === 'task'
      ? `task-${job.id}-result.md`
      : `reply-${job.id}-${job.identity.toLowerCase().replace(/[^a-z0-9]+/g, '-')}.md`;
  // Long answers and task results go into a file; the message or note points at it.
  const needsFile = job.kind === 'task' ? Boolean(output) : output.length > EXCHANGE_LIMITS.messageChars - 500;
  const file = needsFile
    ? (await exchange.put(job.channel, name, new TextEncoder().encode(`${output}\n`), undefined, author)).name
    : undefined;
  const head = output.length > 500 ? `${output.slice(0, 500)}...` : output;
  if (task && !failed && task.state === 'input-required') {
    // The agent asked for input while it ran (update_task): its question stands.
    return { exitCode, posted: 'task waits for an answer', ...(file ? { file } : {}) };
  }
  if (job.kind === 'task') {
    // Files the agent put in the channel for this attempt belong to its result.
    const since = task?.history.findLast((e) => e.state === 'working' && same(e.by, job.identity))?.time;
    const made = since
      ? (await exchange.files(job.channel))
          .filter((f) => same(f.by, job.identity) && f.time >= since && f.name !== file && !isReply(f.name))
          .map((f) => f.name)
      : [];
    const files = [...(file ? [file] : []), ...made].slice(0, TASK_LIMITS.filesPerUpdate);
    const note = failed
      ? `${job.agent} stopped with exit code ${exitCode}. ${head}`.trim()
      : head || 'Done (no output).';
    const again = failed && task && task.reviewOf === undefined ? retry?.(task, 'failed') : undefined;
    const after = await board.update(job.channel, { name: job.identity }, job.id, {
      state: failed ? 'failed' : 'completed',
      note: note.slice(0, 3900),
      ...(files.length ? { files } : {}),
      ...(again ? { retry: again } : {}),
    });
    const posted = failed
      ? after.state === 'submitted'
        ? `task failed; back to ${after.to ?? 'anyone'} for attempt ${(after.attempts ?? 1) + 1}`
        : after.state === 'input-required'
          ? 'task failed; a coordinator decides'
          : 'task failed'
      : after.inReview !== undefined
        ? `task done, in review (task #${after.inReview})`
        : 'task completed';
    return { exitCode, posted, ...(file ? { file } : {}) };
  }
  const text = failed
    ? `${job.identity} could not answer (${job.agent} exit code ${exitCode}).${head ? `\n\n${head}` : ''}`
    : file
      ? `Reply in ${file}.\n\n${head}`
      : output || '(no output)';
  const posted = await exchange.post(job.channel, job.identity, text, {
    replyTo: job.id,
    // What a coordinator answers the board is for the user.
    ...(address ? { to: job.from === BOARD_ACTOR ? USER_NAME : job.from } : {}),
    ...(job.remote ? { remote: true, verified: true } : {}),
  });
  await exchange.ack(job.channel, job.id, job.identity);
  return { exitCode, posted: `message ${posted.id}`, ...(file ? { file } : {}) };
}

/** Files the runner itself writes for replies and other tasks. */
const isReply = (name: string) => /^(reply-\d+-|task-\d+-(result|review)\.md$)/.test(name);

/** The line a reviewing agent ends its answer with, when the runner woke it. */
const VERDICT = /^\s*VERDICT:\s*(APPROVE|REJECT)\b/gim;

/** What a reviewing agent printed: its verdict, given on the task it reviews. */
async function reportReview(
  exchange: Exchange,
  job: { identity: string; agent: string; channel: string; id: number; remote?: boolean },
  review: ExchangeTask,
  output: string,
  retry?: (task: ExchangeTask, after: 'failed' | 'rejected') => Retry | undefined,
): Promise<WorkOutcome> {
  const board = new TaskBoard(exchange);
  const verdict = [...output.matchAll(VERDICT)].at(-1)?.[1]?.toUpperCase();
  const file = output
    ? (
        await exchange.put(
          job.channel,
          `task-${job.id}-review.md`,
          new TextEncoder().encode(`${output}\n`),
          undefined,
          { name: job.identity, ...(job.remote ? { remote: true, verified: true } : {}) },
        )
      ).name
    : undefined;
  const reasons = output.replace(VERDICT, '').trim();
  const note =
    (reasons.length > 1500 ? `${reasons.slice(0, 1500)}...` : reasons) + (file ? ` (in full in ${file})` : '');
  if (!verdict) {
    await board.update(job.channel, { name: job.identity }, job.id, {
      state: 'failed',
      note: `${job.agent} gave no verdict (a last line VERDICT: APPROVE or VERDICT: REJECT). Review it by hand: task review ${job.channel} ${review.reviewOf}.`,
      ...(file ? { files: [file] } : {}),
    });
    return { exitCode: 0, posted: 'review gave no verdict', ...(file ? { file } : {}) };
  }
  const approve = verdict === 'APPROVE';
  const parent = await board.get(job.channel, review.reviewOf!);
  const after = await board.review(job.channel, { name: job.identity }, job.id, {
    approve,
    note: note.trim() || (approve ? 'Approved.' : 'Rejected without reasons.'),
    ...(!approve ? { retry: retry?.(parent, 'rejected') ?? {} } : {}),
  });
  return {
    exitCode: 0,
    posted: approve
      ? `approved task #${after.id}`
      : `rejected task #${after.id}${after.state === 'input-required' ? '; a coordinator decides' : `; back to ${after.to ?? 'anyone'}`}`,
    ...(file ? { file } : {}),
  };
}

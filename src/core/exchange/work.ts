// Work addressed to an identity, and how a result goes back: shared by the
// local runner (cli/commands/runner.ts) and the hub's work tools for runners
// on other computers (mcp/work-tools.ts), so both follow the same rules.
//
// Work is a message with `to` set to the identity that it has not
// acknowledged, or a task meant for it that nobody has claimed. Each item
// says how far it is trusted:
//
//   owner/peer  the user at the hub's computer posted it, or an identity
//               trusted as owner or peer posted it after proving who it is
//               (checked now, not when it was posted)
//   none        everything else: remote or unproven work, and work local
//               agents posted. It runs read-only, and only for agents that
//               take remote work.

import { redact } from '../redact.ts';
import { EXCHANGE_LIMITS, Exchange, type ExchangeMessage } from './exchange.ts';
import { directsWork, mayUse, USER_NAME, type Trust } from './identities.ts';
import { TaskBoard, type ExchangeTask } from './tasks.ts';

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
 * How far a piece of work is trusted: the user at this computer is the owner;
 * a remote sender counts only with proof and a trust of peer or owner now.
 */
export function trustOfWork(
  item: { from: string; remote: boolean; verified: boolean },
  trust: Map<string, Trust>,
): Trust | undefined {
  if (!item.remote) return same(item.from, USER_NAME) ? 'owner' : undefined;
  if (!item.verified) return undefined;
  const level = trust.get(item.from.toLowerCase());
  return directsWork(level) ? level : undefined;
}

/** The work addressed to an identity in the channels it may use (optionally only some). */
export async function workFor(
  exchange: Exchange,
  identity: { name: string; channels: string[] },
  trust: Map<string, Trust>,
  only?: string[],
): Promise<WorkItem[]> {
  const board = new TaskBoard(exchange);
  const wanted = only?.map((c) => c.trim().toLowerCase());
  const channels = (await exchange.channels())
    .map((c) => c.channel)
    .filter((c) => mayUse(identity, c) && (!wanted || wanted.includes(c)));
  const items: WorkItem[] = [];
  for (const channel of channels) {
    for (const m of await allMessages(exchange, channel)) {
      if (!same(m.to, identity.name) || same(m.from, identity.name)) continue;
      if (m.ackedBy?.some((by) => same(by, identity.name))) continue;
      const base = { from: m.from, remote: Boolean(m.remote), verified: Boolean(m.verified) };
      const level = trustOfWork(base, trust);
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
    for (const t of await board.list(channel, { state: 'submitted', to: identity.name })) {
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
  job: { identity: string; agent: string; channel: string; kind: 'message' | 'task'; id: number; from: string },
  exitCode: number,
  printed: string,
  address: boolean,
): Promise<WorkOutcome> {
  const board = new TaskBoard(exchange);
  const output = redact(printed.trim()).text;
  const failed = exitCode !== 0;
  const name =
    job.kind === 'task'
      ? `task-${job.id}-result.md`
      : `reply-${job.id}-${job.identity.toLowerCase().replace(/[^a-z0-9]+/g, '-')}.md`;
  // Long answers and task results go into a file; the message or note points at it.
  const needsFile = job.kind === 'task' ? Boolean(output) : output.length > EXCHANGE_LIMITS.messageChars - 500;
  const file = needsFile
    ? (await exchange.put(job.channel, name, new TextEncoder().encode(`${output}\n`))).name
    : undefined;
  const head = output.length > 500 ? `${output.slice(0, 500)}...` : output;
  if (job.kind === 'task') {
    const note = failed
      ? `${job.agent} stopped with exit code ${exitCode}. ${head}`.trim()
      : head || 'Done (no output).';
    await board.update(job.channel, { name: job.identity }, job.id, {
      state: failed ? 'failed' : 'completed',
      note: note.slice(0, 3900),
      ...(file ? { files: [file] } : {}),
    });
    return { exitCode, posted: failed ? 'task failed' : 'task completed', ...(file ? { file } : {}) };
  }
  const text = failed
    ? `${job.identity} could not answer (${job.agent} exit code ${exitCode}).${head ? `\n\n${head}` : ''}`
    : file
      ? `Reply in ${file}.\n\n${head}`
      : output || '(no output)';
  const posted = await exchange.post(job.channel, job.identity, text, {
    replyTo: job.id,
    ...(address ? { to: job.from } : {}),
  });
  await exchange.ack(job.channel, job.id, job.identity);
  return { exitCode, posted: `message ${posted.id}`, ...(file ? { file } : {}) };
}

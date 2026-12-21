// Work tools for runners on other computers (`agent-handoff runner --hub`):
// offered over the live link only to callers that proved an identity (its key,
// or a bound connector), and only for that identity's own work.
//
//   list_my_work    messages addressed to the identity that it has not taken,
//                   and tasks meant for it that nobody has claimed, each with
//                   how far it is trusted (core/exchange/work.ts)
//   claim_work      takes one: a message is acknowledged, a task claimed; only
//                   the first taker wins
//   post_result     what the agent printed: a reply, or the task's result
//   wait_for_work   waits up to 50 seconds for new work, then lists it
//
// The hub never learns how or where the worker runs the agent: that stays in
// the worker's own runner.json. The worker decides read-only or write from
// each item's trust; the hub only says how far the work is trusted.

import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';
import type { Environment } from '../core/env.ts';
import { checkChannel, Exchange, ExchangeError } from '../core/exchange/exchange.ts';
import { Identities, mayUse } from '../core/exchange/identities.ts';
import { TaskBoard } from '../core/exchange/tasks.ts';
import { sharedWatcher } from '../core/exchange/watch.ts';
import { reportWork, workFor, type WorkItem } from '../core/exchange/work.ts';

/** The longest wait_for_work holds a request (the server's idle limit is 60 s). */
export const MAX_WAIT_SECONDS = 50;

const text = (value: unknown, isError = false) => ({
  content: [{ type: 'text' as const, text: typeof value === 'string' ? value : JSON.stringify(value, null, 2) }],
  ...(isError ? { isError: true } : {}),
});

async function guard(run: () => Promise<ReturnType<typeof text>>) {
  try {
    return await run();
  } catch (error) {
    return text(error instanceof ExchangeError ? error.message : 'The exchange could not do that.', true);
  }
}

/** What list_my_work sends: the item without the whole message or task object, plus the task text. */
const shown = (item: WorkItem) => ({
  channel: item.channel,
  kind: item.kind,
  id: item.id,
  from: item.from,
  remote: item.remote,
  verified: item.verified,
  ...(item.trust ? { trust: item.trust } : {}),
  summary: item.summary,
  ...(item.message ? { text: item.message.text } : {}),
  ...(item.task?.text ? { text: item.task.text } : {}),
});

export interface WorkList {
  identity: string;
  items: ReturnType<typeof shown>[];
}

export function registerWorkTools(
  server: McpServer,
  env: Environment,
  exchange: Exchange,
  caller: { identity: string; channels: string[] },
): void {
  const identities = new Identities(env);
  const board = new TaskBoard(exchange);
  const me = caller.identity;
  const list = async (channel?: string): Promise<WorkList> => {
    const trust = await identities.trustByName();
    const items = await workFor(
      exchange,
      { name: me, channels: caller.channels },
      trust,
      channel ? [channel] : undefined,
    );
    return { identity: me, items: items.map(shown) };
  };
  const allowed = (name: string) => {
    const channel = checkChannel(name);
    if (!mayUse(caller, channel)) throw new ExchangeError(`No access to channel ${name}.`);
    return channel;
  };
  const kind = z.enum(['message', 'task']).describe('message or task, as list_my_work gives it');
  const id = z.number().int().positive().describe('Message or task id, as list_my_work gives it');

  server.registerTool(
    'list_my_work',
    {
      title: 'List my work',
      description: `Work for ${me}: messages addressed to it that it has not taken, and tasks meant for it that nobody has claimed. Each item says how far it is trusted (trust: owner or peer, or none).`,
      inputSchema: { channel: z.string().optional().describe('Only this channel') },
      annotations: { readOnlyHint: true },
    },
    ({ channel }) => guard(async () => text(await list(channel === undefined ? undefined : allowed(channel)))),
  );

  server.registerTool(
    'claim_work',
    {
      title: 'Claim work',
      description: `Takes one piece of ${me}'s work before starting it: acknowledges a message, or claims a task (it becomes working). claimed is false when it was taken already; then leave it.`,
      inputSchema: { channel: z.string(), kind, id },
      annotations: { readOnlyHint: false, destructiveHint: false },
    },
    ({ channel, kind: what, id: which }) =>
      guard(async () => {
        const name = allowed(channel);
        const item = (await list(name)).items.find((i) => i.kind === what && i.id === which);
        if (!item) return text({ claimed: false, why: `${what} ${which} is not waiting for ${me}.` });
        if (what === 'message') return text({ claimed: await exchange.claim(name, which, me) });
        try {
          await board.claim(name, { name: me, remote: true, verified: true }, which, 'started by a runner');
          return text({ claimed: true });
        } catch (error) {
          return text({ claimed: false, why: (error as Error).message });
        }
      }),
  );

  server.registerTool(
    'post_result',
    {
      title: 'Post a result',
      description: `What ${me}'s agent printed for work it claimed: posted as the reply to the message, or saved as the task's result (completed, or failed when exitCode is not 0). Long output goes into a file.`,
      inputSchema: {
        channel: z.string(),
        kind,
        id,
        output: z.string().max(200_000).describe('What the agent printed'),
        exitCode: z.number().int().default(0).describe('The agent exit code; not 0 marks the work failed'),
        agent: z.string().max(40).default('agent').describe('Which agent ran it, e.g. codex'),
      },
      annotations: { readOnlyHint: false, destructiveHint: false },
    },
    ({ channel, kind: what, id: which, output, exitCode, agent }) =>
      guard(async () => {
        const name = allowed(channel);
        let from: string;
        if (what === 'task') {
          const task = await board.get(name, which);
          if (task.state !== 'working' || task.owner?.toLowerCase() !== me.toLowerCase()) {
            throw new ExchangeError(`Task ${which} is not being worked on by ${me}; claim it first.`);
          }
          from = task.from;
        } else {
          const message = (await exchange.read(name, which - 1, 1))[0];
          if (!message || message.id !== which || message.to?.toLowerCase() !== me.toLowerCase()) {
            throw new ExchangeError(`Message ${which} is not addressed to ${me}.`);
          }
          from = message.from;
        }
        // No `to` on replies to another runner-woken agent, so two agents never answer each other forever.
        const runnable = (await identities.runnable()).map((i) => i.name.toLowerCase());
        const address = !runnable.includes(from.toLowerCase());
        const outcome = await reportWork(
          exchange,
          { identity: me, agent, channel: name, kind: what, id: which, from },
          exitCode,
          output,
          address,
        );
        return text(outcome);
      }),
  );

  server.registerTool(
    'wait_for_work',
    {
      title: 'Wait for work',
      description: `Lists ${me}'s work, waiting first (up to ${MAX_WAIT_SECONDS} seconds) when there is none, until something arrives in its channels.`,
      inputSchema: {
        seconds: z
          .number()
          .int()
          .min(1)
          .max(MAX_WAIT_SECONDS)
          .default(MAX_WAIT_SECONDS)
          .describe('How long to wait at most'),
      },
      annotations: { readOnlyHint: true },
    },
    ({ seconds }, extra) =>
      guard(async () => {
        const now = await list();
        if (now.items.length) return text(now);
        await new Promise<void>((resolve) => {
          const done = () => {
            clearTimeout(timer);
            stop();
            extra.signal.removeEventListener('abort', done);
            resolve();
          };
          const timer = setTimeout(done, seconds * 1000);
          const stop = sharedWatcher(env).subscribe((event) => {
            if (event.type === 'room' && mayUse(caller, event.channel) && !event.changed.every((c) => c === 'files'))
              done();
            // Work in a channel that did not exist yet arrives as a new room.
            if (event.type === 'rooms' && event.added.some((c) => mayUse(caller, c))) done();
            if (event.type === 'identities') done();
          });
          extra.signal.addEventListener('abort', done);
        });
        return text(await list());
      }),
  );
}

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
//   use_work_tool   what the agent does with agent-handoff's tools while it works
//                   (cli/commands/work-session.ts); without a tool, which it has
//   heartbeat_work  while the agent runs: still alive, and what it is doing
//                   (core/exchange/pulse.ts); claim_work starts the run on the
//                   board and post_result ends it
//
// The hub never learns how or where the worker runs the agent: that stays in
// the worker's own runner.json. The worker decides read-only or write from
// each item's trust; the hub only says how far the work is trusted.
//
// Model routing (core/team/route.ts) is the hub's: team configurations and the
// hub policy live here. A worker that names its agent (claude, codex, gemini)
// gets each item's route: the model to start, its fallbacks, or why the item is
// refused. post_result reports which alias ran, and the hub logs it.
//
// Budgets (core/team/usage.ts) are the hub's too: work over a budget is refused
// in its route and at claim_work, and post_result records the usage the worker
// reports (marked source: worker).

import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';
import type { Environment } from '../core/env.ts';
import { checkChannel, Exchange, ExchangeError } from '../core/exchange/exchange.ts';
import { Identities, mayUse, RUN_AGENTS, type RunAgent } from '../core/exchange/identities.ts';
import { TaskBoard } from '../core/exchange/tasks.ts';
import { PulseStore } from '../core/exchange/pulse.ts';
import { sharedWatcher } from '../core/exchange/watch.ts';
import { reportWork, returnWork, workFor, type WorkItem } from '../core/exchange/work.ts';
import { taskContext } from '../core/exchange/work-context.ts';
import { loadTeams, memberOf, type LoadedTeam } from '../core/team/brief.ts';
import { offeredTo, retryFor, teamIn } from '../core/team/tasks.ts';
import { budgetChecker, recordUsage, usageEntry, type RunUsage } from '../core/team/usage.ts';
import type { HubPolicy } from '../core/team/schema.ts';
import { budgetRefusal } from '../cli/commands/runner.ts';
import { recoverLost } from '../core/team/recover.ts';
import { askCoordinators } from '../core/team/decisions.ts';
import { WorkSession } from '../cli/commands/work-session.ts';
import { logRouting, routeWork, tierOf, type RouteDecision } from '../core/team/route.ts';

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
  ...(item.task?.tier ? { tier: item.task.tier } : {}),
  ...(item.task?.criteria ? { criteria: item.task.criteria } : {}),
  ...(item.task?.reviewer ? { reviewer: item.task.reviewer } : {}),
  ...(item.task?.reviewOf !== undefined ? { reviewOf: item.task.reviewOf } : {}),
});

export interface WorkList {
  identity: string;
  items: Array<ReturnType<typeof shown> & { route?: RouteDecision }>;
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
  const list = async (channel?: string, agent?: RunAgent): Promise<WorkList> => {
    const trust = await identities.trustByName();
    // An invalid hub policy refuses tiered work rather than guessing a model.
    const teams = await loadTeams(env).catch((error: Error) => error);
    await recoverLost(exchange, teams instanceof Error ? [] : teams.teams).catch(() => {});
    if (!(teams instanceof Error)) await askCoordinators(env, exchange, teams.teams).catch(() => {});
    const items = await workFor(
      exchange,
      { name: me, channels: caller.channels },
      trust,
      channel ? [channel] : undefined,
      teams instanceof Error ? undefined : (c, task) => offeredTo(teams.teams, c, me, task),
    );
    if (!agent) return { identity: me, items: items.map(shown) };
    const teamList = teams instanceof Error ? [] : teams.teams;
    const budget = budgetChecker(exchange, teamList);
    return {
      identity: me,
      items: await Promise.all(
        items.map(async (item) => {
          const tier = item.task?.tier;
          let route: RouteDecision =
            teams instanceof Error
              ? tier && item.task?.reviewOf === undefined
                ? { refused: teams.message }
                : { route: { fallbacks: [] } }
              : routeWork(teams, { identity: me, agent, channel: item.channel, ...tierOf(item.task) });
          if ('route' in route) {
            const over = await budgetRefusal(exchange, teamList, budget, {
              identity: me,
              channel: item.channel,
              kind: item.kind,
              id: item.id,
              ...(item.task ? { task: item.task } : {}),
            });
            if (over) route = { refused: over };
          }
          return { ...shown(item), route };
        }),
      ),
    };
  };
  const agentArg = z
    .enum(RUN_AGENTS)
    .optional()
    .describe('The CLI agent the worker runs (claude, codex, gemini); each item then says which model to start');
  const allowed = (name: string) => {
    const channel = checkChannel(name);
    if (!mayUse(caller, channel)) throw new ExchangeError(`No access to channel ${name}.`);
    return channel;
  };
  /**
   * Logs a worker's run in the channel's routing log. The tier and model come from the
   * hub's own records (the task, the policy); only the alias the worker ended on, and
   * how many it tried, come from the worker, and an alias outside the route's chain is
   * not logged as a model.
   */
  const logRemoteRun = async (run: {
    channel: string;
    kind: 'message' | 'task';
    id: number;
    agent: string;
    exitCode: number;
    alias?: string;
    attempts?: number;
    usage?: RunUsage & { durationMs?: number };
    teams?: { policy: HubPolicy; teams: LoadedTeam[] };
  }) => {
    if (!(RUN_AGENTS as readonly string[]).includes(run.agent)) return;
    const agent = run.agent as RunAgent;
    const ranTask = run.kind === 'task' ? await board.get(run.channel, run.id) : undefined;
    const teams = run.teams;
    const decided = teams
      ? routeWork(teams, { identity: me, agent, channel: run.channel, ...tierOf(ranTask) })
      : undefined;
    const route = decided && 'route' in decided ? decided.route : undefined;
    const tier = route?.tier ?? ranTask?.tier;
    const chain = route?.choice ? [route.choice, ...route.fallbacks] : [];
    const used = chain.find((c) => c.alias === run.alias);
    await logRouting(exchange, run.channel, {
      kind: run.kind,
      id: run.id,
      identity: me,
      agent,
      ...(route?.project ? { project: route.project } : {}),
      ...(route?.member ? { member: route.member } : {}),
      ...(tier ? { tier } : {}),
      ...(used ? { alias: used.alias, model: used.model } : {}),
      ...(used && route?.choice && used.alias !== route.choice.alias ? { fellBackFrom: route.choice.alias } : {}),
      attempts: run.attempts ?? 1,
      exitCode: run.exitCode,
      outcome: run.exitCode === 0 ? 'done' : 'failed',
    });
    // The worker's usage, recorded as reported; the model comes from the hub's own route.
    const team = teams ? teamIn(teams.teams, run.channel) : undefined;
    const member = team ? memberOf(team.effective, me) : undefined;
    const { durationMs, ...reported } = run.usage ?? {};
    await recordUsage(
      exchange,
      run.channel,
      usageEntry(
        {
          kind: run.kind,
          id: run.id,
          identity: me,
          agent,
          ...((route?.project ?? team) ? { project: route?.project ?? team!.applied.project } : {}),
          ...((route?.member ?? member) ? { member: route?.member ?? member! } : {}),
          ...(tier ? { tier } : {}),
          ...(used ? { alias: used.alias, model: used.model } : {}),
          durationMs: durationMs ?? 0,
          source: 'worker',
        },
        run.usage ? reported : undefined,
        teams?.policy,
      ),
    );
  };
  const pulse = new PulseStore(exchange);
  /** The caller's runner looked for work: it checks in in every channel it may use. */
  const checkIn = async () => {
    for (const c of await exchange.channels()) {
      if (mayUse(caller, c.channel)) await pulse.seen(c.channel, me).catch(() => {});
    }
  };
  const kind = z.enum(['message', 'task']).describe('message or task, as list_my_work gives it');
  const id = z.number().int().positive().describe('Message or task id, as list_my_work gives it');

  server.registerTool(
    'list_my_work',
    {
      title: 'List my work',
      description: `Work for ${me}: messages addressed to it that it has not taken, and tasks meant for it that nobody has claimed. Each item says how far it is trusted (trust: owner or peer, or none).`,
      inputSchema: { channel: z.string().optional().describe('Only this channel'), agent: agentArg },
      annotations: { readOnlyHint: true },
    },
    ({ channel, agent }) =>
      guard(async () => {
        await checkIn();
        return text(await list(channel === undefined ? undefined : allowed(channel), agent));
      }),
  );

  server.registerTool(
    'claim_work',
    {
      title: 'Claim work',
      description: `Takes one piece of ${me}'s work before starting it: acknowledges a message, or claims a task (it becomes working). claimed is false when it was taken already; then leave it. context holds what the agent needs to read: the files to review, or the notes on an earlier attempt, the results of the tasks it builds on, and comments.`,
      inputSchema: {
        channel: z.string(),
        kind,
        id,
        agent: z.string().max(40).optional().describe('Which agent runs it, e.g. codex'),
      },
      annotations: { readOnlyHint: false, destructiveHint: false },
    },
    ({ channel, kind: what, id: which, agent }) =>
      guard(async () => {
        const name = allowed(channel);
        const item = (await list(name)).items.find((i) => i.kind === what && i.id === which);
        if (!item) return text({ claimed: false, why: `${what} ${which} is not waiting for ${me}.` });
        // Budgets are checked again at the claim: the list may be old.
        const teamList = (await loadTeams(env).catch(() => undefined))?.teams ?? [];
        const task = what === 'task' ? await board.get(name, which) : undefined;
        const over = await budgetRefusal(exchange, teamList, budgetChecker(exchange, teamList), {
          identity: me,
          channel: name,
          kind: what,
          id: which,
          ...(task ? { task } : {}),
        });
        if (over) return text({ claimed: false, why: over });
        const started = () =>
          pulse.start(name, { identity: me, agent: agent ?? 'agent', kind: what, id: which }).catch(() => {});
        if (what === 'message') {
          const claimed = await exchange.claim(name, which, me);
          if (claimed) await started();
          return text({ claimed });
        }
        try {
          await board.claim(name, { name: me, remote: true, verified: true }, which, 'started by a runner');
          await started();
          // The runner is on another computer: it gets what the agent needs to read with the claim.
          const context = await taskContext(env, exchange, name, task).catch(() => undefined);
          return text({ claimed: true, ...(context ? { context } : {}) });
        } catch (error) {
          return text({ claimed: false, why: (error as Error).message });
        }
      }),
  );

  server.registerTool(
    'heartbeat_work',
    {
      title: 'Heartbeat',
      description: `While ${me}'s agent runs on claimed work: still alive (send every 30 seconds), with short lines on what it is doing. The board shows a run without heartbeats as stuck.`,
      inputSchema: {
        channel: z.string(),
        kind,
        id,
        activity: z
          .array(z.string().max(500))
          .max(50)
          .optional()
          .describe('What it did since the last beat, one short line each'),
      },
      annotations: { readOnlyHint: false, destructiveHint: false },
    },
    ({ channel, kind: what, id: which, activity }) =>
      guard(async () => {
        const name = allowed(channel);
        const run = (await pulse.read(name)).runs[`${what} ${which}`];
        if (!run || run.ended || run.identity.toLowerCase() !== me.toLowerCase()) {
          throw new ExchangeError(`${me} is not running ${what} ${which}; claim it first.`);
        }
        await pulse.beat(name, what, which, activity ?? []);
        return text({ ok: true });
      }),
  );

  server.registerTool(
    'use_work_tool',
    {
      title: 'Use a work tool',
      description: `For runners: passes on what ${me}'s agent does with agent-handoff's tools while it works on claimed work. Without tool it lists the tools this work gives.`,
      inputSchema: {
        channel: z.string(),
        kind,
        id,
        write: z.boolean().default(false).describe('The agent may change files where it runs'),
        tool: z.string().max(40).optional(),
        args: z.record(z.string(), z.unknown()).optional(),
      },
      annotations: { readOnlyHint: false, destructiveHint: false },
    },
    ({ channel, kind: what, id: which, write, tool, args }) =>
      guard(async () => {
        const session = new WorkSession(env, {
          identity: me,
          channel: allowed(channel),
          kind: what,
          id: which,
          write,
          remote: true,
        });
        return text(tool === undefined ? { tools: await session.tools() } : await session.call(tool, args));
      }),
  );

  server.registerTool(
    'release_work',
    {
      title: 'Give work back',
      description: `For runners: ${me}'s agent was stopped on purpose, so the work it had claimed waits for ${me} again. It does not count as an attempt.`,
      inputSchema: { channel: z.string(), kind, id },
      annotations: { readOnlyHint: false, destructiveHint: false },
    },
    ({ channel, kind: what, id: which }) =>
      guard(async () => {
        const name = allowed(channel);
        const run = (await pulse.read(name)).runs[`${what} ${which}`];
        if (!run || run.ended || run.identity.toLowerCase() !== me.toLowerCase()) {
          throw new ExchangeError(`${me} is not running ${what} ${which}.`);
        }
        await pulse.end(name, what, which, -1);
        return text(await returnWork(exchange, { identity: me, channel: name, kind: what, id: which }));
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
        alias: z.string().max(80).optional().describe("The model alias that ran, from the item's route"),
        usage: z
          .object({
            input: z.number().int().nonnegative().optional(),
            output: z.number().int().nonnegative().optional(),
            cacheRead: z.number().int().nonnegative().optional(),
            cacheWrite: z.number().int().nonnegative().optional(),
            cost: z.number().nonnegative().optional().describe('US dollars, as the CLI reported it'),
            durationMs: z.number().int().nonnegative().optional(),
          })
          .optional()
          .describe('Tokens and cost the CLI reported for the run, and how long it took'),
        attempts: z.number().int().min(1).max(10).optional().describe('How many models were tried, fallbacks included'),
      },
      annotations: { readOnlyHint: false, destructiveHint: false },
    },
    ({ channel, kind: what, id: which, output, exitCode, agent, alias, attempts, usage }) =>
      guard(async () => {
        const name = allowed(channel);
        let from: string;
        if (what === 'task') {
          await board.resume(name, which, me);
          const task = await board.get(name, which);
          if (
            (task.state !== 'working' && task.state !== 'input-required') ||
            task.owner?.toLowerCase() !== me.toLowerCase()
          ) {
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
        await pulse.end(name, what, which, exitCode).catch(() => {});
        const teams = await loadTeams(env).catch(() => undefined);
        // Logged first: a failed attempt may move the task to another tier.
        await logRemoteRun({
          channel: name,
          kind: what,
          id: which,
          agent,
          exitCode,
          alias,
          attempts,
          usage,
          teams,
        }).catch(() => {});
        const outcome = await reportWork(
          exchange,
          { identity: me, agent, channel: name, kind: what, id: which, from, remote: true },
          exitCode,
          output,
          address,
          (task, after) => retryFor(teams?.teams ?? [], name, task, after),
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
        agent: agentArg,
      },
      annotations: { readOnlyHint: true },
    },
    ({ seconds, agent }, extra) =>
      guard(async () => {
        await checkIn();
        const now = await list(undefined, agent);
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
            if (
              event.type === 'room' &&
              mayUse(caller, event.channel) &&
              !event.changed.every((c) => c === 'files' || c === 'pulse')
            )
              done();
            // Work in a channel that did not exist yet arrives as a new room.
            if (event.type === 'rooms' && event.added.some((c) => mayUse(caller, c))) done();
            if (event.type === 'identities') done();
          });
          extra.signal.addEventListener('abort', done);
        });
        return text(await list(undefined, agent));
      }),
  );
}

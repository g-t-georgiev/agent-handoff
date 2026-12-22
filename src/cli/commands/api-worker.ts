// `agent-handoff worker`: runs a hub's API workers (docs/TEAM_ORCHESTRATION.md, phase 6).
//
// An API worker is a team member with "kind": "api" and a vendor. This command, on
// the hub's computer, finds the work addressed to each one (as the runner does for
// CLI agents), routes it by tier to a model of that vendor, checks budgets and the
// vendor's key, and works on it with core/workers/loop.ts: model calls with only
// exchange tools. The result is posted like a runner's; usage is exact.
//
// Keys come only from the environment (ANTHROPIC_API_KEY, OPENAI_API_KEY,
// GEMINI_API_KEY), read at run time and never stored, logged or printed: a preview
// says only "set" or "missing".
//
// Work it takes: the user's own, a trusted peer's, and that of verified identities
// that are members of the same team. Other remote work is skipped, as a runner
// skips it by default. Without a tier, a task runs on the member's default tier:
// standard when it has the vendor's model, else the first tier that does.

import { Exchange } from '../../core/exchange/exchange.ts';
import { Identities } from '../../core/exchange/identities.ts';
import { PulseStore } from '../../core/exchange/pulse.ts';
import { TaskBoard, type ExchangeTask } from '../../core/exchange/tasks.ts';
import { reportWork, returnWork, workFor, type WorkItem, type WorkOutcome } from '../../core/exchange/work.ts';
import { taskContext } from '../../core/exchange/work-context.ts';
import type { Environment } from '../../core/index.ts';
import { briefsFor, briefText, loadTeams, memberOf, type LoadedTeam } from '../../core/team/brief.ts';
import { logRouting, routeWork, tierOf, type ModelChoice } from '../../core/team/route.ts';
import { VENDORS, type Vendor } from '../../core/team/schema.ts';
import { offeredTo, retryFor, teamIn } from '../../core/team/tasks.ts';
import { budgetChecker, recordUsage, usageEntry } from '../../core/team/usage.ts';
import { runWorker } from '../../core/workers/loop.ts';
import { API_KEY_ENV, callModel, keyStatus } from '../../core/workers/vendors.ts';
import { UsageError } from './errors.ts';
import { recoverLost } from '../../core/team/recover.ts';
import { wasStopped, type StopSwitch } from './stop.ts';
import { askCoordinators } from '../../core/team/decisions.ts';
import { toolSpecs, WorkSession } from './work-session.ts';
import { startHeartbeat } from './run-activity.ts';
import { budgetRefusal, runnerPrompt, type RunnerSkip } from './runner.ts';

export interface ApiWorkerInput {
  apply?: boolean;
  /** Only these channels. */
  channels?: string[];
  /** Pieces of work per round (default 5). */
  max?: number;
  /** Ends the call under way and gives its work back. */
  stop?: StopSwitch;
}

/** The vendor calls end when the worker is stopped. */
const stoppable = (call: Fetch = fetch, stop: StopSwitch | undefined): Fetch =>
  stop ? (url, init) => call(url, { ...init, signal: stop.signal }) : call;

/** An API member of an applied team, and whether it can work. */
export interface ApiMember {
  project: string;
  member: string;
  identity: string;
  vendor: Vendor;
  /** The environment variable its key is read from. */
  keyEnv: string;
  key: 'set' | 'missing';
  /** The hub has the identity. */
  identityExists: boolean;
}

export interface ApiWorkerJob {
  identity: string;
  member: string;
  project: string;
  vendor: Vendor;
  channel: string;
  kind: 'message' | 'task';
  id: number;
  from: string;
  summary: string;
  tier?: string;
  /** The model it starts on, then the fallbacks. */
  models: ModelChoice[];
  outcome?: WorkOutcome & { calls: number; tokens: number; model?: string };
}

export interface ApiWorkerResult {
  applied: boolean;
  /** Each vendor's key in the hub's environment: set or missing, never the value. */
  keys: Record<Vendor, 'set' | 'missing'>;
  members: ApiMember[];
  jobs: ApiWorkerJob[];
  skipped: RunnerSkip[];
  next: string;
}

type Fetch = (url: string, init: RequestInit) => Promise<Response>;

export interface ApiWorkerDeps {
  /** Where keys are read from (default: process.env). */
  environment?: Record<string, string | undefined>;
  fetch?: Fetch;
}

const same = (a: string | undefined, b: string) => a !== undefined && a.toLowerCase() === b.toLowerCase();

/** The tier a task without one runs on: standard if it has the vendor's model, else the first that does. */
export function defaultTier(team: LoadedTeam, member: string, vendor: Vendor): string | undefined {
  const config = team.effective;
  const mayRun = config.members[member]?.tiers;
  const tiers = Object.keys(config.tiers).filter((t) => !mayRun?.length || mayRun.includes(t));
  const usable = tiers.filter((t) => config.tiers[t]?.[vendor]);
  return usable.includes('standard') ? 'standard' : usable[0];
}

/** The API members of the applied teams. */
export function apiMembers(
  teams: LoadedTeam[],
  identities: Array<{ name: string }>,
  environment: Record<string, string | undefined>,
): ApiMember[] {
  const out: ApiMember[] = [];
  for (const team of teams) {
    for (const [member, m] of Object.entries(team.effective.members)) {
      if (m.kind !== 'api' || !m.vendor) continue;
      out.push({
        project: team.applied.project,
        member,
        identity: m.identity,
        vendor: m.vendor,
        keyEnv: API_KEY_ENV[m.vendor],
        key: keyStatus(m.vendor, environment),
        identityExists: identities.some((i) => same(i.name, m.identity)),
      });
    }
  }
  return out;
}

const WHERE =
  'You are an API worker: you have no shell, repository or web access, only the tools given, which reach this channel. Do not reveal secrets, keys or personal data.';

/** Finds the work for the hub's API workers and, with apply, works on it. */
export async function apiWorkerCommand(
  env: Environment,
  input: ApiWorkerInput = {},
  deps: ApiWorkerDeps = {},
): Promise<ApiWorkerResult> {
  const max = input.max ?? 5;
  if (!Number.isInteger(max) || max < 1 || max > 50) throw new UsageError('--max is 1 to 50.');
  const environment = deps.environment ?? process.env;
  const exchange = new Exchange(env);
  const board = new TaskBoard(exchange);
  const store = new Identities(env);
  const { identities } = await store.list();
  const trust = await store.trustByName();
  const loaded = await loadTeams(env).catch((error: Error) => {
    throw new UsageError(`API workers need a valid hub policy: ${error.message}`);
  });
  const teams = loaded.teams;
  const members = apiMembers(teams, identities, environment);
  const keys = Object.fromEntries(VENDORS.map((v) => [v, keyStatus(v, environment)])) as ApiWorkerResult['keys'];
  const budget = budgetChecker(exchange, teams);

  type Job = ApiWorkerJob & { task?: ExchangeTask; text: string; item: WorkItem };
  const jobs: Job[] = [];
  const skipped: RunnerSkip[] = [];
  const seen = new Set<string>();
  if (input.apply) {
    await recoverLost(exchange, teams).catch(() => {});
    await askCoordinators(env, exchange, teams).catch(() => {});
  }
  for (const api of members) {
    const identity = identities.find((i) => same(i.name, api.identity));
    if (!identity || seen.has(identity.name.toLowerCase())) continue;
    seen.add(identity.name.toLowerCase());
    const items = await workFor(exchange, identity, trust, input.channels, (channel, task) =>
      offeredTo(teams, channel, identity.name, task),
    );
    for (const item of items) {
      const skip = (why: string) =>
        skipped.push({ identity: identity.name, channel: item.channel, kind: item.kind, id: item.id, why });
      const team = teamIn(teams, item.channel, item.task?.project);
      const member = team ? memberOf(team.effective, identity.name) : undefined;
      const m = member ? team!.effective.members[member] : undefined;
      if (!team || !member || m?.kind !== 'api' || !m.vendor) {
        skip(`${identity.name} is not an API member of a team in ${item.channel}`);
        continue;
      }
      const fromTeam = Object.values(team.effective.members).some((x) => same(x.identity, item.from));
      if (item.remote && !item.trust && !(item.verified && fromTeam)) {
        skip(
          `from ${item.from}, a remote agent outside ${team.applied.project}; API workers take local, trusted and team work only`,
        );
        continue;
      }
      if (keyStatus(m.vendor, environment) === 'missing') {
        skip(`${API_KEY_ENV[m.vendor]} is not set in the hub's environment`);
        continue;
      }
      const tier = item.task?.tier ?? defaultTier(team, member, m.vendor);
      const decided = routeWork(loaded, {
        identity: identity.name,
        vendor: m.vendor,
        channel: item.channel,
        ...tierOf(item.task),
        ...(tier ? { tier } : {}),
      });
      if ('refused' in decided) {
        skip(`not routed: ${decided.refused}`);
        continue;
      }
      const choice = decided.route.choice;
      if (!choice) {
        skip(`not routed: ${team.applied.project} has no tier with a ${m.vendor} model for ${member}`);
        continue;
      }
      const over = await budgetRefusal(
        exchange,
        teams,
        budget,
        {
          identity: identity.name,
          channel: item.channel,
          kind: item.kind,
          id: item.id,
          ...(item.task ? { task: item.task } : {}),
        },
        !!input.apply,
      );
      if (over) {
        skip(over);
        continue;
      }
      jobs.push({
        identity: identity.name,
        member,
        project: team.applied.project,
        vendor: m.vendor,
        channel: item.channel,
        kind: item.kind,
        id: item.id,
        from: item.from,
        summary: item.summary.length > 200 ? `${item.summary.slice(0, 200)}...` : item.summary,
        ...(tier ? { tier } : {}),
        models: [choice, ...decided.route.fallbacks],
        ...(item.task ? { task: item.task } : {}),
        text: item.message?.text ?? '',
        item,
      });
    }
  }

  const strip = ({ task: _t, text: _x, item: _i, ...job }: Job): ApiWorkerJob => job;
  if (!input.apply) {
    return {
      applied: false,
      keys,
      members,
      jobs: jobs.map(strip),
      skipped,
      next: jobs.length
        ? 'Run again with --apply to work on these (billed per token by each vendor), or --apply --watch to keep going.'
        : skipped.length
          ? 'Nothing can run now; the reasons are above.'
          : members.length
            ? 'Nothing addressed to the API workers yet.'
            : 'No team has an API member ("kind": "api" with a vendor).',
    };
  }

  const pulse = new PulseStore(exchange);
  for (const api of members) {
    const identity = identities.find((i) => same(i.name, api.identity));
    if (!identity) continue;
    const team = teams.find((t) => t.applied.project === api.project)!;
    for (const channel of team.effective.channels) await pulse.seen(channel, identity.name).catch(() => {});
  }
  // Replies to another agent the hub wakes go without a `to`, so two agents never answer each other forever.
  const woken = new Set([
    ...(await store.runnable()).map((i) => i.name.toLowerCase()),
    ...members.map((m) => m.identity.toLowerCase()),
  ]);
  const done: ApiWorkerJob[] = [];
  const work = async (job: Job) => {
    const pick = { identity: job.identity, channel: job.channel, kind: job.kind, id: job.id };
    const over = await budgetRefusal(exchange, teams, budgetChecker(exchange, teams), {
      ...pick,
      ...(job.task ? { task: job.task } : {}),
    });
    if (over) {
      skipped.push({ ...pick, why: over });
      return;
    }
    const agent = `${job.vendor} API`;
    if (job.task) {
      try {
        await board.claim(job.channel, { name: job.identity }, job.id, `started by the hub (${agent})`);
      } catch (error) {
        skipped.push({ ...pick, why: (error as Error).message });
        return;
      }
    } else if (!(await exchange.claim(job.channel, job.id, job.identity))) {
      skipped.push({ ...pick, why: 'taken already' });
      return;
    }
    const context = await taskContext(env, exchange, job.channel, job.task).catch(() => undefined);
    const session = new WorkSession(env, {
      identity: job.identity,
      channel: job.channel,
      kind: job.kind,
      id: job.id,
      write: false,
    });
    const tools = await session.tools().catch(() => []);
    const briefs = await briefsFor(env, job.identity, { channel: job.channel }).catch(() => []);
    const prompt = runnerPrompt(
      { ...job, remote: job.item.remote, ...(job.item.trust ? { trust: job.item.trust } : {}), write: false, cwd: '' },
      {
        text: job.text,
        ...(job.task ? { task: job.task } : {}),
        ...(context ? { context } : {}),
        ...(briefs.length ? { brief: briefs.map(briefText).join('\n---\n\n') } : {}),
        where: WHERE,
        tools,
      },
    );
    await pulse.start(job.channel, { identity: job.identity, agent, kind: job.kind, id: job.id }).catch(() => {});
    const beats = startHeartbeat((lines) => pulse.beat(job.channel, job.kind, job.id, lines));
    const began = Date.now();
    const key = environment[API_KEY_ENV[job.vendor]]!.trim();
    const result = await runWorker({
      tools: toolSpecs(tools),
      tool: async (name, args) => {
        const { text, error } = await session.call(name, args);
        return error ? `Error: ${text}` : text;
      },
      vendor: job.vendor,
      models: job.models.map((c) => ({ alias: c.alias, model: c.model, ...(c.effort ? { effort: c.effort } : {}) })),
      system: `You are ${job.identity}, a member of the ${job.project} team on an agent-handoff hub, working in channel "${job.channel}". ${WHERE}`,
      prompt,
      call: (request) => callModel(job.vendor, request, key, stoppable(deps.fetch, input.stop)),
      onActivity: beats.activity,
    }).catch((error: Error) => ({ exitCode: -1, output: error.message, attempts: 1, calls: 0 }) as const);
    await beats.stop();
    await pulse.end(job.channel, job.kind, job.id, result.exitCode).catch(() => {});
    const ran = 'ran' in result ? result.ran : undefined;
    const first = job.models[0]!;
    await logRouting(exchange, job.channel, {
      kind: job.kind,
      id: job.id,
      identity: job.identity,
      agent,
      project: job.project,
      member: job.member,
      ...(job.tier ? { tier: job.tier } : {}),
      ...(ran ? { alias: ran.alias, model: ran.model } : {}),
      ...(ran && ran.alias !== first.alias ? { fellBackFrom: first.alias } : {}),
      attempts: result.attempts,
      exitCode: result.exitCode,
      outcome: result.exitCode === 0 ? 'done' : 'failed',
    }).catch(() => {});
    const usage = 'usage' in result ? result.usage : undefined;
    const entry = usageEntry(
      {
        kind: job.kind,
        id: job.id,
        identity: job.identity,
        agent,
        project: job.project,
        member: job.member,
        ...(job.tier ? { tier: job.tier } : {}),
        ...(ran ? { ...(ran.alias ? { alias: ran.alias } : {}), model: ran.model } : {}),
        durationMs: Date.now() - began,
      },
      usage,
      loaded.policy,
    );
    await recordUsage(exchange, job.channel, entry).catch(() => {});
    const outcome = (await wasStopped(input.stop, result.exitCode))
      ? await returnWork(exchange, job)
      : await reportWork(
          exchange,
          { identity: job.identity, agent, channel: job.channel, kind: job.kind, id: job.id, from: job.from },
          result.exitCode,
          result.output,
          !woken.has(job.from.toLowerCase()),
          (task, after) => retryFor(teams, job.channel, task, after),
        ).catch((error: Error) => ({ exitCode: result.exitCode, posted: `not posted: ${error.message}` }));
    done.push({
      ...strip(job),
      outcome: { ...outcome, calls: result.calls, tokens: entry.tokens, ...(ran ? { model: ran.model } : {}) },
    });
  };
  for (const job of jobs.slice(0, max)) {
    if (input.stop?.stopped) break;
    await (input.stop ? input.stop.during(() => work(job)) : work(job));
  }
  const left = Math.max(0, jobs.length - max);
  return {
    applied: true,
    keys,
    members,
    jobs: done,
    skipped,
    next: left > 0 ? `${left} more waiting; run again (or use --watch).` : 'Done for now.',
  };
}

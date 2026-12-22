// Usage and budgets (docs/TEAM_ORCHESTRATION.md, phase 5).
//
//   <channel>/usage.jsonl   one line per run: who, which task, model, tokens, cost, duration
//
// Tokens come from the CLI where it reports them (Claude Code's result event),
// or from a remote worker's post_result (marked source: worker). A run whose CLI
// reports nothing is still recorded, with unknown: true, so duration and counts
// stay right; it adds no tokens.
//
// Tokens counted against budgets are input + output + cache writes. Cache reads
// are recorded but not counted: they are cheap and can run to millions in one
// session, which would make every budget meaningless.
//
// Budgets are the configuration's, as narrowed by hub policy (core/team/check.ts):
// the project's daily tokens, each member's daily tokens and the per-task tokens
// of the task's tier. A day is a UTC day. Before work is started or claimed the
// hub checks them; work over a line is skipped with the reason, and a run already
// started is not stopped (its timeout bounds it).
//
// Cost is the CLI's where reported; otherwise estimated from a model alias's
// price in hub policy, and marked estimated.

import fs from 'node:fs/promises';
import path from 'node:path';
import type { Exchange } from '../exchange/exchange.ts';
import { BOARD_ACTOR, type ExchangeTask } from '../exchange/tasks.ts';
import type { LoadedTeam } from './brief.ts';
import { memberOf } from './brief.ts';
import type { HubPolicy } from './schema.ts';
import { teamIn } from './tasks.ts';

/** What a CLI or worker reported for one run. */
export interface RunUsage {
  input?: number;
  output?: number;
  cacheRead?: number;
  cacheWrite?: number;
  /** In US dollars, as reported. */
  cost?: number;
}

export interface UsageEntry {
  time: string;
  kind: 'message' | 'task';
  id: number;
  identity: string;
  agent: string;
  project?: string;
  member?: string;
  tier?: string;
  alias?: string;
  model?: string;
  input?: number;
  output?: number;
  cacheRead?: number;
  cacheWrite?: number;
  /** Counted against budgets: input + output + cache writes. */
  tokens: number;
  /** In US dollars. */
  cost?: number;
  /** The cost comes from the price table in hub policy, not from the vendor. */
  estimated?: true;
  durationMs: number;
  /** Reported by a remote worker rather than read by the hub's own runner. */
  source?: 'worker';
  /** The CLI reported no usage. */
  unknown?: true;
}

const count = (v: unknown) => (typeof v === 'number' && Number.isFinite(v) && v >= 0 ? Math.round(v) : undefined);

/** Checks and normalizes usage a CLI or a worker reported. */
export function cleanUsage(raw: RunUsage | undefined): RunUsage | undefined {
  if (!raw) return undefined;
  const out: RunUsage = {};
  for (const k of ['input', 'output', 'cacheRead', 'cacheWrite'] as const) {
    const v = count(raw[k]);
    if (v !== undefined) out[k] = Math.min(v, 1_000_000_000);
  }
  if (typeof raw.cost === 'number' && Number.isFinite(raw.cost) && raw.cost >= 0)
    out.cost = Math.min(raw.cost, 100_000);
  return Object.keys(out).length ? out : undefined;
}

/** Tokens counted against budgets. */
export const countedTokens = (u: RunUsage | undefined) => (u?.input ?? 0) + (u?.output ?? 0) + (u?.cacheWrite ?? 0);

/** Adds the usage of several attempts (fallbacks) of one run. */
export function addUsage(a: RunUsage | undefined, b: RunUsage | undefined): RunUsage | undefined {
  if (!a) return b;
  if (!b) return a;
  const out: RunUsage = {};
  for (const k of ['input', 'output', 'cacheRead', 'cacheWrite', 'cost'] as const) {
    if (a[k] !== undefined || b[k] !== undefined) out[k] = (a[k] ?? 0) + (b[k] ?? 0);
  }
  return out;
}

/** The cost from the price table of hub policy, when the vendor reported none. */
export function estimateCost(
  policy: HubPolicy | undefined,
  alias: string | undefined,
  u: RunUsage,
): number | undefined {
  const price = alias ? policy?.models[alias]?.price : undefined;
  if (!price) return undefined;
  const m = 1_000_000;
  return (
    ((u.input ?? 0) * price.input +
      (u.output ?? 0) * price.output +
      (u.cacheRead ?? 0) * (price.cacheRead ?? price.input) +
      (u.cacheWrite ?? 0) * (price.cacheWrite ?? price.input)) /
    m
  );
}

/** Builds a usage line from what a run reported. */
export function usageEntry(
  run: Omit<
    UsageEntry,
    'time' | 'tokens' | 'input' | 'output' | 'cacheRead' | 'cacheWrite' | 'cost' | 'estimated' | 'unknown'
  >,
  reported: RunUsage | undefined,
  policy?: HubPolicy,
): UsageEntry {
  const u = cleanUsage(reported);
  const estimate = u && u.cost === undefined ? estimateCost(policy, run.alias, u) : undefined;
  return {
    time: new Date().toISOString(),
    ...run,
    ...u,
    tokens: countedTokens(u),
    ...(estimate !== undefined ? { cost: estimate, estimated: true as const } : {}),
    ...(u ? {} : { unknown: true as const }),
  };
}

const file = (exchange: Exchange, channel: string) => path.join(exchange.channelDir(channel), 'usage.jsonl');

/** Appends a run's usage to the channel's log. */
export async function recordUsage(exchange: Exchange, channel: string, entry: UsageEntry): Promise<void> {
  const dir = await exchange.ensureChannel(channel);
  await exchange.withLock(channel, () =>
    fs.appendFile(path.join(dir, 'usage.jsonl'), `${JSON.stringify(entry)}\n`, { mode: 0o600 }),
  );
}

/** A channel's usage, oldest first; optionally only since a time (ISO). */
export async function readUsage(exchange: Exchange, channel: string, since?: string): Promise<UsageEntry[]> {
  const text = await fs.readFile(file(exchange, channel), 'utf8').catch(() => '');
  const out: UsageEntry[] = [];
  for (const line of text.split('\n')) {
    if (!line.trim()) continue;
    try {
      const entry = JSON.parse(line) as UsageEntry;
      if (!since || entry.time >= since) out.push(entry);
    } catch {
      // A damaged line is skipped.
    }
  }
  return out;
}

/** The start of today, as a UTC ISO time. */
export const todayStart = (now = new Date()) => `${now.toISOString().slice(0, 10)}T00:00:00.000Z`;

/** Today's usage in a team's channels. */
export async function usageToday(exchange: Exchange, team: LoadedTeam, now = new Date()): Promise<UsageEntry[]> {
  const since = todayStart(now);
  return (await Promise.all(team.effective.channels.map((c) => readUsage(exchange, c, since)))).flat();
}

/** 5052000 → 5,052,000 */
const num = (n: number) => n.toLocaleString('en-US');
const sum = (entries: UsageEntry[]) => entries.reduce((n, e) => n + e.tokens, 0);
const same = (a: string | undefined, b: string | undefined) =>
  a !== undefined && b !== undefined && a.toLowerCase() === b.toLowerCase();

/** Where a team stands against its budgets today. */
export interface BudgetState {
  project: string;
  /** Tokens used today in the project. */
  used: number;
  limit?: number;
  members: Record<string, { identity: string; used: number; limit?: number }>;
  /** Tokens per task, all attempts, all days (channel-qualified ids). */
  tasks: Record<string, number>;
}

/** A team's usage today against its budgets, and each task's usage so far. */
export async function budgetState(exchange: Exchange, team: LoadedTeam, now = new Date()): Promise<BudgetState> {
  const today = await usageToday(exchange, team, now);
  const all = (
    await Promise.all(team.effective.channels.map(async (c) => ({ c, u: await readUsage(exchange, c) })))
  ).flatMap(({ c, u }) => u.filter((e) => e.kind === 'task').map((e) => ({ key: `${c} ${e.id}`, tokens: e.tokens })));
  const tasks: Record<string, number> = {};
  for (const { key, tokens } of all) tasks[key] = (tasks[key] ?? 0) + tokens;
  const members: BudgetState['members'] = {};
  for (const [name, m] of Object.entries(team.effective.members)) {
    members[name] = {
      identity: m.identity,
      used: sum(today.filter((e) => same(e.identity, m.identity))),
      ...(m.budget?.daily?.tokens ? { limit: m.budget.daily.tokens } : {}),
    };
  }
  const limit = team.effective.budget?.daily?.tokens;
  return { project: team.applied.project, used: sum(today), ...(limit ? { limit } : {}), members, tasks };
}

/**
 * Why a piece of work may not start now for budget reasons, or undefined when it may:
 * the project's or the member's daily budget is used up, or the task used its tier's
 * per-task budget.
 */
export function overBudget(
  state: BudgetState,
  team: LoadedTeam,
  work: { identity: string; channel: string; task?: ExchangeTask },
): string | undefined {
  const project = state.project;
  if (state.limit !== undefined && state.used >= state.limit) {
    return `${project} used its daily budget (${num(state.used)} of ${num(state.limit)} tokens); it resets at 00:00 UTC`;
  }
  const member = memberOf(team.effective, work.identity);
  const m = member ? state.members[member] : undefined;
  if (member && m?.limit !== undefined && m.used >= m.limit) {
    return `${member} used its daily budget in ${project} (${num(m.used)} of ${num(m.limit)} tokens); it resets at 00:00 UTC`;
  }
  const tier = work.task?.tier;
  const perTask = tier ? team.effective.budget?.perTask?.[tier] : undefined;
  if (work.task && perTask !== undefined) {
    const used = state.tasks[`${work.channel} ${work.task.id}`] ?? 0;
    if (used >= perTask)
      return `task #${work.task.id} used its ${tier} budget (${num(used)} of ${num(perTask)} tokens)`;
  }
  return undefined;
}

/** Checks budgets for work in a channel; outside any team there are none. Caches each team's state. */
export function budgetChecker(exchange: Exchange, teams: LoadedTeam[]) {
  const states = new Map<string, Promise<BudgetState>>();
  return async (work: { identity: string; channel: string; task?: ExchangeTask }): Promise<string | undefined> => {
    const team = teamIn(teams, work.channel, work.task?.project);
    if (!team || !memberOf(team.effective, work.identity)) return undefined;
    const key = team.applied.project;
    if (!states.has(key)) states.set(key, budgetState(exchange, team));
    return overBudget(await states.get(key)!, team, work);
  };
}

/** One row of a usage report. */
export interface ReportRow {
  key: string;
  runs: number;
  tokens: number;
  input: number;
  output: number;
  cacheRead: number;
  cost: number;
  /** Some of the cost is estimated. */
  estimated: boolean;
  /** Runs whose CLI reported no usage. */
  unknown: number;
}

/** Sums usage by member, tier, model or day. */
export function reportBy(entries: UsageEntry[], by: 'member' | 'tier' | 'model' | 'day'): ReportRow[] {
  const rows = new Map<string, ReportRow>();
  for (const e of entries) {
    const key =
      by === 'member'
        ? (e.member ?? e.identity)
        : by === 'tier'
          ? (e.tier ?? '(no tier)')
          : by === 'model'
            ? (e.model ?? '(default model)')
            : e.time.slice(0, 10);
    const row = rows.get(key) ?? {
      key,
      runs: 0,
      tokens: 0,
      input: 0,
      output: 0,
      cacheRead: 0,
      cost: 0,
      estimated: false,
      unknown: 0,
    };
    row.runs++;
    row.tokens += e.tokens;
    row.input += e.input ?? 0;
    row.output += e.output ?? 0;
    row.cacheRead += e.cacheRead ?? 0;
    row.cost += e.cost ?? 0;
    if (e.estimated) row.estimated = true;
    if (e.unknown) row.unknown++;
    rows.set(key, row);
  }
  return [...rows.values()].sort((a, b) => b.tokens - a.tokens || a.key.localeCompare(b.key));
}

/** Who hears about work a budget stopped: the lead, else the first coordinator, else the user. */
export function coordinatorOf(team: LoadedTeam): string {
  const config = team.effective;
  const lead = config.lead ? config.members[config.lead] : undefined;
  const coordinator = lead ?? Object.values(config.members).find((m) => m.role === 'coordinator');
  return coordinator?.identity ?? 'user';
}

/**
 * Tells a team's coordinator, once per key and UTC day, that work was skipped (a
 * message from the board in the channel). Keys seen today are kept in
 * <channel>/notices.json.
 */
export async function noticeOnce(
  exchange: Exchange,
  channel: string,
  key: string,
  to: string,
  text: string,
  now = new Date(),
  task?: number,
): Promise<boolean> {
  const day = now.toISOString().slice(0, 10);
  const dir = await exchange.ensureChannel(channel);
  const notices = path.join(dir, 'notices.json');
  const fresh = await exchange.withLock(channel, async () => {
    let seen: Record<string, string> = {};
    try {
      seen = JSON.parse(await fs.readFile(notices, 'utf8')) as Record<string, string>;
    } catch {
      // None yet.
    }
    if (seen[key] === day) return false;
    for (const [k, d] of Object.entries(seen)) if (d !== day) delete seen[k];
    seen[key] = day;
    await fs.writeFile(notices, `${JSON.stringify(seen)}\n`, { mode: 0o600 });
    return true;
  });
  if (fresh) await exchange.post(channel, BOARD_ACTOR, text, { to, ...(task !== undefined ? { task } : {}) });
  return fresh;
}

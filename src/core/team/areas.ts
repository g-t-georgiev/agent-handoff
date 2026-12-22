// Claims on areas (docs/TEAM_ORCHESTRATION.md, phase 7): a member working on a task
// claims the repository paths it is about to change, so two agents in different
// checkouts do not edit the same files.
//
//   <channel>/areas.json   the claims made in the channel
//
// A claim holds for as long as its task is being worked on by the claimant: once
// the task is done, failed, cancelled, or back in the queue, the claim is gone (it
// is dropped the next time claims are read). A second claim on overlapping paths,
// by another agent or for another task, is refused; across a team, the claims in
// all of its channels count.
//
// Paths are repository paths with optional globs (src/ui/**, docs/*.md). Overlap
// is judged on what comes before the first glob character, so it errs towards
// refusing: src/*.ts and src/ui/App.tsx overlap. A member with `paths` in its
// configuration claims only inside them; members that may not write claim nothing.

import fs from 'node:fs/promises';
import path from 'node:path';
import { audit } from '../exchange/audit.ts';
import { ExchangeError, type Exchange } from '../exchange/exchange.ts';
import { TaskBoard } from '../exchange/tasks.ts';
import { memberOf, type LoadedTeam } from './brief.ts';
import { teamIn } from './tasks.ts';
import { readState, replaceFile } from '../state-file.ts';

export interface AreaClaim {
  identity: string;
  channel: string;
  task: number;
  paths: string[];
  time: string;
  project?: string;
}

const MAX_PATHS = 20;
const same = (a: string | undefined, b: string | undefined) =>
  a !== undefined && b !== undefined && a.toLowerCase() === b.toLowerCase();

/** A repository path, checked and in one form: forward slashes, no ./, no trailing slash. */
export function cleanPath(raw: string): string {
  const p = raw.trim().replace(/\\/g, '/').replace(/^\.\//, '').replace(/\/+$/, '');
  if (!p || p.length > 200) throw new ExchangeError(`Not a repository path: "${raw}".`);
  if (/^([a-zA-Z]:|\/)/.test(p) || p.split('/').includes('..')) {
    throw new ExchangeError(`${raw}: a path inside the repository, relative, without ..`);
  }
  return p;
}

/** What comes before the first glob character. */
const fixed = (p: string) => {
  const at = p.search(/[*?[{]/);
  return at < 0 ? p : p.slice(0, at);
};

/** Whether two path patterns may name the same file. */
export function overlaps(a: string, b: string): boolean {
  const globA = /[*?[{]/.test(a);
  const globB = /[*?[{]/.test(b);
  if (!globA && !globB) return a === b || a.startsWith(`${b}/`) || b.startsWith(`${a}/`);
  const fa = fixed(a);
  const fb = fixed(b);
  return fa.startsWith(fb) || fb.startsWith(fa);
}

/** Whether a claimed pattern lies inside an allowed one. */
export function inside(claimed: string, allowed: string): boolean {
  if (claimed === allowed) return true;
  const f = fixed(allowed);
  if (!/[*?[{]/.test(allowed)) return claimed.startsWith(`${allowed}/`);
  return fixed(claimed).startsWith(f) && (f.endsWith('/') || f === '' || allowed.endsWith('**'));
}

const file = (exchange: Exchange, channel: string) => path.join(exchange.channelDir(channel), 'areas.json');

async function stored(exchange: Exchange, channel: string): Promise<AreaClaim[]> {
  const value = ((await readState(file(exchange, channel))) ?? {}) as { claims?: AreaClaim[] };
  return Array.isArray(value.claims) ? value.claims : [];
}

async function save(exchange: Exchange, channel: string, claims: AreaClaim[]) {
  const target = file(exchange, channel);
  const temp = `${target}.${process.pid}.tmp`;
  await fs.writeFile(temp, `${JSON.stringify({ claims }, null, 1)}\n`, { mode: 0o600 });
  await replaceFile(temp, target);
}

/** The claims that still hold in some channels: their task is being worked on by the claimant. */
export async function activeClaims(exchange: Exchange, channels: string[]): Promise<AreaClaim[]> {
  const board = new TaskBoard(exchange);
  const out: AreaClaim[] = [];
  for (const channel of channels) {
    const claims = await stored(exchange, channel);
    if (!claims.length) continue;
    const tasks = new Map((await board.list(channel)).map((t) => [t.id, t]));
    for (const claim of claims) {
      const task = tasks.get(claim.task);
      if (task && task.state === 'working' && same(task.owner, claim.identity)) out.push(claim);
    }
  }
  return out;
}

/**
 * Claims paths for a task the identity is working on. Refused when another agent, or
 * another task, holds an overlapping claim in the team's channels, or when the member
 * may not write there. Claiming again for the same task adds to the claim.
 */
export async function claimPaths(
  exchange: Exchange,
  teams: LoadedTeam[],
  input: { channel: string; identity: string; task: number; paths: string[] },
): Promise<AreaClaim> {
  const paths = [...new Set(input.paths.map(cleanPath))];
  if (!paths.length) throw new ExchangeError('Name at least one path to claim.');
  if (paths.length > MAX_PATHS) throw new ExchangeError(`Claim at most ${MAX_PATHS} paths at a time.`);
  const board = new TaskBoard(exchange);
  const task = await board.get(input.channel, input.task);
  if (task.state !== 'working' || !same(task.owner, input.identity)) {
    throw new ExchangeError(
      `Claim paths for a task you are working on; task ${task.id} is ${task.state}${task.owner ? ` (${task.owner})` : ''}.`,
    );
  }
  const team = teamIn(teams, input.channel, task.project);
  const member = team ? memberOf(team.effective, input.identity) : undefined;
  const config = member ? team!.effective.members[member]! : undefined;
  if (config && !config.write) {
    throw new ExchangeError(`${member} does not change files in ${team!.applied.project}, so it claims no paths.`);
  }
  if (config?.paths?.length) {
    const outside = paths.filter((p) => !config.paths!.some((allowed) => inside(p, allowed)));
    if (outside.length) {
      throw new ExchangeError(`${member} may change only ${config.paths.join(', ')}; not ${outside.join(', ')}.`);
    }
  }
  const channels = team ? team.effective.channels : [input.channel];
  const claim = await exchange.withLock(input.channel, async () => {
    const held = await activeClaims(exchange, channels);
    for (const other of held) {
      if (other.channel === input.channel && other.task === task.id && same(other.identity, input.identity)) continue;
      const hit = paths.find((p) => other.paths.some((q) => overlaps(p, q)));
      if (hit) {
        const theirs = other.paths.find((q) => overlaps(hit, q))!;
        throw new ExchangeError(
          `${hit} overlaps ${theirs}, claimed by ${other.identity} for task #${other.task}${other.channel !== input.channel ? ` in ${other.channel}` : ''}. Wait for it, or ask them to release it.`,
        );
      }
    }
    // Only live claims are kept; this one replaces any earlier one for the same task.
    const live = (await activeClaims(exchange, [input.channel])).filter(
      (c) => !(c.task === task.id && same(c.identity, input.identity)),
    );
    const before = held.find(
      (c) => c.channel === input.channel && c.task === task.id && same(c.identity, input.identity),
    );
    const next: AreaClaim = {
      identity: input.identity,
      channel: input.channel,
      task: task.id,
      paths: [...new Set([...(before?.paths ?? []), ...paths])],
      time: new Date().toISOString(),
      ...(team ? { project: team.applied.project } : {}),
    };
    await save(exchange, input.channel, [...live, next]);
    return next;
  });
  await audit(exchange.dataDir, {
    actor: input.identity,
    action: 'paths.claim',
    channel: input.channel,
    kind: 'task',
    id: task.id,
    ...(claim.project ? { project: claim.project } : {}),
    text: `claimed ${paths.join(', ')} for #${task.id}`,
  });
  return claim;
}

/** Lets go of a task's claim: the claimant, or the user. */
export async function releasePaths(
  exchange: Exchange,
  input: { channel: string; identity: string; task: number; admin?: boolean },
): Promise<{ released: string[] }> {
  const released = await exchange.withLock(input.channel, async () => {
    const live = await activeClaims(exchange, [input.channel]);
    const mine = live.filter((c) => c.task === input.task && (input.admin || same(c.identity, input.identity)));
    if (!mine.length) return [];
    await save(
      exchange,
      input.channel,
      live.filter((c) => !mine.includes(c)),
    );
    return mine.flatMap((c) => c.paths);
  });
  if (released.length) {
    await audit(exchange.dataDir, {
      actor: input.identity,
      action: 'paths.release',
      channel: input.channel,
      kind: 'task',
      id: input.task,
      text: `released ${released.join(', ')} of #${input.task}`,
    });
  }
  return { released };
}

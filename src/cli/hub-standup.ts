// Daily standups on the hub (`hub serve --standup HH:MM`): at that UTC time, each
// applied team's standup is posted to its channel and the operator gets the counts
// (core/team/standup.ts). A hub that was down at the time posts it once it is back
// up, the same day.

import { Exchange } from '../core/exchange/exchange.ts';
import type { Environment } from '../core/index.ts';
import { readAudit } from '../core/exchange/audit.ts';
import { loadTeams } from '../core/team/brief.ts';
import { buildStandup, postStandup } from '../core/team/standup.ts';

/** Runs forever: checks every minute whether today's standups are due, and posts the missing ones. */
export async function standupsDue(
  env: Environment,
  hour: number,
  minute: number,
  log: (line: string) => void,
): Promise<never> {
  for (;;) {
    try {
      await postDue(env, hour, minute, new Date(), log);
    } catch (error) {
      log(`standups: ${(error as Error).message}`);
    }
    await new Promise((resolve) => setTimeout(resolve, 60_000));
  }
}

/** Posts the standups due at `now` that were not posted today. Returns the projects posted. */
export async function postDue(
  env: Environment,
  hour: number,
  minute: number,
  now: Date,
  log: (line: string) => void = () => {},
): Promise<string[]> {
  const due = new Date(now);
  due.setUTCHours(hour, minute, 0, 0);
  if (now < due) return [];
  const exchange = new Exchange(env);
  const { teams } = await loadTeams(env);
  const today = `${now.toISOString().slice(0, 10)}T00:00:00.000Z`;
  const posted = new Set((await readAudit(env.dataDir, { since: today, actions: ['standup'] })).map((e) => e.project));
  const out: string[] = [];
  for (const team of teams) {
    const project = team.applied.project;
    if (posted.has(project)) continue;
    const standup = await buildStandup(exchange, team, { now });
    await postStandup(exchange, team, standup);
    log(`standup posted for ${project}`);
    out.push(project);
  }
  return out;
}

/** Runs forever: every minute, gives back work whose runner went away. */
export async function recoverRuns(env: Environment, log: (line: string) => void): Promise<never> {
  const { recoverLost } = await import('../core/team/recover.ts');
  const exchange = new Exchange(env);
  for (;;) {
    try {
      const teams = await loadTeams(env).catch(() => undefined);
      for (const w of await recoverLost(exchange, teams?.teams ?? [])) {
        log(`${w.identity}'s run of ${w.kind} #${w.id} in ${w.channel} stopped; the work waits again`);
      }
    } catch (error) {
      log(`recovering runs: ${(error as Error).message}`);
    }
    await new Promise((resolve) => setTimeout(resolve, 60_000));
  }
}

/** Runs forever: every minute, tells the people who run web chats about work waiting for them. */
export async function chatNotices(env: Environment, log: (line: string) => void): Promise<never> {
  const { noticeWaitingChats } = await import('../core/team/work-brief.ts');
  for (;;) {
    try {
      const told = await noticeWaitingChats(env);
      for (const w of told) log(`brief notice for ${w.member} (${w.project}): task #${w.task.id}`);
    } catch (error) {
      log(`brief notices: ${(error as Error).message}`);
    }
    await new Promise((resolve) => setTimeout(resolve, 60_000));
  }
}

// What a team configuration adds to tasks (docs/TEAM_ORCHESTRATION.md, phase 3).
// The task board (core/exchange/tasks.ts) keeps tasks; this decides, from the
// configuration as the hub runs it today:
//
//   prepareTask   the project, and the reviewer from `review` for the tier; refuses
//                 a tier the project lacks or the member may not run, a skill no
//                 member has, or a reviewer that is not a member
//   offeredTo     who is offered a task meant for nobody: members with its skill
//                 (and its tier); the first to claim wins
//   retryFor      a failed or rejected attempt: back to its owner `retryUp` tiers
//                 higher, up to `maxAttempts`; then a coordinator decides. Outside
//                 any team a failure stays final, and a rejection goes back to the
//                 owner up to DEFAULT_MAX_ATTEMPTS times
//
// Members are named by their identity on the board (`to`, `reviewer`), since
// that is who signs in and claims.

import type { ExchangeTask, Retry, TaskInput } from '../exchange/tasks.ts';
import type { LoadedTeam } from './brief.ts';
import { memberOf } from './brief.ts';
import { TeamError } from './check.ts';
import { reviewOfTier, type TeamConfig } from './schema.ts';

/** Without a team, a rejected task goes back this many times before a coordinator decides. */
export const DEFAULT_MAX_ATTEMPTS = 3;

const same = (a: string | undefined, b: string | undefined) =>
  a !== undefined && b !== undefined && a.toLowerCase() === b.toLowerCase();

/** The team whose configuration covers a channel. */
export function teamIn(teams: LoadedTeam[], channel: string, project?: string): LoadedTeam | undefined {
  return teams.find(
    (t) => t.effective.channels.includes(channel) && (project === undefined || t.applied.project === project),
  );
}

/** A member's identity, given the member name or the identity. */
function identityOf(config: TeamConfig, who: string): string | undefined {
  const member = memberOf(config, who);
  return member ? config.members[member]!.identity : undefined;
}

/** Fills in and checks a task for the team of its channel. Outside any team it is left as it is. */
export function prepareTask(teams: LoadedTeam[], channel: string, input: TaskInput): TaskInput {
  const team = teamIn(teams, channel, input.project);
  if (!team) {
    if (input.project) throw new TeamError(`No team ${input.project} works in ${channel}.`);
    return input;
  }
  const config = team.effective;
  const project = team.applied.project;
  const tier = input.tier?.trim().toLowerCase() || undefined;
  if (tier && !config.tiers[tier]) {
    throw new TeamError(
      `${project} has no tier ${tier} (its tiers: ${Object.keys(config.tiers).join(', ') || 'none'}).`,
    );
  }
  const out: TaskInput = { ...input, project };
  if (input.to) {
    const member = memberOf(config, input.to);
    if (member) {
      out.to = config.members[member]!.identity;
      const allowed = config.members[member]!.tiers;
      if (tier && allowed?.length && !allowed.includes(tier)) {
        throw new TeamError(`${member} may not run ${tier} tasks in ${project} (its tiers: ${allowed.join(', ')}).`);
      }
    }
  }
  const skill = input.skill?.trim().toLowerCase() || undefined;
  if (skill && !Object.values(config.members).some((m) => m.skills?.includes(skill))) {
    throw new TeamError(`No member of ${project} has the skill ${skill}.`);
  }
  if (input.reviewer) {
    const reviewer = identityOf(config, input.reviewer);
    if (!reviewer) throw new TeamError(`${input.reviewer} is not a member of ${project}, so it cannot review.`);
    out.reviewer = reviewer;
  } else if (tier && reviewOfTier(config, tier)) {
    const reviewer = identityOf(config, reviewOfTier(config, tier)!.by);
    // A member does not review its own work; the operator can still name another reviewer.
    if (reviewer && !same(reviewer, out.to)) out.reviewer = reviewer;
  }
  return out;
}

/** Whether an identity is offered a task meant for nobody: it needs the task's skill, and may run its tier. */
export function offeredTo(teams: LoadedTeam[], channel: string, identity: string, task: ExchangeTask): boolean {
  if (task.to || !task.skill) return false;
  const team = teamIn(teams, channel, task.project);
  if (!team) return false;
  const member = memberOf(team.effective, identity);
  if (!member) return false;
  const m = team.effective.members[member]!;
  if (same(task.reviewer, identity)) return false;
  if (!m.skills?.includes(task.skill)) return false;
  return !task.tier || !m.tiers?.length || m.tiers.includes(task.tier);
}

/** What happens to an attempt that failed or was rejected. */
export const maxAttempts = (team: LoadedTeam): number => team.effective.escalation?.maxAttempts ?? DEFAULT_MAX_ATTEMPTS;

/** Coordinators may answer a task until it was tried twice as often as the team allows; then the user decides. */
export const answerable = (team: LoadedTeam, task: Pick<ExchangeTask, 'attempts'>): boolean =>
  (task.attempts ?? 1) < 2 * maxAttempts(team);

export function retryFor(
  teams: LoadedTeam[],
  channel: string,
  task: ExchangeTask,
  after: 'failed' | 'rejected' = 'rejected',
): Retry | undefined {
  const team = teamIn(teams, channel, task.project);
  if (!team && after === 'failed') return undefined;
  const attempts = task.attempts ?? 1;
  const max = team ? maxAttempts(team) : DEFAULT_MAX_ATTEMPTS;
  if (attempts >= max) {
    return { inputRequired: `${attempts} of ${max} attempts used; a coordinator decides what happens next.` };
  }
  const up = team?.effective.escalation?.retryUp ?? 0;
  if (!team || !task.tier || !up) return {};
  const order = Object.keys(team.effective.tiers);
  const at = order.indexOf(task.tier);
  if (at < 0) return {};
  // The highest tier within retryUp that its owner may run.
  const owner = task.owner ?? task.to;
  const member = owner ? memberOf(team.effective, owner) : undefined;
  const allowed = member ? team.effective.members[member]!.tiers : undefined;
  for (let i = Math.min(at + up, order.length - 1); i > at; i--) {
    if (!allowed?.length || allowed.includes(order[i]!)) return { tier: order[i]! };
  }
  return {};
}

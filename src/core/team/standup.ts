// Standups (docs/TEAM_ORCHESTRATION.md, phase 7): what a team did, is doing and is
// stuck on, from the board, the pulse, the audit trail and usage. Rules only: it
// costs nothing, and a coordinator can be asked to add judgment.
//
//   done          tasks completed since the last standup (default: 24 hours)
//   in progress   tasks being worked on, with their latest progress step
//   in review     tasks waiting for a reviewer
//   blocked       tasks that need input, failed, wait on dependencies, or whose run stopped beating
//   budget        work a budget stopped, and today's usage against the budget
//
// A standup can be posted to the team's first channel as a message from the board
// (to the lead, or the first coordinator), and the operator told in one line with
// the counts (never the tasks' contents).

import { audit, readAudit } from '../exchange/audit.ts';
import type { Exchange } from '../exchange/exchange.ts';
import { isStuck, PulseStore } from '../exchange/pulse.ts';
import { BOARD_ACTOR, TaskBoard, type ExchangeTask } from '../exchange/tasks.ts';
import type { LoadedTeam } from './brief.ts';
import { budgetState, coordinatorOf } from './usage.ts';

export interface StandupItem {
  channel: string;
  id: number;
  title: string;
  who?: string;
  /** One line: progress, why it is blocked, who reviews. */
  note?: string;
}

export interface Standup {
  project: string;
  since: string;
  done: StandupItem[];
  inProgress: StandupItem[];
  inReview: StandupItem[];
  blocked: StandupItem[];
  /** Budget refusals since, one line each. */
  budget: string[];
  usage: { used: number; limit?: number };
  text: string;
}

const short = (s: string, n = 90) => (s.length > n ? `${s.slice(0, n)}...` : s);
const tokens = (n: number) =>
  n >= 1_000_000 ? `${(n / 1_000_000).toFixed(1)}M` : n >= 10_000 ? `${Math.round(n / 1000)}k` : String(n);

const lastNote = (task: ExchangeTask) => [...task.history].reverse().find((h) => h.note)?.note;

/** A team's standup since a time (default: the last 24 hours). */
export async function buildStandup(
  exchange: Exchange,
  team: LoadedTeam,
  options: { since?: Date; now?: Date } = {},
): Promise<Standup> {
  const now = options.now ?? new Date();
  const since = (options.since ?? new Date(now.getTime() - 86_400_000)).toISOString();
  const board = new TaskBoard(exchange);
  const pulse = new PulseStore(exchange);
  const project = team.applied.project;
  const out: Omit<Standup, 'text' | 'usage' | 'budget'> = {
    project,
    since,
    done: [],
    inProgress: [],
    inReview: [],
    blocked: [],
  };
  for (const channel of team.effective.channels) {
    const tasks = (await board.list(channel)).filter((t) => !t.project || t.project === project);
    const runs = (await pulse.read(channel)).runs;
    const byId = new Map(tasks.map((t) => [t.id, t]));
    for (const task of tasks) {
      if (task.reviewOf !== undefined) continue;
      const item = (note?: string, who = task.owner ?? task.to): StandupItem => ({
        channel,
        id: task.id,
        title: short(task.title),
        ...(who ? { who } : {}),
        ...(note ? { note: short(note, 120) } : {}),
      });
      const changed = task.history.at(-1)?.time ?? task.time;
      if (task.state === 'completed') {
        if (changed >= since) out.done.push(item());
        continue;
      }
      if (task.state === 'canceled' || task.state === 'rejected') continue;
      if (task.state === 'input-required') {
        out.blocked.push(item(`needs input: ${lastNote(task) ?? 'no note'}`));
        continue;
      }
      if (task.state === 'failed') {
        if (changed >= since) out.blocked.push(item(`failed: ${lastNote(task) ?? 'no note'}`));
        continue;
      }
      if (task.state === 'working') {
        if (task.inReview !== undefined) {
          out.inReview.push(item(`review #${task.inReview} by ${task.reviewer ?? '?'}`));
          continue;
        }
        const run = runs[`task ${task.id}`];
        if (run && isStuck(run, now.getTime())) {
          out.blocked.push(item(`no heartbeat since ${run.beat.slice(11, 16)} UTC`));
          continue;
        }
        const step = task.progress?.at(-1);
        out.inProgress.push(
          item(
            step
              ? `${step.step !== undefined && step.steps ? `step ${step.step} of ${step.steps}` : step.percent !== undefined ? `${step.percent}%` : ''}${step.note ? `${step.step !== undefined || step.percent !== undefined ? ': ' : ''}${step.note}` : ''}`
              : undefined,
          ),
        );
        continue;
      }
      // Submitted: blocked only when it waits on something.
      const waiting = (task.dependsOn ?? []).filter((d) => byId.get(d)?.state !== 'completed');
      if (task.held?.length || waiting.length) {
        out.blocked.push(item(`waits for ${(task.held?.length ? task.held : waiting).map((d) => `#${d}`).join(', ')}`));
      }
    }
  }
  const refusals = await readAudit(exchange.dataDir, {
    since,
    actions: ['budget'],
    project,
    channels: team.effective.channels,
  });
  const budget = [...new Set(refusals.map((r) => r.text))].slice(0, 10);
  const state = await budgetState(exchange, team, now);
  const usage = { used: state.used, ...(state.limit ? { limit: state.limit } : {}) };
  const standup = { ...out, budget, usage };
  return { ...standup, text: standupText(standup) };
}

/** The standup as plain text, for the channel and the terminal. */
export function standupText(s: Omit<Standup, 'text'>): string {
  const lines = [`Standup for ${s.project}, since ${s.since.slice(0, 16).replace('T', ' ')} UTC`];
  const section = (title: string, items: StandupItem[]) => {
    lines.push('', `${title} (${items.length})`);
    if (!items.length) lines.push('  none');
    for (const i of items)
      lines.push(`  #${i.id} ${i.title}${i.who ? ` (${i.who})` : ''}${i.note ? ` · ${i.note}` : ''}`);
  };
  section('Done', s.done);
  section('In progress', s.inProgress);
  section('In review', s.inReview);
  section('Blocked', s.blocked);
  lines.push(
    '',
    `Budget: ${tokens(s.usage.used)}${s.usage.limit ? ` of ${tokens(s.usage.limit)}` : ''} tokens used today`,
  );
  for (const b of s.budget) lines.push(`  ${b}`);
  return lines.join('\n');
}

/** One line of counts, for a notice: no titles. */
export const standupCounts = (s: Standup) =>
  `standup: ${s.done.length} done, ${s.inProgress.length} in progress, ${s.inReview.length} in review, ${s.blocked.length} blocked`;

/**
 * Posts a standup to the team's first channel (to its lead), writes it to the audit
 * trail and tells the operator the counts.
 */
export async function postStandup(exchange: Exchange, team: LoadedTeam, standup: Standup): Promise<number> {
  const channel = team.effective.channels[0]!;
  const message = await exchange.post(channel, BOARD_ACTOR, standup.text.slice(0, 7900), { to: coordinatorOf(team) });
  await audit(
    exchange.dataDir,
    { actor: BOARD_ACTOR, action: 'standup', project: team.applied.project, channel, text: standupCounts(standup) },
    { event: 'standup', key: `standup ${team.applied.project}`, text: standupCounts(standup) },
  );
  return message.id;
}

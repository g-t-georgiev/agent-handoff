// A task that waits for input waits for somebody: on a team, its coordinator hears about it.
// The board posts one message per question, addressed to the coordinator, which wakes a
// coordinator that a runner (or the hub, for API members) starts. The message carries the
// task's id, and is trusted as far as the task is (core/exchange/work.ts).

import type { Exchange } from '../exchange/exchange.ts';
import { Identities, USER_NAME } from '../exchange/identities.ts';
import { TaskBoard } from '../exchange/tasks.ts';
import { allMessages, trustOfWork } from '../exchange/work.ts';
import type { Environment } from '../index.ts';
import type { LoadedTeam } from './brief.ts';
import { answerable, teamIn } from './tasks.ts';
import { coordinatorOf, noticeOnce } from './usage.ts';

const same = (a: string | undefined, b: string) => a !== undefined && a.toLowerCase() === b.toLowerCase();

/** Tells coordinators about tasks that wait for an answer, once each time a task starts to wait. */
export async function askCoordinators(env: Environment, exchange: Exchange, teams: LoadedTeam[]): Promise<void> {
  if (!teams.length) return;
  const board = new TaskBoard(exchange);
  const trust = await new Identities(env).trustByName();
  for (const { channel } of await exchange.channels()) {
    const waiting = await board.list(channel, { state: 'input-required' });
    if (!waiting.length) continue;
    const messages = await allMessages(exchange, channel);
    for (const task of waiting) {
      const team = teamIn(teams, channel, task.project);
      if (!team || !answerable(team, task)) continue;
      const to = coordinatorOf(team);
      // Its own question is for the user, and so is a task a stranger posted.
      if (same(to, USER_NAME) || same(task.owner ?? task.to, to)) continue;
      const from = { from: task.from, remote: Boolean(task.remote), verified: Boolean(task.verified) };
      if (!trustOfWork(from, trust)) continue;
      const since = task.history.at(-1)?.time ?? task.time;
      if (messages.some((m) => m.task === task.id && same(m.to, to) && m.time >= since)) continue;
      await noticeOnce(
        exchange,
        channel,
        `decide ${task.id} ${since}`,
        to,
        [
          `Task #${task.id} (${task.title}), worked on by ${task.owner ?? task.to ?? 'nobody'}, waits for an answer or a decision.`,
          `Read what it needs with list_tasks. Then send it back to work with answer_task: with the answer, or for another member or on another tier. If only the user can decide, leave it and say what they must decide: your reply goes to them.`,
        ].join('\n'),
        undefined,
        task.id,
      );
    }
  }
}

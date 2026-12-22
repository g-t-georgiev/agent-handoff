// Work whose runner went away: the computer was switched off, the program was killed, the
// network is gone. Its heartbeats stop, and after LOST_AFTER_MS the work goes back, so it
// starts again by itself:
//
//   task      back to whom it was meant for. It counts as an attempt, so a task that ends
//             its runner every time reaches a coordinator (or you) instead of going round
//   message   waits for its agent again, once; after that its sender is told
//
// If the runner was only cut off and its agent finished meanwhile, the result still counts
// as long as nobody took the work again (TaskBoard.resume).

import type { Exchange } from '../exchange/exchange.ts';
import { PulseStore } from '../exchange/pulse.ts';
import { BOARD_ACTOR, TaskBoard } from '../exchange/tasks.ts';
import type { LoadedTeam } from './brief.ts';
import { DEFAULT_MAX_ATTEMPTS, maxAttempts, teamIn } from './tasks.ts';

/** A run without a heartbeat for this long is over. (After 90 seconds it shows as stuck.) */
export const LOST_AFTER_MS = 5 * 60_000;

export interface Recovered {
  channel: string;
  kind: 'message' | 'task';
  id: number;
  identity: string;
}

/** Gives back the work of runs that ended without a word. */
export async function recoverLost(exchange: Exchange, teams: LoadedTeam[], now = Date.now()): Promise<Recovered[]> {
  const pulse = new PulseStore(exchange);
  const board = new TaskBoard(exchange);
  const out: Recovered[] = [];
  for (const { channel } of await exchange.channels()) {
    for (const run of Object.values((await pulse.read(channel)).runs)) {
      if (run.ended || run.outside || now - Date.parse(run.beat) < LOST_AFTER_MS) continue;
      const { kind, id, identity } = run;
      // One program marks it, so two never give the same work back twice.
      const times = await pulse.lose(channel, run);
      if (!times) continue;
      const why = `${identity}'s run stopped without a result (no heartbeat since ${run.beat.slice(0, 16).replace('T', ' ')} UTC)`;
      if (kind === 'task') {
        const task = await board.get(channel, id).catch(() => undefined);
        if (!task) continue;
        const team = teamIn(teams, channel, task.project);
        const max = team ? maxAttempts(team) : DEFAULT_MAX_ATTEMPTS;
        const tired = (task.attempts ?? 1) >= max;
        const back = await board.giveBack(channel, id, identity, {
          note: tired
            ? `${why}, on attempt ${task.attempts ?? 1} of ${max}. Decide what happens next.`
            : `${why}. Work it began may be half done: look at what is there first.`,
          cut: true,
          ...(tired ? { ask: true } : {}),
        });
        if (back) out.push({ channel, kind, id, identity });
        continue;
      }
      const message = (await exchange.read(channel, id - 1, 1))[0];
      if (message?.id !== id) continue;
      if (times === 1) await exchange.unclaim(channel, id, identity);
      else {
        await exchange.claim(channel, id, identity);
        await exchange.post(
          channel,
          BOARD_ACTOR,
          `${identity} did not answer message #${id}: its run stopped twice without a word. Send it again when its runner works.`,
          { replyTo: id, to: message.from },
        );
      }
      out.push({ channel, kind, id, identity });
    }
  }
  return out;
}

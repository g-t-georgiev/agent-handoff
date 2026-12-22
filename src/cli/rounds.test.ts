import { describe, expect, it } from 'vite-plus/test';
import { rounds } from './rounds.ts';

/** Runs rounds that act by turn, and stops when the turns are over. */
async function play(turns: Array<'ok' | 'fail'>) {
  const log: string[] = [];
  let done = 0;
  const end = new Error('end of test');
  const error = await rounds(
    async () => {
      if (turns[done++] === 'fail') throw new Error('locked');
    },
    {
      intervalMs: 5000,
      log: (line) => log.push(line),
      sleep: async () => {
        if (done >= turns.length) throw end;
      },
    },
  ).catch((e: Error) => e);
  return { log, done, error: (error as Error).message };
}

describe('rounds', () => {
  it('keeps going after a round fails', async () => {
    const played = await play(['ok', 'fail', 'ok']);
    expect(played).toEqual({ log: ['locked\nTrying again in 5 s.'], done: 3, error: 'end of test' });
  });

  it('stops when the first round fails', async () => {
    expect(await play(['fail', 'ok'])).toEqual({ log: [], done: 1, error: 'locked' });
  });
});

// The loop behind `--watch`: one round, a pause, the next round, until Ctrl+C.

export interface RoundsOptions {
  intervalMs: number;
  /** Told about a round that failed. */
  log: (line: string) => void;
  /** Waits between rounds; tests replace it. */
  sleep?: (ms: number) => Promise<unknown>;
}

/**
 * Runs `round` forever. An error in the first round is thrown, since the setup is likely
 * wrong. Later ones are logged and tried again: a file locked for a moment, or an address
 * that does not answer, must not end a runner that is left alone for days.
 */
export async function rounds(round: () => Promise<void>, options: RoundsOptions): Promise<never> {
  const sleep = options.sleep ?? ((ms: number) => new Promise((resolve) => setTimeout(resolve, ms)));
  await round();
  for (;;) {
    await sleep(options.intervalMs);
    try {
      await round();
    } catch (error) {
      options.log(`${(error as Error).message}\nTrying again in ${options.intervalMs / 1000} s.`);
    }
  }
}

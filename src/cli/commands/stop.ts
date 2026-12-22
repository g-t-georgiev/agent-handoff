// Stopping a runner in the middle of work (Ctrl+C, or a service manager's SIGTERM): the
// agent it runs is ended, the work goes back so that it can start again, and only then
// does the program end.

export class StopSwitch {
  private readonly controller = new AbortController();
  private working = 0;
  private waiting: Array<() => void> = [];

  /** Ends agents and requests that run with it. */
  get signal(): AbortSignal {
    return this.controller.signal;
  }
  get stopped(): boolean {
    return this.controller.signal.aborted;
  }

  stop(): void {
    this.controller.abort();
  }

  /** Runs a piece of work that must be given back before the program ends. */
  async during<T>(work: () => Promise<T>): Promise<T> {
    this.working++;
    try {
      return await work();
    } finally {
      this.working--;
      if (!this.working) for (const done of this.waiting.splice(0)) done();
    }
  }

  /** Waits until no work is under way, or `ms` pass. */
  async idle(ms = 15_000): Promise<void> {
    if (!this.working) return;
    await new Promise<void>((resolve) => {
      const timer = setTimeout(resolve, ms);
      this.waiting.push(() => {
        clearTimeout(timer);
        resolve();
      });
    });
  }
}

/** Whether a run that failed was cut off by a stop. Ctrl+C can reach the agent before this program. */
export async function wasStopped(stop: StopSwitch | undefined, exitCode: number): Promise<boolean> {
  if (stop && !stop.stopped && exitCode !== 0) await new Promise((resolve) => setTimeout(resolve, 250));
  return Boolean(stop?.stopped);
}

/** The first Ctrl+C or SIGTERM stops as above and ends the program; a second one ends it at once. */
export function stopOnSignals(stop: StopSwitch, log: (line: string) => void): void {
  const handle = () => {
    if (stop.stopped) process.exit(130);
    log('Stopping: ending the agent and giving its work back. Press Ctrl+C again to end at once.');
    stop.stop();
    // A moment for the round to say what it gave back.
    void stop.idle().then(() => setTimeout(() => process.exit(130), 200));
  };
  process.on('SIGINT', handle);
  process.on('SIGTERM', handle);
}

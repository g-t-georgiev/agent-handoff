// Reading and replacing agent-handoff's small JSON state files (identities, keys,
// sign-ins, claims), which several processes use at once. On Windows a file that is being
// replaced cannot be read for a moment, and one that is being read cannot be replaced:
// both are tried again. A file that stays unreadable or is damaged is an error, never
// "empty": an empty identities file would mean no rules, and saving it would lose them.

import fs from 'node:fs/promises';
import path from 'node:path';

const BUSY = new Set(['EPERM', 'EBUSY', 'EACCES']);
/** Well under the time others wait for a lock (exchange.ts), which a writer holds meanwhile. */
const GIVE_UP_MS = 4000;

/** Runs a file operation, again and again while the file is busy, for a few seconds. */
export async function whileBusy<T>(run: () => Promise<T>): Promise<T> {
  const started = Date.now();
  for (;;) {
    try {
      return await run();
    } catch (error) {
      if (Date.now() - started > GIVE_UP_MS || !BUSY.has((error as NodeJS.ErrnoException).code ?? '')) throw error;
      await new Promise((resolve) => setTimeout(resolve, 1 + Math.random() * 9));
    }
  }
}

/** The JSON in a state file; undefined when there is no file yet. */
export async function readState(file: string): Promise<unknown> {
  let text: string;
  try {
    text = await whileBusy(() => fs.readFile(file, 'utf8'));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
    throw error;
  }
  try {
    return JSON.parse(text) as unknown;
  } catch {
    throw new Error(`${path.basename(file)} is damaged (not valid JSON). Restore it from a backup: ${file}`);
  }
}

/** Puts a finished temporary file in the place of a state file, in one step. */
export const replaceFile = (temp: string, file: string): Promise<void> => whileBusy(() => fs.rename(temp, file));

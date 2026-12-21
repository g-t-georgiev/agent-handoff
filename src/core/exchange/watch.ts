// Notices changes in the exchange so servers can push them to the app and to
// agents as events, instead of everyone polling. It compares a cheap
// signature of each channel (the size and time of its message and task logs,
// and the names in its files folder) and of the identities file, every
// second while someone listens. Events name what changed, never its content.
//
// Polling, not fs.watch: it behaves the same on Windows, macOS and Linux, in
// Bun and in Node, and the exchange is small (at most 100 channels).

import fs from 'node:fs/promises';
import path from 'node:path';
import type { Environment } from '../env.ts';
import { exchangeDir } from './exchange.ts';
import { identitiesFile } from './identities.ts';

/** What changed in a channel. */
export type RoomPart = 'messages' | 'tasks' | 'files';

/** An exchange change. Carries names only, never message or file contents. */
export type ExchangeEvent =
  | { type: 'room'; channel: string; changed: RoomPart[] }
  | { type: 'rooms'; added: string[]; removed: string[] }
  | { type: 'identities' };

/** Something that wants exchange events. */
export type ExchangeListener = (event: ExchangeEvent) => void;

const CHANNEL = /^[a-z0-9][a-z0-9-]{0,39}$/;

type Signature = Record<RoomPart, string>;

async function stamp(file: string): Promise<string> {
  const info = await fs.stat(file).catch(() => undefined);
  return info ? `${info.size}:${info.mtimeMs}` : '';
}

/** Watches one data folder's exchange and identities, while it has listeners. */
export class ExchangeWatcher {
  private readonly root: string;
  private readonly idFile: string;
  private readonly listeners = new Set<ExchangeListener>();
  private rooms?: Map<string, Signature>;
  private ids?: string;
  private timer?: ReturnType<typeof setInterval>;
  private running?: Promise<ExchangeEvent[]>;

  constructor(
    env: Environment,
    private readonly intervalMs = 1000,
  ) {
    this.root = exchangeDir(env);
    this.idFile = identitiesFile(env);
  }

  /** Listens for events; the returned function stops listening. Polling runs only while someone listens. */
  subscribe(listener: ExchangeListener): () => void {
    this.listeners.add(listener);
    if (!this.timer) {
      void this.check();
      this.timer = setInterval(() => void this.check(), this.intervalMs);
      // Never keep a process alive just to watch.
      (this.timer as { unref?: () => void }).unref?.();
    }
    return () => {
      this.listeners.delete(listener);
      if (!this.listeners.size && this.timer) {
        clearInterval(this.timer);
        this.timer = undefined;
        this.rooms = undefined;
        this.ids = undefined;
      }
    };
  }

  /** How many listeners there are. */
  get listening(): number {
    return this.listeners.size;
  }

  /**
   * Compares the exchange with the last look and sends the differences to the
   * listeners. The first look only sets the baseline. Overlapping calls share one look.
   */
  check(): Promise<ExchangeEvent[]> {
    this.running ??= this.look().finally(() => (this.running = undefined));
    return this.running;
  }

  private async signature(channel: string): Promise<Signature> {
    const dir = path.join(this.root, channel);
    const names = await fs.readdir(path.join(dir, 'files')).catch(() => [] as string[]);
    return {
      messages: await stamp(path.join(dir, 'messages.jsonl')),
      tasks: await stamp(path.join(dir, 'tasks.jsonl')),
      files: names.sort().join('/'),
    };
  }

  private async look(): Promise<ExchangeEvent[]> {
    const names = (await fs.readdir(this.root).catch(() => [] as string[])).filter((n) => CHANNEL.test(n)).sort();
    const rooms = new Map<string, Signature>();
    for (const name of names) rooms.set(name, await this.signature(name));
    const ids = await stamp(this.idFile);

    const before = this.rooms;
    const idsBefore = this.ids;
    this.rooms = rooms;
    this.ids = ids;
    if (!before) return [];

    const events: ExchangeEvent[] = [];
    const added = names.filter((n) => !before.has(n));
    const removed = [...before.keys()].filter((n) => !rooms.has(n));
    if (added.length || removed.length) events.push({ type: 'rooms', added, removed });
    for (const [channel, now] of rooms) {
      const was = before.get(channel);
      if (!was) continue;
      const changed = (['messages', 'tasks', 'files'] as const).filter((part) => now[part] !== was[part]);
      if (changed.length) events.push({ type: 'room', channel, changed });
    }
    if (ids !== idsBefore) events.push({ type: 'identities' });

    for (const event of events) {
      for (const listener of this.listeners) {
        try {
          listener(event);
        } catch {
          // A broken listener must not stop the others.
        }
      }
    }
    return events;
  }
}

const shared = new Map<string, ExchangeWatcher>();

/** One watcher per data folder and process, shared by every stream that listens. */
export function sharedWatcher(env: Environment): ExchangeWatcher {
  let watcher = shared.get(env.dataDir);
  if (!watcher) {
    watcher = new ExchangeWatcher(env);
    shared.set(env.dataDir, watcher);
  }
  return watcher;
}

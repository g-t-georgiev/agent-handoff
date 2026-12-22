// What is running right now in a channel (docs/TEAM_ORCHESTRATION.md, 9.4):
// runner heartbeats, short activity lines and check-ins. Unlike the message and
// task logs this is a small state file, rewritten in place, so a heartbeat every
// 30 seconds never piles up:
//
//   <channel>/pulse.json   { runs: { "task 4": Run, ... }, seen: { "codex": time } }
//
// A run is one agent working on one piece of work: who, since when, its last
// heartbeat and its latest activity lines (redacted, at most ACTIVITY_KEPT).
// Ended runs are kept for an hour so the board can say how a run ended.
// Progress steps an agent reports are not here: they are part of the task's
// history (core/exchange/tasks.ts).

import fs from 'node:fs/promises';
import path from 'node:path';
import { redact } from '../redact.ts';
import type { Exchange } from './exchange.ts';
import { readState, replaceFile } from '../state-file.ts';

/** How often a runner beats while an agent runs. */
export const HEARTBEAT_MS = 30_000;
/** A run whose last beat is older than this shows as stuck. */
export const STUCK_AFTER_MS = 3 * HEARTBEAT_MS;
/** An identity that checked in before but not for this long shows as offline. */
export const OFFLINE_AFTER_MS = 10 * 60_000;
/** Activity lines kept per run. */
export const ACTIVITY_KEPT = 20;
const ENDED_KEPT_MS = 60 * 60_000;
const ACTIVITY_CHARS = 160;
const SEEN_EVERY_MS = 60_000;

export interface ActivityLine {
  time: string;
  text: string;
}

export interface Run {
  identity: string;
  agent: string;
  kind: 'message' | 'task';
  id: number;
  started: string;
  /** The last heartbeat. */
  beat: string;
  activity: ActivityLine[];
  /** Set when the run ended. */
  ended?: string;
  exitCode?: number;
  /** An agent elsewhere does the work (A2A) and goes on when nothing here follows it. */
  outside?: true;
  /** How many runs of this work stopped without a word (core/team/recover.ts). */
  lost?: number;
}

export interface Pulse {
  runs: Record<string, Run>;
  /** When each identity's runner last checked in (lowercase names). */
  seen: Record<string, string>;
}

const key = (kind: 'message' | 'task', id: number) => `${kind} ${id}`;

/** Keeps an activity line short, on one line and free of secrets. */
export function activityText(text: string): string {
  const one = redact(text.replace(/\s+/g, ' ').trim()).text;
  return one.length > ACTIVITY_CHARS ? `${one.slice(0, ACTIVITY_CHARS - 3)}...` : one;
}

/** Whether a running run has missed its heartbeats. */
export function isStuck(run: Run, now = Date.now()): boolean {
  return !run.ended && now - Date.parse(run.beat) > STUCK_AFTER_MS;
}

/** The pulse file of one exchange. */
export class PulseStore {
  constructor(private readonly exchange: Exchange) {}

  private file(channel: string) {
    return path.join(this.exchange.channelDir(channel), 'pulse.json');
  }

  /** What is running in a channel; empty when nothing ever ran. */
  async read(channel: string): Promise<Pulse> {
    try {
      const value = ((await readState(this.file(channel))) ?? {}) as Partial<Pulse>;
      return { runs: value.runs ?? {}, seen: value.seen ?? {} };
    } catch {
      return { runs: {}, seen: {} };
    }
  }

  /** Rewrites the file, unless edit returns false. */
  private change(channel: string, edit: (pulse: Pulse, now: string) => boolean | void): Promise<void> {
    return this.exchange.withLock(channel, async () => {
      const dir = await this.exchange.ensureChannel(channel);
      const pulse = await this.read(channel);
      const now = new Date().toISOString();
      if (edit(pulse, now) === false) return;
      const cutoff = Date.now() - ENDED_KEPT_MS;
      for (const [k, run] of Object.entries(pulse.runs)) {
        if (run.ended && Date.parse(run.ended) < cutoff) delete pulse.runs[k];
      }
      // Written whole and renamed, so a reader never sees half a file.
      const file = path.join(dir, 'pulse.json');
      const temp = `${file}.${process.pid}.tmp`;
      await fs.writeFile(temp, `${JSON.stringify(pulse)}\n`, { mode: 0o600 });
      await replaceFile(temp, file);
    });
  }

  /** A run starts: the runner beats from now on. */
  start(
    channel: string,
    run: { identity: string; agent: string; kind: 'message' | 'task'; id: number; outside?: true },
  ): Promise<void> {
    return this.change(channel, (pulse, now) => {
      const lost = pulse.runs[key(run.kind, run.id)]?.lost;
      pulse.runs[key(run.kind, run.id)] = { ...run, started: now, beat: now, activity: [], ...(lost ? { lost } : {}) };
      pulse.seen[run.identity.toLowerCase()] = now;
    });
  }

  /** A heartbeat, with any new activity lines. Ignored for a run that is not running. */
  beat(channel: string, kind: 'message' | 'task', id: number, activity: string[] = []): Promise<void> {
    return this.change(channel, (pulse, now) => {
      const run = pulse.runs[key(kind, id)];
      if (!run || run.ended) return false;
      run.beat = now;
      pulse.seen[run.identity.toLowerCase()] = now;
      const lines = activity.map(activityText).filter(Boolean);
      run.activity = [...run.activity, ...lines.map((text) => ({ time: now, text }))].slice(-ACTIVITY_KEPT);
    });
  }

  /** A run ended. */
  end(channel: string, kind: 'message' | 'task', id: number, exitCode: number): Promise<void> {
    return this.change(channel, (pulse, now) => {
      const run = pulse.runs[key(kind, id)];
      if (!run || run.ended) return false;
      run.ended = now;
      run.beat = now;
      run.exitCode = exitCode;
    });
  }

  /** Ends a run whose heartbeats stopped; how often this work was lost, or 0 when it beat or ended meanwhile. */
  async lose(channel: string, seen: Run): Promise<number> {
    let times = 0;
    await this.change(channel, (pulse, now) => {
      const run = pulse.runs[key(seen.kind, seen.id)];
      if (!run || run.ended || run.beat !== seen.beat) return false;
      run.ended = now;
      run.exitCode = -1;
      times = run.lost = (run.lost ?? 0) + 1;
    });
    return times;
  }

  /** A runner checked in for an identity (it looked for work); written at most once a minute. */
  seen(channel: string, identity: string): Promise<void> {
    return this.change(channel, (pulse, now) => {
      const last = pulse.seen[identity.toLowerCase()];
      if (last && Date.parse(now) - Date.parse(last) < SEEN_EVERY_MS) return false;
      pulse.seen[identity.toLowerCase()] = now;
    });
  }
}

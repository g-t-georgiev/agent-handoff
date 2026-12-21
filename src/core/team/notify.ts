// Notifications to the operator (docs/TEAM_ORCHESTRATION.md, phase 7).
//
// When work needs the operator (a task needs input, a budget stopped work, a
// sign-in waits for approval) or a standup is ready, the hub posts a short notice
// to the webhooks in hub policy (`notify`). A notice holds the project, channel,
// task id and title, never a task's text, results or files.
//
// Formats: json ({text, event, project, channel, task}), slack ({text}), discord
// ({content}) and ntfy (plain text), which covers Slack, Discord, ntfy and most
// chat tools. A webhook address may hold a token: give it in an environment
// variable (urlEnv) rather than in hub.json; either way it is never logged or
// printed, only the target's name or host.
//
// Each notice key (an event and the work it is about) is sent at most once per UTC
// day; keys sent today are kept in <data dir>/notified.json.

import fs from 'node:fs/promises';
import path from 'node:path';
import { hubPolicySchema, type NotifyEvent } from './schema.ts';

export interface Notice {
  event: NotifyEvent;
  /** One line, already free of contents. */
  text: string;
  project?: string;
  channel?: string;
  task?: { id: number; title: string };
  /** Sent once per UTC day per key; default: event, channel and task. */
  key?: string;
  /** Only the targets with these names (a web chat's member.notify). */
  targets?: string[];
}

export interface Delivery {
  /** The target's name, or its host. */
  target: string;
  ok: boolean;
  /** The HTTP status, or why it was not sent. */
  detail: string;
}

type Fetch = (url: string, init: RequestInit) => Promise<Response>;

export interface NotifyOptions {
  /** Where urlEnv addresses are read from (default: process.env). */
  environment?: Record<string, string | undefined>;
  fetch?: Fetch;
  /** Send even when the key was sent today, and to every target whatever events it takes (a test). */
  force?: boolean;
  now?: Date;
}

const TIMEOUT_MS = 5000;

/** The notification targets in hub policy; none when hub.json is missing or invalid. */
async function targetsIn(dataDir: string) {
  try {
    const parsed = hubPolicySchema.safeParse(JSON.parse(await fs.readFile(path.join(dataDir, 'hub.json'), 'utf8')));
    return parsed.success ? parsed.data.notify : [];
  } catch {
    return [];
  }
}

const shortTitle = (title: string) => (title.length > 80 ? `${title.slice(0, 80)}...` : title).replace(/\s+/g, ' ');

/** A notice's one line, for every format. */
export function noticeLine(notice: Notice): string {
  return `agent-handoff${notice.project ? ` · ${notice.project}` : ''}: ${notice.text}`;
}

/** Builds the request body for a target's format. */
export function noticeBody(
  format: 'json' | 'slack' | 'discord' | 'ntfy',
  notice: Notice,
): { body: string; type: string } {
  const line = noticeLine(notice);
  if (format === 'ntfy') return { body: line, type: 'text/plain' };
  if (format === 'slack') return { body: JSON.stringify({ text: line }), type: 'application/json' };
  if (format === 'discord') return { body: JSON.stringify({ content: line }), type: 'application/json' };
  return {
    body: JSON.stringify({
      text: line,
      event: notice.event,
      ...(notice.project ? { project: notice.project } : {}),
      ...(notice.channel ? { channel: notice.channel } : {}),
      ...(notice.task ? { task: { id: notice.task.id, title: shortTitle(notice.task.title) } } : {}),
    }),
    type: 'application/json',
  };
}

/** Whether a key may be sent today; records it when so. */
async function firstToday(dataDir: string, key: string, now: Date): Promise<boolean> {
  const day = now.toISOString().slice(0, 10);
  const file = path.join(dataDir, 'notified.json');
  let seen: Record<string, string> = {};
  try {
    seen = JSON.parse(await fs.readFile(file, 'utf8')) as Record<string, string>;
  } catch {
    // None yet.
  }
  if (seen[key] === day) return false;
  for (const [k, d] of Object.entries(seen)) if (d !== day) delete seen[k];
  seen[key] = day;
  await fs.mkdir(dataDir, { recursive: true });
  await fs.writeFile(file, `${JSON.stringify(seen)}\n`, { mode: 0o600 });
  return true;
}

/**
 * Sends a notice to every target that takes its event. Never throws: a target that
 * fails is reported in the result. Returns nothing sent when there are no targets
 * or the key was already sent today.
 */
export async function notifyOperator(
  dataDir: string,
  notice: Notice,
  options: NotifyOptions = {},
): Promise<Delivery[]> {
  const targets = (await targetsIn(dataDir)).filter(
    (t) =>
      (options.force || !t.events || t.events.includes(notice.event)) &&
      (!notice.targets || (t.name !== undefined && notice.targets.includes(t.name))),
  );
  if (!targets.length) return [];
  const key = notice.key ?? `${notice.event} ${notice.channel ?? ''} ${notice.task ? notice.task.id : ''}`.trim();
  if (!options.force && !(await firstToday(dataDir, key, options.now ?? new Date()).catch(() => true))) return [];
  const environment = options.environment ?? process.env;
  const fetchFn = options.fetch ?? fetch;
  const out: Delivery[] = [];
  for (const target of targets) {
    const url = target.url ?? environment[target.urlEnv!]?.trim();
    let host = target.name ?? '';
    if (!url) {
      out.push({ target: target.name ?? target.urlEnv!, ok: false, detail: `${target.urlEnv} is not set` });
      continue;
    }
    try {
      host ||= new URL(url).host;
    } catch {
      out.push({ target: target.name ?? target.urlEnv ?? 'target', ok: false, detail: 'not a valid address' });
      continue;
    }
    const { body, type } = noticeBody(target.format, notice);
    try {
      const response = await fetchFn(url, {
        method: 'POST',
        headers: { 'content-type': type },
        body,
        signal: AbortSignal.timeout(TIMEOUT_MS),
      });
      out.push({ target: host, ok: response.ok, detail: String(response.status) });
    } catch (error) {
      // The address is never part of what is reported.
      const why = (error as Error).name === 'TimeoutError' ? 'timed out' : 'could not be reached';
      out.push({ target: host, ok: false, detail: why });
    }
  }
  return out;
}

/** A task id and title, for a notice. */
export const taskOf = (task: { id: number; title: string }) => ({ id: task.id, title: shortTitle(task.title) });

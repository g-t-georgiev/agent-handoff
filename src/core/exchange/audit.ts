// The audit trail (docs/TEAM_ORCHESTRATION.md, phase 7): <data dir>/audit.jsonl,
// append-only, one line per thing that happened on the hub, with who and when.
//
//   task.post       a task was posted (and to whom)
//   task.state      a task moved (claimed, done, failed, needs input, ...)
//   task.review     a reviewer approved or rejected
//   run             a runner, remote runner or API worker ran work, and on which model
//   budget          work was not started for budget reasons
//   paths.claim     a member claimed repository paths for a task
//   paths.release   ... and let them go
//   config.apply    a team configuration was applied
//   sign-in         a live-link sign-in waits for approval
//   standup         a standup was posted
//   notify          a notice went to the operator's webhooks (targets and status only)
//
// Lines hold ids, names, states and short titles; never task text, results, files
// or keys. Some events also notify the operator (core/team/notify.ts).

import fs from 'node:fs/promises';
import path from 'node:path';
import { notifyOperator, type Notice, type NotifyOptions } from '../team/notify.ts';
import type { NotifyEvent } from '../team/schema.ts';

export const AUDIT_ACTIONS = [
  'task.post',
  'task.state',
  'task.review',
  'task.comment',
  'run',
  'budget',
  'paths.claim',
  'paths.release',
  'config.apply',
  'sign-in',
  'standup',
  'notify',
  'extension.pair',
  'extension.unpair',
  'operator.key',
  'operator.call',
  'backup',
  'person.invite',
  'person.sign-in',
  'person.end',
] as const;
export type AuditAction = (typeof AUDIT_ACTIONS)[number];

export interface AuditEntry {
  time: string;
  /** Who did it: an identity, the user, or agent-handoff itself. */
  actor: string;
  action: AuditAction;
  project?: string;
  channel?: string;
  kind?: 'message' | 'task';
  id?: number;
  /** One line: what happened. */
  text: string;
}

const file = (dataDir: string) => path.join(dataDir, 'audit.jsonl');

/** Notification options for tests; in use, process.env and fetch. */
let notifyOptions: NotifyOptions = {};
/** The options notices are sent with (tests set them). */
export const currentNotifyOptions = () => notifyOptions;
export const setNotifyOptions = (options: NotifyOptions) => {
  notifyOptions = options;
};

/**
 * Appends an entry to the audit trail and, with `notice`, tells the operator's
 * webhooks (recording what was sent). Never throws: the work it records goes on.
 */
export async function audit(
  dataDir: string,
  entry: Omit<AuditEntry, 'time'>,
  notice?: Omit<Notice, 'text'> & { text?: string; event: NotifyEvent },
): Promise<void> {
  const line: AuditEntry = { time: new Date().toISOString(), ...entry, text: entry.text.slice(0, 300) };
  try {
    await fs.mkdir(dataDir, { recursive: true });
    await fs.appendFile(file(dataDir), `${JSON.stringify(line)}\n`, { mode: 0o600 });
  } catch {
    // The trail is best effort; a full disk must not stop the board.
  }
  if (!notice) return;
  const sent = await notifyOperator(
    dataDir,
    {
      ...notice,
      text: notice.text ?? line.text,
      ...(entry.project && !notice.project ? { project: entry.project } : {}),
      ...(entry.channel && !notice.channel ? { channel: entry.channel } : {}),
    },
    notifyOptions,
  ).catch(() => []);
  if (!sent.length) return;
  const report = sent.map((d) => `${d.target} ${d.ok ? 'ok' : 'failed'} (${d.detail})`).join(', ');
  await fs
    .appendFile(
      file(dataDir),
      `${JSON.stringify({
        time: new Date().toISOString(),
        actor: 'agent-handoff',
        action: 'notify',
        ...(entry.project ? { project: entry.project } : {}),
        ...(entry.channel ? { channel: entry.channel } : {}),
        ...(entry.kind ? { kind: entry.kind } : {}),
        ...(entry.id !== undefined ? { id: entry.id } : {}),
        text: `${notice.event}: ${report}`.slice(0, 300),
      } satisfies AuditEntry)}\n`,
      { mode: 0o600 },
    )
    .catch(() => {});
}

export interface AuditQuery {
  since?: string;
  actions?: string[];
  actor?: string;
  channels?: string[];
  project?: string;
  limit?: number;
}

/** The trail, newest first, filtered. */
export async function readAudit(dataDir: string, query: AuditQuery = {}): Promise<AuditEntry[]> {
  const text = await fs.readFile(file(dataDir), 'utf8').catch(() => '');
  const out: AuditEntry[] = [];
  const actor = query.actor?.toLowerCase();
  for (const line of text.split('\n')) {
    if (!line.trim()) continue;
    let entry: AuditEntry;
    try {
      entry = JSON.parse(line) as AuditEntry;
    } catch {
      continue;
    }
    if (query.since && entry.time < query.since) continue;
    if (query.actions?.length && !query.actions.includes(entry.action)) continue;
    if (actor && entry.actor.toLowerCase() !== actor) continue;
    if (query.project || query.channels) {
      const inProject = query.project !== undefined && entry.project === query.project;
      const inChannel = entry.channel !== undefined && (query.channels ?? []).includes(entry.channel);
      if (!inProject && !inChannel) continue;
    }
    out.push(entry);
  }
  out.reverse();
  return query.limit ? out.slice(0, query.limit) : out;
}

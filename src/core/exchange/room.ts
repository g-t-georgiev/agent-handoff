// A team room: one exchange channel seen as a team at work. It gathers the
// channel's messages, tasks and files, works out who takes part (identities
// that may use the channel, plus everyone who posted), what each participant
// is doing, and sorts the tasks into board columns. Pure: it reads nothing
// itself, so the CLI, the server and tests all build rooms the same way.

import type { ExchangeFile, ExchangeMessage } from './exchange.ts';
import { ALL_CHANNELS, USER_NAME, type IdentityView, type RunAgent } from './identities.ts';
import { BOARD_ACTOR, type ExchangeTask, type TaskState } from './tasks.ts';
import type { RoutingEntry } from '../team/route.ts';
import { isStuck, OFFLINE_AFTER_MS, type Pulse, type Run } from './pulse.ts';

/** Board columns, in order, and the task states each one holds. */
export const BOARD_COLUMNS = [
  { id: 'backlog', title: 'Backlog', states: ['submitted'] },
  { id: 'progress', title: 'In progress', states: ['working'] },
  { id: 'input', title: 'Needs input', states: ['input-required'] },
  // Working tasks with an open review subtask (placed by boardOf, not by state).
  { id: 'review', title: 'In review', states: [] },
  { id: 'done', title: 'Done', states: ['completed'] },
  { id: 'closed', title: 'Closed', states: ['failed', 'canceled', 'rejected'] },
] as const satisfies ReadonlyArray<{ id: string; title: string; states: readonly TaskState[] }>;

/** One of {@link BOARD_COLUMNS}' ids. */
export type BoardColumnId = (typeof BOARD_COLUMNS)[number]['id'];

/** Suffix the live link adds to the name of a connector that proved no identity. */
export const UNVERIFIED_SUFFIX = ' (unverified)';

/**
 * How a participant takes part:
 * - `you`: the user at this computer;
 * - `cli`: an identity with a run config, woken by the runner;
 * - `connector`: an identity bound to a signed-in connector (claude.ai, ChatGPT, the Gemini app);
 * - `key`: an identity that signs in with its own key;
 * - `identity`: an identity with none of these yet;
 * - `unverified`: a connector that proved no identity;
 * - `agent`: a name that posted without an identity (a local agent over MCP).
 */
export type ParticipantKind = 'you' | 'cli' | 'connector' | 'key' | 'identity' | 'unverified' | 'agent';

/**
 * What a participant is doing: working on a task (reviewing, when it is a review),
 * stuck (its run stopped beating), with work waiting for it, idle, or offline
 * (its runner checked in before but not for a while).
 */
export type ParticipantStatus = 'working' | 'reviewing' | 'stuck' | 'waiting' | 'idle' | 'offline';

/** Someone in a team room. */
export interface Participant {
  name: string;
  kind: ParticipantKind;
  /** Whether the name belongs to an identity (verified on the live link). */
  identity: boolean;
  /** The CLI agent the runner starts for it. */
  agent?: RunAgent;
  /** The runner lets it edit files in its folder. */
  write?: boolean;
  /** It posted over the live link. */
  remote?: boolean;
  /** Its identity's trust, when above remote: its live-link work wakes agents like the user's. */
  trust?: 'peer' | 'owner';
  status: ParticipantStatus;
  /** The task it works on now (the latest, when several). */
  current?: { id: number; title: string };
  /** Open tasks meant for it or owned by it. */
  openTasks: number;
  /** Messages addressed to it that it has not acknowledged. */
  unread: number;
  /** Messages it posted. */
  messages: number;
  /** When it last posted or changed a task. */
  lastSeen?: string;
  /** When its runner last checked in or beat. */
  checkedIn?: string;
}

/** A channel's tasks by board column. */
export type Board = Record<BoardColumnId, ExchangeTask[]>;

/** Everything the team room shows for one channel. */
export interface TeamRoom {
  channel: string;
  participants: Participant[];
  board: Board;
  /** The latest messages, oldest first. */
  messages: ExchangeMessage[];
  /** Older messages left out of {@link messages}. */
  earlier: number;
  files: ExchangeFile[];
  /** The latest model runs (core/team/route.ts), oldest first. */
  routing?: RoutingEntry[];
  /** Agents running now, and runs that ended in the last hour (core/exchange/pulse.ts). */
  runs?: Run[];
  /** Repository paths agents claimed for the tasks they work on (core/team/areas.ts). */
  claims?: Array<{ identity: string; task: number; paths: string[]; time: string }>;
}

/** A channel in the list of team rooms. */
export interface RoomSummary {
  channel: string;
  messages: number;
  files: number;
  openTasks: number;
  /** Tasks in progress. */
  working: number;
  /** Latest message or task change. */
  lastActivity?: string;
}

const lower = (name: string) => name.trim().toLowerCase();
const later = (a: string | undefined, b: string | undefined) => (!a ? b : !b ? a : a > b ? a : b);
const isOpen = (task: ExchangeTask) => !['completed', 'failed', 'canceled', 'rejected'].includes(task.state);

/** Sorts tasks into board columns, newest change first in each. */
export function boardOf(tasks: ExchangeTask[]): Board {
  const board = Object.fromEntries(BOARD_COLUMNS.map((c) => [c.id, [] as ExchangeTask[]])) as Board;
  for (const task of tasks) {
    const column =
      task.inReview !== undefined
        ? BOARD_COLUMNS.find((c) => c.id === 'review')
        : BOARD_COLUMNS.find((c) => (c.states as readonly TaskState[]).includes(task.state));
    if (column) board[column.id].push(task);
  }
  for (const column of BOARD_COLUMNS) board[column.id].sort((a, b) => b.updated.localeCompare(a.updated));
  return board;
}

function kindOf(identity: IdentityView): ParticipantKind {
  if (identity.run) return 'cli';
  if (identity.clients.length) return 'connector';
  if (identity.hasKey) return 'key';
  return 'identity';
}

/** Whether an identity may use a channel. */
const reaches = (identity: IdentityView, channel: string) =>
  identity.channels.includes(ALL_CHANNELS) || identity.channels.map(lower).includes(lower(channel));

/** Input of {@link buildRoom}: what the exchange holds for one channel. */
export interface RoomInput {
  channel: string;
  /** Every message of the channel, oldest first. */
  messages: ExchangeMessage[];
  tasks: ExchangeTask[];
  files: ExchangeFile[];
  identities: IdentityView[];
  /** How many of the latest messages to keep (default 300). */
  keep?: number;
  /** What is running now (core/exchange/pulse.ts). */
  pulse?: Pulse;
  claims?: TeamRoom['claims'];
  /** The time to judge heartbeats and check-ins against (tests). */
  now?: number;
}

/** Builds a team room from a channel's messages, tasks and files and the identities. */
export function buildRoom(input: RoomInput): TeamRoom {
  const people = new Map<string, Participant>();
  const add = (name: string, init: Omit<Participant, 'status' | 'openTasks' | 'unread' | 'messages'>) => {
    const key = lower(name);
    const existing = people.get(key);
    if (existing) return existing;
    const made: Participant = { ...init, status: 'idle', openTasks: 0, unread: 0, messages: 0 };
    people.set(key, made);
    return made;
  };
  const find = (name: string): Participant => {
    const key = lower(name);
    const known = people.get(key);
    if (known) return known;
    if (key === USER_NAME) return add(USER_NAME, { name: USER_NAME, kind: 'you', identity: false });
    const unverified = name.endsWith(UNVERIFIED_SUFFIX);
    return add(name, { name, kind: unverified ? 'unverified' : 'agent', identity: false });
  };

  add(USER_NAME, { name: USER_NAME, kind: 'you', identity: false });
  for (const identity of input.identities) {
    if (!reaches(identity, input.channel)) continue;
    add(identity.name, {
      name: identity.name,
      kind: kindOf(identity),
      identity: true,
      ...(identity.trust === 'remote' ? {} : { trust: identity.trust }),
      ...(identity.run ? { agent: identity.run.agent, write: identity.run.write } : {}),
    });
  }

  for (const message of input.messages) {
    // The board's own notices (a budget reached) still count as unread for their target.
    const sender = message.from === BOARD_ACTOR ? undefined : find(message.from);
    if (sender) {
      sender.messages++;
      sender.lastSeen = later(sender.lastSeen, message.time);
      if (message.remote) sender.remote = true;
    }
    if (message.to) {
      const target = find(message.to);
      if (!message.ackedBy?.some((by) => lower(by) === lower(target.name))) target.unread++;
    }
  }

  const currentSince = new Map<Participant, string>();
  for (const task of input.tasks) {
    // The board itself (review tasks, moves it makes) is not a participant.
    if (task.from !== BOARD_ACTOR) find(task.from);
    for (const event of task.history) {
      if (event.by === BOARD_ACTOR) continue;
      const actor = find(event.by);
      actor.lastSeen = later(actor.lastSeen, event.time);
    }
    if (!isOpen(task)) continue;
    const holder = task.owner ?? task.to;
    if (!holder) continue;
    const participant = find(holder);
    participant.openTasks++;
    if (task.state !== 'working' || !task.owner) continue;
    const since = currentSince.get(participant);
    if (since === undefined || task.updated > since) {
      participant.current = { id: task.id, title: task.title };
      currentSince.set(participant, task.updated);
    }
  }

  // Live runs come first: what the runner says beats what the board last heard.
  const now = input.now ?? Date.now();
  const running = new Set<Participant>();
  for (const run of Object.values(input.pulse?.runs ?? {})) {
    if (run.ended) continue;
    const participant = find(run.identity);
    const task = run.kind === 'task' ? input.tasks.find((t) => t.id === run.id) : undefined;
    if (task) participant.current = { id: task.id, title: task.title };
    participant.status = isStuck(run, now) ? 'stuck' : task?.reviewOf !== undefined ? 'reviewing' : 'working';
    running.add(participant);
  }
  for (const [name, time] of Object.entries(input.pulse?.seen ?? {})) {
    const participant = people.get(name);
    if (participant) participant.checkedIn = time;
  }
  for (const participant of people.values()) {
    if (running.has(participant)) continue;
    const reviewing =
      participant.current && input.tasks.find((t) => t.id === participant.current!.id)?.reviewOf !== undefined;
    if (participant.current) participant.status = reviewing ? 'reviewing' : 'working';
    else if (participant.checkedIn && now - Date.parse(participant.checkedIn) > OFFLINE_AFTER_MS) {
      participant.status = 'offline';
    } else if (participant.openTasks || participant.unread) participant.status = 'waiting';
  }

  const order: Record<ParticipantKind, number> = {
    you: 0,
    cli: 1,
    connector: 1,
    key: 1,
    identity: 1,
    agent: 2,
    unverified: 3,
  };
  const participants = [...people.values()].sort(
    (a, b) => order[a.kind] - order[b.kind] || a.name.localeCompare(b.name),
  );
  const keep = input.keep ?? 300;
  const earlier = Math.max(0, input.messages.length - keep);
  return {
    channel: input.channel,
    participants,
    board: boardOf(input.tasks),
    messages: input.messages.slice(earlier),
    earlier,
    files: input.files,
    ...(input.pulse && Object.keys(input.pulse.runs).length ? { runs: Object.values(input.pulse.runs) } : {}),
    ...(input.claims?.length ? { claims: input.claims } : {}),
  };
}

/** Sums up a channel for the list of team rooms. */
export function summarizeRoom(
  channel: { channel: string; messages: number; files: number },
  lastMessage: ExchangeMessage | undefined,
  tasks: ExchangeTask[],
): RoomSummary {
  let lastActivity = lastMessage?.time;
  for (const task of tasks) lastActivity = later(lastActivity, task.updated);
  return {
    ...channel,
    openTasks: tasks.filter(isOpen).length,
    working: tasks.filter((t) => t.state === 'working').length,
    ...(lastActivity ? { lastActivity } : {}),
  };
}

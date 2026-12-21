// `room`: exchange channels seen as team rooms (core/exchange/room.ts): who
// takes part, what each is doing, the task board by column, and the chat.
// The UI's Teams tab shows the same data.

import { checkChannel, Exchange, ExchangeError, type ExchangeMessage } from '../../core/exchange/exchange.ts';
import { Identities } from '../../core/exchange/identities.ts';
import { buildRoom, summarizeRoom, type RoomSummary, type TeamRoom } from '../../core/exchange/room.ts';
import { TaskBoard } from '../../core/exchange/tasks.ts';
import type { Environment } from '../../core/index.ts';
import { NotFoundError, UsageError } from './errors.ts';
import { readRouting } from '../../core/team/route.ts';
import { activeClaims } from '../../core/team/areas.ts';
import { PulseStore } from '../../core/exchange/pulse.ts';

/** How many of the latest model runs a room shows. */
const ROUTING_SHOWN = 100;

const ROOM_USAGE = [
  'Use:',
  '  agent-handoff room                  The team rooms (one per exchange channel)',
  '  agent-handoff room <channel>        Its participants, board and latest messages',
  '  agent-handoff room create <name>    A new, empty room',
].join('\n');

export interface RoomInput {
  /** `create`, or a channel name to show. Omitted: list the rooms. */
  action?: string;
  /** The room to create. */
  name?: string;
  /** With a room: how many of the latest messages to include (default 300). */
  keep?: number;
}

export type RoomResult = { rooms: RoomSummary[] } | { room: TeamRoom; created?: boolean };

/** Every message of a channel, oldest first; read() returns a page at a time. */
async function allMessages(exchange: Exchange, channel: string): Promise<ExchangeMessage[]> {
  const out: ExchangeMessage[] = [];
  for (;;) {
    const page = await exchange.read(channel, out.at(-1)?.id ?? 0);
    if (!page.length) return out;
    out.push(...page);
  }
}

async function loadRoom(env: Environment, exchange: Exchange, channel: string, keep?: number): Promise<TeamRoom> {
  const [messages, tasks, files, identities, routing, pulse, claims] = await Promise.all([
    allMessages(exchange, channel),
    new TaskBoard(exchange).list(channel),
    exchange.files(channel),
    new Identities(env).list(),
    readRouting(exchange, channel),
    new PulseStore(exchange).read(channel),
    activeClaims(exchange, [channel]),
  ]);
  const room = buildRoom({
    channel,
    messages,
    tasks,
    files,
    identities: identities.identities,
    pulse,
    claims: claims.map(({ identity, task, paths, time }) => ({ identity, task, paths, time })),
    ...(keep !== undefined ? { keep } : {}),
  });
  return routing.length ? { ...room, routing: routing.slice(-ROUTING_SHOWN) } : room;
}

/** `room [channel]` and `room create <name>`. */
export async function roomCommand(env: Environment, input: RoomInput = {}): Promise<RoomResult> {
  const exchange = new Exchange(env);
  const keep = input.keep;
  if (keep !== undefined && !(Number.isInteger(keep) && keep >= 1 && keep <= 5000)) {
    throw new UsageError('--keep is 1 to 5000 messages.');
  }
  try {
    const channels = await exchange.channels();
    if (!input.action) {
      const board = new TaskBoard(exchange);
      const rooms = await Promise.all(
        channels.map(async (c) => {
          const latest = c.messages ? (await allMessages(exchange, c.channel)).at(-1) : undefined;
          return summarizeRoom(c, latest, await board.list(c.channel));
        }),
      );
      return { rooms };
    }
    if (input.action === 'create') {
      if (!input.name) throw new UsageError(ROOM_USAGE);
      const channel = checkChannel(input.name);
      if (channels.some((c) => c.channel === channel)) throw new UsageError(`A room named ${channel} exists.`);
      await exchange.ensureChannel(channel);
      return { room: await loadRoom(env, exchange, channel, keep), created: true };
    }
    const channel = checkChannel(input.action);
    if (!channels.some((c) => c.channel === channel)) {
      throw new NotFoundError(`No room ${channel}. Make one with: agent-handoff room create ${channel}`);
    }
    return { room: await loadRoom(env, exchange, channel, keep) };
  } catch (error) {
    throw error instanceof ExchangeError ? new UsageError(error.message) : error;
  }
}

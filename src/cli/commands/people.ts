// People on a team (docs/TEAM_ORCHESTRATION.md, section 9.5), as commands:
//
//   person invite <project> <member> [--hours <n>]   a one-time link for a member of kind person
//   person list                                      people, their passkeys, sessions and invites
//   person end <identity>                            ends their sessions at once
//   person remove <identity>                         ends their sessions and deletes their passkeys
//
// and what a signed-in person does in the team app the hub serves them (mcp/people-http.ts):
// read the rooms of their teams, chat, comment, and work on tasks as the board allows a
// remote agent. These take the person, worked out from today's team configurations, so
// a person never reaches another team's room, setup, keys or hub policy.

import { Exchange, ExchangeError, type ExchangeMessage } from '../../core/exchange/exchange.ts';
import { Identities } from '../../core/exchange/identities.ts';
import type { TeamRoom } from '../../core/exchange/room.ts';
import { TaskBoard, type Actor, type ExchangeTask } from '../../core/exchange/tasks.ts';
import type { Environment } from '../../core/index.ts';
import { loadTeams } from '../../core/team/brief.ts';
import {
  INVITE_HOURS,
  PeopleError,
  PeopleStore,
  personIn,
  type Person,
  type PersonView,
} from '../../core/team/people.ts';
import { UsageError } from './errors.ts';
import { roomCommand } from './room.ts';
import { briefCommand, type BriefResult } from './brief.ts';
import { taskCommand, type TaskInput, type TaskResult } from './tasks.ts';
import { hubAddressFile as coreAddressFile, recordedHubAddress } from '../../core/team/people.ts';
import { teamsForChannel, type AppliedView } from './team.ts';

export const PERSON_USAGE = [
  'Use:',
  '  agent-handoff person invite <project> <member> [--hours <n>]   A one-time link to the team app (72 hours)',
  '  agent-handoff person list',
  '  agent-handoff person end <identity>      End their sessions now',
  '  agent-handoff person remove <identity>   End their sessions and delete their passkeys',
].join('\n');

export interface PersonInput {
  action?: string;
  project?: string;
  member?: string;
  identity?: string;
  hours?: number;
  /** The hub's address, when it was not recorded by `hub serve`. */
  url?: string;
}

export type PersonResult =
  | {
      action: 'invite';
      project: string;
      member: string;
      identity: string;
      expires: string;
      link?: string;
      path: string;
      token: string;
    }
  | { action: 'list'; people: PersonView[] }
  | { action: 'end' | 'remove'; identity: string; sessions: number; passkeys: number };

/** Where `hub serve` records the address people open (mcp/http.ts). */
export const hubAddressFile = (env: Environment) => coreAddressFile(env.dataDir);

/** The address people reach the hub at, as `hub serve` recorded it. */
export const hubAddress = (env: Environment) => recordedHubAddress(env.dataDir);

const people = <T>(run: () => Promise<T>) =>
  run().catch((error: unknown) => {
    throw error instanceof PeopleError || error instanceof ExchangeError ? new UsageError(error.message) : error;
  });

/** `person invite|list|end|remove`: the operator's side. */
export async function personCommand(env: Environment, input: PersonInput): Promise<PersonResult> {
  const store = new PeopleStore(env);
  switch (input.action) {
    case 'invite': {
      if (!input.project || !input.member) throw new UsageError(PERSON_USAGE);
      const { token, identity, expires } = await people(() =>
        store.invite(input.project!, input.member!, input.hours ?? INVITE_HOURS),
      );
      // The token goes after #, so it never reaches a server log or a Referer header.
      const where = `/team/#invite=${token}`;
      const base = (input.url ?? (await hubAddress(env)))?.replace(/\/+$/, '');
      return {
        action: 'invite',
        project: input.project,
        member: input.member,
        identity,
        expires,
        path: where,
        token,
        ...(base ? { link: `${base}${where}` } : {}),
      };
    }
    case 'list':
    case undefined:
      return { action: 'list', people: await store.list((await loadTeams(env)).teams) };
    case 'end':
    case 'remove': {
      if (!input.identity) throw new UsageError(PERSON_USAGE);
      const result = await store.end(input.identity, input.action === 'remove');
      if (!result.sessions && !result.passkeys) {
        // Nothing ended: fine for a person who is not signed in, but not for a mistyped name.
        const known = await store.list((await loadTeams(env)).teams);
        if (!known.some((p) => p.identity.toLowerCase() === input.identity!.toLowerCase()))
          throw new UsageError(`No person signs in as ${input.identity}; person list shows who does.`);
      }
      return { action: input.action, identity: input.identity, ...result };
    }
    default:
      throw new UsageError(PERSON_USAGE);
  }
}

// ---- mentions and comments ----

/**
 * Who `@word`s in a text name, as exchange names: a team member's name means its identity;
 * identities and "user" are taken as they are. Unknown words are left alone.
 */
export async function mentionsIn(env: Environment, channel: string, text: string): Promise<string[]> {
  const words = [...text.matchAll(/(?:^|[\s(])@([A-Za-z0-9][\w.-]{0,39})/g)].map((m) =>
    m[1]!.replace(/[.,;:!?]+$/, ''),
  );
  if (!words.length) return [];
  const teams = (await loadTeams(env).catch(() => ({ teams: [] }))).teams.filter((t) =>
    t.effective.channels.includes(channel),
  );
  const identities = (await new Identities(env).list()).identities.map((i) => i.name);
  const out: string[] = [];
  for (const word of words) {
    const lower = word.toLowerCase();
    let name: string | undefined;
    for (const team of teams) {
      const member = Object.entries(team.effective.members).find(([m]) => m.toLowerCase() === lower);
      if (member) name = member[1].identity;
    }
    name ??= identities.find((i) => i.toLowerCase() === lower) ?? (lower === 'user' ? 'user' : undefined);
    if (name && !out.some((o) => o.toLowerCase() === name.toLowerCase())) out.push(name);
  }
  return out.slice(0, 5);
}

/**
 * Comments on a task. Each participant it mentions with @name also gets a message
 * addressed to them, which wakes an agent the way `send --to` does.
 */
export async function commentOnTask(
  env: Environment,
  channel: string,
  actor: Actor,
  id: number,
  text: string,
): Promise<ExchangeTask> {
  const exchange = new Exchange(env);
  const task = await new TaskBoard(exchange).comment(channel, actor, id, text);
  for (const to of await mentionsIn(env, channel, text)) {
    if (to.toLowerCase() === actor.name.toLowerCase()) continue;
    await exchange.post(
      channel,
      actor.name,
      `On task #${id} "${task.title.slice(0, 80)}": ${text.trim()}`.slice(0, 8000),
      {
        to,
        ...(actor.remote ? { remote: true, verified: Boolean(actor.verified) } : {}),
      },
    );
  }
  return task;
}

// ---- the person's side ----

/** The person an identity is today, from the applied team configurations. */
export async function personOf(env: Environment, identity: string): Promise<Person> {
  return personIn((await loadTeams(env)).teams, identity);
}

const actorOf = (person: Person): Actor => ({ name: person.identity, remote: true, verified: true });

function inChannel(person: Person, channel: unknown): string {
  if (typeof channel !== 'string' || !person.channels.includes(channel)) {
    throw new UsageError('That room is not one of your teams.');
  }
  return channel;
}

/** What the team app shows a signed-in person about themselves. */
export function personMe(person: Person) {
  return { identity: person.identity, teams: person.teams, channels: person.channels };
}

/** A room of one of the person's teams. */
export async function personRoom(env: Environment, person: Person, channel: string): Promise<TeamRoom> {
  const result = await roomCommand(env, { action: inChannel(person, channel) });
  if (!('room' in result) || !result.room) throw new UsageError('No such room.');
  return result.room;
}

/** The configurations of the person's teams in a room: roster, roles, tiers (no keys exist in them). */
export async function personTeams(env: Environment, person: Person, channel: string): Promise<AppliedView[]> {
  const projects = new Set(person.teams.map((t) => t.project));
  return (await teamsForChannel(env, inChannel(person, channel))).filter((t) => projects.has(t.project));
}

/** Chat as the person. "@name" at the start addresses an agent and wakes it; otherwise it wakes nobody. */
export async function personSend(
  env: Environment,
  person: Person,
  input: { channel?: unknown; text?: unknown; to?: unknown; replyTo?: unknown },
): Promise<ExchangeMessage> {
  const channel = inChannel(person, input.channel);
  if (typeof input.text !== 'string' || !input.text.trim()) throw new UsageError('The message is empty.');
  const to =
    typeof input.to === 'string' && input.to
      ? input.to
      : (await mentionsIn(env, channel, input.text)).find((n) => n.toLowerCase() !== person.identity.toLowerCase());
  return people(() =>
    new Exchange(env).post(channel, person.identity, input.text as string, {
      remote: true,
      verified: true,
      ...(to ? { to } : {}),
      ...(typeof input.replyTo === 'number' ? { replyTo: input.replyTo } : {}),
    }),
  );
}

/** A web chat's brief, for a person on that project (they may run the chat). */
export async function personBrief(
  env: Environment,
  person: Person,
  project: string,
  member: string,
  query: URLSearchParams,
): Promise<BriefResult> {
  if (!person.teams.some((t) => t.project === project)) throw new UsageError('That project is not one of your teams.');
  return briefCommand(env, {
    project,
    member,
    ...(query.get('task') ? { task: query.get('task')! } : {}),
    ...(query.get('channel') ? { channel: query.get('channel')! } : {}),
  });
}

/** Task actions a person may take: as any remote agent, plus posting when their team allows it. */
const PERSON_ACTIONS = ['list', 'show', 'tree', 'post', 'claim', 'progress', 'done', 'update', 'review', 'comment'];

export async function personTask(env: Environment, person: Person, input: TaskInput): Promise<TaskResult> {
  const channel = inChannel(person, input.channel);
  if (!input.action || !PERSON_ACTIONS.includes(input.action)) throw new UsageError('People cannot do that here.');
  if (input.action === 'post' && !person.teams.some((t) => t.mayPost && t.channels.includes(channel))) {
    throw new UsageError('Your team does not let you create tasks ("mayPost" in its configuration).');
  }
  return taskCommand(env, { ...input, channel }, actorOf(person));
}

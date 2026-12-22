// The team app the hub serves to people (docs/TEAM_ORCHESTRATION.md, sections 9.1 and 9.5):
//
//   GET  /team/                    the app (the same UI bundle; it runs in people mode here)
//   GET  /assets/*                 its files
//   POST /team/api/invite          { token }  what an invite is for
//   POST /team/api/register/options  { token }  options for making a passkey
//   POST /team/api/register        { token, credential }  keeps the passkey, starts a session
//   POST /team/api/sign-in/options   options for signing in with a passkey
//   POST /team/api/sign-in         { credential }  starts a session
//   POST /team/api/sign-out
//   GET  /team/api/me              the person and their teams
//   GET  /team/api/rooms/<channel> a room of one of their teams
//   GET  /team/api/teams?channel=  their teams' configurations in that room
//   POST /team/api/send            { channel, text, to?, replyTo? }
//   POST /team/api/task            TaskInput: list, show, tree, post (mayPost), claim, progress,
//                                  done, update, review, comment, as the board allows a remote agent
//   GET  /team/api/teams/<project>/work-brief/<member>?task=&channel=  a web chat's brief, in their projects
//   GET  /team/api/events          their rooms' changes as Server-Sent Events
//
// Sessions ride in a cookie (HttpOnly, SameSite=Strict, Path=/team, Secure on https).
// Every request under /team/api must come from the hub's own origin. Nothing here
// reaches setup, keys, identities, hub policy or another team's rooms.

import type { Environment } from '../core/index.ts';
import { eventStreamResponse } from '../core/exchange/event-stream.ts';
import type { Caller } from '../core/exchange/identities.ts';
import type { ExchangeEvent, ExchangeWatcher } from '../core/exchange/watch.ts';
import { PeopleError, PeopleStore, SESSION_HOURS, type Person } from '../core/team/people.ts';
import { PasskeyError } from '../core/team/webauthn.ts';
import { NotFoundError, UsageError } from '../cli/commands/errors.ts';
import {
  personBrief,
  personMe,
  personOf,
  personRoom,
  personSend,
  personTask,
  personTeams,
} from '../cli/commands/people.ts';
import type { TaskInput } from '../cli/commands/tasks.ts';

export const SESSION_COOKIE = 'ah_session';
const RP_NAME = 'agent-handoff team';

export interface PeopleRoutesOptions {
  env: Environment;
  /** Origins people may use: the hub's public address and its local ones. */
  origins: Set<string>;
  /** Rate limits: returns seconds to wait, or 0. */
  limit: (key: string, auth: boolean) => number;
  watcher: ExchangeWatcher;
  /** What a caller may see of an event (mcp/http.ts). */
  select: (caller: Caller, event: ExchangeEvent) => ExchangeEvent | undefined;
  /** The built UI's files (Bun), when the hub serves the app. */
  ui?: (pathname: string) => Promise<Response | undefined>;
  now?: () => number;
}

const json = (value: unknown, status = 200, headers: Record<string, string> = {}) =>
  new Response(JSON.stringify(value), {
    status,
    headers: { 'content-type': 'application/json', 'cache-control': 'no-store', ...headers },
  });
const fail = (status: number, message: string) => json({ error: message }, status);

const PAGE_HEADERS = {
  'content-security-policy':
    "default-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; frame-ancestors 'none'; base-uri 'none'; form-action 'self'",
  'x-frame-options': 'DENY',
  'referrer-policy': 'no-referrer',
  'x-content-type-options': 'nosniff',
};

function cookieOf(request: Request): string | undefined {
  for (const part of (request.headers.get('cookie') ?? '').split(';')) {
    const [name, ...value] = part.trim().split('=');
    if (name === SESSION_COOKIE) return value.join('=');
  }
  return undefined;
}

/** The site a passkey is for: the origin's host name, which may not be an IP address. */
function siteOf(origin: string): { origin: string; rpId: string } {
  const host = new URL(origin).hostname;
  if (/^[\d.]+$/.test(host) || host.includes(':') || host.startsWith('[')) {
    throw new PasskeyError(
      'Passkeys need a name, not an IP address: open the team app at localhost or the hub address.',
    );
  }
  return { origin, rpId: host };
}

async function body(request: Request): Promise<Record<string, unknown>> {
  if (Number(request.headers.get('content-length') ?? 0) > 65_536) {
    throw new UsageError('Request too large.');
  }
  try {
    const value = (await request.json()) as unknown;
    return value && typeof value === 'object' && !Array.isArray(value) ? (value as Record<string, unknown>) : {};
  } catch {
    throw new UsageError('Body must be JSON.');
  }
}

export function createPeopleRoutes(options: PeopleRoutesOptions) {
  const store = new PeopleStore(options.env, options.now ? { now: options.now } : {});
  const env = options.env;

  const cookie = (token: string, origin: string) =>
    `${SESSION_COOKIE}=${token}; Path=/team; HttpOnly; SameSite=Strict; Max-Age=${SESSION_HOURS * 3600}${origin.startsWith('https:') ? '; Secure' : ''}`;
  const clearCookie = `${SESSION_COOKIE}=; Path=/team; HttpOnly; SameSite=Strict; Max-Age=0`;

  async function api(request: Request, route: string): Promise<{ response: Response; who?: string }> {
    const origin = request.headers.get('origin');
    // Same-origin only: browsers send Origin on POST and on fetch with credentials.
    if (request.method !== 'GET' || origin) {
      if (!origin || !options.origins.has(origin))
        return { response: fail(403, 'Open the team app at the hub address.') };
    }
    const auth = ['invite', 'register/options', 'register', 'sign-in/options', 'sign-in'].includes(route);
    if (auth && request.method === 'POST') {
      const wait = options.limit('people-auth', true);
      if (wait) return { response: fail(429, 'Too many sign-in attempts; wait a minute.') };
      const input = await body(request);
      const token = typeof input.token === 'string' ? input.token : '';
      switch (route) {
        case 'invite': {
          const invite = await store.inviteFor(token);
          return {
            response: invite
              ? json(invite)
              : fail(404, 'This invite is used, expired or unknown; ask the operator for a new one.'),
          };
        }
        case 'register/options':
          return {
            response: json(await store.registrationOptions(token, { id: siteOf(origin!).rpId, name: RP_NAME })),
          };
        case 'register': {
          const site = siteOf(origin!);
          const done = await store.register(token, input.credential as never, site);
          return {
            response: json({ identity: done.identity, expires: done.expires }, 200, {
              'set-cookie': cookie(done.session, site.origin),
            }),
            who: done.identity,
          };
        }
        case 'sign-in/options':
          return { response: json(await store.signInOptions(siteOf(origin!).rpId)) };
        case 'sign-in': {
          const site = siteOf(origin!);
          const done = await store.signIn(input.credential as never, site);
          return {
            response: json({ identity: done.identity, expires: done.expires }, 200, {
              'set-cookie': cookie(done.session, site.origin),
            }),
            who: done.identity,
          };
        }
      }
    }
    const token = cookieOf(request);
    if (route === 'sign-out' && request.method === 'POST') {
      if (token) await store.signOut(token);
      return { response: json({ ok: true }, 200, { 'set-cookie': clearCookie }) };
    }
    const session = await store.session(token);
    if (!session) return { response: fail(401, 'Sign in with your passkey.') };
    const wait = options.limit(`person:${session.identity.toLowerCase()}`, false);
    if (wait) return { response: fail(429, 'Too many requests.'), who: session.identity };
    const person: Person = await personOf(env, session.identity);
    if (!person.teams.length)
      return { response: fail(403, 'You are on no team on this hub now.'), who: session.identity };
    const who = session.identity;
    const url = new URL(request.url);

    if (request.method === 'GET' && route === 'me')
      return { response: json({ ...personMe(person), expires: session.expires }), who };
    const room = /^rooms\/([^/]+)$/.exec(route);
    if (request.method === 'GET' && room) {
      return { response: json({ room: await personRoom(env, person, decodeURIComponent(room[1]!)) }), who };
    }
    if (request.method === 'GET' && route === 'teams') {
      return {
        response: json({ applied: await personTeams(env, person, url.searchParams.get('channel') ?? '') }),
        who,
      };
    }
    const workBrief = /^teams\/([^/]+)\/work-brief\/([^/]+)$/.exec(route);
    if (request.method === 'GET' && workBrief) {
      return {
        response: json(
          await personBrief(
            env,
            person,
            decodeURIComponent(workBrief[1]!),
            decodeURIComponent(workBrief[2]!),
            url.searchParams,
          ),
        ),
        who,
      };
    }
    if (request.method === 'POST' && route === 'send')
      return { response: json(await personSend(env, person, await body(request))), who };
    if (request.method === 'POST' && route === 'task') {
      return { response: json(await personTask(env, person, (await body(request)) as TaskInput)), who };
    }
    if (request.method === 'GET' && route === 'events') {
      const caller: Caller = { name: person.identity, identity: person.identity, channels: person.channels };
      return {
        response: eventStreamResponse(options.watcher, {
          signal: request.signal,
          select: (event) => options.select(caller, event),
          // Teams or rights may have changed: the page reconnects and asks again.
          endOn: (event) => event.type === 'identities',
        }),
        who,
      };
    }
    return { response: fail(404, 'Not found.'), who };
  }

  /** Answers /team and /assets requests; undefined for anything else. */
  return async function handle(request: Request, url: URL): Promise<{ response: Response; who?: string } | undefined> {
    const { pathname } = url;
    if (pathname.startsWith('/team/api/')) {
      try {
        return await api(request, pathname.slice('/team/api/'.length));
      } catch (error) {
        if (error instanceof NotFoundError) return { response: fail(404, error.message) };
        if (error instanceof UsageError || error instanceof PeopleError || error instanceof PasskeyError) {
          return { response: fail(400, error.message) };
        }
        throw error;
      }
    }
    if (request.method !== 'GET' && request.method !== 'HEAD') return undefined;
    if (pathname === '/team') return { response: new Response(null, { status: 308, headers: { location: '/team/' } }) };
    if (pathname === '/team/' || pathname.startsWith('/assets/')) {
      const file = options.ui ? await options.ui(pathname === '/team/' ? '/index.html' : pathname) : undefined;
      if (!file) return { response: fail(404, 'The team app is not built into this hub.') };
      const headers = new Headers(file.headers);
      for (const [k, v] of Object.entries(PAGE_HEADERS)) headers.set(k, v);
      if (pathname === '/team/') headers.set('cache-control', 'no-store');
      return { response: new Response(file.body, { status: file.status, headers }) };
    }
    return undefined;
  };
}

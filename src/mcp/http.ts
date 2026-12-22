// `mcp serve --http`: agent-handoff's MCP server over Streamable HTTP, for MCP
// clients that cannot start a local command: claude.ai custom connectors and
// ChatGPT connectors, reached through a tunnel the user runs themselves.
//
// It is a fetch-style handler (Request in, Response out), so Bun serves it in
// the CLI and tests call it directly. Defences, in order:
//
//   1. Host and Origin allowlist: only this machine's addresses and the public
//      URL given with --public-url; browsers on other sites are refused, which
//      also blocks DNS rebinding.
//   2. Rate limits per client and for the sign-in routes.
//   3. Bearer tokens on /mcp: OAuth (oauth.ts), an agent identity's own key
//      (core/exchange/identities.ts), or a static token from the
//      AGENT_HANDOFF_MCP_TOKEN environment variable. An identity, or a
//      connector bound to one, reaches only its channels.
//   4. Only the exchange tools (core/exchange): messages and files in their
//      own folder. Nothing that reads this computer; text going out redacted.
//   5. Every request logged locally (method, path, status, client, tool; never
//      bodies, tokens or query strings).
//
// Besides /mcp and the sign-in routes it answers:
//
//   GET /health   { ok, version } for a host's checks; no sign-in, no contents
//   GET /events   exchange changes as Server-Sent Events, signed in like /mcp,
//                 narrowed to the caller's channels (names only, never contents)
//   /team/...     the team app for people on a team, signed in with a passkey
//                 (people-http.ts)

import { createHash, timingSafeEqual } from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import { WebStandardStreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js';
import type { Environment } from '../core/index.ts';
import { eventStreamResponse, jsonStreamResponse } from '../core/exchange/event-stream.ts';
import { ALL_CHANNELS, Identities, KEY_PREFIX, mayUse, type Caller } from '../core/exchange/identities.ts';
import { sharedWatcher, type ExchangeEvent, type ExchangeWatcher } from '../core/exchange/watch.ts';
import { OAuthServer, type ApprovalRequest } from './oauth.ts';
import { audit } from '../core/exchange/audit.ts';
import { createHandoffMcpServer } from './server.ts';
import { createExtensionRoutes } from './extension-http.ts';
import { createPeopleRoutes } from './people-http.ts';
import { VERSION_HEADER } from '../core/team/a2a-v1.ts';
import { agentCard, createA2A, isStreaming, type A2AAnswer } from './a2a.ts';
import { Exchange } from '../core/exchange/exchange.ts';
import { loadTeams } from '../core/team/brief.ts';
import { OperatorKeys } from '../core/team/operator.ts';
import { createApiHandler } from '../server/handler.ts';
import { isTeamRoute } from '../server/operator-routes.ts';

/** Environment variable holding an optional static bearer token. */
export const MCP_TOKEN_ENV = 'AGENT_HANDOFF_MCP_TOKEN';

/** Browser origins of the apps that connect; their servers usually send no Origin at all. */
const CLIENT_ORIGINS = ['https://claude.ai', 'https://claude.com', 'https://chatgpt.com', 'https://chat.openai.com'];

export interface HttpServerOptions {
  env: Environment;
  version: string;
  port: number;
  /** Address to listen on; 127.0.0.1 unless the user chooses otherwise. */
  host?: string;
  /** The tunnel's https origin, e.g. https://abc.trycloudflare.com. */
  publicUrl?: string;
  /** Static bearer token (from AGENT_HANDOFF_MCP_TOKEN). */
  staticToken?: string;
  /** Extra redirect hosts for OAuth clients. */
  allowRedirectHosts?: string[];
  onApprovalRequest: (request: ApprovalRequest) => void;
  /** Requests per minute per client on /mcp (default 240). */
  rateLimit?: number;
  cwd?: string;
  /** How often an operator's open event stream checks that its key is still there (default 5 s). */
  operatorCheckMs?: number;
  /** Source of /events; one shared per data folder by default. */
  watcher?: ExchangeWatcher;
  now?: () => number;
  fetch?: (input: URL | string, init?: RequestInit) => Promise<Response>;
  /** The built UI's files, for the team app people open at /team (Bun: server/ui-files.ts). */
  ui?: (pathname: string) => Promise<Response | undefined>;
}

/** Where the HTTP server keeps its OAuth state and request log. */
export const httpStateDir = (env: Environment) => path.join(env.dataDir, 'mcp-http');

class RateLimiter {
  private readonly hits = new Map<string, number[]>();
  constructor(
    private readonly perMinute: number,
    private readonly now: () => number,
  ) {}
  /** Seconds to wait, or 0 when the request may go ahead. */
  take(key: string): number {
    const now = this.now();
    const recent = (this.hits.get(key) ?? []).filter((t) => t > now - 60_000);
    if (recent.length >= this.perMinute) {
      this.hits.set(key, recent);
      return Math.max(1, Math.ceil((recent[0]! + 60_000 - now) / 1000));
    }
    recent.push(now);
    this.hits.set(key, recent);
    if (this.hits.size > 10_000) this.hits.clear();
    return 0;
  }
}

const sha256 = (value: string) => createHash('sha256').update(value).digest();

/** Open /events streams allowed per client at once. */
export const MAX_EVENT_STREAMS = 4;

/** A2A tasks one client may follow as a stream at once. */
export const MAX_TASK_STREAMS = 20;

/**
 * What a caller may see of an exchange event: only its channels; identity changes only with every
 * channel; sign-in requests never (they are for this computer's own app).
 */
export function eventFor(caller: Caller, event: ExchangeEvent): ExchangeEvent | undefined {
  if (event.type === 'sign-ins') return undefined;
  if (event.type === 'room') return mayUse(caller, event.channel) ? event : undefined;
  if (event.type === 'rooms') {
    const added = event.added.filter((c) => mayUse(caller, c));
    const removed = event.removed.filter((c) => mayUse(caller, c));
    return added.length || removed.length ? { type: 'rooms', added, removed } : undefined;
  }
  return caller.channels.includes(ALL_CHANNELS) ? event : undefined;
}

/** Builds the handler. `origin` is the local URL it is served at, e.g. http://127.0.0.1:8765. */
export function createHttpMcpHandler(options: HttpServerOptions) {
  const now = options.now ?? Date.now;
  const host = options.host ?? '127.0.0.1';
  const local = `http://${host.includes(':') ? `[${host}]` : host}:${options.port}`;
  const publicUrl = options.publicUrl?.replace(/\/+$/, '');
  if (publicUrl) {
    const parsed = new URL(publicUrl);
    if (parsed.protocol !== 'https:') throw new Error('--public-url must be an https URL.');
    if (parsed.pathname !== '/' || parsed.search) throw new Error('--public-url must be an origin, without a path.');
  }
  const issuer = publicUrl ?? local;
  const resource = `${issuer}/mcp`;
  const stateDir = httpStateDir(options.env);
  const logFile = path.join(stateDir, 'requests.log');

  const oauth = new OAuthServer({
    issuer,
    resource,
    stateFile: path.join(stateDir, 'oauth.json'),
    ...(options.allowRedirectHosts ? { extraRedirectHosts: options.allowRedirectHosts } : {}),
    onApprovalRequest: (request) => {
      // The label and client only; the code is never written anywhere.
      void audit(
        options.env.dataDir,
        {
          actor: request.clientName.slice(0, 100),
          action: 'sign-in',
          text: `sign-in ${request.label} from "${request.clientName.slice(0, 80)}" waits for approval (returns to ${request.redirectHost})`,
        },
        {
          event: 'sign-in',
          key: `sign-in ${request.label}`,
          text: `a sign-in (${request.label}) waits for approval: agent-handoff mcp approve ${request.label}`,
        },
      );
      options.onApprovalRequest(request);
    },
    ...(options.fetch ? { fetch: options.fetch } : {}),
    now,
  });

  const allowedHosts = new Set([`127.0.0.1:${options.port}`, `localhost:${options.port}`, `[::1]:${options.port}`]);
  if (host !== '127.0.0.1') allowedHosts.add(new URL(local).host);
  if (publicUrl) allowedHosts.add(new URL(publicUrl).host);
  const allowedOrigins = new Set([...CLIENT_ORIGINS, ...[...allowedHosts].map((h) => `http://${h}`)]);
  if (publicUrl) allowedOrigins.add(publicUrl);

  const mcpLimit = new RateLimiter(options.rateLimit ?? 240, now);
  const authLimit = new RateLimiter(30, now);
  // People's origins: the hub's own addresses, never the chat apps' (CLIENT_ORIGINS).
  const peopleOrigins = new Set([...allowedHosts].map((h) => `http://${h}`));
  if (publicUrl) peopleOrigins.add(publicUrl);
  const staticHash = options.staticToken ? sha256(options.staticToken) : undefined;

  let logReady: Promise<unknown> | undefined;
  const log = async (entry: Record<string, unknown>) => {
    logReady ??= fs.mkdir(stateDir, { recursive: true, mode: 0o700 });
    await logReady;
    await fs.appendFile(logFile, `${JSON.stringify({ t: new Date(now()).toISOString(), ...entry })}\n`, {
      mode: 0o600,
    });
  };

  const plain = (status: number, message: string, headers: Record<string, string> = {}) =>
    new Response(JSON.stringify({ error: message }), {
      status,
      headers: { 'content-type': 'application/json', ...headers },
    });

  const identities = new Identities(options.env);
  const watcher = options.watcher ?? sharedWatcher(options.env);
  const people = createPeopleRoutes({
    env: options.env,
    origins: peopleOrigins,
    limit: (key, auth) => (auth ? authLimit.take(key) : mcpLimit.take(key)),
    watcher,
    select: eventFor,
    ...(options.ui ? { ui: options.ui } : {}),
    now,
  });
  const extension = createExtensionRoutes({
    env: options.env,
    limit: (key, auth) => (auth ? authLimit.take(key) : mcpLimit.take(key)),
    now,
  });
  // The address people open, for `person invite` links: the public one, or localhost (passkeys need a name).
  if (publicUrl || options.port) {
    void fs
      .mkdir(stateDir, { recursive: true, mode: 0o700 })
      .then(() =>
        fs.writeFile(
          path.join(stateDir, 'address.json'),
          `${JSON.stringify({ url: publicUrl ?? `http://localhost:${options.port}` })}\n`,
          { mode: 0o600 },
        ),
      )
      .catch(() => {});
  }
  const streams = new Map<string, number>();
  /** Counts an open stream; the returned function gives it back, undefined means too many are open. */
  const openStream = (id: string, max: number): (() => void) | undefined => {
    const open = streams.get(id) ?? 0;
    if (open >= max) return undefined;
    streams.set(id, open + 1);
    return () => {
      const left = (streams.get(id) ?? 1) - 1;
      if (left > 0) streams.set(id, left);
      else streams.delete(id);
    };
  };
  const a2a = createA2A({
    watcher,
    exchange: new Exchange(options.env),
    teams: () =>
      loadTeams(options.env).then(
        (r) => r.teams,
        () => [],
      ),
  });
  // The operator's app on another computer runs the team commands here (hub operator-key).
  const operatorKeys = new OperatorKeys(options.env);
  const operatorApi = createApiHandler(options.env, { onHub: true });
  const signInRequired = () =>
    plain(401, 'Sign in required.', {
      'www-authenticate': `Bearer realm="agent-handoff", resource_metadata="${oauth.resourceMetadataUrl}"`,
    });

  /**
   * Who sent the request: an agent identity (its own key, or a connector bound
   * to it), a signed-in connector under its own name, or the static token.
   */
  async function authenticate(request: Request): Promise<{ clientId: string; caller: Caller } | undefined> {
    const header = request.headers.get('authorization') ?? '';
    if (!header.startsWith('Bearer ')) return undefined;
    const presented = header.slice(7).trim();
    if (!presented) return undefined;
    if (staticHash && timingSafeEqual(sha256(presented), staticHash)) {
      return { clientId: 'static-token', caller: { name: 'token client', channels: [ALL_CHANNELS] } };
    }
    if (presented.startsWith(KEY_PREFIX)) {
      const caller = await identities.byKey(presented);
      return caller ? { clientId: `identity:${caller.name}`, caller } : undefined;
    }
    const info = await oauth.verify(presented);
    return info
      ? { clientId: info.clientId, caller: await identities.byClient(info.clientId, info.clientName) }
      : undefined;
  }

  async function serveMcp(
    request: Request,
    clientId: string,
    caller: Caller,
  ): Promise<{ response: Response; tool?: string }> {
    let body: unknown;
    let tool: string | undefined;
    if (request.method === 'POST') {
      try {
        body = await request.json();
      } catch {
        return { response: plain(400, 'Body must be JSON-RPC.') };
      }
      const first = (Array.isArray(body) ? body[0] : body) as
        | { method?: string; params?: { name?: string } }
        | undefined;
      tool = first?.method === 'tools/call' ? first.params?.name : first?.method;
    }
    // Stateless: a new server and transport per request, as the SDK recommends without sessions.
    const server = createHandoffMcpServer(options.env, options.version, options.cwd, {
      mode: 'remote',
      from: caller.name,
      channels: caller.channels,
      ...(caller.identity ? { identity: caller.identity } : {}),
    });
    const transport = new WebStandardStreamableHTTPServerTransport({ enableJsonResponse: true });
    await server.connect(transport);
    try {
      const response = await transport.handleRequest(request, {
        ...(body === undefined ? {} : { parsedBody: body }),
        authInfo: { token: '', clientId, scopes: ['mcp'] },
      });
      // JSON responses are complete once returned, so the server can go.
      return { response, ...(tool ? { tool } : {}) };
    } finally {
      void server.close();
    }
  }

  return {
    issuer,
    resource,
    local,
    oauth,
    async handle(request: Request): Promise<Response> {
      const started = now();
      const url = new URL(request.url);
      let status = 500;
      let clientId: string | undefined;
      let tool: string | undefined;
      try {
        const response = await (async (): Promise<Response> => {
          const hostHeader = request.headers.get('host') ?? url.host;
          if (!allowedHosts.has(hostHeader.toLowerCase())) return plain(421, 'Unknown host.');
          // The browser extension calls from its own origin; its routes check that themselves.
          const forExtension = await extension(request, url);
          if (forExtension) {
            if (forExtension.who) clientId = `extension:${forExtension.who}`;
            return forExtension.response;
          }

          const origin = request.headers.get('origin');
          if (origin && !allowedOrigins.has(origin)) return plain(403, 'Origin not allowed.');
          if (request.headers.get('sec-fetch-site') === 'cross-site' && !origin)
            return plain(403, 'Cross-site request.');

          if (url.pathname === '/health' && request.method === 'GET') {
            return new Response(JSON.stringify({ ok: true, version: options.version }), {
              headers: { 'content-type': 'application/json', 'cache-control': 'no-store' },
            });
          }

          if (url.pathname === '/events' && request.method === 'GET') {
            const who = await authenticate(request);
            if (!who) return signInRequired();
            const id = who.clientId;
            clientId = id;
            const wait = mcpLimit.take(id);
            if (wait) return plain(429, 'Too many requests.', { 'retry-after': String(wait) });
            const onClose = openStream(id, MAX_EVENT_STREAMS);
            if (!onClose) return plain(429, 'Too many open event streams.');
            return eventStreamResponse(watcher, {
              signal: request.signal,
              select: (event) => eventFor(who.caller, event),
              // Rights may have changed: end the stream so the client signs in again and gets the new ones.
              endOn: (event) => event.type === 'identities',
              onClose,
            });
          }

          if (
            (url.pathname === '/.well-known/agent-card.json' || url.pathname === '/.well-known/agent.json') &&
            request.method === 'GET'
          ) {
            return new Response(JSON.stringify(agentCard(issuer, options.version)), {
              headers: { 'content-type': 'application/json', 'cache-control': 'no-store' },
            });
          }

          if (url.pathname === '/a2a') {
            if (request.method !== 'POST') return plain(405, 'Send JSON-RPC with POST.', { allow: 'POST' });
            const who = await authenticate(request);
            if (!who) return plain(401, 'Sign in required.', { 'www-authenticate': 'Bearer realm="agent-handoff"' });
            clientId = who.clientId;
            const wait = mcpLimit.take(who.clientId);
            if (wait) return plain(429, 'Too many requests.', { 'retry-after': String(wait) });
            let body: unknown;
            try {
              body = await request.json();
            } catch {
              body = undefined;
            }
            const gone = new AbortController();
            // Taken before the call, so a refused stream never leaves a task behind.
            const slot = isStreaming(body) ? openStream(`a2a:${who.clientId}`, MAX_TASK_STREAMS) : () => {};
            if (!slot) return plain(429, 'Too many open task streams.');
            const answered: A2AAnswer =
              body === undefined
                ? { reply: { jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Body must be JSON.' } } }
                : await a2a(who.caller, body, {
                    version: request.headers.get(VERSION_HEADER) ?? url.searchParams.get(VERSION_HEADER),
                    signal: AbortSignal.any([request.signal, gone.signal]),
                    caller: async () => (await authenticate(request))?.caller,
                  });
            tool = answered.method ? `a2a:${answered.method}` : 'a2a';
            if (answered.events) {
              return jsonStreamResponse(answered.events, () => {
                gone.abort();
                slot();
              });
            }
            slot();
            return new Response(JSON.stringify(answered.reply), {
              headers: { 'content-type': 'application/json', 'cache-control': 'no-store' },
            });
          }

          if (url.pathname.startsWith('/op/api/')) {
            // Server to server only: a browser never holds the operator key.
            if (origin) return plain(403, 'Origin not allowed.');
            const header = request.headers.get('authorization') ?? '';
            const key = header.startsWith('Bearer ') ? await operatorKeys.verify(header.slice(7).trim()) : undefined;
            if (!key) {
              const wait = authLimit.take('operator');
              if (wait) return plain(429, 'Too many sign-in requests.', { 'retry-after': String(wait) });
              return plain(401, 'Operator key required.');
            }
            clientId = `operator:${key.id}`;
            const wait = mcpLimit.take(clientId);
            if (wait) return plain(429, 'Too many requests.', { 'retry-after': String(wait) });
            const route = url.pathname.slice('/op/api/'.length);
            if (route === 'health' && request.method === 'GET') {
              return new Response(JSON.stringify({ ok: true, version: options.version, key: key.label }), {
                headers: { 'content-type': 'application/json', 'cache-control': 'no-store' },
              });
            }
            if (!isTeamRoute(route)) return plain(404, 'Not found.');
            if (route === 'events' && request.method === 'GET') {
              // A stream outlives the check above: end it once the key is revoked.
              const revoked = new AbortController();
              const timer = setInterval(() => {
                void operatorKeys.has(key.id).then(
                  (there) => there || revoked.abort(),
                  () => revoked.abort(),
                );
              }, options.operatorCheckMs ?? 5000);
              (timer as { unref?: () => void }).unref?.();
              return eventStreamResponse(watcher, {
                signal: AbortSignal.any([request.signal, revoked.signal]),
                onClose: () => clearInterval(timer),
              });
            }
            if (request.method !== 'GET') {
              await audit(options.env.dataDir, {
                actor: `operator key ${key.id} (${key.label})`,
                action: 'operator.call',
                text: `${request.method} /api/${route}`,
              });
            }
            const headers: Record<string, string> = {};
            const type = request.headers.get('content-type');
            if (type) headers['content-type'] = type;
            const inner = new Request(`http://127.0.0.1/api/${route}${url.search}`, {
              method: request.method,
              headers,
              ...(request.method === 'GET' || request.method === 'HEAD' ? {} : { body: await request.arrayBuffer() }),
              signal: request.signal,
            });
            return (await operatorApi(inner)) ?? plain(404, 'Not found.');
          }

          const forPeople = await people(request, url);
          if (forPeople) {
            if (forPeople.who) clientId = `person:${forPeople.who}`;
            return forPeople.response;
          }

          if (url.pathname === '/mcp') {
            const who = await authenticate(request);
            if (!who) return signInRequired();
            clientId = who.clientId;
            const wait = mcpLimit.take(who.clientId);
            if (wait) return plain(429, 'Too many requests.', { 'retry-after': String(wait) });
            const served = await serveMcp(request, who.clientId, who.caller);
            tool = served.tool;
            return served.response;
          }

          if (['/register', '/authorize', '/token'].includes(url.pathname) && request.method === 'POST') {
            const wait = authLimit.take('auth');
            if (wait) return plain(429, 'Too many sign-in requests.', { 'retry-after': String(wait) });
          }
          const answered = await oauth.handle(request);
          if (answered) return answered;
          if (url.pathname === '/' && request.method === 'GET') {
            return new Response(
              `agent-handoff MCP endpoint. Add ${resource} as a custom connector; see the agent-handoff guide. People on a team open ${publicUrl ?? `http://localhost:${options.port}`}/team/.\n`,
              { headers: { 'content-type': 'text/plain; charset=utf-8' } },
            );
          }
          return plain(404, 'Not found.');
        })();
        status = response.status;
        return response;
      } catch (error) {
        status = 500;
        return plain(500, error instanceof Error ? error.message : 'Server error.');
      } finally {
        await log({
          method: request.method,
          path: url.pathname,
          status,
          ms: now() - started,
          ...(clientId ? { client: clientId } : {}),
          ...(tool ? { tool } : {}),
        }).catch(() => {});
      }
    },
  };
}

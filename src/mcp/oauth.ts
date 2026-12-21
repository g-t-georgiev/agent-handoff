// A small OAuth 2.1 authorization server for `mcp serve --http`, so claude.ai
// custom connectors and ChatGPT connectors can sign in to agent-handoff through
// a tunnel the user runs. It follows the MCP authorization spec:
//
//   - Protected resource metadata (RFC 9728) and authorization server metadata
//     (RFC 8414) under /.well-known/.
//   - Dynamic client registration (RFC 7591) at /register, and client ID
//     metadata documents (an https client_id whose JSON lists its redirect
//     URIs), each limited to known redirect hosts.
//   - Authorization code with PKCE (S256 only) and resource indicators (RFC
//     8707); refresh tokens rotate on every use.
//
// Approval is the security boundary: the authorize page is reachable through
// the tunnel, so it never approves anything by itself. Each request (kept in
// pending.ts) is approved one of two ways:
//
//   - the one-time code printed only where agent-handoff runs is typed on the
//     page (wrong codes count against the request), or
//   - the operator approves the request's label with `mcp approve <label>` or
//     in the app, while the page waits and then carries on.
//
// Tokens are random and stored only as SHA-256 hashes, in a file readable by
// the user alone (mode 0600) in agent-handoff's data folder, never in git.

import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import { normalizeCode, PendingSignIns, viewOf, type PendingClient, type PendingRecord } from './pending.ts';

/** Hosts whose redirect URIs are accepted without --allow-redirect-host. */
export const KNOWN_REDIRECT_HOSTS = [
  'claude.ai',
  'claude.com',
  'chatgpt.com',
  'chat.openai.com',
  'platform.openai.com',
];
/** Hosts whose client ID metadata documents may be fetched. */
const KNOWN_CLIENT_ID_HOSTS = ['claude.ai', 'claude.com', 'anthropic.com', 'chatgpt.com', 'openai.com'];

const ACCESS_TTL_S = 60 * 60;
const REFRESH_TTL_S = 30 * 24 * 60 * 60;
const CODE_TTL_MS = 5 * 60 * 1000;
const MAX_CLIENTS = 50;
/** Seconds between checks while the sign-in page waits for the operator. */
const WAIT_REFRESH_S = 3;

/** A new sign-in request, for whoever runs the server. */
export interface ApprovalRequest {
  id: string;
  /** Shown on the sign-in page; `mcp approve <label>` approves it. Not a secret. */
  label: string;
  clientName: string;
  redirectHost: string;
  /** The code to print in the terminal. Never shown on the page, never stored. */
  code: string;
}

export interface OAuthOptions {
  /** Public origin clients reach this server at, e.g. https://abc.trycloudflare.com. */
  issuer: string;
  /** The MCP endpoint URL: the resource tokens are issued for. */
  resource: string;
  /** File holding clients and token hashes. */
  stateFile: string;
  /** Extra redirect hosts to accept (exact host names). */
  extraRedirectHosts?: string[];
  /** Called with each new authorization request; print the code to the terminal (or only the label). */
  onApprovalRequest: (request: ApprovalRequest) => void;
  /** Fetch for client ID metadata documents (tests pass their own). */
  fetch?: (input: URL | string, init?: RequestInit) => Promise<Response>;
  now?: () => number;
}

/** A registered client; `secret_hash` is the SHA-256 of a confidential client's secret. */
type Client = PendingClient;

interface TokenRecord {
  kind: 'access' | 'refresh';
  client_id: string;
  resource: string;
  scope: string;
  expires_at: number;
}

interface State {
  clients: Record<string, Client>;
  tokens: Record<string, TokenRecord>;
}

interface IssuedCode {
  client_id: string;
  redirect_uri: string;
  code_challenge: string;
  scope: string;
  resource: string;
  expires_at: number;
}

/** What a valid bearer token grants. */
export interface TokenInfo {
  clientId: string;
  /** The client's own name (e.g. Claude, ChatGPT), shown on its messages. */
  clientName: string;
  scope: string;
  expiresAt: number;
}

/** A form field as text; files and missing fields are empty. */
const field = (form: FormData | undefined, name: string): string => {
  const value = form?.get(name);
  return typeof value === 'string' ? value : '';
};

const sha256 = (value: string) => createHash('sha256').update(value).digest('hex');
const b64url = (buffer: Buffer) => buffer.toString('base64url');
const token = (bytes = 32) => b64url(randomBytes(bytes));

function sameSecret(a: string, b: string): boolean {
  const x = Buffer.from(a);
  const y = Buffer.from(b);
  return x.length === y.length && timingSafeEqual(x, y);
}

const escapeHtml = (value: string) =>
  value.replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]!);

const json = (body: unknown, status = 200, headers: Record<string, string> = {}) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json', 'cache-control': 'no-store', ...headers },
  });

const oauthError = (error: string, description: string, status = 400) =>
  json({ error, error_description: description }, status);

function page(title: string, body: string, status = 200, refreshS?: number): Response {
  return new Response(
    `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width">` +
      (refreshS ? `<meta http-equiv="refresh" content="${refreshS}">` : '') +
      `<title>${escapeHtml(title)}</title><style>body{font:16px system-ui,sans-serif;max-width:32rem;margin:3rem auto;padding:0 1rem;line-height:1.5}` +
      `input{font:inherit;font-size:1.3rem;letter-spacing:.15em;padding:.4rem;width:12rem;text-transform:uppercase}button{font:inherit;padding:.4rem 1rem;margin-right:.5rem}` +
      `.warn{background:#fff4e5;padding:.6rem .8rem;border-radius:6px}.label{font:600 1.4rem ui-monospace,monospace;letter-spacing:.15em}</style></head><body>${body}</body></html>`,
    {
      status,
      headers: {
        'content-type': 'text/html; charset=utf-8',
        'cache-control': 'no-store',
        'content-security-policy':
          "default-src 'none'; style-src 'unsafe-inline'; form-action 'self'; frame-ancestors 'none'",
        'x-frame-options': 'DENY',
        'referrer-policy': 'no-referrer',
      },
    },
  );
}

/** The authorization server. `handle` answers its routes and returns undefined for others. */
export class OAuthServer {
  private state: State = { clients: {}, tokens: {} };
  private loaded = false;
  /** Sign-in requests waiting for a decision, shared with the CLI and the app. */
  readonly pending: PendingSignIns;
  private readonly codes = new Map<string, IssuedCode>();
  private readonly redirectHosts: Set<string>;
  private readonly now: () => number;

  constructor(private readonly options: OAuthOptions) {
    this.redirectHosts = new Set([...KNOWN_REDIRECT_HOSTS, ...(options.extraRedirectHosts ?? [])]);
    this.now = options.now ?? Date.now;
    this.pending = new PendingSignIns(path.join(path.dirname(options.stateFile), 'pending.json'), this.now);
  }

  /** RFC 9728 metadata, also linked from 401 responses. */
  get resourceMetadataUrl(): string {
    return `${this.options.issuer}/.well-known/oauth-protected-resource${new URL(this.options.resource).pathname}`;
  }

  private async load(): Promise<void> {
    if (this.loaded) return;
    try {
      const parsed = JSON.parse(await fs.readFile(this.options.stateFile, 'utf8')) as Partial<State>;
      this.state = { clients: parsed.clients ?? {}, tokens: parsed.tokens ?? {} };
    } catch {
      this.state = { clients: {}, tokens: {} };
    }
    this.loaded = true;
    this.prune();
  }

  private prune(): void {
    const nowS = this.now() / 1000;
    for (const [hash, record] of Object.entries(this.state.tokens)) {
      if (record.expires_at <= nowS) delete this.state.tokens[hash];
    }
    const nowMs = this.now();
    for (const [code, c] of this.codes) if (c.expires_at <= nowMs) this.codes.delete(code);
  }

  private async save(): Promise<void> {
    await fs.mkdir(path.dirname(this.options.stateFile), { recursive: true, mode: 0o700 });
    const temp = `${this.options.stateFile}.${process.pid}.tmp`;
    await fs.writeFile(temp, JSON.stringify(this.state, null, 2), { mode: 0o600 });
    await fs.rename(temp, this.options.stateFile);
    // On POSIX, also tighten a file created by an older version.
    await fs.chmod(this.options.stateFile, 0o600).catch(() => {});
  }

  /** Checks a bearer token. */
  async verify(accessToken: string): Promise<TokenInfo | undefined> {
    await this.load();
    const record = this.state.tokens[sha256(accessToken)];
    if (!record || record.kind !== 'access') return undefined;
    if (record.expires_at <= this.now() / 1000) return undefined;
    if (record.resource !== this.options.resource) return undefined;
    const client = this.state.clients[record.client_id];
    return {
      clientId: record.client_id,
      clientName: client?.client_name ?? record.client_id,
      scope: record.scope,
      expiresAt: record.expires_at,
    };
  }

  /** The registered clients, newest first: id, name and when it registered. */
  async clients(): Promise<Array<{ clientId: string; clientName: string; created: string; signedIn: boolean }>> {
    await this.load();
    const nowS = this.now() / 1000;
    const active = new Set(
      Object.values(this.state.tokens)
        .filter((t) => t.expires_at > nowS)
        .map((t) => t.client_id),
    );
    return Object.values(this.state.clients)
      .sort((a, b) => b.created_at - a.created_at)
      .map((c) => ({
        clientId: c.client_id,
        clientName: c.client_name ?? c.client_id,
        created: new Date(c.created_at * 1000).toISOString(),
        signedIn: active.has(c.client_id),
      }));
  }

  /** Forgets every client and token: all connectors must sign in again. */
  async revokeAll(): Promise<void> {
    await this.load();
    this.state = { clients: {}, tokens: {} };
    await this.pending.clear();
    this.codes.clear();
    await this.save();
  }

  async handle(request: Request): Promise<Response | undefined> {
    const url = new URL(request.url);
    const route = url.pathname;
    if (route.startsWith('/.well-known/oauth-protected-resource') && request.method === 'GET') {
      return json({
        resource: this.options.resource,
        authorization_servers: [this.options.issuer],
        bearer_methods_supported: ['header'],
        scopes_supported: ['mcp'],
        resource_name: 'agent-handoff',
      });
    }
    if (
      (route === '/.well-known/oauth-authorization-server' || route === '/.well-known/openid-configuration') &&
      request.method === 'GET'
    ) {
      return json({
        issuer: this.options.issuer,
        authorization_endpoint: `${this.options.issuer}/authorize`,
        token_endpoint: `${this.options.issuer}/token`,
        registration_endpoint: `${this.options.issuer}/register`,
        response_types_supported: ['code'],
        response_modes_supported: ['query'],
        grant_types_supported: ['authorization_code', 'refresh_token'],
        code_challenge_methods_supported: ['S256'],
        token_endpoint_auth_methods_supported: ['none', 'client_secret_post', 'client_secret_basic'],
        scopes_supported: ['mcp'],
        client_id_metadata_document_supported: true,
        authorization_response_iss_parameter_supported: true,
      });
    }
    if (route === '/register' && request.method === 'POST') return this.register(request);
    if (route === '/authorize' && request.method === 'GET') return this.authorize(url);
    if (route === '/authorize' && request.method === 'POST') return this.approve(request);
    if (route === '/authorize/wait' && request.method === 'GET') return this.wait(url);
    if (route === '/token' && request.method === 'POST') return this.token(request);
    return undefined;
  }

  private checkRedirect(uri: string): string | undefined {
    let parsed: URL;
    try {
      parsed = new URL(uri);
    } catch {
      return `not a URL: ${uri}`;
    }
    if (parsed.hash) return 'redirect URIs may not have a fragment';
    const loopback = ['localhost', '127.0.0.1', '[::1]'].includes(parsed.hostname);
    if (parsed.protocol !== 'https:' && !(parsed.protocol === 'http:' && loopback)) {
      return 'redirect URIs must use https (or http on localhost)';
    }
    if (!loopback && !this.redirectHosts.has(parsed.hostname)) {
      return `redirect host ${parsed.hostname} is not allowed; start the server with --allow-redirect-host ${parsed.hostname} to trust it`;
    }
    return undefined;
  }

  private async register(request: Request): Promise<Response> {
    await this.load();
    let body: Record<string, unknown>;
    try {
      body = (await request.json()) as Record<string, unknown>;
    } catch {
      return oauthError('invalid_client_metadata', 'Body must be JSON.');
    }
    const uris = body.redirect_uris;
    if (!Array.isArray(uris) || uris.length === 0 || uris.length > 10 || !uris.every((u) => typeof u === 'string')) {
      return oauthError('invalid_redirect_uri', 'redirect_uris must list 1 to 10 URLs.');
    }
    for (const uri of uris as string[]) {
      const problem = this.checkRedirect(uri);
      if (problem) return oauthError('invalid_redirect_uri', problem);
    }
    const method = (body.token_endpoint_auth_method as string | undefined) ?? 'client_secret_basic';
    if (!['none', 'client_secret_post', 'client_secret_basic'].includes(method)) {
      return oauthError('invalid_client_metadata', `token_endpoint_auth_method ${method} is not supported.`);
    }
    if (Object.keys(this.state.clients).length >= MAX_CLIENTS) {
      return oauthError('invalid_client_metadata', 'Too many registered clients; run `agent-handoff mcp revoke`.');
    }
    const client: Client = {
      client_id: `ah-${token(16)}`,
      ...(typeof body.client_name === 'string' ? { client_name: body.client_name.slice(0, 100) } : {}),
      redirect_uris: uris as string[],
      token_endpoint_auth_method: method as Client['token_endpoint_auth_method'],
      created_at: Math.floor(this.now() / 1000),
    };
    let secret: string | undefined;
    if (method !== 'none') {
      secret = token(32);
      client.secret_hash = sha256(secret);
    }
    this.state.clients[client.client_id] = client;
    await this.save();
    return json(
      {
        client_id: client.client_id,
        ...(secret ? { client_secret: secret, client_secret_expires_at: 0 } : {}),
        client_id_issued_at: client.created_at,
        redirect_uris: client.redirect_uris,
        token_endpoint_auth_method: method,
        grant_types: ['authorization_code', 'refresh_token'],
        response_types: ['code'],
        ...(client.client_name ? { client_name: client.client_name } : {}),
      },
      201,
    );
  }

  /** A registered client, or one described by a client ID metadata document at an https URL. */
  private async client(clientId: string): Promise<Client | string> {
    await this.load();
    const known = this.state.clients[clientId];
    if (known) return known;
    if (!clientId.startsWith('https://')) return 'Unknown client_id. Register the client first.';
    let url: URL;
    try {
      url = new URL(clientId);
    } catch {
      return 'client_id is not a valid URL.';
    }
    const host = url.hostname;
    if (!KNOWN_CLIENT_ID_HOSTS.some((h) => host === h || host.endsWith(`.${h}`)) && !this.redirectHosts.has(host)) {
      return `Client ID metadata from ${host} is not trusted.`;
    }
    try {
      const response = await (this.options.fetch ?? fetch)(url, {
        headers: { accept: 'application/json' },
        redirect: 'error',
        signal: AbortSignal.timeout(5000),
      });
      if (!response.ok) return `Client ID metadata document returned ${response.status}.`;
      const text = await response.text();
      if (text.length > 64 * 1024) return 'Client ID metadata document is too large.';
      const doc = JSON.parse(text) as Record<string, unknown>;
      if (doc.client_id !== clientId) return 'Client ID metadata document names another client_id.';
      const uris = Array.isArray(doc.redirect_uris) ? doc.redirect_uris.filter((u) => typeof u === 'string') : [];
      if (!uris.length) return 'Client ID metadata document lists no redirect_uris.';
      return {
        client_id: clientId,
        ...(typeof doc.client_name === 'string' ? { client_name: doc.client_name.slice(0, 100) } : {}),
        redirect_uris: uris as string[],
        token_endpoint_auth_method: 'none',
        created_at: Math.floor(this.now() / 1000),
      };
    } catch (error) {
      return `Could not read the client ID metadata document: ${(error as Error).message}`;
    }
  }

  private async authorize(url: URL): Promise<Response> {
    this.prune();
    const q = url.searchParams;
    const clientId = q.get('client_id') ?? '';
    const client = await this.client(clientId);
    if (typeof client === 'string')
      return page('Cannot connect', `<h1>Cannot connect</h1><p>${escapeHtml(client)}</p>`, 400);
    const redirectUri = q.get('redirect_uri') ?? (client.redirect_uris.length === 1 ? client.redirect_uris[0] : '');
    if (!redirectUri || !client.redirect_uris.includes(redirectUri)) {
      return page('Cannot connect', '<h1>Cannot connect</h1><p>redirect_uri does not match the client.</p>', 400);
    }
    const redirectProblem = this.checkRedirect(redirectUri);
    if (redirectProblem)
      return page('Cannot connect', `<h1>Cannot connect</h1><p>${escapeHtml(redirectProblem)}</p>`, 400);
    // From here on, errors go back to the client.
    const back = (error: string, description: string) => {
      const target = new URL(redirectUri);
      target.searchParams.set('error', error);
      target.searchParams.set('error_description', description);
      const state = q.get('state');
      if (state) target.searchParams.set('state', state);
      target.searchParams.set('iss', this.options.issuer);
      return Response.redirect(target.toString(), 302);
    };
    if (q.get('response_type') !== 'code') return back('unsupported_response_type', 'Only response_type=code.');
    const challenge = q.get('code_challenge');
    if (!challenge || q.get('code_challenge_method') !== 'S256' || !/^[A-Za-z0-9_-]{43,128}$/.test(challenge)) {
      return back('invalid_request', 'PKCE with code_challenge_method=S256 is required.');
    }
    const resource = q.get('resource') ?? this.options.resource;
    if (resource !== this.options.resource) return back('invalid_target', 'Unknown resource.');
    const opened = await this.pending.open({
      client,
      redirect_uri: redirectUri,
      ...(q.get('state') ? { state: q.get('state')! } : {}),
      code_challenge: challenge,
      scope: 'mcp',
      resource,
    });
    if (!opened) return back('temporarily_unavailable', 'Too many open sign-in requests.');
    const { record, code } = opened;
    const view = viewOf(record);
    this.options.onApprovalRequest({
      id: record.id,
      label: record.label,
      clientName: view.clientName,
      redirectHost: view.redirectHost,
      code,
    });
    return this.approvalPage(record);
  }

  private approvalPage(pending: PendingRecord, message?: string): Response {
    const name = pending.client.client_name ?? pending.client.client_id;
    const host = new URL(pending.redirect_uri).hostname;
    const id = escapeHtml(pending.id);
    return page(
      'Connect to agent-handoff',
      `<h1>Connect ${escapeHtml(name)} to agent-handoff?</h1>` +
        `<p>${escapeHtml(name)} (returning to <b>${escapeHtml(host)}</b>) asks to use the agent-handoff exchange: read and post messages, and get and put files in the exchange folder. It cannot reach any other file on the computer.</p>` +
        `<p class="warn">Only approve if you started this connection yourself.</p>` +
        (message ? `<p><b>${escapeHtml(message)}</b></p>` : '') +
        `<p>Type the code shown where agent-handoff runs:</p>` +
        `<form method="post" action="/authorize"><input type="hidden" name="request" value="${id}">` +
        `<p><input name="code" autocomplete="off" autofocus required maxlength="9" placeholder="ABCD-1234"></p>` +
        `<button name="decision" value="approve">Approve</button><button name="decision" value="deny" formnovalidate>Deny</button></form>` +
        `<p>Or ask whoever runs it to approve request <span class="label">${escapeHtml(pending.label)}</span> (<code>agent-handoff mcp approve ${escapeHtml(pending.label)}</code>, or Team setup in the app), then:</p>` +
        `<form method="get" action="/authorize/wait"><input type="hidden" name="request" value="${id}"><button>Wait for approval</button></form>`,
    );
  }

  /** The page shown while the operator decides; it checks again every few seconds. */
  private waitingPage(pending: PendingRecord): Response {
    return page(
      'Waiting for approval',
      `<h1>Waiting for approval</h1><p>Request <span class="label">${escapeHtml(pending.label)}</span> is waiting for whoever runs agent-handoff to approve it. This page checks again every ${WAIT_REFRESH_S} seconds; the request expires 10 minutes after it started.</p>` +
        `<form method="post" action="/authorize"><input type="hidden" name="request" value="${escapeHtml(pending.id)}">` +
        `<button name="decision" value="code">I have the code</button><button name="decision" value="deny">Cancel</button></form>`,
      200,
      WAIT_REFRESH_S,
    );
  }

  private back(pending: PendingRecord, params: Record<string, string>): Response {
    const target = new URL(pending.redirect_uri);
    for (const [k, v] of Object.entries(params)) target.searchParams.set(k, v);
    if (pending.state) target.searchParams.set('state', pending.state);
    target.searchParams.set('iss', this.options.issuer);
    return Response.redirect(target.toString(), 302);
  }

  private expired(): Response {
    return page('Expired', '<h1>This request has expired</h1><p>Start the connection again.</p>', 400);
  }

  /** GET /authorize/wait: carries on once the operator decided, or keeps waiting. */
  private async wait(url: URL): Promise<Response> {
    const pending = await this.pending.get(url.searchParams.get('request') ?? '');
    if (!pending) return this.expired();
    if (pending.decision === 'denied') {
      await this.pending.remove(pending.id);
      return this.back(pending, { error: 'access_denied', error_description: 'The request was denied.' });
    }
    if (pending.decision === 'approved') return this.finish(pending);
    return this.waitingPage(pending);
  }

  private async approve(request: Request): Promise<Response> {
    this.prune();
    const form = await request.formData().catch(() => undefined);
    const id = field(form, 'request');
    const pending = await this.pending.get(id);
    if (!pending) return this.expired();
    const decision = field(form, 'decision');
    if (decision === 'deny' || pending.decision === 'denied') {
      await this.pending.remove(id);
      return this.back(pending, { error: 'access_denied', error_description: 'The request was denied.' });
    }
    if (decision === 'code') return this.approvalPage(pending);
    // Approved by the operator meanwhile: no code needed.
    if (pending.decision === 'approved') return this.finish(pending);
    const checked = await this.pending.checkCode(id, normalizeCode(field(form, 'code')));
    if (!checked.ok) {
      if (!checked.left)
        return this.back(pending, { error: 'access_denied', error_description: 'Too many wrong codes.' });
      return this.approvalPage(checked.record ?? pending, `Wrong code. ${checked.left} tries left.`);
    }
    return this.finish(checked.record);
  }

  /** Ends an approved request: a one-time authorization code back to the client. */
  private async finish(request: PendingRecord): Promise<Response> {
    const pending = await this.pending.take(request.id);
    if (!pending) return this.expired();
    const code = token(32);
    this.codes.set(sha256(code), {
      client_id: pending.client.client_id,
      redirect_uri: pending.redirect_uri,
      code_challenge: pending.code_challenge,
      scope: pending.scope,
      resource: pending.resource,
      expires_at: this.now() + CODE_TTL_MS,
    });
    // A client described by a metadata document is remembered once approved.
    if (!this.state.clients[pending.client.client_id]) {
      this.state.clients[pending.client.client_id] = pending.client;
      await this.save();
    }
    return this.back(pending, { code });
  }

  /** Authenticates the client at the token endpoint. Returns the client id or an error response. */
  private async tokenClient(request: Request, form: FormData): Promise<string | Response> {
    let clientId = field(form, 'client_id');
    let secret = field(form, 'client_secret') || undefined;
    const header = request.headers.get('authorization');
    if (header?.startsWith('Basic ')) {
      const decoded = Buffer.from(header.slice(6), 'base64').toString('utf8');
      const colon = decoded.indexOf(':');
      if (colon > 0) {
        clientId = decodeURIComponent(decoded.slice(0, colon));
        secret = decodeURIComponent(decoded.slice(colon + 1));
      }
    }
    await this.load();
    const client = this.state.clients[clientId];
    if (!client) return oauthError('invalid_client', 'Unknown client.', 401);
    if (client.secret_hash) {
      if (!secret || !sameSecret(sha256(secret), client.secret_hash)) {
        return oauthError('invalid_client', 'Client authentication failed.', 401);
      }
    }
    return clientId;
  }

  private async issue(clientId: string, scope: string, resource: string): Promise<Response> {
    const nowS = Math.floor(this.now() / 1000);
    const access = token(32);
    const refresh = token(32);
    this.state.tokens[sha256(access)] = {
      kind: 'access',
      client_id: clientId,
      resource,
      scope,
      expires_at: nowS + ACCESS_TTL_S,
    };
    this.state.tokens[sha256(refresh)] = {
      kind: 'refresh',
      client_id: clientId,
      resource,
      scope,
      expires_at: nowS + REFRESH_TTL_S,
    };
    await this.save();
    return json({
      access_token: access,
      token_type: 'Bearer',
      expires_in: ACCESS_TTL_S,
      refresh_token: refresh,
      scope,
    });
  }

  private async token(request: Request): Promise<Response> {
    this.prune();
    const form = await request.formData().catch(() => undefined);
    if (!form) return oauthError('invalid_request', 'Body must be application/x-www-form-urlencoded.');
    const clientId = await this.tokenClient(request, form);
    if (clientId instanceof Response) return clientId;
    const grant = form.get('grant_type');
    if (grant === 'authorization_code') {
      const key = sha256(field(form, 'code'));
      const issued = this.codes.get(key);
      // Codes are single use, whatever happens next.
      this.codes.delete(key);
      if (!issued || issued.expires_at <= this.now()) return oauthError('invalid_grant', 'Unknown or expired code.');
      if (issued.client_id !== clientId) return oauthError('invalid_grant', 'The code was issued to another client.');
      if (field(form, 'redirect_uri') && field(form, 'redirect_uri') !== issued.redirect_uri) {
        return oauthError('invalid_grant', 'redirect_uri does not match.');
      }
      const verifier = field(form, 'code_verifier');
      if (!/^[A-Za-z0-9._~-]{43,128}$/.test(verifier)) return oauthError('invalid_grant', 'Missing code_verifier.');
      if (!sameSecret(b64url(createHash('sha256').update(verifier).digest()), issued.code_challenge)) {
        return oauthError('invalid_grant', 'PKCE verification failed.');
      }
      const resource = field(form, 'resource') || issued.resource;
      if (resource !== issued.resource) return oauthError('invalid_target', 'Unknown resource.');
      return this.issue(clientId, issued.scope, issued.resource);
    }
    if (grant === 'refresh_token') {
      const key = sha256(field(form, 'refresh_token'));
      const record = this.state.tokens[key];
      if (!record || record.kind !== 'refresh' || record.expires_at <= this.now() / 1000) {
        return oauthError('invalid_grant', 'Unknown or expired refresh token.');
      }
      if (record.client_id !== clientId) return oauthError('invalid_grant', 'The token was issued to another client.');
      // Rotate: the old refresh token stops working.
      delete this.state.tokens[key];
      return this.issue(clientId, record.scope, record.resource);
    }
    return oauthError('unsupported_grant_type', 'Use authorization_code or refresh_token.');
  }
}

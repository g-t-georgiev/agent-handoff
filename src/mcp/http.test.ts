import { createHash, randomBytes } from 'node:crypto';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { afterEach, beforeEach, describe, expect, it } from 'vite-plus/test';
import { resolveEnvironment, type Environment } from '../core/index.ts';
import { Exchange } from '../core/exchange/exchange.ts';
import { Identities } from '../core/exchange/identities.ts';
import { ExchangeWatcher } from '../core/exchange/watch.ts';
import { createHttpMcpHandler, eventFor, MAX_EVENT_STREAMS, type HttpServerOptions } from './http.ts';
import { signInsCommand } from '../cli/commands/sign-ins.ts';
import type { ApprovalRequest } from './oauth.ts';

const PORT = 8765;
const LOCAL = `http://127.0.0.1:${PORT}`;
const CLAUDE_CALLBACK = 'https://claude.ai/api/mcp/auth_callback';

let dataDir: string;
let env: Environment;
let approvals: ApprovalRequest[];

beforeEach(async () => {
  dataDir = await fs.mkdtemp(path.join(os.tmpdir(), 'agent-handoff-http-'));
  // Sessions come from the fixture home; state and logs go to a temp folder.
  env = { ...resolveEnvironment({ homeDir: path.resolve('tests/fixtures/home'), platform: 'win32' }), dataDir };
  approvals = [];
});

afterEach(async () => {
  await fs.rm(dataDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
});

const make = (options: Partial<HttpServerOptions> = {}) =>
  createHttpMcpHandler({
    env,
    version: 'test',
    port: PORT,
    onApprovalRequest: (r) => approvals.push(r),
    ...options,
  });

type Handler = ReturnType<typeof make>;
const call = (h: Handler, url: string, init?: RequestInit) => h.handle(new Request(url, init));
const form = (fields: Record<string, string>) => ({
  method: 'POST',
  headers: { 'content-type': 'application/x-www-form-urlencoded' },
  body: new URLSearchParams(fields).toString(),
});

function pkce() {
  const verifier = randomBytes(32).toString('base64url');
  return { verifier, challenge: createHash('sha256').update(verifier).digest('base64url') };
}

/** Runs DCR, the approval page and the token exchange, as claude.ai would. */
async function signIn(h: Handler, base = LOCAL) {
  const registered = await call(h, `${base}/register`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      client_name: 'Claude',
      redirect_uris: [CLAUDE_CALLBACK],
      token_endpoint_auth_method: 'none',
    }),
  });
  expect(registered.status).toBe(201);
  const client = (await registered.json()) as { client_id: string };
  const { verifier, challenge } = pkce();
  const query = new URLSearchParams({
    response_type: 'code',
    client_id: client.client_id,
    redirect_uri: CLAUDE_CALLBACK,
    code_challenge: challenge,
    code_challenge_method: 'S256',
    state: 'xyz',
    resource: `${base}/mcp`,
  });
  const pageResponse = await call(h, `${base}/authorize?${query}`);
  expect(pageResponse.status).toBe(200);
  const html = await pageResponse.text();
  const approval = approvals.at(-1)!;
  // The code is only ever given to the terminal, never put on the page.
  expect(html).not.toContain(approval.code);
  const approved = await call(
    h,
    `${base}/authorize`,
    form({ request: approval.id, code: approval.code, decision: 'approve' }),
  );
  expect(approved.status).toBe(302);
  const location = new URL(approved.headers.get('location')!);
  expect(`${location.origin}${location.pathname}`).toBe(CLAUDE_CALLBACK);
  expect(location.searchParams.get('state')).toBe('xyz');
  expect(location.searchParams.get('iss')).toBe(base);
  const tokens = await call(
    h,
    `${base}/token`,
    form({
      grant_type: 'authorization_code',
      code: location.searchParams.get('code')!,
      redirect_uri: CLAUDE_CALLBACK,
      client_id: client.client_id,
      code_verifier: verifier,
      resource: `${base}/mcp`,
    }),
  );
  expect(tokens.status).toBe(200);
  return {
    clientId: client.client_id,
    code: location.searchParams.get('code')!,
    verifier,
    ...((await tokens.json()) as { access_token: string; refresh_token: string }),
  };
}

async function mcpClient(h: Handler, token: string) {
  const client = new Client({ name: 'test', version: '1' });
  const transport = new StreamableHTTPClientTransport(new URL(`${LOCAL}/mcp`), {
    requestInit: { headers: { authorization: `Bearer ${token}` } },
    fetch: (url, init) => h.handle(new Request(url, init)),
  });
  await client.connect(transport);
  return client;
}

const text = (result: unknown) => JSON.stringify(result);

describe('agent identities over mcp serve --http', () => {
  it('lets an identity key in, only to its channels, under its own name', async () => {
    const h = make();
    const { key } = await new Identities(env).add('Codex', { channels: ['game'], key: true });
    const client = await mcpClient(h, key!);
    await client.callTool({ name: 'post_message', arguments: { channel: 'docs', text: 'x' } });
    const posted = await client.callTool({ name: 'post_message', arguments: { channel: 'game', text: 'hello' } });
    expect(text(posted)).toContain('\\"from\\": \\"Codex\\"');
    // Recorded as remote work, which the runner never runs with write access.
    expect(text(posted)).toContain('\\"remote\\": true');
    await client.callTool({ name: 'post_task', arguments: { channel: 'game', title: 'Check', to: 'Claude' } });
    const tasks = await client.callTool({ name: 'list_tasks', arguments: { channel: 'game' } });
    expect(text(tasks)).toContain('\\"remote\\": true');
    const refused = await client.callTool({ name: 'read_messages', arguments: { channel: 'docs' } });
    expect(refused.isError).toBe(true);
    expect(text(refused)).toContain('No access to channel docs');
    const put = await client.callTool({ name: 'put_file', arguments: { channel: 'docs', name: 'a.md', text: 'x' } });
    expect(put.isError).toBe(true);
    await fs.mkdir(path.join(dataDir, 'exchange', 'docs'), { recursive: true });
    const channels = await client.callTool({ name: 'list_channels', arguments: {} });
    expect(text(channels)).toContain('game');
    expect(text(channels)).not.toContain('docs');
    await client.close();
    const wrong = await call(h, `${LOCAL}/mcp`, {
      method: 'POST',
      headers: { authorization: 'Bearer ahk_not-a-key', 'content-type': 'application/json' },
      body: '{}',
    });
    expect(wrong.status).toBe(401);
  });

  it('posts as the bound identity, and keeps unbound connectors off identity names', async () => {
    const h = make();
    const ids = new Identities(env);
    await ids.add('Claude', { channels: ['racing-game'] });
    const { access_token, clientId } = await signIn(h);
    // Signed in as "Claude" but not bound yet: it may not pose as the identity.
    let client = await mcpClient(h, access_token);
    const unbound = await client.callTool({ name: 'post_message', arguments: { channel: 'other', text: 'hi' } });
    expect(text(unbound)).toContain('Claude (unverified)');
    expect(text(unbound)).not.toContain('verified\\": true');
    await client.close();
    await ids.bind('Claude', clientId);
    client = await mcpClient(h, access_token);
    const bound = await client.callTool({ name: 'post_message', arguments: { channel: 'racing-game', text: 'hi' } });
    expect(text(bound)).toContain('\\"from\\": \\"Claude\\"');
    // Proved the identity: marked verified, which the runner needs before it trusts the work.
    expect(text(bound)).toContain('\\"verified\\": true');
    expect((await client.callTool({ name: 'list_files', arguments: { channel: 'other' } })).isError).toBe(true);
    await client.close();
    await ids.bind('Claude', clientId, true);
    await ids.setUnbound('none');
    client = await mcpClient(h, access_token);
    expect((await client.callTool({ name: 'list_files', arguments: { channel: 'other' } })).isError).toBe(true);
    await client.close();
  });
});

describe('mcp serve --http', () => {
  it('asks for sign-in with the metadata claude.ai and ChatGPT discover', async () => {
    const h = make();
    const denied = await call(h, `${LOCAL}/mcp`, { method: 'POST', body: '{}' });
    expect(denied.status).toBe(401);
    expect(denied.headers.get('www-authenticate')).toContain(
      `resource_metadata="${LOCAL}/.well-known/oauth-protected-resource/mcp"`,
    );
    const prm = await (await call(h, `${LOCAL}/.well-known/oauth-protected-resource/mcp`)).json();
    expect(prm).toMatchObject({ resource: `${LOCAL}/mcp`, authorization_servers: [LOCAL] });
    const as = await (await call(h, `${LOCAL}/.well-known/oauth-authorization-server`)).json();
    expect(as).toMatchObject({
      issuer: LOCAL,
      code_challenge_methods_supported: ['S256'],
      client_id_metadata_document_supported: true,
      authorization_response_iss_parameter_supported: true,
      registration_endpoint: `${LOCAL}/register`,
    });
    expect((as as { token_endpoint_auth_methods_supported: string[] }).token_endpoint_auth_methods_supported).toContain(
      'none',
    );
  });

  it('signs in with DCR, PKCE and the terminal code, then offers only the exchange', async () => {
    const h = make();
    const { access_token } = await signIn(h);
    const client = await mcpClient(h, access_token);
    const tools = (await client.listTools()).tools.map((t) => t.name).sort();
    expect(tools).toEqual([
      'ack_message',
      'claim_paths',
      'claim_task',
      'comment_task',
      'get_file',
      'list_channels',
      'list_file_versions',
      'list_files',
      'list_tasks',
      'post_message',
      'post_task',
      'put_file',
      'read_messages',
      'release_paths',
      'review_task',
      'update_task',
    ]);
    // Nothing that reads this computer.
    const refused = await client.callTool({ name: 'list_projects', arguments: {} });
    expect(refused.isError).toBe(true);

    const posted = await client.callTool({
      name: 'post_message',
      arguments: {
        channel: 'racing-game',
        text: 'Model the drift car; key sk-ant-api03-abcdefghijklmnopqrstuvwxyz0123456789',
      },
    });
    expect(JSON.stringify(posted)).toContain('\\"from\\": \\"Claude\\"');
    expect(JSON.stringify(posted)).not.toContain('abcdefghijklmnopqrstuvwxyz0123456789');
    await client.callTool({
      name: 'put_file',
      arguments: { channel: 'racing-game', name: '../../escape.md', text: '# Specs' },
    });
    const files = await client.callTool({ name: 'list_files', arguments: { channel: 'racing-game' } });
    expect(JSON.stringify(files)).toContain('escape.md');
    await expect(fs.stat(path.join(dataDir, 'escape.md'))).rejects.toThrow();
    // A remote agent works the task board under its signed-in name, never as the user.
    await client.callTool({ name: 'post_task', arguments: { channel: 'racing-game', title: 'Texture the car' } });
    const claimed = await client.callTool({ name: 'claim_task', arguments: { channel: 'racing-game', id: 1 } });
    expect(JSON.stringify(claimed)).toContain('\\"owner\\": \\"Claude\\"');
    const reopen = await client.callTool({
      name: 'update_task',
      arguments: { channel: 'racing-game', id: 1, state: 'submitted' },
    });
    expect(reopen.isError).toBe(true);
    const read = await client.callTool({ name: 'read_messages', arguments: { channel: 'racing-game' } });
    expect(JSON.stringify(read)).toContain('[REDACTED:');
    expect(JSON.stringify(read)).not.toContain('abcdefghijklmnopqrstuvwxyz0123456789');
    await client.close();
    const log = await fs.readFile(path.join(dataDir, 'mcp-http', 'requests.log'), 'utf8');
    expect(log).toContain('"tool":"post_message"');
    expect(log).not.toContain(access_token);
    expect(log).not.toContain('drift car');
  });

  it('lets the operator approve or deny a request by its label while the page waits', async () => {
    const h = make();
    const start = async () => {
      const registered = await call(h, `${LOCAL}/register`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          client_name: 'Claude',
          redirect_uris: [CLAUDE_CALLBACK],
          token_endpoint_auth_method: 'none',
        }),
      });
      const { client_id } = (await registered.json()) as { client_id: string };
      const { verifier, challenge } = pkce();
      const query = new URLSearchParams({
        response_type: 'code',
        client_id,
        redirect_uri: CLAUDE_CALLBACK,
        code_challenge: challenge,
        code_challenge_method: 'S256',
        state: 'abc',
      });
      const html = await (await call(h, `${LOCAL}/authorize?${query}`)).text();
      const approval = approvals.at(-1)!;
      expect(html).toContain(approval.label);
      expect(html).toContain(`mcp approve ${approval.label}`);
      expect(html).not.toContain(approval.code);
      return { client_id, verifier, approval };
    };

    const { client_id, verifier, approval } = await start();
    const waiting = await call(h, `${LOCAL}/authorize/wait?request=${approval.id}`);
    expect(waiting.status).toBe(200);
    const waitingHtml = await waiting.text();
    expect(waitingHtml).toContain('http-equiv="refresh"');
    expect(waitingHtml).toContain(approval.label);

    // The CLI (or the app) sees the request, without its code, and approves it by label.
    const listed = await signInsCommand(env);
    expect(listed.pending).toEqual([
      expect.objectContaining({ label: approval.label, clientName: 'Claude', redirectHost: 'claude.ai' }),
    ]);
    expect(JSON.stringify(listed)).not.toContain(approval.code);
    await signInsCommand(env, { action: 'approve', request: approval.label.toLowerCase(), by: 'cli' });
    const done = await call(h, `${LOCAL}/authorize/wait?request=${approval.id}`);
    expect(done.status).toBe(302);
    const location = new URL(done.headers.get('location')!);
    expect(location.searchParams.get('state')).toBe('abc');
    const tokens = await call(
      h,
      `${LOCAL}/token`,
      form({
        grant_type: 'authorization_code',
        code: location.searchParams.get('code')!,
        redirect_uri: CLAUDE_CALLBACK,
        client_id,
        code_verifier: verifier,
      }),
    );
    expect(tokens.status).toBe(200);
    // Finished: gone from the list, and the page cannot finish it twice.
    expect((await signInsCommand(env)).pending).toEqual([]);
    expect((await call(h, `${LOCAL}/authorize/wait?request=${approval.id}`)).status).toBe(400);

    // A denied request sends the client back with access_denied.
    const second = await start();
    await signInsCommand(env, { action: 'deny', request: second.approval.label, by: 'app' });
    const denied = await call(h, `${LOCAL}/authorize/wait?request=${second.approval.id}`);
    expect(new URL(denied.headers.get('location')!).searchParams.get('error')).toBe('access_denied');

    // An approval meanwhile also finishes a page where the person presses Approve without a code.
    const third = await start();
    await signInsCommand(env, { action: 'approve', request: third.approval.label });
    const pressed = await call(h, `${LOCAL}/authorize`, form({ request: third.approval.id, decision: 'approve' }));
    expect(new URL(pressed.headers.get('location')!).searchParams.get('code')).toBeTruthy();
    await expect(signInsCommand(env, { action: 'approve', request: 'ZZZZ' })).rejects.toThrow(/No sign-in request/);
  });

  it('refuses wrong codes, reused codes, bad verifiers and rotated refresh tokens', async () => {
    const h = make();
    const first = await signIn(h);
    // The code was used once already.
    const reused = await call(
      h,
      `${LOCAL}/token`,
      form({
        grant_type: 'authorization_code',
        code: first.code,
        client_id: first.clientId,
        code_verifier: first.verifier,
      }),
    );
    expect(reused.status).toBe(400);

    const refreshed = await call(
      h,
      `${LOCAL}/token`,
      form({ grant_type: 'refresh_token', refresh_token: first.refresh_token, client_id: first.clientId }),
    );
    expect(refreshed.status).toBe(200);
    const again = await call(
      h,
      `${LOCAL}/token`,
      form({ grant_type: 'refresh_token', refresh_token: first.refresh_token, client_id: first.clientId }),
    );
    expect(await again.json()).toMatchObject({ error: 'invalid_grant' });

    // Five wrong codes end the request.
    const { challenge } = pkce();
    const query = new URLSearchParams({
      response_type: 'code',
      client_id: first.clientId,
      redirect_uri: CLAUDE_CALLBACK,
      code_challenge: challenge,
      code_challenge_method: 'S256',
    });
    await call(h, `${LOCAL}/authorize?${query}`);
    const pending = approvals.at(-1)!;
    for (let i = 0; i < 4; i++) {
      const wrong = await call(h, `${LOCAL}/authorize`, form({ request: pending.id, code: 'AAAA-AAAA' }));
      expect(await wrong.text()).toContain('Wrong code');
    }
    const fifth = await call(h, `${LOCAL}/authorize`, form({ request: pending.id, code: 'AAAA-AAAA' }));
    expect(new URL(fifth.headers.get('location')!).searchParams.get('error')).toBe('access_denied');
    // The right code no longer helps.
    const late = await call(h, `${LOCAL}/authorize`, form({ request: pending.id, code: pending.code }));
    expect(late.status).toBe(400);
  });

  it('requires PKCE and refuses unknown redirect hosts', async () => {
    const h = make();
    const evil = await call(h, `${LOCAL}/register`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ redirect_uris: ['https://evil.example/cb'] }),
    });
    expect(evil.status).toBe(400);
    const registered = await call(h, `${LOCAL}/register`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ redirect_uris: [CLAUDE_CALLBACK] }),
    });
    const { client_id, client_secret } = (await registered.json()) as { client_id: string; client_secret: string };
    expect(client_secret).toBeTruthy();
    const noPkce = await call(
      h,
      `${LOCAL}/authorize?${new URLSearchParams({ response_type: 'code', client_id, redirect_uri: CLAUDE_CALLBACK })}`,
    );
    expect(new URL(noPkce.headers.get('location')!).searchParams.get('error')).toBe('invalid_request');
    // The stored state holds hashes only.
    const state = await fs.readFile(path.join(dataDir, 'mcp-http', 'oauth.json'), 'utf8');
    expect(state).not.toContain(client_secret);
  });

  it('accepts a client ID metadata document from a known host', async () => {
    const clientId = 'https://claude.ai/oauth/mcp-client-metadata';
    const h = make({
      fetch: async () =>
        new Response(JSON.stringify({ client_id: clientId, client_name: 'Claude', redirect_uris: [CLAUDE_CALLBACK] })),
    });
    const { challenge } = pkce();
    const page = await call(
      h,
      `${LOCAL}/authorize?${new URLSearchParams({
        response_type: 'code',
        client_id: clientId,
        redirect_uri: CLAUDE_CALLBACK,
        code_challenge: challenge,
        code_challenge_method: 'S256',
      })}`,
    );
    expect(page.status).toBe(200);
    expect(approvals.at(-1)?.clientName).toBe('Claude');
  });

  it('answers /health without sign-in and without contents', async () => {
    const res = await call(make(), `${LOCAL}/health`);
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ ok: true, version: 'test' });
    expect((await call(make(), `http://attacker.example:${PORT}/health`)).status).toBe(421);
  });

  it('lets the browser extension call its routes from its own origin, and nothing else', async () => {
    const ext = { headers: { origin: 'chrome-extension://abcdefghijklmnop' } };
    expect((await call(make(), `${LOCAL}/ext/api/work`, ext)).status).toBe(401);
    expect((await call(make(), `${LOCAL}/health`, ext)).status).toBe(403);
    expect((await call(make(), `${LOCAL}/ext/api/work`, { headers: { origin: 'https://evil.example' } })).status).toBe(
      403,
    );
    expect((await call(make(), `http://attacker.example:${PORT}/ext/api/work`, ext)).status).toBe(421);
  });

  it("streams events only after sign-in, narrowed to the caller's channels", async () => {
    const watcher = new ExchangeWatcher(env, 60_000);
    const h = make({ watcher });
    expect((await call(h, `${LOCAL}/events`)).status).toBe(401);
    expect((await call(h, `${LOCAL}/events`, { headers: { authorization: 'Bearer ahk_not-a-key' } })).status).toBe(401);

    const ex = new Exchange(env);
    await ex.ensureChannel('game');
    await ex.ensureChannel('docs');
    const { key } = await new Identities(env).add('Codex', { channels: ['game'], key: true });
    const abort = new AbortController();
    const res = await call(h, `${LOCAL}/events`, {
      headers: { authorization: `Bearer ${key}` },
      signal: abort.signal,
    });
    expect(res.status).toBe(200);
    expect(res.headers.get('content-type')).toContain('text/event-stream');
    const reader = res.body!.getReader();
    const decoder = new TextDecoder();
    let seen = '';
    const until = async (text: string) => {
      while (!seen.includes(text)) {
        const { value, done } = await reader.read();
        if (done) break;
        seen += decoder.decode(value);
      }
    };
    await until('event: ready');
    await watcher.check(); // baseline
    await ex.post('docs', 'user', 'private');
    await ex.ensureChannel('other');
    await ex.post('game', 'user', 'hello');
    await watcher.check();
    await until('"channel":"game"');
    expect(seen).not.toContain('docs');
    expect(seen).not.toContain('other');
    expect(seen).not.toContain('hello');

    // A rights change ends the stream; the key holder sees only that it ended.
    await new Identities(env).add('Gemini', { channels: ['docs'] });
    await watcher.check();
    await until('never');
    expect(seen).not.toContain('identities');
    expect(watcher.listening).toBe(0);
    abort.abort();
  });

  it('never sends sign-in request changes to remote callers', () => {
    expect(eventFor({ name: 'token client', channels: ['*'] }, { type: 'sign-ins' })).toBeUndefined();
    expect(eventFor({ name: 'token client', channels: ['*'] }, { type: 'identities' })).toEqual({ type: 'identities' });
  });

  it('limits open event streams per client', async () => {
    const watcher = new ExchangeWatcher(env, 60_000);
    const token = 'y'.repeat(40);
    const h = make({ watcher, staticToken: token });
    const abort = new AbortController();
    const open = () =>
      call(h, `${LOCAL}/events`, { headers: { authorization: `Bearer ${token}` }, signal: abort.signal });
    for (let i = 0; i < MAX_EVENT_STREAMS; i++) expect((await open()).status).toBe(200);
    expect((await open()).status).toBe(429);
    abort.abort();
    expect(watcher.listening).toBe(0);
    expect((await open()).status).toBe(200);
    abort.abort();
  });

  it('refuses other hosts and origins, and limits the request rate', async () => {
    const h = make({ rateLimit: 2, staticToken: 'x'.repeat(40) });
    expect((await call(h, `http://attacker.example:${PORT}/mcp`)).status).toBe(421);
    const fromPage = await call(h, `${LOCAL}/register`, {
      method: 'POST',
      headers: { origin: 'https://attacker.example' },
      body: '{}',
    });
    expect(fromPage.status).toBe(403);
    const client = await mcpClient(h, 'x'.repeat(40));
    await expect(client.listTools()).rejects.toThrow(/429|Too many/);
  });

  it('serves the public URL given for a tunnel, and checks the token audience', async () => {
    const tunnel = 'https://quiet-river.trycloudflare.com';
    const h = make({ publicUrl: tunnel });
    const { access_token } = await signIn(h, tunnel);
    expect(h.resource).toBe(`${tunnel}/mcp`);
    // A token for the tunnel URL is not valid for another resource.
    const other = createHttpMcpHandler({
      env,
      version: 'test',
      port: PORT,
      publicUrl: 'https://other.trycloudflare.com',
      onApprovalRequest: () => {},
    });
    expect(await other.oauth.verify(access_token)).toBeUndefined();
    expect(() => make({ publicUrl: 'http://plain.example' })).toThrow(/https/);
  });
});

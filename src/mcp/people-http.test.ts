import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vite-plus/test';
import { FakePasskey } from '../../tests/fake-passkey.ts';
import { personCommand } from '../cli/commands/people.ts';
import { resolveEnvironment, type Environment } from '../core/index.ts';
import { Exchange } from '../core/exchange/exchange.ts';
import { Identities } from '../core/exchange/identities.ts';
import { parseTeam } from '../core/team/check.ts';
import { TeamStore } from '../core/team/store.ts';
import { createHttpMcpHandler } from './http.ts';

const HUB = 'https://hub.example.ts.net';
let home: string;
let env: Environment;

beforeEach(async () => {
  home = await fs.mkdtemp(path.join(os.tmpdir(), 'agent-handoff-people-http-'));
  env = resolveEnvironment({ homeDir: home, platform: 'linux' });
  await new Identities(env).add('Codex', { channels: ['*'] });
  await new TeamStore(env).apply(
    parseTeam({
      version: 1,
      project: 'kart',
      channels: ['kart'],
      members: { Builder: { identity: 'Codex' }, Designer: { identity: 'dana', kind: 'person' } },
    }).config!,
    { hash: 'h' },
  );
  await new Exchange(env).ensureChannel('secret-project');
  await new Exchange(env).ensureChannel('kart');
});
afterEach(async () => {
  await fs.rm(home, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
});

const make = () =>
  createHttpMcpHandler({
    env,
    version: 'test',
    port: 8765,
    publicUrl: HUB,
    onApprovalRequest: () => {},
    ui: async (p) => new Response(p === '/index.html' ? '<!doctype html><div id="root"></div>' : 'asset'),
  });

type Handler = ReturnType<typeof make>;
const api = (h: Handler, route: string, init: RequestInit & { cookie?: string; origin?: string | null } = {}) => {
  const headers = new Headers(init.headers);
  if (init.origin !== null) headers.set('origin', init.origin ?? HUB);
  if (init.cookie) headers.set('cookie', init.cookie);
  if (init.body) headers.set('content-type', 'application/json');
  return h.handle(new Request(`${HUB}/team/api/${route}`, { ...init, headers }));
};
const postJson = (h: Handler, route: string, body: unknown, extra: { cookie?: string; origin?: string | null } = {}) =>
  api(h, route, { method: 'POST', body: JSON.stringify(body), ...extra });

async function joined(h: Handler) {
  const invite = await personCommand(env, { action: 'invite', project: 'kart', member: 'Designer' });
  if (invite.action !== 'invite') throw new Error('no invite');
  const key = new FakePasskey('hub.example.ts.net', HUB);
  const options = (await (await postJson(h, 'register/options', { token: invite.token })).json()) as {
    challenge: string;
  };
  const response = await postJson(h, 'register', { token: invite.token, credential: key.create(options.challenge) });
  expect(response.status).toBe(200);
  const setCookie = response.headers.get('set-cookie')!;
  return { key, setCookie, cookie: setCookie.split(';')[0]! };
}

describe('the team app on the hub', () => {
  it('serves the app with strict headers', async () => {
    const h = make();
    expect((await h.handle(new Request(`${HUB}/team`))).headers.get('location')).toBe('/team/');
    const page = await h.handle(new Request(`${HUB}/team/`));
    expect(await page.text()).toContain('<div id="root">');
    expect(page.headers.get('content-security-policy')).toContain("frame-ancestors 'none'");
    expect(page.headers.get('cache-control')).toBe('no-store');
    expect((await h.handle(new Request(`${HUB}/assets/index.js`))).status).toBe(200);
  });

  it('joins with a passkey, then reaches only the person’s rooms', async () => {
    const h = make();
    const { cookie, setCookie, key } = await joined(h);
    expect(setCookie).toMatch(/HttpOnly; SameSite=Strict; Max-Age=43200; Secure/);
    expect(setCookie).toContain('Path=/team');

    const me = (await (await api(h, 'me', { cookie })).json()) as { identity: string; channels: string[] };
    expect(me).toMatchObject({ identity: 'dana', channels: ['kart'] });
    expect((await api(h, 'rooms/kart', { cookie })).status).toBe(200);
    expect((await api(h, 'rooms/secret-project', { cookie })).status).toBe(400);
    const sent = await postJson(h, 'send', { channel: 'kart', text: '@Builder hello' }, { cookie });
    expect(await sent.json()).toMatchObject({ from: 'dana', to: 'Codex', verified: true });
    const teams = (await (await api(h, 'teams?channel=kart', { cookie })).json()) as { applied: unknown[] };
    expect(teams.applied).toHaveLength(1);

    // The operator's API is not here.
    expect((await api(h, 'identities', { cookie })).status).toBe(404);

    // Signing in again with the passkey.
    const options = (await (await postJson(h, 'sign-in/options', {})).json()) as { challenge: string };
    const again = await postJson(h, 'sign-in', { credential: key.get(options.challenge) });
    expect(again.status).toBe(200);

    // Signing out ends the session.
    const out = await postJson(h, 'sign-out', {}, { cookie });
    expect(out.headers.get('set-cookie')).toContain('Max-Age=0');
    expect((await api(h, 'me', { cookie })).status).toBe(401);
  });

  it('refuses requests without a session, from other sites, and passkeys on an IP address', async () => {
    const h = make();
    expect((await api(h, 'me')).status).toBe(401);
    const { cookie } = await joined(h);
    expect((await postJson(h, 'send', { channel: 'kart', text: 'x' }, { cookie, origin: null })).status).toBe(403);
    expect(
      (await postJson(h, 'send', { channel: 'kart', text: 'x' }, { cookie, origin: 'https://claude.ai' })).status,
    ).toBe(403);
    const local = await h.handle(
      new Request('http://127.0.0.1:8765/team/api/sign-in/options', {
        method: 'POST',
        headers: { origin: 'http://127.0.0.1:8765', 'content-type': 'application/json' },
        body: '{}',
      }),
    );
    expect(await local.json()).toMatchObject({ error: expect.stringContaining('not an IP address') });
    // A removed person's session stops at once.
    await personCommand(env, { action: 'remove', identity: 'dana' });
    expect((await api(h, 'me', { cookie })).status).toBe(401);
  });
});

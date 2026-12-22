// The hub's routes for the browser extension (docs/TEAM_ORCHESTRATION.md, 8c):
//
//   POST /ext/api/pair      { code } → { token, project, member, expires }
//   GET  /ext/api/work      the paired member's waiting tasks, each with the model to pick
//   GET  /ext/api/brief?task=&channel=   the brief for one of them
//   POST /ext/api/result    { task, channel?, text, verdict? } returns the chat's answer
//   POST /ext/api/unpair    forgets the pairing (the extension's own Unpair)
//
// Every route but pair takes the pairing token as "Authorization: Bearer ahx_...". Only
// the extension calls them: a request from a web page (an Origin that is not an
// extension's) is refused, so a site cannot use a token it does not have anyway.

import { NotFoundError, UsageError } from '../cli/commands/errors.ts';
import { extensionBrief, extensionResult, extensionWork } from '../cli/commands/extension.ts';
import type { Environment } from '../core/env.ts';
import { ExtensionError, ExtensionStore } from '../core/team/extension.ts';

export interface ExtensionRoutesOptions {
  env: Environment;
  /** Seconds to wait when a key is over its rate, or undefined. auth: pairing attempts. */
  limit: (key: string, auth: boolean) => number | undefined;
  now?: () => number;
}

const json = (value: unknown, status = 200) =>
  new Response(JSON.stringify(value), {
    status,
    headers: { 'content-type': 'application/json', 'cache-control': 'no-store' },
  });
const fail = (status: number, message: string) => json({ error: message }, status);

const EXTENSION_ORIGIN = /^(chrome-extension|moz-extension|safari-web-extension):\/\/[a-z0-9-]+$/i;

async function body(request: Request): Promise<Record<string, unknown>> {
  const text = await request.text();
  if (text.length > 600 * 1024) throw new UsageError('The request is too large.');
  try {
    const value = JSON.parse(text || '{}') as unknown;
    return value && typeof value === 'object' && !Array.isArray(value) ? (value as Record<string, unknown>) : {};
  } catch {
    throw new UsageError('The request is not JSON.');
  }
}

export function createExtensionRoutes(options: ExtensionRoutesOptions) {
  const store = new ExtensionStore(options.env, options.now ? { now: options.now } : {});
  const env = options.env;

  async function api(request: Request, route: string, url: URL): Promise<{ response: Response; who?: string }> {
    const origin = request.headers.get('origin');
    if (origin && !EXTENSION_ORIGIN.test(origin)) return { response: fail(403, 'Only the extension calls this.') };
    if (route === 'pair' && request.method === 'POST') {
      const wait = options.limit('extension-pair', true);
      if (wait) return { response: fail(429, 'Too many pairing attempts; wait a minute.') };
      const input = await body(request);
      const paired = await store.redeem(typeof input.code === 'string' ? input.code : '');
      return { response: json(paired), who: paired.identity };
    }
    const auth = request.headers.get('authorization') ?? '';
    const token = auth.startsWith('Bearer ') ? auth.slice(7).trim() : '';
    const paired = token ? await store.verify(token) : undefined;
    if (!paired) return { response: fail(401, 'Not paired, or the pairing ended: pair the extension again.') };
    const who = paired.identity;
    const wait = options.limit(`extension:${paired.id}`, false);
    if (wait) return { response: fail(429, 'Too many requests.'), who };
    if (request.method === 'GET' && route === 'work') return { response: json(await extensionWork(env, paired)), who };
    if (request.method === 'GET' && route === 'brief') {
      const task = Number(url.searchParams.get('task'));
      if (!Number.isInteger(task) || task < 1) return { response: fail(400, 'Give the task id.'), who };
      const channel = url.searchParams.get('channel') ?? undefined;
      return { response: json(await extensionBrief(env, paired, task, channel)), who };
    }
    if (request.method === 'POST' && route === 'result') {
      return { response: json(await extensionResult(env, paired, await body(request))), who };
    }
    if (request.method === 'POST' && route === 'unpair') {
      return { response: json({ removed: await store.unpair({ id: paired.id }, paired.identity) }), who };
    }
    return { response: fail(404, 'Not found.'), who };
  }

  /** Answers /ext/api requests; undefined for anything else. */
  return async function handle(request: Request, url: URL): Promise<{ response: Response; who?: string } | undefined> {
    if (!url.pathname.startsWith('/ext/api/')) return undefined;
    try {
      return await api(request, url.pathname.slice('/ext/api/'.length), url);
    } catch (error) {
      if (error instanceof NotFoundError) return { response: fail(404, error.message) };
      if (error instanceof UsageError || error instanceof ExtensionError) return { response: fail(400, error.message) };
      throw error;
    }
  };
}

// HTTP API over the CLI command layer. Uses only the Fetch API (Request and
// Response), so it runs under Bun in production and under Node in tests.
//
//   GET  /api/health
//   GET  /api/agents
//   GET  /api/projects
//   GET  /api/sessions/<id>
//   POST /api/export        body: ExportInput
//   POST /api/prepare       body: PrepareInput
//   POST /api/import        multipart form, one or more `file` fields: export zips (claude.ai, ChatGPT, Google Takeout)
//   GET  /api/links
//   POST /api/link          body: LinkInput
//   POST /api/unlink        body: { key }
//   GET  /api/meshy/balance
//   GET  /api/meshy/tasks   ?type=&since=&limit=
//   POST /api/meshy/export  body: MeshyExportInput
//   GET  /api/mcp
//   POST /api/mcp/add       body: McpAddInput
//   POST /api/mcp/remove    body: McpRemoveInput
//   GET  /api/mcp/status    agent-handoff's own server, per agent
//   POST /api/mcp/install   body: McpInstallInput (adds or repairs agent-handoff's own MCP server)
//   POST /api/mcp/uninstall body: McpInstallInput (removes it)
//   GET  /api/rooms                  team rooms (room)
//   GET  /api/rooms/<channel>        one room: participants, board, messages (room <channel>)
//   POST /api/rooms        body: { name }            (room create)
//   POST /api/send         body: { channel, text, to?, replyTo? }   (send)
//   POST /api/task         body: TaskInput                          (task ...)
//   GET  /api/identities             (identity list)
//   POST /api/identity     body: IdentityInput, no keyFile          (identity ...)
//   GET  /api/runner                 what the runner would wake: a preview, never applied here
//   GET  /api/people                 people on teams, passkeys, sessions, invites      (person list)
//   POST /api/people       body: PersonInput (invite, end, remove)                      (person ...)
//   GET  /api/teams                  applied team configurations                     (team show)
//   GET  /api/teams?channel=<name>   the configurations of the teams in a channel    (team show --channel)
//   GET  /api/teams/<project>        one, checked against today's policy             (team show <project>)
//   GET  /api/teams/<project>/brief/<member>  a member's brief                      (team brief <project> <member>)
//   GET  /api/teams/<project>/report?since=&by=  usage and today's budgets          (team report <project>)
//   GET  /api/teams/<project>/work-brief/<member>?task=&channel=  what to paste into a web chat  (brief <project> <member>)
//   GET  /api/briefs                 work waiting for web-chat members                (brief)
//   GET  /api/extensions             browser extension pairings                       (extension list)
//   POST /api/extensions             { action: pair|unpair, project, member | id }    (extension pair|unpair)
//   GET  /api/workers                API members, keys set or missing, waiting work    (worker)
//   GET  /api/a2a-members            outside A2A members, tokens set or missing, work and open tasks  (a2a)
//   POST /api/a2a-members  body: { apply: true }   send the work and follow it once  (a2a --apply)
//   GET  /api/teams/<project>/standup  the standup; POST posts it                  (team standup <project> [--post])
//   GET  /api/audit?project=&action=&actor=&limit=  the audit trail, newest first  (team audit)
//   POST /api/hub-notify-test        a test notice to each webhook                     (hub notify test)
//   POST /api/teams        body: TeamInput with action check, init, save or apply (team check|init|save|apply)
//   GET  /api/hub-policy             the hub policy (hub.json) and its problems     (hub policy)
//   POST /api/hub-policy   body: { action: 'init' }                 (hub policy init)
//   GET  /api/runner-config          this computer's runner settings for a hub, and whether a key is set
//   POST /api/runner-config body: RunnerConfigInput                  (runner config ...)
//   GET  /api/runner/hub             what a runner here would take from the hub: a preview, never applied
//   GET  /api/tunnels                which tunnel tools are installed (tunnel list)
//   GET  /api/sign-ins               live-link sign-in requests waiting for approval (mcp pending)
//   POST /api/sign-ins     body: { action: 'approve' | 'deny', request }   (mcp approve | deny)
//   GET  /api/events                 exchange changes as Server-Sent Events (names only, never contents)
//   GET  /api/hub-backup             a backup of the data folder, as a zip download    (hub backup)
//   GET  /api/hub-remote             the hub the app works with, and whether the key is set  (hub remote)
//   POST /api/hub-remote   body: { url } or { off: true }                              (hub remote <url> | --off)
//   GET  /api/operator-keys          operator keys of the hub on this computer          (hub operator-key list)
//   POST /api/operator-keys body: { action: new|revoke, label?, id? }   (hub operator-key [--label] | revoke <id>)
//
// With a remote hub set, the team routes (operator-routes.ts) go to that hub's operator
// API with the key from AGENT_HANDOFF_OPERATOR_KEY; the rest stay on this computer.
//
// Writes happen only when the body says `apply: true`; the UI always asks first.

import { eventStreamResponse } from '../core/exchange/event-stream.ts';
import { personCommand, type PersonInput } from '../cli/commands/people.ts';
import { briefCommand } from '../cli/commands/brief.ts';
import { extensionCommand, type ExtensionInput } from '../cli/commands/extension.ts';
import { sharedWatcher } from '../core/exchange/watch.ts';
import {
  agentsCommand,
  exportCommand,
  importCommand,
  linkCommand,
  linksCommand,
  prepareCommand,
  unlinkCommand,
  groupAddCommand,
  groupDeleteCommand,
  groupRemoveCommand,
  groupsCommand,
  promptCommand,
  type GroupInput,
  mcpAddCommand,
  mcpInstallCommand,
  mcpListCommand,
  mcpRemoveCommand,
  mcpStatusCommand,
  mcpUninstallCommand,
  meshyBalanceCommand,
  meshyExportCommand,
  meshyTasksCommand,
  NotFoundError,
  projectsCommand,
  sessionCommand,
  UsageError,
  type ExportInput,
  type LinkInput,
  type MeshyExportInput,
  type PrepareInput,
  type McpAddInput,
  type McpInstallInput,
  type McpRemoveInput,
} from '../cli/commands/index.ts';
import { sendCommand } from '../cli/commands/exchange.ts';
import { identityCommand, type IdentityInput } from '../cli/commands/identities.ts';
import { roomCommand } from '../cli/commands/room.ts';
import { runnerCommand } from '../cli/commands/runner.ts';
import { hubPolicyCommand, notifyTestCommand } from '../cli/commands/hub-policy.ts';
import { teamCommand, type TeamInput } from '../cli/commands/team.ts';
import { apiWorkerCommand } from '../cli/commands/api-worker.ts';
import { a2aMembersCommand } from '../cli/commands/a2a-members.ts';
import { hubRunnerCommand, KEY_ENV, runnerConfigCommand, type RunnerConfigInput } from '../cli/commands/hub-runner.ts';
import { signInsCommand } from '../cli/commands/sign-ins.ts';
import {
  OPERATOR_KEY_ENV,
  operatorKey,
  operatorKeyCommand,
  remoteHub,
  remoteHubCommand,
} from '../cli/commands/hub-ops.ts';
import { backupBytes, backupName } from '../core/backup.ts';
import { audit } from '../core/exchange/audit.ts';
import { isTeamRoute } from './operator-routes.ts';
import { taskCommand, type TaskInput } from '../cli/commands/tasks.ts';
import { tunnelChoices } from '../cli/commands/tunnel.ts';
import type { Environment } from '../core/index.ts';
import { MeshyError } from '../core/meshy/client.ts';

const LOCAL_HOSTS = new Set(['localhost', '127.0.0.1', '[::1]']);

function json(data: unknown, status = 200): Response {
  return new Response(JSON.stringify(data), {
    status,
    headers: { 'content-type': 'application/json; charset=utf-8' },
  });
}

function errorResponse(error: unknown): Response {
  if (error instanceof UsageError) return json({ error: error.message }, 400);
  if (error instanceof NotFoundError) return json({ error: error.message }, 404);
  // Meshy refused or failed: an upstream problem, not ours.
  if (error instanceof MeshyError) return json({ error: error.message }, 502);
  return json({ error: error instanceof Error ? error.message : String(error) }, 500);
}

/**
 * Session data is private, so only answer requests addressed to this machine.
 * Checking the Host header blocks DNS-rebinding pages from reading the API.
 */
function isLocalRequest(request: Request): boolean {
  const isLocal = (host: string) => LOCAL_HOSTS.has(host) || LOCAL_HOSTS.has(`[${host}]`);
  if (!isLocal(new URL(request.url).hostname)) return false;
  // A web page on another site can still send "simple" cross-site requests (a form
  // POST) to localhost with the right Host header. Browsers mark those with Origin
  // and Sec-Fetch-Site, so refuse them: only the app itself and non-browser clients
  // (CLI scripts, tests, which send neither) may call the API.
  if (request.headers.get('sec-fetch-site') === 'cross-site') return false;
  const origin = request.headers.get('origin');
  if (origin && origin !== 'null') {
    try {
      return isLocal(new URL(origin).hostname);
    } catch {
      return false;
    }
  }
  return origin !== 'null';
}

async function readJson<T>(request: Request): Promise<T> {
  try {
    return (await request.json()) as T;
  } catch {
    throw new UsageError('The request body must be JSON.');
  }
}

/** Builds the API handler. Returns undefined for paths outside `/api`, so the caller can serve static files. */
/** Options of {@link createApiHandler}. */
export interface ApiHandlerOptions {
  /** The hub's operator API calls this handler for its own data: never forward to a remote hub. */
  onHub?: boolean;
  /** For tests: how the app reaches a remote hub. */
  fetch?: typeof fetch;
}

/** Sends a team route to the remote hub's operator API with the operator key. */
async function toRemoteHub(hub: string, request: Request, route: string, search: string, fetchFn: typeof fetch) {
  const key = operatorKey();
  if (!key) {
    return json(
      {
        error: `The app works with the hub at ${hub}, but ${OPERATOR_KEY_ENV} is not set here. Set it to an operator key (hub operator-key on the hub) and start agent-handoff serve again, or switch back to this computer in Team setup → Hub.`,
      },
      400,
    );
  }
  const headers: Record<string, string> = { authorization: `Bearer ${key}` };
  for (const name of ['content-type', 'accept']) {
    const value = request.headers.get(name);
    if (value) headers[name] = value;
  }
  let response: Response;
  try {
    response = await fetchFn(`${hub}/op/api/${route}${search}`, {
      method: request.method,
      headers,
      ...(request.method === 'GET' || request.method === 'HEAD' ? {} : { body: await request.arrayBuffer() }),
      signal: request.signal,
    });
  } catch {
    return json({ error: `Could not reach the hub at ${hub}.` }, 502);
  }
  if (response.status === 401) {
    return json(
      { error: `The hub at ${hub} refused the operator key: make a new one there with hub operator-key.` },
      502,
    );
  }
  const out = new Headers();
  for (const name of ['content-type', 'content-disposition', 'cache-control']) {
    const value = response.headers.get(name);
    if (value) out.set(name, value);
  }
  return new Response(response.body, { status: response.status, headers: out });
}

export function createApiHandler(
  env: Environment,
  options: ApiHandlerOptions = {},
): (request: Request) => Promise<Response | undefined> {
  return async (request) => {
    const url = new URL(request.url);
    if (!url.pathname.startsWith('/api/')) return undefined;
    if (!isLocalRequest(request)) return json({ error: 'Only local requests are allowed' }, 403);

    try {
      const route = url.pathname.slice('/api/'.length);
      if (route === 'hub-remote') {
        if (request.method === 'GET') return json(await remoteHubCommand(env, {}, options.fetch));
        if (request.method === 'POST') {
          const body = await readJson<{ url?: string; off?: boolean }>(request);
          return json(
            await remoteHubCommand(
              env,
              { ...(body.url ? { url: body.url } : {}), ...(body.off ? { off: true } : {}) },
              options.fetch,
            ),
          );
        }
      }
      if (route === 'operator-keys' && !options.onHub) {
        if (request.method === 'GET') return json(await operatorKeyCommand(env, { action: 'list' }));
        if (request.method === 'POST') {
          const body = await readJson<{ action?: string; label?: string; id?: string }>(request);
          if (body.action !== 'new' && body.action !== 'revoke') throw new UsageError('action is new or revoke.');
          return json(await operatorKeyCommand(env, body));
        }
      }
      if (!options.onHub && isTeamRoute(route)) {
        const hub = await remoteHub(env);
        if (hub) return await toRemoteHub(hub, request, route, url.search, options.fetch ?? fetch);
      }
      if (request.method === 'GET' && route === 'hub-backup') {
        const { zip } = await backupBytes(env);
        await audit(env.dataDir, { actor: 'user', action: 'backup', text: 'backup downloaded from the app' });
        return new Response(zip as Uint8Array<ArrayBuffer>, {
          headers: {
            'content-type': 'application/zip',
            'content-disposition': `attachment; filename="${backupName()}"`,
            'cache-control': 'no-store',
          },
        });
      }
      if (request.method === 'GET' && route === 'health') return json({ ok: true });
      if (request.method === 'GET' && route === 'events') {
        return eventStreamResponse(sharedWatcher(env), { signal: request.signal });
      }
      if (request.method === 'GET' && route === 'agents') return json(await agentsCommand(env));
      if (request.method === 'GET' && route === 'projects') return json(await projectsCommand(env));
      if (request.method === 'GET' && route.startsWith('sessions/')) {
        return json(await sessionCommand(env, decodeURIComponent(route.slice('sessions/'.length))));
      }
      if (request.method === 'POST' && route === 'export') {
        return json(await exportCommand(env, await readJson<ExportInput>(request)));
      }
      if (request.method === 'POST' && route === 'import') {
        let form: FormData;
        try {
          form = await request.formData();
        } catch {
          throw new UsageError('Send the export as a multipart form with one or more "file" fields.');
        }
        const parts = await Promise.all(
          form
            .getAll('file')
            .filter((f): f is File => typeof f !== 'string')
            .map(async (f) => ({ name: f.name, data: new Uint8Array(await f.arrayBuffer()) })),
        );
        return json(await importCommand(env, { parts }));
      }
      if (request.method === 'POST' && route === 'prepare') {
        return json(await prepareCommand(env, await readJson<PrepareInput>(request)));
      }
      if (request.method === 'GET' && route === 'links') return json(await linksCommand(env));
      if (request.method === 'POST' && route === 'link') {
        return json(await linkCommand(env, await readJson<LinkInput>(request)));
      }
      if (request.method === 'GET' && route === 'groups') return json(await groupsCommand(env));
      if (request.method === 'GET' && route === 'prompt') {
        const query = new URL(request.url).searchParams;
        return json(promptCommand(query.get('kind') ?? undefined, query.get('name') ?? undefined));
      }
      if (request.method === 'POST' && route === 'group/add') {
        return json(await groupAddCommand(env, await readJson<GroupInput>(request)));
      }
      if (request.method === 'POST' && route === 'group/remove') {
        return json(await groupRemoveCommand(env, await readJson<GroupInput>(request)));
      }
      if (request.method === 'POST' && route === 'group/delete') {
        return json(await groupDeleteCommand(env, (await readJson<{ name?: string }>(request)).name));
      }
      if (request.method === 'POST' && route === 'unlink') {
        return json(await unlinkCommand(env, (await readJson<{ key?: string }>(request)).key));
      }
      if (request.method === 'GET' && route === 'meshy/balance') return json(await meshyBalanceCommand());
      if (request.method === 'GET' && route === 'meshy/tasks') {
        const q = url.searchParams;
        return json(
          await meshyTasksCommand({
            ...(q.get('type') ? { type: q.get('type')! } : {}),
            ...(q.get('since') ? { since: q.get('since')! } : {}),
            ...(q.get('limit') ? { limit: Number(q.get('limit')) } : {}),
          }),
        );
      }
      if (request.method === 'POST' && route === 'meshy/export') {
        return json(await meshyExportCommand(await readJson<MeshyExportInput>(request)));
      }
      if (request.method === 'GET' && route === 'mcp') return json(await mcpListCommand(env));
      if (request.method === 'POST' && route === 'mcp/add') {
        return json(await mcpAddCommand(env, await readJson<McpAddInput>(request)));
      }
      if (request.method === 'POST' && route === 'mcp/remove') {
        return json(await mcpRemoveCommand(env, await readJson<McpRemoveInput>(request)));
      }
      if (request.method === 'GET' && route === 'mcp/status') return json(await mcpStatusCommand(env));
      if (request.method === 'POST' && route === 'mcp/install') {
        return json(await mcpInstallCommand(env, await readJson<McpInstallInput>(request)));
      }
      if (request.method === 'POST' && route === 'mcp/uninstall') {
        return json(await mcpUninstallCommand(env, await readJson<McpInstallInput>(request)));
      }
      if (request.method === 'GET' && route === 'rooms') return json(await roomCommand(env));
      if (request.method === 'GET' && route.startsWith('rooms/')) {
        return json(await roomCommand(env, { action: decodeURIComponent(route.slice('rooms/'.length)) }));
      }
      if (request.method === 'POST' && route === 'rooms') {
        const { name } = await readJson<{ name?: string }>(request);
        return json(await roomCommand(env, { action: 'create', ...(name ? { name } : {}) }));
      }
      if (request.method === 'POST' && route === 'send') {
        return json(
          await sendCommand(
            env,
            await readJson<{ channel?: string; text?: string; to?: string; replyTo?: number }>(request),
          ),
        );
      }
      if (request.method === 'POST' && route === 'task') {
        return json(await taskCommand(env, await readJson<TaskInput>(request)));
      }
      if (request.method === 'GET' && route === 'sign-ins') return json(await signInsCommand(env));
      if (request.method === 'POST' && route === 'sign-ins') {
        const body = await readJson<{ action?: string; request?: string }>(request);
        if (body.action !== 'approve' && body.action !== 'deny')
          throw new UsageError('action must be approve or deny.');
        return json(await signInsCommand(env, { action: body.action, request: body.request ?? '', by: 'app' }));
      }
      if (request.method === 'GET' && route === 'identities')
        return json(await identityCommand(env, { action: 'list' }));
      if (request.method === 'POST' && route === 'identity') {
        // A key goes back to the page, shown once; the API never writes key files to a path it is given.
        const { keyFile: _keyFile, ...input } = await readJson<IdentityInput>(request);
        return json(await identityCommand(env, input));
      }
      if (request.method === 'GET' && route === 'runner') return json(await runnerCommand(env, { apply: false }));
      // A preview only: the app never calls a vendor's API.
      if (request.method === 'GET' && route === 'workers') return json(await apiWorkerCommand(env, { apply: false }));
      if (route === 'a2a-members') {
        if (request.method === 'GET') return json(await a2aMembersCommand(env, { apply: false }));
        if (request.method === 'POST') {
          const body = await readJson<{ apply?: boolean }>(request);
          return json(await a2aMembersCommand(env, { apply: body.apply === true }));
        }
      }
      if (request.method === 'GET' && route === 'teams') {
        const channel = url.searchParams.get('channel');
        return json(await teamCommand(env, { action: 'show', ...(channel ? { channel } : {}) }));
      }
      if (request.method === 'POST' && route === 'teams') {
        const body = await readJson<TeamInput>(request);
        if (!['check', 'init', 'save', 'apply'].includes(body.action ?? '')) {
          return json({ error: 'action is check, init, save or apply.' }, 400);
        }
        return json(await teamCommand(env, body));
      }
      const standupRoute = /^teams\/([^/]+)\/standup$/.exec(route);
      if ((request.method === 'GET' || request.method === 'POST') && standupRoute) {
        return json(
          await teamCommand(env, {
            action: 'standup',
            project: decodeURIComponent(standupRoute[1]!),
            ...(request.method === 'POST' ? { post: true } : {}),
          }),
        );
      }
      if (request.method === 'GET' && route === 'audit') {
        const q = url.searchParams;
        return json(
          await teamCommand(env, {
            action: 'audit',
            ...(q.get('project') ? { project: q.get('project')! } : {}),
            ...(q.get('action') ? { actions: q.get('action')!.split(',') } : {}),
            ...(q.get('actor') ? { actor: q.get('actor')! } : {}),
            ...(q.get('since') ? { since: q.get('since')! } : {}),
            ...(q.get('limit') ? { limit: Number(q.get('limit')) } : {}),
          }),
        );
      }
      if (request.method === 'POST' && route === 'hub-notify-test') return json(await notifyTestCommand(env));
      if (route === 'extensions' && request.method === 'GET')
        return json(await extensionCommand(env, { action: 'list' }));
      if (route === 'extensions' && request.method === 'POST') {
        const body = await readJson<ExtensionInput>(request);
        if (!['pair', 'unpair'].includes(body.action ?? '')) throw new UsageError('action is pair or unpair.');
        return json(await extensionCommand(env, body));
      }
      if (route === 'people' && request.method === 'GET') return json(await personCommand(env, { action: 'list' }));
      if (route === 'people' && request.method === 'POST') {
        const body = await readJson<PersonInput>(request);
        if (!['invite', 'end', 'remove'].includes(body.action ?? ''))
          throw new UsageError('action is invite, end or remove.');
        return json(await personCommand(env, body));
      }
      const workBrief = /^teams\/([^/]+)\/work-brief\/([^/]+)$/.exec(route);
      if (request.method === 'GET' && workBrief) {
        const q = url.searchParams;
        return json(
          await briefCommand(env, {
            project: decodeURIComponent(workBrief[1]!),
            member: decodeURIComponent(workBrief[2]!),
            ...(q.get('task') ? { task: q.get('task')! } : {}),
            ...(q.get('channel') ? { channel: q.get('channel')! } : {}),
          }),
        );
      }
      if (request.method === 'GET' && route === 'briefs') return json(await briefCommand(env));
      const reportRoute = /^teams\/([^/]+)\/report$/.exec(route);
      if (request.method === 'GET' && reportRoute) {
        const since = url.searchParams.get('since');
        const by = url.searchParams.get('by');
        return json(
          await teamCommand(env, {
            action: 'report',
            project: decodeURIComponent(reportRoute[1]!),
            ...(since ? { since } : {}),
            ...(by ? { by } : {}),
          }),
        );
      }
      const briefRoute = /^teams\/([^/]+)\/brief\/([^/]+)$/.exec(route);
      if (request.method === 'GET' && briefRoute) {
        return json(
          await teamCommand(env, {
            action: 'brief',
            project: decodeURIComponent(briefRoute[1]!),
            member: decodeURIComponent(briefRoute[2]!),
          }),
        );
      }
      if (request.method === 'GET' && route.startsWith('teams/')) {
        return json(
          await teamCommand(env, { action: 'show', project: decodeURIComponent(route.slice('teams/'.length)) }),
        );
      }
      if (request.method === 'GET' && route === 'hub-policy') return json(await hubPolicyCommand(env));
      if (request.method === 'POST' && route === 'hub-policy') {
        // Only a starter can be written from the app; checking a file needs a path, so it stays on the CLI.
        const body = await readJson<{ action?: string }>(request);
        if (body.action !== 'init') return json({ error: 'Only { action: "init" } is accepted here.' }, 400);
        return json(await hubPolicyCommand(env, { action: 'init' }));
      }
      if (request.method === 'GET' && route === 'runner-config') {
        // Only whether the key is set: the key itself never leaves the process.
        return json({ ...(await runnerConfigCommand(env)), keySet: Boolean(process.env[KEY_ENV]?.trim()) });
      }
      if (request.method === 'POST' && route === 'runner-config') {
        return json(await runnerConfigCommand(env, await readJson<RunnerConfigInput>(request)));
      }
      if (request.method === 'GET' && route === 'runner/hub') {
        const key = process.env[KEY_ENV]?.trim();
        return json(await hubRunnerCommand(env, { apply: false, ...(key ? { key } : {}) }));
      }
      if (request.method === 'GET' && route === 'tunnels') return json(tunnelChoices());
      return json({ error: `No route for ${request.method} ${url.pathname}` }, 404);
    } catch (error) {
      return errorResponse(error);
    }
  };
}

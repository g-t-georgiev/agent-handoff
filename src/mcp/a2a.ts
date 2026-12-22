// The hub's Agent2Agent (A2A) endpoint (docs/TEAM_ORCHESTRATION.md, 8b).
//
//   GET  /.well-known/agent-card.json   the hub's agent card (public; names no projects)
//   POST /a2a                           JSON-RPC 2.0: message/send, tasks/get, tasks/cancel
//
// An agent platform that speaks A2A gives the team work and follows it: a message
// becomes a task on a channel's board, and the task's states are A2A's own. The A2A
// contextId is the channel, and a task id is "<channel>/<number>". The caller signs in as
// on /mcp (an identity key, a signed-in connector or the static token) and has exactly
// the rights it has there: its channels, and what it posts is remote work, so it never
// wakes a write-enabled agent unless the operator raised its trust.
//
// Not offered: streaming (message/stream, tasks/resubscribe) and push notifications;
// a client polls tasks/get. A message to an existing task adds a comment to its thread.

import type { Exchange } from '../core/exchange/exchange.ts';
import type { Caller } from '../core/exchange/identities.ts';
import { mayUse } from '../core/exchange/identities.ts';
import { TaskBoard, type ExchangeTask, type Actor } from '../core/exchange/tasks.ts';
import type { LoadedTeam } from '../core/team/brief.ts';
import { prepareTask } from '../core/team/tasks.ts';

export const A2A_PROTOCOL_VERSION = '0.3.0';
const MAX_TEXT = 64 * 1024;
const MAX_INLINE_FILE = 1024 * 1024;

/** A2A's JSON-RPC error codes, and JSON-RPC's own. */
export const A2A_ERRORS = {
  parse: -32700,
  invalidRequest: -32600,
  methodNotFound: -32601,
  invalidParams: -32602,
  internal: -32603,
  taskNotFound: -32001,
  taskNotCancelable: -32002,
  pushNotSupported: -32003,
  unsupported: -32004,
  contentType: -32005,
} as const;

class RpcError extends Error {
  constructor(
    readonly code: number,
    message: string,
  ) {
    super(message);
  }
}

/** The hub's agent card. Public by A2A's design, so it says what the hub does, not what it holds. */
export function agentCard(base: string, version: string) {
  return {
    protocolVersion: A2A_PROTOCOL_VERSION,
    name: 'agent-handoff hub',
    description:
      "A team's task board. Send a message to post a task on a channel's board for the team's agents and people; follow it with tasks/get. The contextId is the channel.",
    url: `${base}/a2a`,
    preferredTransport: 'JSONRPC',
    version,
    capabilities: { streaming: false, pushNotifications: false, stateTransitionHistory: true },
    defaultInputModes: ['text/plain'],
    defaultOutputModes: ['text/plain', 'application/octet-stream'],
    securitySchemes: {
      bearer: {
        type: 'http',
        scheme: 'bearer',
        description: 'An agent-handoff identity key (identity add <name> --key), or a connector signed in with OAuth.',
      },
    },
    security: [{ bearer: [] }],
    skills: [
      {
        id: 'post-task',
        name: 'Post a task',
        description:
          'The first line of the message is the title, the rest the details. metadata may give to, tier, skill, criteria (a list) and reviewer, as on the board.',
        tags: ['tasks', 'team'],
        examples: ['Write the release notes\nShort, for players.'],
      },
    ],
  };
}

interface Part {
  kind?: string;
  text?: string;
}
interface A2AMessage {
  role?: string;
  parts?: Part[];
  messageId?: string;
  taskId?: string;
  contextId?: string;
  metadata?: Record<string, unknown>;
}

const str = (value: unknown) => (typeof value === 'string' && value.trim() ? value.trim() : undefined);

function textOf(message: A2AMessage): string {
  const parts = Array.isArray(message.parts) ? message.parts : [];
  if (parts.some((p) => p.kind !== 'text')) {
    throw new RpcError(A2A_ERRORS.contentType, 'Only text parts are taken; put files on the channel with put_file.');
  }
  const text = parts
    .map((p) => p.text ?? '')
    .join('\n')
    .trim();
  if (!text) throw new RpcError(A2A_ERRORS.invalidParams, 'The message has no text.');
  if (text.length > MAX_TEXT) throw new RpcError(A2A_ERRORS.invalidParams, 'The message is too long.');
  return text;
}

function taskRef(id: unknown): { channel: string; id: number } {
  const m = typeof id === 'string' ? /^([a-z0-9][a-z0-9-]{0,39})\/(\d{1,9})$/.exec(id) : null;
  if (!m) throw new RpcError(A2A_ERRORS.taskNotFound, 'Task ids look like <channel>/<number>.');
  return { channel: m[1]!, id: Number(m[2]) };
}

const agentMessage = (task: string, text: string, n: number) => ({
  kind: 'message',
  role: 'agent',
  messageId: `${task}#${n}`,
  taskId: task,
  parts: [{ kind: 'text', text }],
});

export interface A2AOptions {
  exchange: Exchange;
  teams: () => Promise<LoadedTeam[]>;
}

/** Answers one JSON-RPC request for a signed-in caller. */
export function createA2A({ exchange, teams }: A2AOptions) {
  const board = new TaskBoard(exchange);

  async function toA2A(channel: string, task: ExchangeTask, historyLength?: number) {
    const id = `${channel}/${task.id}`;
    const last = task.history.at(-1);
    const history = [
      {
        kind: 'message',
        role: 'user',
        messageId: `${id}#0`,
        taskId: id,
        contextId: channel,
        parts: [{ kind: 'text', text: task.text ? `${task.title}\n\n${task.text}` : task.title }],
      },
      ...task.history
        .filter((e) => e.note)
        .map((e, i) => ({ ...agentMessage(id, `${e.state}: ${e.note}`, i + 1), contextId: channel })),
    ];
    const artifacts = [];
    if (task.state === 'completed') {
      for (const f of task.files) {
        const got = await exchange.get(channel, f.name, f.version).catch(() => undefined);
        if (!got) continue;
        const part =
          got.text !== undefined
            ? { kind: 'text', text: got.text }
            : got.data && got.data.byteLength <= MAX_INLINE_FILE
              ? { kind: 'file', file: { name: f.name, bytes: Buffer.from(got.data).toString('base64') } }
              : {
                  kind: 'text',
                  text: `${f.name} (version ${f.version}) is on channel ${channel}; read it with get_file.`,
                };
        artifacts.push({ artifactId: `${f.name}@${f.version}`, name: f.name, parts: [part] });
      }
    }
    return {
      kind: 'task',
      id,
      contextId: channel,
      status: {
        state: task.state,
        timestamp: task.updated,
        ...(last?.note ? { message: { ...agentMessage(id, last.note, task.history.length), contextId: channel } } : {}),
      },
      ...(artifacts.length ? { artifacts } : {}),
      history: historyLength === undefined ? history : historyLength <= 0 ? [] : history.slice(-historyLength),
      metadata: {
        title: task.title,
        from: task.from,
        ...(task.to ? { to: task.to } : {}),
        ...(task.owner ? { owner: task.owner } : {}),
        ...(task.inReview !== undefined ? { inReview: true } : {}),
      },
    };
  }

  async function call(caller: Caller, method: string, params: Record<string, unknown>) {
    const actor: Actor = { name: caller.name, remote: true, ...(caller.identity ? { verified: true } : {}) };
    const allowed = (channel: string) => {
      if (!mayUse({ channels: caller.channels }, channel)) {
        throw new RpcError(A2A_ERRORS.taskNotFound, `No access to channel ${channel}.`);
      }
      return channel;
    };
    const historyLength = (params.historyLength ??
      (params.configuration as { historyLength?: unknown } | undefined)?.historyLength) as number | undefined;

    switch (method) {
      case 'message/send': {
        const message = (params.message ?? {}) as A2AMessage;
        const text = textOf(message);
        if (message.taskId) {
          const ref = taskRef(message.taskId);
          const task = await board.comment(allowed(ref.channel), actor, ref.id, text);
          return toA2A(ref.channel, task, typeof historyLength === 'number' ? historyLength : undefined);
        }
        const meta = { ...(params.metadata as Record<string, unknown> | undefined), ...message.metadata };
        const only = caller.channels.length === 1 && caller.channels[0] !== '*' ? caller.channels[0] : undefined;
        const channel = str(message.contextId) ?? str(meta.channel) ?? only;
        if (!channel) {
          throw new RpcError(A2A_ERRORS.invalidParams, 'Name the channel as the message contextId.');
        }
        const [first = '', ...rest] = text.split('\n');
        const title = (str(meta.title) ?? first).slice(0, 200);
        const details = str(meta.title) ? text : rest.join('\n').trim();
        const criteria = Array.isArray(meta.criteria)
          ? meta.criteria.filter((c): c is string => typeof c === 'string').slice(0, 20)
          : undefined;
        const where = allowed(channel);
        const prepared = prepareTask(await teams(), where, {
          title,
          ...(details ? { text: details } : {}),
          ...(str(meta.to) ? { to: str(meta.to)! } : {}),
          ...(str(meta.tier) ? { tier: str(meta.tier)! } : {}),
          ...(str(meta.skill) ? { skill: str(meta.skill)! } : {}),
          ...(criteria?.length ? { criteria } : {}),
          ...(str(meta.reviewer) ? { reviewer: str(meta.reviewer)! } : {}),
        });
        const task = await board.post(where, actor, prepared);
        return toA2A(where, task, typeof historyLength === 'number' ? historyLength : undefined);
      }
      case 'tasks/get': {
        const ref = taskRef(params.id);
        const task = await board.get(allowed(ref.channel), ref.id).catch(() => {
          throw new RpcError(A2A_ERRORS.taskNotFound, `No task ${String(params.id)}.`);
        });
        return toA2A(ref.channel, task, typeof historyLength === 'number' ? historyLength : undefined);
      }
      case 'tasks/cancel': {
        const ref = taskRef(params.id);
        const where = allowed(ref.channel);
        await board.get(where, ref.id).catch(() => {
          throw new RpcError(A2A_ERRORS.taskNotFound, `No task ${String(params.id)}.`);
        });
        const task = await board
          .update(where, actor, ref.id, { state: 'canceled', note: 'canceled over A2A' })
          .catch((error: Error) => {
            throw new RpcError(A2A_ERRORS.taskNotCancelable, error.message);
          });
        return toA2A(ref.channel, task);
      }
      case 'message/stream':
      case 'tasks/resubscribe':
        throw new RpcError(A2A_ERRORS.unsupported, 'Streaming is not offered; poll tasks/get.');
      case 'tasks/pushNotificationConfig/set':
      case 'tasks/pushNotificationConfig/get':
      case 'tasks/pushNotificationConfig/list':
      case 'tasks/pushNotificationConfig/delete':
        throw new RpcError(A2A_ERRORS.pushNotSupported, 'Push notifications are not offered; poll tasks/get.');
      default:
        throw new RpcError(A2A_ERRORS.methodNotFound, `No method ${method}.`);
    }
  }

  /** One JSON-RPC exchange: the parsed body in, the JSON-RPC response out (and the method, for the log). */
  return async function handle(caller: Caller, body: unknown): Promise<{ reply: unknown; method?: string }> {
    const request = body as { jsonrpc?: unknown; id?: unknown; method?: unknown; params?: unknown } | null;
    const id = request && (typeof request.id === 'string' || typeof request.id === 'number') ? request.id : null;
    const fail = (code: number, message: string) => ({ jsonrpc: '2.0', id, error: { code, message } });
    if (!request || typeof request !== 'object' || Array.isArray(request) || request.jsonrpc !== '2.0') {
      return { reply: fail(A2A_ERRORS.invalidRequest, 'Send one JSON-RPC 2.0 request.') };
    }
    if (typeof request.method !== 'string') return { reply: fail(A2A_ERRORS.invalidRequest, 'No method.') };
    const params =
      request.params && typeof request.params === 'object' ? (request.params as Record<string, unknown>) : {};
    try {
      return {
        reply: { jsonrpc: '2.0', id, result: await call(caller, request.method, params) },
        method: request.method,
      };
    } catch (error) {
      if (error instanceof RpcError) return { reply: fail(error.code, error.message), method: request.method };
      // Board refusals (no such member, not allowed, wrong state) are the caller's to fix.
      return {
        reply: fail(A2A_ERRORS.invalidParams, error instanceof Error ? error.message : String(error)),
        method: request.method,
      };
    }
  };
}

// The hub's Agent2Agent (A2A) endpoint (docs/TEAM_ORCHESTRATION.md, 8b), in protocol versions 1.0 and 0.3.
//
//   GET  /.well-known/agent-card.json   the hub's agent card (public; names no projects)
//   POST /a2a                           JSON-RPC 2.0; the A2A-Version header picks the version (none: 0.3)
//
//   1.0                    0.3                 here
//   SendMessage            message/send        posts a task, or adds to one's thread
//   SendStreamingMessage   message/stream      the same, then follows the task
//   GetTask                tasks/get           one task
//   ListTasks              -                   the tasks on the caller's channels
//   CancelTask             tasks/cancel        cancels a task the caller posted
//   SubscribeToTask        tasks/resubscribe   follows a task
//
// An agent platform that speaks A2A gives the team work and follows it: a message
// becomes a task on a channel's board, and the task's states are A2A's own. The A2A
// contextId is the channel, and a task id is "<channel>/<number>". The caller signs in as
// on /mcp (an identity key, a signed-in connector or the static token) and has exactly
// the rights it has there: its channels, and what it posts is remote work, so it never
// wakes a write-enabled agent unless the operator raised its trust.
//
// Everything below works with 0.3's shapes; core/team/a2a-v1.ts translates for 1.0.
// Push notifications are not offered: the hub would have to call addresses a caller names.

import type { Exchange } from '../core/exchange/exchange.ts';
import type { Caller } from '../core/exchange/identities.ts';
import { mayUse } from '../core/exchange/identities.ts';
import { FINAL_STATES, TaskBoard, type ExchangeTask, type Actor } from '../core/exchange/tasks.ts';
import type { ExchangeWatcher } from '../core/exchange/watch.ts';
import {
  knownVersion,
  messageFromV1,
  stateToV1,
  taskToV1,
  V1_METHODS,
  wrapV1,
  type A2AArtifact,
  type A2AMessage,
  type A2APart,
  type A2ATask,
  type A2AUpdate,
  type A2AVersion,
} from '../core/team/a2a-v1.ts';
import type { LoadedTeam } from '../core/team/brief.ts';
import { answerable, prepareTask, teamIn } from '../core/team/tasks.ts';

/** The version the card's own 0.3 fields describe. */
export const A2A_PROTOCOL_VERSION = '0.3.0';
/** The longest a call waits for a task to finish (the server's idle limit is 60 s). */
const MAX_WAIT_MS = 50_000;
/** How often a stream sends a sign of life, and checks that its caller still has access. */
const HEARTBEAT_MS = 20_000;
const MAX_TEXT = 64 * 1024;
const MAX_INLINE_FILE = 1024 * 1024;
const MAX_FILES = 10;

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
  noExtendedCard: -32007,
  version: -32009,
} as const;

/** What 1.0 calls A2A's own errors, in the error's data. */
const REASONS: Record<number, string> = {
  [A2A_ERRORS.taskNotFound]: 'TASK_NOT_FOUND',
  [A2A_ERRORS.taskNotCancelable]: 'TASK_NOT_CANCELABLE',
  [A2A_ERRORS.pushNotSupported]: 'PUSH_NOTIFICATION_NOT_SUPPORTED',
  [A2A_ERRORS.unsupported]: 'UNSUPPORTED_OPERATION',
  [A2A_ERRORS.contentType]: 'CONTENT_TYPE_NOT_SUPPORTED',
  [A2A_ERRORS.version]: 'VERSION_NOT_SUPPORTED',
};

class RpcError extends Error {
  constructor(
    readonly code: number,
    message: string,
  ) {
    super(message);
  }
}

const BEARER = 'An agent-handoff identity key (identity add <name> --key), or a connector signed in with OAuth.';

/**
 * The hub's agent card. Public by A2A's design, so it says what the hub does, not what it holds.
 * One card serves both versions: 1.0 reads supportedInterfaces and securityRequirements, 0.3 the rest.
 */
export function agentCard(base: string, version: string) {
  return {
    protocolVersion: A2A_PROTOCOL_VERSION,
    name: 'agent-handoff hub',
    description:
      "A team's task board. Send a message to post a task on a channel's board for the team's agents and people; follow it with GetTask, or as a stream. The contextId is the channel.",
    supportedInterfaces: [
      { url: `${base}/a2a`, protocolBinding: 'JSONRPC', protocolVersion: '1.0' },
      { url: `${base}/a2a`, protocolBinding: 'JSONRPC', protocolVersion: '0.3' },
    ],
    url: `${base}/a2a`,
    preferredTransport: 'JSONRPC',
    version,
    capabilities: { streaming: true, pushNotifications: false, stateTransitionHistory: true, extendedAgentCard: false },
    defaultInputModes: ['text/plain', 'application/json', 'application/octet-stream'],
    defaultOutputModes: ['text/plain', 'application/octet-stream'],
    securitySchemes: {
      bearer: {
        type: 'http',
        scheme: 'bearer',
        description: BEARER,
        httpAuthSecurityScheme: { scheme: 'Bearer', description: BEARER },
      },
    },
    security: [{ bearer: [] }],
    securityRequirements: [{ schemes: { bearer: { list: [] } } }],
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

const str = (value: unknown) => (typeof value === 'string' && value.trim() ? value.trim() : undefined);

/** A message's text (with its data as JSON), and the files that came with their bytes. */
function contentOf(message: A2AMessage): { text: string; files: Array<{ name: string; data: Uint8Array }> } {
  const files: Array<{ name: string; data: Uint8Array }> = [];
  const said: string[] = [];
  for (const p of (Array.isArray(message.parts) ? message.parts : []) as A2APart[]) {
    if (p?.kind === 'text' && typeof p.text === 'string') said.push(p.text);
    else if (p?.kind === 'data') said.push(`\`\`\`json\n${JSON.stringify(p.data, null, 2)}\n\`\`\``);
    else if (p?.kind === 'file' && typeof p.file?.bytes === 'string') {
      if (!str(p.file.name)) throw new RpcError(A2A_ERRORS.invalidParams, 'Give each file a name.');
      files.push({ name: p.file.name!, data: new Uint8Array(Buffer.from(p.file.bytes, 'base64')) });
    } else if (p?.kind === 'file' && p.file?.uri) {
      throw new RpcError(A2A_ERRORS.contentType, 'The hub downloads nothing: send the file with its bytes.');
    } else throw new RpcError(A2A_ERRORS.contentType, 'Parts are text, data, or files with their bytes.');
  }
  if (files.length > MAX_FILES) throw new RpcError(A2A_ERRORS.invalidParams, `At most ${MAX_FILES} files a message.`);
  const text = said.join('\n').trim();
  if (!text && !files.length) throw new RpcError(A2A_ERRORS.invalidParams, 'The message has no text.');
  if (text.length > MAX_TEXT) throw new RpcError(A2A_ERRORS.invalidParams, 'The message is too long.');
  return { text: text || `Files: ${files.map((f) => f.name).join(', ')}`, files };
}

function taskRef(id: unknown): { channel: string; id: number } {
  const m = typeof id === 'string' ? /^([a-z0-9][a-z0-9-]{0,39})\/(\d{1,9})$/.exec(id) : null;
  if (!m) throw new RpcError(A2A_ERRORS.taskNotFound, 'Task ids look like <channel>/<number>.');
  return { channel: m[1]!, id: Number(m[2]) };
}

const agentMessage = (channel: string, task: string, text: string, n: number | string): A2AMessage => ({
  kind: 'message',
  role: 'agent',
  messageId: `${task}#${n}`,
  taskId: task,
  contextId: channel,
  parts: [{ kind: 'text', text }],
});

const isFinal = (task: ExchangeTask) => FINAL_STATES.includes(task.state);
/** Nothing more happens until the caller says something. */
const isPaused = (task: ExchangeTask) => isFinal(task) || task.state === 'input-required';

export interface A2AOptions {
  exchange: Exchange;
  teams: () => Promise<LoadedTeam[]>;
  watcher: ExchangeWatcher;
  /** For tests: how long a call waits for a finished task, and a stream between signs of life. */
  maxWaitMs?: number;
  heartbeatMs?: number;
}

/** What comes with a request besides its body. */
export interface A2ARequest {
  /** The A2A-Version header. */
  version?: string | null;
  signal?: AbortSignal;
  /** The caller as it is now, so a stream ends when its key is revoked or its channels change. */
  caller?: () => Promise<Caller | undefined>;
}

/** Whether a request's answer is a stream. */
export function isStreaming(body: unknown): boolean {
  const method = (body as { method?: unknown } | null | undefined)?.method;
  const name = typeof method === 'string' ? (V1_METHODS[method] ?? method) : undefined;
  return name === 'message/stream' || name === 'tasks/resubscribe';
}

export interface A2AAnswer {
  method?: string;
  reply?: unknown;
  /** For a stream: JSON-RPC responses, and undefined as a sign of life. */
  events?: AsyncGenerator<unknown, void, undefined>;
}

/** Answers one JSON-RPC request for a signed-in caller. */
export function createA2A({
  exchange,
  teams,
  watcher,
  maxWaitMs = MAX_WAIT_MS,
  heartbeatMs = HEARTBEAT_MS,
}: A2AOptions) {
  const board = new TaskBoard(exchange);

  /** A completed task's result files. */
  async function artifactsOf(channel: string, task: ExchangeTask): Promise<A2AArtifact[]> {
    const artifacts: A2AArtifact[] = [];
    for (const f of task.files) {
      const got = await exchange.get(channel, f.name, f.version).catch(() => undefined);
      if (!got) continue;
      const part: A2APart =
        got.text !== undefined
          ? { kind: 'text', text: got.text }
          : got.data && got.data.byteLength <= MAX_INLINE_FILE
            ? {
                kind: 'file',
                file: {
                  name: f.name,
                  mimeType: 'application/octet-stream',
                  bytes: Buffer.from(got.data).toString('base64'),
                },
              }
            : {
                kind: 'text',
                text: `${f.name} (version ${f.version}) is on channel ${channel}; read it with get_file.`,
              };
      artifacts.push({ artifactId: `${f.name}@${f.version}`, name: f.name, parts: [part] });
    }
    return artifacts;
  }

  async function toA2A(
    channel: string,
    task: ExchangeTask,
    options: { historyLength?: number | undefined; artifacts?: boolean } = {},
  ): Promise<A2ATask> {
    const { historyLength } = options;
    const id = `${channel}/${task.id}`;
    const last = task.history.at(-1);
    const history: A2AMessage[] = [
      {
        kind: 'message',
        role: 'user',
        messageId: `${id}#0`,
        taskId: id,
        contextId: channel,
        parts: [{ kind: 'text', text: task.text ? `${task.title}\n\n${task.text}` : task.title }],
      },
      ...task.history.filter((e) => e.note).map((e, i) => agentMessage(channel, id, `${e.state}: ${e.note}`, i + 1)),
    ];
    const artifacts = task.state === 'completed' && options.artifacts !== false ? await artifactsOf(channel, task) : [];
    return {
      kind: 'task',
      id,
      contextId: channel,
      status: {
        state: task.state,
        timestamp: task.updated,
        ...(last?.note ? { message: agentMessage(channel, id, last.note, task.history.length) } : {}),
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

  /** What happens to a task from `since` on, until it is final (or, with `pause`, needs input). */
  async function* follow(
    channel: string,
    since: ExchangeTask,
    options: { pause: boolean; signal?: AbortSignal | undefined; still: () => Promise<boolean> },
  ): AsyncGenerator<{ task: ExchangeTask; updates: A2AUpdate[] } | undefined, void, undefined> {
    const id = `${channel}/${since.id}`;
    const over = options.pause ? isPaused : isFinal;
    let changed = true;
    let wake = () => {};
    const notice = () => {
      changed = true;
      wake();
    };
    const off = watcher.subscribe((event) => {
      if (event.type === 'identities' || (event.type === 'room' && event.channel === channel)) notice();
    });
    options.signal?.addEventListener('abort', notice);
    try {
      let seen = since;
      while (!over(seen)) {
        if (!changed) {
          let timer: ReturnType<typeof setTimeout> | undefined;
          await new Promise<void>((resolve) => {
            wake = resolve;
            timer = setTimeout(resolve, heartbeatMs);
          });
          clearTimeout(timer);
        }
        const news = changed;
        changed = false;
        if (options.signal?.aborted || !(await options.still())) return;
        if (!news) {
          yield undefined;
          continue;
        }
        const task = await board.get(channel, since.id);
        const updates: A2AUpdate[] = [];
        const status = (state: string, time: string, n: number | string, note?: string, final = false) =>
          updates.push({
            kind: 'status-update',
            taskId: id,
            contextId: channel,
            status: { state, timestamp: time, ...(note ? { message: agentMessage(channel, id, note, n) } : {}) },
            final,
          });
        const reported = seen.progress?.at(-1)?.time ?? '';
        for (const p of task.progress ?? []) {
          if (p.time <= reported) continue;
          const step = p.step === undefined ? '' : `Step ${p.step}${p.steps ? ` of ${p.steps}` : ''}`;
          const percent = p.percent === undefined ? '' : `${p.percent}%`;
          status(seen.state, p.time, p.time, [step, percent, p.note].filter(Boolean).join(': ') || undefined);
        }
        for (let n = seen.history.length; n < task.history.length; n++) {
          const entry = task.history[n]!;
          const end = n === task.history.length - 1 && over(task);
          if (end && task.state === 'completed') {
            for (const artifact of await artifactsOf(channel, task))
              updates.push({ kind: 'artifact-update', taskId: id, contextId: channel, artifact, lastChunk: true });
          }
          status(entry.state, entry.time, n + 1, entry.note, end);
        }
        seen = task;
        if (updates.length) yield { task, updates };
      }
    } finally {
      off();
      options.signal?.removeEventListener('abort', notice);
    }
  }

  /** The task once it is final or needs input, or as it is when the wait is over. */
  async function settled(channel: string, task: ExchangeTask, signal?: AbortSignal): Promise<ExchangeTask> {
    const limit = AbortSignal.timeout(maxWaitMs);
    const stop = signal ? AbortSignal.any([signal, limit]) : limit;
    let now = task;
    for await (const step of follow(channel, task, { pause: true, signal: stop, still: async () => true }))
      if (step) now = step.task;
    return now;
  }

  /** 1.0's ListTasks: newest change first, a page at a time. */
  async function listTasks(caller: Caller, params: Record<string, unknown>, historyLength?: number) {
    const invalid = (message: string) => new RpcError(A2A_ERRORS.invalidParams, message);
    const pageSize = params.pageSize ?? 50;
    if (typeof pageSize !== 'number' || !Number.isInteger(pageSize) || pageSize < 1 || pageSize > 100)
      throw invalid('pageSize is 1 to 100.');
    const since = str(params.statusTimestampAfter);
    const after = since === undefined ? undefined : Date.parse(since);
    if (after !== undefined && Number.isNaN(after)) throw invalid('statusTimestampAfter is not a time.');
    const state = str(params.status);
    if (state !== undefined && !/^TASK_STATE_[A-Z_]+$/.test(state)) throw invalid(`No task state ${state}.`);
    const contextId = str(params.contextId);
    // Where the last page ended: "<time> <channel>/<number>".
    const token = str(params.pageToken);
    const from = token && /^(\S+) (\S+)$/.exec(Buffer.from(token, 'base64url').toString());
    if (token && !from) throw invalid('The pageToken is not one of the hub.');
    const rows: Array<{ channel: string; task: ExchangeTask; id: string }> = [];
    for (const { channel } of await exchange.channels()) {
      if ((contextId && contextId !== channel) || !mayUse({ channels: caller.channels }, channel)) continue;
      for (const task of await board.list(channel)) {
        if (state && state !== 'TASK_STATE_UNSPECIFIED' && stateToV1(task.state) !== state) continue;
        if (after !== undefined && Date.parse(task.updated) < after) continue;
        rows.push({ channel, task, id: `${channel}/${task.id}` });
      }
    }
    const order = (a: { time: string; id: string }, b: { time: string; id: string }) =>
      a.time === b.time ? (a.id < b.id ? -1 : a.id > b.id ? 1 : 0) : a.time > b.time ? -1 : 1;
    const key = (row: (typeof rows)[number]) => ({ time: row.task.updated, id: row.id });
    rows.sort((a, b) => order(key(a), key(b)));
    const rest = from ? rows.filter((r) => order(key(r), { time: from[1]!, id: from[2]! }) > 0) : rows;
    const page = rest.slice(0, pageSize);
    const last = rest.length > page.length ? page.at(-1) : undefined;
    const artifacts = params.includeArtifacts === true;
    return {
      tasks: await Promise.all(
        page.map(async (r) => taskToV1(await toA2A(r.channel, r.task, { historyLength, artifacts }))),
      ),
      nextPageToken: last ? Buffer.from(`${last.task.updated} ${last.id}`).toString('base64url') : '',
      pageSize,
      totalSize: rows.length,
    };
  }

  type Result = { result: unknown } | { stream: AsyncGenerator<A2ATask | A2AUpdate | undefined, void, undefined> };

  async function call(
    caller: Caller,
    method: string,
    params: Record<string, unknown>,
    version: A2AVersion,
    request: A2ARequest,
  ): Promise<Result> {
    const actor: Actor = { name: caller.name, remote: true, ...(caller.identity ? { verified: true } : {}) };
    const allowed = (channel: string) => {
      if (!mayUse({ channels: caller.channels }, channel)) {
        throw new RpcError(A2A_ERRORS.taskNotFound, `No access to channel ${channel}.`);
      }
      return channel;
    };
    const found = async (id: unknown): Promise<{ channel: string; task: ExchangeTask }> => {
      const ref = taskRef(id);
      const channel = allowed(ref.channel);
      const task = await board.get(channel, ref.id).catch(() => {
        throw new RpcError(A2A_ERRORS.taskNotFound, `No task ${String(id)}.`);
      });
      return { channel, task };
    };
    const configuration = (params.configuration ?? {}) as Record<string, unknown>;
    const length = params.historyLength ?? configuration.historyLength;
    const historyLength = typeof length === 'number' ? length : undefined;
    const single = (task: A2ATask) => ({ result: version === '1.0' ? taskToV1(task) : task });
    const stream = (channel: string, task: ExchangeTask, pause: boolean): Result => ({
      stream: (async function* () {
        yield await toA2A(channel, task, { historyLength });
        const still = async () => {
          const now = request.caller ? await request.caller() : caller;
          return now !== undefined && mayUse({ channels: now.channels }, channel);
        };
        for await (const step of follow(channel, task, { pause, signal: request.signal, still })) {
          if (step) yield* step.updates;
          else yield undefined;
        }
      })(),
    });

    /** Posts the message as a task, or adds it to the thread of the task it names. */
    async function send(): Promise<{ channel: string; task: ExchangeTask }> {
      const message = version === '1.0' ? messageFromV1(params.message) : ((params.message ?? {}) as A2AMessage);
      const { text, files } = contentOf(message);
      /** Puts the message's files on the channel; what to add to its text. */
      const keep = async (channel: string) => {
        const names: string[] = [];
        for (const f of files) {
          const put = await exchange.put(channel, f.name, f.data, undefined, actor);
          names.push(`${put.name} (version ${put.version})`);
        }
        return names.length ? `\n\nFiles on the channel: ${names.join(', ')}.` : '';
      };
      if (message.taskId) {
        const { channel, task } = await found(message.taskId);
        if (message.contextId && message.contextId !== channel) {
          throw new RpcError(A2A_ERRORS.invalidParams, `Task ${message.taskId} is not in ${message.contextId}.`);
        }
        if (version === '1.0' && isFinal(task)) {
          throw new RpcError(A2A_ERRORS.unsupported, `Task ${message.taskId} is ${task.state}; send a new message.`);
        }
        const after = await board.comment(channel, actor, task.id, `${text}${await keep(channel)}`);
        // Whoever posted the task answers its question: the task goes on.
        const poster = task.from.toLowerCase() === actor.name.toLowerCase() && (!task.verified || actor.verified);
        const team = teamIn(await teams(), channel, task.project);
        if (after.state !== 'input-required' || !poster || (team && !answerable(team, after)))
          return { channel, task: after };
        const answered = await board.answer(channel, actor, task.id, {
          note: `${actor.name} answered; see the last comment.`,
          ...((after.owner ?? after.to) ? { to: (after.owner ?? after.to)! } : {}),
        });
        return { channel, task: answered };
      }
      const meta = { ...(params.metadata as Record<string, unknown> | undefined), ...message.metadata };
      const only = caller.channels.length === 1 && caller.channels[0] !== '*' ? caller.channels[0] : undefined;
      const channel = str(message.contextId) ?? str(meta.channel) ?? only;
      if (!channel) throw new RpcError(A2A_ERRORS.invalidParams, 'Name the channel as the message contextId.');
      const [first = '', ...rest] = text.split('\n');
      const title = (str(meta.title) ?? first).slice(0, 200);
      const details = str(meta.title) ? text : rest.join('\n').trim();
      const criteria = Array.isArray(meta.criteria)
        ? meta.criteria.filter((c): c is string => typeof c === 'string').slice(0, 20)
        : undefined;
      allowed(channel);
      const prepared = prepareTask(await teams(), channel, {
        title,
        ...(details ? { text: details } : {}),
        ...(str(meta.to) ? { to: str(meta.to)! } : {}),
        ...(str(meta.tier) ? { tier: str(meta.tier)! } : {}),
        ...(str(meta.skill) ? { skill: str(meta.skill)! } : {}),
        ...(criteria?.length ? { criteria } : {}),
        ...(str(meta.reviewer) ? { reviewer: str(meta.reviewer)! } : {}),
      });
      const added = await keep(channel);
      if (added) prepared.text = `${prepared.text ?? ''}${added}`.trim();
      return { channel, task: await board.post(channel, actor, prepared) };
    }

    switch (method) {
      case 'message/send': {
        const sent = await send();
        // 1.0 waits unless told not to; 0.3 only when asked to.
        const wait = version === '1.0' ? configuration.returnImmediately !== true : configuration.blocking === true;
        const task = wait ? await settled(sent.channel, sent.task, request.signal) : sent.task;
        const out = await toA2A(sent.channel, task, { historyLength });
        return { result: version === '1.0' ? wrapV1(out) : out };
      }
      case 'message/stream': {
        const { channel, task } = await send();
        return stream(channel, task, true);
      }
      case 'tasks/resubscribe': {
        const { channel, task } = await found(params.id);
        if (isFinal(task)) {
          throw new RpcError(
            A2A_ERRORS.unsupported,
            `Task ${String(params.id)} is ${task.state}; there is nothing to follow.`,
          );
        }
        return stream(channel, task, false);
      }
      case 'tasks/get': {
        const { channel, task } = await found(params.id);
        return single(await toA2A(channel, task, { historyLength }));
      }
      case 'tasks/list':
        return { result: await listTasks(caller, params, historyLength) };
      case 'tasks/cancel': {
        const { channel, task } = await found(params.id);
        const canceled = await board
          .update(channel, actor, task.id, { state: 'canceled', note: 'canceled over A2A' })
          .catch((error: Error) => {
            throw new RpcError(A2A_ERRORS.taskNotCancelable, error.message);
          });
        return single(await toA2A(channel, canceled));
      }
      case 'agent/getAuthenticatedExtendedCard':
        throw new RpcError(
          version === '1.0' ? A2A_ERRORS.unsupported : A2A_ERRORS.noExtendedCard,
          'The public agent card is the only one.',
        );
      case 'tasks/pushNotificationConfig/set':
      case 'tasks/pushNotificationConfig/get':
      case 'tasks/pushNotificationConfig/list':
      case 'tasks/pushNotificationConfig/delete':
        throw new RpcError(
          A2A_ERRORS.pushNotSupported,
          'Push notifications are not offered; follow the task as a stream.',
        );
      default:
        throw new RpcError(A2A_ERRORS.methodNotFound, `No method ${method}.`);
    }
  }

  /** One JSON-RPC exchange: the parsed body in, the response or a stream of them out (and the method, for the log). */
  return async function handle(caller: Caller, body: unknown, context: A2ARequest = {}): Promise<A2AAnswer> {
    const request = body as { jsonrpc?: unknown; id?: unknown; method?: unknown; params?: unknown } | null;
    const id = request && (typeof request.id === 'string' || typeof request.id === 'number') ? request.id : null;
    const asked = context.version?.trim();
    const version = asked ? knownVersion(asked) : '0.3';
    const fail = (code: number, message: string) => ({
      jsonrpc: '2.0',
      id,
      error: {
        code,
        message,
        ...(version !== '0.3' && REASONS[code]
          ? {
              data: [
                {
                  '@type': 'type.googleapis.com/google.rpc.ErrorInfo',
                  reason: REASONS[code],
                  domain: 'a2a-protocol.org',
                },
              ],
            }
          : {}),
      },
    });
    // Board refusals (no such member, not allowed, wrong state) are the caller's to fix.
    const failed = (error: unknown) =>
      error instanceof RpcError
        ? fail(error.code, error.message)
        : fail(A2A_ERRORS.invalidParams, error instanceof Error ? error.message : String(error));
    if (!request || typeof request !== 'object' || Array.isArray(request) || request.jsonrpc !== '2.0') {
      return { reply: fail(A2A_ERRORS.invalidRequest, 'Send one JSON-RPC 2.0 request.') };
    }
    if (typeof request.method !== 'string') return { reply: fail(A2A_ERRORS.invalidRequest, 'No method.') };
    const method = request.method;
    if (!version) {
      return { reply: fail(A2A_ERRORS.version, `The hub speaks A2A 1.0 and 0.3, not ${asked}.`), method };
    }
    const name = version === '1.0' ? V1_METHODS[method] : method === 'tasks/list' ? undefined : method;
    if (!name) {
      return { reply: fail(A2A_ERRORS.methodNotFound, `No method ${method} in A2A ${version}.`), method };
    }
    if (version === '0.3' && V1_METHODS[method]) {
      const why = `${method} is A2A 1.0: send the header A2A-Version: 1.0.`;
      return { reply: fail(A2A_ERRORS.methodNotFound, why), method };
    }
    const params =
      request.params && typeof request.params === 'object' ? (request.params as Record<string, unknown>) : {};
    try {
      const answer = await call(caller, name, params, version, context);
      if ('result' in answer) return { reply: { jsonrpc: '2.0', id, result: answer.result }, method };
      const events = (async function* () {
        try {
          for await (const event of answer.stream) {
            yield event && { jsonrpc: '2.0', id, result: version === '1.0' ? wrapV1(event) : event };
          }
        } catch (error) {
          yield failed(error);
        }
      })();
      return { events, method };
    } catch (error) {
      return { reply: failed(error), method };
    }
  };
}

// The hub as an A2A client (docs/TEAM_ORCHESTRATION.md, 8d): it reaches outside agents
// that are team members of kind "a2a". It speaks A2A 1.0 and 0.3, whichever the agent's
// card offers first; callers use 0.3's method names and shapes (a2a-v1.ts translates).
//
// An agent is named by its card's address, or by the base address it serves the card
// under (/.well-known/agent-card.json). The card's JSON-RPC address must be on the same
// origin, over https unless it is this computer, so a card can never point the hub at
// another host. Nothing else an agent returns is ever fetched.

import { randomUUID } from 'node:crypto';
import {
  knownVersion,
  messageFromV1,
  messageToV1,
  taskFromV1,
  V1_METHODS,
  VERSION_HEADER,
  type A2AMessage,
  type A2APart,
  type A2ATask,
  type A2AVersion,
} from './a2a-v1.ts';

export type { A2AMessage, A2APart, A2ATask } from './a2a-v1.ts';

export type Fetch = (url: string, init: RequestInit) => Promise<Response>;

const TIMEOUT_MS = 30_000;
const MAX_RESPONSE = 4 * 1024 * 1024;
const LOCAL = new Set(['localhost', '127.0.0.1', '[::1]']);

export class A2AClientError extends Error {
  override name = 'A2AClientError';
  constructor(
    message: string,
    /** The JSON-RPC error code, when the agent answered with one. */
    readonly code?: number,
  ) {
    super(message);
  }
}

export interface A2AAgent {
  /** The card's address. */
  card: string;
  /** Where JSON-RPC goes. */
  endpoint: string;
  name: string;
  version: A2AVersion;
  /** Goes with every request, when the card names one. */
  tenant?: string;
}

const isLocal = (url: URL) => LOCAL.has(url.hostname);

/** The address of an agent's card, from what the configuration gives. */
export function cardAddress(agent: string): string {
  const url = new URL(agent);
  if (url.protocol !== 'https:' && !(url.protocol === 'http:' && isLocal(url))) {
    throw new A2AClientError(`${url.origin} is not https; outside agents are reached over https only.`);
  }
  if (url.pathname.endsWith('.json')) return url.href;
  return `${url.origin}${url.pathname.replace(/\/+$/, '')}/.well-known/agent-card.json`;
}

async function readJson(response: Response): Promise<unknown> {
  const length = Number(response.headers.get('content-length') ?? 0);
  if (length > MAX_RESPONSE) throw new A2AClientError('The agent answered with too much data.');
  const text = await response.text();
  if (text.length > MAX_RESPONSE) throw new A2AClientError('The agent answered with too much data.');
  try {
    return JSON.parse(text) as unknown;
  } catch {
    throw new A2AClientError('The agent did not answer with JSON.');
  }
}

const headers = (token?: string): Record<string, string> => ({
  accept: 'application/json',
  ...(token ? { authorization: `Bearer ${token}` } : {}),
});

/** The first address on a 1.0 card the hub can talk to; undefined when the card is a 0.3 one. */
function interfaceOf(value: unknown, card: string): { url: string; version: A2AVersion; tenant?: string } | undefined {
  if (!Array.isArray(value) || !value.length) return undefined;
  const all = value.map(
    (i) => (i ?? {}) as { url?: unknown; protocolBinding?: unknown; protocolVersion?: unknown; tenant?: unknown },
  );
  for (const i of all) {
    const version = typeof i.protocolVersion === 'string' ? knownVersion(i.protocolVersion) : undefined;
    if (version && typeof i.url === 'string' && String(i.protocolBinding).toUpperCase() === 'JSONRPC')
      return { url: i.url, version, ...(typeof i.tenant === 'string' && i.tenant ? { tenant: i.tenant } : {}) };
  }
  const offers = all.map((i) => `${String(i.protocolBinding)} ${String(i.protocolVersion)}`).join(', ');
  throw new A2AClientError(
    `The agent at ${card} offers ${offers.slice(0, 200)}; the hub speaks A2A 1.0 and 0.3 over JSON-RPC.`,
  );
}

/** Reads an agent's card and checks where its JSON-RPC address points. */
export async function resolveAgent(agent: string, fetchFn: Fetch, token?: string): Promise<A2AAgent> {
  const card = cardAddress(agent);
  let response: Response;
  try {
    response = await fetchFn(card, {
      headers: headers(token),
      redirect: 'error',
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
  } catch (error) {
    throw new A2AClientError(`Could not read the agent card at ${card}: ${(error as Error).message}`);
  }
  if (!response.ok) throw new A2AClientError(`The agent card at ${card} answered ${response.status}.`);
  const body = (await readJson(response)) as {
    url?: unknown;
    name?: unknown;
    preferredTransport?: unknown;
    supportedInterfaces?: unknown;
  };
  const offered = interfaceOf(body.supportedInterfaces, card);
  const address = offered?.url ?? body.url;
  if (typeof address !== 'string') throw new A2AClientError(`The agent card at ${card} gives no url.`);
  let endpoint: URL;
  try {
    endpoint = new URL(address, card);
  } catch {
    throw new A2AClientError(`The agent card at ${card} gives a url that is not an address.`);
  }
  // localhost, 127.0.0.1 and [::1] are all this computer: keep calling the name the card was read from.
  const from = new URL(card);
  if (isLocal(endpoint) && isLocal(from)) endpoint.hostname = from.hostname;
  if (endpoint.origin !== from.origin) {
    throw new A2AClientError(
      `The agent card at ${card} points to ${endpoint.origin}; the hub only calls the card's own origin. If that is the agent's right address, use it for the member's "agent".`,
    );
  }
  if (!offered && typeof body.preferredTransport === 'string' && body.preferredTransport.toUpperCase() !== 'JSONRPC') {
    throw new A2AClientError(`The agent at ${card} prefers ${body.preferredTransport}; the hub speaks JSON-RPC only.`);
  }
  return {
    card,
    endpoint: endpoint.href,
    name: typeof body.name === 'string' ? body.name.slice(0, 80) : endpoint.host,
    version: offered?.version ?? '0.3',
    ...(offered?.tenant ? { tenant: offered.tenant } : {}),
  };
}

/** A request's parameters as A2A 1.0 has them. */
function paramsToV1(agent: A2AAgent, params: Record<string, unknown>): Record<string, unknown> {
  const { message, configuration, ...rest } = params;
  const { blocking, ...config } = (configuration ?? {}) as Record<string, unknown>;
  return {
    ...rest,
    ...(message ? { message: messageToV1(message as A2AMessage) } : {}),
    // 1.0 waits for the task to finish unless told not to.
    ...(configuration ? { configuration: { ...config, returnImmediately: blocking === false } } : {}),
    ...(agent.tenant ? { tenant: agent.tenant } : {}),
  };
}

/** A 1.0 result in 0.3's shape: SendMessage wraps it, GetTask and CancelTask return the task itself. */
function resultFromV1(value: unknown): unknown {
  const wrapped = value as { task?: unknown; message?: unknown } | null;
  if (wrapped && typeof wrapped === 'object' && wrapped.message) return messageFromV1(wrapped.message);
  return taskFromV1(wrapped && typeof wrapped === 'object' && wrapped.task ? wrapped.task : value);
}

/** One JSON-RPC call, by its 0.3 name. Returns the result, or throws the agent's error. */
export async function a2aCall(
  agent: A2AAgent,
  method: 'message/send' | 'tasks/get' | 'tasks/cancel',
  params: Record<string, unknown>,
  fetchFn: Fetch,
  token?: string,
): Promise<unknown> {
  const v1 = agent.version === '1.0';
  const call = v1
    ? { method: Object.keys(V1_METHODS).find((m) => V1_METHODS[m] === method), params: paramsToV1(agent, params) }
    : { method, params };
  let response: Response;
  try {
    response = await fetchFn(agent.endpoint, {
      method: 'POST',
      headers: {
        ...headers(token),
        'content-type': 'application/json',
        ...(v1 ? { [VERSION_HEADER]: agent.version } : {}),
      },
      body: JSON.stringify({ jsonrpc: '2.0', id: randomUUID(), ...call }),
      redirect: 'error',
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
  } catch (error) {
    throw new A2AClientError(`Could not reach ${agent.name}: ${(error as Error).message}`);
  }
  if (response.status === 401 || response.status === 403) {
    throw new A2AClientError(`${agent.name} refused the hub (${response.status}); check its token.`);
  }
  if (!response.ok) throw new A2AClientError(`${agent.name} answered ${response.status}.`);
  const body = (await readJson(response)) as { result?: unknown; error?: { code?: unknown; message?: unknown } };
  if (body.error) {
    const code = typeof body.error.code === 'number' ? body.error.code : undefined;
    const message = typeof body.error.message === 'string' ? body.error.message.slice(0, 300) : 'error';
    throw new A2AClientError(`${agent.name}: ${message}`, code);
  }
  if (body.result === undefined) throw new A2AClientError(`${agent.name} answered without a result.`);
  return v1 ? resultFromV1(body.result) : body.result;
}

/** A user message to send: text, in a conversation, optionally to an existing task. */
export function userMessage(
  text: string,
  options: { contextId?: string; taskId?: string; metadata?: Record<string, unknown> } = {},
): A2AMessage {
  return {
    kind: 'message',
    role: 'user',
    messageId: randomUUID(),
    parts: [{ kind: 'text', text }],
    ...(options.contextId ? { contextId: options.contextId } : {}),
    ...(options.taskId ? { taskId: options.taskId } : {}),
    ...(options.metadata ? { metadata: options.metadata } : {}),
  };
}

/** What message/send or tasks/get returned: a task, or a direct answer. */
export function asReply(value: unknown): A2ATask | A2AMessage {
  const v = value as { kind?: unknown; id?: unknown; status?: { state?: unknown }; parts?: unknown } | null;
  if (v && v.kind === 'task' && typeof v.id === 'string' && typeof v.status?.state === 'string') return v as A2ATask;
  if (v && (v.kind === 'message' || Array.isArray(v.parts))) return { ...(v as A2AMessage), kind: 'message' };
  if (v && typeof v.id === 'string' && typeof v.status?.state === 'string') return { ...(v as A2ATask), kind: 'task' };
  throw new A2AClientError('The agent answered with neither a task nor a message.');
}

/** The text of a message's or artifact's parts; files given by address are named, never fetched. */
export function partsText(parts: A2APart[] | undefined): string {
  return (parts ?? [])
    .map((p) => {
      if (p.kind === 'text' && typeof p.text === 'string') return p.text;
      if (p.kind === 'data') return `\`\`\`json\n${JSON.stringify(p.data, null, 2).slice(0, 20_000)}\n\`\`\``;
      if (p.kind === 'file' && p.file?.uri)
        return `(file ${p.file.name ?? ''} at ${p.file.uri}, not downloaded)`.replace('  ', ' ');
      return '';
    })
    .filter(Boolean)
    .join('\n\n')
    .trim();
}

/** The files among parts that came with their bytes. */
export function partFiles(parts: A2APart[] | undefined): Array<{ name: string; data: Uint8Array }> {
  const out: Array<{ name: string; data: Uint8Array }> = [];
  for (const p of parts ?? []) {
    if (p.kind !== 'file' || typeof p.file?.bytes !== 'string') continue;
    out.push({ name: p.file.name ?? 'file', data: new Uint8Array(Buffer.from(p.file.bytes, 'base64')) });
  }
  return out;
}

/** A2A's final states. */
export const A2A_FINAL = ['completed', 'failed', 'canceled', 'rejected'];

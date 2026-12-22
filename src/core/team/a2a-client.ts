// The hub as an A2A client (docs/TEAM_ORCHESTRATION.md, 8d): it reaches outside agents
// that are team members of kind "a2a".
//
// An agent is named by its card's address, or by the base address it serves the card
// under (/.well-known/agent-card.json). The card's JSON-RPC address must be on the same
// origin, over https unless it is this computer, so a card can never point the hub at
// another host. Nothing else an agent returns is ever fetched.

import { randomUUID } from 'node:crypto';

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

/** A part of a message or artifact, as A2A sends it. */
export interface A2APart {
  kind: string;
  text?: string;
  file?: { name?: string; mimeType?: string; bytes?: string; uri?: string };
  data?: unknown;
}

export interface A2AMessage {
  kind: 'message';
  role: string;
  messageId: string;
  parts: A2APart[];
  taskId?: string;
  contextId?: string;
}

export interface A2ATask {
  kind: 'task';
  id: string;
  contextId?: string;
  status: { state: string; message?: A2AMessage; timestamp?: string };
  artifacts?: Array<{ artifactId?: string; name?: string; parts: A2APart[] }>;
}

export interface A2AAgent {
  /** The card's address. */
  card: string;
  /** Where JSON-RPC goes. */
  endpoint: string;
  name: string;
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
  const body = (await readJson(response)) as { url?: unknown; name?: unknown; preferredTransport?: unknown };
  if (typeof body.url !== 'string') throw new A2AClientError(`The agent card at ${card} gives no url.`);
  let endpoint: URL;
  try {
    endpoint = new URL(body.url, card);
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
  if (typeof body.preferredTransport === 'string' && body.preferredTransport.toUpperCase() !== 'JSONRPC') {
    throw new A2AClientError(`The agent at ${card} prefers ${body.preferredTransport}; the hub speaks JSON-RPC only.`);
  }
  return {
    card,
    endpoint: endpoint.href,
    name: typeof body.name === 'string' ? body.name.slice(0, 80) : endpoint.host,
  };
}

/** One JSON-RPC call. Returns the result, or throws the agent's error. */
export async function a2aCall(
  agent: A2AAgent,
  method: string,
  params: unknown,
  fetchFn: Fetch,
  token?: string,
): Promise<unknown> {
  let response: Response;
  try {
    response = await fetchFn(agent.endpoint, {
      method: 'POST',
      headers: { ...headers(token), 'content-type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: randomUUID(), method, params }),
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
  return body.result;
}

/** A user message to send: text, in a conversation, optionally to an existing task. */
export function userMessage(
  text: string,
  options: { contextId?: string; taskId?: string; metadata?: Record<string, unknown> } = {},
) {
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

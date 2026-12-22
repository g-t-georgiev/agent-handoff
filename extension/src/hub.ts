// The hub's extension routes (src/mcp/extension-http.ts), as the panel calls them.
// The pairing token is the only secret the extension holds: no identity key, API key
// or session.

export interface Pairing {
  hub: string;
  token: string;
  project: string;
  member: string;
  expires: string;
}

export interface ModelAdvice {
  vendor: string;
  alias: string;
  model: string;
  effort?: string;
}

export interface WaitingTask {
  project: string;
  member: string;
  channel: string;
  task: { id: number; title: string; tier?: string; review?: number };
  models: ModelAdvice[];
  modelNote?: string;
}

export interface Brief {
  text: string;
  notes: string[];
}

export class HubError extends Error {
  constructor(
    message: string,
    readonly status: number,
  ) {
    super(message);
  }
}

/** The hub address as typed: its origin, https unless it is this computer. */
export function hubOrigin(typed: string): string {
  const raw = typed.trim();
  const url = new URL(/^https?:\/\//i.test(raw) ? raw : `https://${raw}`);
  const local = ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname);
  if (url.protocol !== 'https:' && !local) throw new Error('The hub address must start with https://.');
  return url.origin;
}

async function call<T>(hub: string, path: string, init: RequestInit & { token?: string } = {}): Promise<T> {
  const headers: Record<string, string> = { 'content-type': 'application/json' };
  if (init.token) headers.authorization = `Bearer ${init.token}`;
  let response: Response;
  try {
    response = await fetch(`${hub}/ext/api/${path}`, { ...init, headers });
  } catch {
    throw new HubError(`Could not reach the hub at ${hub}.`, 0);
  }
  const body = (await response.json().catch(() => ({}))) as { error?: string };
  if (!response.ok) throw new HubError(body.error ?? `The hub answered ${response.status}.`, response.status);
  return body as T;
}

export const pair = (hub: string, code: string) =>
  call<Omit<Pairing, 'hub'> & { identity: string }>(hub, 'pair', { method: 'POST', body: JSON.stringify({ code }) });

export const work = (p: Pairing) =>
  call<{ waiting: WaitingTask[]; expires: string }>(p.hub, 'work', { token: p.token });

export const brief = (p: Pairing, task: WaitingTask) =>
  call<Brief>(p.hub, `brief?task=${task.task.id}&channel=${encodeURIComponent(task.channel)}`, { token: p.token });

export const answer = (
  p: Pairing,
  task: WaitingTask,
  text: string,
  verdict?: 'approve' | 'reject',
): Promise<{ file?: string }> =>
  call(p.hub, 'result', {
    method: 'POST',
    token: p.token,
    body: JSON.stringify({ task: task.task.id, channel: task.channel, text, ...(verdict ? { verdict } : {}) }),
  });

export const unpair = (p: Pairing) => call(p.hub, 'unpair', { method: 'POST', token: p.token, body: '{}' });

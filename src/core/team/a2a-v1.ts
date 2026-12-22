// A2A 1.0 on the wire, to and from the 0.3 shapes this program works with.
//
// The two versions say the same things differently: 1.0 names its methods SendMessage and
// GetTask instead of message/send and tasks/get, writes states and roles as enum names
// (TASK_STATE_WORKING, ROLE_USER), tells parts apart by the field they have instead of a
// `kind`, and wraps what a method or stream returns ({"task": ...}, {"message": ...}).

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
  metadata?: Record<string, unknown>;
}

export interface A2AArtifact {
  artifactId?: string;
  name?: string;
  parts: A2APart[];
}

export interface A2AStatus {
  state: string;
  message?: A2AMessage;
  timestamp?: string;
}

export interface A2ATask {
  kind: 'task';
  id: string;
  contextId?: string;
  status: A2AStatus;
  artifacts?: A2AArtifact[];
  history?: A2AMessage[];
  metadata?: Record<string, unknown>;
}

/** What a stream sends after the task itself. */
export type A2AUpdate =
  | { kind: 'status-update'; taskId: string; contextId: string; status: A2AStatus; final: boolean }
  | { kind: 'artifact-update'; taskId: string; contextId: string; artifact: A2AArtifact; lastChunk: true };

/** The versions spoken, as the A2A-Version header names them. */
export type A2AVersion = '0.3' | '1.0';

export const VERSION_HEADER = 'A2A-Version';

/** The version a request or an agent card names; undefined when it is not one of ours. */
export function knownVersion(value: string): A2AVersion | undefined {
  const m = /^(\d+)\.(\d+)(\.\d+)?$/.exec(value.trim());
  if (!m) return undefined;
  if (m[1] === '1' && m[2] === '0') return '1.0';
  return m[1] === '0' && m[2] === '3' ? '0.3' : undefined;
}

/** 1.0's method names, and what they are in 0.3 (`tasks/list` was not in its JSON-RPC). */
export const V1_METHODS: Record<string, string> = {
  SendMessage: 'message/send',
  SendStreamingMessage: 'message/stream',
  GetTask: 'tasks/get',
  ListTasks: 'tasks/list',
  CancelTask: 'tasks/cancel',
  SubscribeToTask: 'tasks/resubscribe',
  CreateTaskPushNotificationConfig: 'tasks/pushNotificationConfig/set',
  GetTaskPushNotificationConfig: 'tasks/pushNotificationConfig/get',
  ListTaskPushNotificationConfigs: 'tasks/pushNotificationConfig/list',
  DeleteTaskPushNotificationConfig: 'tasks/pushNotificationConfig/delete',
  GetExtendedAgentCard: 'agent/getAuthenticatedExtendedCard',
};

type Json = Record<string, unknown>;
const object = (value: unknown): Json | undefined =>
  value && typeof value === 'object' && !Array.isArray(value) ? (value as Json) : undefined;
const list = (value: unknown): unknown[] => (Array.isArray(value) ? value : []);
const text = (value: unknown) => (typeof value === 'string' && value ? value : undefined);

export const stateToV1 = (state: string) =>
  state === 'unknown' ? 'TASK_STATE_UNSPECIFIED' : `TASK_STATE_${state.toUpperCase().replaceAll('-', '_')}`;

export function stateFromV1(state: string): string {
  const name = state
    .replace(/^TASK_STATE_/, '')
    .toLowerCase()
    .replaceAll('_', '-');
  return name === 'unspecified' ? 'unknown' : name;
}

function partToV1(part: A2APart): Json {
  if (part.kind === 'file') {
    const { name, mimeType, bytes, uri } = part.file ?? {};
    return {
      ...(bytes === undefined ? { url: uri ?? '' } : { raw: bytes }),
      ...(name ? { filename: name } : {}),
      ...(mimeType ? { mediaType: mimeType } : {}),
    };
  }
  if (part.kind === 'data') return { data: part.data, mediaType: 'application/json' };
  return { text: part.text ?? '', mediaType: 'text/plain' };
}

function partFromV1(value: unknown): A2APart {
  const part = object(value) ?? {};
  if (typeof part.text === 'string') return { kind: 'text', text: part.text };
  const about = {
    ...(text(part.filename) ? { name: text(part.filename)! } : {}),
    ...(text(part.mediaType) ? { mimeType: text(part.mediaType)! } : {}),
  };
  if (typeof part.raw === 'string') return { kind: 'file', file: { ...about, bytes: part.raw } };
  if (typeof part.url === 'string') return { kind: 'file', file: { ...about, uri: part.url } };
  if ('data' in part) return { kind: 'data', data: part.data };
  return { kind: 'unknown' };
}

export function messageToV1({ kind: _kind, role, parts, ...message }: A2AMessage): Json {
  return { ...message, role: role === 'agent' ? 'ROLE_AGENT' : 'ROLE_USER', parts: parts.map(partToV1) };
}

export function messageFromV1(value: unknown): A2AMessage {
  const m = object(value) ?? {};
  return {
    kind: 'message',
    role: m.role === 'ROLE_AGENT' ? 'agent' : 'user',
    messageId: text(m.messageId) ?? '',
    parts: list(m.parts).map(partFromV1),
    ...(text(m.taskId) ? { taskId: text(m.taskId)! } : {}),
    ...(text(m.contextId) ? { contextId: text(m.contextId)! } : {}),
    ...(object(m.metadata) ? { metadata: object(m.metadata)! } : {}),
  };
}

const artifactToV1 = (artifact: A2AArtifact): Json => ({ ...artifact, parts: artifact.parts.map(partToV1) });

const statusToV1 = ({ state, message, ...status }: A2AStatus): Json => ({
  ...status,
  state: stateToV1(state),
  ...(message ? { message: messageToV1(message) } : {}),
});

export function taskToV1({ kind: _kind, status, artifacts, history, ...task }: A2ATask): Json {
  return {
    ...task,
    status: statusToV1(status),
    ...(artifacts ? { artifacts: artifacts.map(artifactToV1) } : {}),
    ...(history ? { history: history.map(messageToV1) } : {}),
  };
}

/** A task as a 1.0 agent sends it; undefined when it is none. */
export function taskFromV1(value: unknown): A2ATask | undefined {
  const t = object(value);
  const status = object(t?.status);
  if (!t || typeof t.id !== 'string' || typeof status?.state !== 'string') return undefined;
  return {
    kind: 'task',
    id: t.id,
    ...(text(t.contextId) ? { contextId: text(t.contextId)! } : {}),
    status: {
      state: stateFromV1(status.state),
      ...(object(status.message) ? { message: messageFromV1(status.message) } : {}),
      ...(text(status.timestamp) ? { timestamp: text(status.timestamp)! } : {}),
    },
    artifacts: list(t.artifacts).map((a) => ({
      ...(text(object(a)?.artifactId) ? { artifactId: text(object(a)!.artifactId)! } : {}),
      ...(text(object(a)?.name) ? { name: text(object(a)!.name)! } : {}),
      parts: list(object(a)?.parts).map(partFromV1),
    })),
  };
}

/** What SendMessage returns, and every event of a stream: the thing under its name. */
export function wrapV1(value: A2ATask | A2AMessage | A2AUpdate): Json {
  switch (value.kind) {
    case 'task':
      return { task: taskToV1(value) };
    case 'message':
      return { message: messageToV1(value) };
    case 'status-update':
      return {
        statusUpdate: { taskId: value.taskId, contextId: value.contextId, status: statusToV1(value.status) },
      };
    case 'artifact-update': {
      const { taskId, contextId, artifact, lastChunk } = value;
      return { artifactUpdate: { taskId, contextId, artifact: artifactToV1(artifact), lastChunk } };
    }
  }
}

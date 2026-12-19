// Reads Gemini CLI chat sessions.
//
// Layout, from the google-gemini/gemini-cli source (Dec 2026):
//   ~/.gemini/tmp/<project id>/chats/session-<time>-<id>.jsonl   current format
//   ~/.gemini/tmp/<project id>/chats/session-<time>-<id>.json    older, one ConversationRecord
//   ~/.gemini/tmp/<project id>/.project_root                     the project's folder
//   ~/.gemini/projects.json   { "projects": { "<folder>": "<project id>" } }
// The project id is a short slug from projects.json; older versions used the
// sha256 hex of the project folder instead.
//
// A JSONL session is a log of changes to one ConversationRecord:
//   - the first line is metadata (sessionId, startTime, ...);
//   - a line with an `id` is a message; a later line with the same id replaces it;
//   - `{ "$set": {...} }` merges fields, and rebuilds everything when it carries `messages`;
//   - `{ "$rewindTo": "<id>" }` drops that message and every one after it.

import { createHash } from 'node:crypto';
import path from 'node:path';
import type { Environment } from '../env.ts';
import type { SessionDetail, SessionMessage, SessionSummary } from '../types.ts';
import type { SessionAdapter } from './adapter.ts';
import {
  exists,
  listDirs,
  listFiles,
  normalizeProjectPath,
  parseJsonLines,
  readText,
  timeRange,
  titleFrom,
} from './files.ts';

const AGENT = 'gemini-cli';

type Part = { text?: string; functionCall?: { name?: string } } | string;

interface GeminiMessage {
  id: string;
  timestamp?: string;
  type?: string;
  content?: Part | Part[];
  toolCalls?: Array<{ name?: string }>;
}

interface ConversationRecord {
  sessionId?: string;
  startTime?: string;
  lastUpdated?: string;
  summary?: string;
  messages: GeminiMessage[];
}

type LogLine = Partial<ConversationRecord> &
  Partial<GeminiMessage> & {
    $set?: Partial<ConversationRecord>;
    $rewindTo?: string;
  };

function geminiDir(env: Environment): string {
  return path.join(env.homeDir, '.gemini');
}

/** Replays a JSONL session log into the record it describes. */
export function replayLog(lines: LogLine[]): ConversationRecord {
  const record: ConversationRecord = { messages: [] };
  for (const line of lines) {
    if (typeof line.$rewindTo === 'string') {
      const at = record.messages.findIndex((m) => m.id === line.$rewindTo);
      if (at >= 0) record.messages.splice(at);
    } else if (line.$set && typeof line.$set === 'object') {
      Object.assign(record, line.$set);
      if (!Array.isArray(record.messages)) record.messages = [];
    } else if (typeof line.id === 'string') {
      const message = line as GeminiMessage;
      const at = record.messages.findIndex((m) => m.id === message.id);
      if (at >= 0) record.messages[at] = message;
      else record.messages.push(message);
    } else {
      const { messages: _ignored, ...meta } = line;
      Object.assign(record, meta);
    }
  }
  return record;
}

function partsText(content: GeminiMessage['content']): string {
  const parts = Array.isArray(content) ? content : content === undefined ? [] : [content];
  return parts
    .map((p) => (typeof p === 'string' ? p : (p.text ?? '')))
    .join('')
    .trim();
}

function toMessage(message: GeminiMessage): SessionMessage | undefined {
  if (message.type !== 'user' && message.type !== 'gemini') return undefined;
  const text = partsText(message.content);
  const toolCalls = (message.toolCalls ?? []).map((t) => t.name).filter((n): n is string => Boolean(n));
  if (!text && toolCalls.length === 0) return undefined;
  return {
    role: message.type === 'user' ? 'user' : 'assistant',
    text,
    timestamp: message.timestamp,
    ...(toolCalls.length > 0 ? { toolCalls } : {}),
  };
}

/** Maps each project id under tmp/ to its folder. */
async function projectFolders(env: Environment): Promise<Map<string, string>> {
  const folders = new Map<string, string>();
  const registry = await readText(path.join(geminiDir(env), 'projects.json'));
  if (registry) {
    try {
      const projects = (JSON.parse(registry) as { projects?: Record<string, unknown> }).projects ?? {};
      for (const [folder, id] of Object.entries(projects)) {
        if (typeof id === 'string') folders.set(id, folder);
        // Older versions named the folder by the sha256 of the project path.
        folders.set(createHash('sha256').update(folder).digest('hex'), folder);
      }
    } catch {
      // A broken registry only costs the folder names.
    }
  }
  const tmp = path.join(geminiDir(env), 'tmp');
  for (const id of await listDirs(tmp)) {
    const root = (await readText(path.join(tmp, id, '.project_root')))?.trim();
    if (root) folders.set(id, root);
  }
  return folders;
}

async function loadChat(file: string, projectPath: string | undefined, projectId: string) {
  const raw = await readText(file);
  if (raw === undefined) return undefined;
  let record: ConversationRecord;
  if (file.endsWith('.jsonl')) {
    record = replayLog(parseJsonLines<LogLine>(raw));
  } else {
    try {
      record = JSON.parse(raw) as ConversationRecord;
      if (!Array.isArray(record.messages)) record.messages = [];
    } catch {
      return undefined;
    }
  }
  const messages = record.messages.map(toMessage).filter((m): m is SessionMessage => m !== undefined);
  const nativeId = record.sessionId ?? path.basename(file).replace(/\.jsonl?$/, '');
  const firstUser = messages.find((m) => m.role === 'user' && !m.text.startsWith('/'));
  const detail: SessionDetail = {
    id: `${AGENT}:${nativeId}`,
    agent: AGENT,
    nativeId,
    projectKey: projectPath ? normalizeProjectPath(projectPath) : `${AGENT}-dir:${projectId}`,
    projectPath,
    title: record.summary ? titleFrom(record.summary) : firstUser ? titleFrom(firstUser.text) : 'Untitled session',
    ...timeRange([record.startTime, record.lastUpdated, ...messages.map((m) => m.timestamp)]),
    messageCount: messages.length,
    sourceFile: file,
    messages,
  };
  return detail;
}

/** Every chat file, with the project it belongs to. */
async function chatFiles(env: Environment) {
  const folders = await projectFolders(env);
  const tmp = path.join(geminiDir(env), 'tmp');
  const found: Array<{ file: string; projectId: string; projectPath?: string }> = [];
  for (const projectId of await listDirs(tmp)) {
    const chats = path.join(tmp, projectId, 'chats');
    const names = [...(await listFiles(chats, '.jsonl')), ...(await listFiles(chats, '.json'))];
    for (const name of names.filter((n) => n.startsWith('session-')).sort()) {
      found.push({ file: path.join(chats, name), projectId, projectPath: folders.get(projectId) });
    }
  }
  return found;
}

/** Session adapter for Gemini CLI. */
export const geminiAdapter: SessionAdapter = {
  agent: AGENT,

  async available(env) {
    return exists(path.join(geminiDir(env), 'tmp'));
  },

  async listSessions(env) {
    const sessions: SessionSummary[] = [];
    for (const { file, projectId, projectPath } of await chatFiles(env)) {
      const session = await loadChat(file, projectPath, projectId);
      if (!session || session.messageCount === 0) continue;
      const { messages: _messages, ...summary } = session;
      sessions.push(summary);
    }
    return sessions;
  },

  async readSession(env, nativeId) {
    if (!/^[A-Za-z0-9_-]+$/.test(nativeId)) return undefined;
    for (const { file, projectId, projectPath } of await chatFiles(env)) {
      const session = await loadChat(file, projectPath, projectId);
      if (session?.nativeId === nativeId) return session;
    }
    return undefined;
  },
};

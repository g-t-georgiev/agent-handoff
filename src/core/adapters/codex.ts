// Reads OpenAI Codex CLI sessions ("rollouts").
//
// Layout, from the openai/codex source (codex-rs, Dec 2026):
//   ~/.codex/sessions/YYYY/MM/DD/rollout-<timestamp>-<session id>.jsonl
// Each line is `{ timestamp, type, payload }`. The first is `session_meta`,
// whose payload holds the session id, the working directory and git info.
// Conversation turns are `response_item` lines whose payload is a model item:
// `{ type: "message", role, content: [{ type: "input_text" | "output_text", text }] }`
// or a tool call such as `{ type: "function_call", name, arguments }`.
// Rollouts written before the `{ type, payload }` envelope put the meta object
// and the items on their own lines; both shapes are read.
// TODO(adapters): honour CODEX_HOME, which moves ~/.codex.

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

const AGENT = 'codex';

interface RolloutLine {
  timestamp?: string;
  type?: string;
  payload?: unknown;
  // Older rollouts: the meta object or the item itself.
  id?: string;
  role?: string;
  content?: unknown;
  name?: string;
}

interface SessionMeta {
  id?: string;
  cwd?: string;
  timestamp?: string;
  git?: { branch?: string };
}

interface ResponseItem {
  type?: string;
  role?: string;
  content?: Array<{ type?: string; text?: string }>;
  name?: string;
}

const TOOL_ITEMS = new Set(['function_call', 'custom_tool_call', 'local_shell_call', 'web_search_call']);

/** Text Codex injects into the conversation for the model, not typed by the user. */
const INJECTED = ['<environment_context>', '<user_instructions>', '<user_shell_command>', '# AGENTS.md instructions'];

function sessionsDir(env: Environment): string {
  return path.join(env.homeDir, '.codex', 'sessions');
}

/** Every rollout file under sessions/YYYY/MM/DD/. */
async function rolloutFiles(root: string): Promise<string[]> {
  const files: string[] = [];
  for (const year of await listDirs(root)) {
    for (const month of await listDirs(path.join(root, year))) {
      for (const day of await listDirs(path.join(root, year, month))) {
        const dir = path.join(root, year, month, day);
        for (const name of await listFiles(dir, '.jsonl')) {
          if (name.startsWith('rollout-')) files.push(path.join(dir, name));
        }
      }
    }
  }
  return files;
}

/** Splits a line into its meta or item, whichever envelope it uses. */
function unwrap(line: RolloutLine): { meta?: SessionMeta; item?: ResponseItem } {
  if (line.type === 'session_meta' && line.payload && typeof line.payload === 'object') {
    return { meta: line.payload as SessionMeta };
  }
  if (line.type === 'response_item' && line.payload && typeof line.payload === 'object') {
    return { item: line.payload as ResponseItem };
  }
  if (line.payload === undefined) {
    if (line.type === 'message' || (line.type && TOOL_ITEMS.has(line.type))) return { item: line as ResponseItem };
    if (line.type === undefined && line.id) return { meta: line as SessionMeta };
  }
  return {};
}

/** Folds the rollout's items into messages; tool calls join the assistant message they follow. */
function toMessages(lines: RolloutLine[]): SessionMessage[] {
  const messages: SessionMessage[] = [];
  for (const line of lines) {
    const { item } = unwrap(line);
    if (!item?.type) continue;
    if (item.type === 'message') {
      if (item.role !== 'user' && item.role !== 'assistant') continue;
      const text = (item.content ?? [])
        .filter((c) => (c.type === 'input_text' || c.type === 'output_text') && c.text)
        .map((c) => c.text!)
        .filter((t) => !INJECTED.some((tag) => t.trimStart().startsWith(tag)))
        .join('\n\n')
        .trim();
      if (text) messages.push({ role: item.role, text, timestamp: line.timestamp });
    } else if (TOOL_ITEMS.has(item.type)) {
      const name = item.name ?? item.type.replace(/_call$/, '');
      const last = messages.at(-1);
      if (last?.role === 'assistant') {
        last.toolCalls = [...(last.toolCalls ?? []), name];
      } else {
        messages.push({ role: 'assistant', text: '', timestamp: line.timestamp, toolCalls: [name] });
      }
    }
  }
  return messages;
}

/** Older rollouts have no cwd in their meta; Codex still told the model its folder in an injected block. */
function cwdFromContext(lines: RolloutLine[]): string | undefined {
  for (const line of lines) {
    const { item } = unwrap(line);
    if (item?.type !== 'message') continue;
    for (const c of item.content ?? []) {
      const match = c.text?.match(/<cwd>([^<]+)<\/cwd>/);
      if (match) return match[1]!.trim();
    }
  }
  return undefined;
}

async function loadRollout(file: string): Promise<SessionDetail | undefined> {
  const raw = await readText(file);
  if (raw === undefined) return undefined;
  const lines = parseJsonLines<RolloutLine>(raw);
  const meta = lines.map((l) => unwrap(l).meta).find((m) => m !== undefined);
  // The file name ends in the session id; prefer the id the session recorded.
  const nativeId = meta?.id ?? path.basename(file, '.jsonl').slice(-36);
  const messages = toMessages(lines);
  const firstUser = messages.find((m) => m.role === 'user');
  const branch = meta?.git?.branch;
  const cwd = meta?.cwd ?? cwdFromContext(lines);
  return {
    id: `${AGENT}:${nativeId}`,
    agent: AGENT,
    nativeId,
    projectKey: cwd ? normalizeProjectPath(cwd) : `${AGENT}-dir:${path.basename(path.dirname(file))}`,
    projectPath: cwd,
    title: firstUser ? titleFrom(firstUser.text) : 'Untitled session',
    ...timeRange([meta?.timestamp, ...lines.map((l) => l.timestamp)]),
    messageCount: messages.length,
    ...(branch ? { gitBranch: branch } : {}),
    sourceFile: file,
    messages,
  };
}

/** Session adapter for the OpenAI Codex CLI and the Codex IDE extension, which share the store. */
export const codexAdapter: SessionAdapter = {
  agent: AGENT,

  async available(env) {
    return exists(sessionsDir(env));
  },

  async listSessions(env) {
    const sessions: SessionSummary[] = [];
    for (const file of await rolloutFiles(sessionsDir(env))) {
      const session = await loadRollout(file);
      if (!session || session.messageCount === 0) continue;
      const { messages: _messages, ...summary } = session;
      sessions.push(summary);
    }
    return sessions;
  },

  async readSession(env, nativeId) {
    if (!/^[A-Za-z0-9_-]+$/.test(nativeId)) return undefined;
    for (const file of await rolloutFiles(sessionsDir(env))) {
      if (path.basename(file, '.jsonl').endsWith(`-${nativeId}`)) return loadRollout(file);
    }
    return undefined;
  },
};

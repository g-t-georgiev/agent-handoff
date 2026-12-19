// Reads Claude Code sessions. This also covers sessions started from the
// Claude Desktop app, its Projects tab and the IDE extensions, which run
// Claude Code and write to the same store.
//
// Layout, checked against Claude Code 2.x, Dec 2026:
//   <claudeDir>/projects/<encoded cwd>/<session id>.jsonl   one JSON record per line
//   <claudeDir>/projects/<encoded cwd>/memory/*.md          auto memory, when enabled
// The encoded directory name replaces path separators, ':' and '.' with '-',
// so it cannot be decoded reliably. The real path comes from each record's `cwd`.
// TODO(adapters): confirm where Desktop keeps its own session index and titles.

import fs from 'node:fs/promises';
import path from 'node:path';
import type { Environment } from '../env.ts';
import type { ProjectNote, SessionDetail, SessionMessage, SessionSummary } from '../types.ts';
import type { SessionAdapter } from './adapter.ts';

const AGENT = 'claude-code';
const TITLE_MAX = 80;

/** The subset of a Claude Code JSONL record this adapter reads. */
interface RawRecord {
  type?: string;
  sessionId?: string;
  cwd?: string;
  gitBranch?: string;
  timestamp?: string;
  summary?: string;
  isSidechain?: boolean;
  isMeta?: boolean;
  message?: {
    role?: string;
    content?: string | RawContentBlock[];
  };
}

interface RawContentBlock {
  type?: string;
  text?: string;
  name?: string;
}

function projectsDir(env: Environment): string {
  return path.join(env.claudeDir, 'projects');
}

async function exists(target: string): Promise<boolean> {
  try {
    await fs.access(target);
    return true;
  } catch {
    return false;
  }
}

async function listDirs(dir: string): Promise<string[]> {
  try {
    const entries = await fs.readdir(dir, { withFileTypes: true });
    return entries.filter((e) => e.isDirectory()).map((e) => e.name);
  } catch {
    return [];
  }
}

async function listFiles(dir: string, ext: string): Promise<string[]> {
  try {
    const entries = await fs.readdir(dir, { withFileTypes: true });
    return entries.filter((e) => e.isFile() && e.name.endsWith(ext)).map((e) => e.name);
  } catch {
    return [];
  }
}

/** Parses JSONL, skipping lines that are not valid JSON (a session being written can end mid-line). */
export function parseJsonl(raw: string): RawRecord[] {
  const records: RawRecord[] = [];
  for (const line of raw.split(/\r?\n/)) {
    if (!line.trim()) continue;
    try {
      const value: unknown = JSON.parse(line);
      if (value && typeof value === 'object') records.push(value as RawRecord);
    } catch {
      // Ignore partial or corrupt lines.
    }
  }
  return records;
}

/** Turns a record into a message, or undefined for records that carry no conversation text. */
function toMessage(record: RawRecord): SessionMessage | undefined {
  if (record.type !== 'user' && record.type !== 'assistant') return undefined;
  if (record.isSidechain || record.isMeta) return undefined;
  const content = record.message?.content;
  const texts: string[] = [];
  const toolCalls: string[] = [];
  if (typeof content === 'string') {
    texts.push(content);
  } else if (Array.isArray(content)) {
    for (const block of content) {
      if (block.type === 'text' && block.text) texts.push(block.text);
      if (block.type === 'tool_use' && block.name) toolCalls.push(block.name);
    }
  }
  const text = texts.join('\n\n').trim();
  // A user record made only of tool results is plumbing, not something the user said.
  if (!text && toolCalls.length === 0) return undefined;
  return {
    role: record.type,
    text,
    timestamp: record.timestamp,
    ...(toolCalls.length > 0 ? { toolCalls } : {}),
  };
}

function isCommandNoise(text: string): boolean {
  return text.startsWith('<command-') || text.startsWith('<local-command-') || text.startsWith('Caveat:');
}

function makeTitle(records: RawRecord[], messages: SessionMessage[]): string {
  // Claude Code appends summary records as the session goes; the last one is the most current.
  const summaries = records.filter((r) => r.type === 'summary' && r.summary);
  const last = summaries.at(-1)?.summary;
  if (last) return last;
  const firstUser = messages.find((m) => m.role === 'user' && m.text && !isCommandNoise(m.text));
  if (!firstUser) return 'Untitled session';
  const oneLine = firstUser.text.replace(/\s+/g, ' ').trim();
  return oneLine.length > TITLE_MAX ? `${oneLine.slice(0, TITLE_MAX - 1)}…` : oneLine;
}

/** Normalises a path so the same folder groups together whatever its slashes or drive-letter case. */
export function projectKeyFor(projectPath: string | undefined, dirName: string): string {
  if (!projectPath) return `claude-code-dir:${dirName}`;
  const unified = projectPath.replace(/\\/g, '/').replace(/\/+$/, '');
  return /^[A-Za-z]:\//.test(unified) ? unified[0]!.toLowerCase() + unified.slice(1) : unified;
}

async function loadSession(file: string, dirName: string): Promise<SessionDetail> {
  const raw = await fs.readFile(file, 'utf8');
  const records = parseJsonl(raw);
  const messages = records.map(toMessage).filter((m): m is SessionMessage => m !== undefined);
  const nativeId = path.basename(file, '.jsonl');
  const withCwd = records.find((r) => r.cwd);
  const timestamps = records
    .map((r) => r.timestamp)
    .filter((t): t is string => Boolean(t))
    .sort();
  const branch = records.findLast((r) => r.gitBranch)?.gitBranch;
  const projectPath = withCwd?.cwd;
  return {
    id: `${AGENT}:${nativeId}`,
    agent: AGENT,
    nativeId,
    projectKey: projectKeyFor(projectPath, dirName),
    projectPath,
    title: makeTitle(records, messages),
    startedAt: timestamps[0],
    updatedAt: timestamps.at(-1),
    messageCount: messages.length,
    ...(branch ? { gitBranch: branch } : {}),
    sourceFile: file,
    messages,
  };
}

/** Session adapter for Claude Code (CLI, Desktop and IDE extensions). */
export const claudeCodeAdapter: SessionAdapter = {
  agent: AGENT,

  async available(env) {
    return exists(projectsDir(env));
  },

  async listSessions(env) {
    const root = projectsDir(env);
    const sessions: SessionSummary[] = [];
    for (const dirName of await listDirs(root)) {
      for (const fileName of await listFiles(path.join(root, dirName), '.jsonl')) {
        const { messages: _messages, ...summary } = await loadSession(path.join(root, dirName, fileName), dirName);
        // Files with no conversation (only snapshots or metadata) are not sessions worth listing.
        if (summary.messageCount > 0) sessions.push(summary);
      }
    }
    return sessions;
  },

  async readSession(env, nativeId) {
    // Session ids are UUIDs; reject anything that could walk out of the store.
    if (!/^[A-Za-z0-9_-]+$/.test(nativeId)) return undefined;
    const root = projectsDir(env);
    for (const dirName of await listDirs(root)) {
      const file = path.join(root, dirName, `${nativeId}.jsonl`);
      if (await exists(file)) return loadSession(file, dirName);
    }
    return undefined;
  },

  async listNotes(env) {
    const root = projectsDir(env);
    const notes = new Map<string, ProjectNote[]>();
    for (const dirName of await listDirs(root)) {
      const memoryDir = path.join(root, dirName, 'memory');
      const files = await listFiles(memoryDir, '.md');
      if (files.length === 0) continue;
      // The memory folder has no cwd of its own; borrow it from any session in the same folder.
      const sessionFiles = await listFiles(path.join(root, dirName), '.jsonl');
      let projectPath: string | undefined;
      for (const sessionFile of sessionFiles) {
        const raw = await fs.readFile(path.join(root, dirName, sessionFile), 'utf8');
        projectPath = parseJsonl(raw).find((r) => r.cwd)?.cwd;
        if (projectPath) break;
      }
      const key = projectKeyFor(projectPath, dirName);
      const list: ProjectNote[] = [];
      for (const name of files.sort()) {
        const notePath = path.join(memoryDir, name);
        list.push({ name, path: notePath, content: await fs.readFile(notePath, 'utf8') });
      }
      notes.set(key, list);
    }
    return notes;
  },
};

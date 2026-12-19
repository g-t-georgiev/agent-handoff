// Reads Claude Desktop Chat and Cowork sessions that a Desktop build keeps on
// this computer. Best effort: Anthropic documents the layout only for Claude
// Desktop on third-party platforms (claude.com/docs/third-party/claude-desktop/
// data-storage, Dec 2026):
//
//   <app data>/Claude-3p/local-agent-mode-sessions/.../local_<id>.json   session metadata
//   <app data>/Claude-3p/local-agent-mode-sessions/.../local_<id>/       working folder:
//        audit.jsonl (the full conversation), uploads/, outputs/
//
// Community reports place the same files under Claude/ for the standard app
// (github.com/anthropics/claude-code/issues/45076). On the standard Windows
// (MSIX) app checked here, that folder held only remote-session-spaces.json and
// scheduled-tasks.json: Cowork ran remotely and Chat lives on claude.ai, so
// there was nothing local to read (use the claude.ai export for Chat).
//
// Everything is optional. Records are read like Claude Code's (type user or
// assistant with message.content), or as plain { role, content } objects.
// The app's IndexedDB cache and its cookies and credential stores are never read.

import fs from 'node:fs/promises';
import path from 'node:path';
import type { Environment } from '../env.ts';
import type { SessionDetail, SessionMessage, SessionSummary } from '../types.ts';
import type { SessionAdapter } from './adapter.ts';
import { listDirs, normalizeProjectPath, parseJsonLines, timeRange, titleFrom } from './files.ts';

const AGENT = 'claude-desktop';
const SESSION_FILE = /^local_([0-9A-Za-z-]{8,64})\.json$/;
const SESSION_DIR = /^local_([0-9A-Za-z-]{8,64})$/;
/** Key of the group for sessions without a folder. */
export const DESKTOP_NO_FOLDER_KEY = 'claude-desktop:no-folder';
const MAX_DEPTH = 6;
const MAX_FILE_BYTES = 200 * 1024 * 1024;

/** Every `local-agent-mode-sessions` folder a Desktop build may use. */
export async function desktopSessionRoots(env: Environment): Promise<string[]> {
  const apps = ['Claude', 'Claude-3p'];
  const bases = new Set<string>();
  for (const app of apps) bases.add(path.join(env.appDataDir, app));
  if (env.platform === 'win32') {
    // MSIX installs: %LOCALAPPDATA%\Claude-Data\<package>\ and the package's redirected AppData.
    for (const name of await listDirs(path.join(env.localAppDataDir, 'Claude-Data'))) {
      bases.add(path.join(env.localAppDataDir, 'Claude-Data', name));
    }
    for (const name of await listDirs(path.join(env.localAppDataDir, 'Packages'))) {
      if (!/^Claude_/i.test(name)) continue;
      for (const app of apps) bases.add(path.join(env.localAppDataDir, 'Packages', name, 'LocalCache', 'Roaming', app));
    }
  }
  const roots: string[] = [];
  for (const base of bases) {
    const root = path.join(base, 'local-agent-mode-sessions');
    if ((await fs.stat(root).catch(() => undefined))?.isDirectory()) roots.push(root);
  }
  return roots;
}

interface Found {
  id: string;
  meta?: string;
  dir?: string;
}

/** Finds sessions: `local_<id>.json` files and `local_<id>/` folders, a few levels deep. */
async function findSessions(root: string): Promise<Map<string, Found>> {
  const found = new Map<string, Found>();
  const walk = async (dir: string, depth: number) => {
    if (depth > MAX_DEPTH) return;
    const entries = await fs.readdir(dir, { withFileTypes: true }).catch(() => []);
    for (const entry of entries) {
      const full = path.join(dir, entry.name);
      if (entry.isSymbolicLink()) continue;
      if (entry.isFile()) {
        const id = SESSION_FILE.exec(entry.name)?.[1];
        if (id) found.set(id, { ...found.get(id), id, meta: full });
      } else if (entry.isDirectory()) {
        if (entry.name === 'skills-plugin' || entry.name === 'node_modules') continue;
        const id = SESSION_DIR.exec(entry.name)?.[1];
        if (id) found.set(id, { ...found.get(id), id, dir: full });
        else await walk(full, depth + 1);
      }
    }
  };
  await walk(root, 0);
  return found;
}

const str = (value: unknown) => (typeof value === 'string' && value.trim() ? value : undefined);

function iso(value: unknown): string | undefined {
  if (typeof value === 'number' && Number.isFinite(value)) {
    return new Date(value > 1e12 ? value : value * 1000).toISOString();
  }
  const text = str(value);
  return text && !Number.isNaN(Date.parse(text)) ? new Date(text).toISOString() : undefined;
}

interface Meta {
  title?: string;
  folder?: string;
  startedAt?: string;
  updatedAt?: string;
}

/** Reads what a metadata file offers, under any of the names seen or likely. */
function readMeta(raw: Record<string, unknown>): Meta {
  const folders = [raw.cwd, raw.workingDirectory, raw.folder, raw.projectPath, raw.userSelectedFolders, raw.folders]
    .flatMap((v) => (Array.isArray(v) ? v : [v]))
    .map((v) => (typeof v === 'object' && v ? (v as Record<string, unknown>).path : v))
    .map(str)
    .filter((v): v is string => v !== undefined);
  const title = str(raw.title) ?? str(raw.name) ?? str(raw.summary);
  const startedAt = iso(raw.createdAt ?? raw.created_at ?? raw.startedAt);
  const updatedAt = iso(raw.updatedAt ?? raw.updated_at ?? raw.lastActivityAt);
  return {
    ...(title ? { title } : {}),
    ...(folders[0] ? { folder: folders[0] } : {}),
    ...(startedAt ? { startedAt } : {}),
    ...(updatedAt ? { updatedAt } : {}),
  };
}

interface AuditRecord {
  type?: string;
  role?: string;
  timestamp?: string | number;
  created_at?: string | number;
  isSidechain?: boolean;
  isMeta?: boolean;
  cwd?: string;
  message?: { role?: string; content?: unknown };
  content?: unknown;
  text?: string;
}

function textOf(content: unknown): { text: string; tools: string[] } {
  if (typeof content === 'string') return { text: content, tools: [] };
  const texts: string[] = [];
  const tools: string[] = [];
  if (Array.isArray(content)) {
    for (const block of content as Array<Record<string, unknown>>) {
      if (block?.type === 'text' && typeof block.text === 'string') texts.push(block.text);
      if (block?.type === 'tool_use' && typeof block.name === 'string') tools.push(block.name);
    }
  }
  return { text: texts.join('\n\n'), tools };
}

function toMessage(record: AuditRecord): SessionMessage | undefined {
  if (record.isSidechain || record.isMeta) return undefined;
  const role = record.message?.role ?? record.role ?? record.type;
  if (role !== 'user' && role !== 'assistant') return undefined;
  const { text, tools } = textOf(record.message?.content ?? record.content ?? record.text);
  if (!text.trim() && tools.length === 0) return undefined;
  const timestamp = iso(record.timestamp ?? record.created_at);
  return {
    role,
    text: text.trim(),
    ...(timestamp ? { timestamp } : {}),
    ...(tools.length ? { toolCalls: tools } : {}),
  };
}

async function readJsonFile(file: string): Promise<Record<string, unknown>> {
  const info = await fs.stat(file).catch(() => undefined);
  if (!info?.isFile() || info.size > 5 * 1024 * 1024) return {};
  try {
    const parsed = JSON.parse(await fs.readFile(file, 'utf8')) as unknown;
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? (parsed as Record<string, unknown>) : {};
  } catch {
    return {};
  }
}

async function load(found: Found): Promise<SessionDetail> {
  const meta = found.meta ? readMeta(await readJsonFile(found.meta)) : {};
  const audit = found.dir ? path.join(found.dir, 'audit.jsonl') : undefined;
  let records: AuditRecord[] = [];
  if (audit) {
    const info = await fs.stat(audit).catch(() => undefined);
    if (info?.isFile() && info.size <= MAX_FILE_BYTES)
      records = parseJsonLines<AuditRecord>(await fs.readFile(audit, 'utf8'));
  }
  const messages = records.map(toMessage).filter((m): m is SessionMessage => m !== undefined);
  const folder = meta.folder ?? records.find((r) => r.cwd)?.cwd;
  const firstUser = messages.find((m) => m.role === 'user' && m.text);
  const times = timeRange(records.map((r) => iso(r.timestamp ?? r.created_at)));
  return {
    id: `${AGENT}:${found.id}`,
    agent: AGENT,
    nativeId: found.id,
    projectKey: folder ? normalizeProjectPath(folder) : DESKTOP_NO_FOLDER_KEY,
    ...(folder ? { projectPath: folder } : {}),
    title: meta.title ?? (firstUser ? titleFrom(firstUser.text) : 'Untitled Cowork session'),
    ...((meta.startedAt ?? times.startedAt) ? { startedAt: meta.startedAt ?? times.startedAt } : {}),
    ...((meta.updatedAt ?? times.updatedAt) ? { updatedAt: meta.updatedAt ?? times.updatedAt } : {}),
    messageCount: messages.length,
    sourceFile: audit ?? found.meta!,
    messages,
  };
}

async function all(env: Environment): Promise<Map<string, Found>> {
  const merged = new Map<string, Found>();
  for (const root of await desktopSessionRoots(env)) {
    for (const [id, f] of await findSessions(root)) merged.set(id, { ...merged.get(id), ...f });
  }
  return merged;
}

/** Session adapter for Claude Desktop Chat and Cowork sessions stored on this computer. */
export const claudeDesktopAdapter: SessionAdapter = {
  agent: AGENT,
  async available(env) {
    return (await all(env)).size > 0;
  },
  async listSessions(env): Promise<SessionSummary[]> {
    const out: SessionSummary[] = [];
    for (const found of (await all(env)).values()) {
      const { messages: _messages, ...summary } = await load(found);
      out.push(summary);
    }
    return out;
  },
  async readSession(env, nativeId) {
    const found = (await all(env)).get(nativeId);
    return found ? load(found) : undefined;
  },
};

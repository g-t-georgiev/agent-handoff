// Reads the Gemini app's conversations from an imported Google Takeout
// ("My Activity" → "Gemini Apps"; see gemini-web/takeout.ts for the format and
// the heuristics). Best effort: Takeout is an activity log, so conversations are
// rebuilt from Gemini's links and, without them, from the time between prompts.
// Every conversation belongs to one group, the Gemini app; Gem definitions, if
// the Takeout holds them, become that group's notes.

import fs from 'node:fs/promises';
import path from 'node:path';
import { geminiWebDir } from '../claude-ai/import.ts';
import type { Environment } from '../env.ts';
import {
  groupConversations,
  isGeminiActivityHtml,
  parseActivityHtml,
  parseActivityJson,
  parseGems,
  type GeminiConversation,
} from '../gemini-web/takeout.ts';
import type { ProjectNote, SessionDetail, SessionMessage, SessionSummary } from '../types.ts';
import type { ProjectInfo, SessionAdapter } from './adapter.ts';
import { listDirs } from './files.ts';

const AGENT = 'gemini-web';
/** The one group of Gemini app conversations. */
export const GEMINI_WEB_KEY = 'gemini-web:app';

async function latestSnapshot(env: Environment): Promise<string | undefined> {
  const names = (await listDirs(geminiWebDir(env))).filter((n) => /^\d{4}-\d{2}-\d{2}/.test(n)).sort();
  return names.length ? path.join(geminiWebDir(env), names.at(-1)!) : undefined;
}

async function walk(dir: string, rel = ''): Promise<string[]> {
  const out: string[] = [];
  for (const entry of await fs.readdir(path.join(dir, rel), { withFileTypes: true }).catch(() => [])) {
    const child = rel ? `${rel}/${entry.name}` : entry.name;
    if (entry.isDirectory()) out.push(...(await walk(dir, child)));
    else if (entry.isFile()) out.push(child);
  }
  return out;
}

interface Loaded {
  conversations: Map<string, { conversation: GeminiConversation; file: string }>;
  notes: ProjectNote[];
}

let cache: { key: string; loaded: Loaded } | undefined;

async function load(env: Environment): Promise<Loaded> {
  const dir = await latestSnapshot(env);
  const empty: Loaded = { conversations: new Map(), notes: [] };
  if (!dir) return empty;
  const files = (await walk(dir)).filter((f) => /\.(json|html?)$/i.test(f)).sort();
  const stats = await Promise.all(
    files.map((f) => fs.stat(path.join(dir, f)).then((s) => `${f}:${s.mtimeMs}:${s.size}`)),
  );
  const key = `${dir}|${stats.join('|')}`;
  if (cache?.key === key) return cache.loaded;

  // Takeout writes one format per export; if both are present, JSON is the richer one.
  const json = files.filter((f) => f.toLowerCase().endsWith('.json'));
  const entries = [];
  let source = '';
  const gemFiles: string[] = [];
  for (const rel of json) {
    try {
      const parsed = JSON.parse(await fs.readFile(path.join(dir, rel), 'utf8')) as unknown;
      const found = parseActivityJson(parsed);
      if (found.length) {
        entries.push(...found);
        source ||= rel;
      } else if (/(^|\/)[^/]*gems?[^/]*(\/|$)/i.test(rel)) gemFiles.push(rel);
    } catch {
      // Not JSON: skip it.
    }
  }
  if (entries.length === 0) {
    for (const rel of files.filter((f) => /\.html?$/i.test(f))) {
      const html = await fs.readFile(path.join(dir, rel), 'utf8');
      if (!isGeminiActivityHtml(html)) continue;
      entries.push(...parseActivityHtml(html));
      source ||= rel;
    }
  }
  const loaded: Loaded = { conversations: new Map(), notes: [] };
  for (const conversation of groupConversations(entries)) {
    loaded.conversations.set(conversation.id, { conversation, file: path.join(dir, source) });
  }
  for (const rel of gemFiles) {
    const gems = parseGems(JSON.parse(await fs.readFile(path.join(dir, rel), 'utf8')));
    for (const gem of gems) {
      loaded.notes.push({
        name: `Gem: ${gem.name}`,
        path: path.join(dir, rel),
        content: [
          `# Gem: ${gem.name}`,
          ...(gem.description ? ['', gem.description] : []),
          ...(gem.instructions ? ['', '## Instructions', '', gem.instructions] : []),
        ].join('\n'),
      });
    }
  }
  cache = { key, loaded };
  return loaded;
}

function toMessages(conversation: GeminiConversation): SessionMessage[] {
  const messages: SessionMessage[] = [];
  for (const entry of conversation.entries) {
    const files = entry.attachments.length ? `\n\nAttached: ${entry.attachments.join(', ')}` : '';
    const prompt = entry.kind === 'canvas' ? `(${entry.prompt})` : entry.prompt;
    if (prompt || files)
      messages.push({
        role: 'user',
        text: `${prompt}${files}`.trim(),
        ...(entry.time ? { timestamp: entry.time } : {}),
      });
    if (entry.response)
      messages.push({ role: 'assistant', text: entry.response, ...(entry.time ? { timestamp: entry.time } : {}) });
  }
  return messages;
}

function summaryOf(conversation: GeminiConversation, file: string, messages: SessionMessage[]): SessionSummary {
  const times = conversation.entries
    .map((e) => e.time)
    .filter((t): t is string => Boolean(t))
    .sort();
  return {
    id: `${AGENT}:${conversation.id}`,
    agent: AGENT,
    nativeId: conversation.id,
    projectKey: GEMINI_WEB_KEY,
    title: conversation.title,
    ...(times[0] ? { startedAt: times[0] } : {}),
    ...(times.at(-1) ? { updatedAt: times.at(-1) } : {}),
    messageCount: messages.length,
    sourceFile: file,
  };
}

/** Session adapter for the Gemini app, from an imported Google Takeout. Best effort. */
export const geminiWebAdapter: SessionAdapter = {
  agent: AGENT,
  async available(env) {
    return (await latestSnapshot(env)) !== undefined;
  },
  async listSessions(env) {
    return [...(await load(env)).conversations.values()].map(({ conversation, file }) =>
      summaryOf(conversation, file, toMessages(conversation)),
    );
  },
  async readSession(env, nativeId): Promise<SessionDetail | undefined> {
    const found = (await load(env)).conversations.get(nativeId);
    if (!found) return undefined;
    const messages = toMessages(found.conversation);
    return { ...summaryOf(found.conversation, found.file, messages), messages };
  },
  async listNotes(env) {
    const { notes } = await load(env);
    return new Map(notes.length ? [[GEMINI_WEB_KEY, notes]] : []);
  },
  async listProjectInfo(env) {
    const { conversations } = await load(env);
    return new Map<string, ProjectInfo>(conversations.size ? [[GEMINI_WEB_KEY, { name: 'Gemini app (Takeout)' }]] : []);
  },
};

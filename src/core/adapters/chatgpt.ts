// Reads ChatGPT conversations from an imported data export (Settings → Data
// controls → Export data; see claude-ai/import.ts, which detects the source).
// OpenAI does not document the format; the shape below comes from public
// parsers of it, Dec 2026 (difegam.github.io/chatgpt-to-markdown "ChatGPT
// Export Format", docs.openwebui.com "Chat Export Format", the OpenAI community
// thread "Decoding Exported Data by Parsing conversations.json"). Every field is
// optional here.
//
//   conversations.json or conversations-000.json, ...
//     [{ id | conversation_id, title, create_time, update_time (Unix seconds),
//        current_node, gizmo_id?, gizmo_type?,
//        mapping: { <node id>: { id, parent, children: [ids],
//          message?: { id, author: { role: 'user' | 'assistant' | 'system' | 'tool', name? },
//                      create_time, recipient, content: { content_type, parts?: [string | object], text? },
//                      metadata: { is_visually_hidden_from_conversation? } } } } }]
//
// Edits and regenerations make `mapping` a tree; `current_node` is the leaf the
// user last saw, so the transcript is the path from the root to it. Conversations
// in a ChatGPT project carry a `gizmo_id` starting with `g-p-`; the export does
// not hold project names, instructions or files, and has no documented memory
// file, so those are not read.

import fs from 'node:fs/promises';
import path from 'node:path';
import { chatGptDir, exportFileKind, itemsOf } from '../claude-ai/import.ts';
import type { Environment } from '../env.ts';
import type { SessionDetail, SessionMessage, SessionSummary } from '../types.ts';
import type { ProjectInfo, SessionAdapter } from './adapter.ts';
import { exists, listDirs, timeRange, titleFrom } from './files.ts';

const AGENT = 'chatgpt';
/** Key of the group for conversations outside a ChatGPT project. */
export const CHATGPT_NO_PROJECT_KEY = 'chatgpt:no-project';

interface GptMessage {
  id?: string;
  author?: { role?: string; name?: string };
  create_time?: number | null;
  recipient?: string;
  content?: { content_type?: string; parts?: unknown[]; text?: string };
  metadata?: { is_visually_hidden_from_conversation?: boolean };
}

interface GptNode {
  id?: string;
  parent?: string | null;
  children?: string[];
  message?: GptMessage | null;
}

interface GptConversation {
  id?: string;
  conversation_id?: string;
  title?: string;
  create_time?: number;
  update_time?: number;
  current_node?: string;
  gizmo_id?: string | null;
  mapping?: Record<string, GptNode>;
}

const iso = (seconds: number | null | undefined) =>
  typeof seconds === 'number' && Number.isFinite(seconds) ? new Date(seconds * 1000).toISOString() : undefined;

const idOf = (c: GptConversation) => c.conversation_id ?? c.id;

const projectKeyOf = (c: GptConversation) =>
  typeof c.gizmo_id === 'string' && c.gizmo_id.startsWith('g-p-') ? `chatgpt:${c.gizmo_id}` : CHATGPT_NO_PROJECT_KEY;

/** The newest imported ChatGPT snapshot folder, if any. */
async function latestSnapshot(env: Environment): Promise<string | undefined> {
  const names = (await listDirs(chatGptDir(env))).filter((n) => /^\d{4}-\d{2}-\d{2}/.test(n)).sort();
  return names.length ? path.join(chatGptDir(env), names.at(-1)!) : undefined;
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

let cache: { key: string; conversations: Map<string, { conversation: GptConversation; file: string }> } | undefined;

async function loadConversations(env: Environment) {
  const dir = await latestSnapshot(env);
  if (!dir) return new Map<string, { conversation: GptConversation; file: string }>();
  const files = (await walk(dir)).filter((f) => exportFileKind(f) === 'conversations').sort();
  const stats = await Promise.all(
    files.map((f) => fs.stat(path.join(dir, f)).then((s) => `${f}:${s.mtimeMs}:${s.size}`)),
  );
  const key = `${dir}|${stats.join('|')}`;
  if (cache?.key === key) return cache.conversations;
  const conversations = new Map<string, { conversation: GptConversation; file: string }>();
  for (const rel of files) {
    const file = path.join(dir, rel);
    try {
      for (const item of itemsOf(JSON.parse(await fs.readFile(file, 'utf8')), 'conversations') as GptConversation[]) {
        const id = item && idOf(item);
        if (typeof id === 'string' && item.mapping) conversations.set(id, { conversation: item, file });
      }
    } catch {
      // Not JSON: skip the file.
    }
  }
  cache = { key, conversations };
  return conversations;
}

/** The nodes from the root to `current_node`; falls back to the newest leaf when it is missing. */
export function currentPath(c: GptConversation): GptNode[] {
  const mapping = c.mapping ?? {};
  let leaf = c.current_node && mapping[c.current_node] ? c.current_node : undefined;
  if (!leaf) {
    let newest = -Infinity;
    for (const [id, node] of Object.entries(mapping)) {
      const time = node.message?.create_time ?? -Infinity;
      if (!node.children?.length && time >= newest) {
        newest = time;
        leaf = id;
      }
    }
  }
  const path: GptNode[] = [];
  const seen = new Set<string>();
  for (let id = leaf; id && mapping[id] && !seen.has(id); id = mapping[id]!.parent ?? undefined) {
    seen.add(id);
    path.push(mapping[id]!);
  }
  return path.reverse();
}

function textOf(message: GptMessage): string {
  const content = message.content ?? {};
  if (typeof content.text === 'string') return content.text;
  return (content.parts ?? [])
    .map((p) => (typeof p === 'string' ? p : p && typeof p === 'object' && 'text' in p ? String(p.text) : ''))
    .filter(Boolean)
    .join('\n');
}

function toMessages(c: GptConversation): SessionMessage[] {
  const out: SessionMessage[] = [];
  for (const node of currentPath(c)) {
    const m = node.message;
    if (!m || m.metadata?.is_visually_hidden_from_conversation) continue;
    const role = m.author?.role;
    const timestamp = iso(m.create_time);
    if (role === 'assistant' && m.recipient && m.recipient !== 'all') {
      // A call to a tool (browsing, code, image generation): note the tool, not its input.
      out.push({ role: 'assistant', text: '', toolCalls: [m.recipient], ...(timestamp ? { timestamp } : {}) });
      continue;
    }
    if (role !== 'user' && role !== 'assistant') continue;
    const text = textOf(m).trim();
    if (text) out.push({ role, text, ...(timestamp ? { timestamp } : {}) });
  }
  return out;
}

function summaryOf(c: GptConversation, file: string, messages: SessionMessage[]): SessionSummary {
  const nativeId = idOf(c)!;
  const firstUser = messages.find((m) => m.role === 'user')?.text ?? '';
  return {
    id: `${AGENT}:${nativeId}`,
    agent: AGENT,
    nativeId,
    projectKey: projectKeyOf(c),
    title: c.title?.trim() || titleFrom(firstUser) || 'Untitled ChatGPT conversation',
    ...timeRange([iso(c.create_time), iso(c.update_time)]),
    messageCount: messages.length,
    sourceFile: file,
  };
}

export const chatGptAdapter: SessionAdapter = {
  agent: AGENT,

  async available(env) {
    return (await latestSnapshot(env)) !== undefined && exists(chatGptDir(env));
  },

  async listSessions(env) {
    return [...(await loadConversations(env)).values()].map(({ conversation, file }) =>
      summaryOf(conversation, file, toMessages(conversation)),
    );
  },

  async readSession(env, nativeId) {
    const entry = (await loadConversations(env)).get(nativeId);
    if (!entry) return undefined;
    const messages = toMessages(entry.conversation);
    return { ...summaryOf(entry.conversation, entry.file, messages), messages } satisfies SessionDetail;
  },

  async listProjectInfo(env) {
    const info = new Map<string, ProjectInfo>();
    for (const { conversation } of (await loadConversations(env)).values()) {
      const key = projectKeyOf(conversation);
      if (info.has(key)) continue;
      info.set(
        key,
        key === CHATGPT_NO_PROJECT_KEY
          ? { name: 'ChatGPT chats (no project)' }
          : // The export has no project names; the id is all there is.
            { name: `ChatGPT project ${conversation.gizmo_id!.slice(4, 12)}` },
      );
    }
    return info;
  },
};

// Reads claude.ai web conversations and Projects from an imported data export
// (see claude-ai/import.ts). Anthropic does not document the export format;
// the shape below comes from public parsers of it, Dec 2026
// (github.com/pdlourenco/ClaudeProjectExport, github.com/tyashin/Claude-export-data-parser,
// dev.to/ashimanski "Reading Claude's conversations.json"). Every field is optional here.
//
//   conversations.json  [{ uuid, name, created_at, updated_at, project_uuid?, chat_messages: [
//                          { uuid, parent_message_uuid?, sender: 'human' | 'assistant', text,
//                            content: [{ type: 'text', text } | { type: 'tool_use', name } | ...],
//                            attachments: [{ file_name, extracted_content }], files: [{ file_name }],
//                            created_at }] }]
//   projects.json or projects/<uuid>.json
//                       { uuid, name, description, prompt_template, created_at, updated_at,
//                         docs: [{ filename, content }], memory? }
//
// Most exports do not say which project a conversation belongs to. When a
// conversation has `project_uuid` it joins that project; otherwise it goes to
// `claude-ai:no-project`.

import fs from 'node:fs/promises';
import path from 'node:path';
import { claudeAiDir, exportFileKind, itemsOf } from '../claude-ai/import.ts';
import type { Environment } from '../env.ts';
import type { ProjectNote, SessionDetail, SessionMessage, SessionSummary } from '../types.ts';
import type { ProjectInfo, SessionAdapter } from './adapter.ts';
import { exists, listDirs, timeRange, titleFrom } from './files.ts';

const AGENT = 'claude-ai';
/** Key of the group for conversations that are not in a Project (or whose Project the export does not name). */
export const NO_PROJECT_KEY = 'claude-ai:no-project';
const ROOT_PARENT = '00000000-0000-4000-8000-000000000000';
/** Attachment text is often a whole pasted file; keep transcripts readable. */
const ATTACHMENT_MAX = 20_000;

interface Block {
  type?: string;
  text?: string;
  name?: string;
}

interface ExportMessage {
  uuid?: string;
  parent_message_uuid?: string;
  sender?: string;
  text?: string;
  content?: Block[];
  attachments?: Array<{ file_name?: string; extracted_content?: string }>;
  files?: Array<{ file_name?: string }>;
  created_at?: string;
}

interface ExportConversation {
  uuid?: string;
  name?: string;
  created_at?: string;
  updated_at?: string;
  project_uuid?: string;
  project?: { uuid?: string };
  chat_messages?: ExportMessage[];
}

interface ExportProject {
  uuid?: string;
  name?: string;
  description?: string;
  prompt_template?: string;
  created_at?: string;
  updated_at?: string;
  docs?: Array<{ filename?: string; content?: string }>;
  memory?: string;
}

interface Snapshot {
  dir: string;
  conversations: Map<string, { conversation: ExportConversation; file: string }>;
  projects: Map<string, { project: ExportProject; file: string }>;
  /** From `memories.json`: memory per Project uuid, and account-wide memory texts. */
  memories: { projects: Map<string, string>; account: string[] };
}

/** The newest imported snapshot folder, if any. */
export async function latestSnapshot(env: Environment): Promise<string | undefined> {
  const names = (await listDirs(claudeAiDir(env))).filter((n) => /^\d{4}-\d{2}-\d{2}/.test(n)).sort();
  return names.length ? path.join(claudeAiDir(env), names.at(-1)!) : undefined;
}

async function walk(dir: string, rel = ''): Promise<string[]> {
  const files: string[] = [];
  for (const entry of await fs.readdir(dir, { withFileTypes: true }).catch(() => [])) {
    const child = rel ? `${rel}/${entry.name}` : entry.name;
    if (entry.isDirectory()) files.push(...(await walk(path.join(dir, entry.name), child)));
    else if (entry.name.toLowerCase().endsWith('.json')) files.push(child);
  }
  return files;
}

// Parsed once per snapshot folder and file times, since every listing reads the whole export.
let cache: { key: string; snapshot: Snapshot } | undefined;

async function loadSnapshot(env: Environment): Promise<Snapshot | undefined> {
  const dir = await latestSnapshot(env);
  if (!dir) return undefined;
  const files = (await walk(dir)).filter((f) => exportFileKind(f) !== 'other').sort();
  const stats = await Promise.all(
    files.map((f) => fs.stat(path.join(dir, f)).then((s) => `${f}:${s.mtimeMs}:${s.size}`)),
  );
  const key = `${dir}|${stats.join('|')}`;
  if (cache?.key === key) return cache.snapshot;

  const snapshot: Snapshot = {
    dir,
    conversations: new Map(),
    projects: new Map(),
    memories: { projects: new Map(), account: [] },
  };
  for (const rel of files) {
    const file = path.join(dir, rel);
    let parsed: unknown;
    try {
      parsed = JSON.parse(await fs.readFile(file, 'utf8'));
    } catch {
      continue;
    }
    const kind = exportFileKind(rel);
    if (kind === 'conversations') {
      for (const item of itemsOf(parsed, 'conversations') as ExportConversation[]) {
        if (typeof item?.uuid === 'string') snapshot.conversations.set(item.uuid, { conversation: item, file });
      }
    } else if (kind === 'projects') {
      for (const item of itemsOf(parsed, 'projects') as ExportProject[]) {
        if (typeof item?.uuid === 'string') snapshot.projects.set(item.uuid, { project: item, file });
      }
    } else if (kind === 'memories') {
      readMemories(parsed, snapshot.memories);
    }
  }
  cache = { key, snapshot };
  return snapshot;
}

const UUID_KEY = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * Reads `memories.json`. Its format is not published, so this is defensive: in
 * each object, a string under a key that mentions memory is account memory, and
 * a map from Project uuids to strings holds per-Project memory.
 */
export function readMemories(parsed: unknown, into: Snapshot['memories']): void {
  const items = Array.isArray(parsed) ? parsed : [parsed];
  for (const item of items) {
    if (!item || typeof item !== 'object') continue;
    for (const [key, value] of Object.entries(item as Record<string, unknown>)) {
      if (typeof value === 'string') {
        if (/memor/i.test(key) && value.trim()) into.account.push(value.trim());
      } else if (value && typeof value === 'object' && !Array.isArray(value)) {
        for (const [uuid, text] of Object.entries(value as Record<string, unknown>)) {
          if (UUID_KEY.test(uuid) && typeof text === 'string' && text.trim()) into.projects.set(uuid, text.trim());
        }
      }
    }
  }
}

/** Account-wide memory from the newest imported claude.ai export, if it has any. */
export async function readClaudeAiAccountMemory(env: Environment): Promise<string | undefined> {
  const account = (await loadSnapshot(env))?.memories.account ?? [];
  return account.length ? `# claude.ai account memory\n\n${account.join('\n\n---\n\n')}\n` : undefined;
}

const projectKeyOf = (c: ExportConversation): string => {
  const uuid = c.project_uuid ?? c.project?.uuid;
  return typeof uuid === 'string' && uuid ? `claude-ai:${uuid}` : NO_PROJECT_KEY;
};

/**
 * The messages of the branch the user last saw. Edits and regenerations leave
 * old branches in `chat_messages`; following `parent_message_uuid` back from the
 * newest message gives the current one. Falls back to file order when the links
 * do not resolve (older exports have no parent ids).
 */
export function activeBranch(messages: ExportMessage[]): ExportMessage[] {
  const byId = new Map(messages.filter((m) => m.uuid).map((m) => [m.uuid!, m]));
  if (messages.length === 0 || !messages.every((m) => m.parent_message_uuid)) return messages;
  let newest = messages[0]!;
  for (const m of messages) if ((m.created_at ?? '') > (newest.created_at ?? '')) newest = m;
  const branch: ExportMessage[] = [];
  for (let m: ExportMessage | undefined = newest; m;) {
    branch.push(m);
    const parent = m.parent_message_uuid;
    if (!parent || parent === ROOT_PARENT) return branch.reverse();
    m = byId.get(parent);
    if (branch.length > messages.length) break;
  }
  return messages;
}

function toMessage(m: ExportMessage): SessionMessage {
  const blocks = Array.isArray(m.content) ? m.content : [];
  const texts = blocks.filter((b) => b?.type === 'text' && typeof b.text === 'string').map((b) => b.text!);
  const toolCalls = blocks.filter((b) => b?.type === 'tool_use' && b.name).map((b) => b.name!);
  let text = (texts.length ? texts.join('\n\n') : (m.text ?? '')).trim();
  for (const a of m.attachments ?? []) {
    if (!a?.extracted_content) continue;
    const body =
      a.extracted_content.length > ATTACHMENT_MAX
        ? `${a.extracted_content.slice(0, ATTACHMENT_MAX)}\n[… attachment cut]`
        : a.extracted_content;
    text += `\n\n[Attachment: ${a.file_name ?? 'pasted text'}]\n${body}`;
  }
  const names = (m.files ?? []).map((f) => f?.file_name).filter(Boolean);
  if (names.length) text += `\n\n[Files: ${names.join(', ')}]`;
  return {
    role: m.sender === 'human' ? 'user' : 'assistant',
    text: text.trim(),
    ...(m.created_at ? { timestamp: m.created_at } : {}),
    ...(toolCalls.length ? { toolCalls } : {}),
  };
}

function summaryOf(c: ExportConversation, file: string): SessionSummary {
  const messages = activeBranch(c.chat_messages ?? []);
  const firstUser = messages.map(toMessage).find((m) => m.role === 'user' && m.text);
  const range = timeRange([c.created_at, c.updated_at, ...messages.map((m) => m.created_at)]);
  return {
    id: `${AGENT}:${c.uuid}`,
    agent: AGENT,
    nativeId: c.uuid!,
    projectKey: projectKeyOf(c),
    title: titleFrom(c.name || firstUser?.text || 'Untitled conversation'),
    ...range,
    messageCount: messages.length,
    sourceFile: file,
  };
}

/** Reads conversations and Projects from the newest imported claude.ai export. */
export const claudeAiAdapter: SessionAdapter = {
  agent: AGENT,

  async available(env) {
    return (await latestSnapshot(env)) !== undefined && exists(claudeAiDir(env));
  },

  async listSessions(env) {
    const snapshot = await loadSnapshot(env);
    if (!snapshot) return [];
    return [...snapshot.conversations.values()].map(({ conversation, file }) => summaryOf(conversation, file));
  },

  async readSession(env, nativeId) {
    const entry = (await loadSnapshot(env))?.conversations.get(nativeId);
    if (!entry) return undefined;
    const messages = activeBranch(entry.conversation.chat_messages ?? [])
      .map(toMessage)
      .filter((m) => m.text || m.toolCalls?.length);
    return { ...summaryOf(entry.conversation, entry.file), messages } satisfies SessionDetail;
  },

  async listNotes(env) {
    const notes = new Map<string, ProjectNote[]>();
    const snapshot = await loadSnapshot(env);
    for (const { project, file } of snapshot?.projects.values() ?? []) {
      const list: ProjectNote[] = [];
      const instructions = [
        project.description ? `## Description\n\n${project.description.trim()}` : '',
        project.prompt_template ? `## Custom instructions\n\n${project.prompt_template.trim()}` : '',
      ].filter(Boolean);
      if (instructions.length) {
        list.push({
          name: 'claude-ai-instructions.md',
          path: file,
          content: `# ${project.name ?? 'Project'}: claude.ai Project instructions\n\n${instructions.join('\n\n')}\n`,
        });
      }
      const memories = [
        project.memory?.trim(),
        project.uuid ? snapshot?.memories.projects.get(project.uuid) : undefined,
      ].filter((m, i, all): m is string => Boolean(m) && all.indexOf(m) === i);
      if (memories.length) {
        list.push({ name: 'claude-ai-memory.md', path: file, content: `${memories.join('\n\n---\n\n')}\n` });
      }
      const seen = new Set<string>();
      for (const doc of project.docs ?? []) {
        if (!doc?.content?.trim()) continue;
        const name = doc.filename || 'document';
        const id = `${name}\n${doc.content}`;
        if (seen.has(id)) continue;
        seen.add(id);
        list.push({ name: `claude-ai-doc-${name}`, path: file, content: doc.content });
      }
      if (list.length) notes.set(`claude-ai:${project.uuid}`, list);
    }
    return notes;
  },

  async listProjectInfo(env) {
    const info = new Map<string, ProjectInfo>();
    const snapshot = await loadSnapshot(env);
    if (!snapshot) return info;
    for (const { project } of snapshot.projects.values()) {
      info.set(`claude-ai:${project.uuid}`, {
        name: project.name?.trim() || 'Untitled claude.ai Project',
        ...timeRange([project.created_at, project.updated_at]),
      });
    }
    if (
      [...snapshot.conversations.values()].some(({ conversation }) => projectKeyOf(conversation) === NO_PROJECT_KEY)
    ) {
      info.set(NO_PROJECT_KEY, { name: 'claude.ai chats (no project)' });
    }
    return info;
  },
};

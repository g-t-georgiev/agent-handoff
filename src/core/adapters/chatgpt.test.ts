import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { strToU8, zipSync } from 'fflate';
import { afterEach, beforeEach, describe, expect, it } from 'vite-plus/test';
import { importClaudeExport } from '../claude-ai/import.ts';
import { listProjects } from '../discovery.ts';
import { resolveEnvironment, type Environment } from '../env.ts';
import { exportBundle } from '../export/bundle.ts';
import { chatGptAdapter, CHATGPT_NO_PROJECT_KEY } from './chatgpt.ts';

const t = (minute: number) => Date.UTC(2026, 11, 10, 9, minute) / 1000;
const node = (id: string, parent: string | null, children: string[], message?: object) => ({
  id,
  parent,
  children,
  message: message ?? null,
});
const msg = (role: string, text: string, minute: number, extra: object = {}) => ({
  id: `m-${minute}`,
  author: { role },
  create_time: t(minute),
  recipient: 'all',
  content: { content_type: 'text', parts: [text] },
  ...extra,
});

/** A project conversation with an edited prompt (two branches), a hidden system message and a tool call. */
const projectChat = {
  conversation_id: 'conv-project',
  title: 'Tire model',
  create_time: t(0),
  update_time: t(9),
  gizmo_id: 'g-p-abcdef1234567890',
  current_node: 'n5',
  mapping: {
    root: node('root', null, ['n0']),
    n0: node(
      'n0',
      'root',
      ['n1', 'n2'],
      msg('system', 'You are ChatGPT', 0, { metadata: { is_visually_hidden_from_conversation: true } }),
    ),
    n1: node('n1', 'n0', ['n1a'], msg('user', 'Old question', 1)),
    n1a: node('n1a', 'n1', [], msg('assistant', 'Old answer', 2)),
    n2: node('n2', 'n0', ['n3'], msg('user', 'How should tire grip work?', 3)),
    n3: node('n3', 'n2', ['n4'], msg('assistant', 'search("pacejka")', 4, { recipient: 'web' })),
    n4: node('n4', 'n3', ['n5'], msg('tool', 'search results', 5)),
    n5: node('n5', 'n4', [], msg('assistant', 'Use a Pacejka curve.', 6)),
  },
};
const plainChat = {
  id: 'conv-plain',
  title: '',
  create_time: t(10),
  update_time: t(11),
  mapping: { a: node('a', null, ['b']), b: node('b', 'a', [], msg('user', 'Name ideas for a racing game', 10)) },
};

let home: string;
let env: Environment;

beforeEach(async () => {
  home = await fs.mkdtemp(path.join(os.tmpdir(), 'agent-handoff-chatgpt-'));
  env = resolveEnvironment({ homeDir: home, platform: 'linux' });
  const zip = zipSync({
    'conversations.json': strToU8(JSON.stringify([projectChat, plainChat])),
    'user.json': strToU8('{"id":"user-1"}'),
    'chat.html': strToU8('<html></html>'),
  });
  const result = await importClaudeExport(env, [{ name: 'chatgpt.zip', data: zip }]);
  expect(result).toMatchObject({ source: 'chatgpt', exportDate: '2026-12-10', conversations: 2 });
});

afterEach(async () => {
  await fs.rm(home, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
});

describe('chatGptAdapter', () => {
  it('lists conversations under their project, titled', async () => {
    const sessions = await chatGptAdapter.listSessions(env);
    expect(sessions.map((s) => [s.id, s.projectKey, s.title])).toEqual([
      ['chatgpt:conv-project', 'chatgpt:g-p-abcdef1234567890', 'Tire model'],
      ['chatgpt:conv-plain', CHATGPT_NO_PROJECT_KEY, 'Name ideas for a racing game'],
    ]);
    expect(sessions[0]!.startedAt).toBe('2026-12-10T09:00:00.000Z');
  });

  it('reads the branch the user last saw, without hidden messages or tool output', async () => {
    const session = await chatGptAdapter.readSession(env, 'conv-project');
    expect(session?.messages.map((m) => [m.role, m.text, m.toolCalls])).toEqual([
      ['user', 'How should tire grip work?', undefined],
      ['assistant', '', ['web']],
      ['assistant', 'Use a Pacejka curve.', undefined],
    ]);
  });

  it('groups and exports like any other source', async () => {
    const projects = await listProjects(env);
    const project = projects.find((p) => p.key === 'chatgpt:g-p-abcdef1234567890');
    expect(project?.name).toBe('ChatGPT project abcdef12');
    const { projects: out } = await exportBundle(env, { projectKeys: [project!.key], outDir: path.join(home, 'out') });
    expect(out[0]!.sessionCount).toBe(1);
  });
});

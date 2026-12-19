// Builds synthetic claude.ai data exports and agent homes for tests. Nothing
// here comes from a real account.

import fs from 'node:fs/promises';
import path from 'node:path';
import { strToU8, zipSync } from 'fflate';

export const PROJECT_UUID = '11111111-2222-4333-8444-555555555555';
export const ROOT = '00000000-0000-4000-8000-000000000000';

/** A small export: one Project with instructions and docs, a chat in it, a chat outside it with an edited branch. */
export function sampleExport() {
  const conversations = [
    {
      uuid: 'conv-in-project',
      name: 'Tire model brainstorm',
      created_at: '2026-12-10T10:00:00.000Z',
      updated_at: '2026-12-10T10:05:00.000Z',
      project_uuid: PROJECT_UUID,
      chat_messages: [
        {
          uuid: 'm1',
          parent_message_uuid: ROOT,
          sender: 'human',
          text: 'How should grip depend on temperature?',
          content: [{ type: 'text', text: 'How should grip depend on temperature?' }],
          attachments: [{ file_name: 'notes.txt', extracted_content: 'Pacejka curves, optimal 90C' }],
          files: [{ file_name: 'notes.txt' }],
          created_at: '2026-12-10T10:00:00.000Z',
        },
        {
          uuid: 'm2',
          parent_message_uuid: 'm1',
          sender: 'assistant',
          text: '',
          content: [
            { type: 'thinking', thinking: 'hidden reasoning' },
            { type: 'text', text: 'Use a bell curve around the optimal temperature.' },
            { type: 'tool_use', name: 'artifacts', input: { id: 'a', type: 'text/markdown', content: 'x' } },
          ],
          created_at: '2026-12-10T10:05:00.000Z',
        },
      ],
    },
    {
      uuid: 'conv-loose',
      name: '',
      created_at: '2026-12-12T08:00:00.000Z',
      updated_at: '2026-12-12T08:10:00.000Z',
      chat_messages: [
        {
          uuid: 'a1',
          parent_message_uuid: ROOT,
          sender: 'human',
          text: 'First draft question',
          created_at: '2026-12-12T08:00:00.000Z',
        },
        {
          uuid: 'a2',
          parent_message_uuid: 'a1',
          sender: 'assistant',
          text: 'Old answer',
          created_at: '2026-12-12T08:01:00.000Z',
        },
        {
          uuid: 'a3',
          parent_message_uuid: 'a1',
          sender: 'assistant',
          text: 'Regenerated answer',
          created_at: '2026-12-12T08:10:00.000Z',
        },
      ],
    },
  ];
  const project = {
    uuid: PROJECT_UUID,
    name: 'Racing Game',
    description: 'Arcade racer in Unreal',
    prompt_template: 'Always answer in British English. API key sk-ant-api03-AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA',
    created_at: '2026-11-01T00:00:00.000Z',
    updated_at: '2026-12-18T00:00:00.000Z',
    docs: [
      { uuid: 'd1', filename: 'design.md', content: '# Design\n\nDrift is the core mechanic.' },
      { uuid: 'd2', filename: 'empty.md', content: '' },
    ],
  };
  return { conversations, project };
}

/** The sample as a zip: `conversations.json`, `projects/<uuid>.json`, `users.json` and a non-JSON file. */
export function sampleZip(extra: Record<string, Uint8Array> = {}): Uint8Array {
  const { conversations, project } = sampleExport();
  return zipSync({
    'conversations.json': strToU8(JSON.stringify(conversations)),
    [`projects/${PROJECT_UUID}.json`]: strToU8(JSON.stringify(project)),
    'users.json': strToU8(JSON.stringify([{ uuid: 'u', full_name: 'Test User' }])),
    'artifacts/readme.txt': strToU8('not imported'),
    ...extra,
  });
}

/** Writes one Claude Code session whose working directory is `cwd`. */
export async function writeClaudeCodeSession(home: string, cwd: string): Promise<void> {
  const dir = path.join(home, '.claude', 'projects', cwd.replace(/[^A-Za-z0-9]/g, '-'));
  await fs.mkdir(dir, { recursive: true });
  const line = (n: number, role: 'user' | 'assistant', text: string) =>
    JSON.stringify({
      cwd,
      sessionId: 'cc-session',
      type: role,
      message: { role, content: role === 'user' ? text : [{ type: 'text', text }] },
      uuid: `u${n}`,
      timestamp: `2026-12-15T09:0${n}:00.000Z`,
    });
  await fs.writeFile(
    path.join(dir, 'cc-session.jsonl'),
    [line(0, 'user', 'Add drift scoring'), line(1, 'assistant', 'Drift scoring added.')].join('\n'),
  );
}

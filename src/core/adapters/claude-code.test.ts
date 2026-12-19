import path from 'node:path';
import { describe, expect, it } from 'vite-plus/test';
import { resolveEnvironment } from '../env.ts';
import { claudeCodeAdapter, parseJsonl, projectKeyFor } from './claude-code.ts';

const env = resolveEnvironment({ homeDir: path.resolve('tests/fixtures/home'), platform: 'win32' });

describe('parseJsonl', () => {
  it('skips blank and truncated lines', () => {
    expect(parseJsonl('{"type":"user"}\n\n{"type":"assi')).toEqual([{ type: 'user' }]);
  });
});

describe('projectKeyFor', () => {
  it('groups the same folder whatever the slashes or drive-letter case', () => {
    expect(projectKeyFor('C:\\Users\\dev\\game\\', 'x')).toBe('c:/Users/dev/game');
    expect(projectKeyFor('c:/Users/dev/game', 'x')).toBe('c:/Users/dev/game');
  });

  it('falls back to the store folder name when there is no cwd', () => {
    expect(projectKeyFor(undefined, 'C--x')).toBe('claude-code-dir:C--x');
  });
});

describe('claudeCodeAdapter', () => {
  it('lists sessions with titles, timestamps and branches', async () => {
    const sessions = await claudeCodeAdapter.listSessions(env);
    const tire = sessions.find((s) => s.nativeId.startsWith('1b7e2c90'));
    expect(sessions).toHaveLength(3);
    expect(tire).toMatchObject({
      id: 'claude-code:1b7e2c90-0a1d-4f3e-9a51-2f8f6b1c0d01',
      projectKey: 'c:/Users/dev/racing-game',
      title: 'Tire grip depends on surface temperature',
      startedAt: '2026-12-01T09:00:00.000Z',
      updatedAt: '2026-12-01T09:01:00.000Z',
      gitBranch: 'main',
      messageCount: 3,
    });
  });

  it('drops meta, sidechain and tool-result-only records from messages', async () => {
    const session = await claudeCodeAdapter.readSession(env, '1b7e2c90-0a1d-4f3e-9a51-2f8f6b1c0d01');
    expect(session?.messages.map((m) => m.role)).toEqual(['user', 'assistant', 'assistant']);
    expect(session?.messages[1]?.toolCalls).toEqual(['Edit']);

    const ci = await claudeCodeAdapter.readSession(env, '2c8f3da1-1b2e-4a4f-8b62-3a9a7c2d1e02');
    expect(ci?.messages).toHaveLength(2);
  });

  it('refuses ids that could escape the session store', async () => {
    expect(await claudeCodeAdapter.readSession(env, '../../secrets')).toBeUndefined();
  });

  it('reads auto memory notes under the project key', async () => {
    const notes = await claudeCodeAdapter.listNotes!(env);
    expect([...notes.keys()]).toEqual(['c:/Users/dev/racing-game']);
    expect(notes.get('c:/Users/dev/racing-game')?.[0]?.content).toContain('240 Hz');
  });
});

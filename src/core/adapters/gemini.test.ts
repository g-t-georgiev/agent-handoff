import path from 'node:path';
import { describe, expect, it } from 'vite-plus/test';
import { resolveEnvironment } from '../env.ts';
import { geminiAdapter, replayLog } from './gemini.ts';

const env = resolveEnvironment({ homeDir: path.resolve('tests/fixtures/home'), platform: 'win32' });

describe('replayLog', () => {
  it('replaces messages by id, applies $set and rewinds', () => {
    const record = replayLog([
      { sessionId: 's' },
      { id: 'a', type: 'user', content: 'one' },
      { id: 'b', type: 'gemini', content: 'draft' },
      { id: 'b', type: 'gemini', content: 'final' },
      { id: 'c', type: 'user', content: 'three' },
      { $rewindTo: 'c' },
      { $set: { summary: 'S' } },
    ]);
    expect(record).toMatchObject({ sessionId: 's', summary: 'S' });
    expect(record.messages.map((m) => m.content)).toEqual(['one', 'final']);
  });

  it('rebuilds from a $set checkpoint that carries messages', () => {
    const record = replayLog([{ id: 'a', type: 'user', content: 'old' }, { $set: { messages: [] } }]);
    expect(record.messages).toEqual([]);
  });
});

describe('geminiAdapter', () => {
  it('finds each project folder from the registry or the legacy hash', async () => {
    const sessions = await geminiAdapter.listSessions(env);
    expect(sessions.map((s) => [s.projectKey, s.title]).sort((a, b) => a[0]!.localeCompare(b[0]!))).toEqual([
      ['/home/dev/tools/telemetry', 'Graph lap times per sector'],
      ['c:/Users/dev/racing-game', 'Make AI drivers brake later'],
    ]);
  });

  it('reads the replayed conversation without info lines', async () => {
    const session = await geminiAdapter.readSession(env, '7f3e9c2a-5b4d-4e6f-8a1b-2c3d4e5f6a70');
    expect(session?.messages).toEqual([
      { role: 'user', text: 'Tune the AI drivers so they brake later', timestamp: '2026-12-07T16:01:00.000Z' },
      {
        role: 'assistant',
        text: 'Braking points moved 5 m later in ai/brake.ts.',
        timestamp: '2026-12-07T16:02:30.000Z',
        toolCalls: ['replace'],
      },
    ]);
    expect(session?.updatedAt).toBe('2026-12-07T16:05:00.000Z');
  });
});

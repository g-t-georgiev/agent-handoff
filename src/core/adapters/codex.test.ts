import path from 'node:path';
import { describe, expect, it } from 'vite-plus/test';
import { resolveEnvironment } from '../env.ts';
import { codexAdapter } from './codex.ts';

const env = resolveEnvironment({ homeDir: path.resolve('tests/fixtures/home'), platform: 'win32' });
const PIT = '0193f2a4-7b1c-7d2e-9f30-4a5b6c7d8e01';

describe('codexAdapter', () => {
  it('lists rollouts from both line formats', async () => {
    const sessions = await codexAdapter.listSessions(env);
    expect(sessions.map((s) => s.title).sort()).toEqual([
      'Add a pit stop timer to the HUD',
      'Why does the telemetry parser drop the last packet?',
    ]);
    expect(sessions.find((s) => s.nativeId === PIT)).toMatchObject({
      id: `codex:${PIT}`,
      projectKey: 'c:/Users/dev/racing-game',
      gitBranch: 'feat/pit-stops',
      startedAt: '2026-12-05T14:00:00.000Z',
      updatedAt: '2026-12-05T14:04:00.000Z',
      messageCount: 3,
    });
  });

  it('skips injected context and attaches tool calls to the assistant turn', async () => {
    const session = await codexAdapter.readSession(env, PIT);
    expect(session?.messages.map((m) => [m.role, m.toolCalls ?? []])).toEqual([
      ['user', []],
      ['assistant', ['shell']],
      ['assistant', []],
    ]);
  });

  it('matches only a whole session id', async () => {
    expect(await codexAdapter.readSession(env, PIT.slice(-4))).toBeUndefined();
    expect(await codexAdapter.readSession(env, '../x')).toBeUndefined();
  });
});

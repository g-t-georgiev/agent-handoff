import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vite-plus/test';
import { resolveEnvironment, type Environment } from '../env.ts';
import { claudeDesktopAdapter, desktopSessionRoots, DESKTOP_NO_FOLDER_KEY } from './claude-desktop.ts';

// Fake Desktop data only, built in a temp home: never a real one.
const A = '11111111-2222-3333-4444-555555555555';
const B = 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee';
let home: string;
let env: Environment;

async function write(file: string, body: string) {
  await fs.mkdir(path.dirname(file), { recursive: true });
  await fs.writeFile(file, body, 'utf8');
}

beforeAll(async () => {
  home = await fs.mkdtemp(path.join(os.tmpdir(), 'ah-desktop-'));
  env = resolveEnvironment({ homeDir: home, platform: 'win32' });
  // Third-party layout, as Anthropic documents it.
  const root = path.join(env.appDataDir, 'Claude-3p', 'local-agent-mode-sessions', 'org', 'user');
  await write(
    path.join(root, `local_${A}.json`),
    JSON.stringify({
      title: 'Plan the pit lane',
      createdAt: '2026-12-01T10:00:00Z',
      cwd: 'C:\\Users\\dev\\racing-game',
    }),
  );
  await write(
    path.join(root, `local_${A}`, 'audit.jsonl'),
    [
      JSON.stringify({
        type: 'user',
        timestamp: '2026-12-01T10:00:05Z',
        message: { role: 'user', content: 'Plan the pit lane layout' },
      }),
      'not json',
      JSON.stringify({
        type: 'assistant',
        timestamp: '2026-12-01T10:01:00Z',
        message: {
          role: 'assistant',
          content: [
            { type: 'text', text: 'Three bays.' },
            { type: 'tool_use', name: 'Write' },
          ],
        },
      }),
      JSON.stringify({ type: 'tool_result', content: 'ignored' }),
    ].join('\n'),
  );
  // MSIX layout with only a working folder and plain role records, no metadata file.
  const msix = path.join(env.localAppDataDir, 'Claude-Data', 'claude_pkg', 'local-agent-mode-sessions', 'x');
  await write(
    path.join(msix, `local_${B}`, 'audit.jsonl'),
    `${JSON.stringify({ role: 'user', content: 'Summarise the telemetry doc', created_at: 1765000000 })}\n`,
  );
  // Files a standard install keeps there that are not sessions.
  await write(path.join(msix, 'remote-session-spaces.json'), '{}');
  await write(path.join(msix, 'skills-plugin', `local_${A}.json`), '{}');
});

afterAll(async () => {
  await fs.rm(home, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
});

describe('claudeDesktopAdapter', () => {
  it('finds the documented and the MSIX folders', async () => {
    expect((await desktopSessionRoots(env)).map((r) => path.relative(home, r))).toHaveLength(2);
    expect(await claudeDesktopAdapter.available(env)).toBe(true);
  });

  it('lists sessions with titles, folders and times', async () => {
    const sessions = await claudeDesktopAdapter.listSessions(env);
    expect(sessions.map((s) => s.nativeId).sort()).toEqual([A, B]);
    expect(sessions.find((s) => s.nativeId === A)).toMatchObject({
      id: `claude-desktop:${A}`,
      title: 'Plan the pit lane',
      projectKey: 'c:/Users/dev/racing-game',
      startedAt: '2026-12-01T10:00:00.000Z',
      updatedAt: '2026-12-01T10:01:00.000Z',
      messageCount: 2,
    });
    expect(sessions.find((s) => s.nativeId === B)).toMatchObject({
      title: 'Summarise the telemetry doc',
      projectKey: DESKTOP_NO_FOLDER_KEY,
      messageCount: 1,
    });
  });

  it('reads messages, keeps tool names and skips other records', async () => {
    const session = await claudeDesktopAdapter.readSession(env, A);
    expect(session?.messages).toEqual([
      { role: 'user', text: 'Plan the pit lane layout', timestamp: '2026-12-01T10:00:05.000Z' },
      { role: 'assistant', text: 'Three bays.', timestamp: '2026-12-01T10:01:00.000Z', toolCalls: ['Write'] },
    ]);
    expect(await claudeDesktopAdapter.readSession(env, '../x')).toBeUndefined();
  });

  it('is not available without a session store', async () => {
    const empty = resolveEnvironment({ homeDir: path.join(home, 'nobody'), platform: 'win32' });
    expect(await claudeDesktopAdapter.available(empty)).toBe(false);
    expect(await claudeDesktopAdapter.listSessions(empty)).toEqual([]);
  });
});

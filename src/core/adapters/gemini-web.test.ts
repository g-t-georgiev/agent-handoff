import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vite-plus/test';
import { CONV, takeoutZip } from '../../../tests/gemini-takeout.ts';
import { linkCommand } from '../../cli/commands/index.ts';
import { importClaudeExport } from '../claude-ai/import.ts';
import { listProjects } from '../discovery.ts';
import { resolveEnvironment, type Environment } from '../env.ts';
import { GEMINI_WEB_KEY, geminiWebAdapter } from './gemini-web.ts';

let home: string;
let env: Environment;

beforeEach(async () => {
  home = await fs.mkdtemp(path.join(os.tmpdir(), 'ah-gemini-web-'));
  env = resolveEnvironment({ homeDir: home, platform: 'linux' });
});

afterEach(async () => {
  await fs.rm(home, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
});

describe('Gemini Takeout import', () => {
  it('keeps the Gemini folders only, with attachments, in a gemini-web snapshot', async () => {
    const result = await importClaudeExport(env, [{ name: 'takeout.zip', data: takeoutZip() }]);
    expect(result).toMatchObject({ source: 'gemini-web', exportDate: '2026-12-10', conversations: 3 });
    expect(result.dir).toBe(path.join(home, '.agent-handoff', 'gemini-web', '2026-12-10'));
    expect(result.files).toEqual([
      'part-1/Takeout/Gemini/Gems/gems.json',
      'part-1/Takeout/My Activity/Gemini Apps/MyActivity.json',
      'part-1/Takeout/My Activity/Gemini Apps/track-map-0123456789abcdef.png',
    ]);
  });

  for (const format of ['json', 'html'] as const) {
    it(`lists and reads conversations from the ${format} format`, async () => {
      await importClaudeExport(env, [{ name: 'takeout.zip', data: takeoutZip(format) }]);
      expect(await geminiWebAdapter.available(env)).toBe(true);
      const sessions = await geminiWebAdapter.listSessions(env);
      expect(sessions.every((s) => s.projectKey === GEMINI_WEB_KEY)).toBe(true);
      const linked = await geminiWebAdapter.readSession(env, CONV);
      expect(linked?.title).toBe('Which tyres for a dry track?');
      expect(linked?.messages.map((m) => m.role)).toEqual(['user', 'assistant', 'user', 'assistant']);
      expect(linked?.messages[0]?.text).toContain('Attached: track-map-0123456789abcdef.png');
      expect(linked).toMatchObject({ startedAt: '2026-12-10T09:00:00.000Z', updatedAt: '2026-12-10T09:05:00.000Z' });
    });
  }

  it('names the group and keeps Gems as notes', async () => {
    await importClaudeExport(env, [{ name: 'takeout.zip', data: takeoutZip() }]);
    expect((await geminiWebAdapter.listProjectInfo!(env)).get(GEMINI_WEB_KEY)?.name).toBe('Gemini app (Takeout)');
    const notes = (await geminiWebAdapter.listNotes!(env)).get(GEMINI_WEB_KEY) ?? [];
    expect(notes.map((n) => n.name)).toEqual(['Gem: Race engineer']);
    expect(notes[0]?.content).toContain('Answer like a race engineer.');
  });

  it('links the Gemini app group to a local folder', async () => {
    await importClaudeExport(env, [{ name: 'takeout.zip', data: takeoutZip() }]);
    const folder = path.join(home, 'racing-game');
    await fs.mkdir(folder);
    await linkCommand(env, { key: GEMINI_WEB_KEY, folder });
    const projects = await listProjects(env);
    const merged = projects.find((p) => p.linked?.some((l) => l.key === GEMINI_WEB_KEY));
    expect(merged?.sessions.some((s) => s.agent === 'gemini-web')).toBe(true);
    await expect(linkCommand(env, { key: 'nope:1', folder })).rejects.toThrow(/web project key/);
  });
});

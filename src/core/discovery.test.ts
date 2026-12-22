import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vite-plus/test';
import { unwrapPrompt, titleFrom } from './adapters/files.ts';
import { findProject, groupKeyOf, listProjects } from './discovery.ts';
import { resolveEnvironment, type Environment } from './env.ts';

// Fake sessions in a temp home, shaped like real ones found on Windows:
// Claude Code writes `C:\Users\...`, Gemini CLI `c:\users\...`, and worktrees
// live in `<repo>\.claude\worktrees\<name>`.
let home: string;
let env: Environment;

const claudeLine = (cwd: string, text: string, time: string) =>
  JSON.stringify({ type: 'user', cwd, timestamp: time, message: { role: 'user', content: text } });

async function claudeSession(dir: string, id: string, cwd: string, text: string, time: string) {
  const folder = path.join(home, '.claude', 'projects', dir);
  await fs.mkdir(folder, { recursive: true });
  await fs.writeFile(path.join(folder, `${id}.jsonl`), `${claudeLine(cwd, text, time)}\n`);
}

beforeAll(async () => {
  home = await fs.mkdtemp(path.join(os.tmpdir(), 'ah-discovery-'));
  env = resolveEnvironment({ homeDir: home, platform: 'win32' });
  await claudeSession(
    'C--Users-dev-game',
    '11111111-1111-4111-8111-111111111111',
    'C:\\Users\\dev\\game',
    'Plan the track',
    '2026-12-01T10:00:00Z',
  );
  await claudeSession(
    'C--Users-dev-game--claude-worktrees-fix-a1b2c3',
    '22222222-2222-4222-8222-222222222222',
    'C:\\Users\\dev\\game\\.claude\\worktrees\\fix-a1b2c3',
    '<wake reason="mention"><project><thread><message from="human">Fix the &quot;pit&quot; timer</message></thread></project></wake>',
    '2026-12-02T10:00:00Z',
  );
  await claudeSession(
    'C--Users-dev-GAME',
    '33333333-3333-4333-8333-333333333333',
    'c:\\users\\dev\\game',
    'Lower case',
    '2026-12-03T10:00:00Z',
  );
});

afterAll(async () => {
  await fs.rm(home, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
});

describe('project grouping', () => {
  it('joins worktrees to their repository and ignores case on Windows paths', async () => {
    const projects = await listProjects(env);
    expect(projects).toHaveLength(1);
    expect(projects[0]).toMatchObject({ name: 'game', path: 'C:\\Users\\dev\\game' });
    expect(projects[0]?.sessions).toHaveLength(3);
    expect(findProject(projects, 'C:/USERS/dev/game')?.sessions).toHaveLength(3);
    expect(findProject(projects, 'c:/Users/dev/game/.claude/worktrees/fix-a1b2c3')).toBeDefined();
  });

  it('keeps case on other paths', () => {
    expect(groupKeyOf('/home/Dev/Game')).toBe('/home/Dev/Game');
    expect(groupKeyOf('c:/Users/Dev/Game/.claude/worktrees/x-1')).toBe('c:/users/dev/game');
  });
});

describe('titles', () => {
  it('uses the message inside a Remote Control envelope', async () => {
    const projects = await listProjects(env);
    expect(projects[0]?.sessions.map((s) => s.title)).toContain('Fix the "pit" timer');
    expect(unwrapPrompt('plain <b>text</b>')).toBe('plain <b>text</b>');
    expect(unwrapPrompt('<message>in &#34;C:&#34;</message>')).toBe('in "C:"');
    expect(titleFrom('<command-name>/x</command-name>')).toBe('/x');
  });
});

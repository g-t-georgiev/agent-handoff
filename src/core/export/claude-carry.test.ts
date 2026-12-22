import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vite-plus/test';
import { listProjects } from '../discovery.ts';
import { resolveEnvironment, type Environment } from '../env.ts';
import { exportBundle } from './bundle.ts';
import { encodeClaudeProjectDir, redactJsonValue } from './claude-extras.ts';
import { moveTranscript, prepareForClaudeCode } from './prepare.ts';

const KEY = `sk-ant-api03-${'x'.repeat(40)}`;
let root: string;
let env: Environment;
let project: string;
let key: string;

const put = async (file: string, content: string) => {
  await fs.mkdir(path.dirname(file), { recursive: true });
  await fs.writeFile(file, content);
};
const read = (file: string) => fs.readFile(file, 'utf8');
const missing = (file: string) =>
  fs.access(file).then(
    () => false,
    () => true,
  );

beforeEach(async () => {
  root = await fs.mkdtemp(path.join(os.tmpdir(), 'agent-handoff-carry-'));
  const home = path.join(root, 'old-home');
  env = resolveEnvironment({ homeDir: home, platform: 'linux' });
  project = path.join(root, 'old', 'racing-game');
  const store = path.join(env.claudeDir, 'projects', encodeClaudeProjectDir(project));
  const line = (n: number, role: string, text: string, cwd = project) =>
    JSON.stringify({
      cwd,
      sessionId: 'cc-1',
      type: role,
      message: { role, content: text },
      uuid: `u${n}`,
      timestamp: `2026-12-15T09:0${n}:00.000Z`,
    });
  await put(
    path.join(store, 'cc-1.jsonl'),
    [line(0, 'user', `Use key ${KEY}`), line(1, 'assistant', 'Done.', `${project}/src`)].join('\n'),
  );
  await put(path.join(store, 'cc-1', 'subagents', 'agent-a1.jsonl'), line(2, 'user', 'Explore the track code'));
  await put(path.join(store, 'memory', 'MEMORY.md'), '- [Physics](physics.md)\n');
  await put(path.join(store, 'memory', 'physics.md'), 'Tire grip uses a Pacejka curve.\n');
  // Project configuration, with files that must never travel.
  await put(path.join(project, 'CLAUDE.md'), '# Racing game\n\nRun bun test before committing.\n');
  await put(path.join(project, 'CLAUDE.local.md'), 'my private notes\n');
  await put(
    path.join(project, '.mcp.json'),
    JSON.stringify({
      mcpServers: { meshy: { url: 'https://mcp.meshy.ai/mcp', headers: { Authorization: 'Bearer abc' } } },
    }),
  );
  await put(
    path.join(project, '.claude', 'settings.json'),
    JSON.stringify({ permissions: { allow: ['Bash(bun test)'] }, env: { API_TOKEN: 'plain' } }),
  );
  await put(path.join(project, '.claude', 'settings.local.json'), '{"secret": true}');
  await put(
    path.join(project, '.claude', 'skills', 'track-builder', 'SKILL.md'),
    '---\nname: track-builder\n---\nBuild tracks.\n',
  );
  await put(path.join(project, '.claude', 'skills', 'track-builder', '.env'), 'TOKEN=1');
  await put(path.join(project, '.claude', 'agents', 'reviewer.md'), 'Review physics changes.\n');
  // User configuration.
  await put(path.join(env.claudeDir, 'CLAUDE.md'), 'Answer briefly.\n');
  await put(path.join(env.claudeDir, 'commands', 'ship.md'), 'Ship it.\n');
  await put(path.join(env.claudeDir, '.credentials.json'), '{}');
  key = (await listProjects(env))[0]!.key;
});

afterEach(async () => {
  await fs.rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
});

const exportAll = () =>
  exportBundle(env, {
    projectKeys: [key],
    outDir: path.join(root, 'out'),
    includeRaw: true,
    includeProjectConfig: true,
    includeUserConfig: true,
  });

describe('export with transcripts and configuration', () => {
  it('carries redacted transcripts, subagents, memory and safe config only', async () => {
    const { projects } = await exportAll();
    const files = projects[0]!.files;
    expect(files).toEqual(
      expect.arrayContaining([
        'CLAUDE_DATA_BACKUP/raw/claude-code/cc-1.jsonl',
        'CLAUDE_DATA_BACKUP/raw/claude-code/cc-1/subagents/agent-a1.jsonl',
        'CLAUDE_DATA_BACKUP/raw/claude-code/memory/MEMORY.md',
        'CLAUDE_DATA_BACKUP/raw/claude-code/memory/physics.md',
        'CLAUDE_DATA_BACKUP/config/project/CLAUDE.md',
        'CLAUDE_DATA_BACKUP/config/project/.mcp.json',
        'CLAUDE_DATA_BACKUP/config/project/.claude/settings.json',
        'CLAUDE_DATA_BACKUP/config/project/.claude/skills/track-builder/SKILL.md',
        'CLAUDE_DATA_BACKUP/config/project/.claude/agents/reviewer.md',
        'CLAUDE_DATA_BACKUP/config/user/CLAUDE.md',
        'CLAUDE_DATA_BACKUP/config/user/commands/ship.md',
      ]),
    );
    expect(files.join('\n')).not.toMatch(/CLAUDE\.local|settings\.local|\.env|credentials/);
    const dir = projects[0]!.dir;
    const transcript = await read(path.join(dir, 'CLAUDE_DATA_BACKUP/raw/claude-code/cc-1.jsonl'));
    expect(transcript).not.toContain(KEY);
    expect(JSON.parse(transcript.split('\n')[0]!).sessionId).toBe('cc-1');
    const mcp = await read(path.join(dir, 'CLAUDE_DATA_BACKUP/config/project/.mcp.json'));
    expect(mcp).not.toContain('abc');
    expect(mcp).toContain('https://mcp.meshy.ai/mcp');
    expect(await read(path.join(dir, 'CLAUDE_DATA_BACKUP/config/project/.claude/settings.json'))).toContain(
      '[REDACTED:config]',
    );
  });

  it('carries nothing extra unless asked', async () => {
    const { projects } = await exportBundle(env, { projectKeys: [key], outDir: path.join(root, 'plain') });
    expect(
      projects[0]!.files.some(
        (f) => f.startsWith('CLAUDE_DATA_BACKUP/raw/') || f.startsWith('CLAUDE_DATA_BACKUP/config/'),
      ),
    ).toBe(false);
  });
});

describe('prepare for Claude Code with everything', () => {
  it('previews, then places transcripts for resume, memory and config without overwriting', async () => {
    const { projects } = await exportAll();
    const newHome = resolveEnvironment({ homeDir: path.join(root, 'new-home'), platform: 'linux' });
    const target = path.join(root, 'new', 'racing-game');
    await put(path.join(target, '.claude', 'agents', 'reviewer.md'), 'My own reviewer.\n');
    const options = { claudeDir: newHome.claudeDir, sessions: true, memory: true, config: true, userConfig: true };
    const store = path.join(newHome.claudeDir, 'projects', encodeClaudeProjectDir(target));

    const plan = await prepareForClaudeCode(projects[0]!.dir, target, options);
    expect(plan.applied).toBe(false);
    expect(plan.changes.find((c) => c.path.endsWith('reviewer.md'))?.action).toBe('skip');
    expect(await missing(newHome.claudeDir)).toBe(true);

    await prepareForClaudeCode(projects[0]!.dir, target, { ...options, apply: true });
    const lines = (await read(path.join(store, 'cc-1.jsonl')))
      .trim()
      .split('\n')
      .map((l) => JSON.parse(l));
    expect(lines.map((l) => l.cwd)).toEqual([target, `${target}/src`]);
    expect(JSON.parse(await read(path.join(store, 'cc-1', 'subagents', 'agent-a1.jsonl'))).cwd).toBe(target);
    expect(await read(path.join(store, 'memory', 'physics.md'))).toContain('Pacejka');
    expect(await read(path.join(target, '.claude', 'agents', 'reviewer.md'))).toBe('My own reviewer.\n');
    expect(await read(path.join(target, '.claude', 'skills', 'track-builder', 'SKILL.md'))).toContain('Build tracks');
    const claudeMd = await read(path.join(target, 'CLAUDE.md'));
    expect(claudeMd).toContain('Run bun test before committing.');
    expect(claudeMd).toContain('@.handover/PROJECT_HANDOVER/MASTER_CONTEXT.md');
    expect(await read(path.join(newHome.claudeDir, 'commands', 'ship.md'))).toBe('Ship it.\n');
  });

  it('says so when the bundle has no transcripts', async () => {
    const { projects } = await exportBundle(env, { projectKeys: [key], outDir: path.join(root, 'plain') });
    const target = path.join(root, 'empty-target');
    await fs.mkdir(target);
    const plan = await prepareForClaudeCode(projects[0]!.dir, target, {
      claudeDir: path.join(root, 'h'),
      sessions: true,
    });
    expect(plan.changes.at(-2)?.message).toMatch(/--raw/);
  });
});

describe('helpers', () => {
  it('moves cwd values only', () => {
    const jsonl = `${JSON.stringify({ cwd: 'C:\\old\\p\\src', text: 'C:\\old\\p' })}\n`;
    expect(JSON.parse(moveTranscript(jsonl, 'C:\\old\\p', 'D:\\new'))).toEqual({
      cwd: 'D:\\new\\src',
      text: 'C:\\old\\p',
    });
  });

  it('blanks secret-looking keys in JSON config', () => {
    expect(redactJsonValue({ headers: { 'X-Api-Key': 'k' }, url: 'u' }, (s) => s)).toEqual({
      headers: { 'X-Api-Key': '[REDACTED:config]' },
      url: 'u',
    });
  });
});

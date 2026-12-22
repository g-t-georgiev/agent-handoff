import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vite-plus/test';
import { PROJECT_UUID, sampleZip, writeClaudeCodeSession } from '../../../tests/claude-ai-export.ts';
import { importClaudeExport } from '../claude-ai/import.ts';
import { listProjects, readSession } from '../discovery.ts';
import { resolveEnvironment, type Environment } from '../env.ts';
import { exportBundle } from '../export/bundle.ts';
import { folderKey, setLink } from '../links.ts';
import { activeBranch, claudeAiAdapter, NO_PROJECT_KEY } from './claude-ai.ts';

const KEY = `claude-ai:${PROJECT_UUID}`;
let home: string;
let env: Environment;

beforeAll(async () => {
  home = await fs.mkdtemp(path.join(os.tmpdir(), 'agent-handoff-claude-ai-'));
  env = resolveEnvironment({ homeDir: home, platform: 'linux' });
  await importClaudeExport(env, [{ name: 'data.zip', data: sampleZip() }]);
});

afterAll(async () => {
  await fs.rm(home, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
});

describe('claude-ai adapter', () => {
  it('lists conversations under their project, or under no-project', async () => {
    const sessions = await claudeAiAdapter.listSessions(env);
    expect(sessions.map((s) => [s.id, s.projectKey, s.title, s.messageCount])).toEqual([
      ['claude-ai:conv-in-project', KEY, 'Tire model brainstorm', 2],
      ['claude-ai:conv-loose', NO_PROJECT_KEY, 'First draft question', 2],
    ]);
  });

  it('reads the current branch, text blocks, tool names and attachment text', async () => {
    const session = await readSession(env, 'claude-ai:conv-in-project');
    expect(session?.messages).toEqual([
      {
        role: 'user',
        text: 'How should grip depend on temperature?\n\n[Attachment: notes.txt]\nPacejka curves, optimal 90C\n\n[Files: notes.txt]',
        timestamp: '2026-12-10T10:00:00.000Z',
      },
      {
        role: 'assistant',
        text: 'Use a bell curve around the optimal temperature.',
        timestamp: '2026-12-10T10:05:00.000Z',
        toolCalls: ['artifacts'],
      },
    ]);
    const loose = await readSession(env, 'claude-ai:conv-loose');
    expect(loose?.messages.map((m) => m.text)).toEqual(['First draft question', 'Regenerated answer']);
  });

  it('falls back to file order when parent links are missing', () => {
    const messages = [
      { uuid: 'x', text: 'a' },
      { uuid: 'y', text: 'b' },
    ];
    expect(activeBranch(messages)).toEqual(messages);
  });

  it('turns project instructions and documents into notes, and names the project', async () => {
    const projects = await listProjects(env);
    const project = projects.find((p) => p.key === KEY);
    expect(project?.name).toBe('Racing Game');
    expect(project?.agents).toEqual(['claude-ai']);
    expect(project?.notes.map((n) => n.name)).toEqual(['claude-ai-instructions.md', 'claude-ai-doc-design.md']);
    expect(project?.notes[0]?.content).toContain('Always answer in British English.');
    expect(projects.find((p) => p.key === NO_PROJECT_KEY)?.name).toBe('claude.ai chats (no project)');
  });
});

describe('linking a claude.ai project to a folder', () => {
  it('merges the project into the folder group and exports one bundle', async () => {
    const folder = path.join(home, 'racing-game');
    await fs.mkdir(folder);
    await writeClaudeCodeSession(home, folder);
    await setLink(env, KEY, folder);

    const projects = await listProjects(env);
    expect(projects.some((p) => p.key === KEY)).toBe(false);
    const merged = projects.find((p) => p.key === folderKey(folder))!;
    expect(merged.linked).toEqual([{ key: KEY, name: 'Racing Game' }]);
    expect(merged.agents.sort()).toEqual(['claude-ai', 'claude-code']);
    expect(merged.sessions.map((s) => s.agent).sort()).toEqual(['claude-ai', 'claude-code']);

    // Exporting by the claude.ai key exports the merged folder project.
    const out = path.join(home, 'out');
    const result = await exportBundle(env, { projectKeys: [KEY], outDir: out, now: new Date('2026-12-19T00:00:00Z') });
    expect(result.missing).toEqual([]);
    const dir = result.projects[0]!.dir;
    const read = (rel: string) => fs.readFile(path.join(dir, ...rel.split('/')), 'utf8');
    expect(await read('PROJECT_HANDOVER/MASTER_CONTEXT.md')).toContain('**Linked web projects:** Racing Game');
    expect(await read('PROJECT_HANDOVER/PROJECT_MEMORY.md')).toContain(
      'CLAUDE_DATA_BACKUP/notes/claude-ai-doc-design.md',
    );
    expect(await read('PROJECT_HANDOVER/THREAD_REGISTRY.md')).toMatch(/\| claude-ai \|/);
    const projectInstructions = await read('PROJECT_HANDOVER/PROJECT_INSTRUCTIONS.md');
    expect(projectInstructions).toContain('## claude.ai Project instructions');
    expect(projectInstructions).not.toContain('sk-ant-api03');
    const instructions = await read('CLAUDE_DATA_BACKUP/notes/claude-ai-instructions.md');
    expect(instructions).toContain('[REDACTED:');
    expect(instructions).not.toContain('sk-ant-api03');
  });
});

import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vite-plus/test';
import { PROJECT_UUID, sampleZip, writeClaudeCodeSession } from '../../../tests/claude-ai-export.ts';
import { importClaudeExport } from '../claude-ai/import.ts';
import { resolveEnvironment, type Environment } from '../env.ts';
import { setLink } from '../links.ts';
import { exportBundle } from './bundle.ts';
import { writeHandover } from './handover.ts';
import {
  CLAUDE_MD_START,
  PrepareConflictError,
  prepareForClaudeAi,
  prepareForClaudeCode,
  prepareInstructionsFile,
  prepareUploadFolder,
} from './prepare.ts';
import { zipFolder } from './zip.ts';

let home: string;
let env: Environment;
let bundle: string;

beforeEach(async () => {
  home = await fs.mkdtemp(path.join(os.tmpdir(), 'agent-handoff-prepare-'));
  env = resolveEnvironment({ homeDir: home, platform: 'linux' });
  const folder = path.join(home, 'racing-game');
  await fs.mkdir(folder);
  await writeClaudeCodeSession(home, folder);
  await importClaudeExport(env, [{ name: 'data.zip', data: sampleZip() }]);
  await setLink(env, `claude-ai:${PROJECT_UUID}`, folder);
  const result = await exportBundle(env, {
    projectKeys: [`claude-ai:${PROJECT_UUID}`],
    outDir: path.join(home, 'out'),
  });
  bundle = result.projects[0]!.dir;
});

afterEach(async () => {
  await fs.rm(home, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
});

const read = (...parts: string[]) => fs.readFile(path.join(...parts), 'utf8');

describe('prepareForClaudeAi', () => {
  it('writes instructions to paste, knowledge to upload and how-to steps', async () => {
    await writeHandover(
      bundle,
      'CURRENT_STATE.md',
      '# Handover: racing-game\n\n## Objective\n\nShip the drift demo.\n',
    );
    const out = path.join(home, 'for-claude-ai');
    const result = await prepareForClaudeAi(bundle, out);
    expect(result.files.sort()).toEqual([
      'HOW_TO_IMPORT.md',
      'PROJECT_INSTRUCTIONS.md',
      'knowledge/PROJECT_HANDOVER.md',
      'knowledge/claude-ai-doc-design.md',
      'knowledge/sessions-1.md',
    ]);
    const handover = await read(out, 'knowledge', 'PROJECT_HANDOVER.md');
    expect(handover).toContain('Ship the drift demo.');
    expect(handover).toContain('# Thread registry: racing-game');
    const instructions = await read(out, 'PROJECT_INSTRUCTIONS.md');
    expect(instructions).toContain('Always answer in British English.');
    expect(instructions).toContain('Read PROJECT_HANDOVER.md in the project knowledge');
    expect(instructions).not.toContain('sk-ant-api03');
    const digest = await read(out, 'knowledge', 'sessions-1.md');
    expect(digest).toContain('Add drift scoring');
    expect(digest).toContain('Tire model brainstorm');
  });

  it('says what is still TO FILL, and never writes into a non-empty folder', async () => {
    const out = path.join(home, 'first');
    const result = await prepareForClaudeAi(bundle, out);
    expect(result.handoverIsTemplate).toBe(true);
    expect(await read(out, 'HOW_TO_IMPORT.md')).toMatch(/still has \d+ TO FILL section/);
    await expect(prepareForClaudeAi(bundle, out)).rejects.toThrow(PrepareConflictError);
  });
});

describe('prepareForClaudeCode', () => {
  it('plans first, then copies the bundle and adds an import to CLAUDE.md with a backup', async () => {
    const project = path.join(home, 'new-machine-project');
    await fs.mkdir(project);
    await fs.writeFile(path.join(project, 'CLAUDE.md'), '# Rules\n\nUse tabs.\n');

    const plan = await prepareForClaudeCode(bundle, project);
    expect(plan.changes.map((c) => c.action)).toEqual(['create', 'update']);
    await expect(fs.access(path.join(project, '.handover'))).rejects.toThrow();

    const done = await prepareForClaudeCode(bundle, project, { apply: true, now: new Date('2026-12-20T00:00:00Z') });
    expect(done.backups).toHaveLength(1);
    const claudeMd = await read(project, 'CLAUDE.md');
    expect(claudeMd.startsWith('# Rules\n\nUse tabs.\n\n')).toBe(true);
    expect(claudeMd).toContain('@.handover/PROJECT_HANDOVER/MASTER_CONTEXT.md');
    await expect(
      fs.access(path.join(project, '.handover', 'PROJECT_HANDOVER', 'START_HERE.md')),
    ).resolves.toBeUndefined();
    expect(await read(done.backups[0]!)).toBe('# Rules\n\nUse tabs.\n');

    // Running again replaces .handover/ (old one kept aside) and leaves CLAUDE.md alone.
    const again = await prepareForClaudeCode(bundle, project, { apply: true, now: new Date('2026-12-21T00:00:00Z') });
    expect(again.changes.map((c) => c.action)).toEqual(['replace', 'unchanged']);
    expect((await read(project, 'CLAUDE.md')).split(CLAUDE_MD_START)).toHaveLength(2);
    expect((await fs.readdir(project)).filter((n) => n.startsWith('.handover.'))).toHaveLength(1);
  });

  it('refuses a folder that does not exist', async () => {
    await expect(prepareForClaudeCode(bundle, path.join(home, 'missing'))).rejects.toThrow(/Not a folder/);
  });
});

describe('claude.ai memories and the desktop app', () => {
  it('adds Project memory from memories.json, and account memory only when asked', async () => {
    const { strToU8 } = await import('fflate');
    const memories = [
      {
        conversations_memory: 'Georgi prefers short answers.',
        project_memories: { [PROJECT_UUID]: 'Drift demo first.' },
      },
    ];
    await importClaudeExport(env, [
      { name: 'data.zip', data: sampleZip({ 'memories.json': strToU8(JSON.stringify(memories)) }) },
    ]);
    const plain = await exportBundle(env, {
      projectKeys: [`claude-ai:${PROJECT_UUID}`],
      outDir: path.join(home, 'plain'),
    });
    const dir = plain.projects[0]!.dir;
    expect(await read(dir, 'CLAUDE_DATA_BACKUP', 'notes', 'claude-ai-memory.md')).toContain('Drift demo first.');
    expect(await read(dir, 'PROJECT_HANDOVER', 'PROJECT_MEMORY.md')).toContain('Drift demo first.');
    expect(plain.projects[0]!.files).not.toContain('CLAUDE_DATA_BACKUP/notes/claude-ai-account-memory.md');
    const withAccount = await exportBundle(env, {
      projectKeys: [`claude-ai:${PROJECT_UUID}`],
      outDir: path.join(home, 'with-account'),
      includeAccountMemory: true,
    });
    expect(
      await read(withAccount.projects[0]!.dir, 'CLAUDE_DATA_BACKUP', 'notes', 'claude-ai-account-memory.md'),
    ).toContain('short answers');
  });

  it('writes desktop app steps that point the Code tab at the claude-code target', async () => {
    const out = path.join(home, 'desktop');
    await prepareForClaudeAi(bundle, out, 'claude-desktop');
    const howTo = await read(out, 'HOW_TO_IMPORT.md');
    expect(howTo).toContain('the Claude desktop app');
    expect(howTo).toContain('--for claude-code');
  });
});

describe('other agents', () => {
  it('fits ChatGPT and Gemini Gem folders into their file limits', async () => {
    await writeHandover(bundle, 'CURRENT_STATE.md', '# Handover\n\nShip the drift demo.\n');
    const chatgpt = await prepareUploadFolder(bundle, path.join(home, 'gpt'), 'chatgpt');
    const files = chatgpt.files.filter((f) => f.startsWith('files/'));
    expect(files.length).toBeLessThanOrEqual(5);
    expect(chatgpt.files).toContain('INSTRUCTIONS.md');
    expect(await read(home, 'gpt', 'HOW_TO_IMPORT.md')).toContain('ChatGPT');
    const gem = await prepareUploadFolder(bundle, path.join(home, 'gem'), 'gemini-web');
    expect(gem.files.filter((f) => f.startsWith('knowledge/')).length).toBeLessThanOrEqual(10);
    expect(await read(home, 'gem', 'HOW_TO_IMPORT.md')).toContain('NotebookLM');
  });

  it('writes an AGENTS.md pointer for Codex and a GEMINI.md import for Gemini CLI', async () => {
    const project = path.join(home, 'project');
    await fs.mkdir(project);
    await fs.writeFile(path.join(project, 'AGENTS.md'), '# Rules\n');
    const plan = await prepareInstructionsFile(bundle, project, 'codex');
    expect(plan.changes.map((c) => c.action)).toEqual(['create', 'update']);
    expect(await read(project, 'AGENTS.md')).toBe('# Rules\n');
    const done = await prepareInstructionsFile(bundle, project, 'codex', { apply: true });
    expect(done.backups).toHaveLength(1);
    expect(await read(project, 'AGENTS.md')).toContain('read .handover/PROJECT_HANDOVER/START_HERE.md');
    await prepareInstructionsFile(bundle, project, 'gemini-cli', { apply: true });
    expect(await read(project, 'GEMINI.md')).toContain('@.handover/PROJECT_HANDOVER/CURRENT_STATE.md');
  });

  it('zips a prepared folder next to itself', async () => {
    const { unzipSync } = await import('fflate');
    const out = path.join(home, 'zip-me');
    await prepareUploadFolder(bundle, out, 'gemini-web');
    const zip = await zipFolder(out);
    expect(zip).toBe(`${out}.zip`);
    expect(Object.keys(unzipSync(await fs.readFile(zip)))).toContain('zip-me/INSTRUCTIONS.md');
  });
});

describe('bundle folder', () => {
  it("accepts export's --out folder when it holds one bundle, and lists them when it holds several", async () => {
    const outRoot = path.join(home, 'out');
    const result = await prepareUploadFolder(outRoot, path.join(home, 'for-chatgpt'), 'chatgpt');
    expect(result.files).toContain('HOW_TO_IMPORT.md');
    await fs.cp(bundle, path.join(outRoot, 'second-project'), { recursive: true });
    await expect(prepareUploadFolder(outRoot, path.join(home, 'again'), 'chatgpt')).rejects.toThrow(
      /holds 2 bundles, one per project/,
    );
  });
});

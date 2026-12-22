import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vite-plus/test';
import { resolveEnvironment } from '../env.ts';
import { exportBundle, slugify } from './bundle.ts';

const env = resolveEnvironment({ homeDir: path.resolve('tests/fixtures/home') });
let outDir: string;

beforeEach(async () => {
  outDir = await fs.mkdtemp(path.join(os.tmpdir(), 'agent-handoff-'));
});

afterEach(async () => {
  await fs.rm(outDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
});

describe('slugify', () => {
  it('makes filesystem-safe names', () => {
    expect(slugify('Tire grip: 85 °C!')).toBe('tire-grip-85-c');
    expect(slugify('***')).toBe('item');
  });
});

describe('exportBundle', () => {
  it('writes the bundle layout and redacts secrets', async () => {
    const result = await exportBundle(env, {
      projectKeys: ['c:/Users/dev/racing-game'],
      outDir,
      now: new Date('2026-12-19T00:00:00Z'),
    });
    const project = result.projects[0]!;
    expect(project.files).toEqual([
      'CLAUDE_DATA_BACKUP/notes/memory.md',
      'CLAUDE_DATA_BACKUP/sessions/2026-12-01-tire-grip-depends-on-surface-temperature-1b7e2c90.md',
      'CLAUDE_DATA_BACKUP/sessions/2026-12-05-add-a-pit-stop-timer-to-the-hud-0193f2a4.md',
      'CLAUDE_DATA_BACKUP/sessions/2026-12-07-make-ai-drivers-brake-later-7f3e9c2a.md',
      'CLAUDE_DATA_BACKUP/sessions/2026-12-10-the-ci-deploy-fails-my-token-is-redacted-anthropic-key-if-y-2c8f3da1.md',
      'MIGRATION_VERIFICATION.md',
      ...[
        'CROSS_THREAD_DEPENDENCIES',
        'CURRENT_STATE',
        'GIT_STATE',
        'GLOBAL_DECISIONS',
        'MASTER_CONTEXT',
        'MASTER_ROADMAP',
        'NEXT_ACTIONS',
        'OPEN_QUESTIONS',
        'PROJECT_ARCHITECTURE',
        'PROJECT_INSTRUCTIONS',
        'PROJECT_MEMORY',
        'REFERENCES',
        'START_HERE',
        'THREAD_HANDOVERS',
        'THREAD_REGISTRY',
      ].map((f) => `PROJECT_HANDOVER/${f}.md`),
      'manifest.json',
    ]);
    expect(project.redactions).toEqual({ ANTHROPIC_KEY: 2 });
    expect(project.secretsLeft).toBe(0);
    expect(project.toFill).toBeGreaterThan(10);

    const ci = await fs.readFile(path.join(project.dir, project.files[4]!), 'utf8');
    expect(ci).not.toContain('sk-ant-');
    const memory = await fs.readFile(path.join(project.dir, 'PROJECT_HANDOVER/PROJECT_MEMORY.md'), 'utf8');
    expect(memory).toContain('CLAUDE_DATA_BACKUP/notes/memory.md');
    const registry = await fs.readFile(path.join(project.dir, 'PROJECT_HANDOVER/THREAD_REGISTRY.md'), 'utf8');
    expect(registry).toContain('Make AI drivers brake later');
    const verification = await fs.readFile(path.join(project.dir, 'MIGRATION_VERIFICATION.md'), 'utf8');
    expect(verification).toContain('**Sessions exported:** 4');
    expect(verification).toContain('Cloud sessions');
    const manifest = JSON.parse(await fs.readFile(path.join(project.dir, 'manifest.json'), 'utf8'));
    expect(manifest).toMatchObject({ manifestVersion: 2, generatedAt: '2026-12-19T00:00:00.000Z', redacted: true });
    expect(manifest.sessions).toHaveLength(4);
    expect(manifest.sessions.map((s: { agent: string }) => s.agent).sort()).toEqual([
      'claude-code',
      'claude-code',
      'codex',
      'gemini-cli',
    ]);
  });

  it('keeps a handover file that was already filled in', async () => {
    const first = await exportBundle(env, { projectKeys: ['c:/Users/dev/racing-game'], outDir });
    const handover = path.join(first.projects[0]!.dir, 'PROJECT_HANDOVER', 'GLOBAL_DECISIONS.md');
    await fs.writeFile(handover, '# Filled in');
    await exportBundle(env, { projectKeys: ['c:/Users/dev/racing-game'], outDir });
    expect(await fs.readFile(handover, 'utf8')).toBe('# Filled in');
  });

  it('reports unknown project keys', async () => {
    const result = await exportBundle(env, { projectKeys: ['nope'], outDir });
    expect(result).toMatchObject({ projects: [], missing: ['nope'] });
  });
});

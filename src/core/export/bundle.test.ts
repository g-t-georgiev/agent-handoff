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
  await fs.rm(outDir, { recursive: true, force: true });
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
      'HANDOVER.md',
      'START_HERE.md',
      'manifest.json',
      'notes/memory.md',
      'sessions/2026-12-01-tire-grip-depends-on-surface-temperature-1b7e2c90.md',
      'sessions/2026-12-05-add-a-pit-stop-timer-to-the-hud-0193f2a4.md',
      'sessions/2026-12-07-make-ai-drivers-brake-later-7f3e9c2a.md',
      'sessions/2026-12-10-the-ci-deploy-fails-my-token-is-redacted-anthropic-key-if-y-2c8f3da1.md',
    ]);
    expect(project.redactions).toEqual({ ANTHROPIC_KEY: 2 });

    const ci = await fs.readFile(path.join(project.dir, project.files[7]!), 'utf8');
    expect(ci).not.toContain('sk-ant-');
    const manifest = JSON.parse(await fs.readFile(path.join(project.dir, 'manifest.json'), 'utf8'));
    expect(manifest).toMatchObject({ manifestVersion: 1, generatedAt: '2026-12-19T00:00:00.000Z', redacted: true });
    expect(manifest.sessions).toHaveLength(4);
    expect(manifest.sessions.map((s: { agent: string }) => s.agent).sort()).toEqual([
      'claude-code',
      'claude-code',
      'codex',
      'gemini-cli',
    ]);
  });

  it('keeps a HANDOVER.md that was already filled in', async () => {
    const first = await exportBundle(env, { projectKeys: ['c:/Users/dev/racing-game'], outDir });
    const handover = path.join(first.projects[0]!.dir, 'HANDOVER.md');
    await fs.writeFile(handover, '# Filled in');
    await exportBundle(env, { projectKeys: ['c:/Users/dev/racing-game'], outDir });
    expect(await fs.readFile(handover, 'utf8')).toBe('# Filled in');
  });

  it('reports unknown project keys', async () => {
    const result = await exportBundle(env, { projectKeys: ['nope'], outDir });
    expect(result).toMatchObject({ projects: [], missing: ['nope'] });
  });
});

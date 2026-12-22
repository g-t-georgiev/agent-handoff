import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { strToU8, zipSync } from 'fflate';
import { afterEach, beforeEach, describe, expect, it } from 'vite-plus/test';
import { PROJECT_UUID, sampleZip } from '../../../tests/claude-ai-export.ts';
import { resolveEnvironment, type Environment } from '../env.ts';
import { IMPORT_LIMITS, importClaudeExport, InvalidExportError, safeEntryPath } from './import.ts';

let home: string;
let env: Environment;

beforeEach(async () => {
  home = await fs.mkdtemp(path.join(os.tmpdir(), 'agent-handoff-import-'));
  env = resolveEnvironment({ homeDir: home, platform: 'linux' });
});

afterEach(async () => {
  await fs.rm(home, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
});

describe('safeEntryPath', () => {
  it('rejects names that could escape the target folder', () => {
    expect(safeEntryPath('projects/a.json')).toBe('projects/a.json');
    expect(safeEntryPath('./x\\y.json')).toBe('x/y.json');
    for (const bad of ['../x.json', 'a/../../x.json', '/etc/x.json', 'C:/x.json', 'c:x.json', '']) {
      expect(safeEntryPath(bad)).toBeUndefined();
    }
  });
});

describe('importClaudeExport', () => {
  it('keeps only JSON files, in a snapshot named after the newest item', async () => {
    const result = await importClaudeExport(env, [{ name: 'data.zip', data: sampleZip() }]);
    expect(result).toMatchObject({ exportDate: '2026-12-18', conversations: 2, projects: 1 });
    expect(result.dir).toBe(path.join(home, '.agent-handoff', 'claude-ai', '2026-12-18'));
    expect(result.files).toEqual([
      'part-1/conversations.json',
      `part-1/projects/${PROJECT_UUID}.json`,
      'part-1/users.json',
    ]);
    await expect(fs.access(path.join(result.dir, 'part-1', 'conversations.json'))).resolves.toBeUndefined();
  });

  it('replaces the snapshot when the same export is imported again', async () => {
    const first = await importClaudeExport(env, [{ name: 'a.zip', data: sampleZip({ 'extra.json': strToU8('[]') }) }]);
    const second = await importClaudeExport(env, [{ name: 'a.zip', data: sampleZip() }]);
    expect(second.dir).toBe(first.dir);
    await expect(fs.access(path.join(second.dir, 'part-1', 'extra.json'))).rejects.toThrow();
    expect(await fs.readdir(path.dirname(second.dir))).toEqual(['2026-12-18']);
  });

  it('unpacks zips nested one level deep', async () => {
    const outer = zipSync({ 'conversations-000.zip': sampleZip() });
    const result = await importClaudeExport(env, [{ name: 'outer.zip', data: outer }]);
    expect(result.files).toContain('part-1/conversations-000/conversations.json');
    expect(result.conversations).toBe(2);
  });

  it('refuses path traversal and writes nothing', async () => {
    const evil = zipSync({ 'conversations.json': strToU8('[]'), '../../evil.json': strToU8('{}') });
    await expect(importClaudeExport(env, [{ name: 'evil.zip', data: evil }])).rejects.toThrow(/unsafe path/);
    await expect(fs.access(path.join(home, '.agent-handoff'))).rejects.toThrow();
  });

  it('refuses files that are not exports', async () => {
    await expect(importClaudeExport(env, [{ name: 'x.zip', data: strToU8('not a zip') }])).rejects.toThrow(
      InvalidExportError,
    );
    const other = zipSync({ 'photos/a.json': strToU8('{}') });
    await expect(importClaudeExport(env, [{ name: 'other.zip', data: other }])).rejects.toThrow(/No conversations/);
    const broken = zipSync({ 'conversations.json': strToU8('[{') });
    await expect(importClaudeExport(env, [{ name: 'b.zip', data: broken }])).rejects.toThrow(/not valid JSON/);
  });

  it('enforces the entry limit before inflating', async () => {
    const saved = IMPORT_LIMITS.maxEntries;
    IMPORT_LIMITS.maxEntries = 2;
    try {
      await expect(importClaudeExport(env, [{ name: 'big.zip', data: sampleZip() }])).rejects.toThrow(/more than 2/);
    } finally {
      IMPORT_LIMITS.maxEntries = saved;
    }
  });
});

import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vite-plus/test';
import { MOCK_KEY, mockTasks, startMeshyMock } from '../../../tests/meshy-mock.ts';
import { createMeshyClient } from './client.ts';
import { exportMeshyCatalog, readMeshyCatalog } from './export.ts';

let dir: string;
let mock: Awaited<ReturnType<typeof startMeshyMock>>;

beforeEach(async () => {
  dir = await fs.mkdtemp(path.join(os.tmpdir(), 'agent-handoff-meshy-export-'));
  mock = await startMeshyMock();
});

afterEach(async () => {
  await mock.close();
  await fs.rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
});

const client = () => createMeshyClient({ apiKey: MOCK_KEY, baseUrl: mock.url });

describe('exportMeshyCatalog', () => {
  it('downloads the default formats and thumbnails, without sending the key', async () => {
    const out = path.join(dir, 'catalog');
    const result = await exportMeshyCatalog(client(), { outDir: out });
    expect(result).toMatchObject({ tasks: 3, downloaded: 15, problems: [] });
    const catalog = await readMeshyCatalog(out);
    expect(catalog?.tasks[0]).toMatchObject({
      id: 'task-000',
      prompt: 'race car 0',
      input: { prompt: 'race car 0', ai_model: 'latest' },
      files: {
        glb: 'models/task-000/model.glb',
        fbx: 'models/task-000/model.fbx',
        thumbnail: 'models/task-000/thumbnail.png',
      },
      textures: {
        base_color: 'models/task-000/textures/base_color.png',
        normal: 'models/task-000/textures/normal.png',
      },
    });
    expect(catalog?.tasks[0]?.files.obj).toBeUndefined();
    expect(await fs.readFile(path.join(out, 'models', 'task-000', 'model.glb'), 'utf8')).toBe('fake task-0.glb');
    expect(await fs.readFile(path.join(out, 'CATALOG.md'), 'utf8')).toContain('race car 0');
    const assetCalls = mock.requests.filter((r) => r.path.startsWith('/assets/'));
    expect(assetCalls).toHaveLength(15);
    expect(assetCalls.every((r) => r.auth === undefined)).toBe(true);
    expect(await fs.readFile(path.join(out, 'catalog.json'), 'utf8')).not.toContain(MOCK_KEY);
  });

  it('keeps links only when asked, and takes every format with "all"', async () => {
    const links = await exportMeshyCatalog(client(), { outDir: path.join(dir, 'links'), linksOnly: true, limit: 1 });
    expect(links).toMatchObject({ tasks: 1, downloaded: 0 });
    expect((await readMeshyCatalog(path.join(dir, 'links')))?.tasks[0]?.links.glb).toContain('/assets/task-0.glb');
    const all = await exportMeshyCatalog(client(), { outDir: path.join(dir, 'all'), formats: 'all', limit: 1 });
    expect(all.downloaded).toBe(6);
  });

  it('notes expired links and failed tasks instead of failing, and refuses a non-empty folder', async () => {
    await mock.close();
    const [expired, failed] = mockTasks(2, 'https://assets.example');
    mock = await startMeshyMock({
      tasks: [
        { ...expired!, expires_at: Date.UTC(2026, 0, 1) },
        {
          ...failed!,
          status: 'FAILED',
          task_error: { message: 'bad prompt' },
          input: { prompt: 'x', image_url: 'data:image/png;base64,AAAA' },
        },
      ],
    });
    const out = path.join(dir, 'old');
    const result = await exportMeshyCatalog(client(), { outDir: out });
    expect(result.problems).toEqual([{ id: 'task-000', reason: 'links expired' }]);
    const catalog = await readMeshyCatalog(out);
    expect(catalog?.tasks[1]?.notes).toEqual(['No files: the task did not succeed.']);
    expect(catalog?.tasks[1]?.input.image_url).toBe('[data URI left out]');
    await expect(exportMeshyCatalog(client(), { outDir: out })).rejects.toThrow(/not empty/);
  });
});

describe('meshy export --zip', () => {
  it('zips the catalog with its files next to the folder', async () => {
    const { unzipSync } = await import('fflate');
    const { meshyExportCommand } = await import('../../cli/commands/meshy.ts');
    const result = await meshyExportCommand({ out: 'catalog', zip: true }, client(), dir);
    expect(result.zip).toBe(path.join(dir, 'catalog.zip'));
    const names = Object.keys(unzipSync(await fs.readFile(result.zip!)));
    expect(names).toContain('catalog/catalog.json');
    expect(names.filter((n) => n.endsWith('model.glb'))).toHaveLength(3);
  });
});

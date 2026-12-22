import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vite-plus/test';
import { MOCK_KEY, startMeshyMock } from '../../../tests/meshy-mock.ts';
import { meshyImportCommand } from '../../cli/commands/meshy.ts';
import { createMeshyClient } from './client.ts';
import { exportMeshyCatalog, readMeshyCatalog, type CatalogTask, type MeshyCatalog } from './export.ts';
import { catalogToSpec } from './import.ts';

const task = (over: Partial<CatalogTask>): CatalogTask => ({
  id: 't',
  type: 'text-to-3d',
  status: 'SUCCEEDED',
  formats: ['glb'],
  input: { prompt: 'race car', ai_model: 'meshy-6' },
  files: {},
  links: {},
  notes: [],
  ...over,
});
const catalog = (tasks: CatalogTask[]): MeshyCatalog => ({
  generator: 'agent-handoff',
  kind: 'meshy-catalog',
  version: 1,
  exportedAt: '2026-12-20T00:00:00.000Z',
  linksOnly: false,
  tasks,
});

describe('catalogToSpec', () => {
  const now = Date.UTC(2026, 11, 20);
  it('re-hosts saved GLBs, or live links, and skips what cannot move', () => {
    const { spec, skipped } = catalogToSpec(
      catalog([
        task({ id: 'a', files: { glb: 'models/a/model.glb' } }),
        task({ id: 'b', links: { glb: 'https://x/b.glb' }, expiresAt: '2026-12-22T00:00:00.000Z' }),
        task({ id: 'c', links: { glb: 'https://x/c.glb' }, expiresAt: '2026-12-01T00:00:00.000Z' }),
        task({ id: 'd', status: 'FAILED' }),
      ]),
      'rehost',
      { now },
    );
    expect(spec.tasks.map((t) => [t.type, t.model])).toEqual([
      ['remesh', 'models/a/model.glb'],
      ['remesh', 'https://x/b.glb'],
    ]);
    // The mesh is kept as it is, in the formats it had.
    expect(spec.tasks[0]?.options).toEqual({ convert_format_only: true, target_formats: ['glb'] });
    expect(skipped.map((s) => s.id)).toEqual(['c', 'd']);
  });

  it('recreates prompts with the same model, and public images', () => {
    const { spec, skipped } = catalogToSpec(
      catalog([
        task({ id: 'a', input: { prompt: 'race car', ai_model: 'meshy-6', texture_prompt: 'glossy' } }),
        task({ id: 'b', type: 'image-to-3d', input: { image_url: 'https://x/car.png' } }),
        task({ id: 'c', type: 'image-to-3d', input: { image_url: '[data URI left out]' } }),
      ]),
      'recreate',
      { now },
    );
    expect(spec.tasks).toEqual([
      {
        name: 'a',
        type: 'text-to-3d',
        prompt: 'race car',
        options: { ai_model: 'meshy-6' },
        refine: { texture_prompt: 'glossy' },
      },
      { name: 'b', type: 'image-to-3d', image: 'https://x/car.png' },
    ]);
    expect(skipped).toEqual([{ id: 'c', reason: 'the source image is not a public link' }]);
  });
});

describe('catalogToSpec with textures', () => {
  it('retextures from the saved base color map, keeping the UVs, or says why not', () => {
    const { spec, sources, skipped } = catalogToSpec(
      catalog([
        task({
          id: 'a',
          input: { prompt: 'drift car', name: 'Drift car' },
          files: { glb: 'models/a/model.glb' },
          textures: { base_color: 'models/a/textures/base_color.png', metallic: 'models/a/textures/metallic.png' },
        }),
        task({ id: 'b', files: { glb: 'models/b/model.glb' } }),
      ]),
      'rehost',
      { textures: true },
    );
    expect(spec.tasks).toEqual([
      {
        name: 'Drift car',
        type: 'retexture',
        model: 'models/a/model.glb',
        styleImage: 'models/a/textures/base_color.png',
        options: { enable_original_uv: true, enable_pbr: true },
      },
    ]);
    expect(sources).toEqual(['a']);
    expect(skipped[0]?.id).toBe('b');
  });
});

describe('meshy import', () => {
  let dir: string;
  let source: Awaited<ReturnType<typeof startMeshyMock>>;
  let target: Awaited<ReturnType<typeof startMeshyMock>>;
  beforeEach(async () => {
    dir = await fs.mkdtemp(path.join(os.tmpdir(), 'agent-handoff-meshy-import-'));
    source = await startMeshyMock();
    target = await startMeshyMock({ balance: 50 });
  });
  afterEach(async () => {
    await source.close();
    await target.close();
    await fs.rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  });

  it('re-hosts an exported catalog in another account, uploading the saved GLBs', async () => {
    const exported = path.join(dir, 'catalog');
    await exportMeshyCatalog(createMeshyClient({ apiKey: MOCK_KEY, baseUrl: source.url }), {
      outDir: exported,
      formats: ['glb'],
    });
    const client = createMeshyClient({ apiKey: MOCK_KEY, baseUrl: target.url, sleep: async () => {} });
    const preview = await meshyImportCommand({ catalog: exported }, client, dir);
    expect(preview).toMatchObject({ applied: false, mode: 'rehost', estimatedCredits: 15, skipped: [] });
    expect(target.requests).toEqual([]);

    const done = await meshyImportCommand(
      { catalog: exported, apply: true, maxCredits: 15, out: 'moved' },
      client,
      dir,
    );
    expect(done.applied).toBe(true);
    const posts = target.requests.filter((r) => r.body);
    expect(posts).toHaveLength(3);
    expect(String(posts[0]?.body?.model_url)).toBe(
      `data:application/octet-stream;base64,${Buffer.from('fake task-0.glb').toString('base64')}`,
    );
    expect((await readMeshyCatalog(path.join(dir, 'moved')))?.tasks).toHaveLength(3);
  });

  it('needs a catalog folder and a known mode', async () => {
    const client = createMeshyClient({ apiKey: MOCK_KEY, baseUrl: target.url });
    await expect(meshyImportCommand({ catalog: dir }, client, dir)).rejects.toThrow(/no Meshy catalog/);
    await expect(meshyImportCommand({ catalog: dir, mode: 'copy' }, client, dir)).rejects.toThrow(/rehost or recreate/);
  });

  it('keeps an id map, skips what was moved and finishes what was still running', async () => {
    const exported = path.join(dir, 'catalog');
    await exportMeshyCatalog(createMeshyClient({ apiKey: MOCK_KEY, baseUrl: source.url }), {
      outDir: exported,
      formats: ['glb'],
    });
    const client = createMeshyClient({ apiKey: MOCK_KEY, baseUrl: target.url, sleep: async () => {} });
    const fast = { sleep: async () => {} };
    const first = await meshyImportCommand(
      { catalog: exported, apply: true, maxCredits: 15, out: 'moved' },
      client,
      dir,
      undefined,
      fast,
    );
    expect(first.map).toBe(path.join(dir, 'moved', 'import-map.json'));
    const map = JSON.parse(await fs.readFile(first.map!, 'utf8')) as {
      entries: Record<string, { newTaskIds: string[]; status: string; prompt?: string }>;
    };
    expect(Object.keys(map.entries).sort()).toEqual(['task-000', 'task-001', 'task-002']);
    expect(map.entries['task-000']).toMatchObject({ newTaskIds: ['new-1'], status: 'SUCCEEDED', prompt: 'race car 0' });

    // Leave one as if the run had stopped while it was still running.
    map.entries['task-002']!.status = 'CREATED';
    await fs.writeFile(first.map!, JSON.stringify(map));
    const posts = target.requests.filter((r) => r.body).length;
    const again = await meshyImportCommand(
      { catalog: exported, apply: true, maxCredits: 15, out: 'moved' },
      client,
      dir,
      undefined,
      fast,
    );
    expect(again.tasks).toEqual([]);
    expect(again.resumed).toEqual([{ id: 'task-002', status: 'SUCCEEDED' }]);
    expect(again.done.map((d) => d.id).sort()).toEqual(['task-000', 'task-001', 'task-002']);
    // Nothing new was created, so no credits were spent twice.
    expect(target.requests.filter((r) => r.body).length).toBe(posts);
    expect((await readMeshyCatalog(path.join(dir, 'moved')))?.tasks).toHaveLength(3);
  });

  it('retextures from the original texture when asked', async () => {
    const exported = path.join(dir, 'catalog');
    await exportMeshyCatalog(createMeshyClient({ apiKey: MOCK_KEY, baseUrl: source.url }), {
      outDir: exported,
      formats: ['glb'],
    });
    const client = createMeshyClient({ apiKey: MOCK_KEY, baseUrl: target.url, sleep: async () => {} });
    const preview = await meshyImportCommand({ catalog: exported, textures: true }, client, dir);
    expect(preview.estimatedCredits).toBe(30);
    await meshyImportCommand(
      { catalog: exported, textures: true, apply: true, maxCredits: 30, out: 'moved' },
      client,
      dir,
      undefined,
      { sleep: async () => {} },
    );
    const body = target.requests.find((r) => r.body)?.body as Record<string, unknown>;
    expect(target.requests.find((r) => r.body)?.path).toBe('/openapi/v1/retexture');
    expect(String(body.image_style_url)).toMatch(/^data:image\/png;base64,/);
    expect(body.enable_original_uv).toBe(true);
    expect(String(body.model_url)).toMatch(/^data:application\/octet-stream;base64,/);
  });
});

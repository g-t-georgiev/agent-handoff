import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vite-plus/test';
import { MOCK_KEY, startMeshyMock } from '../../../tests/meshy-mock.ts';
import { createMeshyClient } from './client.ts';
import { readMeshyCatalog } from './export.ts';
import { estimateCredits, readSpec, runMeshySpec, type MeshySpec } from './run.ts';

let dir: string;
let mock: Awaited<ReturnType<typeof startMeshyMock>>;
const noSleep = async () => {};

beforeEach(async () => {
  dir = await fs.mkdtemp(path.join(os.tmpdir(), 'agent-handoff-meshy-run-'));
  mock = await startMeshyMock({ balance: 100 });
  await fs.mkdir(path.join(dir, 'models'));
  await fs.writeFile(path.join(dir, 'models', 'car.glb'), 'glTF fake car');
});

afterEach(async () => {
  await mock.close();
  await fs.rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
});

const client = () => createMeshyClient({ apiKey: MOCK_KEY, baseUrl: mock.url, sleep: noSleep });
const spec: MeshySpec = {
  version: 1,
  tasks: [
    { name: 'drift car', type: 'text-to-3d', prompt: 'low-poly drift car', refine: { enable_pbr: true } },
    { name: 'claude car', type: 'remesh', model: 'models/car.glb', options: { target_polycount: 20000 } },
    { name: 'driver', type: 'rigging', model: 'models/car.glb' },
  ],
};

describe('estimateCredits', () => {
  it('follows Meshy’s price list', () => {
    expect(estimateCredits({ type: 'text-to-3d', prompt: 'x' })).toBe(30);
    expect(estimateCredits({ type: 'text-to-3d', prompt: 'x', texture: false })).toBe(20);
    expect(estimateCredits({ type: 'text-to-3d', prompt: 'x', options: { ai_model: 'meshy-6-lite' } })).toBe(15);
    expect(
      estimateCredits({
        type: 'image-to-3d',
        image: 'a.png',
        options: { geometry_resolution: '4k', add_low_poly: true },
      }),
    ).toBe(45);
    expect(
      estimateCredits({ type: 'retexture', model: 'a.glb', prompt: 'x', options: { texture_resolution: '8k' } }),
    ).toBe(15);
    expect(estimateCredits({ type: 'remesh', model: 'a.glb' })).toBe(5);
  });
});

describe('runMeshySpec', () => {
  it('previews without sending anything', async () => {
    const plan = await runMeshySpec(client(), spec, { baseDir: dir });
    expect(plan).toMatchObject({ applied: false, estimatedCredits: 40 });
    expect(mock.requests).toEqual([]);
  });

  it('refuses to spend without a cap, over the cap, or over the balance', async () => {
    const options = { baseDir: dir, apply: true, outDir: path.join(dir, 'out') };
    await expect(runMeshySpec(client(), spec, options)).rejects.toThrow(/--max-credits/);
    await expect(runMeshySpec(client(), spec, { ...options, maxCredits: 39 })).rejects.toThrow(/over --max-credits 39/);
    await mock.close();
    mock = await startMeshyMock({ balance: 10 });
    await expect(runMeshySpec(client(), spec, { ...options, maxCredits: 100 })).rejects.toThrow(/the account has 10/);
    expect(mock.requests.filter((r) => r.body)).toEqual([]);
  });

  it('uploads a local model as a data URI, previews then refines, waits and saves results', async () => {
    const out = path.join(dir, 'out');
    const result = await runMeshySpec(client(), spec, {
      baseDir: dir,
      apply: true,
      maxCredits: 40,
      outDir: out,
      sleep: noSleep,
    });
    expect(result.tasks.map((t) => ('status' in t ? [t.name, t.status, t.taskIds] : []))).toEqual([
      ['drift car', 'SUCCEEDED', ['new-1', 'new-2']],
      ['claude car', 'SUCCEEDED', ['new-3']],
      ['driver', 'SUCCEEDED', ['new-4']],
    ]);
    const posts = mock.requests.filter((r) => r.body);
    expect(posts[0]).toMatchObject({
      path: '/openapi/v2/text-to-3d',
      body: { mode: 'preview', prompt: 'low-poly drift car' },
    });
    expect(posts[1]?.body).toEqual({ enable_pbr: true, mode: 'refine', preview_task_id: 'new-1' });
    expect(posts[2]).toMatchObject({ path: '/openapi/v1/remesh', body: { target_polycount: 20000 } });
    expect(String(posts[2]?.body?.model_url)).toBe(
      `data:application/octet-stream;base64,${Buffer.from('glTF fake car').toString('base64')}`,
    );
    const catalog = await readMeshyCatalog(out);
    expect(catalog?.tasks.map((t) => Object.keys(t.files).sort())).toEqual([['glb'], ['glb', 'thumbnail'], ['glb']]);
    expect(await fs.readFile(path.join(out, 'models', 'new-4', 'model.glb'), 'utf8')).toBe('fake new-4-rigged.glb');
  });

  it('stops before spending when a file is missing or the spec is wrong', async () => {
    const bad: MeshySpec = { version: 1, tasks: [{ type: 'remesh', model: 'models/missing.glb' }] };
    await expect(
      runMeshySpec(client(), bad, { baseDir: dir, apply: true, maxCredits: 5, outDir: path.join(dir, 'x') }),
    ).rejects.toThrow(/No such file/);
    const rig: MeshySpec = { version: 1, tasks: [{ type: 'rigging', model: 'models/car.fbx' }] };
    await expect(runMeshySpec(client(), rig, { baseDir: dir })).rejects.toThrow(/\.glb/);
    await fs.writeFile(path.join(dir, 'spec.json'), JSON.stringify({ tasks: [{ type: 'text-to-3d' }] }));
    await expect(readSpec(path.join(dir, 'spec.json'))).rejects.toThrow(/needs a "prompt"/);
    expect(mock.requests).toEqual([]);
  });
});

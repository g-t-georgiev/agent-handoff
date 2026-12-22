import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { unzipSync } from 'fflate';
import { afterEach, beforeEach, describe, expect, it } from 'vite-plus/test';
import { zipFolder } from './zip.ts';

let dir: string;
beforeEach(async () => {
  dir = await fs.mkdtemp(path.join(os.tmpdir(), 'agent-handoff-zip-'));
});
afterEach(async () => {
  await fs.rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
});

describe('zipFolder', () => {
  it('streams nested files, larger than one read, and stores compressed formats as they are', async () => {
    const root = path.join(dir, 'catalog');
    await fs.mkdir(path.join(root, 'models', 'a'), { recursive: true });
    const big = new Uint8Array(3 * 1024 * 1024 + 17).map((_, i) => (i * 31) % 251);
    await fs.writeFile(path.join(root, 'models', 'a', 'model.glb'), big);
    await fs.writeFile(path.join(root, 'CATALOG.md'), '# Catalog\n'.repeat(1000));
    const zip = await zipFolder(root);
    const data = await fs.readFile(zip);
    const files = unzipSync(data);
    expect(Object.keys(files).sort()).toEqual(['catalog/CATALOG.md', 'catalog/models/a/model.glb']);
    expect(Buffer.from(files['catalog/models/a/model.glb']!).equals(Buffer.from(big))).toBe(true);
    expect(new TextDecoder().decode(files['catalog/CATALOG.md'])).toBe('# Catalog\n'.repeat(1000));
    // The GLB is stored (method 0), not deflated: the zip is at least as large as it.
    expect(data.length).toBeGreaterThan(big.length);
  });

  it('writes a valid zip for an empty folder', async () => {
    const root = path.join(dir, 'empty');
    await fs.mkdir(root);
    expect(unzipSync(await fs.readFile(await zipFolder(root)))).toEqual({});
  });
});

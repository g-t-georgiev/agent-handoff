// Zips an output folder next to itself (`<folder>.zip`), for apps and agents
// that take one upload, or to move a bundle as a single file. The folder stays.
// Files are streamed one at a time, so a large Meshy catalog never sits in
// memory whole; formats that are already compressed are stored as they are.

import { createWriteStream } from 'node:fs';
import fs from 'node:fs/promises';
import path from 'node:path';
import { Zip, ZipDeflate, ZipPassThrough } from 'fflate';

/** Extensions whose content is already compressed: deflating them again only costs time. */
const STORED = new Set(['.glb', '.usdz', '.zip', '.png', '.jpg', '.jpeg', '.webp', '.gif', '.mp4', '.gz', '.7z']);

async function collect(root: string, rel = '', into: string[] = []): Promise<string[]> {
  const entries = await fs.readdir(path.join(root, rel), { withFileTypes: true });
  entries.sort((a, b) => a.name.localeCompare(b.name));
  for (const entry of entries) {
    const child = rel ? `${rel}/${entry.name}` : entry.name;
    if (entry.isDirectory()) await collect(root, child, into);
    else if (entry.isFile()) into.push(child);
  }
  return into;
}

/** Writes `<dir>.zip` holding the folder's files, with the folder's name as the top level. Returns its path. */
export async function zipFolder(dir: string): Promise<string> {
  const root = path.resolve(dir);
  const name = path.basename(root);
  const target = `${root}.zip`;
  const files = await collect(root);
  const out = createWriteStream(target);
  const finished = new Promise<void>((resolve, reject) => {
    out.on('finish', resolve);
    out.on('error', reject);
  });
  let failure: Error | undefined;
  const zip = new Zip((error, chunk, final) => {
    if (error) failure = error;
    else out.write(chunk);
    if (error || final) out.end();
  });
  try {
    for (const rel of files) {
      const entryName = `${name}/${rel}`;
      const entry = STORED.has(path.extname(rel).toLowerCase())
        ? new ZipPassThrough(entryName)
        : new ZipDeflate(entryName, { level: 6 });
      zip.add(entry);
      const handle = await fs.open(path.join(root, ...rel.split('/')));
      try {
        const buffer = new Uint8Array(1024 * 1024);
        for (;;) {
          const { bytesRead } = await handle.read(buffer, 0, buffer.length, null);
          if (bytesRead === 0) break;
          entry.push(buffer.slice(0, bytesRead));
          // Let the stream drain before reading more.
          if (out.writableNeedDrain) await new Promise((resolve) => out.once('drain', resolve));
        }
        entry.push(new Uint8Array(0), true);
      } finally {
        await handle.close();
      }
    }
    zip.end();
  } catch (error) {
    zip.terminate();
    out.destroy();
    await fs.rm(target, { force: true });
    throw error;
  }
  await finished;
  if (failure) {
    await fs.rm(target, { force: true });
    throw failure;
  }
  return target;
}

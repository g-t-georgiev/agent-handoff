// Zips an output folder next to itself (`<folder>.zip`), for apps and agents
// that take one upload, or to move a bundle as a single file. The folder stays.

import fs from 'node:fs/promises';
import path from 'node:path';
import { zipSync } from 'fflate';

async function collect(root: string, rel = '', into: Record<string, Uint8Array> = {}) {
  for (const entry of await fs.readdir(path.join(root, rel), { withFileTypes: true })) {
    const child = rel ? `${rel}/${entry.name}` : entry.name;
    if (entry.isDirectory()) await collect(root, child, into);
    else if (entry.isFile()) into[child] = new Uint8Array(await fs.readFile(path.join(root, ...child.split('/'))));
  }
  return into;
}

/** Writes `<dir>.zip` holding the folder's files, with the folder's name as the top level. Returns its path. */
export async function zipFolder(dir: string): Promise<string> {
  const root = path.resolve(dir);
  const files = await collect(root);
  const name = path.basename(root);
  const nested = Object.fromEntries(Object.entries(files).map(([rel, data]) => [`${name}/${rel}`, data]));
  const target = `${root}.zip`;
  await fs.writeFile(target, zipSync(nested, { level: 6 }));
  return target;
}

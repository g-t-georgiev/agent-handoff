// `hub backup`: a consistent copy of the data folder (docs/TEAM_ORCHESTRATION.md, 1a).
//
// The files are read while holding the locks their writers take: the data folder's
// own lock (teams, people, extensions, policy, audit) and each exchange channel's lock
// in turn, so no file is copied half-written. The copy is one zip, readable by the
// operator alone. It holds key and token hashes and everything agents shared: keep it
// as safe as the hub itself.
//
// Restoring: stop the hub, unzip into an empty data folder, start the hub with it.

import fs from 'node:fs/promises';
import path from 'node:path';
import { zipSync, type Zippable } from 'fflate';
import type { Environment } from './env.ts';
import { exchangeDir, locked } from './exchange/exchange.ts';

export interface BackupResult {
  file: string;
  files: number;
  bytes: number;
}

export class BackupError extends Error {
  override name = 'BackupError';
}

/** Lock files and half-written temporaries are never copied. */
const skip = (name: string) => name.endsWith('.lock') || name.endsWith('.tmp');

async function readTree(root: string, base: string, into: Zippable, except: (abs: string) => boolean) {
  const entries = await fs.readdir(root, { withFileTypes: true }).catch(() => []);
  for (const entry of entries) {
    const abs = path.join(root, entry.name);
    if (skip(entry.name) || except(abs)) continue;
    const rel = path.posix.join(base, entry.name);
    if (entry.isDirectory()) await readTree(abs, rel, into, except);
    else if (entry.isFile()) {
      const stat = await fs.stat(abs);
      into[rel] = [new Uint8Array(await fs.readFile(abs)), { mtime: stat.mtime }];
    }
    // Links and anything else are left out: a backup never follows a path out of the folder.
  }
}

/** The data folder as zip bytes, read under its writers' locks. */
export async function backupBytes(env: Environment): Promise<{ zip: Uint8Array; files: number }> {
  const files: Zippable = {};
  const exchange = path.resolve(exchangeDir(env));
  const channels = await fs.readdir(exchange, { withFileTypes: true }).catch(() => []);
  // The channels first, each under its own lock.
  for (const entry of channels) {
    if (!entry.isDirectory()) continue;
    const dir = path.join(exchange, entry.name);
    await locked(dir, () => readTree(dir, `exchange/${entry.name}`, files, () => false));
  }
  // Then everything else, under the data folder's lock.
  await locked(env.dataDir, () => readTree(env.dataDir, '', files, (abs) => path.resolve(abs) === exchange));
  // Files directly in the exchange folder (outside any channel), if any.
  for (const entry of channels) {
    if (entry.isFile() && !skip(entry.name)) {
      files[`exchange/${entry.name}`] = new Uint8Array(await fs.readFile(path.join(exchange, entry.name)));
    }
  }
  return { zip: zipSync(files, { level: 6 }), files: Object.keys(files).length };
}

/** Writes the backup to a file outside the data folder, readable by the operator alone. */
export async function backupDataDir(env: Environment, file: string): Promise<BackupResult> {
  const target = path.resolve(file);
  const data = path.resolve(env.dataDir);
  if (target === data || target.startsWith(data + path.sep)) {
    throw new BackupError('Write the backup outside the data folder, or it would copy itself next time.');
  }
  const { zip, files } = await backupBytes(env);
  await fs.mkdir(path.dirname(target), { recursive: true });
  const temp = `${target}.${process.pid}.tmp`;
  await fs.writeFile(temp, zip, { mode: 0o600 });
  await fs.rename(temp, target);
  return { file: target, files, bytes: zip.byteLength };
}

/** A file name for a backup taken now. */
export const backupName = (now = new Date()) =>
  `agent-handoff-backup-${now.toISOString().slice(0, 16).replace(/[:T]/g, '-')}.zip`;

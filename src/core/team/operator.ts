// Operator keys (docs/TEAM_ORCHESTRATION.md, 1e and 9.1): they let the operator's app on
// another computer run the hub's team commands, as the operator ("owner").
//
//   <dataDir>/operator.json   { keys: [{ id, label, hash, created, lastUsed }] }
//
// A key (aho_...) is shown once when made and kept only as a hash. Each computer gets
// its own, so one can be revoked without the others. The app reads its key from
// AGENT_HANDOFF_OPERATOR_KEY at run time and never stores it.

import { createHash, randomBytes } from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import type { Environment } from '../env.ts';
import { audit } from '../exchange/audit.ts';
import { locked } from '../exchange/exchange.ts';

const MAX_KEYS = 20;

interface StoredKey {
  id: string;
  label: string;
  hash: string;
  created: string;
  lastUsed?: string;
}

export interface OperatorKeyView {
  id: string;
  label: string;
  created: string;
  lastUsed?: string;
}

export class OperatorKeyError extends Error {
  override name = 'OperatorKeyError';
}

const hash = (key: string) => createHash('sha256').update(key).digest('hex');

export class OperatorKeys {
  private readonly file: string;

  constructor(private readonly env: Environment) {
    this.file = path.join(env.dataDir, 'operator.json');
  }

  private async load(): Promise<StoredKey[]> {
    try {
      const value = JSON.parse(await fs.readFile(this.file, 'utf8')) as { keys?: StoredKey[] };
      return value.keys ?? [];
    } catch {
      return [];
    }
  }

  private change<T>(run: (keys: StoredKey[]) => T): Promise<T> {
    return locked(this.env.dataDir, async () => {
      const keys = await this.load();
      const result = run(keys);
      await fs.mkdir(this.env.dataDir, { recursive: true, mode: 0o700 });
      const temp = `${this.file}.${process.pid}.tmp`;
      await fs.writeFile(temp, `${JSON.stringify({ keys }, null, 1)}\n`, { mode: 0o600 });
      await fs.rename(temp, this.file);
      return result;
    });
  }

  /** Makes a key; the only time it is returned. */
  async create(label: string): Promise<{ id: string; label: string; key: string }> {
    const name = label.trim().slice(0, 60) || 'operator';
    const key = `aho_${randomBytes(32).toString('base64url')}`;
    const id = randomBytes(4).toString('hex');
    await this.change((keys) => {
      if (keys.length >= MAX_KEYS) throw new OperatorKeyError('Too many operator keys; revoke some first.');
      keys.push({ id, label: name, hash: hash(key), created: new Date().toISOString() });
    });
    await audit(this.env.dataDir, { actor: 'user', action: 'operator.key', text: `operator key ${id} (${name}) made` });
    return { id, label: name, key };
  }

  async list(): Promise<OperatorKeyView[]> {
    return (await this.load()).map(({ hash: _h, ...view }) => view);
  }

  async revoke(id: string): Promise<boolean> {
    const gone = await this.change((keys) => {
      const at = keys.findIndex((k) => k.id === id);
      if (at < 0) return undefined;
      return keys.splice(at, 1)[0];
    });
    if (gone) {
      await audit(this.env.dataDir, {
        actor: 'user',
        action: 'operator.key',
        text: `operator key ${gone.id} (${gone.label}) revoked`,
      });
    }
    return Boolean(gone);
  }

  /** Whether the key with this id is still there. */
  async has(id: string): Promise<boolean> {
    return (await this.load()).some((k) => k.id === id);
  }

  /** The key's id and label when it is valid. */
  async verify(key: string): Promise<OperatorKeyView | undefined> {
    if (!key.startsWith('aho_')) return undefined;
    const h = hash(key);
    const found = (await this.load()).find((k) => k.hash === h);
    if (!found) return undefined;
    if (!found.lastUsed || Date.now() - Date.parse(found.lastUsed) > 60_000) {
      await this.change((keys) => {
        const live = keys.find((k) => k.id === found.id);
        if (live) live.lastUsed = new Date().toISOString();
      }).catch(() => undefined);
    }
    return { id: found.id, label: found.label, created: found.created };
  }
}

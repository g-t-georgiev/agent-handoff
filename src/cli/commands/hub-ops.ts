// Hub operations for the operator (docs/TEAM_ORCHESTRATION.md, 1a, 1e and 9.1):
//
//   hub backup [<file>]                 a consistent copy of the data folder, as a zip
//   hub operator-key [--label <name>]   a key for the app on another computer (shown once)
//   hub operator-key list | revoke <id>
//   hub remote [<url> | --off]          the hub the app on this computer works with
//
// With a remote hub set, the app's team screens (rooms, tasks, identities, teams, people,
// sign-ins, policy, audit, backup) go to that hub with the operator key from
// AGENT_HANDOFF_OPERATOR_KEY; this computer's own screens (sessions, exports, agents,
// MCP servers, the runner, tunnels) stay local. The key is read at run time only.

import fs from 'node:fs/promises';
import path from 'node:path';
import type { Environment } from '../../core/index.ts';
import { audit } from '../../core/exchange/audit.ts';
import { backupDataDir, backupName, BackupError, type BackupResult } from '../../core/backup.ts';
import { OperatorKeyError, OperatorKeys, type OperatorKeyView } from '../../core/team/operator.ts';
import { UsageError } from './errors.ts';

export const OPERATOR_KEY_ENV = 'AGENT_HANDOFF_OPERATOR_KEY';

export async function backupCommand(
  env: Environment,
  input: { file?: string; cwd?: string } = {},
): Promise<BackupResult> {
  const file = path.resolve(input.cwd ?? process.cwd(), input.file ?? backupName());
  try {
    const result = await backupDataDir(env, file);
    await audit(env.dataDir, { actor: 'user', action: 'backup', text: `backup of ${result.files} files` });
    return result;
  } catch (error) {
    throw error instanceof BackupError ? new UsageError(error.message) : error;
  }
}

export type OperatorKeyResult =
  | { action: 'new'; id: string; label: string; key: string }
  | { action: 'list'; keys: OperatorKeyView[] }
  | { action: 'revoke'; id: string; revoked: boolean };

export async function operatorKeyCommand(
  env: Environment,
  input: { action?: string; label?: string; id?: string } = {},
): Promise<OperatorKeyResult> {
  const keys = new OperatorKeys(env);
  try {
    switch (input.action ?? 'new') {
      case 'new':
        return { action: 'new', ...(await keys.create(input.label ?? 'operator')) };
      case 'list':
        return { action: 'list', keys: await keys.list() };
      case 'revoke':
        if (!input.id) throw new UsageError('Use: hub operator-key revoke <id> (ids from hub operator-key list)');
        return { action: 'revoke', id: input.id, revoked: await keys.revoke(input.id) };
      default:
        throw new UsageError(
          'Use: hub operator-key [--label <name>] | hub operator-key list | hub operator-key revoke <id>',
        );
    }
  } catch (error) {
    throw error instanceof OperatorKeyError ? new UsageError(error.message) : error;
  }
}

// ---- the remote hub the app works with ----

const remoteFile = (env: Environment) => path.join(env.dataDir, 'hub-remote.json');

/** The remote hub's address, when one is set. */
export async function remoteHub(env: Environment): Promise<string | undefined> {
  try {
    const value = JSON.parse(await fs.readFile(remoteFile(env), 'utf8')) as { url?: unknown };
    return typeof value.url === 'string' ? value.url : undefined;
  } catch {
    return undefined;
  }
}

/** The operator key, from the environment at run time. Never stored, logged or shown. */
export const operatorKey = (): string | undefined => process.env[OPERATOR_KEY_ENV]?.trim() || undefined;

/** A hub address as typed: its origin, https unless it is this computer. */
export function hubOrigin(typed: string): string {
  let url: URL;
  try {
    url = new URL(/^https?:\/\//i.test(typed.trim()) ? typed.trim() : `https://${typed.trim()}`);
  } catch {
    throw new UsageError(`${typed} is not a hub address.`);
  }
  const local = ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname);
  if (url.protocol !== 'https:' && !local) throw new UsageError('A remote hub address must start with https://.');
  return url.origin;
}

export interface RemoteHubResult {
  mode: 'local' | 'remote';
  url?: string;
  /** Whether AGENT_HANDOFF_OPERATOR_KEY is set here; never the key. */
  key: 'set' | 'missing';
  /** With a remote hub: whether it answered, and accepted the key. */
  reach?: 'ok' | 'unreachable' | 'key refused' | 'no key';
}

/** Whether the hub answers and takes the operator key. */
async function reachHub(url: string, fetchFn: typeof fetch): Promise<RemoteHubResult['reach']> {
  const key = operatorKey();
  if (!key) return 'no key';
  try {
    const res = await fetchFn(`${url}/op/api/health`, {
      headers: { authorization: `Bearer ${key}` },
      signal: AbortSignal.timeout(5000),
    });
    if (res.status === 401 || res.status === 403) return 'key refused';
    return res.ok ? 'ok' : 'unreachable';
  } catch {
    return 'unreachable';
  }
}

export async function remoteHubCommand(
  env: Environment,
  input: { url?: string; off?: boolean; check?: boolean } = {},
  fetchFn: typeof fetch = fetch,
): Promise<RemoteHubResult> {
  if (input.off) await fs.rm(remoteFile(env), { force: true });
  else if (input.url) {
    const url = hubOrigin(input.url);
    await fs.mkdir(env.dataDir, { recursive: true, mode: 0o700 });
    await fs.writeFile(remoteFile(env), `${JSON.stringify({ url })}\n`, { mode: 0o600 });
  }
  const url = await remoteHub(env);
  const key = operatorKey() ? 'set' : 'missing';
  if (!url) return { mode: 'local', key };
  return { mode: 'remote', url, key, ...(input.check === false ? {} : { reach: await reachHub(url, fetchFn) }) };
}

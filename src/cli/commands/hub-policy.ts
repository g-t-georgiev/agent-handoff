// `agent-handoff hub policy [show]`, `hub policy check <file>`, `hub policy init`:
// the hub policy (<data dir>/hub.json), the operator's ceiling for every
// project: model aliases, which vendors and aliases projects may use, the
// largest budgets, and the trust new identities start with.
//
// The operator edits hub.json by hand (it is versioned with the hub's data);
// these commands show it, check a file before it replaces it, and write a
// starter. No agent tool writes it.

import fs from 'node:fs/promises';
import path from 'node:path';
import type { Environment } from '../../core/index.ts';
import { parseJson, parsePolicy, type ConfigNote } from '../../core/team/check.ts';
import type { HubPolicy } from '../../core/team/schema.ts';
import { policyFile, readPolicy } from '../../core/team/store.ts';
import { notifyOperator, type Delivery, type NotifyOptions } from '../../core/team/notify.ts';
import { UsageError } from './errors.ts';

/** What `hub policy init` writes: Claude aliases by size, room for the other vendors. */
export const STARTER_POLICY: HubPolicy = {
  $schema: 'https://github.com/g-t-georgiev/agent-handoff/schema/hub.schema.json',
  version: 1,
  models: {
    'claude-small': { vendor: 'claude', id: 'claude-haiku-5-5' },
    'claude-medium': { vendor: 'claude', id: 'claude-sonnet-5-5' },
    'claude-large': { vendor: 'claude', id: 'claude-opus-5-5', fallback: 'claude-medium' },
  },
  allow: {},
  ceilings: { daily: { tokens: 5_000_000 }, perTask: 2_000_000 },
  defaultTrust: 'remote',
  notify: [],
};

export interface HubPolicyInput {
  action?: string;
  /** For check: the file to check. */
  file?: string;
}

export interface HubPolicyResult {
  action: 'show' | 'check' | 'init';
  file: string;
  exists: boolean;
  /** The policy in force (or, for check, the checked file's); absent when invalid. */
  policy?: HubPolicy;
  notes: ConfigNote[];
  ok: boolean;
}

export const HUB_POLICY_USAGE = 'Usage: agent-handoff hub policy [show | check <file> | init] | hub notify test';

export interface NotifyTestResult {
  /** One line per target: its name or host, and whether it took the notice. */
  deliveries: Delivery[];
}

/** `hub notify test`: sends a test notice to every target in hub policy. */
export async function notifyTestCommand(env: Environment, options: NotifyOptions = {}): Promise<NotifyTestResult> {
  const state = await readPolicy(env);
  if (!state.policy) throw new UsageError(`Hub policy in ${state.file} is invalid; fix it first (hub policy).`);
  if (!state.policy.notify.length) {
    throw new UsageError(
      'No notification targets yet: add "notify": [{ "urlEnv": "SLACK_WEBHOOK_URL", "format": "slack" }] to hub.json.',
    );
  }
  // Every target gets one, whatever events it takes (force).
  const deliveries = await notifyOperator(
    env.dataDir,
    { event: 'standup', text: 'a test notice from agent-handoff; notifications work.', key: 'test' },
    { ...options, force: true },
  );
  return { deliveries };
}

export async function hubPolicyCommand(env: Environment, input: HubPolicyInput = {}): Promise<HubPolicyResult> {
  const action = input.action ?? 'show';
  if (action === 'show') {
    const state = await readPolicy(env);
    return { action, ...state, ok: Boolean(state.policy) };
  }
  if (action === 'check') {
    if (!input.file) throw new UsageError(HUB_POLICY_USAGE);
    const file = path.resolve(input.file);
    const text = await fs.readFile(file, 'utf8').catch(() => {
      throw new UsageError(`Cannot read ${file}.`);
    });
    const json = parseJson(text);
    const parsed = json.notes.length ? { notes: json.notes } : parsePolicy(json.value);
    return { action, file, exists: true, ...parsed, ok: Boolean(parsed.policy) };
  }
  if (action === 'init') {
    const file = policyFile(env);
    await fs.mkdir(path.dirname(file), { recursive: true, mode: 0o700 });
    try {
      await fs.writeFile(file, `${JSON.stringify(STARTER_POLICY, null, 2)}\n`, { flag: 'wx', mode: 0o600 });
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'EEXIST') {
        throw new UsageError(`${file} exists already; edit it, and check it with hub policy check.`);
      }
      throw error;
    }
    return { action, file, exists: true, policy: STARTER_POLICY, notes: [], ok: true };
  }
  throw new UsageError(HUB_POLICY_USAGE);
}

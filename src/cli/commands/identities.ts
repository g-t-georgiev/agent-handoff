// `identity`: named agents on the exchange, the channels each may use, and how
// each proves who it is over the live link (core/exchange/identities.ts).
// `mcp clients` lists the connectors that signed in, to bind them.

import fs from 'node:fs/promises';
import path from 'node:path';
import { ExchangeError } from '../../core/exchange/exchange.ts';
import { Identities, type IdentityView, type UnboundPolicy } from '../../core/exchange/identities.ts';
import type { Environment } from '../../core/index.ts';
import { readPolicy } from '../../core/team/store.ts';
import { httpStateDir } from '../../mcp/http.ts';
import { OAuthServer } from '../../mcp/oauth.ts';
import { UsageError } from './errors.ts';
import { parseRunConfig } from './runner.ts';

const IDENTITY_USAGE = [
  'Use:',
  '  agent-handoff identity list',
  '  agent-handoff identity add <name> --channels <a,b | *> [--key [--key-file <path>]] [--client <id>]',
  '  agent-handoff identity channels <name> --channels <a,b | *>',
  '  agent-handoff identity key <name> [--key-file <path>]      (a new key; the old one stops working)',
  '  agent-handoff identity bind <name> --client <id>           (ids from: agent-handoff mcp clients)',
  '  agent-handoff identity unbind <name> --client <id>',
  '  agent-handoff identity run <name> --run <claude|codex|gemini> --cwd <folder> [--write] [--from-remote]',
  '                                                           (a CLI agent the runner wakes; --run none stops it)',
  '  agent-handoff identity trust <name> <remote|peer|owner> [--confirm]',
  '                                                           (how far its live-link work is trusted)',
  '  agent-handoff identity remove <name>',
  '  agent-handoff identity policy --unbound <all|none>         (what connectors without an identity reach)',
].join('\n');

export interface IdentityInput {
  action?: string;
  name?: string;
  /** Comma-separated channel names, or "*". */
  channels?: string;
  key?: boolean;
  keyFile?: string;
  client?: string;
  unbound?: string;
  /** identity run */
  run?: string;
  cwd?: string;
  write?: boolean;
  fromRemote?: boolean;
  /** identity trust: the level, and confirmation for a connector raised above remote */
  trust?: string;
  confirm?: boolean;
}

export interface IdentityResult {
  action: string;
  identities?: IdentityView[];
  unbound?: UnboundPolicy;
  identity?: IdentityView;
  /** A new key, when it was not written to a file. Shown once. */
  key?: string;
  keyFile?: string;
  removed?: string;
}

const splitChannels = (value: string | undefined) =>
  (value ?? '')
    .split(',')
    .map((c) => c.trim())
    .filter(Boolean);

/** Writes a key to a new file readable by the user alone, so it never reaches the terminal. */
async function saveKey(file: string, key: string): Promise<string> {
  const target = path.resolve(file);
  try {
    await fs.writeFile(target, `${key}\n`, { flag: 'wx', mode: 0o600 });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'EEXIST') throw new UsageError(`${target} exists; pick a new file.`);
    throw error;
  }
  return target;
}

/** `identity list|add|channels|key|bind|unbind|remove|policy`. */
export async function identityCommand(env: Environment, input: IdentityInput): Promise<IdentityResult> {
  const store = new Identities(env);
  const action = input.action ?? 'list';
  const needName = () => {
    if (!input.name) throw new UsageError(IDENTITY_USAGE);
    return input.name;
  };
  const withKey = async (identity: IdentityView, key: string | undefined): Promise<IdentityResult> => {
    if (!key) return { action, identity };
    if (input.keyFile) return { action, identity, keyFile: await saveKey(input.keyFile, key) };
    return { action, identity, key };
  };
  try {
    switch (action) {
      case 'list':
        return { action, ...(await store.list()) };
      case 'add': {
        const name = needName();
        if (input.keyFile && !input.key) throw new UsageError('--key-file needs --key.');
        // Hub policy may start new identities as peer; an invalid or missing policy means remote.
        const trust = (await readPolicy(env)).policy?.defaultTrust ?? 'remote';
        const added = await store.add(name, {
          channels: splitChannels(input.channels),
          trust,
          ...(input.key ? { key: true } : {}),
          ...(input.client ? { clients: [input.client] } : {}),
        });
        return await withKey(added.identity, added.key);
      }
      case 'channels':
        return { action, identity: await store.setChannels(needName(), splitChannels(input.channels)) };
      case 'key': {
        const made = await store.newKey(needName());
        return await withKey(made.identity, made.key);
      }
      case 'bind':
      case 'unbind': {
        const name = needName();
        if (!input.client) throw new UsageError(`Give --client <id>.\n${IDENTITY_USAGE}`);
        return { action, identity: await store.bind(name, input.client, action === 'unbind') };
      }
      case 'remove':
        return { action, ...(await store.remove(needName())) };
      case 'run': {
        const name = needName();
        const config = parseRunConfig({
          ...(input.run ? { run: input.run } : {}),
          ...(input.cwd ? { cwd: path.resolve(input.cwd) } : {}),
          ...(input.write ? { write: true } : {}),
          ...(input.fromRemote ? { fromRemote: true } : {}),
        });
        if (config && !(await fs.stat(config.cwd).catch(() => undefined))?.isDirectory()) {
          throw new UsageError(`No folder ${config.cwd}.`);
        }
        return { action, identity: await store.setRun(name, config) };
      }
      case 'trust': {
        const name = needName();
        if (!input.trust) throw new UsageError(`Give the level: remote, peer or owner.\n${IDENTITY_USAGE}`);
        return { action, identity: await store.setTrust(name, input.trust, Boolean(input.confirm)) };
      }
      case 'policy':
        if (!input.unbound) throw new UsageError(`Give --unbound all or --unbound none.\n${IDENTITY_USAGE}`);
        return { action, unbound: await store.setUnbound(input.unbound) };
      default:
        throw new UsageError(IDENTITY_USAGE);
    }
  } catch (error) {
    throw error instanceof ExchangeError ? new UsageError(error.message) : error;
  }
}

/** `mcp clients`: connectors that registered with `mcp serve --http`, and which identity each is bound to. */
export async function mcpClientsCommand(
  env: Environment,
): Promise<Array<{ clientId: string; clientName: string; created: string; signedIn: boolean; identity?: string }>> {
  const oauth = new OAuthServer({
    issuer: 'http://127.0.0.1',
    resource: 'http://127.0.0.1/mcp',
    stateFile: path.join(httpStateDir(env), 'oauth.json'),
    onApprovalRequest: () => {},
  });
  const { identities } = await new Identities(env).list();
  return (await oauth.clients()).map((c) => {
    const bound = identities.find((i) => i.clients.includes(c.clientId));
    return { ...c, ...(bound ? { identity: bound.name } : {}) };
  });
}

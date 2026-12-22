// Agent identities for the exchange: named agents, each with the channels it
// may use, and a way to prove who it is over the live link (`mcp serve --http`):
//
//   - a key of its own (`ahk_...`), sent as a bearer token by agents that can
//     send a header (Claude Code, Codex, scripts), or
//   - an OAuth connector (claude.ai, ChatGPT, the Gemini app) bound to it by
//     its client id after it signed in.
//
// Kept in `~/.agent-handoff/identities.json`, readable by the user alone. Keys
// are random and stored only as SHA-256 hashes; the key itself is shown once,
// when it is made. Signed-in connectors not bound to an identity post under
// their own client name, never under an identity's name or "user", and reach
// every channel unless the policy says otherwise.
//
// Each identity has a trust level, which decides what work it posts over the
// live link may do on other computers (see the runner):
//
//   remote  web chats and unknown connectors (the default): their work wakes
//           an agent only if it opted in (--from-remote), and always read-only
//   peer    agents the operator vouches for: their work wakes agents like the
//           user's own, with write access where the agent has --write
//   owner   the operator's own tools; for now the same as peer
//
// Trust is checked when work runs, not when it was posted, so lowering it
// takes effect at once.

import { createHash, randomBytes } from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import type { Environment } from '../env.ts';
import { checkAgentName, checkChannel, ExchangeError } from './exchange.ts';
import { readState, replaceFile } from '../state-file.ts';

/** Every channel. */
export const ALL_CHANNELS = '*';
/** Prefix of identity keys, so they can be told apart from OAuth tokens. */
export const KEY_PREFIX = 'ahk_';
/**
 * Names the identity an agent started by the runner acts as. The runner sets
 * it, so the agent's own agent-handoff MCP server posts under that name and
 * reaches only that identity's channels.
 */
export const AGENT_ENV = 'AGENT_HANDOFF_AGENT';
/** The name the user at this computer posts under; no agent may take it. */
/** Set for an agent woken for untrusted work: its own agent-handoff server then posts as a remote agent. */
export const UNTRUSTED_ENV = 'AGENT_HANDOFF_UNTRUSTED';

export const USER_NAME = 'user';

const MAX_IDENTITIES = 100;

/** How far work an identity posts over the live link is trusted, lowest first. */
export const TRUST_LEVELS = ['remote', 'peer', 'owner'] as const;
export type Trust = (typeof TRUST_LEVELS)[number];

/** Whether work from this trust level may wake agents like the user's own (and write, where allowed). */
export const directsWork = (trust: Trust | undefined): boolean => trust === 'peer' || trust === 'owner';

export interface StoredIdentity {
  name: string;
  /** Channel names, or ["*"] for all. */
  channels: string[];
  /** SHA-256 (hex) of the key, when it has one. */
  keyHash?: string;
  /** OAuth client ids bound to it. */
  clients: string[];
  created: string;
  /** Set for a CLI agent on this computer that the runner wakes. */
  run?: RunConfig;
  /** Unset means remote. */
  trust?: Trust;
}

/** CLI agents the runner can start headless. */
export const RUN_AGENTS = ['claude', 'codex', 'gemini'] as const;
export type RunAgent = (typeof RUN_AGENTS)[number];

/** How the runner starts an identity's agent. */
export interface RunConfig {
  agent: RunAgent;
  /** Folder it runs in (absolute). */
  cwd: string;
  /**
   * May edit files in cwd, for work the user posted at this computer. Work
   * from remote agents always runs read-only.
   */
  write: boolean;
  /**
   * Wakes it for work remote agents (over the live link) addressed to it,
   * read-only. Off by default: an agent on this computer can read files here,
   * and its replies go back to the channel.
   */
  remote: boolean;
}

/** What `identity list` shows: never the key hash. */
export interface IdentityView {
  name: string;
  channels: string[];
  hasKey: boolean;
  clients: string[];
  created: string;
  run?: RunConfig;
  trust: Trust;
}

/** What connectors not bound to an identity may reach: every channel (default) or none. */
export type UnboundPolicy = 'all' | 'none';

interface State {
  identities: StoredIdentity[];
  unbound: UnboundPolicy;
}

/** Who a caller on the live link is, and where it may go. */
export interface Caller {
  /** Shown on its messages and tasks. */
  name: string;
  /** Set when it proved an identity. */
  identity?: string;
  /** Channel names, or ["*"]. */
  channels: string[];
}

const sha256 = (value: string) => createHash('sha256').update(value).digest('hex');
const same = (a: string, b: string) => a.toLowerCase() === b.toLowerCase();

/** Checks a channel list: names or "*". */
export function checkChannels(channels: string[]): string[] {
  if (channels.includes(ALL_CHANNELS)) return [ALL_CHANNELS];
  return [...new Set(channels.map(checkChannel))];
}

/** Whether a caller may use a channel. */
export const mayUse = (caller: Pick<Caller, 'channels'>, channel: string): boolean =>
  caller.channels.includes(ALL_CHANNELS) || caller.channels.includes(channel.trim().toLowerCase());

export const identitiesFile = (env: Environment) => path.join(env.dataDir, 'identities.json');

/** The identity store. Each method reads the file afresh, so the CLI and a running server agree. */
export class Identities {
  readonly file: string;
  constructor(env: Environment, file = identitiesFile(env)) {
    this.file = file;
  }

  private async load(): Promise<State> {
    const parsed = ((await readState(this.file)) ?? {}) as Partial<State>;
    return {
      identities: Array.isArray(parsed.identities) ? parsed.identities : [],
      unbound: parsed.unbound === 'none' ? 'none' : 'all',
    };
  }

  private async save(state: State): Promise<void> {
    await fs.mkdir(path.dirname(this.file), { recursive: true, mode: 0o700 });
    const temp = `${this.file}.${process.pid}.tmp`;
    await fs.writeFile(temp, `${JSON.stringify(state, null, 2)}\n`, { mode: 0o600 });
    await replaceFile(temp, this.file);
    await fs.chmod(this.file, 0o600).catch(() => {});
  }

  private static view(identity: StoredIdentity): IdentityView {
    return {
      name: identity.name,
      channels: identity.channels,
      hasKey: Boolean(identity.keyHash),
      clients: identity.clients,
      created: identity.created,
      ...(identity.run ? { run: identity.run } : {}),
      trust: identity.trust ?? 'remote',
    };
  }

  private static find(state: State, name: string): StoredIdentity {
    const found = state.identities.find((i) => same(i.name, name));
    if (!found) throw new ExchangeError(`No agent identity ${name}. List them with: agent-handoff identity list`);
    return found;
  }

  async list(): Promise<{ identities: IdentityView[]; unbound: UnboundPolicy }> {
    const state = await this.load();
    return { identities: state.identities.map((i) => Identities.view(i)), unbound: state.unbound };
  }

  /** Adds an identity. With `key`, makes its key and returns it: the only time it is shown. */
  async add(
    name: string,
    input: { channels: string[]; key?: boolean; clients?: string[]; trust?: 'remote' | 'peer' },
  ): Promise<{ identity: IdentityView; key?: string }> {
    const checked = checkAgentName(name);
    if (same(checked, USER_NAME)) throw new ExchangeError(`"${USER_NAME}" is you; pick another name.`);
    if (same(checked, 'agent-handoff'))
      throw new ExchangeError('The board itself writes as "agent-handoff"; pick another name.');
    if (!input.channels.length) throw new ExchangeError('Give the channels it may use (or * for all).');
    const state = await this.load();
    if (state.identities.some((i) => same(i.name, checked))) throw new ExchangeError(`${checked} exists already.`);
    if (state.identities.length >= MAX_IDENTITIES) throw new ExchangeError('Too many agent identities.');
    const clients = [...new Set(input.clients ?? [])];
    for (const client of clients) this.unboundClient(state, client);
    const key = input.key ? newKey() : undefined;
    const identity: StoredIdentity = {
      name: checked,
      channels: checkChannels(input.channels),
      ...(key ? { keyHash: sha256(key) } : {}),
      clients,
      created: new Date().toISOString(),
      // Remote is stored as no field; a hub policy may start new identities as peer.
      ...(input.trust === 'peer' ? { trust: 'peer' as const } : {}),
    };
    state.identities.push(identity);
    await this.save(state);
    return { identity: Identities.view(identity), ...(key ? { key } : {}) };
  }

  async remove(name: string): Promise<{ removed: string }> {
    const state = await this.load();
    const identity = Identities.find(state, name);
    state.identities = state.identities.filter((i) => i !== identity);
    await this.save(state);
    return { removed: identity.name };
  }

  /** Replaces the channels an identity may use. */
  async setChannels(name: string, channels: string[]): Promise<IdentityView> {
    if (!channels.length) throw new ExchangeError('Give the channels it may use (or * for all).');
    const state = await this.load();
    const identity = Identities.find(state, name);
    identity.channels = checkChannels(channels);
    await this.save(state);
    return Identities.view(identity);
  }

  /** Makes a new key for an identity; the old one stops working. */
  async newKey(name: string): Promise<{ identity: IdentityView; key: string }> {
    const state = await this.load();
    const identity = Identities.find(state, name);
    const key = newKey();
    identity.keyHash = sha256(key);
    await this.save(state);
    return { identity: Identities.view(identity), key };
  }

  /** Binds signed-in OAuth clients to an identity, or unbinds them. */
  async bind(name: string, client: string, unbind = false): Promise<IdentityView> {
    const state = await this.load();
    const identity = Identities.find(state, name);
    if (unbind) identity.clients = identity.clients.filter((c) => c !== client);
    else {
      this.unboundClient(state, client, identity);
      if (!identity.clients.includes(client)) identity.clients.push(client);
    }
    await this.save(state);
    return Identities.view(identity);
  }

  private unboundClient(state: State, client: string, except?: StoredIdentity) {
    if (!client.trim()) throw new ExchangeError('Give a client id (agent-handoff mcp clients lists them).');
    const owner = state.identities.find((i) => i !== except && i.clients.includes(client));
    if (owner) throw new ExchangeError(`Client ${client} is bound to ${owner.name}; unbind it there first.`);
  }

  /** Makes an identity a CLI agent the runner wakes, or (without `run`) stops that. */
  async setRun(name: string, run: RunConfig | undefined): Promise<IdentityView> {
    if (run) {
      if (!(RUN_AGENTS as readonly string[]).includes(run.agent)) {
        throw new ExchangeError(`The runner starts ${RUN_AGENTS.join(', ')}.`);
      }
      if (!path.isAbsolute(run.cwd)) throw new ExchangeError('Give the folder the agent runs in as a full path.');
    }
    const state = await this.load();
    const identity = Identities.find(state, name);
    if (run) identity.run = { agent: run.agent, cwd: run.cwd, write: Boolean(run.write), remote: Boolean(run.remote) };
    else delete identity.run;
    await this.save(state);
    return Identities.view(identity);
  }

  /**
   * Sets how far an identity's live-link work is trusted. Raising an identity with
   * bound connectors above remote needs `confirm`: whoever is signed in to that web
   * account then directs work, including write work, on other computers.
   */
  async setTrust(name: string, trust: string, confirm = false): Promise<IdentityView> {
    if (!(TRUST_LEVELS as readonly string[]).includes(trust)) {
      throw new ExchangeError(`Trust is one of ${TRUST_LEVELS.join(', ')}.`);
    }
    const state = await this.load();
    const identity = Identities.find(state, name);
    if (directsWork(trust as Trust) && identity.clients.length && !confirm) {
      throw new ExchangeError(
        `${identity.name} is a signed-in connector (${identity.clients.length} bound). As ${trust}, whoever is signed in to that account directs work, including file edits, on computers that run agents. Add --confirm if that is what you want.`,
      );
    }
    if (trust === 'remote') delete identity.trust;
    else identity.trust = trust as Trust;
    await this.save(state);
    return Identities.view(identity);
  }

  /** Every identity's trust, by lower-case name. */
  async trustByName(): Promise<Map<string, Trust>> {
    const state = await this.load();
    return new Map(state.identities.map((i) => [i.name.toLowerCase(), i.trust ?? 'remote']));
  }

  /** Identities the runner wakes. */
  async runnable(): Promise<Array<IdentityView & { run: RunConfig }>> {
    const state = await this.load();
    return state.identities
      .filter((i): i is StoredIdentity & { run: RunConfig } => Boolean(i.run))
      .map((i) => ({ ...Identities.view(i), run: i.run }));
  }

  async setUnbound(policy: string): Promise<UnboundPolicy> {
    if (policy !== 'all' && policy !== 'none')
      throw new ExchangeError('The policy for unbound connectors is all or none.');
    const state = await this.load();
    state.unbound = policy;
    await this.save(state);
    return policy;
  }

  /** The identity a key belongs to. */
  async byKey(key: string): Promise<Caller | undefined> {
    if (!key.startsWith(KEY_PREFIX)) return undefined;
    const hash = sha256(key);
    const found = (await this.load()).identities.find((i) => i.keyHash === hash);
    return found ? { name: found.name, identity: found.name, channels: found.channels } : undefined;
  }

  /**
   * Who a signed-in OAuth client is: its identity when bound; otherwise its own
   * name, marked unverified when it collides with an identity or the user.
   */
  async byClient(clientId: string, clientName: string): Promise<Caller> {
    const state = await this.load();
    const bound = state.identities.find((i) => i.clients.includes(clientId));
    if (bound) return { name: bound.name, identity: bound.name, channels: bound.channels };
    const taken = same(clientName, USER_NAME) || state.identities.some((i) => same(i.name, clientName));
    return {
      name: taken ? `${clientName} (unverified)` : clientName,
      channels: state.unbound === 'all' ? [ALL_CHANNELS] : [],
    };
  }

  /** An identity by name, as a caller: for local agents the runner starts. */
  async byName(name: string): Promise<Caller> {
    const found = Identities.find(await this.load(), name);
    return { name: found.name, identity: found.name, channels: found.channels };
  }
}

const newKey = () => `${KEY_PREFIX}${randomBytes(32).toString('base64url')}`;
